import "open-sse/index.js";

import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
  extractApiKey,
  isValidApiKey,
} from "../services/auth.js";
import { handleAntigravityQuotaError, clearAntigravityStrikes } from "../services/antigravityQuota.js";
import { getSettings } from "@/lib/localDb";
import { getCombos } from "@/lib/db/index.js";
import { getModelInfo, getComboModels } from "../services/model.js";
import { handleChatCore } from "open-sse/handlers/chatCore.js";
import { DEFAULT_HEADROOM_URL } from "@/lib/headroom/detect";
import { getTransform as getPxpipeTransform } from "@/lib/pxpipe/loader.js";
import { appendPxpipeEvent } from "@/lib/pxpipe/events.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { classifyClaudeError } from "open-sse/utils/claudeCloaking.js";
import { upstreamResponseHeaders } from "open-sse/utils/upstreamHeaders.js";
import { handleComboChat, handleFusionChat, detectRequiredCapabilities } from "open-sse/services/combo.js";
import {
  augmentModelsWithCapacityAdapter, withCapacityAdapterStripping, getActiveAdapterStrategy,
  createCapabilityRanker, CAPABILITY_TIER,
} from "open-sse/services/capacityAdapter.js";
import { handleBypassRequest } from "open-sse/utils/bypassHandler.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { detectFormatByEndpoint } from "open-sse/translator/formats.js";
import { AI_PROVIDERS } from "@/shared/constants/providers.js";
import { isInvalidCodexFastRoute, resolveCodexChatGptModel } from "open-sse/providers/codexChatGptModels.js";
import { resolveSessionIdentity } from "open-sse/utils/sessionManager.js";
import * as log from "../utils/logger.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import { getProjectIdForConnection } from "open-sse/services/projectId.js";
import { runRequestScope } from "@/lib/requestScope.js";
import { stripModelContextMarker } from "open-sse/utils/modelMarkers.js";
import { getModelServiceTier } from "open-sse/config/providerModels.js";
import { isRemovedModel } from "open-sse/providers/models/schema.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getKeyAccessContext, enforceKeyAccess, enforceKeyAccessResolved, filterAdapterModels } from "../services/keyAccess.js";
import { resolveSmartChoice } from "../services/systemoneRouter.js";
import { detectClientTool } from "open-sse/utils/clientDetector.js";
import { CLAUDE_COMPACT_HEADER, CLAUDE_COMPACT_TRIGGERS, isValidClaudeCompactModel } from "@/shared/constants/cliTools.js";

function getClaudeCompactModel({ headers, endpoint }, body) {
  const model = headers?.[CLAUDE_COMPACT_HEADER];
  if (!model || !isValidClaudeCompactModel(model)) return null;
  if (!/^\/(?:api\/)?v1\/(?:v1\/)?messages\/?$/.test(endpoint)) return null;
  if (detectClientTool(headers, body) !== "claude") return null;
  if (!CLAUDE_COMPACT_TRIGGERS.includes(headers["x-claude-code-compaction"])) return null;
  const requestClass = headers["x-claude-code-request-class"];
  if (requestClass && requestClass !== "compaction") return null;
  return model.trim();
}

/**
 * Handle chat completion request
 * Supports: OpenAI, Claude, Gemini, OpenAI Responses API formats
 * Format detection and translation handled by translator
 */
export async function handleChat(request, clientRawRequest = null) {
  const response = await runRequestScope(() => handleChatInScope(request, clientRawRequest));
  const signal = request.signal;
  const body = response?.body;
  if (process.env.NINEROUTER_MANAGED_WORKER === "1" && signal && body) {
    // Next skips piping an already disconnected response. Cancel only before
    // a reader takes ownership; once locked, the reader handles disconnects.
    const cancelUnclaimed = () => {
      if (!body.locked) body.cancel().catch(() => {});
    };
    if (signal.aborted) cancelUnclaimed();
    else signal.addEventListener("abort", cancelUnclaimed, { once: true });
  }
  return response;
}

async function handleChatInScope(request, clientRawRequest) {
  let body;
  try {
    body = await request.json();
  } catch {
    log.warn("CHAT", "Invalid JSON body");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  // Build clientRawRequest for logging (if not provided)
  if (!clientRawRequest) {
    const url = new URL(request.url);
    clientRawRequest = {
      endpoint: url.pathname,
      body,
      headers: Object.fromEntries(request.headers.entries())
    };
  }
  // Claude Code marks a 1M-context request as `<model>[1m]`; the marker matches
  // no combo, alias or provider/model pair, so it must not reach resolution.
  // The capability travels in the anthropic-beta header, forwarded as-is.
  const { model: originalModel, contextMarker: originalMarker } = stripModelContextMarker(body.model);
  if (originalMarker) body.model = originalModel;

  const compactModel = getClaudeCompactModel(clientRawRequest, body);
  // This per-client preference is private to the gateway, including on normal turns.
  if (clientRawRequest.headers?.[CLAUDE_COMPACT_HEADER] !== undefined) {
    const headers = { ...clientRawRequest.headers };
    delete headers[CLAUDE_COMPACT_HEADER];
    clientRawRequest = { ...clientRawRequest, headers };
  }
  const session = resolveSessionIdentity({ headers: clientRawRequest?.headers, body });
  const sessionId = session?.sessionId || null;

  // Request summary is emitted as the unified "▶" line in chatCore (has fmt/thinking/account)

  // Log API key (masked)
  const authHeader = request.headers.get("Authorization");
  const apiKey = extractApiKey(request);
  if (authHeader && apiKey) {
    const masked = log.maskKey(apiKey);
    log.debug("AUTH", `API Key: ${masked}`);
  } else {
    log.debug("AUTH", "No API key provided (local mode)");
  }

  // Enforce API key if enabled in settings
  const settings = await getSettings();
  if (settings.requireApiKey) {
    if (!apiKey) {
      log.warn("AUTH", "Missing API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key");
    }
    const valid = await isValidApiKey(apiKey);
    if (!valid) {
      log.warn("AUTH", "Invalid API key (requireApiKey=true)");
      return errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key");
    }
  }

  if (!originalModel) {
    log.warn("CHAT", "Missing model");
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing model");
  }

  // Both targets must be authorized before bypass, combo expansion or credential lookup.
  const keyAccess = await getKeyAccessContext(request);
  const keyAccessDenied = await enforceKeyAccess(keyAccess, originalModel);
  if (keyAccessDenied) return keyAccessDenied;

  const { model: modelStr, contextMarker } = compactModel
    ? stripModelContextMarker(compactModel)
    : { model: originalModel, contextMarker: originalMarker };
  if (modelStr !== originalModel) {
    const compactDenied = await enforceKeyAccess(keyAccess, modelStr);
    if (compactDenied) return compactDenied;
    body.model = modelStr;
  }

  let dedicatedUltrafast = false;
  try {
    const info = await getModelInfo(modelStr);
    if (isRemovedModel(modelStr) || isRemovedModel(info.model)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Model removed");
    dedicatedUltrafast = info.provider === "codex" && getModelServiceTier("cx", info.model) === "ultrafast";
    if (dedicatedUltrafast) {
      const caps = getCapabilitiesForModel("codex", info.model);
      const unsupported = [...detectRequiredCapabilities(body)].filter(capability => caps[capability] !== true);
      if (unsupported.length) return errorResponse(HTTP_STATUS.BAD_REQUEST, `Ultrafast route does not support ${unsupported.join(", ")}; model substitution refused`);
    }
  } catch (error) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, error.message);
  }
  // Bypass naming/warmup requests before combo rotation to avoid wasting rotation slots
  const userAgent = request?.headers?.get("user-agent") || "";
  const bypassResponse = handleBypassRequest(body, modelStr, userAgent, !!settings.ccFilterNaming);
  if (bypassResponse) return bypassResponse.response || bypassResponse;

  const context = { clientRawRequest, request, apiKey, settings, keyAccess, sessionId };
  const comboModels = await getComboModels(modelStr);
  if (comboModels) return handleChatCombo(body, modelStr, comboModels, context);

  // Single model request — may still switch to a capacity-adapter model if the
  // target lacks a capability the request needs (e.g. no vision, request has an image).
  const requiredCapabilities = detectRequiredCapabilities(body);
  const soloAugmented = dedicatedUltrafast ? [modelStr]
    : await filterAdapterModels(keyAccess, augmentModelsWithCapacityAdapter([modelStr], requiredCapabilities, settings), [modelStr]);
  if (soloAugmented.length > 1) {
    const adapterAdded = soloAugmented.filter((m) => m !== modelStr);
    log.info("CHAT", `Capacity adapter for [${[...requiredCapabilities].join(",")}] on "${modelStr}" → trying ${soloAugmented.join(", ")}`);
    return handleComboChat({
      body,
      models: soloAugmented,
      handleSingleModel: withCapacityAdapterStripping(
        (b, m) => handleSingleModelChat(b, m, context),
        adapterAdded
      ),
      log,
      comboName: modelStr,
      comboStrategy: getActiveAdapterStrategy(requiredCapabilities, settings)
    });
  }

  return handleSingleModelChat(body, modelStr, context, contextMarker ? `${modelStr.slice(modelStr.indexOf("/") + 1)}[${contextMarker}]` : null);
}

// Top-level and nested combos share one request snapshot, but never share an active path.
async function handleChatCombo(body, modelStr, comboModels, context) {
  const { clientRawRequest, settings, keyAccess, sessionId, deferUnsupported } = context;
  if (!Array.isArray(comboModels)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid combo members");
  const path = new Set(context.path).add(modelStr);
  const members = comboModels.filter((m) => typeof m === "string" && m && !path.has(m));
  if (!members.length) return errorResponse(HTTP_STATUS.BAD_REQUEST, "No reachable combo members");

  const comboCfg = settings.comboStrategies?.[modelStr] || {};
  const comboStrategy = comboCfg.fallbackStrategy || settings.comboStrategy || "fallback";
  const required = detectRequiredCapabilities(body);
  let comboLookup = context.comboLookup;
  if (!comboLookup && required.size && members.some((m) => !m.includes("/"))) {
    comboLookup = Object.fromEntries((await getCombos()).map((c) => [c.name, c.models]));
  }
  const capabilityRank = required.size ? createCapabilityRanker(required, comboLookup, path) : null;
  const child = { ...context, path, comboLookup, deferUnsupported: null };
  if (comboStrategy === "fusion") {
    const panel = [];
    const remaining = [];
    for (const member of members) {
      if (deferUnsupported && capabilityRank?.(member) === CAPABILITY_TIER.UNSUPPORTED) remaining.push(member);
      else panel.push(member);
    }

    // Buffer by seat: parallel replies, retries and late arrivals must not reorder the parent queue.
    const deferred = new Map(panel.map((m) => [m, null]));
    log.info("CHAT", `Combo "${modelStr}" with ${panel.length} models (strategy: fusion)`);
    try {
      return await handleFusionChat({
        body,
        models: panel,
        handleSingleModel: (b, m, isPanel) => {
          const next = deferUnsupported && deferred.has(m)
            ? { ...child, deferUnsupported: (attempts) => deferred.set(m, attempts) }
            : child;
          if (!isPanel || !clientRawRequest) return handleSingleModelChat(b, m, next);
          const { tools, tool_choice, ...cleanBody } = clientRawRequest.body || {};
          return handleSingleModelChat(b, m, { ...next, clientRawRequest: { ...clientRawRequest, body: cleanBody } });
        },
        log,
        comboName: modelStr,
        judgeModel: comboCfg.judgeModel,
        tuning: comboCfg.fusionTuning,
      });
    } finally {
      // Send one batch per panel so the outer seat retains both child and local fallbacks.
      const later = [...deferred.values()].filter(Boolean).flat();
      if (remaining.length) {
        later.push({
          model: modelStr,
          lastResort: true,
          run: (b) => handleChatCombo(b, modelStr, remaining, { ...context, comboLookup, deferUnsupported: null }),
        });
      }
      if (later.length) deferUnsupported(later);
    }
  }

  const augmented = augmentModelsWithCapacityAdapter(members, required, settings, capabilityRank);
  // The outer key grants original members only; adapter additions still need explicit access.
  const models = await filterAdapterModels(keyAccess, augmented, members);
  const adapterAdded = models.filter((m) => !members.includes(m));
  const comboStickyLimit = settings.comboStickyRoundRobinLimit;
  log.info("CHAT", `Combo "${modelStr}" with ${models.length} models (strategy: ${comboStrategy}, sticky: ${comboStickyLimit})`);
  return handleComboChat({
    body, models, comboLookup, capabilityRank, deferUnsupported,
    handleSingleModel: withCapacityAdapterStripping(
      (b, m, defer) => handleSingleModelChat(b, m, defer ? { ...child, deferUnsupported: defer } : child),
      adapterAdded
    ),
    log,
    comboName: modelStr,
    comboStrategy,
    comboStickyLimit,
    sessionId,
    smartPolicy: comboCfg.smartPolicy || "smart",
    sessionSticky: comboCfg.sessionSticky !== false,
    confidenceThreshold: typeof comboCfg.confidenceThreshold === "number" ? comboCfg.confidenceThreshold : 0.8,
    resolveSmartChoice: comboStrategy === "smart"
      ? (b, m) => resolveSmartChoice({ body: b, models: m, routerModel: comboCfg.routerModel, log })
      : null,
  });
}

async function handleSingleModelChat(body, modelStr, context, requestedModel = null) {
  const { clientRawRequest, request, apiKey, keyAccess, comboLookup, path } = context;
  if (path?.has(modelStr)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Circular combo reference");
  if (comboLookup && Object.hasOwn(comboLookup, modelStr) && !modelStr.includes("/")) {
    return handleChatCombo(body, modelStr, comboLookup[modelStr], context);
  }
  const modelInfo = await getModelInfo(modelStr);
  if (isRemovedModel(modelStr) || isRemovedModel(modelInfo.model)) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Model removed");
  if (!modelInfo.provider) {
    const comboModels = await getComboModels(modelStr);
    if (comboModels) return handleChatCombo(body, modelStr, comboModels, context);
    log.warn("CHAT", "Invalid model format", { model: modelStr });
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid model format");
  }

  let { provider, model } = modelInfo;
  if (provider === "codex" && isInvalidCodexFastRoute(model)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Unsupported Codex Fast model or reasoning suffix");
  }
  const requestedProvider = provider;
  const fallbackProviderId = AI_PROVIDERS[requestedProvider]?.credentialFallback || null;

  // Routing shown in the unified "▶" line (client model → provider/model)

  // Extract userAgent from request
  const userAgent = request?.headers?.get("user-agent") || "";

  // Try with available accounts (fallback on errors)
  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;
  let lastHeaders = null;

  while (true) {
    const credOpts = { requestedModel: requestedModel || model, preferredConnectionId: request?.headers?.get("x-connection-id") || null };
    const codexModel = provider === "codex" ? resolveCodexChatGptModel(model) : null;
    if (keyAccess?.restricted && codexModel?.remappedFrom) {
      const denied = await enforceKeyAccessResolved(keyAccess, modelStr, provider, codexModel.model);
      if (denied) return denied;
    }
    let credentials = await getProviderCredentials(provider, excludeConnectionIds, model, credOpts);

    // No connections for the resolved provider (e.g. bare gpt-* → openai while
    // only ChatGPT Codex OAuth is configured). Reuse credentialFallback and
    // switch transport — credentials alone are not enough (openai vs codex URLs).
    if (!credentials && fallbackProviderId && provider === requestedProvider && excludeConnectionIds.size === 0) {
      if (keyAccess?.restricted) {
        const target = fallbackProviderId === "codex" ? resolveCodexChatGptModel(model).model : model;
        const denied = await enforceKeyAccessResolved(keyAccess, modelStr, fallbackProviderId, target);
        if (denied) return denied;
      }
      const fallbackCredentials = await getProviderCredentials(fallbackProviderId, excludeConnectionIds, model, credOpts);
      if (fallbackCredentials && !fallbackCredentials.allRateLimited) {
        provider = fallbackProviderId;
        credentials = fallbackCredentials;
        log.info("AUTH", `${requestedProvider} reusing ${fallbackProviderId} credentials`);
      }
    }

    // ChatGPT Codex OAuth rejects OpenAI Platform model ids (gpt-5, gpt-5.4, …).
    if (provider === "codex" && credentials && !credentials.allRateLimited) {
      const resolved = resolveCodexChatGptModel(model);
      if (resolved.remappedFrom) {
        log.info("AUTH", `codex remapping ${resolved.remappedFrom} → ${resolved.model}`);
        model = resolved.model;
        // A fallback model must not inherit a paid tier from an unsupported ID.
        body = { ...body };
        delete body.service_tier;
      }
    }
    // All accounts unavailable
    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = HTTP_STATUS.SERVICE_UNAVAILABLE;
        log.warn("CHAT", `[${provider}/${model}] ${errorMsg} (${credentials.retryAfterHuman})`);
        return unavailableResponse(status, `[${provider}/${model}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman, lastHeaders);
      }
      if (excludeConnectionIds.size === 0) {
        log.warn("AUTH", `No active credentials for provider: ${provider}`);
        return errorResponse(HTTP_STATUS.NOT_FOUND, `No active credentials for provider: ${provider}`);
      }
      log.warn("CHAT", "No more accounts available", { provider });
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable", lastHeaders);
    }

    // Account selection shown in the unified "▶" line (acc:...)
    let refreshedCredentials;
    try {
      refreshedCredentials = await checkAndRefreshToken(provider, credentials);
    } catch (error) {
      // No usable token for this account now. Another account may still serve.
      const reason = "Token renewal failed";
      const { shouldFallback } = await markAccountUnavailable(credentials.connectionId, HTTP_STATUS.UNAUTHORIZED, reason, provider, model);
      if (!shouldFallback) throw error;
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} ${error.message} → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = reason;
      lastStatus = HTTP_STATUS.SERVICE_UNAVAILABLE; // A 401 would blame the client's own key.
      lastHeaders = null;
      continue;
    }

    // Ensure real project ID is available for providers that need it (P0 fix: cold miss)
    if ((provider === "antigravity" || provider === "gemini-cli") && !refreshedCredentials.projectId) {
      const pid = await getProjectIdForConnection(credentials.connectionId, refreshedCredentials.accessToken, provider);
      if (pid) {
        refreshedCredentials.projectId = pid;
        // Persist to DB in background so subsequent requests have it immediately
        updateProviderCredentials(credentials.connectionId, { projectId: pid }).catch(() => { });
      }
    }

    // Use shared chatCore
    const chatSettings = await getSettings();
    const { active, presets } = chatSettings.customPromptConfig || {};
    const promptPreset = chatSettings.customPromptEnabled && presets?.find(p => p.name === active);
    const providerThinking = (chatSettings.providerThinking || {})[provider] || null;
    const result = await handleChatCore({
      body: { ...body, model: `${provider}/${model}` },
      modelInfo: { provider, model },
      accountChanged: excludeConnectionIds.size > 0,
      credentials: refreshedCredentials,
      log,
      clientRawRequest,
      connectionId: credentials.connectionId,
      userAgent,
      apiKey,
      ccFilterNaming: !!chatSettings.ccFilterNaming,
      rtkEnabled: !!chatSettings.rtkEnabled,
      headroomEnabled: !!chatSettings.headroomEnabled,
      headroomUrl: chatSettings.headroomUrl || DEFAULT_HEADROOM_URL,
      headroomCompressUserMessages: !!chatSettings.headroomCompressUserMessages,
      headroomTimeoutMs: chatSettings.headroomTimeoutMs,
      cavemanEnabled: !!chatSettings.cavemanEnabled,
      cavemanLevel: chatSettings.cavemanLevel || "full",
      ponytailEnabled: !!chatSettings.ponytailEnabled,
      ponytailLevel: chatSettings.ponytailLevel || "full",
      customPromptEnabled: !!chatSettings.customPromptEnabled,
      customPrompt: promptPreset?.system ?? chatSettings.customPrompt ?? "",
      customPromptPairs: promptPreset?.pairs,
      reaAllowEnabled: !!chatSettings.reaAllowEnabled,
      pxpipeEnabled: !!chatSettings.pxpipeEnabled,
      pxpipeMinChars: chatSettings.pxpipeMinChars,
      pxpipeTimeoutMs: chatSettings.pxpipeTimeoutMs,
      // Lazily warms the in-process module on first use; null when not installed (fail-open)
      pxpipeTransform: chatSettings.pxpipeEnabled ? await getPxpipeTransform() : null,
      onPxpipeEvent: appendPxpipeEvent,
      providerThinking,
      // Per-provider user overrides (custom headers / connect timeout) from settings
      providerOverrides: (chatSettings.providerOverrides || {})[provider] || null,
      // Detect source format by endpoint + body
      sourceFormatOverride: request?.url ? detectFormatByEndpoint(new URL(request.url).pathname, body) : null,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          ...newCreds,
          existingProviderSpecificData: credentials.providerSpecificData,
          testStatus: "active"
        });
      },
      onRequestSuccess: async () => {
        await clearAccountError(credentials.connectionId, credentials, model);
        // "Consecutive" strikes: a success clears the breaker for this pair.
        clearAntigravityStrikes(credentials.connectionId, model);
      }
    });

    if (result.success) return result.response;

    // A request-scoped Claude failure (model-level 429, entitlement refusal,
    // transport error) belongs to this request. Rotating accounts or cooling
    // the credential down would evict a healthy connection.
    const claudeError = provider === "claude"
      ? classifyClaudeError(result.status, result.error, result.response?.headers)
      : null;
    if (claudeError?.requestScoped) return result.response;

    // Antigravity 409/429: refresh live quota to get exact resetAt before locking
    let quotaResetMs = null;
    let resetsAtMs = result.resetsAtMs || claudeError?.resetsAtMs;
    if (provider === "antigravity" && (result.status === 409 || result.status === 429)) {
      quotaResetMs = await handleAntigravityQuotaError(
        credentials.connectionId, result.status, model,
        refreshedCredentials.accessToken, credentials.providerSpecificData
      );
      if (quotaResetMs) resetsAtMs = quotaResetMs;
    }

    // Exhausted Antigravity model is blocked only in RAM cache until upstream resetAt.
    // Do not persist a modelLock_* for this path.
    const shouldFallback = provider === "antigravity" && quotaResetMs
      ? true
      : (await markAccountUnavailable(credentials.connectionId, result.status, result.error, provider, model, resetsAtMs)).shouldFallback;

    if (shouldFallback) {
      log.warn("FALLBACK", `⇄ ACC:${credentials.connectionName} UNAVAILABLE (${result.status}) → NEXT ACCOUNT`);
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      lastHeaders = upstreamResponseHeaders(result.response?.headers);
      continue;
    }

    return result.response;
  }
}
