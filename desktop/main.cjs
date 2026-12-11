const { app, BrowserWindow, Tray, Menu, ipcMain, Notification, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');

if (process.platform === 'win32') {
  app.setAppUserModelId('com.velox.ai');
}

const PROD_URL = 'https://velox-ai-five.vercel.app';
// Same icon the desktop shortcut (Velox AI.lnk -> Velox-AI.exe,0) displays:
// the dark circular atom logo embedded in Velox-AI.exe. Shipped as a real
// multi-size .ico next to this file (favicon.ico is a JPEG in disguise and
// public/icons/icon-512.png is different green artwork, so neither is used).
const ICON_PATH = path.join(__dirname, 'icon.ico');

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
    icon: appIcon(),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.setIcon(appIcon());
  mainWindow.once('ready-to-show', () => mainWindow?.show());

  // Prefer the locally bundled build so window.veloxDesktop is always present;
  // fall back to the deployed site only when dist/ is missing or fails to load.
  const indexPath = path.join(__dirname, '..', 'dist', 'index.html');
  if (fs.existsSync(indexPath)) {
    mainWindow.loadFile(indexPath).catch(() => {
      mainWindow?.loadURL(PROD_URL).catch(() => {});
    });
  } else {
    mainWindow.loadURL(PROD_URL).catch(() => {});
  }

  mainWindow.webContents.on('did-fail-load', (_event, _code, _description, validatedURL, isMainFrame) => {
    if (!isMainFrame || !validatedURL) return;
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
      label: 'فتح Velox AI',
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

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(() => {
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
