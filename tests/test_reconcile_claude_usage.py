"""Exercise the offline repair against an isolated SQLite database."""

import json
import runpy
import sqlite3
import unittest
from pathlib import Path

MODULE = Path(__file__).resolve().parents[1] / "scripts" / "reconcile_claude_usage.py"
MODEL = "claude-opus-5-6(xhigh)"
DATE = "2025-01-01"
ROWS = [(1, 1200004, 100, 0, 600000), (2, 1204002, 200, 600000, 2000)]


class Reconcile(unittest.TestCase):
    def setUp(self):
        self.repair = runpy.run_path(str(MODULE))["reconcile"]
        db = self.db = sqlite3.connect(":memory:", isolation_level=None)
        self.addCleanup(db.close)
        db.executescript("""
            CREATE TABLE usageHistory(id INTEGER PRIMARY KEY, timestamp, model,
              provider, endpoint, connectionId, apiKey, status, promptTokens,
              completionTokens, tokens, cost, meta);
            CREATE TABLE usageDaily(dateKey TEXT PRIMARY KEY, data);
        """)
        for (i, p, o, r, w), cost in zip(ROWS, (6.75252, 3.32751)):
            t = dict(
                prompt_tokens=p,
                completion_tokens=o,
                total_tokens=p + o,
                cached_tokens=r,
                cache_creation_input_tokens=w,
            )
            db.execute(
                """INSERT INTO usageHistory VALUES(?,?,?,'claude',
                       '/v1/chat/completions','a',NULL,'ok',?,?,?,?,'{}')""",
                (i, DATE + "T00:00:00Z", MODEL, p, o, json.dumps(t), cost),
            )
        stats = dict(
            promptTokens=2404006,
            completionTokens=300,
            requests=2,
            cachedTokens=600000,
            cost=10.08003,
        )
        day = dict(
            stats,
            usageKeyVersion=2,
            byProvider={"claude": stats},
            byModel={MODEL + "|claude": stats},
            byAccount={"a": stats},
            byEndpoint={"/v1/chat/completions|" + MODEL + "|claude": stats},
            byApiKey={"opaque": dict(stats, rawModel=MODEL, provider="claude")},
        )
        db.execute("INSERT INTO usageDaily VALUES(?,?)", (DATE, json.dumps(day)))

    def run_mode(self, mode):
        return self.repair(self.db, DATE, MODEL, ROWS, mode)

    def values(self):
        return self.db.execute(
            "SELECT promptTokens,cost FROM usageHistory ORDER BY id"
        ).fetchall()

    def test_round_trip(self):
        before = self.values()
        self.assertEqual(self.run_mode("plan")["changes"], 0)
        self.assertEqual(self.run_mode("apply")["changes"], 3)
        self.assertEqual(self.run_mode("verify")["changes"], 0)
        self.assertEqual(self.values()[0][0], 600004)
        self.assertEqual(self.values()[1][0], 602002)
        self.assertAlmostEqual(self.values()[1][1], 0.31751, places=10)
        self.assertEqual(self.run_mode("apply")["changes"], 0)
        self.assertEqual(self.run_mode("restore")["changes"], 3)
        for (prompt, cost), (prior, price) in zip(self.values(), before):
            self.assertEqual(prompt, prior)
            self.assertAlmostEqual(cost, price, places=12)

    def test_refuse_stale_price_or_bucket(self):
        for sql in [
            "UPDATE usageHistory SET cost=0 WHERE id=1",
            "UPDATE usageDaily SET data=json_set(data,'$.byAccount.a.requests',1)",
        ]:
            self.db.execute(sql)
            before = self.values()
            with self.assertRaises(ValueError):
                self.run_mode("apply")
            self.assertEqual(before, self.values())
            self.db.execute("UPDATE usageHistory SET cost=6.75252 WHERE id=1")

    def test_refuse_partial_or_ambiguous_evidence(self):
        for rows in [ROWS[:1], [ROWS[0], ROWS[0]], [(1, 50000, 10, 5000, 30), ROWS[1]]]:
            with self.assertRaises(ValueError):
                self.repair(self.db, DATE, MODEL, rows, "apply")
        self.assertEqual(self.values()[1][0], 1204002)

    def test_roll_back_on_write_error(self):
        def deny_day_update(action, table, *_):
            if action == sqlite3.SQLITE_UPDATE and table == "usageDaily":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK

        before = self.values()
        self.db.set_authorizer(deny_day_update)
        with self.assertRaises(sqlite3.DatabaseError):
            self.run_mode("apply")
        self.assertFalse(self.db.in_transaction)
        self.assertEqual(self.values(), before)
