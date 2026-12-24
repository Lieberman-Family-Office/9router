import { getAdapter } from "../driver.js";
import managed from "../managed.cjs";
import { redactReasoning } from "../../../../open-sse/utils/requestLogger.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getRequestScope } from "../../requestScope.js";
import { serviceTier } from "open-sse/providers/shared.js";

const DEFAULT_MAX_RECORDS = 200;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_FLUSH_INTERVAL_MS = 5000;
const DEFAULT_MAX_JSON_SIZE = 5 * 1024;
const CONFIG_CACHE_TTL_MS = 5000;

let cachedConfig = null;
let cachedConfigTs = 0;

// REQUEST_DETAILS_MODE=metadata: persist requestDetails rows (status, latency, tokens,
// upstream error status + error type/code) WITHOUT request/response bodies, and
// independently of ENABLE_REQUEST_LOGS=false (=true also turns on open-sse's file
// logger, which writes full bodies and UNMASKED auth headers under logs/).
const isMetadataOnly = () => process.env.REQUEST_DETAILS_MODE === "metadata";

// Upstream error text is upstream-controlled and can quote the request in any form
// (verbatim, partial, paraphrased, re-encoded), so no filter over it is complete.
// Metadata mode therefore stores NO message text: only type/code identifiers, and
// only when they look like identifiers (short, [A-Za-z0-9_.:-]). Anything else is dropped.
const ERROR_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const errorId = (v) => (typeof v === "string" && ERROR_ID_RE.test(v) ? v : typeof v === "number" && Number.isInteger(v) ? v : undefined);

function errorIdentifiers(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return {}; }
  }
  const e = obj && typeof obj === "object" ? (obj.error && typeof obj.error === "object" ? obj.error : obj) : null;
  if (!e) return {};
  const out = {};
  const type = errorId(e.type);
  const code = errorId(e.code) ?? errorId(e.status);
  if (type !== undefined) out.type = type;
  if (code !== undefined) out.code = code;
  return out;
}

// Keep only non-body fields; see errorIdentifiers for why error text is not kept.
function toMetadataRecord(record) {
  const r = record.response || {};
  const response = {};
  if (r.status !== undefined) response.status = r.status;
  if (r.error !== undefined && r.error !== null) {
    const ids = errorIdentifiers(r.error);
    if (ids.type !== undefined) response.errorType = ids.type;
    if (ids.code !== undefined) response.errorCode = ids.code;
  }
  if (r.finish_reason !== undefined) response.finish_reason = r.finish_reason;
  if (r.type !== undefined) response.type = r.type;
  // Length only (never the text): shows whether thinking came back at all.
  if (typeof r.thinking === "string") response.thinkingChars = r.thinking.length;
  return {
    id: record.id, provider: record.provider, model: record.model, connectionId: record.connectionId,
    timestamp: record.timestamp, status: record.status, latency: record.latency, tokens: record.tokens,
    request: { model: record.request?.model, stream: record.request?.stream },
    response,
    ...(record.attempts ? { attempts: record.attempts, attemptStatuses: record.attemptStatuses } : {}),
    serviceTier: {
      requested: serviceTier(record.serviceTier?.requested),
      returned: serviceTier(record.serviceTier?.returned),
      ...(record.provider === "codex" && serviceTier(record.serviceTier?.requested) === "ultrafast"
        && record.serviceTier?.confirmation === "unverified" ? { confirmation: "unverified" } : {})
    },
    metadataOnly: true,
  };
}

// Metadata mode writes one row per client request: every upstream attempt reuses the
// scope's id (the upsert keeps the latest), carrying the attempt count and the
// statuses of earlier failed attempts. No scope (tests, non-chat callers): unchanged.
function applyRequestScope(detail) {
  const scope = getRequestScope();
  if (!scope) return detail;
  const status = detail.response?.status;
  // Each failed attempt writes exactly one error detail; a success may write twice
  // (streaming: in-progress, then complete) but is never counted as an error.
  if (detail.status === "error") scope.errorStatuses.push(status);
  const attempts = scope.errorStatuses.length + (detail.status === "error" ? 0 : 1);
  return { ...detail, id: scope.id, attempts, attemptStatuses: [...scope.errorStatuses] };
}

async function getObservabilityConfig() {
  if (cachedConfig && (Date.now() - cachedConfigTs) < CONFIG_CACHE_TTL_MS) return cachedConfig;
  try {
    const { getSettings } = await import("./settingsRepo.js");
    const settings = await getSettings();
    const envRequestLogs = process.env.ENABLE_REQUEST_LOGS;
    if (envRequestLogs !== undefined) {
      const enabled = envRequestLogs.toLowerCase() === "true";
      cachedConfig = {
        enabled,
        maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
        batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
        flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
        maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
      };
      cachedConfigTs = Date.now();
      return cachedConfig;
    }
    const envFallback = process.env.OBSERVABILITY_ENABLED !== "false";
    const uiFlag = typeof settings.enableObservability === "boolean";
    const enabled = uiFlag
      ? settings.enableObservability
      : envFallback;

    cachedConfig = {
      enabled,
      maxRecords: settings.observabilityMaxRecords || parseInt(process.env.OBSERVABILITY_MAX_RECORDS || String(DEFAULT_MAX_RECORDS), 10),
      batchSize: settings.observabilityBatchSize || parseInt(process.env.OBSERVABILITY_BATCH_SIZE || String(DEFAULT_BATCH_SIZE), 10),
      flushIntervalMs: settings.observabilityFlushIntervalMs || parseInt(process.env.OBSERVABILITY_FLUSH_INTERVAL_MS || String(DEFAULT_FLUSH_INTERVAL_MS), 10),
      maxJsonSize: (settings.observabilityMaxJsonSize || parseInt(process.env.OBSERVABILITY_MAX_JSON_SIZE || "5", 10)) * 1024,
    };
  } catch (error) {
    if (process.env.NINEROUTER_MANAGED_WORKER === '1') {
      managed.workState().unknown = true;
      throw error;
    }
    cachedConfig = {
      enabled: false,
      maxRecords: DEFAULT_MAX_RECORDS,
      batchSize: DEFAULT_BATCH_SIZE,
      flushIntervalMs: DEFAULT_FLUSH_INTERVAL_MS,
      maxJsonSize: DEFAULT_MAX_JSON_SIZE,
    };
  }
  cachedConfigTs = Date.now();
  return cachedConfig;
}

let writeBuffer = [];
let flushTimer = null;
let isFlushing = false;

function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== "object") return {};
  const sensitiveKeys = ["authorization", "x-api-key", "cookie", "token", "api-key"];
  const sanitized = { ...headers };
  for (const key of Object.keys(sanitized)) {
    if (sensitiveKeys.some((s) => key.toLowerCase().includes(s))) delete sanitized[key];
  }
  return sanitized;
}

export const __test__ = { sanitizeHeaders, toMetadataRecord, errorIdentifiers };

function generateDetailId(model) {
  const timestamp = new Date().toISOString();
  const random = Math.random().toString(36).substring(2, 8);
  const modelPart = model ? model.replace(/[^a-zA-Z0-9-]/g, "-") : "unknown";
  return `${timestamp}-${random}-${modelPart}`;
}

function truncateField(obj, maxSize) {
  let redacted = false;
  const str = JSON.stringify(obj || {}, function (key, value) {
    const safe = redactReasoning.call(this, key, value);
    if (safe !== value) redacted = true;
    return safe;
  });
  if (str.length > maxSize) {
    return { _truncated: true, _originalSize: str.length, _preview: str.substring(0, 200) };
  }
  return redacted ? JSON.parse(str) : obj || {};
}

async function flushToDatabase() {
  if (isFlushing) return;
  if (writeBuffer.length === 0) return;
  isFlushing = true;
  try {
    // Drain entire buffer (loop in case more pushed during await)
    while (writeBuffer.length > 0) {
      const items = writeBuffer.splice(0, writeBuffer.length);
      const db = await getAdapter();
      const config = await getObservabilityConfig();

      db.transaction(() => {
        for (const item of items) {
          if (!item.id) item.id = generateDetailId(item.model);
          if (!item.timestamp) item.timestamp = new Date().toISOString();
          if (item.request?.headers) item.request.headers = sanitizeHeaders(item.request.headers);

          const full = {
            id: item.id,
            provider: item.provider || null,
            model: item.model || null,
            connectionId: item.connectionId || null,
            timestamp: item.timestamp,
            status: item.status || null,
            latency: item.latency || {},
            tokens: item.tokens || {},
            request: truncateField(item.request, config.maxJsonSize),
            providerRequest: truncateField(item.providerRequest, config.maxJsonSize),
            providerResponse: truncateField(item.providerResponse, config.maxJsonSize),
            response: truncateField(item.response, config.maxJsonSize),
            pxpipe: item.pxpipe || undefined,
            serviceTier: {
              requested: serviceTier(item.serviceTier?.requested),
              returned: serviceTier(item.serviceTier?.returned),
              ...(item.provider === "codex" && serviceTier(item.serviceTier?.requested) === "ultrafast"
                && item.serviceTier?.confirmation === "unverified" ? { confirmation: "unverified" } : {})
            },
          };
          const record = isMetadataOnly()
            ? toMetadataRecord({ ...full, request: item.request, response: item.response, attempts: item.attempts, attemptStatuses: item.attemptStatuses })
            : full;

          db.run(
            `INSERT INTO requestDetails(id, timestamp, provider, model, connectionId, status, data) VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET timestamp = excluded.timestamp, provider = excluded.provider, model = excluded.model, connectionId = excluded.connectionId, status = excluded.status, data = excluded.data`,
            [record.id, record.timestamp, record.provider, record.model, record.connectionId, record.status, stringifyJson(record)]
          );
        }

        const cnt = db.get(`SELECT COUNT(*) as c FROM requestDetails`);
        if (cnt && cnt.c > config.maxRecords) {
          db.run(
            `DELETE FROM requestDetails WHERE id IN (SELECT id FROM requestDetails ORDER BY timestamp ASC LIMIT ?)`,
            [cnt.c - config.maxRecords]
          );
        }
      });
      for (const item of items) item.__managedDone?.();
    }
  } catch (e) {
    if (process.env.NINEROUTER_MANAGED_WORKER === '1') managed.workState().unknown = true;
    console.error("[requestDetailsRepo] Batch write failed:", e);
  } finally {
    isFlushing = false;
  }
}

export function saveRequestDetail(detail) {
  return managed.trackWork('persistence', () => saveDetail(detail));
}
async function saveDetail(detail) {
  const config = await getObservabilityConfig();
  if (!config.enabled && !isMetadataOnly()) {return;}

  const done = managed.beginWork('persistence');
  const input = isMetadataOnly() ? applyRequestScope(detail) : detail;
  const record = process.env.NINEROUTER_MANAGED_WORKER === '1' ? { ...input } : input;
  if (process.env.NINEROUTER_MANAGED_WORKER === '1') Object.defineProperty(record, '__managedDone', { value: done });
  writeBuffer.push(record);

  // Trigger immediate flush if batch threshold reached.
  // flushToDatabase() drains entire buffer in a loop, so all pushes during await are persisted.
  if (writeBuffer.length >= config.batchSize) {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    flushToDatabase().catch((e) => console.error("[requestDetailsRepo] flush err:", e));
  } else if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushToDatabase().catch(() => {});
    }, config.flushIntervalMs);
  }
}

export async function getRequestDetails(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.connectionId) { conds.push("connectionId = ?"); params.push(filter.connectionId); }
  if (filter.status) { conds.push("status = ?"); params.push(filter.status); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const cntRow = db.get(`SELECT COUNT(*) as c FROM requestDetails ${where}`, params);
  const totalItems = cntRow ? cntRow.c : 0;

  const page = filter.page || 1;
  const pageSize = filter.pageSize || 50;
  const totalPages = Math.ceil(totalItems / pageSize);
  const offset = (page - 1) * pageSize;

  const rows = db.all(
    `SELECT data FROM requestDetails ${where} ORDER BY timestamp DESC LIMIT ? OFFSET ?`,
    [...params, pageSize, offset]
  );
  const details = rows.map((r) => parseJson(r.data, {}));

  return {
    details,
    pagination: { page, pageSize, totalItems, totalPages, hasNext: page < totalPages, hasPrev: page > 1 },
  };
}

export async function getDistinctProviders() {
  const db = await getAdapter();
  const rows = db.all(`SELECT DISTINCT provider FROM requestDetails WHERE provider IS NOT NULL ORDER BY provider ASC`);
  return rows.map((r) => r.provider);
}

export async function getRequestDetailById(id) {
  const db = await getAdapter();
  const row = db.get(`SELECT data FROM requestDetails WHERE id = ?`, [id]);
  return row ? parseJson(row.data, null) : null;
}

const _shutdownHandler = async () => {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  if (writeBuffer.length > 0) await flushToDatabase();
};

function ensureShutdownHandler() {
  process.off("beforeExit", _shutdownHandler);
  process.off("SIGINT", _shutdownHandler);
  process.off("SIGTERM", _shutdownHandler);
  process.off("exit", _shutdownHandler);

  process.on("beforeExit", _shutdownHandler);
  process.on("SIGINT", _shutdownHandler);
  process.on("SIGTERM", _shutdownHandler);
  process.on("exit", _shutdownHandler);
}

ensureShutdownHandler();
