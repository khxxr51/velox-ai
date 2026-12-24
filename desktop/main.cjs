const { app, BrowserWindow, Tray, Menu, ipcMain, Notification, nativeImage, session, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');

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



// حقن رؤوس CORS لنطاقات السحابة وتمكين طلبات OPTIONS المسبقة (Preflight)
// بحيث تنجح جميع طلبات fetch من الخادم المحلي إلى السحابة.
function registerCorsHeaders() {
  const { session } = require('electron');
  try {
    for (const pattern of [
      'https://velox-ai-five.vercel.app/*',
      'https://*.supabase.co/*',
    ]) {
      session.defaultSession.webRequest.onHeadersReceived(
        { urls: [pattern] },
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
    }
  } catch {}
}

// خادم محلي خفيف على 127.0.0.1 يخدم ملفات dist/ مباشرة، لتحذف قيود file://
// وتنجح طلبات fetch إلى Supabase/Vercيل من داخل Electron بدون أخطاء.
let localServerPort = null;
let localServer = null;

const DIST_DIR = path.join(__dirname, '..', 'dist');
const DIST_DIR_RESOLVED = path.resolve(DIST_DIR);
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
};

function startLocalServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const safeUrl = req.url.split('?')[0].split('#')[0];
      let filePath = path.join(DIST_DIR, safeUrl === '/' ? 'index.html' : safeUrl);
      const resolved = path.resolve(filePath);
      const underDist = resolved === DIST_DIR_RESOLVED || resolved.startsWith(DIST_DIR_RESOLVED + path.sep);
      if (!underDist) {
        res.writeHead(403);
        res.end();
        return;
      }
      fs.stat(resolved, (err, stat) => {
        if (err || !stat.isFile()) {
          // SPA fallback: أي مسار غير ملف فعلي يُعاد إلى index.html للتوجيه من جهة العميل.
          fs.createReadStream(path.join(DIST_DIR, 'index.html'))
            .on('error', () => { res.writeHead(404); res.end(); })
            .pipe(res);
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(resolved).pipe(res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      localServerPort = server.address().port;
      localServer = server;
      resolve(localServerPort);
    });
    server.on('error', () => resolve(null));
  });
}

function stopLocalServer() {
  return new Promise((resolve) => {
    if (!localServer) { resolve(); return; }
    localServer.close(() => { localServer = null; localServerPort = null; resolve(); });
  });
}

// فحص اتصال بالسحابة (Supabase أو Vercel) بمهلة 8 ثوانٍ.
async function probeCloudConnection() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const urls = [
    'https://bzuffzoguoknpkfygbuf.supabase.co/rest/v1/',
    `${PROD_URL}/`,
  ];
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: controller.signal, method: 'HEAD' });
      clearTimeout(timer);
      return res.ok;
    } catch {}
  }
  clearTimeout(timer);
  return false;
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
    backgroundColor: '#040d0a',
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
  // متصفح خارجي لا يُعيد الجلسة للتطبيق. نافذة Google Sign-In توحد الجلسة داخل التطبيق، وعندما يعود الرابط
  // إلى 127.0.0.1 أو velox-ai-five.vercel.app يُعاد تحميل النافذة الرئيسية ويغلق المنبثق تلقائياً.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      const allowed =
        parsed.hostname === 'accounts.google.com' ||
        parsed.hostname.endsWith('.supabase.co') ||
        parsed.hostname === 'velox-ai-five.vercel.app' ||
        (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1');
      if (allowed) {
        return { action: 'allow' };
      }
    } catch {}
    return { action: 'deny' };
  });

  // عندما تُفتح نافذة منبثقة (OAuth popup) ويعود الرابط إلى 127.0.0.1 أو
  // velox-ai-five.vercel.app أو supabase.co، تُحمل الجلسة في النافذة الرئيسية
  // وتُغلق المنبثق تلقائياً.
  let authPopup = null;
  mainWindow.webContents.on('new-window', (event, url) => {
    try {
      const parsed = new URL(url);
      const isReturn =
        (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') ||
        parsed.hostname === 'velox-ai-five.vercel.app' ||
        parsed.hostname.endsWith('.supabase.co');
      if (isReturn) {
        event.preventDefault();
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadURL(url);
        if (authPopup) { authPopup.close(); authPopup = null; }
        return;
      }
    } catch {}
    // نطاقات OAuth تُفتح كنافذة منبثقة داخل جلسة التطبيق.
    event.preventDefault();
    authPopup = new BrowserWindow({
      width: 500,
      height: 650,
      show: true,
      autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    });
    event.newGuest = authPopup;
    authPopup.once('closed', () => { authPopup = null; });
  });

  // 1. التحميل الفوري من الخادم المحلي على 127.0.0.1 — لا شاشة بيضاء حتى مع الإنترنت الضعيف.
  const localUrl = `http://127.0.0.1:${localServerPort}`;
  mainWindow.loadURL(localUrl).catch(() => mainWindow?.loadURL(SPLASH_HTML).catch(() => {}));

  // 2. في الخلفية: افحص السحابة عبر Supabase/Vercel بمهلة 8 ثوانٍ؛ إذا نجحت انتقل إلى السحابة وأزل أي شريط تحذير.
  probeCloudConnection().then((ok) => {
    if (!ok || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindow
      .loadURL(PROD_URL)
      .then(() => {
        mainWindow?.webContents
          .executeJavaScript(
            `document.getElementById('velox-local-banner')?.remove();`
          )
          .catch(() => {});
      })
      .catch(() => {});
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
    // خادم محلي على 127.0.0.1 يخدم dist/ مباشرة لحل Failed to fetch و Google Sign-In.
    try { await startLocalServer(); } catch {}
    // HTTP cache for the default session (assets reused across launches).
    try {
      session.defaultSession.setCacheSize?.(268435456);
    } catch {}
    // استخدام بروكسي النظام لتفادي قيود CORS وشبكة الوكيل عند fetch من السحابة.
    try {
      await session.defaultSession.setProxy({ mode: 'system' });
    } catch {}
    // حقن رؤوس CORS لنطاقات السحابة وتمكين طلبات OPTIONS المسبقة.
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
