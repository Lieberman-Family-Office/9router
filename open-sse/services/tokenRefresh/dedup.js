import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import managed from "../../../src/lib/db/managed.cjs";

const quietRefreshLog = Object.freeze({ info() {}, warn() {}, error() {}, debug() {} });
export function refreshLogger(log) {
  return process.env.NINEROUTER_MANAGED_WORKER === "1" ? quietRefreshLog : log;
}

let activeRefreshOperations = 0;
export function getRefreshWorkStatus() { return { activeRefreshOperations }; }
export async function withRefreshWork(fn) {
  if (process.env.NINEROUTER_MANAGED_WORKER !== "1") return fn();
  activeRefreshOperations++;
  const done = managed.beginWork('refresh');
  try { return await fn(); } finally { activeRefreshOperations--; done(); }
}

function validResult(result, generation, family) {
  const expiry = typeof result?.expiresAt === "number" ? result.expiresAt * 1000 : Date.parse(result?.expiresAt);
  if (family === "copilot" && !Number.isFinite(expiry)) return false;
  if (family === "oauth" && (result?.expiresAt !== undefined || result?.expiresIn !== undefined) && !Number.isFinite(expiry)) return false;
  return result && typeof result === "object" && !Array.isArray(result) &&
    Number.isSafeInteger(generation) && generation > 0 &&
    Object.keys(result.refreshGenerations || {}).length === 1 &&
    result.refreshGenerations?.[family] === generation &&
    ["accessToken", "apiKey", "token", "copilotToken"].some(key => typeof result[key] === "string" && result[key]);
}

// Provider handlers often receive only the token. Keep the account identity request-local
// without splitting the cross-process claim key (including for legacy token-only callers).
const account = new AsyncLocalStorage();
export function withRefreshAccount(provider, credentials, issue) {
  if (process.env.NINEROUTER_MANAGED_WORKER !== "1") return issue();
  const id = credentials.connectionId || credentials.id;
  return account.run({ provider, id, generation: credentials.refreshGenerations?.oauth }, issue);
}

function canRenew(result, oldToken, family) {
  const expiry = typeof result.expiresAt === "number" ? result.expiresAt * 1000 : Date.parse(result.expiresAt);
  if (!Number.isFinite(expiry) || expiry > Date.now()) return false;
  if (family === "copilot") return true;
  if (result.refreshToken !== oldToken || !result.accessToken) return false;

  // Under the coordination lock, require the exact completed grant in the active account.
  // A missing write, reauthorization, stale caller or ambiguous issuer outcome cannot retry.
  const current = account.getStore();
  if (!current?.id || current.generation !== result.refreshGenerations.oauth) {
    throw new Error("Unconfirmed OAuth refresh generation");
  }
  const row = globalThis._dbAdapter?.instance?.get(
    "SELECT data FROM providerConnections WHERE id=? AND provider=? AND authType='oauth' AND isActive=1",
    [current.id, current.provider],
  );
  const saved = row && JSON.parse(row.data);
  if (saved?.refreshGenerations?.oauth !== current.generation || saved.refreshToken !== oldToken ||
      saved.accessToken !== result.accessToken || saved.expiresAt !== result.expiresAt) {
    throw new Error("Unconfirmed OAuth refresh persistence");
  }
  return true;
}

// A callback returns this only for HTTP 429. We assume the issuer turned the request away
// before using the token. A 5xx or a lost reply is uncertain and must never return it.
export const REFUSED = Symbol("refresh refused");
// ponytail: per process. A restart can retry sooner, which only costs one more 429.
const REFUSAL_WAIT_MS = 4 * 60_000; // Below the five-minute background tick.
const refusedUntil = new Map();
const refusal = () => new Error("Refresh refused by issuer; retry later");

async function managedRefresh(provider, oldToken, fn) {
  if (typeof provider !== "string" || !provider || typeof oldToken !== "string" || !oldToken) {
    throw new Error("Managed refresh requires a token identity");
  }
  const family = provider === "copilot" ? "copilot" : "oauth";
  const file = process.env.NINEROUTER_HOTSWAP_REFRESH_DB;
  if (!file) throw new Error("Managed refresh enrollment required");
  const waitMs = Number(process.env.NINEROUTER_HOTSWAP_REFRESH_WAIT_MS ?? 30000);
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 30000) throw new Error("Invalid refresh wait deadline");
  const hash = createHash("sha256");
  for (const part of [provider, oldToken]) {
    const bytes = Buffer.from(part);
    hash.update(String(bytes.length)).update(":").update(bytes);
  }
  const key = hash.digest("hex");
  if (refusedUntil.get(key) > Date.now()) throw refusal();
  const owner = randomUUID();
  const db = managed.openRefreshStore(file);
  activeRefreshOperations++;
  const done = managed.beginWork('refresh');
  try {
    db.exec("BEGIN IMMEDIATE");
    let claimed, flight;
    try {
      flight = db.prepare("SELECT owner,state,result,started_at,generation FROM refresh_flights WHERE key=?").get(key);
      let replace = false;
      if (flight?.state === "done") {
        let result;
        try { result = JSON.parse(flight.result); } catch { throw new Error("Invalid durable refresh result"); }
        if (!validResult(result, flight.generation, family)) throw new Error("Invalid durable refresh result");
        replace = canRenew(result, oldToken, family);
      }
      claimed = !flight || replace;
      if (claimed) {
        const generation = managed.nextRefreshGeneration(db);
        db.prepare("INSERT INTO refresh_flights(key,owner,state,started_at,generation) VALUES(?,?,'pending',?,?) " +
          "ON CONFLICT(key) DO UPDATE SET owner=excluded.owner,state='pending',result=NULL,started_at=excluded.started_at,generation=excluded.generation")
          .run(key, owner, new Date().toISOString(), generation);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      if (error.message === "Invalid durable refresh result") throw error;
      throw new Error("Refresh claim refused");
    }
    if (!claimed) {
      // Count from the claim, so a claim orphaned by a dead worker does not delay every request.
      const deadline = Math.min(Date.now(), Date.parse(flight.started_at) || 0) + waitMs;
      while (true) {
        const row = db.prepare("SELECT state,result,generation FROM refresh_flights WHERE key=?").get(key);
        // The owner was refused and undid its claim. A restored result is not a renewal.
        if (row?.generation !== flight.generation) throw refusal();
        if (row.state === "done") {
          let result;
          try { result = JSON.parse(row.result); } catch { throw new Error("Invalid durable refresh result"); }
          if (!validResult(result, row.generation, family)) throw new Error("Invalid durable refresh result");
          return result;
        }
        if (row.state !== "pending") throw new Error("Uncertain refresh requires maintenance recovery");
        if (Date.now() >= deadline) throw new Error("Refresh owner unresolved; replay refused");
        await delay(25);
      }
    }
    try {
      // The issuer must execute outside every SQLite transaction.
      const response = await fn();
      if (response === REFUSED) {
        // Undo only this claim. A restored completed record keeps guarding a reused token.
        const mine = " WHERE key=? AND owner=? AND state='pending'";
        if (flight) {
          db.prepare("UPDATE refresh_flights SET owner=?,state=?,result=?,started_at=?,generation=?" + mine)
            .run(flight.owner, flight.state, flight.result, flight.started_at, flight.generation, key, owner);
        } else db.prepare("DELETE FROM refresh_flights" + mine).run(key, owner);
        refusedUntil.set(key, Date.now() + REFUSAL_WAIT_MS);
        throw refusal();
      }
      if (!response || typeof response !== "object" || Array.isArray(response) || response.error ||
          !["accessToken", "apiKey", "token", "copilotToken"].some(field => typeof response[field] === "string" && response[field])) {
        throw new Error("Uncertain issuer outcome");
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        const generation = db.prepare("SELECT generation FROM refresh_flights WHERE key=? AND owner=? AND state='pending'").get(key, owner)?.generation;
        const result = JSON.parse(JSON.stringify({ ...response, refreshGenerations: { [family]: generation } }));
        if (family === "oauth") {
          if (result.expiresAt === undefined && result.expiresIn !== undefined) {
            if (typeof result.expiresIn !== "number" || !Number.isFinite(result.expiresIn) || result.expiresIn < 0) throw new Error("Invalid refresh expiry");
            result.expiresAt = new Date(Date.now() + result.expiresIn * 1000).toISOString();
          }
          if (result.expiresAt !== undefined) {
            const expiry = typeof result.expiresAt === "number" ? result.expiresAt * 1000 : Date.parse(result.expiresAt);
            if (!Number.isFinite(expiry)) throw new Error("Invalid refresh expiry");
            result.expiresAt = new Date(expiry).toISOString();
          }
        }
        if (!validResult(result, generation, family)) throw new Error("Invalid refresh result");
        const saved = db.prepare("UPDATE refresh_flights SET state='done',result=? WHERE key=? AND owner=? AND state='pending'")
          .run(JSON.stringify(result), key, owner);
        if (saved.changes !== 1) throw new Error("Refresh ownership changed");
        db.exec("COMMIT");
        return result;
      } catch { db.exec("ROLLBACK"); throw new Error("Durable refresh completion failed"); }
    } catch (error) {
      if (refusedUntil.get(key) > Date.now()) throw error; // Set only after the claim was undone.
      // Keep pending if even the uncertain marker cannot be written. Never reclaim.
      try { db.prepare("UPDATE refresh_flights SET state='uncertain' WHERE key=? AND owner=? AND state='pending'").run(key, owner); } catch {}
      throw new Error("Uncertain refresh requires maintenance recovery");
    }
  } finally { activeRefreshOperations--; done(); db.close(); }
}

const REFRESH_RESULT_TTL_MS = 10_000;
const refreshDedupCache = new Map();

export async function dedupRefresh(provider, oldToken, issue, log) {
  if (process.env.NINEROUTER_MANAGED_WORKER === "1") return managedRefresh(provider, oldToken, issue);
  const fn = async () => {
    const result = await issue();
    return result === REFUSED ? null : result;
  };
  if (!oldToken) return fn();
  const key = `${provider}:${oldToken}`;
  const hit = refreshDedupCache.get(key);
  if (hit) {
    if (hit.promise) {
      log?.info?.("TOKEN_REFRESH", `Reusing in-flight refresh for ${provider}`);
      return hit.promise;
    }
    if (hit.expiresAt > Date.now()) {
      log?.info?.("TOKEN_REFRESH", `Reusing recent refresh result for ${provider}`);
      return hit.result;
    }
    refreshDedupCache.delete(key);
  }
  const promise = (async () => {
    try {
      const result = await fn();
      refreshDedupCache.set(key, { result, expiresAt: Date.now() + REFRESH_RESULT_TTL_MS });
      return result;
    } catch (err) {
      refreshDedupCache.delete(key);
      throw err;
    }
  })();
  refreshDedupCache.set(key, { promise });
  return promise;
}
