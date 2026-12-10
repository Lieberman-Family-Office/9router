import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  buildModelsList: vi.fn(),
}));

vi.mock("../../src/app/api/v1/models/route.js", () => ({
  buildModelsList: mocks.buildModelsList,
}));

const { GET } = await import("../../src/app/api/v1/models/[...model]/route.js");

const { GET: getInfo } = await import("../../src/app/api/v1/models/info/route.js");
const { getCapabilitiesForModel, aggregateComboCapabilities } = await import("../../open-sse/providers/capabilities.js");
const verified = "cc/claude-opus-5-5(high)";

function lookupInfo(id, kind) {
  const query = new URLSearchParams({ id });
  if (kind) query.set("kind", kind);
  return getInfo(new Request(`https://router.test/v1/models/info?${query}`));
}

describe("native async tool metadata", () => {
  it("identifies the verified native Messages route", async () => {
    const response = await lookupInfo(verified);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      id: verified, endpoint: "/v1/messages", capabilities: { async_tools: { supported: true } },
    });
  });

  it.each([
    ["cc/claude-opus-5-5", "llm", 200],
    ["cc/claude-sonnet-5", "llm", 200],
    ["kr/claude-opus-5-5", "llm", 200],
    ["cc/claude-opus-5-5(low)", "llm", 404],
    ["claude/claude-opus-5-5(high)", "llm", 404],
    ["my-combo", "llm", 404],
    [verified, "image", 404],
  ])("does not advertise native async tools for %s (%s)", async (id, kind, status) => {
    const response = await lookupInfo(id, kind);
    expect(response.status).toBe(status);
    expect(await response.json()).not.toHaveProperty("capabilities.async_tools");
  });

  it("keeps the claim out of generic model and combo capabilities", () => {
    expect(getCapabilitiesForModel("cc", "claude-opus-5-5(high)")).not.toHaveProperty("async_tools");
    expect(aggregateComboCapabilities([verified])).not.toHaveProperty("async_tools");
  });
});

const chatModel = {
  id: "cc/claude-sonnet-5",
  object: "model",
  owned_by: "cc",
  context_length: 1_000_000,
};

function params(model) {
  return { params: Promise.resolve({ model }) };
}

describe("GET /v1/models/{id}", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retrieves a provider-prefixed model ID split across URL path segments", async () => {
    mocks.buildModelsList.mockResolvedValue([chatModel]);

    const response = await GET(new Request("https://router.test/v1/models/cc/claude-sonnet-5"), params(["cc", "claude-sonnet-5"]));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(chatModel);
    expect(mocks.buildModelsList).toHaveBeenCalledWith(["llm"]);
  });

  it("also handles a decoded slash in a single catch-all segment", async () => {
    mocks.buildModelsList.mockResolvedValue([chatModel]);

    const response = await GET(new Request("https://router.test/v1/models/cc%2Fclaude-sonnet-5"), params(["cc/claude-sonnet-5"]));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(chatModel);
  });

  it("keeps capability-list routes unchanged", async () => {
    const imageModel = { id: "image/gpt-image-1", object: "model", owned_by: "image" };
    mocks.buildModelsList.mockResolvedValue([imageModel]);

    const response = await GET(new Request("https://router.test/v1/models/image"), params(["image"]));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ object: "list", data: [imageModel] });
    expect(mocks.buildModelsList).toHaveBeenCalledWith(["image"]);
  });

  it("returns an OpenAI-style model_not_found response for an unknown model", async () => {
    mocks.buildModelsList.mockResolvedValue([chatModel]);

    const response = await GET(new Request("https://router.test/v1/models/cc/missing-model"), params(["cc", "missing-model"]));
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.error).toMatchObject({
      type: "invalid_request_error",
      code: "model_not_found",
    });
  });
});
