/**
 * turbo_abonnes_runner.js — Robot Cloud Turbo Abonnés (https://app.turboabonnes.com/tasks?net=instagram)
 * - Filtre strict : "S'abonner sur Instagram" uniquement
 * - Clic automatique sur le lien Etape 1 (pour valider la coche verte)
 * - Onglet Instagram permanent + empreinte alignée + clic souris réel (anti-révocation cookie)
 * - Validation via "Vérifier mon abonnement" (sans capture) + fallback capture automatique si input[type="file"] présent
 * - Fusion & normalisation auto des cookies bruts Cookie-Editor + sauvegarde live_cookies.json
 * - Pause automatique 35 min+ si demandé, ou veille si limite 200/200 atteinte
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

const FORBIDDEN_KEYWORDS = [
  'commentaire', 'commenter', 'comment', 'signaler', 'signalement',
  'report', 'bannir', 'bloquer', 'like', 'aimer', "j'aime", 'partager',
  'story', 'vue', 'twitter', 'linkedin', 'tiktok', 'youtube', 'facebook', 'surf'
];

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

  const secretHash = crypto.createHash('sha256').update(rawText).digest('hex');
  const prevHash = fs.existsSync(COOKIES_HASH_FILE) ? fs.readFileSync(COOKIES_HASH_FILE, 'utf8').trim() : '';

  if (secretHash === prevHash && fs.existsSync(LIVE_COOKIES_FILE)) {
    try {
      const live = JSON.parse(fs.readFileSync(LIVE_COOKIES_FILE, 'utf8'));
      if (Array.isArray(live) && live.length > 0) {
        console.log('🍪 Reprise des cookies rafraîchis depuis le relais précédent.');
        return normalizeCookies(live);
      }
    } catch (_) {}
  }

  try { fs.writeFileSync(COOKIES_HASH_FILE, secretHash, 'utf8'); } catch (_) {}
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

async function ensureOnInstagramTasksPage(page) {
  try {
    if (!page.url().includes('app.turboabonnes.com/tasks')) {
      await page.goto(TARGET_TASKS_URL, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      await sleep(2000);
    }
    await page.evaluate(() => {
      const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      const igTab = Array.from(document.querySelectorAll('button, a')).find((el) => {
        const r = el.getBoundingClientRect();
        const t = norm(el.innerText || '');
        return r.top < 420 && r.height >= 26 && r.height <= 64 && t.startsWith('instagram') && !t.includes("s'abonner");
      });
      if (igTab) {
        const bg = window.getComputedStyle(igTab).backgroundColor || '';
        if (!bg.includes('17, 24, 39') && !bg.includes('0, 0, 0') && !bg.includes('31, 41, 55')) {
          igTab.click();
        }
      }
    }).catch(() => {});
    await sleep(700);
  } catch (_) {}
}

async function cancelActiveTaskOnTurbo(page) {
  try {
    await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      const minX = Math.floor((window.innerWidth || 1358) * 0.58);
      const findRight = (lbl) => Array.from(document.querySelectorAll('button, a, div, span'))
        .filter((e) => e.getBoundingClientRect().left >= minX && (e.innerText || '').length < 45)
        .sort((a, b) => (a.innerText?.length || 99) - (b.innerText?.length || 99))
        .find((e) => norm(e.innerText || '').includes(lbl));

      const cancelBtn = findRight('annuler la tache');
      if (cancelBtn) {
        cancelBtn.click();
        await wait(500);
        const confirmBtn = findRight('oui') || findRight('confirmer');
        if (confirmBtn && !norm(confirmBtn.innerText || '').includes('verifier')) {
          confirmBtn.click();
          await wait(500);
        }
      }
    });
  } catch (_) {}
}

async function findAndStartNextTask(page, ignoredSignatures) {
  try {
    await ensureOnInstagramTasksPage(page);
    const workerUsername = (process.env.IG_WORKER_USERNAME || '').toLowerCase();

    return await page.evaluate(async ({ ignoredList, forbiddenWords, workerUsername }) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['’`]/g, "'").replace(/\s+/g, ' ').trim();
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && parseFloat(st.opacity) !== 0 && r.width > 4 && r.height > 4;
      };
      const clickEl = (el) => {
        if (!el) return false;
        el.scrollIntoView({ behavior: 'instant', block: 'center' });
        const r = el.getBoundingClientRect();
        const o = { bubbles: true, cancelable: true, composed: true, view: window, clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2), button: 0, buttons: 1 };
        ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((ev) =>
          el.dispatchEvent(ev.startsWith('pointer') ? new PointerEvent(ev, o) : new MouseEvent(ev, o))
        );
        return true;
      };
      const findBtn = (labels, minLeft = 0, exact = false) => {
        const targets = labels.map(norm);
        const all = Array.from(document.querySelectorAll('button, a, [role="button"], div, span')).filter((el) => {
          if (!isVis(el) || el.getBoundingClientRect().left < minLeft) return false;
          const txt = norm(`${el.innerText || ''} ${el.getAttribute('aria-label') || ''}`);
          if (!txt || txt.length > 90) return false;
          return exact ? targets.some((t) => txt === t || txt.startsWith(t)) : targets.some((t) => txt.includes(t));
        });
        all.sort((a, b) => ((['BUTTON', 'A'].includes(a.tagName) ? 0 : 1) - (['BUTTON', 'A'].includes(b.tagName) ? 0 : 1)) || ((a.innerText?.length || 99) - (b.innerText?.length || 99)));
        return all[0] || null;
      };
      const getRightText = (minX) => {
        const panels = Array.from(document.querySelectorAll('div, aside, section')).filter((el) => isVis(el) && el.getBoundingClientRect().left >= minX && el.getBoundingClientRect().width > 200 && el.getBoundingClientRect().height > 150);
        panels.sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height);
        return panels[0] ? panels[0].innerText || '' : '';
      };

      // Détection limite journalière (ex: 200 / 200 aujourd'hui)
      const bodyRaw = document.body?.innerText || '';
      const dailyMatch = bodyRaw.match(/(\d{1,3})\s*\/\s*(\d{2,3})\s*aujourd/i);
      if (dailyMatch && parseInt(dailyMatch[1], 10) >= parseInt(dailyMatch[2], 10)) {
        return { dailyLimitReached: true, done: dailyMatch[1], max: dailyMatch[2] };
      }

      const detectPause = (raw) => {
        const txt = norm(raw || '');
        const words = ['faites une pause', 'limite atteinte', 'trop de taches', 'reessayez dans', 'revenez dans', 'disponible dans', 'take a break', 'pause obligatoire'];
        if (!words.some((w) => txt.includes(w))) return null;
        const m = txt.match(/(\d{1,3})\s*(?:minute|minutes|min|mn)\b/i);
        if (m && +m[1] >= 1 && +m[1] <= 240) return { isPaused: true, minutes: +m[1], reason: `Pause Turbo Abonnés (${m[1]} min)` };
        return { isPaused: true, minutes: 35, reason: 'Pause demandée par Turbo Abonnés' };
      };

      const ignoredSet = new Set((ignoredList || []).map(norm));
      const minX = Math.floor((window.innerWidth || 1358) * 0.60);

      const isSubText = (t) =>
        t.includes("s'abonner sur instagram") ||
        t.includes('abonnement sur instagram') ||
        t.includes('follow on instagram') ||
        t.includes('instagram follow') ||
        t.includes('subscribe on instagram');

      const clickMiddleRow = async () => {
        const rows = Array.from(document.querySelectorAll('div, li, a, button')).filter((el) => {
          if (!isVis(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.left < 180 || r.left > minX + 40 || r.height < 36 || r.height > 140 || r.width < 180) return false;
          const t = norm(el.innerText || '');
          const isBad = forbiddenWords.some((fw) => t.includes(fw));
          return isSubText(t) && t.includes('@') && !isBad;
        });
        rows.sort((a, b) => (a.innerText?.length || 999) - (b.innerText?.length || 999));

        for (const row of rows) {
          const m = (row.innerText || '').match(/@([a-zA-Z0-9_.]{2,35})/);
          if (m) {
            const handle = m[1].replace(/\.$/, '').toLowerCase();
            const url = `https://www.instagram.com/${handle}/`;
            if (!ignoredSet.has(norm(url))) {
              row.click();
              clickEl(row);
              await wait(900);
              return true;
            }
          }
        }
        return false;
      };

      for (let cycle = 0; cycle < 5; cycle++) {
        const rightNow = getRightText(minX);
        const pNow = detectPause(rightNow);
        if (pNow) return { platformPaused: true, ...pNow };

        let rightRaw = rightNow;
        let rightNorm = norm(rightRaw);

        const workerMatch = rightRaw.match(/depuis\s+(?:le\s+compte\s+)?@([a-zA-Z0-9_.]{2,35})/i);
        const activeWorker = workerMatch ? workerMatch[1].toLowerCase() : workerUsername;

        const extractTargetHandle = (rawTxt, workerH) => {
          const allHandles = [...rawTxt.matchAll(/@([a-zA-Z0-9_.]{2,35})/g)].map((x) => x[1].replace(/\.$/, ''));
          return allHandles.find((h) => h.toLowerCase() !== (workerH || '').toLowerCase() && !rawTxt.toLowerCase().includes('depuis @' + h.toLowerCase())) || null;
        };

        const curHandle = extractTargetHandle(rightRaw, activeWorker);
        const curUrl = curHandle ? `https://www.instagram.com/${curHandle.toLowerCase()}/` : null;

        const needPick =
          !curHandle ||
          rightNorm.includes('choisis une tache') ||
          rightNorm.includes('choose a task') ||
          Boolean(curUrl && ignoredSet.has(norm(curUrl)));

        if (needPick) {
          const picked = await clickMiddleRow();
          if (!picked) break;
          rightRaw = getRightText(minX);
          rightNorm = norm(rightRaw);
        }

        // Cliquer sur "Commencer" s'il est présent dans le panneau droit
        const startBtn = findBtn(['commencer', 'demarrer', 'start'], minX, true);
        if (startBtn) {
          clickEl(startBtn);
          await wait(1000);
        }

        const postRaw = getRightText(minX);
        const pAfter = detectPause(postRaw);
        if (pAfter) return { platformPaused: true, ...pAfter };

        const postNorm = norm(postRaw);
        if (postNorm.includes('plus de places') || postNorm.includes('toutes les places')) {
          await clickMiddleRow();
          continue;
        }

        const started =
          postNorm.includes('en cours') ||
          postNorm.includes('in progress') ||
          postNorm.includes('verifier mon abonnement') ||
          postNorm.includes('verify') ||
          postNorm.includes('ouvre le profil') ||
          postNorm.includes('open profile') ||
          postNorm.includes('annuler la tache') ||
          postNorm.includes('cancel task');

        const targetUser = extractTargetHandle(postRaw, activeWorker);
        if (started && targetUser) {
          const igUrl = `https://www.instagram.com/${targetUser}/`;
          if (!ignoredSet.has(norm(igUrl))) {
            return {
              igUrl,
              username: targetUser,
              signature: igUrl.toLowerCase(),
              title: `S'abonner sur Instagram (@${targetUser})`
            };
          }
        }
      }

      const bodyPreview = (document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 260);
      return { noTask: true, url: location.href, preview: bodyPreview };
    }, { ignoredList: ignoredSignatures, forbiddenWords: FORBIDDEN_KEYWORDS, workerUsername });
  } catch (err) {
    if (/Execution context|navigation|Target closed/i.test(String(err.message))) {
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      await sleep(2000);
      return { retry: true };
    }
    throw err;
  }
}

async function clickStep1LinkOnTurbo(context, page) {
  let popup = null;
  const onPage = (p) => { popup = p; };
  context.on('page', onPage);
  try {
    const coords = await page.evaluate(() => {
      const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      const minX = Math.floor((window.innerWidth || 1358) * 0.58);
      const els = Array.from(document.querySelectorAll('a, button, [role="button"], div, span')).filter((e) => {
        const r = e.getBoundingClientRect();
        return r.left >= minX && r.width > 20 && r.height > 16 && (e.innerText || '').length < 70;
      });
      const link = els.find((e) => norm(e.innerText || '').includes('instagram.com/')) ||
                   els.find((e) => e.tagName === 'A' && (e.getAttribute('href') || '').includes('instagram.com'));
      if (!link) return null;
      link.scrollIntoView({ behavior: 'instant', block: 'center' });
      const r = link.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    if (coords) {
      await page.mouse.click(coords.x, coords.y);
      await sleep(600);
    }
  } catch (_) {}
  context.off('page', onPage);
  if (popup && !popup.isClosed()) await popup.close().catch(() => {});
}

async function submitTaskOnTurbo(page, igPage) {
  await page.bringToFront().catch(() => {});
  await sleep(400);

  // Fallback automatique : si une tâche demande quand même une capture d'écran (input[type="file"])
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

  let btnCoords = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    btnCoords = await page.evaluate(() => {
      const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
      const minX = Math.floor((window.innerWidth || 1358) * 0.58);
      const kw = ['verifier mon abonnement', 'verify my follow', 'verifier', 'verify', 'confirmer', 'confirm', 'valider', 'envoyer', 'soumettre', 'submit'];
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], a')).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.left < minX || r.width < 60 || r.height < 26 || r.height > 90) return false;
        const t = norm(el.innerText || '');
        if (!t || t.length > 55 || t.includes('annuler') || t.includes('lien ne marche')) return false;
        return kw.some((k) => t.includes(k));
      });
      candidates.sort((a, b) => (a.innerText?.length || 99) - (b.innerText?.length || 99));
      const best = candidates[0];
      if (!best) return null;
      best.scrollIntoView({ behavior: 'instant', block: 'center' });
      const r = best.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), text: (best.innerText || '').trim() };
    }).catch(() => null);
    if (btnCoords) break;
    await sleep(250);
  }

  if (!btnCoords) {
    const btns = await page.evaluate(() => {
      const minX = Math.floor((window.innerWidth || 1358) * 0.58);
      return Array.from(document.querySelectorAll('button, [role="button"], a'))
        .filter((e) => e.getBoundingClientRect().left >= minX)
        .map((e) => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8);
    }).catch(() => []);
    console.log(`📋 Boutons visibles à droite : ${JSON.stringify(btns)}`);
    return { verified: false, reason: 'Bouton « Vérifier mon abonnement » introuvable' };
  }

  await page.mouse.click(btnCoords.x, btnCoords.y);

  // Attendre que la tâche soit soumise (le panneau droit change ou revient sur "Choisis une tâche")
  return await page.evaluate(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    const minX = Math.floor((window.innerWidth || 1358) * 0.58);
    const start = Date.now();
    while (Date.now() - start < 9000) {
      await wait(250);
      const rightEls = Array.from(document.querySelectorAll('div, aside, section')).filter((e) => e.getBoundingClientRect().left >= minX && e.getBoundingClientRect().width > 200);
      const rightTxt = norm(rightEls.map((e) => e.innerText || '').join(' '));
      const bodyTxt = norm(document.body?.innerText || '');
      if (
        rightTxt.includes('choisis une tache') ||
        rightTxt.includes('en verification') ||
        rightTxt.includes('tache soumise') ||
        rightTxt.includes('merci') ||
        bodyTxt.includes('envoyee pour verification') ||
        !rightTxt.includes('verifier mon abonnement')
      ) {
        return { verified: true };
      }
    }
    return { verified: false, reason: 'Pas de confirmation après clic sur « Vérifier mon abonnement »' };
  }).catch(() => ({ verified: false, reason: 'Erreur DOM après validation' }));
}

async function main() {
  console.log('================================================================');
  console.log('🚀 Bot Cloud Turbo Abonnés (S’abonner sur Instagram)');
  console.log('🎯 Auto-détection Sans Capture (« Vérifier mon abonnement ») + Fallback Capture');
  console.log('⏸️ Pause auto 35 min+ si demandé | Limite quotidienne gérée');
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
    viewport: { width: 1358, height: 644 },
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

  if (turboPage.url().includes('/login') || turboPage.url().includes('/auth') || turboPage.url().includes('/connexion')) {
    throw new Error('🔑 Session Turbo Abonnés expirée ! Mets à jour le secret GitHub SESSION_COOKIES_JSON.');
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

      const taskResult = await findAndStartNextTask(turboPage, state.ignoredSignatures || []);
      if (taskResult?.retry) continue;

      if (taskResult?.dailyLimitReached) {
        console.log(`🏁 Limite quotidienne atteinte (${taskResult.done}/${taskResult.max}). Arrêt propre pour aujourd'hui.`);
        break;
      }

      if (taskResult?.platformPaused) {
        const waitMins = Math.max(MIN_PAUSE_MINUTES, taskResult.minutes || MIN_PAUSE_MINUTES);
        console.log(`⏸️ ${taskResult.reason} -> Pause auto de ${waitMins} min. Reprise automatique ensuite !`);
        await sleep(waitMins * 60 * 1000);
        await turboPage.goto(TARGET_TASKS_URL, { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
        await sleep(3000);
        continue;
      }

      if (taskResult?.noTask || !taskResult?.igUrl) {
        emptyRetries += 1;
        console.log(`🔍 Aucune tâche visible (${emptyRetries}/6)`);
        if (emptyRetries === 1 && taskResult?.preview) console.log(`📋 Aperçu page (${taskResult.url}) : ${taskResult.preview}`);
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
          await turboPage.mouse.move(480, 420).catch(() => {});
          await turboPage.mouse.wheel(0, 450).catch(() => {});
          await sleep(3000);
        }
        continue;
      }

      emptyRetries = 0;
      console.log(`▶️ Tâche sélectionnée : ${taskResult.title}`);
      await clickStep1LinkOnTurbo(context, turboPage);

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
          await sleep(35 * 60 * 1000);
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

      const submitOutcome = await submitTaskOnTurbo(turboPage, igPage);
      if (submitOutcome.verified) {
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
        console.log(`❌ Échec validation (@${taskResult.username}) : ${submitOutcome.reason}`);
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