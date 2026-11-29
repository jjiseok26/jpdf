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
let printWin = null;
let rendererReady = false;

const pdfArgs = (argv) =>
  argv.slice(1).filter((a) => /\.pdf$/i.test(a) && fs.existsSync(a)).map((a) => path.resolve(a));

function sendFile(file) {
  if (!win || !rendererReady) return pending.push(file);
  try {
    win.webContents.send('jpdf:open', { name: path.basename(file), data: fs.readFileSync(file) });
  } catch (e) {
    dialog.showErrorBox('jPDF', String(e));
  }
}

function setupAutoUpdate() {
  // Unpackaged `electron .` has no release feed. The desktop test sets the env var so a dialog cannot block it.
  if (!app.isPackaged || process.env.JPDF_DISABLE_UPDATE) return;
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', () => {});
  autoUpdater.on('update-downloaded', () => {
    const parent = win && !win.isDestroyed() ? win : undefined;
    dialog
      .showMessageBox(parent, {
        type: 'info',
        buttons: ['다시 시작 / Restart', '나중에 / Later'],
        defaultId: 0,
        cancelId: 1,
        message: '새 버전이 준비되었습니다. 다시 시작해서 설치할까요?\nA new version is ready. Restart to install it?',
      })
      .then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
      });
  });
  autoUpdater.checkForUpdates().catch(() => {});
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'jPDF',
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
    printWin?.destroy();
    rendererReady = false;
  });
  void win.loadURL('app://jpdf/index.html');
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

  // Printing blocks the printing renderer until the OS print stack answers (indefinitely on some machines
  // with offline printers), so the pages are printed from a hidden window instead of the editor window.
  ipcMain.handle('jpdf:print', async (_e, { css, pages }) => {
    printWin?.destroy();
    const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'jpdf-print-'));
    const imgs = pages.map((png, i) => {
      fs.writeFileSync(path.join(dir, `${i}.png`), png);
      return `<div class="p"><img src="${i}.png"></div>`;
    });
    fs.writeFileSync(
      path.join(dir, 'print.html'),
      `<!doctype html><style>${css} html,body{margin:0}.p{width:100vw;height:100vh;display:flex;align-items:center;` +
        `justify-content:center;break-after:page}.p:last-child{break-after:auto}img{max-width:100%;max-height:100%}</style>` +
        imgs.join(''),
    );
    const pw = (printWin = new BrowserWindow({ show: false, webPreferences: { sandbox: true, javascript: false } }));
    const done = () => {
      if (printWin === pw) printWin = null;
      if (!pw.isDestroyed()) pw.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    };
    try {
      await pw.loadFile(path.join(dir, 'print.html'));
    } catch (err) {
      done();
      return { ok: false, reason: String(err) };
    }
    return new Promise((resolve) => {
      pw.once('closed', () => resolve({ ok: false, reason: 'cancelled' }));
      pw.webContents.print({ silent: false, printBackground: true }, (ok, reason) => {
        resolve({ ok, reason: reason || '' });
        done();
      });
    });
  });
  ipcMain.handle('jpdf:print-to-pdf', async (e, name) => {
    const pdf = await e.sender.printToPDF({ preferCSSPageSize: true, printBackground: true });
    // Automated tests set JPDF_PRINT_PDF_DIR because the native save dialog can't be driven over CDP.
    let file = process.env.JPDF_PRINT_PDF_DIR && path.join(process.env.JPDF_PRINT_PDF_DIR, name);
    if (!file) {
      const r = await dialog.showSaveDialog(BrowserWindow.fromWebContents(e.sender), {
        defaultPath: path.join(app.getPath('documents'), name),
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });
      if (r.canceled || !r.filePath) return null;
      file = r.filePath;
    }
    fs.writeFileSync(file, pdf);
    return file;
  });

  ipcMain.on('jpdf:ready', () => {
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
    setupAutoUpdate();
    app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && createWindow());
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
