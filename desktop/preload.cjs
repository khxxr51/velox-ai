const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('veloxDesktop', {
  notify: (title, body) => {
    ipcRenderer.send('velox-notify', { title, body });
  },
});
