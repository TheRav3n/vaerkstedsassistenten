/**
 * Værkstedsassistenten — Electron-indpakning.
 * Starter den lokale server (server.js) og viser dashboardet i et rigtigt app-vindue
 * i stedet for en browserfane.
 */
const { app, BrowserWindow, Menu, shell } = require('electron');
const path = require('path');

// Fortæller server.js at config.json/log.txt skal ligge ved siden af den installerede .exe
// (kun når appen faktisk er pakket med electron-builder — ikke under "npm start")
if (app.isPackaged) process.env.VAERKSTED_PACKAGED = '1';

const { start, PORT } = require('./server.js');
const scraper = require('./lib/scraper.js');

let mainWindow = null;
let isQuitting = false;

const gotLock = app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);

    mainWindow = new BrowserWindow({
      width: 1360,
      height: 900,
      minWidth: 900,
      minHeight: 600,
      title: 'Værkstedsassistenten',
      icon: path.join(__dirname, 'public', 'logo.png'),
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
      },
    });

    mainWindow.on('closed', () => { mainWindow = null; });

    // Eksterne links (fx FTZ-shoppen) skal åbne i den rigtige browser, ikke i app-vinduet
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url);
      return { action: 'deny' };
    });

    try {
      await start();
      await mainWindow.loadURL(`http://localhost:${PORT}`);
    } catch (err) {
      const besked = String((err && err.stack) || err).replace(/</g, '&lt;');
      mainWindow.loadURL(
        'data:text/html;charset=utf-8,' +
        encodeURIComponent(`<pre style="font-family:sans-serif;padding:24px;white-space:pre-wrap;">Kunne ikke starte Værkstedsassistenten:\n\n${besked}</pre>`)
      );
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  // Luk automations-browseren pænt ned, uanset hvordan appen afsluttes (vindue lukket, OS-nedlukning osv.)
  app.on('before-quit', (event) => {
    if (isQuitting) return;
    isQuitting = true;
    event.preventDefault();
    scraper.closeSession().catch(() => {}).finally(() => {
      app.exit(0);
    });
  });
}
