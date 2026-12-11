import { afterEach, expect, it, vi } from "vitest";
import { loadRuntimeDep } from "../../open-sse/services/lazyRuntime.js";
import { isClaudeTlsReady } from "../../open-sse/services/claudeTlsClient.js";

vi.mock("../../open-sse/services/lazyRuntime.js", () => ({ loadRuntimeDep: vi.fn().mockResolvedValue({}) }));
afterEach(() => vi.unstubAllEnvs());

it("keeps managed Claude requests on native TLS without loading runtime packages", () => {
  vi.stubEnv("NINEROUTER_CLAUDE_NATIVE_TLS", "1");
  expect(isClaudeTlsReady()).toBe(false);
  expect(loadRuntimeDep).not.toHaveBeenCalled();
});
