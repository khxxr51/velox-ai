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

// منع إغلاق العملية تلقائياً عند أي خطأ غير مُلتقط — عرض رسالة عربية والاستمرار.
function handleFatalError(err, origin) {
  try {
    console.error(`[${origin}]`, err);
  } catch {}
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#0f1115;color:#e5e7eb;font-family:'Segoe UI',Tahoma,Arial,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px}.title{font-size:20px;font-weight:700}.sub{font-size:13px;color:#9ca3af}.btn{margin-top:12px;padding:10px 20px;border:none;border-radius:8px;background:#2563EB;color:#fff;font-weight:600;cursor:pointer}.btn:active{background:#1d4ed8}</style></head><body><div class="title">حدث خطأ في التطبيق</div><div class="sub">تعذر تشغيل جزء من البرنامج. يمكنك المحاولة مرة أخرى أو إغلاق النافذة يدوياً.</div><button class="btn" id="retry">إعادة المحاولة</button><script>document.getElementById('retry').onclick = () => window.location.reload();</script></body></html>`)}`).catch(() => {});
  }
}

process.on('uncaughtException', (err) => {
  handleFatalError(err, 'uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  handleFatalError(reason, 'unhandledRejection');
});

const PROD_URL = 'https://velox-ai-five.vercel.app';
const API_BASE = 'https://velox-ai-five.vercel.app';
// Same icon the desktop shortcut (Velox AI.lnk -> Velox-AI.exe,0) displays:
// the dark circular atom logo embedded in Velox-AI.exe. Shipped as a real
// multi-size .ico next to this file (the transparent crystal mark,
const ICON_PATH = path.join(__dirname, 'velox-real.ico');

// وجه أي طلب إلى /api/* (من واجهة dist/ المدمجة محلياً) إلى API المباشرة على Vercel,
// حتى لو פתח التطبيق من ملف محلي وليس من الرابط البعيد.
function registerApiProxy() {
  const { session } = require('electron');
  try {
    session.defaultSession.webRequest.onBeforeRequest(
      { urls: ['*://*/api/*'] },
      (_details, callback) => {
        const url = _details.url;
        let target = url;
        try {
          const parsed = new URL(url);
          const apiPath = parsed.pathname + parsed.search;
          target = `${API_BASE}${apiPath}`;
        } catch {}
        callback({ redirectUrl: target });
      }
    );
  } catch {}
}

// حقن رؤوس CORS لنطاق السحابة وتمكين طلبات OPTIONS المسبقة (Preflight)
// بحيث تنجح جميع طلبات fetch من النسخة المحلية (file://) إلى السحابة.
function registerCorsHeaders() {
  const { session } = require('electron');
  try {
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: ['https://velox-ai-five.vercel.app/*'] },
      (_details, callback) => {
        const headers = {
          ...(_details.responseHeaders || {}),
          'Access-Control-Allow-Origin': ['*'],
          'Access-Control-Allow-Headers': ['*'],
          'Access-Control-Allow-Methods': ['GET, POST, OPTIONS'],
        };
        callback({ responseHeaders: headers });
      }
    );
  } catch {}
}

// فحص اتصال متطور يختبر /api/chat عبر net.fetch في العملية الرئيسية
// بمهلة 8 ثوانٍ، ويزيل شريط "وضع العمل المحلي" عند النجاح.
async function probeCloudConnectionAdvanced() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${PROD_URL}/api/chat`, {
      signal: controller.signal,
      method: 'OPTIONS',
    });
    clearTimeout(timer);
    return res.ok || res.status === 200 || res.status === 204;
  } catch {
    clearTimeout(timer);
    return false;
  }
}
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

// فحص اتصال بالسحابة مع مهلة قصيرة؛ يُعاد true فقط إذا كان سريعاً ومتاحاً.
async function probeCloudConnection() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${PROD_URL}/`, { signal: controller.signal, method: 'HEAD' });
    clearTimeout(timer);
    return res.ok;
  } catch {
    clearTimeout(timer);
    return false;
  }
}

// شريط صغير يُحقن في الواجهة المدمجة عندما لا يمكن الوصول للسحابة (وضع العمل المحلي).
function showLocalModeBanner() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents
    .executeJavaScript(`
      (() => {
        if (document.getElementById('velox-local-banner')) return;
        const b = document.createElement('div');
        b.id = 'velox-local-banner';
        Object.assign(b.style, {
          position: 'fixed', top: 0, left: 0, right: 0, zIndex: 999999,
          background: '#b45309', color: '#fff', fontFamily: 'Segoe UI, Tahoma, sans-serif',
          fontSize: '13px', padding: '8px 12px', textAlign: 'center', direction: 'rtl',
          boxSizing: 'border-box'
        });
        b.innerHTML = '⚠️ وضع العمل المحلي — لا يوجد اتصال بالسحابة. سيتم المزامنة تلقائياً عند عودة الاتصال.';
        const root = document.documentElement || document.body;
        root.insertAdjacentElement ? root.insertAdjacentElement('afterbegin', b) : root.prepend(b);
      })();
    `)
    .catch(() => {});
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

  // السماح بفتح النوافذ المنبثقة (popups) لنطاقات OAuth بحيث لا تُحظر ولا تُفتح في
  // متصفح خارجي لا يُعيد الجلسة للتطبيق — نافذة Google Sign-In توحد الجلسة داخل التطبيق.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      const allowed =
        parsed.hostname === 'accounts.google.com' ||
        parsed.hostname.endsWith('.supabase.co') ||
        parsed.hostname === 'velox-ai-five.vercel.app';
      if (allowed) {
        return { action: 'allow' };
      }
    } catch {}
    return { action: 'deny' };
  });

  // 1. التحميل الفوري من النسخة المدمجة محلياً أولاً — لا شاشة بيضاء حتى مع الإنترنت الضعيف.
  const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
  mainWindow.loadFile(distIndex).catch(() => mainWindow?.loadURL(SPLASH_HTML).catch(() => {}));

  // 2. في الخلفية: افحص السحابة عبر /api/chat في العملية الرئيسية بمهلة 8 ثوانٍ؛
  //    إذا نجحت انتقل إلى السحابة وأزل شريط "وضع العمل المحلي"، وإلا ابق محلياً.
  probeCloudConnectionAdvanced().then((ok) => {
    if (!ok || !mainWindow || mainWindow.isDestroyed()) {
      showLocalModeBanner();
      return;
    }
    mainWindow
      .loadURL(PROD_URL)
      .then(() => {
        // إزالة شريط وضع العمل المحلي إن وجد بعد نجاح الاتصال بالسحابة.
        mainWindow?.webContents
          .executeJavaScript(
            `document.getElementById('velox-local-banner')?.remove();`
          )
          .catch(() => {});
      })
      .catch(() => showLocalModeBanner());
  });

  // شاشة خطأ عربية مع زر "إعادة المحاولة" عند أي تعثر — بدلاً من الإغلاق التلقائي للنافذة.
  function showLoadError() {
    const errorHtml = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#0f1115;color:#e5e7eb;font-family:'Segoe UI',Tahoma,Arial,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px}
.title{font-size:20px;font-weight:700}.sub{font-size:13px;color:#9ca3af}
.btn{margin-top:12px;padding:10px 20px;border:none;border-radius:8px;background:#2563EB;color:#fff;font-weight:600;cursor:pointer}
.btn:active{background:#1d4ed8}
</style></head><body>
<div class="title">حدث خطأ في التحميل</div>
<div class="sub">تعذر تشغيل واجهة التطبيق. تأكد من اتصالك بالإنترنت وجرّب مرة أخرى.</div>
<button class="btn" id="retry">إعادة المحاولة</button>
<script>
document.getElementById('retry').onclick = () => window.location.reload();
</script>
</body></html>`)}`;
    mainWindow?.loadURL(errorHtml).catch(() => {});
  }

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingAuthUrl) {
      const url = pendingAuthUrl;
      pendingAuthUrl = null;
      mainWindow?.webContents.send('velox-auth-callback', url);
    }
  });

  // Crashes / load errors guard: never quit automatically — show Arabic error screen with retry.
  mainWindow.webContents.on('did-fail-load', (_event, _code, _description, validatedURL, isMainFrame) => {
    if (!isMainFrame || !validatedURL) return;
    if (validatedURL.startsWith('data:')) return;
    showLoadError();
  });

  mainWindow.webContents.on('render-process-gone', (_event, _details) => {
    showLoadError();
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

  app.whenReady().then(async () => {
    forwardAuthUrl(authUrlFromArgv(process.argv));
    // HTTP cache for the default session (assets reused across launches).
    try {
      session.defaultSession.setCacheSize?.(268435456);
    } catch {}
    // استخدام بروكسي النظام لتفادي قيود CORS وشبكة الوكيل عند fetch من السحابة.
    try {
      await session.defaultSession.setProxy({ mode: 'system' });
    } catch {}
    // توجيه طلبات /api/* إلى API المباشرة على Vercel (لضمان عملها من dist/ المحلي).
    registerApiProxy();
    // حقن رؤوس CORS لنطاق السحابة وتمكين طلبات OPTIONS المسبقة.
    registerCorsHeaders();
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
