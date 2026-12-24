import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const keys = ["synthetic-client-alpha-same", "synthetic-client-bravo-same"];
const model = "fixture-model";
const provider = "fixture-provider";
const mask = "syntheti***same";
let db, adapter, stats, history, stream, tempDir;

function privateBytesAbsent(bytes) {
  for (const key of keys) expect(bytes.includes(Buffer.from(key))).toBe(false);
}

async function readStats(response, counts) {
  expect(response.status).toBe(200);
  const bytes = Buffer.from(await response.arrayBuffer());
  privateBytesAbsent(bytes);
  const { byApiKey } = JSON.parse(bytes);
  expect(Object.keys(byApiKey).every(name => !name.includes(model))).toBe(true);
  const rows = Object.values(byApiKey).sort((a, b) => a.promptTokens - b.promptTokens);
  expect(rows.map(row => row.promptTokens)).toEqual(counts);
  expect(rows.map(row => row.apiKeyMasked)).toEqual([mask, mask]);
  expect(new Set(rows.map(row => row.apiKeyKey)).size).toBe(2);
}

function save(apiKey, count) {
  return db.saveRequestUsage({ provider, model, apiKey, tokens: { prompt_tokens: count } });
}

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-fixtures-"));
  vi.stubEnv("DATA_DIR", tempDir);
  vi.stubGlobal("_dbAdapter", undefined);
  vi.stubGlobal("_recentRing", undefined);
  vi.stubGlobal("_statsEmitter", undefined);
  vi.stubGlobal("_statsEmitTimers", undefined);
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  ({ GET: stats } = await import("@/app/api/usage/stats/route.js"));
  ({ GET: history } = await import("@/app/api/usage/history/route.js"));
  ({ GET: stream } = await import("@/app/api/usage/stream/route.js"));
});

afterEach(() => {
  for (const timer of Object.values(global._statsEmitTimers || {})) clearTimeout(timer);
  global._dbAdapter?.instance?.close?.();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("usage response serialization", () => {
  beforeEach(async () => {
    await save(keys[0], 10);
    await save(keys[1], 20);
  });
  it.each(["today", "24h", "7d", "30d", "60d", "all"])("separates masked peers without exposing grouping keys: %s", async period => {
    await readStats(await stats(new Request(`http://fixture.invalid/api/usage/stats?period=${period}`)), [10, 20]);
  });
  it("scopes same-mask peers by configured ID and excludes global activity", async () => {
    const { GET: report } = await import("@/app/api/usage/keys/route.js");
    const pending = db.trackPendingRequest(model, provider, "fixture-account", true);
    try {
      for (const [index, key] of keys.entries()) {
        adapter.run("INSERT INTO apiKeys (id, key, name, createdAt) VALUES (?, ?, ?, ?)",
          [`peer-${index}`, key, "Team", new Date().toISOString()]);
      }
      const request = new Request("http://fixture.invalid/?keyId=peer-1");
      for (const handler of [report, stats]) {
        const response = await handler(request);
        expect(response.status).toBe(200);
        const bytes = Buffer.from(await response.arrayBuffer());
        privateBytesAbsent(bytes);
        const data = JSON.parse(bytes);
        if (handler === report) {
          expect(data.keys).toEqual([expect.objectContaining({ keyId: "peer-1", requests: 1, promptTokens: 20 })]);
        } else {
          expect(data.totalPromptTokens).toBe(20);
          expect(data.pending).toEqual({ byModel: {}, byAccount: {} });
          expect(data.activeRequests).toEqual([]);
          expect(data.recentRequests.map(row => row.promptTokens)).toEqual([20]);
        }
      }
    } finally { pending.finish(); }
  });
  it("serves history without internal identifiers", async () => {
    await readStats(await history(), [10, 20]);
    const rows = await db.getUsageHistory();
    privateBytesAbsent(Buffer.from(JSON.stringify(rows)));
    expect(rows.map(row => row.apiKeyMasked)).toEqual([mask, mask]);
  });
  it("writes no original key in the daily summary", () => {
    const { data } = adapter.get("SELECT data FROM usageDaily");
    privateBytesAbsent(Buffer.from(data));
    expect(Object.values(JSON.parse(data).byApiKey)).toHaveLength(2);
  });
  it("sends only dashboard fields and separate provider activity, then detaches on cancel", async () => {
    const reader = (await stream()).body.getReader();
    async function readFrame() {
      const { value } = await reader.read();
      const bytes = Buffer.from(value);
      privateBytesAbsent(bytes);
      return bytes.toString();
    }
    async function checkFrame() {
      const frame = await readFrame();
      expect(frame).toMatch(/^data: /);
      const event = JSON.parse(frame.slice(6));
      expect(Object.keys(event).sort()).toEqual(["activeRequests", "errorProvider", "pending", "recentRequests"]);
      expect(event.recentRequests.length).toBeGreaterThan(0);
    }
    try {
      expect(await readFrame()).toBe("event: activity\ndata: []\n\n");
      await checkFrame();
      for (const name of ["pending", "update"]) {
        db.statsEmitter.emit(name);
        await checkFrame();
      }
      const first = db.trackPendingRequest(model, provider, "fixture-account", true);
      const second = db.trackPendingRequest(model, provider, "fixture-account", true);
      try {
        expect(await readFrame()).toBe(`event: activity\ndata: ["${provider}"]\n\n`);
        first.finish();
        expect(db.getActiveProviders()).toEqual([provider]);
        second.finish();
        expect(await readFrame()).toBe("event: activity\ndata: []\n\n");
      } finally {
        first.finish();
        second.finish();
      }
    } finally { await reader.cancel(); }
    for (const name of ["pending", "update", "activity"]) expect(db.statsEmitter.listenerCount(name)).toBe(0);
  });
  it("releases listeners when the request aborts during startup", async () => {
    const controller = new AbortController();
    const response = stream({ signal: controller.signal });
    for (const name of ["pending", "update", "activity"]) expect(db.statsEmitter.listenerCount(name)).toBe(1);
    controller.abort();
    const bytes = Buffer.from(await (await response).arrayBuffer());
    privateBytesAbsent(bytes);
    expect(bytes.toString()).toBe("event: activity\ndata: []\n\n");
    for (const name of ["pending", "update", "activity"]) expect(db.statsEmitter.listenerCount(name)).toBe(0);
  });
  it("normalizes legacy day buckets on read and before rewriting that day", async () => {
    const { data, dateKey } = adapter.get("SELECT data, dateKey FROM usageDaily");
    const day = { byProvider: JSON.parse(data).byProvider };
    day.byApiKey = Object.fromEntries(keys.map((key, i) => [`${key}|${model}|${provider}`, {
      rawModel: model, provider, apiKey: key, requests: 1, promptTokens: 30 + i,
    }]));
    adapter.run("UPDATE usageDaily SET data = ? WHERE dateKey = ?", [JSON.stringify(day), dateKey]);
    await readStats(await history(), [30, 31]);
    await save(keys[0], 4);
    await readStats(await history(), [31, 34]);
    privateBytesAbsent(Buffer.from(adapter.get("SELECT data FROM usageDaily").data));
  });
});

describe("Usage stats API key attribution", () => {
  it("keeps each image request visible without adding tokens or exposing its key", async () => {
    const entry = {
      provider: "antigravity", model: "gemini-3.1-flash-image", endpoint: "/v1/images/generations",
      timestamp: new Date().toISOString(), apiKey: "local-image-test-key", status: "success", tokens: {},
    };
    await db.saveRequestUsage({ ...entry });
    await db.getActiveRequests();
    await db.saveRequestUsage({ ...entry });
    await db.saveRequestUsage({ ...entry, endpoint: `/api${entry.endpoint}` });
    await db.saveRequestUsage({ ...entry, model: "chat", endpoint: "/v1/chat/completions" });

    const stats = await db.getUsageStats("24h");
    const live = await db.getActiveRequests();
    for (const rows of [stats.recentRequests, live.recentRequests]) {
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.model === entry.model)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(entry.apiKey);
    }
    expect(Object.values(stats.byApiKey).find((row) => row.rawModel === entry.model)).toMatchObject({
      requests: 3, promptTokens: 0, completionTokens: 0, cost: 0,
    });
    const logs = await db.getRecentLogs();
    expect(logs.filter((line) => line.includes(entry.model))).toHaveLength(3);
    expect(logs.join("\n")).not.toContain(entry.apiKey);
  });
});
