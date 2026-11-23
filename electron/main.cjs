const { app, BrowserWindow, Menu, dialog, ipcMain, net, protocol, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// A privileged custom scheme (instead of file://) lets pdf.js load its module worker and CMaps offline.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

const DIST = path.join(__dirname, '..', 'dist');
const pending = [];
let win = null;
let rendererReady = false;

const pdfArgs = (argv) =>
  argv.slice(1).filter((a) => /\.pdf$/i.test(a) && fs.existsSync(a)).map((a) => path.resolve(a));

function sendFile(file) {
  if (!win || !rendererReady) return pending.push(file);
  try {
    win.webContents.send('vpdf:open', { name: path.basename(file), data: fs.readFileSync(file) });
  } catch (e) {
    dialog.showErrorBox('vPDF', String(e));
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'vPDF',
    backgroundColor: '#f4f4f7',
    show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.on('will-prevent-unload', (e) => {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['닫기 / Close', '취소 / Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: '적용하지 않은 변경 사항이 있습니다. 닫을까요?\nYou have unsaved changes. Close anyway?',
    });
    if (choice === 0) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('app://')) e.preventDefault();
  });
  win.on('closed', () => {
    win = null;
    rendererReady = false;
  });
  void win.loadURL('app://vpdf/index.html');
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  pending.push(...pdfArgs(process.argv));

  app.on('second-instance', (_e, argv) => {
    pdfArgs(argv).forEach(sendFile);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.on('open-file', (e, file) => {
    e.preventDefault();
    sendFile(file);
  });

  ipcMain.on('vpdf:ready', () => {
    rendererReady = true;
    pending.splice(0).forEach(sendFile);
  });

  app.whenReady().then(() => {
    protocol.handle('app', (req) => {
      const rel = decodeURIComponent(new URL(req.url).pathname);
      const file = path.normalize(path.join(DIST, rel === '/' ? 'index.html' : rel));
      if (!file.startsWith(DIST + path.sep)) return new Response('Forbidden', { status: 403 });
      return net.fetch(pathToFileURL(file).toString());
    });
    Menu.setApplicationMenu(null);
    createWindow();
    app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
