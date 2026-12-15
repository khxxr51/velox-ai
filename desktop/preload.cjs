const { contextBridge, ipcRenderer } = require('electron');

function cleanTitle(value) {
  return typeof value === 'string' ? value.trim().slice(0, 200) : '';
}

function cleanBody(value) {
  return typeof value === 'string' ? value.slice(0, 1000) : '';
}

function sendNotification(title, body) {
  const cleanT = cleanTitle(title);
  if (!cleanT) return false;
  try {
    ipcRenderer.send('velox-notify', { title: cleanT, body: cleanBody(body) });
    return true;
  } catch {
    return false;
  }
}

function openExternal(url) {
  if (typeof url !== 'string' || url.length === 0 || url.length > 4096) return false;
  try {
    const parsed = new URL(url);
    // Only the Supabase authorize host may be handed to the system browser.
    if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('.supabase.co') || !parsed.pathname.startsWith('/auth/v1/authorize')) {
      return false;
    }
  } catch {
    return false;
  }
  try {
    ipcRenderer.send('velox-open-external', { url });
    return true;
  } catch {
    return false;
  }
}

function onAuthCallback(callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, url) => {
    if (typeof url === 'string' && url.startsWith('velox://login-callback')) {
      try {
        callback(url);
      } catch {}
    }
  };
  ipcRenderer.on('velox-auth-callback', listener);
  return () => ipcRenderer.removeListener('velox-auth-callback', listener);
}

contextBridge.exposeInMainWorld('veloxDesktop', {
  isDesktop: true,
  openExternal,
  onAuthCallback,
  showNotification: (payload = {}) => {
    const title = payload && typeof payload === 'object' ? payload.title : payload;
    const body = payload && typeof payload === 'object' ? payload.body : '';
    return sendNotification(title, body);
  },
  notify: (title, body) => sendNotification(title, body),
});
