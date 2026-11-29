/**
 * Værkstedsassistenten — Electron-indpakning.
 * Starter den lokale server (server.js) og viser dashboardet i et rigtigt app-vindue
 * i stedet for en browserfane.
 */
const { app, BrowserWindow, Menu, shell, dialog } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');

const OPDATERINGSTJEK_INTERVAL_MS = 4 * 60 * 60 * 1000; // tjek for opdatering hver 4. time, hvis appen bliver stående åben

// Fortæller server.js at config.json/log.txt skal ligge ved siden af den installerede .exe
// (kun når appen faktisk er pakket med electron-builder — ikke under "npm start")
if (app.isPackaged) process.env.VAERKSTED_PACKAGED = '1';

const { start, PORT } = require('./server.js');
const scraper = require('./lib/scraper.js');

let mainWindow = null;
let isQuitting = false;

// Automatisk opdatering via GitHub Releases — giver ingen mening i "npm start" (ingen pakket
// installer at opdatere), så den er helt slået fra uden for den pakkede app.
function setupAutoUpdater() {
  autoUpdater.logger = { info: console.log, warn: console.log, error: console.error, debug: () => {} };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('update-downloaded', (info) => {
    if (!mainWindow) return;
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Opdatering klar',
      message: `Version ${info.version} er hentet og klar til at blive installeret.`,
      detail: 'Vil du genstarte nu for at installere den, eller vente til du selv lukker programmet?',
      buttons: ['Genstart nu', 'Senere'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (response === 0) {
        isQuitting = true;
        autoUpdater.quitAndInstall();
      }
    });
  });

  autoUpdater.on('error', (err) => {
    console.error('Kunne ikke tjekke/hente opdatering:', err.message);
  });

  const tjekForOpdatering = () => autoUpdater.checkForUpdates().catch(err => {
    console.error('Kunne ikke tjekke for opdatering:', err.message);
  });

  tjekForOpdatering();
  setInterval(tjekForOpdatering, OPDATERINGSTJEK_INTERVAL_MS);
}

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
      if (app.isPackaged) setupAutoUpdater();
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
