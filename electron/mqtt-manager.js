/**
 * MQTT Manager — Electron Main Process
 *
 * Handles Cognito credential exchange, SigV4 URL signing, MQTT connection,
 * and forwards telemetry data to the renderer via IPC.
 *
 * Replicates:
 * - src/pages/api/mqtt-credentials.js (Cognito flow + attach-policy)
 * - src/services/mqttClient.js (SigV4 signing + MQTT connection)
 */

import crypto from "node:crypto";
import mqtt from "mqtt";
import { authManager } from "./auth.js";

const MQTT_CONFIG = {
  vn: {
    endpoint: "prod.iot.connected-car.vinfast.vn",
    region: "ap-southeast-1",
    cognitoPoolId: "ap-southeast-1:c6537cdf-92dd-4b1f-99a8-9826f153142a",
    cognitoLoginProvider: "vin3s.au.auth0.com",
    heartbeatInterval: 120000,
    keepAlive: 300,
  },
};

const API_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json",
  "X-SERVICE-NAME": "CAPP",
  "X-APP-VERSION": "2.17.5",
  "X-Device-Platform": "android",
  "X-Device-Identifier": "vfdashboard-community-edition",
  "X-Timezone": "Asia/Ho_Chi_Minh",
  "X-Device-Locale": "vi-VN",
};

// --- SigV4 URL Signing (Node.js crypto) ---

function hmacSha256(key, message) {
  const keyData = typeof key === "string" ? Buffer.from(key) : key;
  return crypto.createHmac("sha256", keyData).update(message).digest();
}

function sha256Hex(message) {
  return crypto.createHash("sha256").update(message).digest("hex");
}

function getSignatureKey(key, dateStamp, region, service) {
  let kDate = hmacSha256("AWS4" + key, dateStamp);
  let kRegion = hmacSha256(kDate, region);
  let kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function signMqttWebSocketUrl(endpoint, region, credentials) {
  const expiresIn = 86400; // 24 hours
  const service = "iotdevicegateway";
  const now = new Date();
  const dateStamp = now.toISOString().slice(0, 10).replace(/-/g, "");
  const amzDate = dateStamp + "T" + now.toISOString().slice(11, 19).replace(/:/g, "") + "Z";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const canonicalQueryParts = [
    `X-Amz-Algorithm=AWS4-HMAC-SHA256`,
    `X-Amz-Credential=${encodeURIComponent(credentials.accessKeyId + "/" + credentialScope)}`,
    `X-Amz-Date=${amzDate}`,
    `X-Amz-Expires=${expiresIn}`,
    `X-Amz-SignedHeaders=host`,
  ];
  canonicalQueryParts.sort();
  const canonicalQueryString = canonicalQueryParts.join("&");

  const canonicalRequest = [
    "GET",
    "/mqtt",
    canonicalQueryString,
    `host:${endpoint}`,
    "",
    "host",
    sha256Hex(""),
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = getSignatureKey(credentials.secretAccessKey, dateStamp, region, service);
  const signature = hmacSha256(signingKey, stringToSign).toString("hex");

  let signedUrl = `wss://${endpoint}/mqtt?${canonicalQueryString}&X-Amz-Signature=${signature}`;
  if (credentials.sessionToken) {
    signedUrl += `&X-Amz-Security-Token=${encodeURIComponent(credentials.sessionToken)}`;
  }
  return signedUrl;
}

// --- Cognito credential exchange ---

async function cognitoRequest(region, target, body) {
  const url = `https://cognito-identity.${region}.amazonaws.com/`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": `AWSCognitoIdentityService.${target}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Cognito ${target} failed (${response.status}): ${errorText}`);
  }
  return response.json();
}

async function attachPolicy(regionConfig, accessToken, identityId) {
  const attachPolicyUrl = `${regionConfig.api_base}/ccarusermgnt/api/v1/user-vehicle/attach-policy`;

  try {
    const response = await fetch(attachPolicyUrl, {
      method: "POST",
      headers: {
        ...API_HEADERS,
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ target: identityId }),
    });

    const text = await response.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); } catch { /* keep null */ }
    }

    if (!response.ok) {
      return { attached: false, message: `attach-policy failed (${response.status})` };
    }

    const code = Number(payload?.code);
    if (Number.isFinite(code) && code !== 200000) {
      return { attached: false, message: `attach-policy code ${code}` };
    }

    return { attached: true, message: payload?.message || "ok" };
  } catch (e) {
    return { attached: false, message: `attach-policy error: ${e.message}` };
  }
}

// --- MQTT Manager ---

class MqttManager {
  constructor() {
    this.client = null;
    this.credentials = null;
    this.credentialExpiry = 0;
    this.vin = null;
    this._connectToken = 0;
    this._reconnectAttempts = 0;
    this._reconnectTimer = null;
    this._heartbeatTimer = null;
    this._destroyed = false;
    this._onTelemetry = null; // callback: (topic, messages) => void
    this._onStatusChange = null; // callback: (status, message?) => void
  }

  /**
   * Get MQTT credentials via Cognito + attach IoT policy.
   */
  async _ensureCredentials() {
    const now = Date.now();
    if (this.credentials && this.credentialExpiry > now + 300000) return;

    const region = authManager.region;
    const mqttConfig = MQTT_CONFIG[region] || MQTT_CONFIG.vn;
    const regionConfig = authManager.getRegionConfig(region);
    const accessToken = authManager.accessToken;

    const loginProvider = mqttConfig.cognitoLoginProvider || regionConfig.auth0_domain;
    const logins = { [loginProvider]: accessToken };

    // Step 1: GetId
    const getIdResult = await cognitoRequest(mqttConfig.region, "GetId", {
      IdentityPoolId: mqttConfig.cognitoPoolId,
      Logins: logins,
    });
    const identityId = getIdResult.IdentityId;
    if (!identityId) throw new Error("No IdentityId from Cognito GetId");

    // Step 2: GetCredentialsForIdentity
    const credsResult = await cognitoRequest(mqttConfig.region, "GetCredentialsForIdentity", {
      IdentityId: identityId,
      Logins: logins,
    });
    const creds = credsResult.Credentials;
    if (!creds) throw new Error("No Credentials from Cognito");

    // Step 3: Attach IoT policy
    const policyResult = await attachPolicy(regionConfig, accessToken, identityId);
    if (!policyResult.attached) {
      console.warn("[MQTT] Policy attach failed:", policyResult.message);
    }

    this.credentials = {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretKey,
      sessionToken: (creds.SessionToken || "").trim(),
      identityId,
    };

    // Parse expiration
    let expirationMs = NaN;
    if (typeof creds.Expiration === "number") {
      expirationMs = creds.Expiration > 1e12 ? creds.Expiration : creds.Expiration * 1000;
    } else if (typeof creds.Expiration === "string") {
      expirationMs = Date.parse(creds.Expiration);
    }
    this.credentialExpiry = Number.isFinite(expirationMs) ? expirationMs : now + 3600000;
  }

  /**
   * Connect to MQTT broker.
   */
  async connect(vin, onTelemetry, onStatusChange) {
    if (this._destroyed) return;
    if (!vin) return;

    this._onTelemetry = onTelemetry;
    this._onStatusChange = onStatusChange;
    this.vin = vin;
    this._reconnectAttempts = 0;
    this._destroyed = false;

    if (this.client) {
      this._closeConnection();
    }

    const connectToken = ++this._connectToken;
    this._setStatus("connecting");

    try {
      await authManager.ensureValidToken();
      await this._ensureCredentials();

      const mqttConfig = MQTT_CONFIG[authManager.region] || MQTT_CONFIG.vn;
      const url = signMqttWebSocketUrl(mqttConfig.endpoint, mqttConfig.region, this.credentials);
      const clientId = `${vin.substring(0, 12)}-${connectToken}`;

      this.client = mqtt.connect(url, {
        clientId,
        clean: true,
        keepalive: mqttConfig.keepAlive || 300,
        reconnectPeriod: 0,
        connectTimeout: 15000,
        protocolVersion: 4,
      });

      this.client.on("connect", () => {
        if (this._connectToken !== connectToken || this._destroyed) return;
        this._reconnectAttempts = 0;
        console.log("[MQTT] Connected to", mqttConfig.endpoint);
        this._setStatus("connected");
        this._subscribe(vin);
      });

      this.client.on("message", (topic, payload) => {
        if (this._connectToken !== connectToken || this._destroyed) return;
        this._handleMessage(topic, payload);
      });

      this.client.on("error", (err) => {
        if (this._connectToken !== connectToken || this._destroyed) return;
        console.error("[MQTT] Error:", err.message);
        this._setStatus("error", err.message);
      });

      this.client.on("close", () => {
        if (this._connectToken !== connectToken || this._destroyed) return;
        console.log("[MQTT] Connection closed");
        this._setStatus("disconnected");
        this._stopHeartbeat();
        this._scheduleReconnect();
      });

      this.client.on("offline", () => {
        if (this._connectToken !== connectToken || this._destroyed) return;
        this._setStatus("disconnected");
      });
    } catch (e) {
      console.error("[MQTT] Connection failed:", e);
      this._setStatus("error", e.message);
      this._scheduleReconnect();
    }
  }

  _subscribe(vin) {
    if (!this.client) return;
    const topics = [
      `/mobile/${vin}/push`,
      `monitoring/server/${vin}/push`,
      `/server/${vin}/remctrl`,
    ];
    topics.forEach((topic) => {
      this.client.subscribe(topic, { qos: 1 }, (err) => {
        if (err) {
          console.error(`[MQTT] Subscribe failed for ${topic}:`, err);
        } else {
          console.log(`[MQTT] Subscribed to ${topic}`);
        }
      });
    });
  }

  _handleMessage(topic, payload) {
    try {
      const text = payload.toString();
      const safeParse = (v) => {
        if (typeof v !== "string") return v;
        try { return JSON.parse(v); } catch { return v; }
      };

      const extractMessages = (raw) => {
        if (!raw) return [];
        if (Array.isArray(raw)) return raw;
        if (Array.isArray(raw.messages)) return raw.messages;
        if (Array.isArray(raw.data)) return raw.data;
        if (Array.isArray(raw.payloads)) return raw.payloads;
        if (Array.isArray(raw.body)) return raw.body;
        if (Array.isArray(raw.data?.data)) return raw.data.data;

        const parsedPayload = safeParse(raw.payload);
        if (Array.isArray(parsedPayload)) return parsedPayload;
        if (parsedPayload) {
          const nested = extractMessages(parsedPayload);
          if (nested.length) return nested;
        }

        const parsedMessage = safeParse(raw.message);
        if (Array.isArray(parsedMessage)) return parsedMessage;
        if (parsedMessage) {
          const nestedMessage = extractMessages(parsedMessage);
          if (nestedMessage.length) return nestedMessage;
        }

        return [raw];
      };

      const parsed = safeParse(text);
      const messages = extractMessages(parsed);

      const telemetryMessages = messages
        .map((m) => {
          if (!m || typeof m !== "object") return null;

          let deviceKey = m.deviceKey || m.device_key || m.path || m.deviceId || m.device_id;
          if (!deviceKey && m.objectId != null && m.instanceId != null && m.resourceId != null) {
            deviceKey = `${m.objectId}/${m.instanceId}/${m.resourceId}`;
          }
          if (typeof deviceKey === "string" && deviceKey.includes("/")) {
            const parts = deviceKey.split("/").filter(Boolean);
            if (parts.length === 3) {
              deviceKey = `${parts[0]}_${parts[1]}_${parts[2]}`;
            }
          }
          if (!deviceKey) return null;
          if (deviceKey === m.deviceKey) return m;
          return { ...m, deviceKey };
        })
        .filter(Boolean);

      if (telemetryMessages.length === 0) return;

      if (this._onTelemetry) {
        this._onTelemetry(topic, telemetryMessages);
      }
    } catch (e) {
      console.error("[MQTT] Message parse error:", e);
    }
  }

  _scheduleReconnect() {
    if (this._destroyed || !this.vin || this._reconnectTimer) return;

    this._reconnectAttempts += 1;
    const delayMs = Math.min(5000 * Math.pow(2, Math.min(this._reconnectAttempts - 1, 5)), 60000);
    const token = this._connectToken;

    console.log(`[MQTT] Reconnect #${this._reconnectAttempts} in ${delayMs}ms`);
    this._setStatus("connecting");

    this._reconnectTimer = setTimeout(async () => {
      this._reconnectTimer = null;
      if (this._connectToken !== token || this._destroyed || !this.vin) return;

      this._closeConnection();
      try {
        await authManager.ensureValidToken();
        await this._ensureCredentials();

        const mqttConfig = MQTT_CONFIG[authManager.region] || MQTT_CONFIG.vn;
        const url = signMqttWebSocketUrl(mqttConfig.endpoint, mqttConfig.region, this.credentials);
        const reconnectToken = ++this._connectToken;
        const clientId = `${this.vin.substring(0, 12)}-${reconnectToken}`;

        this.client = mqtt.connect(url, {
          clientId,
          clean: true,
          keepalive: mqttConfig.keepAlive || 300,
          reconnectPeriod: 0,
          connectTimeout: 15000,
          protocolVersion: 4,
        });

        this.client.on("connect", () => {
          if (this._connectToken !== reconnectToken || this._destroyed) return;
          this._reconnectAttempts = 0;
          console.log("[MQTT] Reconnected");
          this._setStatus("connected");
          this._subscribe(this.vin);
        });

        this.client.on("message", (topic, payload) => {
          if (this._connectToken !== reconnectToken || this._destroyed) return;
          this._handleMessage(topic, payload);
        });

        this.client.on("error", (err) => {
          if (this._connectToken !== reconnectToken || this._destroyed) return;
          console.error("[MQTT] Reconnect error:", err.message);
          this._setStatus("error", err.message);
        });

        this.client.on("close", () => {
          if (this._connectToken !== reconnectToken || this._destroyed) return;
          this._setStatus("disconnected");
          this._stopHeartbeat();
          this._scheduleReconnect();
        });
      } catch (e) {
        console.error("[MQTT] Reconnect failed:", e);
        this._setStatus("error", e.message);
        this._scheduleReconnect();
      }
    }, delayMs);
  }

  _closeConnection() {
    if (!this.client) return;
    try { this.client.removeAllListeners(); } catch {}
    try { this.client.end(true); } catch {}
    this.client = null;
  }

  _stopHeartbeat() {
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
  }

  _setStatus(status, message) {
    if (this._onStatusChange) {
      this._onStatusChange(status, message);
    }
  }

  disconnect() {
    this._destroyed = true;
    this._connectToken += 1;
    this._stopHeartbeat();
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._closeConnection();
    this._setStatus("disconnected");
  }
}

export const mqttManager = new MqttManager();
