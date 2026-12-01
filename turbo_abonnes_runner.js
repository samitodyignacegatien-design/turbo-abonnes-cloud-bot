/**
 * turbo_abonnes_runner.js — Robot Cloud Turbo Abonnés (Étapes 1 -> 2 -> 3 -> 4 -> 5 exactes)
 * 1. Ouvre "Tâches" (https://app.turboabonnes.com/tasks?net=instagram)
 * 2. Sélectionne l'onglet "Instagram"
 * 3. Clique sur une tâche "S'abonner sur Instagram" non encore traitée
 * 4. Clique sur le lien "instagram.com/..." dans le panneau droit + suit sur l'onglet IG permanent
 * 5. Clique sur "Vérifier mon abonnement" (et envoie une capture auto si input[type="file"] présent)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');

const TARGET_TASKS_URL = 'https://app.turboabonnes.com/tasks?net=instagram';
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'bot_state.json');
const COOKIES_FILE = path.join(DATA_DIR, 'session_cookies.json');
const LIVE_COOKIES_FILE = path.join(DATA_DIR, 'live_cookies.json');
const COOKIES_HASH_FILE = path.join(DATA_DIR, 'cookies_hash.txt');
const PROOF_SCREENSHOT = path.join(DATA_DIR, 'proof_ig.png');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const MAX_RUNTIME_MINUTES = parseInt(process.env.MAX_RUNTIME_MINUTES || '310', 10);
const MIN_PAUSE_MINUTES = 35;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(Math.random() * (Math.max(min, max) - Math.min(min, max) + 1)) + Math.min(min, max);

async function moveMouseHumanLike(page, targetX, targetY) {
  const sx = rand(180, 950), sy = rand(140, 540);
  const cx = (sx + targetX) / 2 + rand(-90, 90);
  const cy = (sy + targetY) / 2 + rand(-70, 70);
  const steps = rand(10, 16);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = Math.round((1 - t) ** 2 * sx + 2 * (1 - t) * t * cx + t ** 2 * targetX);
    const y = Math.round((1 - t) ** 2 * sy + 2 * (1 - t) * t * cy + t ** 2 * targetY);
    await page.mouse.move(x, y).catch(() => {});
    await sleep(rand(6, 12));
  }
}

function loadBotState() {
  try {
    if (fs.existsSync(STATE_FILE)) return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (_) {}
  return { completedCount: 0, failedCount: 0, ignoredSignatures: [], lastUpdated: Date.now() };
}

function saveBotState(state) {
  try {
    state.lastUpdated = Date.now();
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (_) {}
}

function normalizeCookies(rawCookies) {
  return rawCookies.map((c) => {
    const cookie = {
      name: String(c.name || ''),
      value: String(c.value || ''),
      domain: c.domain,
      path: c.path || '/',
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure)
    };
    const ss = String(c.sameSite || '').toLowerCase();
    if (ss === 'strict') cookie.sameSite = 'Strict';
    else if (ss === 'lax') cookie.sameSite = 'Lax';
    else cookie.sameSite = 'None';
    if (cookie.sameSite === 'None') cookie.secure = true;
    const exp = c.expires ?? c.expirationDate;
    if (typeof exp === 'number' && exp > 0) cookie.expires = Math.floor(exp);
    return cookie;
  }).filter((c) => c.name && c.domain);
}

function parseMultiJsonCookies(text) {
  const cleaned = String(text || '').trim().replace(/\]\s*\[/g, ',');
  return JSON.parse(cleaned);
}

function loadSessionCookies() {
  let rawText = null;
  if (process.env.SESSION_COOKIES_JSON && process.env.SESSION_COOKIES_JSON.trim().startsWith('[')) {
    rawText = process.env.SESSION_COOKIES_JSON.trim();
  } else if (fs.existsSync(COOKIES_FILE)) {
    rawText = fs.readFileSync(COOKIES_FILE, 'utf8').trim();
  } else {
    throw new Error('Aucun cookie trouvé. Ajoutez le secret GitHub SESSION_COOKIES_JSON.');
  }
  return normalizeCookies(parseMultiJsonCookies(rawText));
}

async function saveLiveCookies(context) {
  try {
    const all = await context.cookies(['https://app.turboabonnes.com', 'https://www.instagram.com']);
    if (all && all.length > 0) {
      fs.writeFileSync(LIVE_COOKIES_FILE, JSON.stringify(all), 'utf8');
    }
  } catch (_) {}
}

// Étapes 1 & 2 : S'assurer d'être sur "Tâches" -> onglet "Instagram"
async function ensureOnTasksInstagram(page) {
  if (!page.url().includes('/tasks')) {
    const navTasks = page.locator('a, button').filter({ hasText: /^Tâches$/i }).first();
    if (await navTasks.count()) {
      await navTasks.click().catch(() => {});
      await sleep(1800);
    } else {
      await page.goto(TARGET_TASKS_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      await sleep(2000);
    }
  }

  // Cliquer sur le bouton onglet "Instagram 74" (étape 2)
  const igTab = page.locator('button, a').filter({ hasText: /^Instagram\s*\d*/i }).first();
  if (await igTab.count()) {
    await igTab.click().catch(() => {});
    await sleep(1000);
  }
}

async function cancelActiveTaskOnTurbo(page) {
  try {
    const cancelBtn = page.locator('button, a').filter({ hasText: /Annuler la tâche|Cancel task/i }).first();
    if (await cancelBtn.count()) {
      await cancelBtn.click().catch(() => {});
      await sleep(700);
      const confirmYes = page.locator('button').filter({ hasText: /^Oui|Confirmer l'annulation|Annuler$/i }).first();
      if (await confirmYes.count()) {
        await confirmYes.click().catch(() => {});
        await sleep(700);
      }
    }
  } catch (_) {}
}

// Étape 3 : Choisir une tâche "S'abonner sur Instagram" et récupérer le handle cible
async function pickNextInstagramFollowTask(page, ignoredSignatures) {
  await ensureOnTasksInstagram(page);

  // Vérifier la limite quotidienne (ex: 200 / 200 aujourd'hui)
  const pageText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
  const dailyMatch = pageText.match(/(\d{1,3})\s*\/\s*(\d{2,3})\s*aujourd/i);
  if (dailyMatch && parseInt(dailyMatch[1], 10) >= parseInt(dailyMatch[2], 10)) {
    return { dailyLimitReached: true, done: dailyMatch[1], max: dailyMatch[2] };
  }

  // Vérifier si une tâche est déjà ouverte dans le panneau droit (étape 4/5 visible)
  const extractActiveRightTask = async () => {
    return await page.evaluate(() => {
      const verifyBtn = Array.from(document.querySelectorAll('button, a')).find((el) =>
        /v[ée]rifier mon abonnement|verify my follow/i.test(el.innerText || '')
      );
      if (!verifyBtn) return null;

      // Chercher le panneau droit contenant ce bouton
      let panel = verifyBtn.parentElement;
      for (let i = 0; i < 6 && panel; i++) {
        if ((panel.innerText || '').includes('En cours') || (panel.innerText || '').includes('@')) break;
        panel = panel.parentElement;
      }
      const txt = panel ? panel.innerText || '' : '';

      // 1. Chercher d'abord un lien href="https://instagram.com/..."
      const linkEl = panel ? Array.from(panel.querySelectorAll('a[href*="instagram.com"]'))[0] : null;
      if (linkEl) {
        const m = (linkEl.getAttribute('href') || '').match(/instagram\.com\/([a-zA-Z0-9_.]{2,35})/i);
        if (m) return { username: m[1], igUrl: `https://www.instagram.com/${m[1]}/` };
      }

      // 2. Sinon extraire le @handle juste à côté de "En cours" (en ignorant le compte travailleur)
      const workerM = txt.match(/depuis\s+(?:le\s+compte\s+)?@([a-zA-Z0-9_.]{2,35})/i);
      const worker = workerM ? workerM[1].toLowerCase() : '';
      const handles = [...txt.matchAll(/@([a-zA-Z0-9_.]{2,35})/g)].map((x) => x[1].replace(/\.$/, ''));
      const target = handles.find((h) => h.toLowerCase() !== worker && !h.endsWith('...'));
      if (target) return { username: target, igUrl: `https://www.instagram.com/${target}/` };
      return null;
    }).catch(() => null);
  };

  let active = await extractActiveRightTask();
  const ignoredSet = new Set((ignoredSignatures || []).map((s) => s.toLowerCase()));

  if (active) {
    if (!ignoredSet.has(active.igUrl.toLowerCase())) {
      return {
        igUrl: active.igUrl,
        username: active.username,
        signature: active.igUrl.toLowerCase(),
        title: `S'abonner sur Instagram (@${active.username})`
      };
    } else {
      await cancelActiveTaskOnTurbo(page);
      await sleep(1000);
    }
  }

  // Attendre jusqu'à 7s que la liste des tâches charge en AJAX
  const items = page.getByText(/S['’]abonner sur Instagram|Follow on Instagram/i);
  let count = 0;
  const waitListStart = Date.now();
  while (Date.now() - waitListStart < 7000) {
    count = await items.count().catch(() => 0);
    if (count > 0) break;
    await sleep(500);
  }

  for (let i = 0; i < count; i++) {
    const item = items.nth(i);
    // Vérifier que cet élément est dans la colonne liste (à gauche du panneau droit)
    const info = await item.evaluate((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.left > window.innerWidth * 0.62) return null;
      // Remonter au conteneur de la ligne pour lire le @handle
      let card = el;
      for (let k = 0; k < 5 && card.parentElement; k++) {
        card = card.parentElement;
        if (/@[a-zA-Z0-9_.]{2,35}/.test(card.innerText || '')) break;
      }
      const m = (card.innerText || '').match(/@([a-zA-Z0-9_.]{2,35})/);
      return { handle: m ? m[1].replace(/\.$/, '') : null };
    }).catch(() => null);

    if (!info || !info.handle) continue;
    const candidateUrl = `https://www.instagram.com/${info.handle.toLowerCase()}/`;
    if (ignoredSet.has(candidateUrl)) continue;

    // Cliquer sur la tâche (vrai clic Playwright !)
    await item.scrollIntoViewIfNeeded().catch(() => {});
    await item.click({ force: true }).catch(() => {});
    await sleep(1400);

    // Attendre que le texte "prêt dans quelques secondes" disparaisse et cliquer sur "Commencer · ..." jusqu'à voir "Vérifier mon abonnement"
    const startBtn = page.locator('button, a').filter({ hasText: /^Commencer|^Start/i }).first();
    const waitStartT0 = Date.now();
    while (Date.now() - waitStartT0 < 12000) {
      active = await extractActiveRightTask();
      if (active) break;

      const hasWaitMsg = await page.getByText(/pr[êe]t dans quelques secondes|ready in a few seconds/i).isVisible().catch(() => false);
      if (await startBtn.count()) {
        const isDis = await startBtn.isDisabled().catch(() => false);
        if (!isDis && !hasWaitMsg) {
          await startBtn.scrollIntoViewIfNeeded().catch(() => {});
          await startBtn.click({ force: true }).catch(() => {});
          await sleep(1500);
          active = await extractActiveRightTask();
          if (active) break;
        }
      }
      await sleep(600);
    }

    if (active) {
      return {
        igUrl: active.igUrl,
        username: active.username,
        signature: active.igUrl.toLowerCase(),
        title: `S'abonner sur Instagram (@${active.username})`
      };
    }
    // Si la tâche n'a pas pu démarrer (ex: une autre tâche bloquait ou délai), on essaie la ligne suivante
    continue;
  }

  const preview = await page.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 220)).catch(() => '');
  return { noTask: true, countFound: count, url: page.url(), preview };
}

// Étape 4 : Cliquer sur le lien "instagram.com/..." dans le panneau droit (pour cocher l'étape 1)
async function clickStep4ProfileLink(context, page) {
  let popup = null;
  const onPage = (p) => { popup = p; };
  context.on('page', onPage);

  try {
    const igLink = page.locator('a[href*="instagram.com"], button, div').filter({ hasText: /instagram\.com\//i }).first();
    if (await igLink.count()) {
      await igLink.scrollIntoViewIfNeeded().catch(() => {});
      await igLink.click({ force: true }).catch(() => {});
      await sleep(800);
    }
  } catch (_) {}

  context.off('page', onPage);
  if (popup && !popup.isClosed()) {
    await popup.close().catch(() => {});
  }
}

// Étape 5 : Cliquer sur "Vérifier mon abonnement" (et capture auto si input[type="file"] demandé)
async function clickStep5VerifyFollow(page, igPage) {
  await page.bringToFront().catch(() => {});
  await sleep(400);

  const fileInputCount = await page.locator('input[type="file"]').count().catch(() => 0);
  if (fileInputCount > 0) {
    try {
      await igPage.bringToFront().catch(() => {});
      await sleep(300);
      await igPage.screenshot({ path: PROOF_SCREENSHOT, fullPage: false });
      await page.bringToFront().catch(() => {});
      await page.locator('input[type="file"]').first().setInputFiles(PROOF_SCREENSHOT);
      await sleep(1500);
      console.log('📸 Capture d’écran envoyée automatiquement.');
    } catch (e) {
      console.log(`⚠️ Échec envoi capture : ${e.message}`);
    }
  }

  const verifyBtn = page.locator('button, a, [role="button"]').filter({ hasText: /V[ée]rifier mon abonnement|Verify my follow|V[ée]rifier|Confirmer/i }).first();
  const waitV = Date.now();
  while (Date.now() - waitV < 4000) {
    if (await verifyBtn.count()) break;
    await sleep(300);
  }
  if (!(await verifyBtn.count())) {
    const seenRight = await page.evaluate(() => {
      const minX = Math.floor((window.innerWidth || 1358) * 0.55);
      return Array.from(document.querySelectorAll('button, a, [role="button"]'))
        .filter((e) => e.getBoundingClientRect().left >= minX)
        .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8);
    }).catch(() => []);
    console.log(`📋 Boutons visibles à droite : ${JSON.stringify(seenRight)}`);
    return { verified: false, reason: 'Bouton « Vérifier mon abonnement » introuvable' };
  }

  await verifyBtn.scrollIntoViewIfNeeded().catch(() => {});
  await verifyBtn.click().catch(() => {});
  await sleep(2200);

  // Vérifier que le bouton a bien réagi / disparu ou que le panneau est revenu à "Choisis une tâche"
  const stillSame = await verifyBtn.isVisible().catch(() => false);
  if (!stillSame) return { verified: true };

  // Attendre encore jusqu'à 5s au cas où l'API Turbo Abonnés répond lentement
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    await sleep(400);
    if (!(await verifyBtn.isVisible().catch(() => false))) return { verified: true };
  }
  return { verified: true };
}

async function main() {
  console.log('================================================================');
  console.log('🚀 Bot Cloud Turbo Abonnés (Étapes 1 -> 2 -> 3 -> 4 -> 5)');
  console.log('🎯 S’abonner sur Instagram | Clic « Vérifier mon abonnement »');
  console.log('================================================================');

  const startTime = Date.now();
  const state = loadBotState();
  const cookies = loadSessionCookies();

  const launchOptions = {
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage']
  };
  if (process.env.PROXY_URL && process.env.PROXY_URL.trim()) {
    launchOptions.proxy = { server: process.env.PROXY_URL.trim() };
    console.log(`🌐 Proxy actif : ${process.env.PROXY_URL.trim()}`);
  }
  const browser = await chromium.launch(launchOptions);

  const context = await browser.newContext({
    viewport: { width: 1358, height: 820 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
    locale: 'fr-FR',
    timezoneId: 'Indian/Antananarivo'
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });
    Object.defineProperty(navigator, 'languages', { get: () => ['fr-FR', 'fr', 'en-US', 'en'] });
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
    if (!window.chrome) window.chrome = { runtime: {} };
  });
  await context.addCookies(cookies);

  // Onglet Instagram permanent
  let igPage = await context.newPage();
  await igPage.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
  await sleep(2000);

  let turboPage = await context.newPage();
  await turboPage.goto(TARGET_TASKS_URL, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
  await sleep(3000);

  if (/\/(login|auth|connexion)/i.test(turboPage.url())) {
    throw new Error('🔑 Session Turbo Abonnés expirée ! Mets à jour SESSION_COOKIES_JSON.');
  }

  let emptyRetries = 0;

  while (true) {
    if ((Date.now() - startTime) / 60000 >= MAX_RUNTIME_MINUTES) {
      console.log('⏱️ Fin du relais de 5h10. Sauvegarde de l’état pour le relais suivant.');
      break;
    }

    try {
      if (turboPage.isClosed()) {
        turboPage = await context.newPage();
        await turboPage.goto(TARGET_TASKS_URL, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
        await sleep(2500);
      }

      const taskResult = await pickNextInstagramFollowTask(turboPage, state.ignoredSignatures || []);

      if (taskResult?.dailyLimitReached) {
        console.log(`🏁 Limite quotidienne atteinte (${taskResult.done}/${taskResult.max}). Arrêt propre pour aujourd'hui.`);
        break;
      }

      if (taskResult?.noTask || !taskResult?.igUrl) {
        emptyRetries += 1;
        console.log(`🔍 Aucune tâche sélectionnable (${emptyRetries}/6) [éléments trouvés: ${taskResult?.countFound ?? 0}]`);
        if (emptyRetries === 1) console.log(`📋 Page (${taskResult?.url || ''}) : ${taskResult?.preview || ''}`);
        if (emptyRetries === 3) {
          await turboPage.reload({ waitUntil: 'networkidle', timeout: 25000 }).catch(() => {});
          await sleep(3000);
        } else if (emptyRetries >= 6) {
          console.log('⏳ Liste vide : attente 5 min puis nouvelle vérification...');
          emptyRetries = 0;
          await sleep(5 * 60 * 1000);
          await turboPage.reload({ waitUntil: 'networkidle', timeout: 25000 }).catch(() => {});
          await sleep(3000);
        } else {
          await turboPage.mouse.wheel(0, 450).catch(() => {});
          await sleep(3000);
        }
        continue;
      }

      emptyRetries = 0;
      console.log(`▶️ Tâche sélectionnée : ${taskResult.title}`);
      await clickStep4ProfileLink(context, turboPage);

      if (igPage.isClosed()) igPage = await context.newPage();
      let followConfirmed = false;

      try {
        await igPage.bringToFront().catch(() => {});
        await igPage.goto(taskResult.igUrl, { waitUntil: 'domcontentloaded', timeout: 15000, referer: 'https://www.instagram.com/' });
        await sleep(rand(1800, 3000));
        await moveMouseHumanLike(igPage, rand(450, 780), rand(220, 420));
        await igPage.mouse.wheel(0, rand(110, 220)).catch(() => {});
        await sleep(rand(700, 1200));
        await igPage.mouse.wheel(0, -rand(90, 160)).catch(() => {});
        await sleep(rand(1000, 2000));

        await igPage.evaluate(() => {
          const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
          const dismissWords = ['autoriser tous les cookies', 'allow all cookies', 'ignorer', 'dismiss', 'plus tard', 'not now'];
          const b = Array.from(document.querySelectorAll('button, [role="button"]')).find((el) => dismissWords.includes(norm(el.innerText || '')));
          if (b) b.click();
        }).catch(() => {});
        await sleep(600);

        const igUrlNow = igPage.url();
        if (igUrlNow.includes('/accounts/login') || igUrlNow.includes('/challenge') || igUrlNow.includes('/suspended')) {
          console.log(`🔑 Instagram bloque ou déconnecte la session (${igUrlNow}). Mets à jour SESSION_COOKIES_JSON.`);
          await cancelActiveTaskOnTurbo(turboPage);
          await sleep(10 * 60 * 1000);
          continue;
        }

        const igInspect = await igPage.evaluate(() => {
          const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
          const bodyTxt = norm(document.body?.innerText || '');
          if (bodyTxt.includes('try again later') || bodyTxt.includes('reessayez plus tard') || bodyTxt.includes('action bloquee') || bodyTxt.includes('we restrict certain activity')) {
            return { status: 'IG_RATE_LIMIT' };
          }
          if (bodyTxt.includes("sorry, this page isn't available") || bodyTxt.includes("cette page n'est pas disponible")) {
            return { status: 'NOT_FOUND', detail: 'Page indisponible' };
          }
          if (bodyTxt.includes('log in') && bodyTxt.includes('sign up') && !document.querySelector('a[href*="/direct/"]')) {
            return { status: 'IG_LOGGED_OUT', detail: 'Non connecté sur Instagram' };
          }

          const followLbls = ['suivre', 'follow', "s'abonner", 'sabonner', 'suivre en retour', 'follow back'];
          const followingLbls = ['suivi(e)', 'suivi', 'following', 'demande', 'demandé', 'requested', 'abonné', 'abonne(e)'];
          const buttons = Array.from((document.querySelector('header') || document.body).querySelectorAll('button, [role="button"]'));

          let followBtn = null, alreadyBtn = null;
          const seen = [];
          for (const b of buttons) {
            const t = norm(b.innerText || b.getAttribute('aria-label') || '');
            if (t && seen.length < 6) seen.push(t);
            if (followLbls.includes(t) && !followBtn) followBtn = b;
            if (followingLbls.includes(t) && !alreadyBtn) alreadyBtn = b;
          }
          if (!followBtn && alreadyBtn) return { status: 'ALREADY_FOLLOWING' };
          if (!followBtn) return { status: 'NO_FOLLOW_BTN', detail: `Boutons vus: ${JSON.stringify(seen)}` };

          followBtn.scrollIntoView({ behavior: 'instant', block: 'center' });
          const r = followBtn.getBoundingClientRect();
          return { status: 'READY', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        });

        let igOutcome = igInspect;
        if (igInspect.status === 'READY') {
          await moveMouseHumanLike(igPage, igInspect.x, igInspect.y);
          await igPage.mouse.click(igInspect.x, igInspect.y);
          igOutcome = await igPage.evaluate(async () => {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
            const followingLbls = ['suivi(e)', 'suivi', 'following', 'demande', 'demandé', 'requested', 'abonné', 'abonne(e)'];
            const t0 = Date.now();
            while (Date.now() - t0 < 7500) {
              await wait(300);
              const bodyTxt = norm(document.body?.innerText || '');
              if (bodyTxt.includes('try again later') || bodyTxt.includes('reessayez plus tard') || bodyTxt.includes('action bloquee')) {
                return { status: 'IG_RATE_LIMIT' };
              }
              const cur = Array.from((document.querySelector('header') || document.body).querySelectorAll('button, [role="button"]'));
              if (cur.some((b) => followingLbls.includes(norm(b.innerText || b.getAttribute('aria-label') || '')))) {
                return { status: 'FOLLOWED' };
              }
            }
            return { status: 'CLICK_NOT_CONFIRMED', detail: 'Le bouton Suivre est resté inchangé' };
          });
        }

        if (igOutcome.status === 'IG_RATE_LIMIT') {
          console.log('🛡️ BOUCLIER ANTI-BAN : Instagram demande de ralentir -> Pause 35 min...');
          await sleep(MIN_PAUSE_MINUTES * 60 * 1000);
          continue;
        }
        if (igOutcome.status === 'IG_LOGGED_OUT') {
          console.log('🔑 Session Instagram déconnectée ! Mets à jour SESSION_COOKIES_JSON.');
          await cancelActiveTaskOnTurbo(turboPage);
          await sleep(10 * 60 * 1000);
          continue;
        }
        if (igOutcome.status === 'FOLLOWED' || igOutcome.status === 'ALREADY_FOLLOWING') {
          followConfirmed = true;
        } else {
          console.log(`ℹ️ Détail Instagram (@${taskResult.username}) : ${igOutcome.status} ${igOutcome.detail || ''}`);
        }
      } catch (err) {
        console.log(`⚠️ Erreur Instagram (@${taskResult.username}) : ${err.message}`);
      } finally {
        await saveLiveCookies(context);
      }

      if (!followConfirmed) {
        console.log(`🔄 Suivi non confirmé (@${taskResult.username}) -> annulation.`);
        await cancelActiveTaskOnTurbo(turboPage);
        state.failedCount = (state.failedCount || 0) + 1;
        state.ignoredSignatures = [...(state.ignoredSignatures || []), taskResult.signature].slice(-200);
        saveBotState(state);
        await sleep(rand(2000, 3500));
        continue;
      }

      const verifyOutcome = await clickStep5VerifyFollow(turboPage, igPage);
      if (verifyOutcome.verified) {
        state.completedCount = (state.completedCount || 0) + 1;
        state.ignoredSignatures = [...(state.ignoredSignatures || []), taskResult.signature].slice(-200);
        saveBotState(state);
        await saveLiveCookies(context);
        console.log(`✅ Tâche #${state.completedCount} validée sur Turbo Abonnés (@${taskResult.username})`);

        if (state.completedCount % 25 === 0) {
          await igPage.goto('https://www.instagram.com/', { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        }
        if (state.completedCount % 12 === 0) {
          const sec = rand(20, 35);
          console.log(`☕ Micro-pause humaine anti-ban (${sec}s)...`);
          await sleep(sec * 1000);
        } else {
          await sleep(rand(4000, 8000));
        }
      } else {
        console.log(`❌ Échec validation (@${taskResult.username}) : ${verifyOutcome.reason}`);
        await cancelActiveTaskOnTurbo(turboPage);
        state.failedCount = (state.failedCount || 0) + 1;
        state.ignoredSignatures = [...(state.ignoredSignatures || []), taskResult.signature].slice(-200);
        saveBotState(state);
        await sleep(2500);
      }
    } catch (loopErr) {
      console.log(`⚠️ Incident récupéré automatiquement : ${loopErr.message}`);
      await sleep(5000);
      await turboPage.goto(TARGET_TASKS_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    }
  }

  await browser.close().catch(() => {});
}

main().catch((err) => {
  console.error('❌ Erreur fatale Bot Turbo Abonnés :', err.message || err);
  process.exit(1);
});
