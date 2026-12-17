/**
 * ChatGPT Codex OAuth only accepts a subset of model ids.
 * OpenAI Platform / Codex-CLI defaults (gpt-5, gpt-5.4, gpt-4o, o3, …) 400 with:
 *   "The '…' model is not supported when using Codex with a ChatGPT account."
 *
 * Fast eligibility: openai/codex codex-rs/models-manager/models.json, 2026-12-16.
 * Only models advertising priority or the legacy fast speed tier qualify.
 */
import { getModelServiceTier, getModelUpstreamId, splitCodexEffortSuffix } from "../config/providerModels.js";

export const CODEX_CHATGPT_DEFAULT_MODEL = "gpt-5.5";

// ponytail: pinned Codex catalog; refresh from models.json when new tiers ship.
const CODEX_FAST_MODELS = new Set([
  "gpt-6.3-astra",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "codex-auto-review",
  "gpt-6.2-sol",
  "gpt-6.2-astra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  CODEX_CHATGPT_DEFAULT_MODEL,
]);

const CODEX_CHATGPT_ALLOWED = new Set([...CODEX_FAST_MODELS, "gpt-5.3-codex-spark"]);

function normalizeCodexModelId(model) {
  if (!model || typeof model !== "string") return "";
  const upstream = getModelUpstreamId("cx", model).replace(/\([^()]+\)\s*$/, "");
  return splitCodexEffortSuffix(upstream).model;
}

export function supportsCodexFastMode(model) {
  return getModelServiceTier("cx", model) !== "ultrafast" && CODEX_FAST_MODELS.has(normalizeCodexModelId(model));
}

/**
 * Map a client model id to one ChatGPT Codex OAuth accepts.
 * Returns `{ model, remappedFrom }` when changed, else `{ model, remappedFrom: null }`.
 */
export function resolveCodexChatGptModel(model) {
  const normalized = normalizeCodexModelId(model);
  if (!normalized) {
    return { model: CODEX_CHATGPT_DEFAULT_MODEL, remappedFrom: model || null };
  }
  if (CODEX_CHATGPT_ALLOWED.has(normalized) || getModelServiceTier("cx", model) === "ultrafast") {
    return { model, remappedFrom: null };
  }
  return { model: CODEX_CHATGPT_DEFAULT_MODEL, remappedFrom: model };
}
