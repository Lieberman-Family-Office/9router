// handleChat opens one request scope, so every upstream attempt it makes during
// account fallback shares one requestDetails id (metadata mode: one row per request).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import http from "node:http";
import { pipeToNodeResponse } from "next/dist/server/pipe-readable.js";
import { signalFromNodeResponse } from "next/dist/server/web/spec-extension/adapters/next-request.js";
import managed from "../../src/lib/db/managed.cjs";
import { createStreamController, pipeWithDisconnect } from "../../open-sse/utils/streamHandler.js";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  getSettings: vi.fn(),
  updateProviderConnection: vi.fn(),
  handleChatCore: vi.fn(),
  seen: [],
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
  updateProviderConnection: mocks.updateProviderConnection,
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: vi.fn(async () => ({})), pickProxyPoolId: vi.fn() }));
vi.mock("@/shared/constants/providers.js", () => ({ AI_PROVIDERS: {}, FREE_PROVIDERS: {}, resolveProviderId: (p) => p }));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("open-sse/index.js", () => ({}));
vi.mock("@/sse/services/model.js", () => ({ getModelInfo: async () => ({ provider: "openai", model: "gpt-x" }), getComboModels: async () => null }));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.handleChatCore }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ updateProviderCredentials: vi.fn(), checkAndRefreshToken: vi.fn(async (_p, c) => c) }));
vi.mock("@/lib/headroom/detect", () => ({ DEFAULT_HEADROOM_URL: "" }));
vi.mock("@/lib/pxpipe/loader.js", () => ({ getTransform: vi.fn() }));
vi.mock("@/lib/pxpipe/events.js", () => ({ appendPxpipeEvent: vi.fn() }));
vi.mock("open-sse/services/capacityAdapter.js", () => ({ augmentModelsWithCapacityAdapter: (m) => m, withCapacityAdapterStripping: (fn) => fn, getActiveAdapterStrategy: vi.fn() }));
vi.mock("open-sse/utils/bypassHandler.js", () => ({ handleBypassRequest: () => null }));

const { handleChat } = await import("@/sse/handlers/chat.js");
const { getRequestScope } = await import("@/lib/requestScope.js");

const post = () => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "openai/gpt-x", messages: [] }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.handleChatCore.mockReset();
  mocks.seen = [];
  mocks.getSettings.mockResolvedValue({ quotaAwareSelection: false, fallbackStrategy: "fill-first" });
  mocks.getProviderConnections.mockResolvedValue([
    { id: "acct-a", provider: "openai", isActive: true, priority: 1, accessToken: "a" },
    { id: "acct-b", provider: "openai", isActive: true, priority: 2, accessToken: "b" },
  ]);
  const fail = { success: false, status: 401, error: "bad key", response: new Response("bad key", { status: 401 }) };
  mocks.handleChatCore.mockImplementation(async () => {
    mocks.seen.push(getRequestScope()?.id);
    return mocks.seen.length === 1 ? fail : { success: true, response: new Response("{}", { status: 200 }) };
  });
});

describe("managed response handoff", () => {
  beforeEach(() => vi.stubEnv("NINEROUTER_MANAGED_WORKER", "1"));
  afterEach(() => {
    managed.workState().draining = false;
    vi.unstubAllEnvs();
  });

  function open(signal, source) {
    const stream = pipeWithDisconnect(new Response(source), new TransformStream(), createStreamController());
    mocks.handleChatCore.mockResolvedValueOnce({ success: true, response: new Response(stream) });
    return handleChat(new Request("http://localhost/v1/chat/completions", {
      method: "POST", signal, body: JSON.stringify({ model: "openai/gpt-x", messages: [] }),
    }));
  }

  it.each(["before", "after"])("cancels an unclaimed body on disconnect %s dispatch returns", async timing => {
    const client = new AbortController();
    const release = Promise.withResolvers();
    const cancel = vi.fn(() => release.promise);
    const pending = open(client.signal, new ReadableStream({ cancel }));
    if (timing === "before") client.abort();
    const response = await pending;
    if (timing === "after") client.abort();
    try {
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(1));
      expect(managed.workState().cleanup).toBeGreaterThan(0);
    } finally {
      release.resolve();
      await response.body.cancel();
      await vi.waitFor(() => expect(managed.workState().cleanup).toBe(0));
    }
  });

  it.each(["early close", "attached close", "live drain"])("handles loopback HTTP: %s", async mode => {
    const accepted = Promise.withResolvers();
    const finished = Promise.withResolvers();
    const cancel = vi.fn();
    let producer;
    const server = http.createServer(async (_req, res) => {
      try {
        const signal = signalFromNodeResponse(res);
        const closed = once(res, "close");
        accepted.resolve();
        if (mode === "early close") await closed;
        const response = await open(signal, new ReadableStream({
          start(c) {
            producer = c;
            for (let i = 0; i < 24; i++) c.enqueue(new Uint8Array([65]));
          },
          cancel,
        }));
        await pipeToNodeResponse(response.body, res);
        finished.resolve();
      } catch (error) { finished.reject(error); }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const client = http.get({ host: "127.0.0.1", port: server.address().port, agent: false });
    client.on("error", error => {
      if (error.code !== "ECONNRESET") finished.reject(error);
    });
    try {
      if (mode === "early close") {
        await accepted.promise;
        client.destroy();
      } else {
        const [response] = await once(client, "response");
        if (mode === "attached close") response.destroy();
        else {
          managed.workState().draining = true;
          producer.enqueue(new Uint8Array([66]));
          producer.close();
          let text = "";
          for await (const chunk of response) text += chunk.toString();
          expect(text).toBe("A".repeat(24) + "B");
        }
      }
      await finished.promise;
      await vi.waitFor(() => expect(managed.workState().cleanup).toBe(0), { timeout: 2500 });
      expect(cancel).toHaveBeenCalledTimes(mode === "live drain" ? 0 : 1);
    } finally {
      client.destroy();
      await new Promise(resolve => server.close(resolve));
    }
  });

  it("does not cut off a live stream on drain or cancel another reader's stream", async () => {
    const client = new AbortController();
    const cancel = vi.fn();
    let producer;
    const response = await open(client.signal, new ReadableStream({ start(c) { producer = c; }, cancel }));
    const reader = response.body.getReader();
    managed.workState().draining = true;
    producer.enqueue(new Uint8Array([1]));
    expect((await reader.read()).value[0]).toBe(1);
    client.abort();
    producer.enqueue(new Uint8Array([2]));
    producer.close();
    expect((await reader.read()).value[0]).toBe(2);
    expect((await reader.read()).done).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(managed.workState().cleanup).toBe(0));
  });
});

describe("handleChat request scope", () => {
  it("every attempt within one request sees the same scope id", async () => {
    expect((await post()).status).toBe(200);
    expect(mocks.seen).toHaveLength(2);
    expect(mocks.seen[0]).toBeTruthy();
    expect(mocks.seen[1]).toBe(mocks.seen[0]);
  });

  it("separate requests get different scope ids, and none leaks outside", async () => {
    await post();
    const first = mocks.seen[0];
    mocks.seen = [];
    await post();
    expect(mocks.seen[0]).not.toBe(first);
    expect(getRequestScope()).toBeNull();
  });
});
