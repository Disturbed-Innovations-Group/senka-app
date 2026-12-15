const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('setup', {
  on: (channel, cb) => ipcRenderer.on(channel, (_e, value) => cb(value)),
  close: () => ipcRenderer.send('close'),
});
