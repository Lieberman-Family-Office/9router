import { describe, expect, it } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { getProviderModels, getModelServiceTier, getModelUpstreamId } from "../../open-sse/config/providerModels.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { augmentModelsWithCapacityAdapter } from "../../open-sse/services/capacityAdapter.js";
import { resolveCodexChatGptModel } from "../../open-sse/providers/codexChatGptModels.js";

function streamFromText(text) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

describe("Codex fast tier and capacity handling", () => {
  it.each([
    "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra",
    "gpt-6-astra", "gpt-6-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-5.6-terra",
    "gpt-5.6-luna", "gpt-5.5", "codex-auto-review", "gpt-6.2-astra-review", "gpt-6-sol[1m]",
  ])("advertises Fast for %s without changing its ChatGPT target", model => {
    expect(resolveCodexChatGptModel(model).remappedFrom).toBeNull();
    const fast = `${model}-fast`;
    expect(getModelServiceTier("cx", `${fast}(high)`)).toBe("priority");
    expect(getModelUpstreamId("cx", `${fast}-high`)).toBe(`${getModelUpstreamId("cx", model)}-high`);
    expect(getCapabilitiesForModel("cx", model).supportsFastMode).toBe(true);
    expect(getCapabilitiesForModel("cx", `${fast}(high)`)).toEqual(getCapabilitiesForModel("cx", model));
    const executor = new CodexExecutor();
    for (const service_tier of ["fast", "priority"]) {
      const body = executor.transformRequest(model, { model, input: "hi", service_tier }, true, {});
      expect(body.service_tier).toBe("priority");
    }
    expect(executor.transformRequest(model, { model, input: "hi" }, true, {})).not.toHaveProperty("service_tier");
  });

  it("keeps unsupported Reserve standard and normalizes max reasoning to xhigh", () => {
    const executor = new CodexExecutor();
    const body = executor.transformRequest("gpt-reserve", {
      model: "gpt-reserve",
      input: "hi",
      reasoning_effort: "max",
      service_tier: "fast",
    }, true, {});

    expect(body).not.toHaveProperty("service_tier");
    expect(body.reasoning.effort).toBe("xhigh");
  });

  it.each([undefined, "default", "flex", "auto", "invalid"])("does not opt into Fast when client sends %s", (tier) => {
    const body = new CodexExecutor().transformRequest("gpt-6.1-sol", {
      model: "gpt-6.1-sol",
      input: "hi",
      ...(tier ? { service_tier: tier } : {}),
    }, true, {});

    expect(body.service_tier).toBe(tier === "flex" ? "flex" : undefined);
  });

  it.each(["gpt-6-astra", "gpt-6.1-sol"])("requests subscription Ultrafast for the dedicated %s route only", (model) => {
    const executor = new CodexExecutor();
    expect(getProviderModels("cx").find(entry => entry.id === `${model}-ultrafast`)).toMatchObject({ upstreamModelId: model, serviceTier: "ultrafast" });
    expect(resolveCodexChatGptModel(`${model}-ultrafast(high)`)).toEqual({ model: `${model}-ultrafast(high)`, remappedFrom: null });
    const dedicated = executor.transformRequest(`${model}-ultrafast(high)`, {
      model, input: "hi", service_tier: "priority",
    }, true, {});
    expect(dedicated.model).toBe(model);
    expect(dedicated.service_tier).toBe("ultrafast");
    const normal = executor.transformRequest(model, {
      model, input: "hi", service_tier: "ultrafast",
    }, true, {});
    expect(normal).not.toHaveProperty("service_tier");
  });

  it.each(["gpt-6-astra", "gpt-6.1-sol"])("canonicalizes hyphen reasoning without losing the dedicated %s route", model => {
    const dedicated = `${model}-ultrafast-xhigh`;
    expect(getModelServiceTier("cx", dedicated)).toBe("ultrafast");
    expect(getModelUpstreamId("cx", dedicated)).toBe(`${model}-xhigh`);
    expect(resolveCodexChatGptModel(dedicated)).toEqual({ model: dedicated, remappedFrom: null });
    const body = new CodexExecutor().transformRequest(dedicated, { model: dedicated, input: "OK" }, true, {});
    expect(body.model).toBe(model);
    expect(body.reasoning.effort).toBe("xhigh");
    expect(body.service_tier).toBe("ultrafast");
  });

  it.each(["gpt-6-astra", "gpt-6.1-sol"])("retains %s PDF capabilities and context on the Ultrafast route", model => {
    const dedicated = `cx/${model}-ultrafast(high)`;
    const caps = getCapabilitiesForModel("cx", `${model}-ultrafast(high)`);
    expect(caps.pdf).toBe(true);
    expect(caps.vision).toBe(true);
    expect(caps.contextWindow).toBe(372000);
    expect(augmentModelsWithCapacityAdapter([dedicated], new Set(["pdf"]), { capacityAdapter: { pdf: { enabled: true, models: ["codex/gpt-6-astra"] } } })).toEqual([dedicated]);
  });

  it("uses ChatGPT workspace header fallback", () => {
    const executor = new CodexExecutor();
    const headers = executor.buildHeaders({
      accessToken: "token",
      connectionId: "conn_1",
      providerSpecificData: { chatgptAccountId: "acct_1" },
    });

    expect(headers["ChatGPT-Account-ID"]).toBe("acct_1");
  });

  it("classifies 200-SSE model capacity as account fallback", async () => {
    const executor = new CodexExecutor();
    const response = new Response(streamFromText([
      "event: error",
      'data: {"error":{"message":"Selected model is at capacity. Please try a different model."}}',
      "",
    ].join("\n")), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const peek = await executor._peekSseTransientError(response);
    expect(peek.accountFallback).toBe(true);
    expect(peek.message).toBe("Selected model is at capacity. Please try a different model.");
  });

  it("reassembles normal SSE after peeking", async () => {
    const executor = new CodexExecutor();
    const text = [
      "event: response.output_text.delta",
      'data: {"type":"response.output_text.delta","delta":"OK"}',
      "",
    ].join("\n");
    const response = new Response(streamFromText(text), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

    const peek = await executor._peekSseTransientError(response);
    expect(peek.matched).toBeNull();
    await expect(new Response(peek.replacementBody).text()).resolves.toBe(text);
  });
});

describe("Codex reasoning normalization", () => {
  it.each([
    ["gpt-5.6-sol", "max", "max"],
    ["gpt-5.6-terra", "max", "max"],
    ["gpt-5.6-luna", "max", "max"],
    ["gpt-5.6-luna", "xhigh", "xhigh"],
  ])("normalizes %s effort %s to %s", (model, effort, expected) => {
    const body = new CodexExecutor().transformRequest(model, {
      model,
      input: "hi",
      reasoning: { effort },
    }, true, {});

    expect(body.reasoning.effort).toBe(expected);
  });

  it("resolves review models before applying the reasoning matrix", () => {
    const body = new CodexExecutor().transformRequest("gpt-5.6-terra-review", {
      model: "gpt-5.6-terra-review",
      input: "hi",
      reasoning_effort: "max",
    }, true, {});

    expect(body.model).toBe("gpt-5.6-terra");
    expect(body.reasoning.effort).toBe("max");
  });

  it("strips reasoning.mode pro on transformRequest (Codex OAuth rejects it)", () => {
    const body = new CodexExecutor().transformRequest("gpt-6-astra", {
      model: "gpt-6-astra",
      input: "hi",
      reasoning: { effort: "high", mode: "pro" },
    }, true, {});

    expect(body.reasoning).toEqual({ effort: "high" });
  });

  it("preserves reasoning.mode standard on transformRequest", () => {
    const body = new CodexExecutor().transformRequest("gpt-6-astra", {
      model: "gpt-6-astra",
      input: "hi",
      reasoning: { effort: "high", mode: "standard" },
    }, true, {});

    expect(body.reasoning).toMatchObject({ effort: "high", mode: "standard" });
  });
});
