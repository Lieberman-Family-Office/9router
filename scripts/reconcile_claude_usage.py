"""Repair a reviewed cache chain in a UTC 9Router database, never by size alone.

The caller supplies (id, original prompt, completion, cache read, cache write)
from an independent before-image. No automatic discovery or live DB default.
Only correct the duplicate input at the verified historical rate, not pricing
policy. Require a single key bucket for this model/day so no key is needed.
"""

import json
import math

ENDPOINT = "/v1/chat/completions"


def require(condition):
    if not condition:
        raise ValueError("Usage evidence mismatch; refuse the entire batch")


def price(prompt, output, read, write):
    # Reproduce the historical Claude wildcard tariff, including operation order.
    return (
        (prompt - read - write) * (5 / 1e6)
        + read * (0.5 / 1e6)
        + output * (25 / 1e6)
        + write * (6.25 / 1e6)
    )


def validate_chain(rows):
    require(len(rows) >= 2)
    last_id = prefix = 0
    for row in rows:
        require(all(type(n) is int and n >= 0 for n in row))
        i, p, o, r, w = row
        require(i > last_id and r == prefix and w > 0 and o > 0)
        require(p > 1_000_000 and p - r - w + o <= 1_000_000 and p >= 2 * (r + w))
        last_id, prefix = i, r + w


def tokens(prompt, output, read, write):
    return dict(
        prompt_tokens=prompt,
        completion_tokens=output,
        total_tokens=prompt + output,
        cached_tokens=read,
        cache_creation_input_tokens=write,
    )


def inspect_rows(db, day, model, rows):
    states = set()
    accounts = set()
    for i, p, o, r, w in rows:
        result = db.execute(
            """SELECT promptTokens, completionTokens, cost, tokens, connectionId
            FROM usageHistory WHERE id=? AND date(timestamp)=? AND provider='claude'
            AND model=? AND endpoint=? AND status='ok' AND meta='{}' """,
            (i, day, model, ENDPOINT),
        ).fetchall()
        require(len(result) == 1)
        current, output, cost, blob, account = result[0]
        require(current in (p, p - r - w) and output == o and account)
        actual = json.loads(blob)
        require(all(type(v) is int for v in actual.values()))
        require(actual == tokens(current, o, r, w))
        require(math.isclose(cost, price(current, o, r, w), rel_tol=0, abs_tol=1e-12))
        states.add(current == p)
        accounts.add(account)
    require(len(states) == 1 and len(accounts) == 1)
    return states.pop(), accounts.pop()


def buckets(day, model, account):
    require(day["usageKeyVersion"] == 2)
    keys = [
        v
        for v in day["byApiKey"].values()
        if v.get("rawModel") == model and v.get("provider") == "claude"
    ]
    require(len(keys) == 1)
    suffix = model + "|claude"
    return [
        day,
        day["byProvider"]["claude"],
        day["byModel"][suffix],
        day["byAccount"][account],
        keys[0],
        day["byEndpoint"][ENDPOINT + "|" + suffix],
    ]


def verify_buckets(db, day, model, account, groups):
    # The key group equals the model group only with one distinct key (including null).
    scope = (day + "T", day + "U")
    sql = " FROM usageHistory WHERE timestamp>=? AND timestamp<?"
    only_model = sql + " AND provider='claude' AND model=?"
    count = db.execute(
        "SELECT count(*) FROM (SELECT 1" + only_model + " GROUP BY apiKey)",
        (*scope, model),
    ).fetchone()[0]
    require(count == 1)
    checks = [
        ("", ()),
        (" AND provider='claude'", ()),
        (" AND provider='claude' AND model=?", (model,)),
        (" AND connectionId=?", (account,)),
        (" AND provider='claude' AND model=?", (model,)),
        (" AND provider='claude' AND model=? AND endpoint=?", (model, ENDPOINT)),
    ]
    totals = """SELECT count(*),sum(promptTokens),sum(completionTokens),
              sum(coalesce(json_extract(tokens,'$.cached_tokens'),
                           json_extract(tokens,'$.cache_read_input_tokens'),0)),sum(cost)"""
    require(len(groups) == len(checks))
    for bucket, (where, args) in zip(groups, checks):
        values = db.execute(totals + sql + where, (*scope, *args)).fetchone()
        require(
            tuple(
                bucket[k]
                for k in (
                    "requests",
                    "promptTokens",
                    "completionTokens",
                    "cachedTokens",
                )
            )
            == values[:4]
        )
        require(math.isclose(bucket["cost"], values[4], abs_tol=1e-7, rel_tol=1e-11))


def update(db, day, rows, groups, restore):
    delta = 0
    for i, p, o, r, w in rows:
        target = p if restore else p - r - w
        delta += target - (p - r - w if restore else p)
        blob = json.dumps(tokens(target, o, r, w), separators=(",", ":"))
        result = db.execute(
            """UPDATE usageHistory SET promptTokens=?,tokens=?,cost=?
                          WHERE id=?""",
            (target, blob, price(target, o, r, w), i),
        )
        require(result.rowcount == 1)
    for bucket in groups:
        bucket["promptTokens"] += delta
        bucket["cost"] += delta * 5 / 1e6
        require(bucket["promptTokens"] >= 0 and bucket["cost"] >= 0)
    data = json.dumps(
        groups[0], separators=(",", ":"), allow_nan=False, ensure_ascii=False
    )
    require(
        db.execute("UPDATE usageDaily SET data=? WHERE dateKey=?", (data, day)).rowcount
        == 1
    )


def inspect_day(db, day, model, rows):
    original, account = inspect_rows(db, day, model, rows)
    daily = db.execute("SELECT data FROM usageDaily WHERE dateKey=?", (day,)).fetchall()
    require(len(daily) == 1)
    groups = buckets(json.loads(daily[0][0]), model, account)
    verify_buckets(db, day, model, account, groups)
    return original, groups


def reconcile(db, day, model, rows, mode="plan"):
    require(mode in ("plan", "apply", "verify", "restore"))
    require(model == "claude-opus-5-6(xhigh)")
    validate_chain(rows)
    write = mode in ("apply", "restore")
    start = db.total_changes
    db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
    try:
        require(
            not db.execute("""SELECT 1 FROM sqlite_schema WHERE type='trigger'
                AND lower(tbl_name) IN ('usagehistory','usagedaily')""").fetchone()
        )
        original, groups = inspect_day(db, day, model, rows)
        change = write and original == (mode == "apply")
        if change:
            update(db, day, rows, groups, mode == "restore")
            original, _ = inspect_day(db, day, model, rows)
        if mode != "plan":
            require(original == (mode == "restore"))
        changes = db.total_changes - start
        require(changes == (len(rows) + 1 if change else 0))
        result = dict(
            mode=mode,
            original=original,
            changes=changes,
            requests=len(rows),
            original_prompt=sum(p for _, p, *_ in rows),
            corrected_prompt=sum(p - r - w for _, p, _, r, w in rows),
            original_cost=math.fsum(price(p, o, r, w) for _, p, o, r, w in rows),
            corrected_cost=math.fsum(
                price(p - r - w, o, r, w) for _, p, o, r, w in rows
            ),
        )
        db.commit()
        return result
    except BaseException:
        db.rollback()
        raise
