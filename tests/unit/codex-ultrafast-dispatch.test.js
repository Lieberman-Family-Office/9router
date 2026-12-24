import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";

const mocks = vi.hoisted(() => ({ transport: vi.fn(), details: vi.fn(), accounts: [], settings: {}, aliases: {}, combos: {} }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: async ({ isActive } = {}) => mocks.accounts.filter(account => isActive === undefined || account.isActive === isActive),
  getSettings: async () => mocks.settings,
  getProxyPools: async () => [], getModelAliases: async () => mocks.aliases,
  getComboByName: async name => mocks.combos[name] || null, getProviderNodes: async () => [],
  validateApiKey: async () => true, updateProviderConnection: async () => {},
}));
vi.mock("@/lib/usageDb.js", () => ({
  saveRequestUsage: async () => {}, saveRequestDetail: mocks.details,
  appendRequestLog: async () => {}, trackPendingRequest: () => {},
}));
vi.mock("@/lib/network/connectionProxy", () => ({ resolveConnectionProxyConfig: async () => ({}), pickProxyPoolId: () => null }));
vi.mock("@/sse/services/tokenRefresh.js", () => ({ checkAndRefreshToken: async (_provider, credentials) => credentials, updateProviderCredentials: async () => {} }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.transport, hasEnabledProxy: () => false }));

const { handleChat } = await import("../../src/sse/handlers/chat.js");
const { initTranslators } = await import("../../open-sse/translator/index.js");
const { createResponsesWsSession } = await import("../../open-sse/handlers/responsesWs/session.js");
const { encodeTextFrame, WsFrameReader } = await import("../../open-sse/handlers/responsesWs/wsFrames.js");

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.aliases = {};
  mocks.combos = {};
  mocks.details.mockResolvedValue(undefined);
  vi.stubEnv("ENABLE_REQUEST_LOGS", "false");
  mocks.settings = { quotaAwareSelection: false, codexUltrafastConnectionId: "eligible", fallbackStrategy: "fill-first" };
  mocks.accounts = [
    { id: "ordinary", provider: "codex", authType: "oauth", isActive: true, priority: 1, accessToken: "ordinary-test" },
    { id: "eligible", provider: "codex", authType: "oauth", isActive: true, priority: 2, accessToken: "eligible-test", providerSpecificData: { enabledModels: ["gpt-6-astra", "gpt-6.1-sol"], chatgptAccountId: "test-workspace" } },
  ];
  mocks.transport.mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    const response = { id: "resp_test", model: body.model, status: "completed", service_tier: "ultrafast", output: [], usage: { input_tokens: 1, output_tokens: 1 } };
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress" } },
      { type: "response.output_text.delta", delta: "OK" },
      { type: "response.completed", response },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  await initTranslators();
});
afterEach(() => vi.unstubAllEnvs());

const post = body => handleChat(new Request("http://localhost/v1/responses", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-client" }, body: JSON.stringify(body) }));
it.each([
  ["responses", "gpt-6.3-astra(high)", "fast", "gpt-6.3-astra", "priority"],
  ["chat/completions", "gpt-6.1-terra-fast-high", undefined, "gpt-6.1-terra", "priority"],
  ["responses", "codex-auto-review-fast", undefined, "codex-auto-review", "priority"],
  ["chat/completions", "gpt-6.1-terra", "priority", "gpt-6.1-terra", "priority"],
  ["responses", "gpt-6-luna", undefined, "gpt-6-luna", undefined],
  ["responses", "gpt-6.2-sol-review", "fast", "gpt-6.2-sol", "priority"],
  ["chat/completions", "gpt-6-sol", "default", "gpt-6-sol", undefined],
  ["responses", "gpt-5.4", "fast", "gpt-5.5", undefined],
])("routes %s %s with opt-in tier %s", async (endpoint, id, service_tier, model, tier) => {
  const input = endpoint === "responses" ? { input: "OK" } : { messages: [{ role: "user", content: "OK" }] };
  const response = await handleChat(new Request(`http://localhost/v1/${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-client" },
    body: JSON.stringify({ model: `cx/${id}`, ...input, stream: true, service_tier }),
  }));
  expect(response.status).toBe(200);
  await response.text();
  const sent = JSON.parse(mocks.transport.mock.calls[0][1].body);
  expect(sent.model).toBe(model);
  expect(sent.service_tier).toBe(tier);
});

it.each(["cx/gpt-6.3-astra-fast(high)", "fast-combo"])('dispatches %s at priority without a tier field', async model => {
  mocks.accounts[0].providerSpecificData = { enabledModels: ["gpt-6.3-astra"] };
  mocks.combos["fast-combo"] = { name: "fast-combo", models: ["cx/gpt-6.3-astra-fast(xhigh)"] };
  const response = await post({ model, input: "OK", stream: true });
  expect(response.status).toBe(200);
  await response.text();
  expect(mocks.transport).toHaveBeenCalledTimes(1);
  const options = mocks.transport.mock.calls[0][1];
  expect(options.headers.Authorization).toBe("Bearer ordinary-test");
  expect(JSON.parse(options.body)).toMatchObject({
    model: "gpt-6.3-astra", service_tier: "priority", reasoning: { effort: model === "fast-combo" ? "xhigh" : "high" },
  });
});

it.each(["gpt-6.3-astra-fast(persistent)", "gpt-6.3-astra[1m]-fast-persistent"])('dispatches Persistent on %s with Responses Lite', async id => {
  const response = await post({ model: `cx/${id}`, input: "OK", stream: true });
  expect(response.status).toBe(200);
  await response.text();
  expect(mocks.transport).toHaveBeenCalledTimes(1);
  const options = mocks.transport.mock.calls[0][1];
  expect(options.headers["x-openai-internal-codex-responses-lite"]).toBe("true");
  expect(JSON.parse(options.body)).toMatchObject({
    model: "gpt-6.3-astra", service_tier: "priority", reasoning: { effort: "disabled", context: "all_turns" },
  });
});

it.each(["gpt-reserve-fast", "gpt-6.3-astra-fast(bogus)", "gpt-6.3-astra-fast-fast", "gpt-6.2-sol-fast(persistent)", "gpt-6.2-sol-fast-persistent", "gpt-6.3-astra-fast-high(persistent)"])('rejects invalid Fast route %s without remapping', async id => {
  const response = await post({ model: `cx/${id}`, input: "OK", stream: true });
  expect(response.status).toBe(400);
  expect(mocks.transport).not.toHaveBeenCalled();
});

const assertTransport = model => {
  expect(mocks.transport).toHaveBeenCalledTimes(1);
  const [url, options] = mocks.transport.mock.calls[0];
  expect(url).toBe("https://chatgpt.com/backend-api/codex/responses");
  expect(options.headers.Authorization).toBe("Bearer eligible-test");
  expect(options.headers["ChatGPT-Account-ID"]).toBe("test-workspace");
  expect(JSON.parse(options.body)).toMatchObject({ model, service_tier: "ultrafast", reasoning: { effort: "high" } });
};

it.each(["gpt-5.4-mini", "cx/gpt-5.4-mini", "cx/gpt-5.4-mini-review(high)", "cx/gpt-5.4-mini(compact_200k)", "openai/gpt-5-4-mini", "title-model", "removed-combo"])("rejects removed %s before remapping or upstream dispatch", async model => {
  mocks.aliases = { "title-model": "cx/gpt-5.4-mini" };
  mocks.combos = { "removed-combo": { name: "removed-combo", models: ["cx/gpt-5.4-mini"] } };
  const response = await post({ model, input: "OK", stream: true });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("Model removed");
  expect(mocks.transport).not.toHaveBeenCalled();
});

it("rejects the removed model in direct chat-core callers", async () => {
  const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
  const result = await handleChatCore({ body: { model: "gpt-5.4-mini" }, modelInfo: { provider: "openai", model: "gpt-5.4-mini" } });
  expect(result.response.status).toBe(400);
  expect(mocks.transport).not.toHaveBeenCalled();
});

it.each(["gpt-6-astra", "gpt-6.1-sol"])("dispatches dedicated %s through real chat core and executor", async model => {
  const response = await post({ model: `cx/${model}-ultrafast(high)`, input: "OK", stream: true });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('"type":"response.completed"');
  assertTransport(model);
});

it("dispatches a configured second account through the real Ultrafast executor", async () => {
  mocks.settings = { quotaAwareSelection: false, codexUltrafastConnectionIds: ["missing-first", "eligible"] };
  const response = await post({ model: "cx/gpt-6-astra-ultrafast(high)", input: "OK", stream: true });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('"type":"response.completed"');
  assertTransport("gpt-6-astra");
});

it.each([true, false])("completes a pinned Codex default-tier echo without claiming Ultrafast confirmation (stream=%s)", async stream => {
  mocks.transport.mockImplementationOnce(async (_url, options) => {
    const body = JSON.parse(options.body);
    const response = { id: "resp_echo", model: body.model, status: "completed", service_tier: "default", output: [], usage: { input_tokens: 1, output_tokens: 1 } };
    const events = [
      { type: "response.created", response: { ...response, status: "in_progress", service_tier: "auto" } },
      { type: "response.output_text.delta", delta: "OK" },
      { type: "response.completed", response },
    ];
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } });
  });
  const response = await post({ model: "cx/gpt-6.1-sol-ultrafast(high)", input: "OK", stream });
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain(stream ? '"type":"response.completed"' : '"status":"completed"');
  expect(text).toContain('"service_tier":"default"');
  expect(text).toContain('"service_tier_confirmation":"unverified"');
  expect(text).not.toContain("response.failed");
  assertTransport("gpt-6.1-sol");
  await vi.waitFor(() => expect(mocks.details).toHaveBeenCalledWith(expect.objectContaining({
    connectionId: "eligible",
    serviceTier: { requested: "ultrafast", returned: "default", confirmation: "unverified" },
  })));
});

it.each([true, false])("review: preserves default echo and uncertainty for Chat Completions (stream=%s)", async stream => {
  mocks.transport.mockImplementationOnce(async (_url, options) => {
    const body = JSON.parse(options.body);
    const response = { id: "resp_chat_echo", model: body.model, status: "completed", service_tier: "default", output: [], usage: { input_tokens: 1, output_tokens: 1 } };
    return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  });
  const response = await handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-client" },
    body: JSON.stringify({ model: "cx/gpt-6.1-sol-ultrafast(high)", messages: [{ role: "user", content: "OK" }], stream }),
  }));
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain('"service_tier":"default"');
  expect(text).toContain('"service_tier_confirmation":"unverified"');
  expect(text).not.toContain("response.failed");
  assertTransport("gpt-6.1-sol");
});

it("review: refuses redirects on the dedicated Codex request only", async () => {
  const { BaseExecutor } = await import("../../open-sse/executors/base.js");
  const executor = new BaseExecutor("codex", { baseUrl: "https://chatgpt.com/backend-api/codex/responses" });
  for (const tier of ["ultrafast", "priority"]) {
    const result = await executor.execute({ model: "gpt-6.1-sol", body: { model: "gpt-6.1-sol", service_tier: tier }, stream: true,
      credentials: { authType: "oauth", accessToken: "oauth-test" } });
    await result.response.text();
  }
  expect(mocks.transport.mock.calls[0][1].redirect).toBe("error");
  expect(mocks.transport.mock.calls[1][1].redirect).toBeUndefined();
});

it.each(["-high-high", "()", "(bogus)", "-persistent", "(persistent)", " -high", " (bogus)", "\t-xhigh"])("refuses malformed dedicated suffix %s before upstream dispatch", async suffix => {
  const response = await post({ model: `cx/gpt-6-astra-ultrafast${suffix}`, input: "OK", stream: true });
  expect(response.status).toBe(400);
  expect(mocks.transport).not.toHaveBeenCalled();
});

it("accepts max effort without changing the dedicated route", async () => {
  const response = await post({ model: "cx/gpt-6-astra-ultrafast-max", input: "OK", stream: true });
  expect(response.status).toBe(200);
  await response.text();
  const options = mocks.transport.mock.calls[0][1];
  expect(options.headers.Authorization).toBe("Bearer eligible-test");
  expect(JSON.parse(options.body)).toMatchObject({ model: "gpt-6-astra", service_tier: "ultrafast", reasoning: { effort: "max" } });
});

it.each(["-max ", "-high\t"])("preserves requested Ultrafast effort with trailing whitespace (%s)", async suffix => {
  const response = await post({ model: `cx/gpt-6-astra-ultrafast${suffix}`, input: "OK", stream: true });
  expect(response.status).toBe(200);
  await response.text();
  const options = mocks.transport.mock.calls[0][1];
  expect(options.headers.Authorization).toBe("Bearer eligible-test");
  expect(JSON.parse(options.body)).toMatchObject({ model: "gpt-6-astra", service_tier: "ultrafast", reasoning: { effort: suffix.trim().slice(1) } });
});

it.each(["audioInput", "videoInput"])("refuses unsupported %s instead of using a capacity adapter", async capability => {
  mocks.settings.capacityAdapter = { [capability]: { enabled: true, models: ["openai/gpt-6-astra"] } };
  const block = capability === "audioInput" ? { type: "input_audio", input_audio: { data: "AA==", format: "wav" } } : { type: "input_video", video_url: "data:video/mp4;base64,AA==" };
  const response = await post({ model: "cx/gpt-6-astra-ultrafast", input: [{ role: "user", content: [block] }], stream: true });
  expect(response.status).toBe(400);
  expect(await response.text()).toContain(capability);
  expect(mocks.transport).not.toHaveBeenCalled();
});

it.each(["audio/wav", "video/mp4"])("refuses unsupported native inline-file MIME %s", async mime => {
  const response = await post({ model: "cx/gpt-6-astra-ultrafast", input: [{ role: "user", content: [{ type: "input_file", file_data: `data:${mime};base64,AA==` }] }], stream: true });
  expect(response.status).toBe(400);
  expect(mocks.transport).not.toHaveBeenCalled();
});

it("translates Chat Completions through the real pinned Ultrafast executor", async () => {
  const response = await handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer test-client" },
    body: JSON.stringify({ model: "cx/gpt-6-astra-ultrafast-high", messages: [{ role: "user", content: "OK" }], stream: true }),
  }));
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).toContain("chat.completion.chunk");
  expect(text).toContain("[DONE]");
  assertTransport("gpt-6-astra");
});

it("preserves Ultrafast model, effort, and account on a real executor retry", async () => {
  const { CodexExecutor } = await import("../../open-sse/executors/codex.js");
  const executor = new CodexExecutor();
  executor.config = { ...executor.config, retry: { 503: { attempts: 1, delayMs: 0 } } };
  mocks.transport.mockResolvedValueOnce(new Response('event: error\ndata: {"error":{"message":"server_is_overloaded"}}\n\n', { headers: { "Content-Type": "text/event-stream" } }));
  const result = await executor.execute({ model: "gpt-6-astra-ultrafast-high", body: { model: "gpt-6-astra-ultrafast-high", input: "OK" }, stream: true, credentials: { connectionId: "eligible", availableAccountCount: 1, accessToken: "eligible-test", providerSpecificData: { chatgptAccountId: "test-workspace" } } });
  expect(await result.response.text()).toContain("response.completed");
  expect(mocks.transport).toHaveBeenCalledTimes(2);
  for (const [, options] of mocks.transport.mock.calls) {
    expect(options.headers.Authorization).toBe("Bearer eligible-test");
    expect(options.headers["ChatGPT-Account-ID"]).toBe("test-workspace");
    expect(JSON.parse(options.body)).toMatchObject({ model: "gpt-6-astra", service_tier: "ultrafast", reasoning: { effort: "high" } });
  }
});

it.each(["ultrafast", "default"])("completes WebSocket steering state after accepted response.done (%s)", async tier => {
  const encodeEvent = event => new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  let upstream;
  mocks.transport.mockImplementationOnce(async () => new Response(new ReadableStream({ start(controller) {
    upstream = controller;
    controller.enqueue(encodeEvent({ type: "response.created", response: { id: "resp_done", status: "in_progress" } }));
    controller.enqueue(encodeEvent({ type: "response.output_text.delta", delta: "OK" }));
  } }), { headers: { "Content-Type": "text/event-stream" } }));
  const socket = new EventEmitter(), events = [], reader = new WsFrameReader();
  socket.destroyed = false; socket.end = vi.fn();
  socket.write = bytes => { for (const frame of reader.push(bytes)) if (frame.opcode === 1) events.push(JSON.parse(frame.payload.toString())); };
  const session = createResponsesWsSession({ socket, req: { headers: { authorization: "Bearer test-client" } }, fetchLocalResponses: (_path, _headers, body) => post(body) });
  try {
    socket.emit("data", encodeTextFrame(JSON.stringify({ type: "response.create", model: "cx/gpt-6-astra-ultrafast-high", input: "OK", stream_id: "done-turn" }), { mask: true }));
    await vi.waitFor(() => expect(events.some(event => event.type === "response.created")).toBe(true));
    socket.emit("data", encodeTextFrame(JSON.stringify({ type: "response.steer", previous_response_id: "resp_done", input: "Use the tool result" }), { mask: true }));
    await vi.waitFor(() => expect(events.some(event => event.type === "response.steer.accepted")).toBe(true));
    upstream.enqueue(encodeEvent({ type: "response.output_item.done", item: { type: "function_call", id: "fc_done", call_id: "call_done", name: "lookup", arguments: "{}" } }));
    upstream.enqueue(encodeEvent({ type: "response.done", response: { id: "resp_done", model: "gpt-6-astra", status: "completed", service_tier: tier, output: [], usage: { input_tokens: 1, output_tokens: 1 } } }));
    upstream.close();
    await vi.waitFor(() => expect(events.some(event => event.type === "response.steer.pending")).toBe(true));
    expect(events.find(event => event.type === "response.completed" && event.stream_id === "done-turn").response).toMatchObject({
      service_tier: tier, service_tier_confirmation: "unverified",
    });
    expect(session.state.responses.get("resp_done").status).toBe("completed");
    expect(session.state.pending[0].status).toBe("pending_input");
    expect(events.find(event => event.type === "response.steer.pending").required_input).toEqual([{ type: "function_call_output", call_id: "call_done", name: "lookup" }]);
    assertTransport("gpt-6-astra");
  } finally { socket.emit("close"); }
});

it("preserves the dedicated route through a Responses WebSocket turn", async () => {
  const socket = new EventEmitter();
  const events = [], reader = new WsFrameReader();
  socket.destroyed = false; socket.end = vi.fn();
  socket.write = bytes => { for (const frame of reader.push(bytes)) if (frame.opcode === 1) events.push(JSON.parse(frame.payload.toString())); };
  createResponsesWsSession({ socket, req: { headers: { authorization: "Bearer test-client" } }, fetchLocalResponses: (_path, _headers, body) => post(body) });
  try {
    socket.emit("data", encodeTextFrame(JSON.stringify({ type: "response.create", model: "cx/gpt-6-astra-ultrafast-high", input: "OK", stream_id: "test-turn" }), { mask: true }));
    await vi.waitFor(() => expect(events.some(event => event.type === "response.completed")).toBe(true));
    assertTransport("gpt-6-astra");
    expect(events.find(event => event.type === "response.completed").stream_id).toBe("test-turn");
  } finally { socket.emit("close"); }
});
