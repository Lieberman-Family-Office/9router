// Unified thinking normalization: extract client intent → apply provider-native format.
// Config-driven: thinking format/limits come from capabilities.js + registry transport,
// never hardcoded per-model here. See .docs/thinking/plan.md MATRIX VI-A.

import { getCapabilitiesForModel } from "../../providers/capabilities.js";
import { getThinkingLevels } from "../../providers/thinkingLevels.js";
import { CODEX_PERSISTENT } from "../../providers/registry/codex.js";
import { PROVIDERS } from "../../providers/index.js";
import { LEVEL_TO_BUDGET, budgetToLevel, effortToBudget, effortToThinkingLevel } from "./thinking.js";
import {
  parseReasoningConfigToken,
  mergeReasoningConfig,
  applyReasoningConfigToBody,
  pickReasoningConfig,
} from "./reasoningConfig.js";
import {
  parseOrchestrationToken,
  mergeMultiAgent,
  mergeContextManagement,
  applyMultiAgentIncompatibilities,
} from "./orchestrationConfig.js";
import {
  parseTextConfigToken,
  mergeTextConfig,
  applyTextConfigToBody,
  pickTextConfig,
} from "./textConfig.js";

// Map a target wire-format to its native thinking format (when capability has none).
const FORMAT_TO_NATIVE = {
  openai: "openai",
  "openai-responses": "openai",
  "openai-response": "openai",
  codex: "openai",
  claude: "claude-budget",
  gemini: "gemini-budget",
  "gemini-cli": "gemini-budget",
  vertex: "gemini-budget",
  antigravity: "gemini-budget",
  kiro: "kiro",
  commandcode: "commandcode",
};

// Strip a trailing thinking suffix "model(value)" → "model" (no-op when absent).
export function stripThinkingSuffix(model) {
  if (typeof model !== "string") return model;
  const m = model.match(/^(.*)\([^()]+\)\s*$/);
  return m ? m[1].trim() : model;
}

function parseThinkingToken(raw) {
  if (raw === "none" || raw === "off") return { mode: "none" };
  if (raw === "auto") return { mode: "auto" };
  if (/^\d+$/.test(raw)) return { mode: "budget", budget: Number(raw) };
  if (raw === CODEX_PERSISTENT.level || LEVEL_TO_BUDGET[raw] !== undefined) return { mode: "level", level: raw };
  return null;
}

// Parse model-name suffix "model(value)" → { cleanModel, override, reasoningConfig, orchestration, textConfig }.
// value tokens (comma/plus): effort | budget | thinking auto/none |
// reasoning.mode/context/summary tokens | text.verbosity (verbosity_low|…) |
// multi-agent (ma, ma:N) | compact:N.
// No "ultra" — wire effort enum is none|minimal|low|medium|high|xhigh|max.
export function parseSuffix(model) {
  const empty = {
    cleanModel: model,
    override: null,
    reasoningConfig: null,
    reasoningMode: null,
    orchestration: null,
    textConfig: null,
  };
  if (typeof model !== "string") return empty;
  const m = model.match(/^(.*)\(([^()]+)\)\s*$/);
  if (!m) return { ...empty, cleanModel: model };
  const cleanModel = m[1].trim();
  const parts = m[2].split(/[,+]/).map((p) => p.trim().toLowerCase()).filter(Boolean);
  const reasoningConfig = {};
  const orchestration = {};
  const textConfig = {};
  let thinkingRaw = null;
  for (const part of parts) {
    const rc = parseReasoningConfigToken(part);
    if (rc) {
      Object.assign(reasoningConfig, rc);
      continue;
    }
    const tc = parseTextConfigToken(part);
    if (tc) {
      Object.assign(textConfig, tc);
      continue;
    }
    const orch = parseOrchestrationToken(part);
    if (orch) {
      if (orch.multiAgent) {
        orchestration.multiAgent = {
          ...(orchestration.multiAgent || {}),
          ...orch.multiAgent,
          enabled: true,
        };
      }
      if (orch.contextManagement) orchestration.contextManagement = orch.contextManagement;
      continue;
    }
    if (thinkingRaw === null) thinkingRaw = part;
  }
  const override = thinkingRaw === null ? null : parseThinkingToken(thinkingRaw);
  const hasReasoning = Object.keys(reasoningConfig).length > 0;
  const hasOrch = Object.keys(orchestration).length > 0;
  const hasText = Object.keys(textConfig).length > 0;
  // Unknown sole token (e.g. legacy "ultra"): strip suffix, no override.
  if (thinkingRaw !== null && override === null && !hasReasoning && !hasOrch && !hasText) {
    return {
      cleanModel,
      override: null,
      reasoningConfig: null,
      reasoningMode: null,
      orchestration: null,
      textConfig: null,
    };
  }
  return {
    cleanModel,
    override,
    reasoningConfig: hasReasoning ? reasoningConfig : null,
    reasoningMode: reasoningConfig.mode || null,
    orchestration: hasOrch ? orchestration : null,
    textConfig: hasText ? textConfig : null,
  };
}

// Extract unified thinking intent from a request body (post-translation, mixed shapes).
// Returns { mode, budget?, level? } or null when no thinking intent present.
export function extractThinking(body) {
  if (!body || typeof body !== "object") return null;

  // Claude output_config.effort (explicit) — priority over adaptive thinking
  const oc = body.output_config?.effort;
  if (typeof oc === "string" && oc) {
    const e = oc.toLowerCase();
    if (e === "none" || e === "off") return { mode: "none" };
    if (e === "auto") return { mode: "auto" };
    return { mode: "level", level: e };
  }

  // OpenAI chat / Responses shape — check effort first (zai sends both thinking object and reasoning.effort)
  const effort = body.reasoning_effort ?? (typeof body.reasoning === "object" ? body.reasoning?.effort : null);
  if (typeof effort === "string" && effort) {
    const e = effort.toLowerCase();
    if (e === "none" || e === "off") return { mode: "none" };
    if (e === "auto") return { mode: "auto" };
    return { mode: "level", level: e };
  }

  // Claude shape
  const t = body.thinking;
  if (t && typeof t === "object") {
    if (t.type === "disabled") return { mode: "none" };
    if (t.type === "adaptive" || t.type === "enabled") {
      const budget = Number(t.budget_tokens);
      if (Number.isFinite(budget) && budget > 0) return { mode: "budget", budget };
      return { mode: "auto" };
    }
  }

  // Gemini shape (top-level, generationConfig, or request envelope)
  const tc = body.thinkingConfig || body.generationConfig?.thinkingConfig || body.request?.generationConfig?.thinkingConfig;
  if (tc && typeof tc === "object") {
    if (typeof tc.thinkingLevel === "string") return { mode: "level", level: tc.thinkingLevel.toLowerCase() };
    const tb = Number(tc.thinkingBudget);
    if (Number.isFinite(tb)) {
      if (tb === 0) return { mode: "none" };
      if (tb < 0) return { mode: "auto" };
      return { mode: "budget", budget: tb };
    }
  }

  // Qwen shape
  if (body.enable_thinking === false) return { mode: "none" };
  if (body.enable_thinking === true) {
    const tb = Number(body.thinking_budget);
    if (Number.isFinite(tb) && tb > 0) return { mode: "budget", budget: tb };
    return { mode: "auto" };
  }

  return null;
}

// Capture thinking intent from a body before format translation strips it.
// Besides the effort, records whether an OpenAI-shaped client wants the thinking
// text itself: Claude returns it only with thinking.display "summarized", a field
// OpenAI has no equivalent for, so the intent cannot survive translation on its own.
export function captureThinking(body) {
  const cfg = extractThinking(body);
  if (!cfg || cfg.mode === "none") return cfg;
  const display = openAIThinkingDisplay(body);
  return display ? { ...cfg, display } : cfg;
}

function openAIThinkingDisplay(body) {
  // Responses API: reasoning.summary is the explicit request for reasoning text.
  if (body.reasoning && typeof body.reasoning === "object") {
    const summary = body.reasoning.summary;
    return typeof summary === "string" && summary && summary !== "none" ? "summarized" : undefined;
  }
  // Chat Completions has no summary knob. A client setting reasoning_effort is
  // asking for reasoning, and reasoning_content is how it would receive it.
  if (typeof body.reasoning_effort === "string") return "summarized";
  return undefined;
}

const NATIVE_ONLY_FORMATS = new Set(["gemini-level", "gemini-budget", "claude-budget", "claude-adaptive", "kiro"]);

// Self-hosted gateways (vLLM/SGLang) validate thinking.budget_tokens; first-party
// DeepSeek ignores it. Only dynamic compat nodes opt into the passthrough.
const isOpenAICompatibleNode = (provider) => String(provider || "").startsWith("openai-compatible-");

function resolveFormat(targetFormat, model, provider) {
  if (targetFormat === "commandcode") return "commandcode";
  // A multi-endpoint provider can declare, per transports[] entry, the thinking shape that
  // endpoint accepts. It wins over the model's thinkingFormat, which describes the Chat wire:
  // strict /responses upstreams (Meta, OpenCode Go) reject Chat-shaped reasoning_effort /
  // thinking:{type} and need reasoning:{effort,summary} instead.
  const transportFmt = provider
    ? PROVIDERS[provider]?.transports?.find((t) => t.format === targetFormat)?.thinkingFormat
    : null;
  if (transportFmt) return transportFmt;
  const providerFmt = provider ? PROVIDERS[provider]?.thinkingFormat : null;
  if (providerFmt) return providerFmt;
  const caps = getCapabilitiesForModel(provider, model);
  if (targetFormat === "antigravity") {
    if (caps.thinkingFormat === "claude-adaptive") return "gemini-level";
    if (caps.thinkingFormat === "claude-budget") return "gemini-budget";
  }
  const isOpenAIWire = targetFormat === "openai" || targetFormat === "openai-responses";
  if (caps.thinkingFormat && !(isOpenAIWire && NATIVE_ONLY_FORMATS.has(caps.thinkingFormat))) {
    return caps.thinkingFormat;
  }
  return FORMAT_TO_NATIVE[targetFormat] || "openai";
}

// Convert unified config to a budget number (for budget-based formats).
function toBudget(cfg, range) {
  let budget;
  if (cfg.mode === "budget") budget = cfg.budget;
  else if (cfg.mode === "level") budget = effortToBudget(cfg.level);
  else if (cfg.mode === "auto") return -1;
  if (!Number.isFinite(budget)) return undefined;
  if (range) {
    if (range.min != null && budget < range.min) budget = range.min;
    if (range.max != null && budget > range.max) budget = range.max;
  }
  return budget;
}

// Convert unified config to a discrete level string.
function toLevel(cfg) {
  if (cfg.mode === "level") return cfg.level;
  if (cfg.mode === "budget") return budgetToLevel(cfg.budget) || "medium";
  if (cfg.mode === "auto") return "auto";
  return null;
}

function normalizeOpenAILevel(level, supportedLevels) {
  if (level !== "max") return level;
  if (supportedLevels?.includes("max")) return "max";
  return "xhigh";
}

// Anthropic effort enum is low|medium|high|xhigh|max; map anything else onto it.
function toClaudeEffort(level, supportedLevels) {
  if (level === "minimal") return "low";
  if (level === "auto") return null; // omit → API default ("auto" is not a valid effort)
  if (level === "xhigh" && !supportedLevels?.includes("xhigh")) return "high";
  return level;
}

function toGeminiThinkingLevel(cfg, supportedLevels) {
  const raw = (cfg.mode === "auto" ? "high" : (toLevel(cfg) || "high")).toLowerCase();
  const level = raw === "ultra" ? "max" : raw;
  if (supportedLevels?.length) {
    if (supportedLevels.includes(level)) return level;
    if (level === "max" && supportedLevels.includes("xhigh")) return "xhigh";
    if ((level === "max" || level === "xhigh") && supportedLevels.includes("high")) return "high";
  }
  return effortToThinkingLevel(level);
}

function toKimiReasoningEffort(cfg) {
  const level = toLevel(cfg);
  if (level === "auto") return "high";
  if (level === "minimal") return "low";
  if (level === "xhigh") return "max";
  if (["low", "medium", "high", "max"].includes(level)) return level;
  return null;
}

const GEMINI_LEVEL_OUTPUT_FLOOR = {
  minimal: 4096,
  low: 8192,
  medium: 16384,
  high: 65535,
};

function geminiBudgetOutputFloor(budget) {
  if (budget === -1) return 32768;
  if (!Number.isFinite(budget)) return 32768;
  if (budget <= 1024) return 8192;
  if (budget <= 8192) return 16384;
  if (budget <= 24576) return 32768;
  return 65535;
}

function geminiLevelOutputFloor(level) {
  return GEMINI_LEVEL_OUTPUT_FLOOR[level] || GEMINI_LEVEL_OUTPUT_FLOOR.high;
}

// Gemini nests thinkingConfig under generationConfig. gemini-cli / antigravity wrap
// the whole request in a { request: { generationConfig } } envelope — target the
// envelope's generationConfig when present, else the top-level one.
function getGeminiGenerationConfig(body) {
  if (body.request && typeof body.request === "object") {
    if (!body.request.generationConfig || typeof body.request.generationConfig !== "object") {
      body.request.generationConfig = {};
    }
    return body.request.generationConfig;
  }
  if (!body.generationConfig || typeof body.generationConfig !== "object") {
    body.generationConfig = {};
  }
  return body.generationConfig;
}

function setGeminiThinking(body, tc) {
  const gc = getGeminiGenerationConfig(body);
  gc.thinkingConfig = tc;
}

function ensureGeminiOutputFloor(body, floor, caps) {
  const cap = Number.isFinite(caps?.maxOutput) ? caps.maxOutput : floor;
  const target = Math.min(floor, cap);
  const gc = getGeminiGenerationConfig(body);
  const current = Number(gc.maxOutputTokens);
  if (!Number.isFinite(current) || current < target) {
    gc.maxOutputTokens = target;
  }
}

// Strip every known thinking field from a body (used before re-applying / when unsupported).
function stripAll(body) {
  delete body.thinking;
  delete body.reasoning_effort;
  delete body.reasoning;
  delete body.thinkingConfig;
  delete body.enable_thinking;
  delete body.thinking_budget;
  // output_config also carries format (structured output); only effort is a thinking field.
  if (body.output_config && typeof body.output_config === "object") {
    delete body.output_config.effort;
    if (Object.keys(body.output_config).length === 0) delete body.output_config;
  }
  if (body.generationConfig) delete body.generationConfig.thinkingConfig;
  if (body.request?.generationConfig) delete body.request.generationConfig.thinkingConfig;
  if (body.params && typeof body.params === "object") {
    delete body.params.reasoning_effort;
    delete body.params.thinking;
  }
}

// Apply unified thinking config to body in the resolved provider-native format.
function applyFormat(fmt, body, cfg, caps, supportedLevels, display, model = "", budgetPassthrough = false) {
  const none = cfg.mode === "none";
  const canDisable = caps.thinkingCanDisable !== false;
  // Model cannot disable thinking → clamp "none" to minimal effort instead.
  let eff = none && !canDisable ? { mode: "level", level: "minimal" } : cfg;

  // Some endpoints expose only a subset of the standard effort levels.
  if (caps.thinkingLevels && supportedLevels?.length && eff.mode !== "none") {
    const level = toLevel(eff);
    if (!supportedLevels.includes(level)) {
      let fallback = "high";
      if (level === "minimal") fallback = "low";
      if (level === "xhigh" || level === "max" || level === "ultra") fallback = supportedLevels.at(-1);
      eff = { mode: "level", level: fallback };
    }
  }

  switch (fmt) {
    case "openai": {
      if (none && canDisable) { body.reasoning_effort = "none"; break; }
      const level = toLevel(eff);
      if (level) body.reasoning_effort = normalizeOpenAILevel(level, supportedLevels);
      break;
    }
    case "openai-responses": {
      // The Responses API nests effort: reasoning:{effort,summary}. A top-level
      // reasoning_effort is rejected by strict upstreams (Meta: "unknown
      // parameter `reasoning_effort`"). "none" is expressed by omitting reasoning.
      if (none && canDisable) { delete body.reasoning; break; }
      const level = toLevel(eff);
      if (level) {
        const current = body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)
          ? body.reasoning
          : {};
        body.reasoning = { ...current, effort: normalizeOpenAILevel(level, supportedLevels) };
        if (!body.reasoning.summary) body.reasoning.summary = "auto";
      }
      delete body.reasoning_effort;
      break;
    }
    case "claude-adaptive": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      // Always-on models accept effort directly, but Claude needs an explicit
      // adaptive switch to honor a request for visible thinking text.
      const level = toLevel(eff);
      if (canDisable || (display && !none && /claude/i.test(model))) {
        body.thinking = { type: "adaptive", ...(display ? { display } : {}) };
      } else delete body.thinking;
      const effort = toClaudeEffort(level, supportedLevels);
      if (effort) body.output_config = { ...body.output_config, effort };
      break;
    }
    case "claude-budget": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      const budget = toBudget(eff, caps.thinkingRange);
      body.thinking = budget === -1 ? { type: "enabled", ...(display ? { display } : {}) } : { type: "enabled", budget_tokens: budget || 8192, ...(display ? { display } : {}) };
      break;
    }
    case "gemini-level": {
      let level = none ? "minimal" : toGeminiThinkingLevel(eff, supportedLevels);
      // Models without a "minimal" tier (Gemini 4) reject it with 400 — clamp to the lowest supported level.
      const lowest = supportedLevels?.find((l) => l !== "none");
      if (supportedLevels?.length && lowest && !supportedLevels.includes(level)) level = lowest;
      setGeminiThinking(body, { thinkingLevel: level, includeThoughts: level !== "minimal" });
      ensureGeminiOutputFloor(body, geminiLevelOutputFloor(level), caps);
      break;
    }
    case "gemini-budget": {
      if (none && canDisable) { setGeminiThinking(body, { thinkingBudget: 0, includeThoughts: false }); break; }
      const budget = toBudget(eff, caps.thinkingRange);
      setGeminiThinking(body, { thinkingBudget: budget ?? -1, includeThoughts: true });
      ensureGeminiOutputFloor(body, geminiBudgetOutputFloor(budget ?? -1), caps);
      break;
    }
    case "zai": {
      // Z.ai ignores thinking.disabled → must use enable_thinking:false to turn off.
      if (none && canDisable) { body.enable_thinking = false; delete body.thinking; break; }
      body.thinking = { type: "enabled" };
      // reasoning_effort is only read by z.ai from GLM-5.2 onward — older GLM ignores it
      // (see thinkingEffortSupported in capabilities.js). Skip on unsupported models so we
      // don't send a field the API doesn't recognize.
      if (caps.thinkingEffortSupported) {
        const zaiLvl = toLevel(eff);
        // GLM-5.3 only accepts exactly low|high|max (anything else errors); GLM-5.2 accepts
        // a wider set but z.ai maps low/medium->high and xhigh->max server-side anyway, so
        // this 3-value mapping matches both.
        body.reasoning_effort = (zaiLvl === "low" || zaiLvl === "minimal") ? "low"
          : (zaiLvl === "high" || zaiLvl === "medium") ? "high"
          : "max";
      }
      break;
    }
    case "qwen": {
      if (none && canDisable) { body.enable_thinking = false; break; }
      body.enable_thinking = true;
      const budget = toBudget(eff, caps.thinkingRange);
      if (Number.isFinite(budget) && budget > 0) body.thinking_budget = budget;
      break;
    }
    case "deepseek": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      // Keep an explicit budget captured before translation/stripAll; strict
      // DeepSeek-compatible hosts validate it when thinking is enabled.
      body.thinking = budgetPassthrough && cfg.mode === "budget" && Number.isFinite(cfg.budget) && cfg.budget > 0
        ? { type: "enabled", budget_tokens: cfg.budget }
        : { type: "enabled" };
      // DeepSeek's own API collapses low/medium→high and xhigh/max→max, so the wire
      // stays on {high,max} for it. The declared levels win where they disagree:
      // zen's free deepseek-v4.1-flash publishes low|high|max and its upstream takes
      // the level verbatim, so collapsing "low" would make that level unreachable.
      // Some backends (mimo v2.5-pro/v2.6 on opencode-go, probed live) 400 on "max"
      // — clamp to high when the declared levels exclude it.
      const level = toLevel(eff);
      const want = level === "xhigh" || level === "max" ? "max"
        : (level === "low" || level === "minimal") && supportedLevels?.includes("low") ? "low"
        : "high";
      body.reasoning_effort = want === "max" && supportedLevels && !supportedLevels.includes("max") ? "high" : want;
      break;
    }
    case "kimi": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      const effort = toKimiReasoningEffort(eff);
      if (effort) body.reasoning_effort = effort;
      break;
    }
    case "minimax": {
      // M3 adaptive; M2.x cannot disable (handled via canDisable clamp).
      body.thinking = { type: none && canDisable ? "disabled" : "adaptive" };
      break;
    }
    case "hunyuan": {
      if (none && canDisable) { body.thinking = { type: "disabled" }; break; }
      const budget = toBudget(eff, caps.thinkingRange);
      body.thinking = budget === -1 ? { type: "enabled" } : { type: "enabled", budget_tokens: budget || 8192 };
      break;
    }
    case "step": {
      if (none && canDisable) break;
      const level = toLevel(eff);
      if (level) body.reasoning_effort = level === "xhigh" || level === "max" ? "high" : level;
      break;
    }
    case "nous": {
      // Nous's first-party client omits `reasoning` when disabled and sends a
      // nested object when enabled. The API does not advertise top-level
      // `reasoning_effort` for all models, so send nested `reasoning`.
      if (none && canDisable) break;
      const level = eff.mode === "auto" ? "medium" : toLevel(eff);
      body.reasoning = {
        enabled: true,
        ...(level ? { effort: level } : {}),
      };
      break;
    }
    case "tokenrouter": {
      // TokenRouter's reasoning_effort enum is low/medium/high/xhigh/max — it rejects
      // "none"/"auto" with a 400 and supports "max" natively (no clamp like openai).
      // "none" → omit the field so the upstream default applies; pass levels through.
      if (none || eff.mode === "auto") break;
      const level = toLevel(eff);
      if (level) body.reasoning_effort = level;
      break;
    }
    case "kiro":
      // Kiro thinking handled via system-tag injection in openai-to-kiro.js; no body field here.
      break;
    case "commandcode": {
      // Native CLI sends reasoning_effort inside params of the /alpha/generate envelope.
      if (!body.params || typeof body.params !== "object") body.params = {};
      if (none && canDisable) {
        delete body.params.reasoning_effort;
        break;
      }
      const rawLevel = toLevel(eff);
      const level = rawLevel === "auto" ? "high"
        : rawLevel === "minimal" ? "low"
        : rawLevel;
      const validLevels = ["off", "low", "medium", "high", "xhigh", "max"];
      if (level && validLevels.includes(level)) {
        body.params.reasoning_effort = level;
      }
      break;
    }
    default:
      break;
  }
}

// Operator policy: reasoning models run at "high" when the client sets no effort.
export const DEFAULT_THINKING_INTENT = Object.freeze({ mode: "level", level: "high" });

// Anthropic 400s manual thinking + forced tool use (any/tool; OpenAI "required"/function).
function forcesToolUse(body) {
  const tc = body.tool_choice;
  return tc === "required" || (tc && typeof tc === "object" && tc.type !== "auto" && tc.type !== "none");
}

// Public entry: normalize thinking for the resolved target format.
// Mutates and returns body. No-op when model has no reasoning capability.
// `intent` is a pre-captured config (from captureThinking on the original body);
// falls back to extracting from the current body when omitted, then to `defaultIntent`.
export function applyThinking(targetFormat, model, body, provider = null, intent = undefined, defaultIntent = null) {
  if (!body || typeof body !== "object") return body;

  const {
    cleanModel,
    override,
    reasoningConfig: suffixReasoning,
    orchestration: suffixOrch,
    textConfig: suffixText,
  } = parseSuffix(model);
  // Preserve Responses reasoning fields across stripAll (mode/context/summary; effort reapplied).
  // Preserve mode/context/summary only — effort is re-derived by applyFormat / reasoning_effort.
  const preservedFull = pickReasoningConfig(body.reasoning);
  const preservedReasoning = { ...preservedFull };
  delete preservedReasoning.effort;
  const preservedText = pickTextConfig(body);
  const priorMultiAgent = body.multi_agent;
  const priorContextManagement = body.context_management;
  const caps = getCapabilitiesForModel(provider, cleanModel);

  // Model cannot reason → strip any stray thinking fields.
  if (!caps.reasoning) {
    stripAll(body);
    const ma0 = mergeMultiAgent(priorMultiAgent, suffixOrch?.multiAgent);
    if (ma0) body.multi_agent = ma0;
    const cm0 = mergeContextManagement(priorContextManagement, suffixOrch?.contextManagement);
    if (cm0) body.context_management = cm0;
    applyMultiAgentIncompatibilities(body);
    const textMerged0 = mergeTextConfig(preservedText, suffixText);
    applyTextConfigToBody(body, textMerged0);
    return body;
  }
  const supportedLevels = getThinkingLevels(provider, cleanModel);
  // Ignore an unsupported Persistent suffix without discarding other suffix tokens or client effort.
  const effortOverride = override?.level === CODEX_PERSISTENT.level && !supportedLevels?.includes(override.level)
    ? null : override;
  const cfg = effortOverride || intent || extractThinking(body) || (forcesToolUse(body) ? null : defaultIntent);
  const clientDisplay = typeof body.thinking?.display === "string" ? body.thinking.display : intent?.display;
  if (cfg) {
    const fmt = resolveFormat(targetFormat, cleanModel, provider);
    stripAll(body);
    const display = clientDisplay || cfg.display || (provider === "claude" && THINKING_ON_BY_DEFAULT.test(cleanModel) ? "summarized" : undefined);
    applyFormat(fmt, body, cfg, caps, supportedLevels, display, cleanModel, isOpenAICompatibleNode(provider));
  } else if (provider === "claude" && THINKING_ON_BY_DEFAULT.test(cleanModel)) {
    // No thinking request: Opus 5 thinks anyway. Make it explicit so display can be set.
    body.thinking = { type: "adaptive" };
  }
  // Anthropic defaults adaptive display to "omitted" on Opus 4.7+ (thinking text comes
  // back empty). Ask for the summary unless the client chose. Native Anthropic only.
  if (provider === "claude" && body.thinking?.type === "adaptive") {
    body.thinking.display = clientDisplay || "summarized";
  }
  // Anthropic: at xhigh/max "set a large max_tokens ... starting at 64k"; high too, see the set. A 32k cap was
  // measured cutting Opus 5.5 xhigh off mid-thinking, then retried from scratch (6x, 2026-09-25).
  // Raise only; prepareClaudeRequest still clamps to the model's maxOutput.
  if (provider === "claude" && HIGH_EFFORT_OUTPUT_FLOOR_EFFORTS.has(body.output_config?.effort)) {
    body.max_tokens = Math.max(body.max_tokens || 0, HIGH_EFFORT_OUTPUT_FLOOR);
  }
  // Responses reasoning object: suffix wins per field. Omit unset fields (model defaults).
  // Do NOT force summary — docs: summaries are opt-in. Mid-turn effort uses configuration_update.
  const merged = mergeReasoningConfig(preservedReasoning, suffixReasoning);
  applyReasoningConfigToBody(body, merged);

  // text.verbosity (OpenAI deployment checklist) — suffix wins; omit unless opted in.
  const textMerged = mergeTextConfig(preservedText, suffixText);
  applyTextConfigToBody(body, textMerged);

  // Multi-agent + server-side compaction (OpenAI Responses docs).
  const ma = mergeMultiAgent(priorMultiAgent, suffixOrch?.multiAgent);
  if (ma) body.multi_agent = ma;
  else delete body.multi_agent;
  const cm = mergeContextManagement(priorContextManagement, suffixOrch?.contextManagement);
  if (cm) body.context_management = cm;
  applyMultiAgentIncompatibilities(body);
  return body;
}

const HIGH_EFFORT_OUTPUT_FLOOR = 64000;
// high: measured 29,542 output tokens on one Opus 5.5 turn (2026-09-25), near the 32k cap.
const HIGH_EFFORT_OUTPUT_FLOOR_EFFORTS = new Set(["high", "xhigh", "max"]);

// Claude 5 models think when `thinking` is omitted (platform.claude.com thinking docs).
const THINKING_ON_BY_DEFAULT = /claude-(opus|sonnet)-5/i;
