/**
 * Electron Main Process — VFDashboard
 *
 * Creates the BrowserWindow, registers IPC handlers, and manages
 * the application lifecycle. All VinFast API communication happens
 * in this process (auth, signing, MQTT).
 *
 * Uses a custom `app://` protocol to serve static files so that
 * absolute asset paths (/_astro/...) resolve correctly.
 */

import { app, BrowserWindow, Menu, ipcMain, shell, protocol, net, session, dialog } from "electron";
import { access, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Dynamic imports to avoid top-level side effects before app.ready
let authManager, apiRequest, mqttManager;

const isDev = !app.isPackaged;

// === WINDOWS GPU FIX (debug mode — flags applied individually for testing) ===
// Set WIN_GPU_FIX env or use DevTools console to test fixes interactively
if (process.platform === "win32") {
  // All fixes disabled for diagnostic build — test via DevTools console
}

function getDistPath() {
  return path.join(__dirname, "..", "dist-electron", "client");
}

function resolveAppFilePath(requestUrl, distPath) {
  let pathname = "/";
  try {
    pathname = decodeURIComponent(new URL(requestUrl).pathname || "/");
  } catch {
    return null;
  }

  if (pathname.endsWith("/")) {
    pathname += "index.html";
  }

  const normalized = path.posix.normalize(pathname).replace(/^\/+/, "");
  const distRoot = path.resolve(distPath);
  const resolved = path.resolve(distRoot, normalized);

  // Block traversal attempts outside dist-electron/client
  if (resolved !== distRoot && !resolved.startsWith(`${distRoot}${path.sep}`)) {
    return null;
  }

  return resolved;
}

// Register custom protocol BEFORE app.ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: "app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

// Prevent multiple instances — single instance lock
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

let mainWindow = null;

function buildAppMenu() {
  const isMac = process.platform === "darwin";
  const appVersion = app.getVersion();

  const aboutClick = () => {
    dialog.showMessageBox(mainWindow, {
      type: "info",
      title: "About VFDashboard",
      message: "VFDashboard",
      detail: `Version ${appVersion}\n\nVinFast Connected Car Dashboard\nBuilt by VF9 Club Community\n\n© 2026 VF9 Club Community`,
    });
  };

  const template = [
    // macOS app menu
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { label: "About VFDashboard", click: aboutClick },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          },
        ]
      : []),
    // Edit menu (copy/paste for login form)
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    // View menu
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    // Window menu
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        ...(isMac ? [{ role: "zoom" }, { type: "separator" }, { role: "front" }] : [{ role: "close" }]),
      ],
    },
    // Help menu
    {
      label: "Help",
      submenu: [
        ...(!isMac ? [{ label: "About VFDashboard", click: aboutClick }, { type: "separator" }] : []),
        {
          label: "VF9 Club Community",
          click: () => shell.openExternal("https://www.facebook.com/groups/706124277686588/"),
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 900,
    minHeight: 700,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: { x: 16, y: 16 },
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // Required for preload to use require()
      spellcheck: false,
      devTools: true,
    },
    show: false,
    backgroundColor: "#111827",
  });

  // Show when ready to avoid white flash
  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
    // DEBUG BUILD: open DevTools in detached window for GPU diagnosis
    try {
      mainWindow.webContents.openDevTools({ mode: "detach" });
    } catch (e) {
      console.error("Failed to open DevTools:", e);
    }
  });

  // F12 / Ctrl+Shift+I to toggle DevTools (works even if menu doesn't)
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.key === "F12" ||
        (input.control && input.shift && input.key.toLowerCase() === "i")) {
      mainWindow.webContents.toggleDevTools();
    }
  });

  // Electron layout overrides — injected after page loads
  mainWindow.webContents.on("did-finish-load", () => {
    // Viewport-locked layout: remove max-height caps so cards fill available space
    // + increase Vehicle Status item spacing for balanced look
    mainWindow.webContents.insertCSS(`
      main [class*="max-h-"] { max-height: none !important; }
      main .custom-scrollbar > div { padding-bottom: 0.375rem !important; }
    `);

    // macOS: make header area draggable
    if (process.platform === "darwin") {
      mainWindow.webContents.insertCSS(`
        header { -webkit-app-region: drag; }
        header button, header a, header select, header input,
        header [role="button"], header .cursor-pointer,
        header img, header svg { -webkit-app-region: no-drag; }

        /* Drawers/overlays (z-[100]) must override the OS drag zone
           so close buttons and backdrop clicks work correctly */
        .fixed[class*="z-["] { -webkit-app-region: no-drag; }
      `);
    }
  });

  // Open external links in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  // Security: restrict navigation to app:// and devUrl only
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const devUrl = process.env.ELECTRON_DEV_URL;
    if (url.startsWith("app://")) return; // Allow app:// protocol
    if (devUrl && url.startsWith(devUrl)) return; // Allow dev server
    // Block all other navigation — open in external browser instead
    event.preventDefault();
    shell.openExternal(url);
  });

  // Load the app
  const devUrl = process.env.ELECTRON_DEV_URL;

  if (isDev) {
    console.log(`[Main] isDev=${isDev}, devUrl=${devUrl || "none"}`);
  }

  if (devUrl) {
    try {
      await mainWindow.loadURL(devUrl);
    } catch (e) {
      console.error(`[Main] Failed to load dev server:`, e.message);
      app.quit();
      return;
    }
  } else {
    try {
      await mainWindow.loadURL("app://localhost/login/index.html");
    } catch (e) {
      console.error(`[Main] Failed to load app:`, e.message);
    }
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  return mainWindow;
}

function registerIpcHandlers() {
  // --- Auth ---
  ipcMain.handle("auth:login", async (_event, email, password, region, rememberMe) => {
    try {
      const result = await authManager.login(email, password, region, rememberMe);
      return { success: true, ...result };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle("auth:logout", async () => {
    mqttManager.disconnect();
    authManager.logout();
    return { success: true };
  });

  ipcMain.handle("auth:check", async () => {
    // Try auto-login from saved encrypted session if not already authenticated
    if (!authManager.isAuthenticated()) {
      await authManager.tryAutoLogin();
    }
    return {
      authenticated: authManager.isAuthenticated(),
      region: authManager.region,
    };
  });

  // --- API ---
  ipcMain.handle("api:request", async (_event, method, apiPath, body, options) => {
    try {
      return await apiRequest(method, apiPath, body, options);
    } catch (e) {
      return { status: 500, data: { error: e.message } };
    }
  });

  // --- MQTT ---
  ipcMain.handle("mqtt:connect", async (_event, vin) => {
    try {
      await mqttManager.connect(
        vin,
        (topic, messages) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("mqtt:telemetry", topic, messages);
          }
        },
        (status, message) => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send("mqtt:status", status, message);
          }
        },
      );
      return { success: true };
    } catch (e) {
      return { success: false, error: e.message };
    }
  });

  ipcMain.handle("mqtt:disconnect", async () => {
    mqttManager.disconnect();
    return { success: true };
  });
}

// --- App Lifecycle ---

app.whenReady().then(async () => {
  // Register app:// protocol handler to serve static files
  const distPath = getDistPath();
  protocol.handle("app", async (request) => {
    let filePath = resolveAppFilePath(request.url, distPath);
    if (!filePath) {
      return new Response("Not found", { status: 404 });
    }

    try {
      const info = await stat(filePath);
      // If path is a directory, serve its index.html (handles /login → /login/index.html)
      if (info.isDirectory()) {
        filePath = path.join(filePath, "index.html");
        await access(filePath, fsConstants.R_OK);
      }
    } catch {
      return new Response("Not found", { status: 404 });
    }

    return net.fetch(pathToFileURL(filePath).toString());
  });

  // Security: set Content-Security-Policy for production
  if (!isDev) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          "Content-Security-Policy": [
            "default-src 'self' app:; " +
            "script-src 'self' 'unsafe-inline' 'unsafe-eval' app:; " +
            "style-src 'self' 'unsafe-inline' app:; " +
            "img-src 'self' app: data: https:; " +
            "connect-src 'self' app: https://*.vinfast.vn https://*.vinfastauto.us " +
              "https://*.vinfastauto.eu https://*.auth0.com https://*.amazonaws.com " +
              "wss://*.vinfast.vn https://nominatim.openstreetmap.org " +
              "https://*.tile.openstreetmap.org https://api.open-meteo.com; " +
            "font-src 'self' app: data:;",
          ],
        },
      });
    });
  }

  // Import modules after app is ready
  const authModule = await import("./auth.js");
  const apiModule = await import("./api-client.js");
  const mqttModule = await import("./mqtt-manager.js");

  authManager = authModule.authManager;
  apiRequest = apiModule.apiRequest;
  mqttManager = mqttModule.mqttManager;

  // Register IPC handlers once (not per-window)
  registerIpcHandlers();

  // Build application menu (About, Edit, View, Window, Help)
  buildAppMenu();

  await createWindow();

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createWindow();
    }
  });
});

// Focus existing window when second instance is launched
app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on("window-all-closed", () => {
  mqttManager?.disconnect();
  if (process.platform !== "darwin") {
    app.quit();
  }
});
