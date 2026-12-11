import { createHash } from "node:crypto";

export function keyIdentity(key) {
  const value = typeof key === "string" ? key.trim() : "";
  return value ? createHash("sha256").update(value).digest("hex") : null;
}

export function maskApiKey(key) {
  const value = typeof key === "string" ? key.trim() : "";
  if (!value) return null;
  return value.length <= 12 ? value[0] + "***" : value.slice(0, 8) + "***" + value.slice(-4);
}

export function bucketName(id, model, provider) {
  return JSON.stringify([id, model || "", provider || ""]);
}

// Legacy days duplicated the credential in both the bucket name and its metadata.
// Normalize in memory on reads; replace the stored representation on the next write.
export function normalizeUsageDay(day) {
  if (day.usageKeyVersion === 2) return day;
  const buckets = {};
  for (const [name, row] of Object.entries(day.byApiKey || {})) {
    const { rawModel, provider } = row;
    const suffix = `|${rawModel}|${provider || "unknown"}`;
    const legacyKey = name.endsWith(suffix) ? name.slice(0, -suffix.length) : null;
    const key = row.apiKey || (legacyKey !== "local-no-key" ? legacyKey : null);
    const id = keyIdentity(key);
    const group = bucketName(id, rawModel, provider);
    const bucket = buckets[group] ||= { rawModel, provider, keyId: id, apiKeyMasked: maskApiKey(key) };
    for (const field of ["requests", "promptTokens", "completionTokens", "cachedTokens", "cost"]) {
      bucket[field] = (bucket[field] || 0) + (row[field] || 0);
    }
  }
  day.byApiKey = buckets;
  day.usageKeyVersion = 2;
  return day;
}
