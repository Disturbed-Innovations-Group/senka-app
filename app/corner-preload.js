/**
 * The corner icon's only way out of its page: where the mouse is. What a press
 * means (click or drag) and what it does is decided in main.js.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('senkaCorner', {
  hover: (over) => ipcRenderer.send('senka-corner:hover', over === true),
  press: () => ipcRenderer.send('senka-corner:press'),
  release: () => ipcRenderer.send('senka-corner:release'),
  menu: () => ipcRenderer.send('senka-corner:menu'),
});
