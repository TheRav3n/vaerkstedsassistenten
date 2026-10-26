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
// Falck-hjulskift (vejhjælp) er ikke et rigtigt værksteds-hjulskift og skal aldrig fanges
const FALCK_RE = /falck/i;

let ctx = null;
let page = null;
let initPromise = null;
let queue = Promise.resolve();
let progress = { current: 0, total: 0, active: false };
let reservedeleProgress = { current: 0, total: 0, active: false };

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

// Minimerer automations-browseren, så kun dashboardet er synligt
async function minimizeWindow(page) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
  } catch {}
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
      await minimizeWindow(p);
      page = p;
      return page;
    })();
  }
  return initPromise;
}

// Navigerer til et arbejdskort. Reload sikrer at HELE siden (kunde/bil, E-handel-knapper osv.)
// henter det rigtige sags-data — ren goto kan efterlade dele af siden med forrige sags indhold.
async function gotoWorksheet(page, caseId) {
  await page.goto(WORKSHEET_BASE + caseId, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('.icon-car-tire', { timeout: 5000 }).catch(() => {});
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
        if (FALCK_RE.test(tekst)) continue;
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
      const fundet = await page.waitForSelector('.icon-car-tire', { timeout: 1200 }).then(() => true).catch(() => false);
      if (fundet) await page.waitForTimeout(300);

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
async function aabnShopFraArbejdskort(page) {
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

  const popupPromise = page.context().waitForEvent('page', { timeout: 10000 }).catch(() => null);
  await knap.click();
  const popup = await popupPromise;
  const shopPage = popup || page;

  await shopPage.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  await shopPage.waitForTimeout(3000);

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

  if (popup) await popup.close().catch(() => {});
  else await gotoWorksheet(page, caseId).catch(() => {});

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
      if (popup) await popup.close().catch(() => {});
      else await gotoWorksheet(page, caseId).catch(() => {});
      return fejl;
    }

    const data = await uddragShopData(shopPage);

    if (popup) await popup.close().catch(() => {});
    else await gotoWorksheet(page, caseId).catch(() => {});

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

// Matcher en arbejdskort-beskrivelse mod kendte filterkategorier og finder det første
// matchende produkt pr. kategori (springer "Lifetime"-filtre over, de skal ikke skiftes)
function matchFilterAnbefalinger(beskrivelse, produktNavne) {
  const tekst = (beskrivelse || '').toLowerCase();
  const servicePlan = /service|eftersyn|serviceplan/.test(tekst);
  // Fanger "olieskift", "olie skift" og "skift af olie" uanset ordrækkefølge
  const olieskift = /olie/.test(tekst) && /skift/.test(tekst);
  const luft = /luftfilter/.test(tekst);
  const kabine = /pollen|kabinefilter|støvfilter|allergi/.test(tekst);

  const kategorier = [];
  if (servicePlan || olieskift) kategorier.push('oliefilter');
  if (servicePlan || luft) kategorier.push('luftfilter');
  if (servicePlan || kabine) kategorier.push('kabinefilter');

  const anbefalet = [];
  for (const kategori of kategorier) {
    const fundet = produktNavne.find(navn => {
      const n = navn.toLowerCase();
      return n.includes(kategori) && !n.includes('lifetime');
    });
    if (fundet) anbefalet.push(fundet);
  }
  return anbefalet;
}

// Afgør om en arbejdskort-beskrivelse overhovedet nævner noget filter-relateret — bruges til
// at springe shop-opslaget helt over for sager hvor det ikke er relevant (sparer tid/klik)
function erFilterRelevant(beskrivelse) {
  // "Webshop service tid" er bare en generisk bookingtype-label, ikke en beskrivelse af det
  // reelle arbejde — den skal ikke i sig selv udløse "service"-match
  const tekst = (beskrivelse || '').toLowerCase().replace(/webshop\s*service\s*tid/g, '');
  // Forsikringsskader skal aldrig udløse filteranbefalinger, uanset andre ord i beskrivelsen
  if (/forsikring|skade|kasko/.test(tekst)) return false;
  const olieskift = /olie/.test(tekst) && /skift/.test(tekst);
  return olieskift || /service|eftersyn|serviceplan|luftfilter|pollen|kabinefilter|støvfilter|allergi/.test(tekst);
}

// Henter filterlisten for en sag (page skal allerede stå på det rigtige arbejdskort) og matcher
// den mod sagens beskrivelse — giver et konkret forslag til hvilke filtre der skal bestilles.
async function hentFilterAnbefalingIntern(page, caseId, beskrivelse) {
  if (!erFilterRelevant(beskrivelse)) {
    return { ok: true, caseId, beskrivelse, alleProdukter: [], anbefalet: [], sprunget: true };
  }

  const abnet = await aabnShopFraArbejdskort(page);
  if (!abnet.ok) return abnet;
  const { shopPage, popup } = abnet;

  const fejl = await klikGennemKategorier(shopPage, ['Filtre', 'Alle varer (Filtre)']);
  if (fejl) {
    if (popup) await popup.close().catch(() => {});
    else await gotoWorksheet(page, caseId).catch(() => {});
    return fejl;
  }

  const data = await uddragShopData(shopPage);

  if (popup) await popup.close().catch(() => {});
  else await gotoWorksheet(page, caseId).catch(() => {});

  const alleProdukter = udtraekProduktNavne(data.headings);
  const anbefalet = matchFilterAnbefalinger(beskrivelse, alleProdukter);

  return { ok: true, caseId, beskrivelse, alleProdukter, anbefalet };
}

async function hentFilterAnbefaling(configFile, caseId, beskrivelse) {
  return runExclusive(async () => {
    const page = await initSession(configFile);
    await gotoWorksheet(page, caseId);
    return hentFilterAnbefalingIntern(page, caseId, beskrivelse);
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
      if (popup) await popup.close().catch(() => {});
      else await gotoWorksheet(page, caseId).catch(() => {});
      return { ...fejl, fangetKald };
    }

    if (popup) await popup.close().catch(() => {});
    else await gotoWorksheet(page, caseId).catch(() => {});

    return { ok: true, caseId, fangetKald };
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

    const abnet = await aabnShopFraArbejdskort(page);
    if (!abnet.ok) return abnet;
    const { shopPage, popup } = abnet;

    let produktListeSvar = null;
    let prisSvar = null;
    const lytter = async (res) => {
      const url = res.url();
      if (!/ftz\.dk/i.test(url)) return;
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

    const fejl = await klikGennemKategorier(shopPage, ['Filtre', 'Alle varer (Filtre)']);
    shopPage.off('response', lytter);

    if (fejl) {
      if (popup) await popup.close().catch(() => {});
      else await gotoWorksheet(page, caseId).catch(() => {});
      return fejl;
    }

    if (popup) await popup.close().catch(() => {});
    else await gotoWorksheet(page, caseId).catch(() => {});

    if (!produktListeSvar || !Array.isArray(produktListeSvar.items)) {
      return { ok: false, error: 'Fandt ikke produktliste-kaldet (ProductList) mens kategorisiden loadede' };
    }

    const priser = (prisSvar && typeof prisSvar === 'object') ? prisSvar : {};

    const produkter = produktListeSvar.items.map(item => {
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
        };
      });
      return {
        navn: item.title,
        kategori: item.category?.name || '',
        varianter,
        _debugOeMatchData: item.oeMatchData,
      };
    });

    return { ok: true, caseId, produkter };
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
      if (popup) await popup.close().catch(() => {});
      else await gotoWorksheet(page, caseId).catch(() => {});
      return fejl;
    }

    const resultat = await hentFilterVarianterIntern(shopPage, produktNavn);

    if (popup) await popup.close().catch(() => {});
    else await gotoWorksheet(page, caseId).catch(() => {});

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
      let filter;
      if (!erFilterRelevant(sag.beskrivelse)) {
        filter = { ok: true, caseId: sag.caseId, beskrivelse: sag.beskrivelse, alleProdukter: [], anbefalet: [], sprunget: true };
      } else {
        await gotoWorksheet(page, sag.caseId);
        filter = await hentFilterAnbefalingIntern(page, sag.caseId, sag.beskrivelse);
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
  hentFilterAnbefaling, hentReservedeleOversigt, hentFilterVarianter, hentProduktKald,
  hentFilterVariantData,
  getProgress, getReservedeleProgress, closeSession,
};
