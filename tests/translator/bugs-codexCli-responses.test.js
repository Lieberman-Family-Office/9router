// Real Codex CLI requests (OpenAI Responses API: { input:[], instructions }) → providers.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { CodexExecutor } from "../../open-sse/executors/codex.js";

const R2O = (body) => translateRequest(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "m", body, true, null, null);
const O2R = (body) => translateRequest(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, "m", body, true, null, null);

describe("Codex CLI Responses → OpenAI", () => {
  // openai-responses.js:103 — function_call with empty name skipped, can leave tool_calls: []
  // KNOWN BUG: empty tool_calls array is rejected by OpenAI/Codex
  it.fails("assistant has no empty tool_calls array when all names are empty", () => {
    const out = R2O({
      input: [
        { type: "function_call", call_id: "c1", name: "", arguments: "{}" },
      ],
    });
    const asst = out.messages.find((m) => m.role === "assistant" && m.tool_calls);
    expect(asst?.tool_calls?.length ?? 0, "empty tool_calls[] produced").toBeGreaterThan(0);
  });

  it("function_call arguments end up as a string", () => {
    const out = R2O({
      input: [{ type: "function_call", call_id: "c1", name: "f", arguments: { a: 1 } }],
    });
    const asst = out.messages.find((m) => m.tool_calls);
    expect(typeof asst.tool_calls[0].function.arguments).toBe("string");
  });

  // openai-responses.js:75-77 — input_image uses file_id as raw url
  // KNOWN BUG
  it.fails("input_image with file_id is not used as a raw url", () => {
    const out = R2O({
      input: [{ type: "message", role: "user", content: [
        { type: "input_image", file_id: "file-abc" },
      ] }],
    });
    const userMsg = out.messages.find((m) => m.role === "user");
    const img = Array.isArray(userMsg?.content) ? userMsg.content.find((c) => c.type === "image_url") : null;
    // A bare file_id is not a valid image URL
    expect(img?.image_url?.url === "file-abc").toBe(false);
  });
});

describe("OpenAI → Codex Responses (reverse)", () => {
  it("maps developer messages to Responses API instructions", () => {
    const out = O2R({
      messages: [
        { role: "developer", content: "Follow the project rules." },
        { role: "user", content: "Hello" },
      ],
    });

    expect(out.instructions).toBe("Follow the project rules.");
    expect(out.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] },
    ]);
  });

  it("preserves the entire leading instruction block in order, including repeated text", () => {
    const out = O2R({ messages: [
      { role: "system", content: "Base" },
      { role: "developer", content: [{ type: "text", text: "Project" }, { type: "text", text: "Rules" }] },
      { role: "system", content: "" },
      { role: "system", content: "Base" },
      { role: "user", content: "Question" },
    ] });
    expect(out.instructions).toBe("Base\n\nProject\nRules\n\nBase");
    expect(out.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Question" }] },
    ]);
  });

  it("keeps later instructions in place with their roles and does not promote conversation text", () => {
    const out = O2R({ messages: [
      { role: "developer", content: "First" },
      { role: "user", content: "user data" },
      { role: "system", content: "Second" },
      { role: "assistant", content: null, tool_calls: [
        { id: "call_one", type: "function", function: { name: "inspect", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: "call_one", content: "tool data" },
      { role: "developer", content: [{ type: "text", text: "Third" }] },
      { role: "user", content: "next" },
    ] });
    expect(out.instructions).toBe("First");
    expect(out.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "user data" }] },
      { type: "message", role: "system", content: [{ type: "input_text", text: "Second" }] },
      { type: "function_call", name: "inspect", arguments: "{}", call_id: "call_one" },
      { type: "function_call_output", call_id: "call_one", output: "tool data" },
      { type: "message", role: "developer", content: [{ type: "input_text", text: "Third" }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
    ]);
  });

  it.each(["high", "xhigh"])("keeps instructions ordered through the Astra %s executor", (effort) => {
    const model = "gpt-6.3-astra";
    const translated = translateRequest(FORMATS.OPENAI, FORMATS.OPENAI_RESPONSES, model, {
      messages: [
        { role: "system", content: "Base" },
        { role: "system", content: "Workspace" },
        { role: "developer", content: "Project" },
        { role: "user", content: "Question" },
        { role: "system", content: "Correction" },
        { role: "developer", content: "Scope" },
        { role: "user", content: "Continue" },
      ],
      reasoning_effort: effort,
    }, true, {}, "codex");
    const out = new CodexExecutor().transformRequest(model, translated, true, {});
    expect(out.instructions).toBe("");
    expect(out.input[0]).toMatchObject({ type: "additional_tools", role: "developer" });
    expect(out.input.slice(1).map(item => [item.role, item.content[0].text])).toEqual([
      ["developer", "Base\n\nWorkspace\n\nProject"],
      ["user", "Question"], ["system", "Correction"], ["developer", "Scope"], ["user", "Continue"],
    ]);
    expect(out.reasoning.effort).toBe(effort);
  });

  it("retains Codex prefix normalization without relabeling a later system turn", () => {
    const model = "gpt-6.3-astra";
    const input = [
      { role: "system", content: "Base" },
      { role: "developer", content: "Project" },
      { role: "system", content: "More" },
      { role: "user", content: "Question" },
      { role: "system", content: "Later" },
    ];
    const out = new CodexExecutor().transformRequest(model, { model, input }, true, {});
    expect(out.input[0].type).toBe("additional_tools");
    expect(out.input[1]).toMatchObject({ type: "message", role: "developer" });
    expect(out.input.slice(2).map(item => [item.role, item.content])).toEqual([
      ["developer", "Base"], ["developer", "Project"], ["developer", "More"], ["user", "Question"], ["system", "Later"],
    ]);
  });

  it("does not hoist the first instruction when it arrives after a user turn", () => {
    const out = O2R({ messages: [
      { role: "user", content: "first" },
      { role: "developer", content: "late" },
    ] });
    expect(out.instructions).toBe("");
    expect(out.input.map(item => item.role)).toEqual(["user", "developer"]);
  });

  // openai-responses.js:13 — clampCallId NOT applied on Responses→Chat; but here Chat→Responses must clamp
  it("call_id longer than 64 chars is clamped", () => {
    const longId = "call_" + "x".repeat(80);
    const out = O2R({
      messages: [
        { role: "assistant", content: null, tool_calls: [
          { id: longId, type: "function", function: { name: "f", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: longId, content: "ok" },
      ],
    });
    const fc = out.input.find((i) => i.type === "function_call");
    expect(fc.call_id.length).toBeLessThanOrEqual(64);
  });
});
