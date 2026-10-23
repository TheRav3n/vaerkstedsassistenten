/**
 * Værkstedsassistenten — hjulskift-liste generator — API-version
 * Bruger FTZ+ PlannerOverviewCalendar API direkte (ingen museklik)
 */

// Registrer fejlhåndtering FØR alt andet — fanger crash under module-loading
process.on('uncaughtException', (err) => {
  process.stdout.write('\nUventet fejl: ' + err.message + '\n');
  process.stdout.write(err.stack + '\n');
  process.stdout.write('\nVinduet lukker om 15 sekunder...\n');
  setTimeout(() => process.exit(1), 15000);
});
process.on('unhandledRejection', (err) => {
  process.stdout.write('\nUbehandlet fejl: ' + (err && err.message || err) + '\n');
  process.stdout.write('\nVinduet lukker om 15 sekunder...\n');
  setTimeout(() => process.exit(1), 15000);
});

const { chromium } = require('playwright');
const path = require('path');
const fs   = require('fs');
const os   = require('os');

const SESSION_DIR = path.join(os.homedir(), '.playwright_hsp_session');
const PLANNER_URL = 'https://hsp.ftzplus.dk/MemberPages/App/#/Planner/Overview?Tab=tab2';
const LOGIN_URL   = 'https://hsp.ftzplus.dk/Default.aspx';
const APP_DIR    = process.pkg ? path.dirname(process.execPath) : __dirname;
const CONFIG_FILE = path.join(APP_DIR, 'config.json');
const USER_ID     = 23653;

const KEYWORDS = [
  'montering', 'hjulskift', 'hjulskifte', 'sommerhjul', 'vinterhjul',
  'dækskift', 'sæsonskift', 'sommerdæk', 'vinterdæk',
  'sommerhj', 'vinterhj', 'hjulmont', 'montere hjul', 'monte hjul',
];

// Genkender dæk-dimension, fx "205/55R16"
const DAEK_SIZE_RE = /\b\d{3}\/\d{2}\s*r\s*\d{2}\b/i;
// "Montering af nye dæk" skal kun på listen når det udtrykkeligt er noteret på lager
const MONTERING_RE = /monter/i;
const PAA_LAGER_RE = /på\s*lager/i;

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_FILE)) return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {}
  return null;
}

async function ensureLoggedIn(page, config) {
  await page.goto(PLANNER_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(2000);
  if (await page.locator('.planner').isVisible().catch(() => false)) return;

  if (config?.userId && config?.username && config?.password) {
    console.log('Logger ind automatisk...');
    await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.fill('#UserIdTextbox',        String(config.userId));
    await page.fill('#LoginUserNameTextBox', config.username);
    await page.fill('#LoginPasswordTextBox', config.password);
    await page.click('#NewLoginButton');
    await page.waitForTimeout(3000);
    await page.goto(PLANNER_URL, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(2000);
    if (await page.locator('.planner').isVisible().catch(() => false)) {
      console.log('Logget ind!\n');
      return;
    }
    console.log('Auto-login fejlede — log ind manuelt...\n');
  } else {
    console.log('Log ind i browservinduet, så fortsætter programmet...\n');
  }
  await page.waitForSelector('.planner', { timeout: 180000 });
  console.log('Logget ind!\n');
}

async function ensureBrowser() {
  const execPath = chromium.executablePath();
  if (!fs.existsSync(execPath)) {
    console.log('  Installerer Playwright browser — vent venligst...\n');
    const { installBrowsersForNpmInstall } = require('playwright-core/lib/server/registry/index');
    await installBrowsersForNpmInstall(['chromium']);
    console.log('\n  Browser klar!\n');
  }
}

async function selectDay() {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const canRaw = stdin.isTTY && typeof stdin.setRawMode === 'function';
    let secs = 5;

    const write = () => process.stdout.write(
      `\r  Næste dag om ${secs} sek... (tryk Enter for dagens liste)   `
    );
    write();

    if (canRaw) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const cleanup = (dag, msg) => {
      clearInterval(interval);
      stdin.removeListener('data', onData);
      if (canRaw) stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write(`\r  ${msg}                                             \n\n`);
      resolve(dag);
    };

    const onData = (key) => {
      if (key === '\r' || key === '\n') cleanup('idag', 'Enter trykket — henter dagens liste...');
      else if (key === '\u0003') process.exit();
    };
    stdin.on('data', onData);

    const interval = setInterval(() => {
      secs--;
      if (secs <= 0) cleanup('naeste', 'Henter næste dag...');
      else write();
    }, 1000);
  });
}

async function run() {
  console.log('================================================');
  console.log('  Værkstedsassistenten — Hjulskift-liste — FTZ+ Planner');
  console.log('================================================\n');

  await ensureBrowser();

  const config = loadConfig();

  const browser = await chromium.launchPersistentContext(SESSION_DIR, {
    headless: false,
    args: ['--start-maximized', '--no-sandbox'],
    viewport: null,
  });
  const page = browser.pages()[0] || await browser.newPage();

  // Sæt XHR-interceptor op FØR login, så den kører på alle navigationer
  await page.addInitScript(() => {
    window.__plannerCapture = { token: null, reqBody: null, response: null };

    const origOpen    = XMLHttpRequest.prototype.open;
    const origSend    = XMLHttpRequest.prototype.send;
    const origSetHdr  = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function(m, url) {
      this.__xhrUrl = url;
      origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
      if (this.__xhrUrl && this.__xhrUrl.includes('PlannerOverviewCalendar/Get') && name === 'Authorization') {
        window.__plannerCapture.token = value;
      }
      origSetHdr.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function(body) {
      if (this.__xhrUrl && this.__xhrUrl.includes('PlannerOverviewCalendar/Get')) {
        window.__plannerCapture.reqBody = body;
        this.addEventListener('load', () => {
          try { window.__plannerCapture.response = JSON.parse(this.responseText); } catch {}
        });
      }
      origSend.apply(this, arguments);
    };
  });

  await ensureLoggedIn(page, config);

  // Vent på planner
  await page.waitForSelector('div.task', { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(1500);

  // Nulstil til i dag
  const idagKnap = page.locator('span.badge.today').first();
  if (await idagKnap.isVisible({ timeout: 2000 }).catch(() => false)) {
    await idagKnap.click();
    await page.waitForTimeout(1500);
  }

  // Vælg dag — trigger XHR-kaldet til PlannerOverviewCalendar/Get
  const dag = process.argv.find(a => a.startsWith('--dag='))?.replace('--dag=', '') ?? await selectDay();
  if (dag === 'naeste') {
    console.log('  → Næste dag valgt\n');
    // Ryd gammel capture og naviger frem (trigger nyt XHR)
    await page.evaluate(() => { window.__plannerCapture = { token: null, reqBody: null, response: null }; });
    await page.locator('span.glyphicon-menu-right').first().click();
  } else {
    console.log('  → Dagens liste valgt\n');
    // Trigger nyt XHR ved at klikke i dag igen
    await page.evaluate(() => { window.__plannerCapture = { token: null, reqBody: null, response: null }; });
    await idagKnap.click().catch(() => {});
  }

  // Vent til XHR-svaret er landet
  await page.waitForFunction(() => window.__plannerCapture?.response !== null, { timeout: 10000 })
    .catch(() => console.log('  Advarsel: XHR capture timeout\n'));
  await page.waitForTimeout(500);

  // Hent captured data
  const capture = await page.evaluate(() => window.__plannerCapture);

  if (!capture?.response) {
    console.log('Kunne ikke hente plannerdata via API — afslutter.');
    await browser.close();
    return;
  }

  // Aflæs dato fra planner
  const dateLabel = await page.locator('.date').first().textContent().catch(() => '');
  console.log(`Henter opgaver for: ${dateLabel.trim()}\n`);

  // --- Diagnostik: list ansatte i API-svaret (til fejlsøgning af manglende nye medarbejdere) ---
  console.log('Ansatte i planner-svar:');
  for (const employee of capture.response) {
    const navn = employee.EmployeeName || employee.ResourceName || employee.Name || employee.FullName
      || `ukendt felt-navn (keys: ${Object.keys(employee).join(', ')})`;
    console.log(`  - ${navn} (${(employee.PlannerCalendarAppointments || []).length} opgaver)`);
  }
  console.log('');

  // --- Udtræk alle hjulskift- og ny-dæk-monterings-appointments ---
  const hjulTasks = [];
  const seen = new Set();

  for (const employee of capture.response) {
    for (const appt of (employee.PlannerCalendarAppointments || [])) {
      if (!appt.CaseId || appt.CaseId < 0) continue;
      if (seen.has(appt.CaseId)) continue;

      const tekst = [appt.Title, appt.Comments, appt.PrivateComments]
        .filter(Boolean).join(' ').toLowerCase();

      const erMonteringAfNyeDaek = MONTERING_RE.test(tekst) && DAEK_SIZE_RE.test(tekst);

      if (erMonteringAfNyeDaek) {
        // Kun på listen hvis det udtrykkeligt er noteret "på lager"
        if (!PAA_LAGER_RE.test(tekst)) continue;
      } else if (!KEYWORDS.some(k => tekst.includes(k))) {
        continue;
      }

      seen.add(appt.CaseId);
      const tireSizeMatch = tekst.match(DAEK_SIZE_RE);
      hjulTasks.push({
        caseId:       appt.CaseId,
        caseNo:       appt.CaseNo,
        customerName: appt.CustomerName || '',
        carReg:       appt.CarRegNo || '',
        carId:        appt.CarId,
        type:         erMonteringAfNyeDaek ? 'nyeDaek' : 'hjulskift',
        tireSize:     tireSizeMatch ? tireSizeMatch[0].toUpperCase() : null,
      });
    }
  }

  console.log(`${hjulTasks.length} opgaver fundet (hjulskift + nye dæk på lager)\n`);

  if (hjulTasks.length === 0) {
    console.log('Ingen hjulskift-opgaver — lukker.\n');
    await browser.close();
    return;
  }

  // --- Hent dækplacering via Worksheet.aspx for hver hjulskift-sag ---
  // (nye dæk-monteringer har ingen reol-placering og springes over)
  const results = [];
  const nyeDaekResults = [];
  const WORKSHEET_BASE = 'https://hsp.ftzplus.dk/MemberPages/Case/Worksheet.aspx?CaseId=';

  for (const task of hjulTasks) {
    if (task.type === 'nyeDaek') {
      console.log(`  ✓ ${task.customerName} [${task.carReg}] → Montering af nye dæk (på lager): ${task.tireSize ?? '?'}`);
      nyeDaekResults.push({ customerName: task.customerName, carReg: task.carReg, tireSize: task.tireSize });
      continue;
    }

    await page.goto(WORKSHEET_BASE + task.caseId, { waitUntil: 'domcontentloaded', timeout: 20000 });

    // Vent på tire-ikonet (max 6 sek)
    await page.waitForSelector('.icon-car-tire', { timeout: 6000 }).catch(() => {});
    await page.waitForTimeout(800);

    const loc = await page.evaluate(() => {
      const el = document.querySelector('.icon-car-tire');
      if (!el || !el.title) return null;
      // Fjern leading < og whitespace (fx "< REOL C, hylde 8, plads 8")
      return el.title.replace(/^[<>\s]+/, '').trim() || null;
    });

    const sym = loc ? '✓' : '○';
    console.log(`  ${sym} ${task.customerName} [${task.carReg}] → ${loc ?? 'Ingen registreret'}`);
    if (loc) results.push({ customerName: task.customerName, carReg: task.carReg, tireLocation: loc });
  }

  // Gå tilbage til planner
  await page.goto(PLANNER_URL, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

  const sortBy = config?.sortBy === 'hylde' ? 'hylde' : 'reol';
  const sortedResults = sortResults(results, sortBy);

  console.log(`\n${'='.repeat(50)}`);
  console.log(`Resultat: ${results.length} af ${hjulTasks.length - nyeDaekResults.length} hjulskift har registreret placering`);
  console.log(`${nyeDaekResults.length} montering(er) af nye dæk på lager`);
  console.log(`${'='.repeat(50)}\n`);

  if (sortedResults.length > 0 || nyeDaekResults.length > 0) {
    const html = buildHTML(sortedResults, nyeDaekResults, dateLabel.trim());
    const tmpFile = path.join(os.tmpdir(), `hjulskift_${Date.now()}.html`);
    fs.writeFileSync(tmpFile, html, 'utf8');
    require('child_process').exec(`start "" "${tmpFile}"`);
    console.log('Print-liste åbnet i browser!\n');
  }

  await browser.close();
  console.log('\nFærdig — tryk Enter for at lukke...');
  await new Promise(r => process.stdin.once('data', r));
  process.exit(0);
}

// Parser "REOL C, hylde 8, plads 8" til sammenlignelige felter
function parseLocation(loc) {
  if (!loc) return { reol: '', hylde: Infinity };
  const reolMatch  = loc.match(/reol\s*([^,]+)/i);
  const hyldeMatch = loc.match(/hylde\s*(\d+)/i);
  return {
    reol:  reolMatch ? reolMatch[1].trim() : '',
    hylde: hyldeMatch ? parseInt(hyldeMatch[1], 10) : Infinity,
  };
}

// sortBy: 'reol' (reol først, så hylde) eller 'hylde' (hylde først, så reol)
function sortResults(results, sortBy) {
  return [...results].sort((a, b) => {
    const pa = parseLocation(a.tireLocation);
    const pb = parseLocation(b.tireLocation);
    if (sortBy === 'hylde') {
      if (pa.hylde !== pb.hylde) return pa.hylde - pb.hylde;
      return pa.reol.localeCompare(pb.reol, 'da');
    }
    if (pa.reol !== pb.reol) return pa.reol.localeCompare(pb.reol, 'da');
    return pa.hylde - pb.hylde;
  });
}

function buildHTML(results, nyeDaekResults, dateLabel) {
  const dateTitle = dateLabel ? dateLabel.toUpperCase() : 'NÆSTE DAG';
  const rows = results.map((r, i) => `
    <tr>
      <td class="num">${i + 1}</td>
      <td class="name">${esc(r.customerName)}</td>
      <td class="reg">${esc(r.carReg)}</td>
      <td class="location">${esc(r.tireLocation)}</td>
    </tr>`).join('');

  const nyeDaekRows = nyeDaekResults.map((r, i) => `
    <tr>
      <td class="num">${i + 1}</td>
      <td class="name">${esc(r.customerName)}</td>
      <td class="reg">${esc(r.carReg)}</td>
      <td class="location">${esc(r.tireSize || 'Ukendt dim.')}</td>
    </tr>`).join('');

  const nyeDaekSection = nyeDaekResults.length > 0 ? `
<h2>Montering af nye dæk (på lager)</h2>
<table>
  <thead>
    <tr><th>#</th><th>Navn</th><th>Nummerplade</th><th>Dækstørrelse</th></tr>
  </thead>
  <tbody>
    ${nyeDaekRows}
  </tbody>
</table>` : '';

  return `<!DOCTYPE html>
<html lang="da">
<head>
<meta charset="UTF-8">
<title>Hjulskift ${dateTitle}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: Arial, Helvetica, sans-serif; padding: 24px 28px; color: #111; }
  h1 { font-size: 22px; font-weight: bold; margin-bottom: 4px; }
  h2 { font-size: 16px; font-weight: bold; margin: 28px 0 10px; }
  .dato { font-size: 14px; color: #555; margin-bottom: 18px; }
  .print-btn {
    display: inline-block; margin-bottom: 18px;
    padding: 9px 20px; background: #222; color: #fff;
    border: none; border-radius: 4px; font-size: 13px;
    cursor: pointer; font-family: inherit;
  }
  .print-btn:hover { background: #444; }
  table { width: 100%; border-collapse: collapse; }
  thead th {
    background: #222; color: #fff; font-size: 11px;
    text-transform: uppercase; letter-spacing: 0.6px;
    padding: 10px 12px; text-align: left;
  }
  tbody td { padding: 10px 12px; border-bottom: 1px solid #e4e4e4; font-size: 13px; }
  tbody tr:nth-child(even) td { background: #f8f8f8; }
  .num { color: #bbb; font-size: 11px; width: 30px; }
  .name { font-weight: 500; }
  .reg { color: #555; width: 90px; font-family: monospace; }
  .location { font-weight: bold; font-size: 14px; }
  @media print {
    body { padding: 10px 14px; }
    .print-btn { display: none; }
    thead th { background: #111 !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  }
</style>
</head>
<body>
<h1>Hjulskift-liste</h1>
<p class="dato">${esc(dateTitle)}</p>
<button class="print-btn" onclick="window.print()">&#128438; Print liste</button>
<table>
  <thead>
    <tr><th>#</th><th>Navn</th><th>Nummerplade</th><th>Hjulplacering</th></tr>
  </thead>
  <tbody>
    ${results.length > 0 ? rows : '<tr><td colspan="4" style="text-align:center;padding:30px;color:#999;font-style:italic">Ingen hjulskift-opgaver fundet</td></tr>'}
  </tbody>
</table>
${nyeDaekSection}
</body>
</html>`;
}

function esc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

process.on('uncaughtException', (err) => {
  console.error('\nUventet fejl:', err.message);
  console.error(err.stack);
  console.log('\nVinduet lukker om 15 sekunder...');
  setTimeout(() => process.exit(1), 15000);
});

run().catch(err => {
  console.error('\nFejl:', err.message);
  console.error(err.stack);
  console.log('\nVinduet lukker om 15 sekunder...');
  setTimeout(() => process.exit(1), 15000);
});
