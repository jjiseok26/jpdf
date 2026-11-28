const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vpdfDesktop', {
  onOpenFile: (cb) => ipcRenderer.on('vpdf:open', (_e, file) => cb(file)),
  ready: () => ipcRenderer.send('vpdf:ready'),
  print: (job) => ipcRenderer.invoke('vpdf:print', job),
  printToPdf: (name) => ipcRenderer.invoke('vpdf:print-to-pdf', name),
});
