/**
 * Scraper-modul — henter hjulskift- og nye dæk-data fra FTZ+ Planner via API.
 * Holder én delt Playwright-session (login) i baggrunden på tværs af kald.
 */
const { chromium } = require('playwright');
const path = require('path');
const fs   = require('fs');
const os   = require('os');
const { spawn } = require('child_process');

const SESSION_DIR    = path.join(os.homedir(), '.playwright_hsp_session');
const PLANNER_URL    = 'https://hsp.ftzplus.dk/MemberPages/App/#/Planner/Overview?Tab=tab2';
const LOGIN_URL      = 'https://hsp.ftzplus.dk/Default.aspx';
const WORKSHEET_BASE = 'https://hsp.ftzplus.dk/MemberPages/Case/Worksheet.aspx?CaseId=';
const SHOP_BASE       = 'https://shop.ftz.dk/reservedele';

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
// Shop-popup'en genbruges på tværs af kald (se aabnShopFraArbejdskort) — FTZ's
// "Reservedelskatalog"-link genbruger selv samme browservindue hvis det allerede er åbent, så det
// er markant hurtigere at lade den stå åben end at lukke og åbne en ny shop-fane for hver sag.
let sharedShopPopup = null;
let progress = { current: 0, total: 0, active: false };
let reservedeleProgress = { current: 0, total: 0, active: false };

// Kører fn'er i rækkefølge på den delte side (kan ikke navigere samme side parallelt)
function runExclusive(fn) {
  const result = queue.then(fn, fn);
  queue = result.catch(() => {});
  return result;
}

// Finder Playwrights egen installer (cli.js). Slås op fra playwright-pakken, fordi electron-builder
// kan lægge playwright-core under node_modules/playwright/node_modules i stedet for øverst. I den
// pakkede app peger stien ind i app.asar, som en underproces ikke kan læse fra, så den flyttes over
// i app.asar.unpacked, hvor Playwright ligger udpakket (se "asarUnpack" i package.json).
function playwrightCliSti() {
  const playwrightMappe = path.dirname(require.resolve('playwright/package.json'));
  const pakkeMappe = path.dirname(require.resolve('playwright-core/package.json', { paths: [playwrightMappe] }));
  return path.join(pakkeMappe.replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked'), 'cli.js');
}

// Henter den headless browser Playwright skal bruge (gør ingenting hvis den allerede ligger der).
// Kører installeren med appens egen Node (Electron med ELECTRON_RUN_AS_NODE), så det virker på en
// PC uden Node/npx installeret, og uden shell/cmd.exe. Kører asynkront, så vinduet ikke fryser
// mens browseren hentes. Samtidige kald deler samme installation.
let installPromise = null;
function ensureBrowserInstalled() {
  if (!installPromise) {
    installPromise = new Promise((resolve, reject) => {
      console.log('Installerer Playwright browser, vent venligst (kun første gang)...');
      const child = spawn(process.execPath, [playwrightCliSti(), 'install', '--only-shell', 'chromium'], {
        cwd: os.homedir(),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
      });
      const log = (data) => String(data).split(/[\r\n]+/).filter(l => l.trim()).forEach(l => console.log('  ' + l.trim()));
      child.stdout.on('data', log);
      child.stderr.on('data', log);
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) {
          console.log('Browser klar!\n');
          resolve();
        } else {
          reject(new Error(`Kunne ikke installere Playwright browser (kode ${code}). Se log.txt`));
        }
      });
    }).finally(() => { installPromise = null; });
  }
  return installPromise;
}

// Starter automations-browseren. Mangler browseren (første opstart, eller ny Playwright version
// efter en opdatering), installeres den automatisk, og der prøves igen.
async function startBrowser() {
  const options = {
    headless: true,
    args: ['--no-sandbox'],
    viewport: { width: 1600, height: 1000 },
  };
  try {
    return await chromium.launchPersistentContext(SESSION_DIR, options);
  } catch (err) {
    if (!/Executable doesn't exist/i.test(err.message)) throw err;
    await ensureBrowserInstalled();
    return await chromium.launchPersistentContext(SESSION_DIR, options);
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

  // Automations-browseren kører headless (intet synligt vindue), så der er ingen der kan logge
  // ind manuelt hvis auto-login mangler eller fejler — fejl derfor med det samme i stedet for at
  // vente på en manuel indtastning der aldrig kan ske.
  if (!config?.userId || !config?.username || !config?.password) {
    throw new Error('Ingen login-oplysninger sat — udfyld dem under Indstillinger');
  }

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
  throw new Error('Login mislykkedes — tjek bruger-ID, brugernavn og adgangskode under Indstillinger');
}

// Nulstiller den delte session, så næste kald til initSession() starter en ny browser —
// bruges når en kollega lukker browservinduet manuelt under test
function resetSession() {
  page = null;
  ctx = null;
  initPromise = null;
  sharedShopPopup = null;
}

// Idempotent — flere samtidige kald deler samme initialisering
async function initSession(configFile) {
  if (page && !page.isClosed()) return page;
  if (page) resetSession(); // page var sat, men lukket af en bruger — start forfra
  if (!initPromise) {
    initPromise = (async () => {
      const config = loadConfig(configFile);

      ctx = await startBrowser();
      ctx.on('close', resetSession);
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
    })().catch(async (err) => {
      // Luk en evt. åbnet browser-context ned igen, så vi ikke efterlader en låst
      // sessionsmappe/zombie-proces — og nulstil state, så NÆSTE kald til initSession() reelt
      // prøver igen i stedet for at returnere den samme afviste promise for evigt.
      if (ctx) await ctx.close().catch(() => {});
      resetSession();
      throw err;
    });
  }
  return initPromise;
}

// Navigerer til et arbejdskort.
async function gotoWorksheet(page, caseId) {
  await page.goto(WORKSHEET_BASE + caseId, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('.icon-car-tire', { timeout: 1000 }).catch(() => {});
  await page.waitForTimeout(300);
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

// Går til Planner, vælger dagen (idag/naeste) og fanger kalender-API-kaldet for den dag
async function hentDagensRaaData(page, dag) {
  await page.goto(PLANNER_URL, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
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
  const dateLabel = (await page.locator('.date').first().textContent().catch(() => '')).trim();
  return { capture, dateLabel };
}

async function hentListe(configFile, dag) {
  return runExclusive(async () => {
    const config = loadConfig(configFile);
    const page = await initSession(configFile);

    const { capture, dateLabel } = await hentDagensRaaData(page, dag);
    if (!capture?.response) {
      return { ok: false, error: 'Kunne ikke hente plannerdata via API' };
    }

    const ansatte = capture.response.map(employee => ({
      navn: employee.EmployeeName || employee.ResourceName || employee.Name || employee.FullName || 'Ukendt',
      opgaver: (employee.PlannerCalendarAppointments || []).length,
    }));

    const hjulTasks = [];
    const seen = new Set();
    for (const employee of capture.response) {
      for (const appt of (employee.PlannerCalendarAppointments || [])) {
        const tekst = [appt.Title, appt.Comments, appt.PrivateComments].filter(Boolean).join(' ').toLowerCase();
        const erMonteringAfNyeDaek = MONTERING_RE.test(tekst) && DAEK_SIZE_RE.test(tekst);

        if (erMonteringAfNyeDaek) {
          // Nye dæk-monteringer kræver ikke CaseId (kan stå som "Opgaver diverse" uden sagsnummer)
          if (!PAA_LAGER_RE.test(tekst)) continue;
        } else {
          // Hjulskift kræver et rigtigt CaseId, da vi skal slå hjulplacering op på sagens arbejdskort
          if (!appt.CaseId || appt.CaseId < 0) continue;
          if (!KEYWORDS.some(k => tekst.includes(k))) continue;
        }

        const dedupKey = (appt.CaseId && appt.CaseId > 0) ? `case-${appt.CaseId}` : `diverse-${tekst}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        const tireSizeMatch = tekst.match(DAEK_SIZE_RE);
        hjulTasks.push({
          caseId: appt.CaseId || null,
          customerName: appt.CustomerName || '',
          carReg: appt.CarRegNo || '',
          type: erMonteringAfNyeDaek ? 'nyeDaek' : 'hjulskift',
          tireSize: tireSizeMatch ? tireSizeMatch[0].toUpperCase() : null,
        });
      }
    }

    const results = [];
    const nyeDaekResults = [];
    const hjulskiftTasks = hjulTasks.filter(t => t.type !== 'nyeDaek');
    progress = { current: 0, total: hjulskiftTasks.length, active: true };

    for (const task of hjulTasks) {
      if (task.type === 'nyeDaek') {
        nyeDaekResults.push({ customerName: task.customerName, carReg: task.carReg, tireSize: task.tireSize });
        continue;
      }

      progress.current++;
      await gotoWorksheet(page, task.caseId);

      const loc = await page.evaluate(() => {
        const el = document.querySelector('.icon-car-tire');
        if (!el || !el.title) return null;
        return el.title.replace(/^[<>\s]+/, '').trim() || null;
      });
      if (loc) results.push({ customerName: task.customerName, carReg: task.carReg, tireLocation: loc });
    }
    progress.active = false;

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
    await gotoWorksheet(page, caseId);

    const data = await page.evaluate(() => {
      const tireEl = document.querySelector('.icon-car-tire');
      const links = Array.from(document.querySelectorAll('a[href]'))
        .map(a => ({ tekst: a.textContent.trim(), href: a.getAttribute('href') }))
        .filter(l => l.tekst || l.href);
      const knapper = Array.from(document.querySelectorAll('button'))
        .map(b => b.textContent.trim())
        .filter(Boolean);
      return {
        title: document.title,
        tireLocation: tireEl?.title || null,
        bodyText: document.body.innerText.slice(0, 5000),
        links,
        knapper,
      };
    });
    return { ok: true, caseId, ...data };
  });
}

// Debug: hent FTZ-shoppens reservedele-side for en nummerplade (evt. med stelnr/model for præcist match)
async function hentShopSide(configFile, plate, extra = {}) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    const params = new URLSearchParams({ licensePlate: plate, licensePlateCountry: 'DK', ...extra });
    const url = `${SHOP_BASE}?${params.toString()}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2500);

    const data = await page.evaluate(() => {
      const texts = (sel) => Array.from(document.querySelectorAll(sel))
        .map(el => el.textContent.trim())
        .filter(Boolean);
      return {
        title: document.title,
        url: location.href,
        headings: texts('h1, h2, h3'),
        knapperOgLinks: [...new Set(texts('button, a'))].slice(0, 200),
        bodyText: document.body.innerText.slice(0, 8000),
      };
    });
    return { ok: true, plate, ...data };
  });
}

// Klikker arbejdskortets "Reservedelskatalog"-knap og returnerer shop-siden (går gennem FTZ+'s SSO).
// Antager at page allerede er på det rigtige arbejdskort (gotoWorksheet er kaldt forinden).
// fuldVent: true venter grundigt på at basissiden er færdigrenderet (bruges af debug-funktioner
// der læser/klikker på selve basissiden). Sæt til false når man alligevel skal navigere videre
// med det samme (fx direkte til filtersiden) — så venter vi kun på at SSO-redirect-kæden er
// færdig (load), ikke på at hele siden er renderet, hvilket sparer flere sekunder pr. kald.
async function aabnShopFraArbejdskort(page, { fuldVent = true } = {}) {
  const knap = page.locator([
    'button:has-text("Reservedelskatalog")',
    'a:has-text("Reservedelskatalog")',
    'input[type=button][value*="Reservedelskatalog" i]',
    'input[type=submit][value*="Reservedelskatalog" i]',
  ].join(', ')).first();
  const findes = await knap.isVisible({ timeout: 3000 }).catch(() => false);
  if (!findes) {
    // Fallback: dump alle klikbare elementer, så vi kan se hvad siden faktisk indeholder
    const alleKnapper = await page.evaluate(() => {
      const liste = [];
      document.querySelectorAll('button, a, input[type=button], input[type=submit]').forEach(el => {
        const tekst = (el.textContent || el.value || '').trim();
        if (tekst) liste.push({ tag: el.tagName, tekst, id: el.id || null });
      });
      return liste;
    });
    return { ok: false, error: 'Fandt ikke "Reservedelskatalog"-knappen på arbejdskortet', alleKnapper };
  }

  // Genbrug det åbne shop-vindue hvis vi har ét fra et tidligere kald — FTZ's eget
  // "Reservedelskatalog"-link genbruger selv samme vindue (navngivet window.open-target), så en
  // ny "page"-event fyrer KUN første gang. Ved genbrug venter vi i stedet på at URL'en reelt
  // ændrer sig (ikke bare at den stadig har de gamle bil-parametre fra sidste sag).
  const genbrugtPopup = (sharedShopPopup && !sharedShopPopup.isClosed()) ? sharedShopPopup : null;
  const gammelUrl = genbrugtPopup ? genbrugtPopup.url() : null;

  const popupPromise = page.context().waitForEvent('page', { timeout: genbrugtPopup ? 3000 : 10000 }).catch(() => null);
  await knap.click();
  const nyPopup = await popupPromise;
  if (nyPopup) sharedShopPopup = nyPopup;
  const popup = nyPopup || genbrugtPopup || null;
  const shopPage = popup || page;

  if (fuldVent) {
    await shopPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await shopPage.waitForTimeout(3000);
  } else {
    await shopPage.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
    // Shoppen redirecter typisk gennem SSO før den lander på den endelige URL med bilens
    // parametre (licensePlate/vin/carModelTypeId) — "load" kan fyre på et mellemtrin i den
    // kæde, så vent eksplicit til parametrene rent faktisk er i URL'en. Ved genbrug af et
    // eksisterende vindue skal URL'en også reelt have ÆNDRET sig (ellers er betingelsen allerede
    // opfyldt af forrige sags URL, og vi ville aldrig vente på den nye navigation).
    await shopPage.waitForURL(
      u => (u.searchParams.has('licensePlate') || u.searchParams.has('vin')) && (!gammelUrl || u.href !== gammelUrl),
      { timeout: 15000 }
    ).catch(() => {});
  }

  return { ok: true, shopPage, popup };
}

async function uddragShopData(shopPage) {
  return shopPage.evaluate(() => {
    const texts = (sel) => Array.from(document.querySelectorAll(sel))
      .map(el => el.textContent.trim())
      .filter(Boolean);
    return {
      title: document.title,
      url: location.href,
      headings: texts('h1, h2, h3'),
      knapperOgLinks: [...new Set(texts('button, a'))].slice(0, 200),
      bodyText: document.body.innerText.slice(0, 8000),
    };
  });
}

// Debug: åbner reservedelskatalog for ét bestemt CaseId (kategori-oversigten)
async function hentReservedelskatalogIntern(page, caseId) {
  const abnet = await aabnShopFraArbejdskort(page);
  if (!abnet.ok) return abnet;
  const { shopPage, popup } = abnet;

  const data = await uddragShopData(shopPage);

  if (!popup) await gotoWorksheet(page, caseId).catch(() => {});

  return { ok: true, caseId, ...data };
}

async function hentReservedelskatalog(configFile, caseId) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);
    return hentReservedelskatalogIntern(page, caseId);
  });
}

// Klikker sig ned igennem en eller flere varegrupper i shoppen (fx ["Filtre", "Alle varer (Filtre)"]).
// Returnerer null ved succes, eller en fejl-respons hvis et trin ikke kunne findes.
async function klikGennemKategorier(shopPage, trin) {
  for (const t of trin) {
    const link = shopPage.locator(`text="${t}"`).first();
    const fundet = await link.isVisible({ timeout: 5000 }).catch(() => false);
    if (!fundet) {
      const data = await uddragShopData(shopPage);
      return { ok: false, error: `Fandt ikke kategorien "${t}"`, ...data };
    }
    await link.click();
    await shopPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await shopPage.waitForTimeout(2500);
  }
  return null;
}

// Debug: åbner reservedelskatalog og klikker sig ned igennem en eller flere varegrupper
// (fx "Filtre" eller "Filtre/Oliefilter" for at komme ned til selve varelisten)
async function hentShopKategori(configFile, caseId, kategoriPath) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);

    const abnet = await aabnShopFraArbejdskort(page);
    if (!abnet.ok) return abnet;
    const { shopPage, popup } = abnet;

    const trin = String(kategoriPath).split('/').map(t => t.trim()).filter(Boolean);
    const fejl = await klikGennemKategorier(shopPage, trin);
    if (fejl) {
      if (!popup) await gotoWorksheet(page, caseId).catch(() => {});
      return fejl;
    }

    const data = await uddragShopData(shopPage);

    if (!popup) await gotoWorksheet(page, caseId).catch(() => {});

    return { ok: true, caseId, kategori: kategoriPath, ...data };
  });
}

// Henter navnene på de produkter der vises på en søgeresultat-side i shoppen, ud fra
// headings-listen (cookie-banner-headings ligger altid før "Søgeforslag", produkt-headings
// ligger mellem "Søgeforslag" og "Vil du modtage tilbud...")
function udtraekProduktNavne(headings) {
  const startIdx = headings.indexOf('Søgeforslag');
  const endIdx = headings.findIndex(h => h.startsWith('Vil du modtage tilbud'));
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return [];
  return headings.slice(startIdx + 1, endIdx);
}

// Fjerner felt-labels der altid optræder i bookingteksten uanset indhold (fx "Andet Service
// kommentar: Ingen") — ordet "service" i selve LABEL-navnet skal ikke i sig selv udløse et
// service-match, kun hvis der faktisk står noget service-relateret i værdien bagved
function fjernFeltLabels(tekst) {
  return tekst
    .replace(/webshop\s*service\s*tid/g, '')
    .replace(/andet\s*service\s*kommentar/g, 'andet kommentar')
    .replace(/\bservice\s*kommentar\b/g, 'kommentar');
}

// Oversætter FTZ's egen type-tekst (fra variantens "shortDescription", fx "Aktiv kul") til et
// pænt label. Typen sidder på VARIANTEN, ikke på produktet — et enkelt "Kabinefilter"-produkt i
// FTZ's katalog kan rumme både aktiv kul- og antibakterielle varianter blandet sammen, så den
// kan ikke udledes af produktets eget navn/kategori.
function pynKabinefilterType(raaType) {
  const tekst = (raaType || '').toLowerCase();
  if (/aktiv\s*kul|kulfilter|carbon/.test(tekst)) return 'Aktivt kulfilter';
  if (/antibakteriel/.test(tekst)) return 'Antibakterielt filter';
  if (/pollen/.test(tekst)) return 'Pollenfilter';
  return raaType || 'Pollenfilter';
}

// Lægger et foretrukket mærke forrest i valgmulighederne (fx "ZF" til Tesla), så det bliver det
// der er forvalgt i dropdownen — ændrer ikke på hvilke mærker der findes, kun rækkefølgen
function prioriterMaerke(varianter, foretrukketMaerke) {
  if (!foretrukketMaerke) return varianter;
  const idx = varianter.findIndex(v => v.maerke.toLowerCase() === foretrukketMaerke.toLowerCase());
  if (idx <= 0) return varianter;
  const kopi = [...varianter];
  const [valgt] = kopi.splice(idx, 1);
  kopi.unshift(valgt);
  return kopi;
}

// Matcher en arbejdskort-beskrivelse mod kendte filterkategorier og finder det første
// matchende produkt pr. kategori (springer "Lifetime"-filtre over, de skal ikke skiftes) —
// returnerer for hver relevant kategori selve produktnavnet og dets mærke/pris-valgmuligheder.
// foretrukketMaerke (fx "ZF" til Tesla) bliver forvalgt i dropdownen hvis det findes.
function matchFilterAnbefalinger(beskrivelse, produkter, foretrukketMaerke) {
  const tekst = fjernFeltLabels((beskrivelse || '').toLowerCase());
  const servicePlan = /service|eftersyn|serviceplan/.test(tekst);
  // Fanger "olieskift", "olie skift" og "skift af olie" uanset ordrækkefølge
  const olieskift = /olie/.test(tekst) && /skift/.test(tekst);
  const luft = /luftfilter/.test(tekst);
  const kabine = /pollen|kabinefilter|støvfilter|allergi/.test(tekst);

  const kategorier = [];
  if (servicePlan || olieskift) kategorier.push('oliefilter');
  if (servicePlan || luft) kategorier.push('luftfilter');
  if (servicePlan || kabine) kategorier.push('kabinefilter');

  // Brug ALLE matchende produkter pr. kategori, ikke kun det første — nogle biler (fx Tesla med
  // separate olie-/kølefiltre til for- og bagaksel) har reelt flere forskellige produkter under
  // samme kategori, og de skal alle vises, ikke kun det først fundne.
  const anbefalet = [];
  for (const kategori of kategorier) {
    const fundne = produkter.filter(p => {
      const n = p.navn.toLowerCase();
      // Udelukker tilbehør der nævner kategorien i navnet uden selv at VÆRE filteret, fx
      // "Holder til luftfilterkasse" eller "Luftfilterkasse" — det er huset filteret sidder i,
      // ikke selve filteret, og skal ikke bestilles som en filteranbefaling. Bemærk: "kasse"
      // alene må IKKE bruges (ville fejlagtigt ramme fx "Oliefilter, Gearkasse, E-aksel").
      return n.includes(kategori) && !n.includes('lifetime') && !n.includes('holder') && !n.includes('filterkasse');
    });

    if (kategori === 'kabinefilter') {
      // Kabinefilter-typen (pollen/aktiv kul/antibakteriel) sidder på hver enkelt VARIANT, ikke
      // på produktet — slå derfor alle fundne produkters varianter sammen i ÉT dropdown, og lad
      // hver valgmulighed selv vise sin type (fx "ProMeister – Aktiv kul"), i stedet for at
      // splitte op i ét dropdown pr. type.
      const alleVarianter = fundne.flatMap(p => p.varianter).map(v => ({
        ...v,
        type: pynKabinefilterType(v.type),
      }));
      if (alleVarianter.length) {
        anbefalet.push({
          kategori,
          navn: 'Kabinefilter',
          valgmuligheder: prioriterMaerke(alleVarianter, foretrukketMaerke),
        });
      }
      continue;
    }

    for (const fundet of fundne) {
      anbefalet.push({
        kategori,
        navn: fundet.navn,
        valgmuligheder: prioriterMaerke(fundet.varianter, foretrukketMaerke),
      });
    }
  }
  return anbefalet;
}

// Matcher en arbejdskort-beskrivelse mod bremseskiver/-klodser og finder de matchende produkter
// i "Bremsedele"-kategorien. Skiver og klodser returneres som TO separate anbefalinger (ligesom
// olie-/luftfilter er separate i dag). For/bag filtreres kun hvis det rent faktisk er nævnt i
// beskrivelsen — der gættes aldrig, og der vises aldrig begge akser som default.
// produkter kommer allerede fra den rigtige akse-specifikke kategori (se hentBremseProdukterIntern)
// — her splittes der kun op i skive/klods. Hvis produkter fra BÅDE For og Bag er hentet (fordi
// beskrivelsen ikke angav en bestemt akse), vises akse som en del af navnet for at undgå at vise
// to ens "Bremseskive"-dropdowns uden at kunne se forskel på dem.
function matchBremseAnbefalinger(produkter) {
  const flereAkser = new Set(produkter.map(p => p.akse)).size > 1;

  const kategorier = [
    { kategori: 'bremseskive', match: /skive/ },
    { kategori: 'bremseklods', match: /klods/ },
  ];

  const anbefalet = [];
  for (const { kategori, match } of kategorier) {
    const fundne = produkter.filter(p => {
      const n = p.navn.toLowerCase();
      // Udelukker monteringssæt/tilbehør der nævner "skive"/"klods" i navnet uden selv at VÆRE
      // skiven/klodsen, fx "Monteringssæt - Bremseklodser"
      return match.test(n) && !n.includes('monteringssæt') && !n.includes('monterings');
    });
    for (const fundet of fundne) {
      anbefalet.push({
        kategori,
        navn: flereAkser ? `${fundet.navn} (${fundet.akse})` : fundet.navn,
        valgmuligheder: fundet.varianter,
      });
    }
  }
  return anbefalet;
}

// Parser et ProductList-svar (+ tilhørende Price/Variants/Prices-svar) til samme flade
// produkter[]-struktur, uanset om listen stammer fra filter-siden (direkte URL) eller
// bremse-siden (klik-navigation) — delt mellem hentFilterProdukterIntern og
// hentBremseProdukterIntern.
function parseProduktListeSvar(produktListeSvar, prisSvar) {
  const priser = (prisSvar && typeof prisSvar === 'object') ? prisSvar : {};

  return produktListeSvar.items.map(item => {
    // Bemærk: nøglen i oeMatch-kortet er variantens "ftzCode" (fx "FTZ4070P"), IKKE dens
    // itemNo (fx "27LS1156") — ftzCode skal først slås op via pris-kaldet
    const oeMatchByFtzCode = item.oeMatchData?.variantsIsOeMatchByFtzCode || {};
    const varianter = (item.variants || []).map(v => {
      const prisInfo = priser[v.itemNo]?.actualPrice;
      const ftzCode = prisInfo?.ftzCode;
      return {
        itemNo: v.itemNo,
        maerke: v.brand?.name || '',
        pris: prisInfo?.displayPrice || null,
        prisKr: prisInfo?.price ?? null,
        bilspecifiktMatch: ftzCode ? !!oeMatchByFtzCode[ftzCode] : false,
        // Varianttype (fx "Aktiv kul"/"Antibakteriel") — et enkelt produkt (fx "Kabinefilter")
        // kan rumme flere forskellige typer blandt sine varianter, så det er IKKE noget man kan
        // udlede af produktets eget navn/kategori, kun af selve varianten
        type: v.shortDescription || null,
        // Faldback til produktets eget billede hvis varianten ikke selv har et
        billede: v.images?.[0]?.url || item.image?.url || null,
      };
    });
    return {
      navn: item.title,
      kategori: item.category?.name || '',
      varianter,
    };
  });
}

// Åbner shoppen fra arbejdskortet og navigerer direkte til "Alle varer (Filtre)"-siden, og
// returnerer strukturerede mærke/pris/bilspecifikt-match-data for ALLE filterprodukter på
// sagen — delt mellem hentFilterAnbefalingIntern (filtrerer ned til relevante kategorier) og
// hentFilterVariantData (debug, viser rå data for alle kategorier).
async function hentFilterProdukterIntern(page, caseId) {
  const abnet = await aabnShopFraArbejdskort(page, { fuldVent: false });
  if (!abnet.ok) return abnet;
  const { shopPage, popup } = abnet;

  let produktListeSvar = null;
  let prisSvar = null;
  const lytter = async (res) => {
    const url = res.url();
    if (!/ftz\.dk/i.test(url)) return;
    const status = res.status();
    if (/bff\.ftz\.dk/i.test(url) && status >= 400) {
      console.log(`  [sag ${caseId}] FTZ-kald fejlede (${status}): ${url}`);
    }
    const type = res.headers()['content-type'] || '';
    if (!type.includes('json')) return;
    // Produktliste-kaldet ender på "/groups/{alias}/{type}" — ikke "/facets" (det er et
    // separat kald med filter-optællinger, ikke selve produkterne)
    if (/\/products\/api\/ProductList\/pictograms\/.+\/groups\/.+\/\d+(\?|$)/.test(url)) {
      produktListeSvar = await res.json().catch(() => null);
    } else if (/\/products\/api\/da-dk\/Price\/Variants\/Prices/.test(url)) {
      prisSvar = await res.json().catch(() => null);
    }
  };
  shopPage.on('response', lytter);

  // Naviger direkte til "Alle varer (Filtre)"-siden i stedet for at klikke os derhen —
  // pictogram/group-id'erne er faste, og bilens parametre står allerede i shop-URL'en fra
  // SSO-åbningen. Navigationen gør at shoppens SPA selv fyrer både ProductList- og
  // Price/Variants/Prices-kaldene, som "lytter" ovenfor fanger.
  const shopParams = new URL(shopPage.url()).searchParams;
  const filterSideParams = new URLSearchParams({
    licensePlate: shopParams.get('licensePlate') || '',
    licensePlateCountry: shopParams.get('licensePlateCountry') || 'DK',
    vin: shopParams.get('vin') || '',
    carModelTypeId: shopParams.get('carModelTypeId') || '',
    vehicleClass: shopParams.get('vehicleClass') || '1',
  });
  const filterSideUrl = `${SHOP_BASE}/piktogram-${FILTRE_PICTOGRAM_ID}/${FILTRE_GROUP_ALIAS}-t2?${filterSideParams.toString()}`;

  // Bilens kontekst gemmes i browserprofilens local/session storage, og den profil er persistent
  // på tværs af alle kald (ikke kun denne popup) — hopper vi direkte til filtersiden uden at lade
  // shoppens SPA først "bootstrappe" bilen via dens egen landingsside, risikerer vi at få
  // produkter for en FORRIGE sags bil i stedet for den aktuelle. Derfor lander vi eksplicit på
  // "/reservedele"-landingssiden med fulde bil-parametre først, og venter til bilens stelnummer
  // er synligt i DOM'en, før vi springer videre til filtersiden.
  const koerertoejSideUrl = `${SHOP_BASE}/reservedele?${filterSideParams.toString()}`;
  try {
    await shopPage.goto(koerertoejSideUrl, { waitUntil: 'domcontentloaded' });
    if (filterSideParams.get('vin')) {
      await shopPage.waitForFunction(
        (vin) => document.body.innerText.includes(vin),
        filterSideParams.get('vin'),
        { timeout: 15000 }
      ).catch(() => {});
    } else {
      await shopPage.waitForTimeout(1500);
    }
  } catch (err) {
    shopPage.off('response', lytter);
    if (!popup) await gotoWorksheet(page, caseId).catch(() => {});
    return { ok: false, error: `Kunne ikke lande på bil-siden: ${err.message}` };
  }

  // "networkidle" kan hænge op til navigations-timeouten på en SPA med løbende baggrundstrafik —
  // vent i stedet på selve ProductList-kaldet, som er det vi reelt har brug for.
  let navFejl = null;
  const produktListeRe = /\/products\/api\/ProductList\/pictograms\/.+\/groups\/.+\/\d+(\?|$)/;
  const prisRe = /\/products\/api\/da-dk\/Price\/Variants\/Prices/;
  try {
    await Promise.all([
      shopPage.waitForResponse(res => produktListeRe.test(res.url()), { timeout: 15000 }).catch(() => null),
      // Pris-kaldet fyrer typisk LIDT efter produktlisten (den skal først kende varenumrene) —
      // vent eksplicit på det også, i stedet for en fast kort timeout der kan nå at udløbe før
      // kaldet er landet, hvilket giver "pris: null" på alle varianter.
      shopPage.waitForResponse(res => prisRe.test(res.url()), { timeout: 15000 }).catch(() => null),
      shopPage.goto(filterSideUrl, { waitUntil: 'domcontentloaded' }),
    ]);
    await shopPage.waitForTimeout(300);
  } catch (err) {
    navFejl = { ok: false, error: `Kunne ikke navigere til filterside: ${err.message}` };
  }
  shopPage.off('response', lytter);

  if (!popup) await gotoWorksheet(page, caseId).catch(() => {});

  if (navFejl) return navFejl;

  if (!produktListeSvar || !Array.isArray(produktListeSvar.items)) {
    return { ok: false, error: 'Fandt ikke produktliste-kaldet (ProductList) mens kategorisiden loadede' };
  }

  const produkter = parseProduktListeSvar(produktListeSvar, prisSvar);

  return { ok: true, produkter };
}

// Åbner shoppen fra arbejdskortet og klikker sig ned til "Bremsesystem" → "Bremsedele", og
// returnerer samme struktur som hentFilterProdukterIntern. Der findes (endnu) intet kendt
// pictogram-ID for Bremsedele, så i modsætning til filtrene navigeres der her via synlig
// kategori-tekst (klikGennemKategorier) i stedet for en direkte URL.
// akser: hvilke akse-specifikke underkategorier der skal besøges, fx ['For'], ['Bag'] eller
// ['For', 'Bag'] hvis beskrivelsen ikke angiver en bestemt akse. Der findes ikke en fælles
// "Bremsedele"-kategori i shoppen — kun "Bremsedele For" og "Bremsedele Bag" under
// "Bremsesystem" — så akse-filtreringen sker ved at vælge rigtig underkategori, ikke ved at
// tolke produktnavne.
async function hentBremseProdukterIntern(page, caseId, akser) {
  // fuldVent: false (samme hurtige strategi som filter-stien) + eksplicit ventning på at bilens
  // stelnummer er synligt i DOM'en — "networkidle" venter det bliver aldrig reelt idle pga.
  // løbende baggrundstrafik (telemetri m.m.), så den endte med at bruge sin fulde 15s+flad
  // pause-timeout hver gang. VIN-tjekket er det samme pålidelige hydrerings-signal filter-stien
  // allerede bruger, og er langt hurtigere i praksis.
  const abnet = await aabnShopFraArbejdskort(page, { fuldVent: false });
  if (!abnet.ok) return abnet;
  const { shopPage, popup } = abnet;

  const vin = new URL(shopPage.url()).searchParams.get('vin');
  if (vin) {
    await shopPage.waitForFunction(
      (v) => document.body.innerText.includes(v),
      vin,
      { timeout: 15000 }
    ).catch(() => {});
  } else {
    await shopPage.waitForTimeout(1500);
  }

  // NB: isVisible({timeout}) tjekker kun den AKTUELLE tilstand, den venter/poller IKKE på at
  // elementet bliver synligt — det skal waitFor({state:'visible'}) til, som rent faktisk poller
  // indtil kategorien reelt er renderet (kategorimenuen hydrerer asynkront efter VIN-teksten).
  const bremsesystemLink = shopPage.locator('text="Bremsesystem"').first();
  const bremsesystemSynlig = await bremsesystemLink.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);
  if (!bremsesystemSynlig) {
    const data = await uddragShopData(shopPage);
    if (!popup) await gotoWorksheet(page, caseId).catch(() => {});
    return { ok: false, error: 'Fandt ikke kategorien "Bremsesystem"', ...data };
  }
  await bremsesystemLink.click();
  const forsteAkseLink = shopPage.locator(`text="Bremsedele ${akser[0]}"`).first();
  const bremsedeleSynlig = await forsteAkseLink.waitFor({ state: 'visible', timeout: 15000 }).then(() => true).catch(() => false);
  if (!bremsedeleSynlig) {
    const data = await uddragShopData(shopPage);
    if (!popup) await gotoWorksheet(page, caseId).catch(() => {});
    return { ok: false, error: 'Fandt ikke kategorien "Bremsedele" under Bremsesystem', ...data };
  }
  const produktListeRe = /\/products\/api\/ProductList\/categories\/\d+(\?|$)/;
  const prisRe = /\/products\/api\/da-dk\/Price\/Variants\/Prices/;

  // "Bremsedele For" og "Bremsedele Bag" ligger begge i en søster-kategori-sidebar der findes
  // på ALLE Bremsesystem-undersider (også selve produktlisten for den akse man lige har
  // besøgt) — derfor kan vi klikke direkte videre til den næste akse fra den foregående akses
  // produktliste, uden at skulle navigere helt tilbage til Bremsesystem-oversigten (en fuld
  // side-reload der tidligere viste sig upålideligt hurtigt at blive klar til klik igen).
  const alleProdukter = [];
  for (let i = 0; i < akser.length; i++) {
    const akse = akser[i];

    let produktListeSvar = null;
    let prisSvar = null;
    const lytter = async (res) => {
      const url = res.url();
      if (!/ftz\.dk/i.test(url)) return;
      const status = res.status();
      if (/bff\.ftz\.dk/i.test(url) && status >= 400) {
        console.log(`  [sag ${caseId}] FTZ-kald fejlede (${status}): ${url}`);
      }
      const type = res.headers()['content-type'] || '';
      if (!type.includes('json')) return;
      // Kategori-navigation (klik) rammer et ANDET ProductList-endpoint end filtrenes direkte
      // pictogram/group-URL: "/ProductList/categories/{id}" i stedet for
      // "/ProductList/pictograms/{id}/groups/{alias}/{n}".
      if (produktListeRe.test(url)) {
        produktListeSvar = await res.json().catch(() => null);
      } else if (prisRe.test(url)) {
        prisSvar = await res.json().catch(() => null);
      }
    };
    shopPage.on('response', lytter);

    const link = shopPage.locator(`text="Bremsedele ${akse}"`).first();
    const fundet = await link.waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
    let fejl = null;
    if (!fundet) {
      const data = await uddragShopData(shopPage);
      fejl = { ok: false, error: `Fandt ikke kategorien "Bremsedele ${akse}"`, ...data };
    } else {
      // Vent på selve ProductList/Price-kaldene i stedet for en blind networkidle+pause — samme
      // hurtige mønster som filter-stiens direkte navigation.
      await Promise.all([
        shopPage.waitForResponse(res => produktListeRe.test(res.url()), { timeout: 15000 }).catch(() => null),
        shopPage.waitForResponse(res => prisRe.test(res.url()), { timeout: 15000 }).catch(() => null),
        link.click(),
      ]);
      await shopPage.waitForTimeout(300);
    }
    shopPage.off('response', lytter);

    if (!fejl && produktListeSvar && Array.isArray(produktListeSvar.items)) {
      const produkter = parseProduktListeSvar(produktListeSvar, prisSvar).map(p => ({ ...p, akse }));
      alleProdukter.push(...produkter);
    }
  }

  if (!popup) await gotoWorksheet(page, caseId).catch(() => {});

  if (!alleProdukter.length) {
    return { ok: false, error: 'Fandt ikke produkter i nogen Bremsedele-kategori (For/Bag)' };
  }

  return { ok: true, produkter: alleProdukter };
}

// Afgør om en arbejdskort-beskrivelse overhovedet nævner noget filter-relateret — bruges til
// at springe shop-opslaget helt over for sager hvor det ikke er relevant (sparer tid/klik)
function erFilterRelevant(beskrivelse) {
  const tekst = fjernFeltLabels((beskrivelse || '').toLowerCase());
  // Forsikringsskader skal aldrig udløse filteranbefalinger, uanset andre ord i beskrivelsen
  if (/forsikring|skade|kasko/.test(tekst)) return false;
  const olieskift = /olie/.test(tekst) && /skift/.test(tekst);
  return olieskift || /service|eftersyn|serviceplan|luftfilter|pollen|kabinefilter|støvfilter|allergi/.test(tekst);
}

// Afgør om en arbejdskort-beskrivelse overhovedet nævner noget bremse-relateret (skiver/klodser)
// — bruges til at springe shop-opslaget helt over for sager hvor det ikke er relevant
function erBremseRelevant(beskrivelse) {
  const tekst = fjernFeltLabels((beskrivelse || '').toLowerCase());
  // Forsikringsskader skal aldrig udløse bremseanbefalinger, uanset andre ord i beskrivelsen
  if (/forsikring|skade|kasko/.test(tekst)) return false;
  const skiveOgKlods = /skive/.test(tekst) && /klods/.test(tekst);
  return skiveOgKlods || /bremseskift|bremseskive|bremseklods/.test(tekst);
}

// Afgør om "for" (front) og/eller "bag" (bagaksel) er nævnt i nærheden af et bremse-ord
// (skive/klods/bremse) i beskrivelsen. Et løst /\bfor\b/-tjek alene ville give for mange falske
// positiver, da "for" er et almindeligt dansk ord uden relation til biler — derfor kræves enten
// et sammensat ord (fx "foraksel", "forbremse") ELLER at ordet står tæt på et bremse-ord.
function udledBremseAkse(tekst) {
  if (/foraksel|forbremse(r)?|forhjul/.test(tekst)) return { for: true, bag: /bagaksel|bagbremse(r)?|baghjul/.test(tekst) };
  if (/bagaksel|bagbremse(r)?|baghjul/.test(tekst)) return { for: false, bag: true };

  const ord = tekst.split(/\s+/);
  const bremseIdx = [];
  const forIdx = [];
  const bagIdx = [];
  ord.forEach((o, i) => {
    if (/^(skive[r]?|klods(er|en)?|bremse[r]?)$/.test(o)) bremseIdx.push(i);
    if (o === 'for') forIdx.push(i);
    if (o === 'bag') bagIdx.push(i);
  });
  const naer = (idxListe) => bremseIdx.some(b => idxListe.some(x => Math.abs(x - b) <= 3));

  return { for: naer(forIdx), bag: naer(bagIdx) };
}

// Henter filterlisten for en sag (page skal allerede stå på det rigtige arbejdskort) og matcher
// den mod sagens beskrivelse — giver et konkret forslag til hvilke filtre der skal bestilles.
async function hentFilterAnbefalingIntern(page, caseId, beskrivelse) {
  if (!erFilterRelevant(beskrivelse)) {
    return { ok: true, caseId, beskrivelse, anbefalet: [], sprunget: true };
  }

  // Tesla skal altid have ZF-filtre forvalgt — tjek arbejdskortets egen tekst for "tesla" FØR
  // shoppen åbnes, da hentFilterProdukterIntern navigerer shop-popup'en væk fra arbejdskortet
  const erTesla = await page.evaluate(() => /tesla/i.test(document.body.innerText)).catch(() => false);

  const resultat = await hentFilterProdukterIntern(page, caseId);
  if (!resultat.ok) return { ...resultat, caseId, beskrivelse };

  const anbefalet = matchFilterAnbefalinger(beskrivelse, resultat.produkter, erTesla ? 'ZF' : null);

  return { ok: true, caseId, beskrivelse, anbefalet };
}

// Henter bremsedele-listen for en sag (page skal allerede stå på det rigtige arbejdskort) og
// matcher den mod sagens beskrivelse — mirror af hentFilterAnbefalingIntern.
async function hentBremseAnbefalingIntern(page, caseId, beskrivelse) {
  if (!erBremseRelevant(beskrivelse)) {
    return { ok: true, caseId, beskrivelse, anbefalet: [], sprunget: true };
  }

  const tekst = fjernFeltLabels((beskrivelse || '').toLowerCase());
  const akse = udledBremseAkse(tekst);
  // Kun énakse-filtrering hvis beskrivelsen peger på PRÆCIS én akse — hvis den ikke nævner
  // nogen (eller begge), besøges begge kategorier og alt fundet vises (aldrig gæt på én akse).
  const akser = akse.for && !akse.bag ? ['For'] : (akse.bag && !akse.for ? ['Bag'] : ['For', 'Bag']);

  const resultat = await hentBremseProdukterIntern(page, caseId, akser);
  if (!resultat.ok) return { ...resultat, caseId, beskrivelse };

  const anbefalet = matchBremseAnbefalinger(resultat.produkter);

  return { ok: true, caseId, beskrivelse, anbefalet };
}

// Debug-endpoint: kører BÅDE filter- og bremse-anbefalingen for en sag og merger dem til samme
// anbefalet[]-array, så begge kan testes isoleret pr. sag ligesom i det rigtige hentReservedele-flow.
async function hentFilterAnbefaling(configFile, caseId, beskrivelse) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);

    const anbefalet = [];
    let fejl = null;

    if (erFilterRelevant(beskrivelse)) {
      const filterResultat = await hentFilterAnbefalingIntern(page, caseId, beskrivelse);
      if (!filterResultat.ok) fejl = filterResultat;
      else anbefalet.push(...filterResultat.anbefalet);
    }
    if (erBremseRelevant(beskrivelse)) {
      const bremseResultat = await hentBremseAnbefalingIntern(page, caseId, beskrivelse);
      if (!bremseResultat.ok) fejl = fejl || bremseResultat;
      else anbefalet.push(...bremseResultat.anbefalet);
    }

    if (fejl) return { ...fejl, caseId, beskrivelse };
    return { ok: true, caseId, beskrivelse, anbefalet };
  });
}

// Debug-funktion: klikker "Varianter (N)" for det produkt der (positionsmæssigt) svarer til
// produktNavn blandt alleProdukter, og dumper rå data for variant-visningen, så vi kan se
// hvordan mærke/pris/varenr./bilspecifikt-match faktisk er bygget op i DOM'en, før vi bygger
// en rigtig udtrækningsfunktion ud fra det.
async function hentFilterVarianterIntern(shopPage, produktNavn) {
  const data = await uddragShopData(shopPage);
  const alleProdukter = udtraekProduktNavne(data.headings);
  const index = alleProdukter.findIndex(n => n.toLowerCase() === produktNavn.toLowerCase());
  if (index === -1) {
    return { ok: false, error: `Fandt ikke produktet "${produktNavn}"`, alleProdukter };
  }

  // Hver produktlinje har to elementer der matcher "variant": en ren "Varianter"-label og
  // selve knappen med antal, fx "Varianter (3)" (eller "Varianter0" hvis der er 0 ekstra
  // varianter). Kun knappen med tal har 1:1-korrespondance med produkt-rækkefølgen.
  const variantLink = shopPage.locator('text=/^Varianter\\s*\\(?\\d+\\)?$/').nth(index);
  const fundet = await variantLink.isVisible({ timeout: 5000 }).catch(() => false);
  if (!fundet) {
    const alle = shopPage.locator('text=/^Varianter\\s*\\(?\\d+\\)?$/');
    const antal = await alle.count();
    const tekster = [];
    for (let i = 0; i < antal; i++) {
      tekster.push(await alle.nth(i).innerText().catch(() => '(fejl)'));
    }
    return {
      ok: false,
      error: `Fandt ikke "Varianter"-knap nr. ${index} for "${produktNavn}"`,
      alleProdukter,
      antal,
      tekster,
    };
  }

  // Fang de JSON-kald siden selv laver når fanen klikkes, så vi kan se om der findes et
  // API-endpoint med struktureret data (mærke/pris/bilspecifikt match) i stedet for at skulle
  // parse skærmbilledet bagefter
  const fangetKald = [];
  const lytter = async (res) => {
    const url = res.url();
    if (!/ftz\.dk/i.test(url)) return;
    const type = res.headers()['content-type'] || '';
    if (!type.includes('json')) return;
    try {
      const body = await res.json();
      fangetKald.push({ url, status: res.status(), body });
    } catch {}
  };
  shopPage.on('response', lytter);

  await variantLink.click();
  await shopPage.waitForTimeout(2500);
  shopPage.off('response', lytter);

  const udvidetData = await uddragShopData(shopPage);

  return { ok: true, produktNavn, index, alleProdukter, fangetKald, ...udvidetData };
}

// Fanger ALLE JSON-kald der sker mens selve produktlisten loader (før noget klik på
// "Varianter") — til at undersøge om mærke/pris/bilspecifikt-match allerede er i det
// kald der henter produktlisten, så vi kan undgå at klikke os igennem hver variant
async function hentProduktKald(configFile, caseId) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);

    const abnet = await aabnShopFraArbejdskort(page);
    if (!abnet.ok) return abnet;
    const { shopPage, popup } = abnet;

    const fangetKald = [];
    const lytter = async (res) => {
      const url = res.url();
      if (!/ftz\.dk/i.test(url)) return;
      const type = res.headers()['content-type'] || '';
      if (!type.includes('json')) return;
      try {
        const body = await res.json();
        fangetKald.push({ url, status: res.status(), body });
      } catch {}
    };
    shopPage.on('response', lytter);

    const fejl = await klikGennemKategorier(shopPage, ['Filtre', 'Alle varer (Filtre)']);
    shopPage.off('response', lytter);

    if (fejl) {
      if (!popup) await gotoWorksheet(page, caseId).catch(() => {});
      return { ...fejl, fangetKald };
    }

    if (!popup) await gotoWorksheet(page, caseId).catch(() => {});

    return { ok: true, caseId, fangetKald };
  });
}

// Fast pictogram/group-id for "Filtre" → "Alle varer (Filtre)", set i tidligere opfangede kald.
// Undersøges her for om de er konstante nok til at vi kan ramme BFF-endpointet direkte uden at
// klikke os igennem "Filtre" og "Alle varer (Filtre)" først.
const FILTRE_PICTOGRAM_ID = '7948d160-5cb5-4c99-a032-d9adbbdd0ee9';
const FILTRE_GROUP_ALIAS  = 'Ny_Alt_Filtre';

// Debug: undersøger om vi kan springe klikkene på "Filtre"/"Alle varer (Filtre)" over, ved at
// 1) læse bilens parametre direkte fra shop-URL'en (sat allerede når SSO'en åbner shoppen) og
// 2) navigere direkte til BFF-produktliste-endpointet med dem, uden nogen kategori-klik
async function testDirekteApiKald(configFile, caseId) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);

    // Fanger Authorization-headeren fra det FØRSTE bff.ftz.dk-kald shoppens SPA selv laver, når
    // popuppen oprettes — dvs. uden at vi klikker på noget som helst i shoppen. Registreres FØR
    // aabnShopFraArbejdskort, så vi er klar inden popuppen overhovedet begynder at navigere.
    let fangetToken = null;
    let fangetAuthUrl = null;
    const onNewPage = (nyPage) => {
      nyPage.on('request', (req) => {
        if (fangetToken) return;
        const url = req.url();
        if (!/bff\.ftz\.dk/i.test(url)) return;
        const auth = req.headers()['authorization'];
        if (auth) {
          fangetToken = auth;
          fangetAuthUrl = url;
        }
      });
    };
    page.context().on('page', onNewPage);

    const abnet = await aabnShopFraArbejdskort(page);
    page.context().off('page', onNewPage);
    if (!abnet.ok) return abnet;
    const { shopPage, popup } = abnet;

    const shopUrl = shopPage.url();
    const shopParams = new URL(shopUrl).searchParams;

    const apiParams = new URLSearchParams({
      locale: 'da-dk',
      licensePlate: shopParams.get('licensePlate') || '',
      vin: shopParams.get('vin') || '',
      carModelTypeId: shopParams.get('carModelTypeId') || '',
      vehicleClass: '1',
      usePrefilling: 'false',
      catalogType: '0',
      includeExpertProducts: 'false',
      enrichOeMatch: 'true',
      oeMatchFilter: 'true',
      pageSize: '30',
    });
    const apiUrl = `https://bff.ftz.dk/products/api/ProductList/pictograms/${FILTRE_PICTOGRAM_ID}/groups/${FILTRE_GROUP_ALIAS}/2?${apiParams.toString()}`;

    let direkteResultat = null;
    try {
      const svar = await shopPage.request.get(apiUrl, {
        headers: {
          Accept: 'application/json',
          ...(fangetToken ? { Authorization: fangetToken } : {}),
        },
      });
      const status = svar.status();
      const body = await svar.json().catch(() => null);
      direkteResultat = { status, antalItems: Array.isArray(body?.items) ? body.items.length : null, body };
    } catch (err) {
      direkteResultat = { fejl: err.message };
    }

    if (!popup) await gotoWorksheet(page, caseId).catch(() => {});

    return {
      ok: true, caseId, shopUrl, apiUrl,
      fangetToken: fangetToken ? `${fangetToken.slice(0, 20)}...` : null,
      fangetAuthUrl,
      direkteResultat,
    };
  });
}

// Henter struktureret mærke/pris/bilspecifikt-match-data for ALLE filterprodukter på en sag i
// ét hug, ved at lytte efter de to BFF-kald der allerede sker når kategorisiden loader (se
// hentProduktKald ovenfor) — i stedet for at skulle klikke "Varianter" igennem hvert produkt
// for sig (hentFilterVarianter/hentFilterVarianterIntern), hvilket er langsommere og giver
// mindre data (ingen mærke/bilspecifikt-match).
async function hentFilterVariantData(configFile, caseId) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);
    const resultat = await hentFilterProdukterIntern(page, caseId);
    if (!resultat.ok) return { ...resultat, caseId };
    return { ok: true, caseId, produkter: resultat.produkter };
  });
}

async function hentFilterVarianter(configFile, caseId, produktNavn) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);

    const abnet = await aabnShopFraArbejdskort(page);
    if (!abnet.ok) return abnet;
    const { shopPage, popup } = abnet;

    const fejl = await klikGennemKategorier(shopPage, ['Filtre', 'Alle varer (Filtre)']);
    if (fejl) {
      if (!popup) await gotoWorksheet(page, caseId).catch(() => {});
      return fejl;
    }

    const resultat = await hentFilterVarianterIntern(shopPage, produktNavn);

    if (!popup) await gotoWorksheet(page, caseId).catch(() => {});

    return { ok: true, caseId, ...resultat };
  });
}

// Henter alle sager for en dag (idag/naeste) og slår reservedelskatalog op for hver af dem
// Bygger listen af unikke sager (med CaseId) ud fra plannerens rå respons
function byggSagerFraCapture(capture) {
  const sagerMap = new Map();
  for (const employee of capture.response) {
    for (const appt of (employee.PlannerCalendarAppointments || [])) {
      if (!appt.CaseId || appt.CaseId < 0) continue;
      if (sagerMap.has(appt.CaseId)) continue;
      sagerMap.set(appt.CaseId, {
        caseId: appt.CaseId,
        customerName: appt.CustomerName || '',
        carReg: appt.CarRegNo || '',
        beskrivelse: [appt.Title, appt.Comments, appt.PrivateComments].filter(Boolean).join(' — '),
      });
    }
  }
  return [...sagerMap.values()];
}

// Viser hvilke sager reservedele-søgningen vil tjekke igennem (og hvilke den springer over),
// uden at åbne shoppen for nogen af dem — til at verificere filtreringen hurtigt
async function hentReservedeleOversigt(configFile, dag) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    const { capture, dateLabel } = await hentDagensRaaData(page, dag);
    if (!capture?.response) {
      return { ok: false, error: 'Kunne ikke hente plannerdata via API' };
    }

    const sager = byggSagerFraCapture(capture).map(sag => ({
      ...sag,
      relevant: erFilterRelevant(sag.beskrivelse),
    }));

    return { ok: true, dateLabel, sager };
  });
}

async function hentReservedele(configFile, dag) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    const { capture, dateLabel } = await hentDagensRaaData(page, dag);
    if (!capture?.response) {
      return { ok: false, error: 'Kunne ikke hente plannerdata via API' };
    }

    const sager = byggSagerFraCapture(capture);

    reservedeleProgress = { current: 0, total: sager.length, active: true };
    const resultater = [];
    for (const sag of sager) {
      reservedeleProgress.current++;
      const filterRelevant = erFilterRelevant(sag.beskrivelse);
      const bremseRelevant = erBremseRelevant(sag.beskrivelse);

      let filter;
      if (!filterRelevant && !bremseRelevant) {
        filter = { ok: true, caseId: sag.caseId, beskrivelse: sag.beskrivelse, anbefalet: [], sprunget: true };
      } else {
        await gotoWorksheet(page, sag.caseId);

        const anbefalet = [];
        let fejl = null;
        if (filterRelevant) {
          const filterResultat = await hentFilterAnbefalingIntern(page, sag.caseId, sag.beskrivelse);
          if (!filterResultat.ok) fejl = filterResultat;
          else anbefalet.push(...filterResultat.anbefalet);
        }
        if (bremseRelevant) {
          const bremseResultat = await hentBremseAnbefalingIntern(page, sag.caseId, sag.beskrivelse);
          if (!bremseResultat.ok) fejl = fejl || bremseResultat;
          else anbefalet.push(...bremseResultat.anbefalet);
        }

        filter = fejl
          ? { ...fejl, caseId: sag.caseId, beskrivelse: sag.beskrivelse }
          : { ok: true, caseId: sag.caseId, beskrivelse: sag.beskrivelse, anbefalet };
      }
      resultater.push({ ...sag, filter });
    }
    reservedeleProgress.active = false;

    await page.goto(PLANNER_URL, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});

    return { ok: true, dateLabel, sager: resultater };
  });
}

function getProgress() {
  return progress;
}

function getReservedeleProgress() {
  return reservedeleProgress;
}

// Lukker automations-browseren helt ned, så der ikke ligger processer tilbage i baggrunden
async function closeSession() {
  if (ctx) await ctx.close().catch(() => {});
  ctx = null;
  page = null;
  initPromise = null;
}

module.exports = {
  ensureBrowserInstalled, initSession, hentListe, hentSagDetaljer,
  hentShopSide, hentReservedelskatalog, hentReservedele, hentShopKategori,
  hentFilterAnbefaling, hentBremseAnbefalingIntern, hentReservedeleOversigt, hentFilterVarianter, hentProduktKald,
  hentFilterVariantData, testDirekteApiKald,
  getProgress, getReservedeleProgress, closeSession,
};
