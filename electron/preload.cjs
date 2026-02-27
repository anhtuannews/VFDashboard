/**
 * Preload Script — IPC Bridge
 *
 * Exposes a safe `window.electronAPI` object to the renderer
 * via contextBridge. All communication goes through IPC channels.
 */

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  // --- Auth ---
  login: (email, password, region, rememberMe) =>
    ipcRenderer.invoke("auth:login", email, password, region, rememberMe),

  logout: () => ipcRenderer.invoke("auth:logout"),

  checkAuth: () => ipcRenderer.invoke("auth:check"),

  // --- API ---
  apiRequest: (method, path, body, options) =>
    ipcRenderer.invoke("api:request", method, path, body, options),

  // --- MQTT ---
  mqttConnect: (vin) => ipcRenderer.invoke("mqtt:connect", vin),

  mqttDisconnect: () => ipcRenderer.invoke("mqtt:disconnect"),

  // MQTT events: main → renderer
  onMqttTelemetry: (callback) => {
    const handler = (_event, topic, messages) => callback(topic, messages);
    ipcRenderer.on("mqtt:telemetry", handler);
    return () => ipcRenderer.removeListener("mqtt:telemetry", handler);
  },

  onMqttStatus: (callback) => {
    const handler = (_event, status, message) => callback(status, message);
    ipcRenderer.on("mqtt:status", handler);
    return () => ipcRenderer.removeListener("mqtt:status", handler);
  },

  // --- App Info ---
  isElectron: true,
  platform: process.platform,
});
