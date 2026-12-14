const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('inspectorSmoke', {
  request: request => ipcRenderer.invoke('browser-shell:chat.inspector', request),
  record: value => ipcRenderer.invoke('inspector-smoke:record', value),
})
