/**
 * Værkstedsassistenten — lokal dashboard-server
 * Køres fra Electron-appen (main.js). Kan også køres alene med "node server.js" til udvikling —
 * åbner i så fald automatisk dashboardet i browseren.
 */
const fs   = require('fs');
const path = require('path');

// I en pakket Electron-app (main.js sætter VAERKSTED_PACKAGED) ligger config.json og log.txt
// ved siden af den installerede .exe, ligesom i den pkg-byggede udgave. Under "npm start"
// (udvikling) peger process.execPath på Electrons egen binary, så der bruges __dirname i stedet.
const RUNNING_PACKAGED = !!process.pkg ||
  (!!process.versions.electron && process.env.VAERKSTED_PACKAGED === '1');
const APP_DIR = RUNNING_PACKAGED ? path.dirname(process.execPath) : __dirname;
const LOG_FILE = path.join(APP_DIR, 'log.txt');

// Skriv konsol-output til en logfil ved siden af programmet, så fejl kan læses bagefter uden at
// skulle overvåge terminalen eller kopiere tekst ud manuelt
const logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
const raaLog   = console.log.bind(console);
const raaError = console.error.bind(console);
console.log = (...args) => {
  raaLog(...args);
  logStream.write(`[${new Date().toISOString()}] ${args.join(' ')}\n`);
};
console.error = (...args) => {
  raaError(...args);
  logStream.write(`[${new Date().toISOString()}] FEJL: ${args.join(' ')}\n`);
};

process.on('uncaughtException', (err) => {
  console.error('\nUventet fejl:', err.message);
  console.error(err.stack);
});
process.on('unhandledRejection', (err) => {
  console.error('\nUbehandlet fejl:', (err && err.message) || err);
});

const express = require('express');
const { exec } = require('child_process');
const scraper = require('./lib/scraper');

const CONFIG_FILE  = path.join(APP_DIR, 'config.json');
const PORT         = 4287;
const IS_ELECTRON  = !!process.versions.electron;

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

app.get('/api/fremskridt', (req, res) => {
  res.json(scraper.getProgress());
});

app.get('/api/reservedele', async (req, res) => {
  const dag = req.query.dag === 'naeste' ? 'naeste' : 'idag';
  try {
    const data = await scraper.hentReservedele(CONFIG_FILE, dag);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug-endpoint: viser hvilke sager der vil blive tjekket for reservedele (og hvilke der
// springes over), uden at åbne shoppen for nogen af dem
app.get('/api/reservedele/oversigt', async (req, res) => {
  const dag = req.query.dag === 'naeste' ? 'naeste' : 'idag';
  try {
    const data = await scraper.hentReservedeleOversigt(CONFIG_FILE, dag);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/reservedele/fremskridt', (req, res) => {
  res.json(scraper.getReservedeleProgress());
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

// Debug-endpoint: hent FTZ-shoppens side for en nummerplade (bruges til at designe reservedele-anbefalinger)
app.get('/api/shop/:plate', async (req, res) => {
  try {
    const { vin, carModelTypeId, vehicleClass } = req.query;
    const extra = {};
    if (vin) extra.vin = vin;
    if (carModelTypeId) extra.carModelTypeId = carModelTypeId;
    if (vehicleClass) extra.vehicleClass = vehicleClass;
    const data = await scraper.hentShopSide(CONFIG_FILE, req.params.plate, extra);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug-endpoint: åbner "Reservedelskatalog" på arbejdskortet for et CaseId (ægte SSO-flow ind i shoppen)
app.get('/api/sag/:caseId/reservedele', async (req, res) => {
  try {
    const data = await scraper.hentReservedelskatalog(CONFIG_FILE, req.params.caseId);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug-endpoint: åbner reservedelskatalog og klikker sig ned igennem en eller flere varegrupper,
// fx /api/sag/41027737/reservedele/kat/Filtre/Oliefilter for at komme ned til selve varelisten
app.get('/api/sag/:caseId/reservedele/kat/*', async (req, res) => {
  try {
    const kategoriPath = req.params[0];
    const data = await scraper.hentShopKategori(CONFIG_FILE, req.params.caseId, kategoriPath);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug: fanger alle JSON-netværkskald mens produktlisten loader (uden klik på "Varianter")
app.get('/api/sag/:caseId/produktkald', async (req, res) => {
  try {
    const data = await scraper.hentProduktKald(CONFIG_FILE, req.params.caseId);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug: undersøger om "Filtre"/"Alle varer (Filtre)"-klikkene kan springes over ved at ramme
// BFF-produktliste-endpointet direkte (med bil-parametre læst fra shop-URL'en)
app.get('/api/sag/:caseId/testdirektekald', async (req, res) => {
  try {
    const data = await scraper.testDirekteApiKald(CONFIG_FILE, req.params.caseId);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug-endpoint: henter mærke/pris/bilspecifikt-match for ALLE filterprodukter på en sag i ét
// hug (via de BFF-kald shoppen selv laver), uden at klikke "Varianter" igennem hvert produkt
app.get('/api/sag/:caseId/filterdata', async (req, res) => {
  try {
    const data = await scraper.hentFilterVariantData(CONFIG_FILE, req.params.caseId);
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug-endpoint: henter filterliste for en sag og matcher den mod en beskrivelse (?besk=...)
// for at se hvilke filtre der ville blive anbefalet. Bestiller ikke noget.
app.get('/api/sag/:caseId/filteranbefaling', async (req, res) => {
  try {
    const data = await scraper.hentFilterAnbefaling(CONFIG_FILE, req.params.caseId, req.query.besk || '');
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Debug-endpoint: klikker "Varianter" for et konkret produkt (fx "Oliefilter") på en sags
// filterliste og dumper rå data, så vi kan designe en rigtig variant/mærke/pris-udtrækning
app.get('/api/sag/:caseId/variant', async (req, res) => {
  try {
    const data = await scraper.hentFilterVarianter(CONFIG_FILE, req.params.caseId, req.query.produkt || '');
    res.json(data);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

function loadConfigForSettings() {
  try {
    if (fs.existsSync(CONFIG_FILE)) return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {}
  return {};
}

// Henter nuværende indstillinger til formularen — adgangskoden sendes ALDRIG til frontend,
// kun om der er sat en (så formularen kan vise "●●●●●●●●" uden at afsløre den rigtige værdi)
app.get('/api/indstillinger', (req, res) => {
  const config = loadConfigForSettings();
  res.json({
    userId: config.userId || '',
    username: config.username || '',
    harAdgangskode: !!config.password,
    sortBy: config.sortBy === 'hylde' ? 'hylde' : 'reol',
  });
});

// Gemmer indstillinger fra formularen. Adgangskoden opdateres kun hvis brugeren rent faktisk har
// skrevet en ny (tomt felt betyder "behold den eksisterende", ikke "slet adgangskoden").
app.post('/api/indstillinger', async (req, res) => {
  const { userId, username, password, sortBy } = req.body || {};
  if (!userId || !username) {
    return res.status(400).json({ ok: false, error: 'Bruger-ID og brugernavn skal udfyldes' });
  }

  const eksisterende = loadConfigForSettings();
  const nyConfig = {
    userId: String(userId).trim(),
    username: String(username).trim(),
    password: password ? String(password) : (eksisterende.password || ''),
    sortBy: sortBy === 'hylde' ? 'hylde' : 'reol',
  };

  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(nyConfig, null, 2));
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Kunne ikke gemme indstillinger: ' + err.message });
  }

  // Luk den delte FTZ+-session ned og log straks ind igen med de (evt. nye) oplysninger, så
  // brugeren med det samme kan se om login rent faktisk virker, i stedet for først at opdage
  // det næste gang de forsøger at hente data.
  await scraper.closeSession().catch(() => {});
  try {
    await scraper.initSession(CONFIG_FILE);
  } catch (err) {
    return res.json({ ok: true, loginFejl: err.message });
  }

  res.json({ ok: true });
});

// Lukker automations-browseren og hele programmet helt ned (rigtig genstart uden efterladte processer)
app.post('/api/luk', async (req, res) => {
  res.json({ ok: true });
  console.log('\nLukker Værkstedsassistenten ned...');
  await scraper.closeSession().catch(() => {});
  process.exit(0);
});

// Starter serveren. Returnerer et promise der resolver så snart HTTP-serveren lytter (bruges af
// main.js til at vide hvornår Electron-vinduet kan indlæse dashboardet) — FTZ+ login forberedes
// i baggrunden uden at blokere det.
function start() {
  console.log('================================================');
  console.log('  Værkstedsassistenten');
  console.log('================================================\n');

  return new Promise((resolve, reject) => {
    const server = app.listen(PORT, () => {
      console.log(`Dashboard klar på http://localhost:${PORT}\n`);
      if (!IS_ELECTRON) exec(`start "" "http://localhost:${PORT}"`);

      console.log('Forbereder FTZ+ login i baggrunden...\n');
      scraper.initSession(CONFIG_FILE).catch(err => {
        console.error('Kunne ikke klargøre FTZ+ session:', err.message);
      });

      resolve({ server, port: PORT });
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE' && !IS_ELECTRON) {
        console.log('Værkstedsassistenten kører allerede — åbner dashboardet i browseren...\n');
        exec(`start "" "http://localhost:${PORT}"`);
        process.exit(0);
      } else {
        console.error('Kunne ikke starte serveren:', err.message);
        reject(err);
      }
    });
  });
}

module.exports = { start, PORT };
if (require.main === module) start();
