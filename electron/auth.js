/**
 * Auth Manager — Electron Main Process
 *
 * Handles Auth0 OAuth2 Resource Owner Password Grant directly.
 * Tokens stored in-memory. When "Remember Me" is checked, the
 * refresh_token is persisted to an AES-256-GCM encrypted file
 * so the user can auto-login on next app launch.
 *
 * Encryption key is derived from a machine-bound secret using scrypt.
 * No OS Keychain/DPAPI access required.
 */

import { app } from "electron";
import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const REGIONS = {
  vn: {
    auth0_domain: "vin3s.au.auth0.com",
    auth0_client_id: "jE5xt50qC7oIh1f32qMzA6hGznIU5mgH",
    auth0_audience: "https://vin3s.au.auth0.com/api/v2/",
    api_base: "https://mobile.connected-car.vinfast.vn",
  },
  us: {
    auth0_domain: "vinfast-us-prod.us.auth0.com",
    auth0_client_id: "xhGY7XKDFSk1Q22rxidvwujfz0EPAbUP",
    auth0_audience: "https://vinfast-us-prod.us.auth0.com/api/v2/",
    api_base: "https://mobile.connected-car.vinfastauto.us",
  },
  eu: {
    auth0_domain: "vinfast-eu-prod.eu.auth0.com",
    auth0_client_id: "dxxtNkkhsPWW78x6s1BWQlmuCfLQrkze",
    auth0_audience: "https://vinfast-eu-prod.eu.auth0.com/api/v2/",
    api_base: "https://mobile.connected-car.vinfastauto.eu",
  },
};

// --- Encryption helpers (AES-256-GCM, machine-bound key) ---

const AUTH_FILE = "vf-session.enc";
const SALT = "VFDashboard-electron-v1";

function getAuthFilePath() {
  return path.join(app.getPath("userData"), AUTH_FILE);
}

/** Derive a 32-byte key from machine-specific info (no Keychain needed). */
function deriveKey() {
  const material = `${SALT}:${os.hostname()}:${os.userInfo().username}:${app.getPath("userData")}`;
  return scryptSync(material, SALT, 32);
}

function encrypt(plaintext) {
  const key = deriveKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Store as: iv (12) + tag (16) + ciphertext
  return Buffer.concat([iv, tag, encrypted]);
}

function decrypt(buffer) {
  const key = deriveKey();
  const iv = buffer.subarray(0, 12);
  const tag = buffer.subarray(12, 28);
  const ciphertext = buffer.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return decipher.update(ciphertext, null, "utf8") + decipher.final("utf8");
}

// --- Auth Manager ---

class AuthManager {
  constructor() {
    this.accessToken = null;
    this.refreshToken = null;
    this.region = "vn";
    this.tokenExpiresAt = 0;
    this.rememberMe = false;
  }

  getRegionConfig(region) {
    return REGIONS[region] || REGIONS.vn;
  }

  /**
   * Login with email + password via Auth0 Resource Owner Password Grant.
   */
  async login(email, password, region = "vn", rememberMe = false) {
    this.region = region;
    this.rememberMe = rememberMe;
    const config = this.getRegionConfig(region);

    const response = await fetch(`https://${config.auth0_domain}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.auth0_client_id,
        audience: config.auth0_audience,
        grant_type: "password",
        scope: "offline_access openid profile email",
        username: email,
        password,
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      let errorMessage = data.message || data.error_description || "Login failed";
      if (response.status === 401 || data.error === "invalid_grant") {
        errorMessage = "Incorrect email or password. Please check your credentials.";
      } else if (response.status === 429) {
        errorMessage = "Too many attempts. Please try again later.";
      } else if (response.status >= 500) {
        errorMessage = "VinFast server error. Please try again later.";
      }
      throw new Error(errorMessage);
    }

    this.accessToken = data.access_token;
    this.refreshToken = data.refresh_token || null;
    this.tokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;

    // Persist refresh token if Remember Me is checked
    if (this.rememberMe && this.refreshToken) {
      this._saveSession();
    }

    return { success: true, region };
  }

  /**
   * Refresh the access token using stored refresh_token.
   */
  async refresh() {
    if (!this.refreshToken) {
      throw new Error("No refresh token available");
    }

    const config = this.getRegionConfig(this.region);

    const response = await fetch(`https://${config.auth0_domain}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: config.auth0_client_id,
        grant_type: "refresh_token",
        refresh_token: this.refreshToken,
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      this.accessToken = null;
      this.refreshToken = null;
      this._clearSession();
      throw new Error(data.error_description || "Token refresh failed");
    }

    this.accessToken = data.access_token;
    if (data.refresh_token) {
      this.refreshToken = data.refresh_token;
    }
    this.tokenExpiresAt = Date.now() + (data.expires_in || 3600) * 1000;

    // Update persisted session with new refresh token
    if (this.rememberMe && this.refreshToken) {
      this._saveSession();
    }

    return true;
  }

  /**
   * Try auto-login from saved encrypted session.
   * Returns true if successful, false otherwise.
   */
  async tryAutoLogin() {
    const saved = this._loadSession();
    if (!saved) return false;

    this.refreshToken = saved.refreshToken;
    this.region = saved.region || "vn";
    this.rememberMe = true;

    try {
      await this.refresh();
      return true;
    } catch {
      // Saved token invalid/expired — clean up
      this._clearSession();
      this.refreshToken = null;
      this.rememberMe = false;
      return false;
    }
  }

  /**
   * Check if the current access token needs refreshing.
   */
  async ensureValidToken() {
    if (!this.accessToken) {
      throw new Error("Not authenticated");
    }

    // Refresh 5 minutes before expiry
    if (this.tokenExpiresAt && Date.now() > this.tokenExpiresAt - 300000) {
      await this.refresh();
    }
  }

  /**
   * Logout — clear all tokens from memory and disk.
   */
  logout() {
    this.accessToken = null;
    this.refreshToken = null;
    this.tokenExpiresAt = 0;
    this.rememberMe = false;
    this._clearSession();
  }

  isAuthenticated() {
    return !!this.accessToken;
  }

  // --- Private: encrypted file persistence ---

  _saveSession() {
    try {
      const payload = JSON.stringify({
        refreshToken: this.refreshToken,
        region: this.region,
        savedAt: Date.now(),
      });
      const encrypted = encrypt(payload);
      const dir = path.dirname(getAuthFilePath());
      mkdirSync(dir, { recursive: true });
      writeFileSync(getAuthFilePath(), encrypted);
    } catch (e) {
      console.error("[Auth] Failed to save session:", e.message);
    }
  }

  _loadSession() {
    try {
      const buffer = readFileSync(getAuthFilePath());
      const json = decrypt(buffer);
      const data = JSON.parse(json);

      // Reject sessions older than 30 days
      if (data.savedAt && Date.now() - data.savedAt > 30 * 24 * 60 * 60 * 1000) {
        this._clearSession();
        return null;
      }

      return data;
    } catch {
      return null;
    }
  }

  _clearSession() {
    try {
      unlinkSync(getAuthFilePath());
    } catch {
      // File doesn't exist — ignore
    }
  }
}

export const authManager = new AuthManager();
