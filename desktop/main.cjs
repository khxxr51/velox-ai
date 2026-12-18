const { app, BrowserWindow, Tray, Menu, ipcMain, Notification, nativeImage, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');

if (process.platform === 'win32') {
  app.setAppUserModelId('com.velox.ai');
}
app.setName('Velox AI');
// Larger HTTP disk cache so repeat launches reuse the UI assets instead of
// re-downloading everything. Must be set before the app is ready.
app.commandLine.appendSwitch('disk-cache-size', '268435456');

const PROD_URL = 'https://velox-ai-five.vercel.app';
// Same icon the desktop shortcut (Velox AI.lnk -> Velox-AI.exe,0) displays:
// the dark circular atom logo embedded in Velox-AI.exe. Shipped as a real
// multi-size .ico next to this file (the transparent crystal mark,
const ICON_PATH = path.join(__dirname, 'velox-real.ico');
const SPLASH_ICON_PATH = path.join(__dirname, 'splash-icon.png');

// Shown instantly so the window never flashes white while the real UI loads
// in the background (local dist/ is near-instant; the remote site is not).
// Local file, not data:, so the bundled atom splash-icon.png resolves.
const SPLASH_HTML_PATH = path.join(__dirname, 'splash.html');
const SPLASH_HTML = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#0f1115;color:#e5e7eb;font-family:'Segoe UI',Tahoma,Arial,sans-serif}
.wrap{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px}
.logo{width:72px;height:72px;border-radius:50%;overflow:hidden;box-shadow:0 10px 40px rgba(0,0,0,.5)}
.logo img{width:100%;height:100%;display:block;object-fit:cover}
.title{font-size:20px;font-weight:700;letter-spacing:.02em}
.sub{font-size:13px;color:#9ca3af}
.bar{width:160px;height:4px;border-radius:9999px;background:rgba(255,255,255,.08);overflow:hidden}
.bar i{display:block;height:100%;width:40%;border-radius:9999px;background:linear-gradient(90deg,#2563EB,#4F46E5);animation:slide 1.1s ease-in-out infinite}
@keyframes slide{0%{transform:translateX(160%)}100%{transform:translateX(-160%)}}
</style></head><body><div class="wrap">
<div class="logo"><img src="splash-icon.png" alt=""></div>
<div class="title">Velox AI</div><div class="sub">جارٍ التحميل…</div>
<div class="bar"><i></i></div>
</div></body></html>`)}`;

let mainWindow = null;
let tray = null;
let isQuitting = false;

function appIcon() {
  try {
    if (fs.existsSync(ICON_PATH)) return nativeImage.createFromPath(ICON_PATH);
  } catch {}
  // Packaged fallback: the icon embedded in the executable itself.
  try {
    const exeIcon = nativeImage.createFromPath(process.execPath);
    if (!exeIcon.isEmpty()) return exeIcon;
  } catch {}
  return nativeImage.createEmpty();
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    showMainWindow();
    return;
  }

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: 'Velox AI',
    icon: path.join(__dirname, 'velox-real.ico'),
    backgroundColor: '#0f1115',
    autoHideMenuBar: true,
    // Show immediately (splash + dark background) instead of waiting for
    // ready-to-show, so launch feels instant with no white flash.
    show: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Keep task polling/notifications running while hidden in the tray.
      backgroundThrottling: false,
    },
  });

  mainWindow.setIcon(path.join(__dirname, 'velox-real.ico'));

  // Instant splash first, then the real UI replaces it in the same window.
  if (fs.existsSync(SPLASH_HTML_PATH)) {
    mainWindow.loadFile(SPLASH_HTML_PATH).catch(() => mainWindow?.loadURL(SPLASH_HTML).catch(() => {}));
  } else {
    mainWindow.loadURL(SPLASH_HTML).catch(() => {});
  }

  // Live UI first so every launch shows the freshly deployed interface;
  // the local dist/ bundle is only a fallback when the network is down.
  mainWindow.loadURL(PROD_URL).catch(() => {
    const indexPath = path.join(__dirname, '..', 'dist', 'index.html');
    if (fs.existsSync(indexPath)) {
      mainWindow?.loadFile(indexPath).catch(() => {});
    }
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingAuthUrl) {
      const url = pendingAuthUrl;
      pendingAuthUrl = null;
      mainWindow?.webContents.send('velox-auth-callback', url);
    }
  });

  mainWindow.webContents.on('did-fail-load', (_event, _code, _description, validatedURL, isMainFrame) => {
    if (!isMainFrame || !validatedURL) return;
    if (validatedURL.startsWith('data:')) return;
    if (validatedURL.startsWith('file://') && !validatedURL.includes('index.html')) return;
    if (validatedURL.startsWith('file://')) {
      mainWindow?.loadURL(PROD_URL).catch(() => {});
    }
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function createTray() {
  if (tray) return;
  const base = appIcon();
  const trayIcon = base.isEmpty() ? base : base.resize({ width: 16, height: 16 });
  tray = new Tray(trayIcon);
  tray.setToolTip('Velox AI');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'فتح التطبيق',
      click: () => showMainWindow(),
    },
    { type: 'separator' },
    {
      label: 'خروج نهائي',
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => showMainWindow());
  tray.on('click', () => showMainWindow());
}

function handleNotify(_event, payload) {
  const title = typeof payload?.title === 'string' ? payload.title.trim().slice(0, 200) : '';
  if (!title) return;
  const body = typeof payload?.body === 'string' ? payload.body.slice(0, 1000) : '';
  try {
    if (!Notification.isSupported()) return;
    const icon = appIcon();
    const options = { title, body, silent: false };
    if (!icon.isEmpty()) options.icon = icon;
    const notification = new Notification(options);
    notification.on('click', () => showMainWindow());
    notification.show();
  } catch {}
}

ipcMain.on('velox-notify', handleNotify);
ipcMain.on('velox-show-notification', handleNotify);

// Renderer -> system browser for OAuth authorize URLs only (Google rejects embedded
// WebViews). The host+path gate is re-checked here; the preload gate is not trusted.
ipcMain.on('velox-open-external', (_event, payload) => {
  const url = typeof payload?.url === 'string' ? payload.url : '';
  if (!url || url.length > 4096) return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.supabase.co') || !parsed.pathname.startsWith('/auth/v1/authorize')) return;
  } catch {
    return;
  }
  shell.openExternal(url).catch(() => {});
});

// velox://login-callback deep link: register the scheme, then forward auth returns
// to the renderer (which parses ?code= / #access_token= and completes sign-in).
// Cold start: the URL rides process.argv; warm start: second-instance argv.
const VELOX_PROTOCOL = 'velox';
let pendingAuthUrl = null;

function forwardAuthUrl(url) {
  if (!url || !url.startsWith(`${VELOX_PROTOCOL}://login-callback`)) return;
  pendingAuthUrl = url;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('velox-auth-callback', url);
  }
}

function authUrlFromArgv(argv) {
  if (!Array.isArray(argv)) return '';
  return argv.find((arg) => typeof arg === 'string' && arg.startsWith(`${VELOX_PROTOCOL}://login-callback`)) || '';
}

if (!app.isDefaultProtocolClient(VELOX_PROTOCOL)) {
  try {
    app.setAsDefaultProtocolClient(VELOX_PROTOCOL);
  } catch {}
}
app.on('open-url', (event, url) => {
  event.preventDefault();
  forwardAuthUrl(url);
});

// Single instance: a second launch (shortcut/taskbar icon while the app is
// already running in the background/tray) just surfaces the existing
// window instantly instead of starting a fresh copy from scratch.
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    forwardAuthUrl(authUrlFromArgv(argv));
    showMainWindow();
  });

  app.whenReady().then(() => {
    forwardAuthUrl(authUrlFromArgv(process.argv));
    // HTTP cache for the default session (assets reused across launches).
    try {
      session.defaultSession.setCacheSize?.(268435456);
    } catch {}
    // Clear stale HTTP/service-worker caches on every cold launch so the
    // new Solar interface (velox-v95) renders immediately, never an old shell.
    try { void session.defaultSession.clearCache(); } catch {}
    try { void session.defaultSession.clearStorageData({ storages: ['cachestorage', 'serviceworkers'] }); } catch {}
    createWindow();
    createTray();
  });

  app.on('window-all-closed', () => {
    // Keep running in the system tray on Windows; only quit via tray menu / before-quit.
  });

  app.on('before-quit', () => {
    isQuitting = true;
    if (tray) {
      tray.destroy();
      tray = null;
    }
  });

  app.on('activate', () => showMainWindow());
}
