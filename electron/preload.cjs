const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jpdfDesktop', {
  onOpenFile: (cb) => ipcRenderer.on('jpdf:open', (_e, file) => cb(file)),
  ready: () => ipcRenderer.send('jpdf:ready'),
  print: (job) => ipcRenderer.invoke('jpdf:print', job),
  printToPdf: (name) => ipcRenderer.invoke('jpdf:print-to-pdf', name),
});
