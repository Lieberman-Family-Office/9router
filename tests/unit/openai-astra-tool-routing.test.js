import { expect, it, vi } from "vitest";
import "../translator/registerAll.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}), saveRequestDetail: vi.fn(async () => {}),
}));

it("sends Astra's tool and effort to Responses and streams the function call back as Chat", async () => {
  const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "ping", arguments: "" };
  const events = [
    { type: "response.created", response: { id: "resp_1" } },
    { type: "response.output_item.added", output_index: 0, item },
    { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: "{}" },
    { type: "response.output_item.done", output_index: 0, item: { ...item, arguments: "{}" } },
    { type: "response.completed", response: { id: "resp_1", status: "completed" } },
  ];
  let sent;
  const execute = vi.spyOn(DefaultExecutor.prototype, "execute").mockImplementation(async function ({ model, body, credentials, stream }) {
    const url = this.buildUrl(model, stream, 0, credentials);
    sent = { url, body: this.transformRequest(model, body, stream, credentials) };
    return { url, headers: {}, transformedBody: sent.body, response: new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } }) };
  });
  try {
    const model = "gpt-6.3-astra(high)";
    const result = await handleChatCore({ modelInfo: { provider: "openai", model }, credentials: {}, sourceFormatOverride: "openai",
      body: { model, stream: true, messages: [{ role: "user", content: "Call ping." }], tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }] },
    });
    const stream = await result.response.text();
    expect(sent.url).toBe("https://api.openai.com/v1/responses");
    expect(sent.body).toMatchObject({ model: "gpt-6.3-astra", reasoning: { effort: "high" }, tools: [{ type: "function", name: "ping" }], input: expect.any(Array) });
    expect(sent.body).not.toHaveProperty("reasoning_effort");
    const chunks = stream.split("\n").filter(l => l.startsWith("data: {")).map(l => JSON.parse(l.slice(6)));
    const calls = chunks.flatMap(c => c.choices?.[0]?.delta?.tool_calls || []);
    expect(calls.some(c => c.id === "call_1" && c.function?.name === "ping")).toBe(true);
    expect(calls.map(c => c.function?.arguments).join("")).toBe("{}");
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === "tool_calls")).toBe(true);
  } finally { execute.mockRestore(); }
});
