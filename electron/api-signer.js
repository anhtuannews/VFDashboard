/**
 * VinFast API HMAC Signing — Electron Main Process
 *
 * Replicates the signing logic from src/pages/api/proxy/[...path].js
 * using Node.js built-in crypto (no browser dependencies).
 */

import crypto from "node:crypto";

// Paths that require X-HASH + X-HASH-2 signing
const SIGNED_PATH_PREFIXES = ["ccaraccessmgmt/", "ccarcharging/"];

const XHASH_SECRET = "Vinfast@2025";
const XHASH2_SECRET = "ConnectedCar@6521";

/**
 * Generate X-HASH for VinFast API request.
 *
 * Algorithm: HMAC-SHA256(key, message) -> Base64
 * Message: method_/path_[vin_]key_timestamp (all lowercased)
 */
export function generateXHash(method, apiPath, vin, timestamp) {
  const pathWithoutQuery = apiPath.split("?")[0];
  const normalizedPath = pathWithoutQuery.startsWith("/")
    ? pathWithoutQuery
    : "/" + pathWithoutQuery;

  const parts = [method, normalizedPath];
  if (vin) parts.push(vin);
  parts.push(XHASH_SECRET);
  parts.push(String(timestamp));

  const message = parts.join("_").toLowerCase();
  return crypto.createHmac("sha256", XHASH_SECRET).update(message).digest("base64");
}

/**
 * Generate X-HASH-2 for VinFast API request.
 *
 * Path processing: strip leading "/", replace "/" with "_"
 * Message: platform_[vinCode_]identifier_path_method_timestamp (lowercased)
 */
export function generateXHash2({ platform, vinCode, identifier, path, method, timestamp }) {
  let normalizedPath = path;
  if (normalizedPath.startsWith("/")) {
    normalizedPath = normalizedPath.substring(1);
  }
  normalizedPath = normalizedPath.replace(/\//g, "_");

  const parts = [platform];
  if (vinCode) parts.push(vinCode);
  parts.push(identifier);
  parts.push(normalizedPath);
  parts.push(method);
  parts.push(String(timestamp));

  const message = parts.join("_").toLowerCase();
  return crypto.createHmac("sha256", XHASH2_SECRET).update(message).digest("base64");
}

/**
 * Check if a path requires HMAC signing.
 */
export function requiresSigning(apiPath) {
  return SIGNED_PATH_PREFIXES.some((prefix) => apiPath.startsWith(prefix));
}
