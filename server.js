/**
 * Værkstedsassistenten — lokal dashboard-server
 * Start med "Start Værkstedsassistenten.bat". Åbner automatisk dashboardet i browseren.
 */
process.on('uncaughtException', (err) => {
  console.error('\nUventet fejl:', err.message);
  console.error(err.stack);
});
process.on('unhandledRejection', (err) => {
  console.error('\nUbehandlet fejl:', (err && err.message) || err);
});

const express = require('express');
const path    = require('path');
const { exec } = require('child_process');
const scraper = require('./lib/scraper');

const APP_DIR     = process.pkg ? path.dirname(process.execPath) : __dirname;
const CONFIG_FILE = path.join(APP_DIR, 'config.json');
const PORT        = 4287;

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/liste', async (req, res) => {
  const dag = req.query.dag === 'naeste' ? 'naeste' : 'idag';
  try {
    const data = await scraper.hentListe(CONFIG_FILE, dag);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug-endpoint: hent rå sagsdata for et CaseId (bruges til at designe reservedele-anbefalinger)
app.get('/api/sag/:caseId', async (req, res) => {
  try {
    const data = await scraper.hentSagDetaljer(CONFIG_FILE, req.params.caseId);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

async function start() {
  console.log('================================================');
  console.log('  Værkstedsassistenten');
  console.log('================================================\n');

  app.listen(PORT, () => {
    console.log(`Dashboard klar på http://localhost:${PORT}\n`);
    exec(`start "" "http://localhost:${PORT}"`);
  });

  console.log('Forbereder FTZ+ login i baggrunden...\n');
  await scraper.initSession(CONFIG_FILE).catch(err => {
    console.error('Kunne ikke klargøre FTZ+ session:', err.message);
  });
}

start();
