/**
 * API Client — Electron Main Process
 *
 * Makes direct HTTPS requests to VinFast API with proper headers and HMAC signing.
 * No proxy, no Cloudflare — direct communication.
 */

import { authManager } from "./auth.js";
import { generateXHash, generateXHash2, requiresSigning } from "./api-signer.js";

const API_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json",
  "X-SERVICE-NAME": "CAPP",
  "X-APP-VERSION": "2.17.5",
  "X-Device-Platform": "android",
  "X-Device-Family": "SM-F946B",
  "X-Device-OS-Version": "android 14",
  "X-Device-Locale": "vi-VN",
  "X-Timezone": "Asia/Ho_Chi_Minh",
  "X-Device-Identifier": "vfdashboard-community-edition",
  "X-IMEI": "",
  "User-Agent": "android - vfdashboard-community-edition - 2.17.5",
};

/**
 * Build request headers with auth + optional HMAC signing.
 */
function buildHeaders(method, pathOnly, options) {
  const headers = {
    ...API_HEADERS,
    Authorization: `Bearer ${authManager.accessToken}`,
  };

  if (options.vin) headers["X-Vin-Code"] = options.vin;
  if (options.userId) headers["X-Player-Identifier"] = options.userId;

  if (requiresSigning(pathOnly)) {
    const timestamp = Date.now();
    const xTimestamp = String(timestamp);
    headers["X-HASH"] = generateXHash(method, pathOnly, options.vin, timestamp);
    headers["X-HASH-2"] = generateXHash2({
      platform: API_HEADERS["X-Device-Platform"],
      vinCode: options.vin || null,
      identifier: API_HEADERS["X-Device-Identifier"],
      path: "/" + pathOnly,
      method,
      timestamp: xTimestamp,
    });
    headers["X-TIMESTAMP"] = xTimestamp;
  }

  return headers;
}

/**
 * Execute fetch and parse response body.
 */
async function doFetch(targetUrl, method, headers, body) {
  const fetchOptions = { method, headers };
  if (body && method !== "GET" && method !== "HEAD") {
    fetchOptions.body = typeof body === "string" ? body : JSON.stringify(body);
  }

  const response = await fetch(targetUrl, fetchOptions);
  const contentType = response.headers.get("content-type") || "";
  const data = contentType.includes("application/json")
    ? await response.json()
    : await response.text();

  return { status: response.status, data };
}

/**
 * Make an authenticated API request to VinFast.
 */
export async function apiRequest(method, apiPath, body = null, options = {}) {
  if (apiPath === "__internal__/userinfo") {
    return getUserInfo(options);
  }

  await authManager.ensureValidToken();

  const region = options.region || authManager.region;
  const regionConfig = authManager.getRegionConfig(region);
  const [pathOnly, queryString] = apiPath.split("?");
  const targetUrl = `${regionConfig.api_base}/${pathOnly}${queryString ? "?" + queryString : ""}`;

  const headers = buildHeaders(method, pathOnly, options);
  const result = await doFetch(targetUrl, method, headers, body);

  // 401 → refresh token and retry once
  if (result.status === 401) {
    try {
      await authManager.refresh();
      const retryHeaders = buildHeaders(method, pathOnly, options);
      return await doFetch(targetUrl, method, retryHeaders, body);
    } catch {
      return { status: 401, data: { error: "Session expired" } };
    }
  }

  return result;
}

/**
 * Fetch user profile from Auth0 userinfo endpoint.
 */
async function getUserInfo(options = {}) {
  await authManager.ensureValidToken();
  const region = options.region || authManager.region;
  const regionConfig = authManager.getRegionConfig(region);

  const response = await fetch(`https://${regionConfig.auth0_domain}/userinfo`, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${authManager.accessToken}`,
    },
  });

  if (!response.ok) {
    return { status: response.status, data: { error: `Auth0 returned ${response.status}` } };
  }

  const data = await response.json();
  return {
    status: 200,
    data: {
      name: data.name,
      nickname: data.nickname,
      picture: data.picture,
      email: data.email,
      sub: data.sub,
    },
  };
}
