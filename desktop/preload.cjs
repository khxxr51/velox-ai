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

contextBridge.exposeInMainWorld('veloxDesktop', {
  isDesktop: true,
  showNotification: (payload = {}) => {
    const title = payload && typeof payload === 'object' ? payload.title : payload;
    const body = payload && typeof payload === 'object' ? payload.body : '';
    return sendNotification(title, body);
  },
  notify: (title, body) => sendNotification(title, body),
});
