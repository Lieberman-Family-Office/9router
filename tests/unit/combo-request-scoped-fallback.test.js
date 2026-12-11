import { describe, expect, it, vi } from "vitest";
import { handleComboChat } from "../../open-sse/services/combo.js";

const models = ["provider-a/model-a", "provider-b/model-b"];
const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const error = (status, message) => Response.json({ error: { message } }, { status });

function run(handleSingleModel) {
  return handleComboChat({ body: { messages: [] }, models, log, handleSingleModel, comboStrategy: "fallback" });
}

describe("combo fallback for client errors", () => {
  it.each([400, 422])("returns an ordinary %i without trying a healthy backup", async (status) => {
    const first = error(status, "Request validation failed");
    const dispatch = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(Response.json({ choices: [] }));
    expect(await run(dispatch)).toBe(first);
    expect(dispatch.mock.calls.map(([, model]) => model)).toEqual([models[0]]);
  });

  it("advances to a backup after a non-quota 413", async () => {
    const backup = Response.json({ choices: [{ message: { content: "served by member b" } }] });
    const dispatch = vi.fn().mockResolvedValueOnce(error(413, "Payload too large")).mockResolvedValueOnce(backup);
    expect(await run(dispatch)).toBe(backup);
    expect(dispatch.mock.calls.map(([, model]) => model)).toEqual(models);
  });

  it.each([413, 503])("returns the first 413 when the backup fails with %i", async (status) => {
    const first = error(413, "Payload too large");
    const backup = error(status, status === 413 ? "Body exceeds endpoint limit" : "Service unavailable");
    const dispatch = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(backup);
    expect(await run(dispatch)).toBe(first);
    expect(dispatch.mock.calls.map(([, model]) => model)).toEqual(models);
  });
});
