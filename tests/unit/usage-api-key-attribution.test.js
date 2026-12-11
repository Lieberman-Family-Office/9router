import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "9router-key-fixtures-"));
  vi.stubEnv("DATA_DIR", tempDir);
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  await db.initDb();
  adapter = await (await import("@/lib/db/driver.js")).getAdapter();
  ({ GET: stats } = await import("@/app/api/usage/stats/route.js"));
  ({ GET: history } = await import("@/app/api/usage/history/route.js"));
  ({ GET: stream } = await import("@/app/api/usage/stream/route.js"));
  await save(keys[0], 10);
  await save(keys[1], 20);
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("usage response serialization", () => {
  it.each(["today", "24h", "7d", "30d", "60d", "all"])("separates masked peers without exposing grouping keys: %s", async period => {
    await readStats(await stats(new Request(`http://fixture.invalid/api/usage/stats?period=${period}`)), [10, 20]);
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
  it("sends only dashboard fields in initial, pending, and update stream frames", async () => {
    const reader = (await stream()).body.getReader();
    async function checkFrame() {
      const { value } = await reader.read();
      const bytes = Buffer.from(value);
      privateBytesAbsent(bytes);
      const event = JSON.parse(bytes.toString().slice(6));
      expect(Object.keys(event).sort()).toEqual(["activeRequests", "errorProvider", "pending", "recentRequests"]);
      expect(event.recentRequests.length).toBeGreaterThan(0);
    }
    try {
      await checkFrame();
      await vi.waitFor(() => expect(db.statsEmitter.listenerCount("pending")).toBeGreaterThan(0));
      for (const name of ["pending", "update"]) {
        db.statsEmitter.emit(name);
        await checkFrame();
      }
    } finally { await reader.cancel(); }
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
