/**
 * Scraper-modul — henter hjulskift- og nye dæk-data fra FTZ+ Planner via API.
 * Holder én delt Playwright-session (login) i baggrunden på tværs af kald.
 */
const { chromium } = require('playwright');
const path = require('path');
const fs   = require('fs');
const os   = require('os');

const SESSION_DIR    = path.join(os.homedir(), '.playwright_hsp_session');
const PLANNER_URL    = 'https://hsp.ftzplus.dk/MemberPages/App/#/Planner/Overview?Tab=tab2';
const LOGIN_URL      = 'https://hsp.ftzplus.dk/Default.aspx';
const WORKSHEET_BASE = 'https://hsp.ftzplus.dk/MemberPages/Case/Worksheet.aspx?CaseId=';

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

let ctx = null;
let page = null;
let initPromise = null;
let queue = Promise.resolve();

// Kører fn'er i rækkefølge på den delte side (kan ikke navigere samme side parallelt)
function runExclusive(fn) {
  const result = queue.then(fn, fn);
  queue = result.catch(() => {});
  return result;
}

async function ensureBrowserInstalled() {
  const execPath = chromium.executablePath();
  if (!fs.existsSync(execPath)) {
    console.log('  Installerer Playwright browser — vent venligst...\n');
    const { installBrowsersForNpmInstall } = require('playwright-core/lib/server/registry/index');
    await installBrowsersForNpmInstall(['chromium']);
    console.log('\n  Browser klar!\n');
  }
}

function loadConfig(configFile) {
  try {
    if (fs.existsSync(configFile)) return JSON.parse(fs.readFileSync(configFile, 'utf8'));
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
    console.log('Auto-login fejlede — log ind manuelt i browservinduet...\n');
  } else {
    console.log('Log ind i browservinduet, så fortsætter programmet...\n');
  }
  await page.waitForSelector('.planner', { timeout: 180000 });
  console.log('Logget ind!\n');
}

// Idempotent — flere samtidige kald deler samme initialisering
async function initSession(configFile) {
  if (page) return page;
  if (!initPromise) {
    initPromise = (async () => {
      await ensureBrowserInstalled();
      const config = loadConfig(configFile);

      ctx = await chromium.launchPersistentContext(SESSION_DIR, {
        headless: false,
        args: ['--start-maximized', '--no-sandbox'],
        viewport: null,
      });
      const p = ctx.pages()[0] || await ctx.newPage();

      await p.addInitScript(() => {
        window.__plannerCapture = { token: null, reqBody: null, response: null };
        const origOpen   = XMLHttpRequest.prototype.open;
        const origSend   = XMLHttpRequest.prototype.send;
        const origSetHdr = XMLHttpRequest.prototype.setRequestHeader;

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

      await ensureLoggedIn(p, config);
      page = p;
      return page;
    })();
  }
  return initPromise;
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

async function hentListe(configFile, dag) {
  return runExclusive(async () => {
    const config = loadConfig(configFile);
    const page = await initSession(configFile);

    await page.waitForSelector('div.task', { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1000);

    const idagKnap = page.locator('span.badge.today').first();
    if (await idagKnap.isVisible({ timeout: 2000 }).catch(() => false)) {
      await idagKnap.click();
      await page.waitForTimeout(1200);
    }

    await page.evaluate(() => { window.__plannerCapture = { token: null, reqBody: null, response: null }; });

    if (dag === 'naeste') {
      await page.locator('span.glyphicon-menu-right').first().click();
    } else {
      await idagKnap.click().catch(() => {});
    }

    await page.waitForFunction(() => window.__plannerCapture?.response !== null, { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(400);

    const capture = await page.evaluate(() => window.__plannerCapture);
    if (!capture?.response) {
      return { ok: false, error: 'Kunne ikke hente plannerdata via API' };
    }

    const dateLabel = (await page.locator('.date').first().textContent().catch(() => '')).trim();

    const ansatte = capture.response.map(employee => ({
      navn: employee.EmployeeName || employee.ResourceName || employee.Name || employee.FullName || 'Ukendt',
      opgaver: (employee.PlannerCalendarAppointments || []).length,
    }));

    const hjulTasks = [];
    const seen = new Set();
    for (const employee of capture.response) {
      for (const appt of (employee.PlannerCalendarAppointments || [])) {
        if (!appt.CaseId || appt.CaseId < 0) continue;
        if (seen.has(appt.CaseId)) continue;

        const tekst = [appt.Title, appt.Comments, appt.PrivateComments].filter(Boolean).join(' ').toLowerCase();
        const erMonteringAfNyeDaek = MONTERING_RE.test(tekst) && DAEK_SIZE_RE.test(tekst);

        if (erMonteringAfNyeDaek) {
          if (!PAA_LAGER_RE.test(tekst)) continue;
        } else if (!KEYWORDS.some(k => tekst.includes(k))) {
          continue;
        }

        seen.add(appt.CaseId);
        const tireSizeMatch = tekst.match(DAEK_SIZE_RE);
        hjulTasks.push({
          caseId: appt.CaseId,
          customerName: appt.CustomerName || '',
          carReg: appt.CarRegNo || '',
          type: erMonteringAfNyeDaek ? 'nyeDaek' : 'hjulskift',
          tireSize: tireSizeMatch ? tireSizeMatch[0].toUpperCase() : null,
        });
      }
    }

    const results = [];
    const nyeDaekResults = [];
    for (const task of hjulTasks) {
      if (task.type === 'nyeDaek') {
        nyeDaekResults.push({ customerName: task.customerName, carReg: task.carReg, tireSize: task.tireSize });
        continue;
      }

      await page.goto(WORKSHEET_BASE + task.caseId, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForSelector('.icon-car-tire', { timeout: 6000 }).catch(() => {});
      await page.waitForTimeout(600);

      const loc = await page.evaluate(() => {
        const el = document.querySelector('.icon-car-tire');
        if (!el || !el.title) return null;
        return el.title.replace(/^[<>\s]+/, '').trim() || null;
      });
      if (loc) results.push({ customerName: task.customerName, carReg: task.carReg, tireLocation: loc });
    }

    await page.goto(PLANNER_URL, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

    const sortBy = config?.sortBy === 'hylde' ? 'hylde' : 'reol';
    const sortedResults = sortResults(results, sortBy);

    return {
      ok: true,
      dateLabel,
      sortBy,
      ansatte,
      hjulskift: sortedResults,
      nyeDaek: nyeDaekResults,
      antalOpgaverIAlt: hjulTasks.length,
    };
  });
}

// Debug: hent rå sagsdata for et bestemt CaseId, til at designe reservedele-anbefalinger ud fra
async function hentSagDetaljer(configFile, caseId) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await page.goto(WORKSHEET_BASE + caseId, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(1000);

    const data = await page.evaluate(() => {
      const tireEl = document.querySelector('.icon-car-tire');
      return {
        title: document.title,
        tireLocation: tireEl?.title || null,
        bodyText: document.body.innerText.slice(0, 5000),
      };
    });
    return { ok: true, caseId, ...data };
  });
}

module.exports = { ensureBrowserInstalled, initSession, hentListe, hentSagDetaljer };
