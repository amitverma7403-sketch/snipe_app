'use strict';
/**
 * Snipe Web — runs the Snipe checkout engine as a plain Node server and serves
 * the same UI in a browser. No Electron, no VNC.
 *
 *   SNIPE_PASSWORD   login password (auto-generated on first run if unset)
 *   SNIPE_SECRET     key used to encrypt cookies/tokens/cards on disk (optional;
 *                    without it a key file is created and cards are NOT saved)
 *   PORT / HOST      default 8792 / 127.0.0.1 (put HTTPS reverse proxy in front)
 *   SNIPE_DATA       data folder (default ~/.snipe-web)
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT) || 8792;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.SNIPE_DATA || path.join(os.homedir(), '.snipe-web');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const STATE_FILE = path.join(DATA_DIR, 'snipe-state.json');

// ─── auth setup ────────────────────────────────────────────────────────────
function loadPassword() {
  if (process.env.SNIPE_PASSWORD) return { value: process.env.SNIPE_PASSWORD, generated: false };
  const file = path.join(DATA_DIR, 'password.txt');
  if (fs.existsSync(file)) return { value: fs.readFileSync(file, 'utf8').trim(), generated: false, file };
  const value = crypto.randomBytes(9).toString('base64url');
  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
  return { value, generated: true, file };
}
const PASSWORD = loadPassword();

// ─── encryption (AES-256-GCM) for secrets at rest ─────────────────────────
let KEY; let keyFromEnv = false;
(function initKey() {
  if (process.env.SNIPE_SECRET) {
    KEY = crypto.scryptSync(process.env.SNIPE_SECRET, 'snipe-web-v1', 32);
    keyFromEnv = true;
    return;
  }
  const file = path.join(DATA_DIR, 'secret.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  KEY = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
})();
const ENC_MARK = '__snipeEnc';
function encryptSensitive(value) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return value;
  const plain = typeof value === 'string' ? value : JSON.stringify(value);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { [ENC_MARK]: true, gcm: true, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}
function decryptSensitive(field, kind) {
  if (!field || typeof field !== 'object' || Array.isArray(field) || !field[ENC_MARK] || !field.gcm) return field;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, Buffer.from(field.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(field.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(field.data, 'base64')), decipher.final()]).toString('utf8');
    return kind === 'json' ? JSON.parse(plain) : plain;
  } catch { return null; }
}

// ─── state ─────────────────────────────────────────────────────────────────
const defaults = {
  targets: [],
  settings: { pincode: '', paymentMode: 'off', quantity: 1, pollInterval: 3, parallelism: 2, bank: '', vpa: '', addressId: '', addressPincode: '', conditionalBuy: false, supercoins: false, gst: false, telegramToken: '', telegramChatId: '', notifyPlaced: true, notifyFailed: true, sound: false, imapHost: 'imap.hostinger.com', imapPort: 993, imapUser: '', imapPassword: '' },
  accounts: [], cards: [], selectedCardId: null, events: [], orders: [], presets: [],
};
let currentState = null;
let flushTimer = null;

function serializeForDisk(state) {
  const c = structuredClone(state);
  if (c.settings?.telegramToken) c.settings.telegramToken = encryptSensitive(c.settings.telegramToken);
  if (c.settings?.imapPassword) c.settings.imapPassword = encryptSensitive(c.settings.imapPassword);
  for (const a of c.accounts || []) if (Array.isArray(a.cookies) && a.cookies.length) a.cookies = encryptSensitive(a.cookies);
  for (const card of c.cards || []) {
    // Without an operator-provided SNIPE_SECRET the key sits next to the data,
    // so card number / CVV are kept in memory only.
    if (!keyFromEnv) { delete card.number; delete card.cvv; continue; }
    if (card.number) card.number = encryptSensitive(card.number);
    if (card.cvv) card.cvv = encryptSensitive(card.cvv);
  }
  return c;
}
function deserializeFromDisk(state) {
  const s = state.settings || {};
  if (s.telegramToken && typeof s.telegramToken === 'object') s.telegramToken = decryptSensitive(s.telegramToken, 'string') || '';
  if (s.imapPassword && typeof s.imapPassword === 'object') s.imapPassword = decryptSensitive(s.imapPassword, 'string') || '';
  for (const a of state.accounts || []) {
    if (a.cookies && !Array.isArray(a.cookies)) { const d = decryptSensitive(a.cookies, 'json'); a.cookies = Array.isArray(d) ? d : []; }
  }
  for (const card of state.cards || []) {
    if (card.number && typeof card.number === 'object') card.number = decryptSensitive(card.number, 'string') || '';
    if (card.cvv && typeof card.cvv === 'object') card.cvv = decryptSensitive(card.cvv, 'string') || '';
  }
  return state;
}
function hydrateState() {
  if (fs.existsSync(STATE_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      const st = deserializeFromDisk({ ...defaults, ...parsed });
      st.settings = { ...defaults.settings, ...st.settings };
      st.targets = (st.targets || []).map((t, i) => ({ ...t, id: t.id || `target_${t.productId || i}` }));
      currentState = st;
      return;
    } catch (err) {
      try { fs.copyFileSync(STATE_FILE, `${STATE_FILE}.corrupt-${Date.now()}`); } catch {}
      console.error('[state] corrupt state file, backed up:', err.message);
    }
  }
  currentState = structuredClone(defaults);
}
function flushStateNow() {
  if (!currentState) return;
  try {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializeForDisk(currentState), null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) { console.error('[state] flush failed:', err.message); }
}
const readState = () => { if (!currentState) hydrateState(); return currentState; };
function writeState(s) { currentState = s; flushStateNow(); }
function writeStateDebounced(s) {
  currentState = s;
  if (flushTimer) return;
  flushTimer = setTimeout(() => { flushTimer = null; flushStateNow(); }, 200);
}

// ─── SSE broadcast ─────────────────────────────────────────────────────────
const sseClients = new Set();
function broadcast(name, data) {
  const msg = `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) { try { res.write(msg); } catch {} }
}
setInterval(() => { for (const res of sseClients) { try { res.write(': ping\n\n'); } catch {} } }, 15000).unref();

function emit(event) {
  const st = readState();
  const stamped = { at: Date.now(), ...event };
  st.events = [stamped, ...(st.events || [])].slice(0, 100);
  writeStateDebounced(st);
  broadcast('event', stamped);
}

// ─── helpers ───────────────────────────────────────────────────────────────
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const FETCH_TIMEOUT = { telegram: 5000, serviceability: 10000, login: 10000, checkout: 20000 };
const cookieHeader = (cookies) => (cookies || []).map((c) => `${c.name}=${c.value}`).join('; ');

function mergeSetCookies(ctx, setCookies, responseUrl) {
  if (!ctx || !setCookies?.length) return;
  const host = new URL(responseUrl).hostname;
  for (const raw of setCookies) {
    const pair = String(raw).split(';', 1)[0];
    const sep = pair.indexOf('=');
    if (sep <= 0) continue;
    const name = pair.slice(0, sep).trim();
    const value = pair.slice(sep + 1).trim();
    const existing = ctx.cookies.find((c) => c.name === name);
    if (existing) existing.value = value;
    else ctx.cookies.push({ name, value, domain: `.${host}`, path: '/' });
  }
}
const responseSetCookies = (response) => (typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []);

async function telegramSend(text) {
  const s = readState().settings || {};
  if (!s.telegramToken || !s.telegramChatId) return { ok: false, error: 'Telegram token or chat id missing' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${encodeURIComponent(s.telegramToken)}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: s.telegramChatId, text }), signal: AbortSignal.timeout(FETCH_TIMEOUT.telegram),
    });
    return r.ok ? { ok: true } : { ok: false, error: `HTTP ${r.status}` };
  } catch (e) { return { ok: false, error: e.message }; }
}
async function telegramAlert(text, kind) {
  const s = readState().settings || {};
  const enabled = kind === 'placed' ? s.notifyPlaced !== false : s.notifyFailed !== false;
  if (!enabled || !s.telegramToken || !s.telegramChatId) return;
  const r = await telegramSend(text);
  if (!r.ok) emit({ kind: 'warn', text: `Telegram alert failed · ${r.error}` });
}

function recordOrder({ orderRef, target, accountName, grandTotal }) {
  const st = readState();
  const entry = { orderRef: orderRef || null, targetName: target?.name || '', productId: target?.productId || '', accountName: accountName || 'account', at: Date.now(), grandTotal: grandTotal || null };
  st.orders = [entry, ...(st.orders || [])].slice(0, 500);
  writeState(st);
  broadcast('orders', st.orders);
}

// Base jar used for polling when no account is saved yet (anonymous device cookies).
const anonJar = [
  { name: 'T', value: Array.from({ length: 25 }, () => crypto.randomInt(0, 10)).join(''), domain: '.flipkart.com', path: '/' },
  { name: 'Network-Type', value: '4g', domain: '.flipkart.com', path: '/' },
];
const pollCookies = () => {
  const acc = (readState().accounts || []).find((a) => Array.isArray(a.cookies) && a.cookies.length);
  return acc ? acc.cookies : anonJar;
};

// ─── polling ───────────────────────────────────────────────────────────────
const POLL_RTT_MAX = 60;
const pollRttBuffer = [];
let serviceabilityDC = 2;
async function pollServiceability(targets, pincode) {
  const body = JSON.stringify({
    requestContext: { products: targets.map((t) => ({ productId: t.productId })), marketplace: 'FLIPKART' },
    locationContext: { pincode: String(pincode) },
  });
  const started = Date.now();
  const response = await fetch(`https://${serviceabilityDC}.rome.api.flipkart.com/api/3/product/serviceability`, {
    method: 'POST',
    headers: { Accept: '*/*', 'Content-Type': 'application/json', 'X-User-Agent': 'Mozilla/5.0 FKUA/msite/0.0.3/msite/Mobile', Cookie: cookieHeader(pollCookies()) },
    body, signal: AbortSignal.timeout(FETCH_TIMEOUT.serviceability),
  });
  pollRttBuffer.push(Date.now() - started);
  while (pollRttBuffer.length > POLL_RTT_MAX) pollRttBuffer.shift();
  broadcast('metrics', { pollRtt: pollRttBuffer.slice() });
  const data = await response.json().catch(() => null);
  if (response.status === 406 && data?.ERROR_MESSAGE === 'DC Change') {
    const next = data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id;
    if (next) serviceabilityDC = next;
    return [];
  }
  if (!response.ok) throw new Error(`serviceability HTTP ${response.status}`);
  const obj = data?.RESPONSE || data?.response || {};
  const out = [];
  for (const target of targets) {
    const listing = obj[target.productId]?.listingSummary;
    if (!listing) continue;
    const serviceable = listing.serviceable === true || !!listing.deliveryInfo?.primaryOption?.text
      || (Array.isArray(listing.deliveryInfo?.fasterOptions) && listing.deliveryInfo.fasterOptions.length > 0);
    if (listing.available === true && serviceable) out.push({ ...target, pollLid: listing.listingId || null });
  }
  return out;
}

// ─── login (OTP) ───────────────────────────────────────────────────────────
const LOGIN_HEADERS = {
  Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9', 'Content-Type': 'application/json',
  Origin: 'https://www.flipkart.com', Referer: 'https://www.flipkart.com/',
  'X-User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/145.0.0.0 Safari/537.36 FKUA/website/42/website/Desktop',
};
function normalizeLoginId(raw) {
  const v = String(raw || '').trim();
  if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return v.toLowerCase();
  const phone = v.replace(/[\s()-]/g, '');
  if (/^\d{10}$/.test(phone)) return `+91${phone}`;
  if (/^91\d{10}$/.test(phone)) return `+${phone}`;
  return v;
}
function newLoginCtx(identifier) {
  return {
    cookies: [
      { name: 'T', value: Array.from({ length: 25 }, () => crypto.randomInt(0, 10)).join(''), domain: '.flipkart.com', path: '/' },
      { name: 'Network-Type', value: '4g', domain: '.flipkart.com', path: '/' },
    ],
    dc: 1, identifier,
  };
}
async function loginFetchCtx(ctx, pathname, body, depth = 0) {
  const url = `https://${ctx.dc}.rome.api.flipkart.com${pathname}`;
  const response = await fetch(url, {
    method: 'POST', redirect: 'manual',
    headers: { ...LOGIN_HEADERS, Cookie: cookieHeader(ctx.cookies) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(FETCH_TIMEOUT.login),
  });
  mergeSetCookies(ctx, responseSetCookies(response), url);
  let data = null;
  try { data = await response.json(); } catch {}
  if (response.status === 406 && data?.ERROR_MESSAGE === 'DC Change' && depth < 3) {
    const nextDC = data?.META_INFO?.dcInfo?.id || data?.RESPONSE?.id;
    if (nextDC && nextDC !== ctx.dc) { ctx.dc = nextDC; return loginFetchCtx(ctx, pathname, body, depth + 1); }
  }
  return { response, data };
}
const loginCtxs = new Map(); // requestId -> ctx
const LOGIN_TIMEOUT_MS = 5 * 60_000;
async function sendLoginOtp(rawPhone) {
  const phone = normalizeLoginId(rawPhone);
  if (!phone) throw new Error('Enter a mobile number or email address.');
  const ctx = newLoginCtx(phone);
  const status = await loginFetchCtx(ctx, '/api/6/user/signup/status', { loginId: [phone], supportAllStates: true });
  const accStatus = status.data?.RESPONSE?.userDetails?.[phone];
  if (status.response.status === 200 && ['NOT_FOUND', 'NOT_REGISTERED'].includes(accStatus)) throw new Error(`Flipkart has no account for "${phone}".`);
  const result = await loginFetchCtx(ctx, '/api/7/user/otp/generate', { loginId: phone });
  if (result.response.status !== 200) {
    const code = result.data?.errorCode || result.data?.RESPONSE?.errorCode;
    if (code === 'LOGIN_1004') throw new Error('Too many OTP requests — wait before trying again.');
    throw new Error(`Send OTP failed (${result.response.status}) ${result.data?.ERROR_MESSAGE || result.data?.RESPONSE?.errorMessage || ''}`.trim());
  }
  const requestId = result.data?.RESPONSE?.requestId || result.data?.requestId || result.data?.['REQUEST-ID'];
  if (!requestId) throw new Error('OTP sent but Flipkart returned no request ID.');
  ctx.requestId = String(requestId);
  loginCtxs.set(ctx.requestId, ctx);
  setTimeout(() => loginCtxs.delete(ctx.requestId), LOGIN_TIMEOUT_MS).unref();
  return { requestId: ctx.requestId, emailMask: result.data?.RESPONSE?.emailMask, smsServers: result.data?.RESPONSE?.smsServers };
}
async function verifyLoginOtp({ phone: rawPhone, otp: rawOtp, requestId }) {
  const phone = normalizeLoginId(rawPhone);
  const otp = String(rawOtp || '').trim();
  if (!otp) throw new Error('Enter the OTP.');
  const ctx = loginCtxs.get(requestId);
  if (!ctx || ctx.identifier !== phone) throw new Error('This OTP request has expired. Send a new OTP.');
  const { response, data } = await loginFetchCtx(ctx, '/api/1/user/login/otp', { userId: phone, requestId, otp });
  if (![200, 302].includes(response.status)) throw new Error(`Verify OTP failed (${response.status}) ${data?.ERROR_MESSAGE || ''}`.trim());
  const errorMessage = data?.RESPONSE?.errorMessage || data?.RESPONSE?.error;
  if (errorMessage) throw new Error(String(errorMessage));
  await delay(250);
  if (!ctx.cookies.some((c) => c.name === 'at' && c.value?.length >= 10)) throw new Error('OTP verified but no Flipkart session token was created.');
  loginCtxs.delete(requestId);
  return ctx.cookies;
}
function parseCookieHeader(raw) {
  return String(raw || '').split(/;\s*/).filter(Boolean).map((part) => {
    const sep = part.indexOf('=');
    if (sep < 1) return null;
    const name = part.slice(0, sep).trim();
    if (!name) return null;
    return { name, value: part.slice(sep + 1).trim(), domain: '.flipkart.com', path: '/', secure: true, httpOnly: false, expirationDate: Math.floor(Date.now() / 1000) + 86400 };
  }).filter(Boolean);
}

// ─── engine bridge (replaces chrome.* APIs the engine expects) ────────────
const checkoutContexts = new Map();
let runCheckout; let engineReady; let DC_POOL;
function netReason(err, url) {
  const c = err?.cause || err;
  const code = c?.code || err?.name || '';
  let host = ''; try { host = new URL(url).host; } catch {}
  const hint = {
    ENOTFOUND: 'DNS could not find the server',
    EAI_AGAIN: 'DNS lookup failed on this server',
    ECONNRESET: 'Flipkart closed the connection (this server IP may be blocked)',
    ECONNREFUSED: 'connection refused',
    ETIMEDOUT: 'connection timed out (this server IP may be blocked)',
    UND_ERR_CONNECT_TIMEOUT: 'connection timed out (this server IP may be blocked)',
    UND_ERR_SOCKET: 'connection dropped (this server IP may be blocked)',
    TimeoutError: 'Flipkart took too long to answer',
    AbortError: 'Flipkart took too long to answer',
    CERT_HAS_EXPIRED: 'bad certificate', UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'bad certificate',
  }[code];
  return `${hint || c?.message || err?.message || 'network error'}${code ? ` [${code}]` : ''}${host ? ` at ${host}` : ''}`;
}
function installBridge() {
  global.chrome = {
    cookies: { getAll: async () => pollCookies() },
    runtime: {
      sendMessage: async (message) => {
        if (!message) return { ok: false, error: 'Empty runtime message' };
        if (message.type === 'LOG') { emit({ kind: message.kind || 'info', text: message.text || '' }); return { ok: true }; }
        if (message.type === 'UPI_QR_READY') { emit({ kind: 'action', text: `[${message.accountName || 'account'}] UPI QR ready` }); return { ok: true }; }
        if (message.type === 'ACCOUNT_SESSION_START') { checkoutContexts.set(message.ctxId, { cookies: message.cookies || [], accountId: message.accountId || null }); return { ok: true }; }
        if (message.type === 'ACCOUNT_SESSION_END') {
          const ctx = checkoutContexts.get(message.ctxId);
          const cookies = ctx?.cookies ? [...ctx.cookies] : [];
          checkoutContexts.delete(message.ctxId);
          return { ok: true, cookies };
        }
        if (message.type === 'FK_FETCH') {
          const ctx = checkoutContexts.get(message.ctxId);
          const cookies = ctx?.cookies?.length ? ctx.cookies : pollCookies();
          let response;
          try {
            response = await fetch(message.url, {
              method: message.method || 'GET',
              headers: { ...(message.headers || {}), Cookie: cookieHeader(cookies) },
              body: message.body, redirect: 'follow', signal: AbortSignal.timeout(FETCH_TIMEOUT.checkout),
            });
          } catch (err) {
            return { ok: false, error: netReason(err, message.url) };
          }
          if (ctx) mergeSetCookies(ctx, responseSetCookies(response), message.url);
          return { ok: true, status: response.status, statusText: response.statusText, finalUrl: response.url, bodyText: await response.text() };
        }
        return { ok: true };
      },
    },
  };
}
async function loadEngine() {
  if (!engineReady) {
    installBridge();
    engineReady = (async () => {
      const schema = await import(path.join(ROOT, 'engine', 'schema.js'));
      DC_POOL = schema.DC_POOL;
      const co = await import(path.join(ROOT, 'engine', 'checkout.js'));
      runCheckout = co.runCheckout;
      return co;
    })();
  }
  return engineReady;
}

// ─── payments: pending pages (POST/GET handoff) + UPI QR ───────────────────
const pendingPays = new Map(); // id -> { action, label, at }
function registerPay(label, action) {
  const id = crypto.randomBytes(10).toString('hex');
  pendingPays.set(id, { action, label, at: Date.now() });
  setTimeout(() => pendingPays.delete(id), 30 * 60_000).unref();
  broadcast('pay', { id, label, url: `/pay/${id}` });
  emit({ kind: 'hit', text: `Payment page is ready for ${label}. Press "Open payment page".` });
  return id;
}
function renderPayRedirect(action) {
  const method = String(action.method || 'GET').toUpperCase();
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  if (method === 'GET') return { redirect: action.target };
  const fields = Object.entries(action.params || {}).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  return { html: `<!doctype html><meta charset="utf-8"><title>Redirecting…</title><body style="background:#0a0a0b;color:#ccc;font:14px sans-serif;padding:30px">Redirecting to payment page…<form id="f" method="POST" action="${esc(action.target)}">${fields}</form><script>document.getElementById('f').submit()</script>` };
}

async function pollUpiCompletion(paymentTarget, pending, account) {
  const engine = await loadEngine();
  try {
    const result = await engine.completeUpiPayment(pending, account);
    if (result?.ok && result.headless) {
      broadcast('upi-status', { targetId: paymentTarget.id, kind: 'success', orderRef: result.orderRef || null });
      emit({ kind: 'ok', text: `UPI order placed · ${paymentTarget.name}${result.orderRef ? ` · ${result.orderRef}` : ''}` });
      telegramAlert(`UPI order placed\n${paymentTarget.name}${result.orderRef ? `\nOrder: ${result.orderRef}` : ''}`, 'placed');
      recordOrder({ orderRef: result.orderRef, target: paymentTarget, accountName: account?.name, grandTotal: null });
    } else {
      const reason = result?.reason || 'UPI payment did not complete';
      broadcast('upi-status', { targetId: paymentTarget.id, kind: 'failed', reason });
      emit({ kind: 'err', text: `UPI payment failed · ${paymentTarget.name} · ${reason}` });
      telegramAlert(`UPI payment failed\n${paymentTarget.name}\n${reason}`, 'failed');
    }
  } catch (err) {
    broadcast('upi-status', { targetId: paymentTarget.id, kind: 'failed', reason: err.message });
    emit({ kind: 'err', text: `UPI polling error · ${paymentTarget.name} · ${err.message}` });
  }
}

// ─── lanes / checkout ──────────────────────────────────────────────────────
const laneStates = new Map();
const broadcastLanes = () => broadcast('lanes', [...laneStates.values()]);
function updateLane(id, patch) {
  laneStates.set(id, { ...(laneStates.get(id) || { id, phase: 'queued', startedAt: Date.now() }), ...patch, id });
  broadcastLanes();
}
const checkoutInFlight = new Set();
const paymentReadyProducts = new Set();
const checkoutCooldown = new Map();
const CHECKOUT_COOLDOWN_MS = 20_000;
let trackingActive = false;
let trackingRunId = 0;

function checkoutConfig(config = {}) {
  const out = {
    pmode: config.paymentMode || 'off', pincode: config.pincode || '',
    qty: Math.max(1, Number(config.quantity) || 1), poll_interval: Number(config.pollInterval) || 3,
    bank: config.bank || '', vpa: config.vpa || '', addressId: config.addressId || '', addressPincode: config.addressPincode || '',
    conditional_buy: !!config.conditionalBuy, supercoins_apply: !!config.supercoins, GST_apply: !!config.gst,
    affid: config.affiliateId || 'growthte', affExtParam2: config.affiliateExtParam || '1215048',
    deferUpi: config.paymentMode === 'upi',
  };
  if (out.pmode === 'creditcard') {
    const st = readState();
    const card = (st.cards || []).find((c) => c.id === st.selectedCardId);
    if (card && card.number && card.expiry && card.cvv) out.card = { number: card.number, expiry: card.expiry, cvv: card.cvv };
  }
  return out;
}

async function runParallelCheckout(targets, config) {
  await loadEngine();
  const accounts = (readState().accounts || []).filter((a) => Array.isArray(a.cookies) && a.cookies.length);
  if (!accounts.length) {
    emit({ kind: 'err', text: 'No logged-in account. Open ACCOUNTS → LOGIN VIA OTP (or PASTE COOKIES) first.' });
    return;
  }
  const jobs = targets.flatMap((target) => accounts.map((account) => ({ target, account })));
  const seen = new Set();
  const unique = jobs.filter((j) => { const k = `${j.target.productId || j.target.id}:${j.account.id}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const dcOffset = Math.floor(Math.random() * DC_POOL.length);
  unique.forEach((job, i) => {
    job.startDc = DC_POOL[(i + dcOffset) % DC_POOL.length];
    job.jobId = `${job.target.productId || job.target.id}:${job.account.id}`;
    updateLane(job.jobId, { label: `${job.target.name} · ${job.account.name}`, phase: 'queued', detail: `DC=${job.startDc}`, startedAt: Date.now() });
  });
  const limit = Math.max(1, Math.min(Number(config.parallelism) || 1, unique.length || 1));
  let cursor = 0;
  const worker = async (lane) => {
    while (cursor < unique.length) {
      const job = unique[cursor++];
      const label = `${job.target.name} · ${job.account.name}`;
      await delay(40 + Math.floor(Math.random() * 81));
      updateLane(job.jobId, { phase: 'running', detail: `lane ${lane} · DC=${job.startDc}` });
      emit({ kind: 'action', text: `Buying: ${label}` });
      try {
        const result = await runCheckout(job.target, checkoutConfig(config), job.account, { startDc: job.startDc });
        const payTarget = { ...job.target, id: `${job.target.productId}:${job.account.id}`, name: label };
        if (result?.openTab?.target) {
          paymentReadyProducts.add(job.target.productId);
          registerPay(label, result.openTab);
          updateLane(job.jobId, { phase: 'payment', detail: 'payment page ready' });
        } else if (result?.upiPending) {
          paymentReadyProducts.add(job.target.productId);
          const p = result.upiPending;
          broadcast('upi', { targetId: payTarget.id, accountName: label, qrCode: p.qr_code || '', upiIntent: p.upi_intent || '', pollingText: p.polling_text || 'Scan to pay', expiry: p.expiry_time || '' });
          emit({ kind: 'action', text: `UPI QR code ready for ${label}. Scan it on this screen.` });
          updateLane(job.jobId, { phase: 'upi', detail: 'QR delivered' });
          pollUpiCompletion(payTarget, p, job.account)
            .then(() => updateLane(job.jobId, { phase: 'done', detail: 'UPI finished' }))
            .catch((err) => updateLane(job.jobId, { phase: 'error', detail: err.message }));
        }
        if (result?.headless) {
          paymentReadyProducts.add(job.target.productId);
          const text = result.orderRef ? `Order confirmed\n${label}\nOrder: ${result.orderRef}` : `Order submitted and confirmed\n${label}\nOrder ID unavailable in response; verify in Flipkart Orders`;
          emit({ kind: 'ok', text: text.replace(/\n/g, ' · ') });
          telegramAlert(text, 'placed');
          updateLane(job.jobId, { phase: 'done', detail: result.orderRef || 'placed' });
          recordOrder({ orderRef: result.orderRef, target: job.target, accountName: job.account.name, grandTotal: result.grandTotal });
        } else if (!result?.openTab && !result?.upiPending) {
          emit({ kind: 'hit', text: `Ready to pay: ${label}` });
          updateLane(job.jobId, { phase: 'done', detail: 'ready' });
        }
      } catch (error) {
        const reason = error?.message || String(error);
        emit({ kind: 'err', text: `Could not buy: ${label} · ${reason}` });
        telegramAlert(`Checkout failed\n${label}\n${reason}`, 'failed');
        updateLane(job.jobId, { phase: 'error', detail: reason });
      } finally {
        const cur = readState();
        const idx = (cur.accounts || []).findIndex((a) => a.id === job.account.id);
        if (idx >= 0 && Array.isArray(job.account.cookies) && job.account.cookies.length) {
          cur.accounts[idx] = { ...cur.accounts[idx], cookies: job.account.cookies, cookiesUpdatedAt: Date.now() };
          writeState(cur);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, (_, i) => worker(i + 1)));
  emit({ kind: 'ok', text: `Finished ${unique.length} buying job${unique.length === 1 ? '' : 's'}.` });
}

async function runTrackingLoop(targets, config, runId) {
  const init = { ...config, ...readState().settings };
  const pincode = String(init.pincode || '').trim();
  if (!/^\d{6}$/.test(pincode)) { emit({ kind: 'err', text: 'Paused. Enter a valid 6-digit delivery pincode.' }); return; }
  emit({ kind: 'action', text: `Checking Flipkart every ${init.pollInterval || 3}s for ${targets.length} product${targets.length === 1 ? '' : 's'} (pincode ${pincode}).` });
  let emptyPolls = 0;
  while (trackingActive && trackingRunId === runId) {
    try {
      const live = readState();
      const liveTargets = live.targets || [];
      const liveConfig = { ...config, ...live.settings };
      const key = (items) => items.map((i) => i.productId || i.id).join('|');
      if (key(liveTargets) !== key(targets)) { targets = liveTargets; emit({ kind: 'info', text: `Product list updated: ${targets.length}` }); }
      const livePin = String(liveConfig.pincode || '').trim();
      if (!/^\d{6}$/.test(livePin)) { emit({ kind: 'warn', text: 'Waiting. Enter a valid 6-digit delivery pincode.' }); await delay(1000); continue; }
      const available = await pollServiceability(targets, livePin);
      const now = Date.now();
      const hits = available.filter((t) => !checkoutInFlight.has(t.productId) && !paymentReadyProducts.has(t.productId) && (checkoutCooldown.get(t.productId) || 0) <= now);
      if (hits.length) {
        emptyPolls = 0;
        hits.forEach((t) => checkoutInFlight.add(t.productId));
        emit({ kind: 'hit', text: `Stock found for ${hits.length} product${hits.length === 1 ? '' : 's'}. Buying now.` });
        runParallelCheckout(hits, liveConfig)
          .catch((e) => emit({ kind: 'err', text: `Checkout engine stopped · ${e.message}` }))
          .finally(() => hits.forEach((t) => {
            checkoutInFlight.delete(t.productId);
            if (!paymentReadyProducts.has(t.productId)) checkoutCooldown.set(t.productId, Date.now() + CHECKOUT_COOLDOWN_MS);
          }));
      } else if (++emptyPolls % 10 === 0) {
        emit({ kind: 'info', text: `Still watching ${targets.length} product${targets.length === 1 ? '' : 's'}. Not in stock yet.` });
      }
    } catch (error) { emit({ kind: 'warn', text: `Could not reach Flipkart: ${netReason(error, 'https://www.flipkart.com')}` }); }
    const interval = Number(readState().settings?.pollInterval || config.pollInterval || 3);
    await delay(Math.max(1000, interval * 1000));
  }
  emit({ kind: 'info', text: 'Stopped.' });
}

// ─── IMAP ──────────────────────────────────────────────────────────────────
function imapClient() {
  const { ImapFlow } = require('imapflow');
  const s = readState().settings || {};
  if (!s.imapHost || !s.imapUser || !s.imapPassword) return null;
  return new ImapFlow({ host: s.imapHost, port: Number(s.imapPort) || 993, secure: true, auth: { user: s.imapUser, pass: s.imapPassword }, logger: false, disableAutoIdle: true });
}

// ─── IPC-equivalent handlers (same channel names as the Electron app) ─────
const batchLoginCtxs = new Map();
const handlers = {
  'state:get': () => readState(),
  'state:save': (incoming) => {
    const current = readState();
    const merged = { ...incoming, orders: current.orders || [] };
    if (Array.isArray(incoming?.accounts)) {
      merged.accounts = incoming.accounts.map((acc) => {
        const live = (current.accounts || []).find((a) => a.id === acc.id);
        if (live && (live.cookiesUpdatedAt || 0) > (acc.cookiesUpdatedAt || 0)) return { ...acc, cookies: live.cookies, cookiesUpdatedAt: live.cookiesUpdatedAt };
        return acc;
      });
    }
    writeState(merged);
    return merged;
  },
  'account:capture-current': () => ({ ok: false, error: 'Web mode has no browser session. Use LOGIN VIA OTP or PASTE COOKIES.' }),
  'account:parse-cookies': (raw) => {
    const cookies = parseCookieHeader(raw);
    return cookies.length ? { ok: true, cookies } : { ok: false, error: 'Paste a valid Cookie header, for example: session_id=...; ...' };
  },
  'login:send-otp': async (phone) => { try { return { ok: true, ...(await sendLoginOtp(phone)) }; } catch (e) { return { ok: false, error: e.message }; } },
  'login:verify-otp': async (payload) => { try { const cookies = await verifyLoginOtp(payload || {}); return { ok: true, cookies, cookieCount: cookies.length }; } catch (e) { return { ok: false, error: e.message }; } },
  'login:cancel': () => ({ ok: true }),
  'login:batch-send': async (items) => {
    batchLoginCtxs.clear();
    const results = [];
    for (const item of items || []) {
      const phone = normalizeLoginId(item.identifier);
      if (!phone) { results.push({ id: item.id, ok: false, error: 'Invalid identifier' }); continue; }
      const ctx = newLoginCtx(phone);
      ctx.nickname = item.nickname;
      try {
        const { response, data } = await loginFetchCtx(ctx, '/api/7/user/otp/generate', { loginId: phone });
        if (response.status !== 200) {
          const code = data?.errorCode || data?.RESPONSE?.errorCode;
          if (code === 'LOGIN_1004') throw new Error('Too many OTP requests — wait before retrying.');
          throw new Error(`Send OTP failed (${response.status}) ${data?.ERROR_MESSAGE || ''}`.trim());
        }
        const requestId = data?.RESPONSE?.requestId || data?.requestId || data?.['REQUEST-ID'];
        if (!requestId) throw new Error('Flipkart returned no requestId');
        ctx.requestId = String(requestId);
        batchLoginCtxs.set(item.id, ctx);
        results.push({ id: item.id, ok: true, requestId: ctx.requestId, emailMask: data?.RESPONSE?.emailMask });
      } catch (err) { results.push({ id: item.id, ok: false, error: err.message }); }
      await delay(350);
    }
    return results;
  },
  'login:batch-verify': async (verifications) => {
    const results = [];
    for (const item of verifications || []) {
      const ctx = batchLoginCtxs.get(item.id);
      if (!ctx) { results.push({ id: item.id, ok: false, error: 'Session expired — resend OTP' }); continue; }
      try {
        const { response, data } = await loginFetchCtx(ctx, '/api/1/user/login/otp', { userId: ctx.identifier, requestId: ctx.requestId, otp: item.otp });
        if (![200, 302].includes(response.status)) throw new Error(`Verify OTP failed (${response.status}) ${data?.ERROR_MESSAGE || ''}`.trim());
        const em = data?.RESPONSE?.errorMessage || data?.RESPONSE?.error;
        if (em) throw new Error(String(em));
        await delay(250);
        if (!ctx.cookies.find((c) => c.name === 'at' && c.value?.length >= 10)) throw new Error('OTP verified but no session token was created');
        batchLoginCtxs.delete(item.id);
        results.push({ id: item.id, ok: true, cookies: ctx.cookies, cookieCount: ctx.cookies.length });
      } catch (err) { results.push({ id: item.id, ok: false, error: err.message }); }
    }
    return results;
  },
  'data:export-desktop': () => ({ ok: true, state: readState(), web: true }),
  'data:import': (raw) => {
    try {
      raw = raw || {};
      const imported = {
        targets: raw.targets || raw.watchlist || [], accounts: raw.accounts || [], cards: raw.cards || raw.saved_cards || [],
        selectedCardId: raw.selectedCardId || raw.selected_card_id || null, events: raw.events || [],
        settings: { ...raw.settings, ...(raw.sync || {}) },
      };
      const st = readState();
      const targets = [...st.targets, ...imported.targets.map((t) => ({ ...t, id: t.id || `target_${t.productId || `${Date.now()}_${Math.random()}`}` }))]
        .filter((t, i, all) => all.findIndex((x) => (x.productId || x.id) === (t.productId || t.id)) === i);
      const seen = new Set(st.accounts.map((a) => a.id).filter(Boolean));
      const merged = { ...st, ...imported, settings: { ...st.settings, ...imported.settings }, targets, accounts: [...st.accounts, ...imported.accounts.filter((a) => !seen.has(a.id))], orders: st.orders };
      writeState(merged);
      return { ok: true, state: merged };
    } catch (e) { return { ok: false, error: e.message }; }
  },
  'session:open': () => true,
  'tracking:status': () => ({ active: trackingActive }),
  'targets:launch': (payload) => {
    const { targets, config } = payload;
    trackingActive = true; trackingRunId += 1;
    const runId = trackingRunId;
    emit({ kind: 'ok', text: `Started. Watching ${targets.length} product${targets.length === 1 ? '' : 's'}.` });
    runTrackingLoop(targets, config, runId).catch((e) => emit({ kind: 'err', text: `API tracking stopped · ${e.message}` }));
    return true;
  },
  'targets:close': () => {
    trackingActive = false; trackingRunId += 1;
    paymentReadyProducts.clear(); checkoutInFlight.clear(); checkoutCooldown.clear(); pendingPays.clear();
    laneStates.clear(); broadcastLanes();
    emit({ kind: 'info', text: 'Stopped. All buying jobs cleared.' });
    return true;
  },
  'lanes:stop': (jobId) => {
    if (!jobId) return { ok: false, error: 'lane id missing' };
    if (!laneStates.get(jobId)) return { ok: false, error: 'lane not found' };
    updateLane(jobId, { phase: 'error', detail: 'cancel requested (in-flight jobs finish)' });
    return { ok: true };
  },
  'address:push-all': async (addressData) => {
    const accounts = readState().accounts || [];
    if (!accounts.length) return { ok: false, error: 'No saved accounts.' };
    const engine = await loadEngine();
    const results = [];
    for (const account of accounts) {
      const ctx = engine.createCheckoutContext(account);
      checkoutContexts.set(ctx.id, { cookies: [...(account.cookies || [])], accountId: account.id });
      try {
        await engine.addAddress(ctx, addressData);
        const updated = checkoutContexts.get(ctx.id)?.cookies;
        if (updated?.length) {
          const live = readState();
          const idx = live.accounts.findIndex((a) => a.id === account.id);
          if (idx >= 0) { live.accounts[idx] = { ...live.accounts[idx], cookies: [...updated], cookiesUpdatedAt: Date.now() }; writeStateDebounced(live); }
        }
        results.push({ accountName: account.name, ok: true });
        emit({ kind: 'ok', text: `Address added · ${account.name}` });
      } catch (err) {
        results.push({ accountName: account.name, ok: false, error: err.message });
        emit({ kind: 'err', text: `Address failed · ${account.name} · ${err.message}` });
      } finally { checkoutContexts.delete(ctx.id); }
    }
    return { ok: true, results };
  },
  'imap:test': async () => {
    const client = imapClient();
    if (!client) return { ok: false, error: 'Fill host, user, and password first.' };
    try { await client.connect(); await client.logout(); return { ok: true }; }
    catch (err) { try { await client.logout(); } catch {} return { ok: false, error: err.message }; }
  },
  'imap:fetch-otps': async (identifiers) => {
    const client = imapClient();
    if (!client) return { ok: false, error: 'IMAP not configured.' };
    const idSet = new Set((identifiers || []).map((id) => id.toLowerCase()));
    const otps = {};
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try {
        const uids = await client.search({ since: new Date(Date.now() - 15 * 60 * 1000) }, { uid: true });
        if (uids.length) {
          for await (const msg of client.fetch(uids.slice(-60), { envelope: true, source: true }, { uid: true })) {
            const from = (msg.envelope?.from?.[0]?.address || '').toLowerCase();
            const subject = (msg.envelope?.subject || '').toLowerCase();
            if (!from.includes('flipkart') && !subject.includes('otp') && !subject.includes('one time')) continue;
            const toAddr = (msg.envelope?.to?.[0]?.address || '').toLowerCase();
            if (!idSet.has(toAddr) || otps[toAddr]) continue;
            const raw = Buffer.isBuffer(msg.source) ? msg.source.toString('utf-8') : String(msg.source || '');
            const m = raw.match(/\b([1-9][0-9]{5})\b/);
            if (m) otps[toAddr] = m[1];
          }
        }
      } finally { lock.release(); }
      await client.logout();
      return { ok: true, otps };
    } catch (err) { try { await client.logout(); } catch {} return { ok: false, error: err.message }; }
  },
  'telegram:test': () => telegramSend('Snipe Web · Telegram test alert · ' + new Date().toLocaleString()),
};

// ─── HTTP server ───────────────────────────────────────────────────────────
const sessions = new Map(); // token -> expiry
const SESSION_TTL = 7 * 24 * 3600 * 1000;
const loginAttempts = new Map(); // ip -> [timestamps]
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(/;\s*/)) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1)); }
  return out;
}
function isAuthed(req) {
  const tok = parseCookies(req).snipe_sess;
  const exp = tok && sessions.get(tok);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(tok); return false; }
  return true;
}
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};
function clientIp(req) { return String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(); }
function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
function send(res, status, body, type = 'text/plain; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...SEC_HEADERS, ...extra });
  res.end(body);
}
const LOGIN_HTML = (err) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Snipe · Sign in</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0a0b;color:#e5e7eb;font:14px ui-monospace,Consolas,monospace}form{background:#14141a;border:1px solid #f59e0b;padding:28px;width:300px}h1{margin:0 0 18px;font-size:14px;letter-spacing:2px;color:#f59e0b}input{width:100%;box-sizing:border-box;padding:10px;background:#0a0a0b;border:1px solid #51401d;color:#e5e7eb;margin-bottom:12px}button{width:100%;padding:10px;background:#f59e0b;border:0;color:#0a0a0b;cursor:pointer;font:inherit}p{color:#ff6b6b;margin:0 0 12px}</style></head><body><form method="POST" action="/login"><h1>SNIPE · SIGN IN</h1>${err ? `<p>${err}</p>` : ''}<input type="password" name="password" placeholder="Password" autofocus autocomplete="current-password"><button>ENTER</button></form></body></html>`;

const STATIC = {
  '/renderer.js': ['renderer.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/icon.png': ['icon.png', 'image/png'],
  '/web/shim.js': ['web/shim.js', 'text/javascript; charset=utf-8'],
};
function renderIndex() {
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  html = html.replace("connect-src 'none'", "connect-src 'self'");
  html = html.replace('<script src="renderer.js"></script>', '<script src="/web/shim.js"></script><script src="/renderer.js"></script>');
  html = html.replace('<link rel="stylesheet" href="styles.css">', '<link rel="stylesheet" href="/styles.css">');
  html = html.replace('<html lang="en">', '<html lang="en" data-web="1">');
    return html;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/login' && req.method === 'POST') {
      const ip = clientIp(req);
      const recent = (loginAttempts.get(ip) || []).filter((t) => Date.now() - t < 60_000);
      if (recent.length >= 5) return send(res, 429, LOGIN_HTML('Too many attempts. Wait a minute.'), 'text/html; charset=utf-8');
      const params = new URLSearchParams(await readBody(req, 4096));
      if (safeEqual(params.get('password') || '', PASSWORD.value)) {
        const token = crypto.randomBytes(32).toString('base64url');
        sessions.set(token, Date.now() + SESSION_TTL);
        const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
        return send(res, 302, '', 'text/plain', { Location: '/', 'Set-Cookie': `snipe_sess=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${secure}` });
      }
      recent.push(Date.now()); loginAttempts.set(ip, recent);
      return send(res, 401, LOGIN_HTML('Wrong password.'), 'text/html; charset=utf-8');
    }
    if (p === '/logout') {
      const tok = parseCookies(req).snipe_sess; if (tok) sessions.delete(tok);
      return send(res, 302, '', 'text/plain', { Location: '/login', 'Set-Cookie': 'snipe_sess=; Max-Age=0; Path=/' });
    }
    if (p === '/login') return send(res, 200, LOGIN_HTML(''), 'text/html; charset=utf-8');
    if (p === '/healthz') return send(res, 200, 'ok');

    if (!isAuthed(req)) {
      if (p.startsWith('/api/')) return send(res, 401, JSON.stringify({ ok: false, error: 'Not signed in' }), 'application/json');
      return send(res, 302, '', 'text/plain', { Location: '/login' });
    }

    if (p === '/' || p === '/index.html') return send(res, 200, renderIndex(), 'text/html; charset=utf-8');
    if (/^\/fonts\/[A-Za-z0-9._-]+\.(woff2|txt)$/.test(p)) {
      const file = path.join(ROOT, 'fonts', path.basename(p));
      if (!fs.existsSync(file)) return send(res, 404, 'Not found');
      return send(res, 200, fs.readFileSync(file), p.endsWith('.woff2') ? 'font/woff2' : 'text/plain; charset=utf-8', { 'Cache-Control': 'public, max-age=604800' });
    }
    if (STATIC[p]) {
      const [file, type] = STATIC[p];
      return send(res, 200, fs.readFileSync(path.join(ROOT, file)), type);
    }
    if (p === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no', ...{ 'X-Content-Type-Options': 'nosniff' } });
      res.write('retry: 2000\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      res.write(`event: lanes\ndata: ${JSON.stringify([...laneStates.values()])}\n\n`);
      if (pollRttBuffer.length) res.write(`event: metrics\ndata: ${JSON.stringify({ pollRtt: pollRttBuffer })}\n\n`);
      return;
    }
    if (p === '/api/invoke' && req.method === 'POST') {
      const { channel, args } = JSON.parse((await readBody(req)) || '{}');
      const fn = handlers[channel];
      if (!fn) return send(res, 404, JSON.stringify({ ok: false, error: `Unknown channel ${channel}` }), 'application/json');
      const result = await fn(...(Array.isArray(args) ? args : []));
      return send(res, 200, JSON.stringify({ result: result === undefined ? null : result }), 'application/json');
    }
    if (p.startsWith('/pay/')) {
      const entry = pendingPays.get(p.slice(5));
      if (!entry) return send(res, 404, 'This payment link expired.');
      const r = renderPayRedirect(entry.action);
      if (r.redirect) return send(res, 302, '', 'text/plain', { Location: r.redirect });
      return send(res, 200, r.html, 'text/html; charset=utf-8', { 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; form-action *" });
    }
    return send(res, 404, 'Not found');
  } catch (err) {
    console.error('[http]', p, err.message);
    if (!res.headersSent) send(res, 500, JSON.stringify({ ok: false, error: err.message }), 'application/json');
  }
});

hydrateState();
loadEngine().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`Snipe Web listening on http://${HOST}:${PORT}`);
    console.log(`Data folder: ${DATA_DIR}`);
    if (PASSWORD.generated) console.log(`\n  First run — your login password: ${PASSWORD.value}\n  (saved in ${PASSWORD.file}; set SNIPE_PASSWORD to change it)\n`);
    else console.log(PASSWORD.file ? `Login password is in ${PASSWORD.file}` : 'Login password: from SNIPE_PASSWORD');
    if (!keyFromEnv) console.log('Note: SNIPE_SECRET not set — saved cards are kept in memory only.');
  });
}).catch((err) => { console.error('Engine failed to load:', err); process.exit(1); });

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushStateNow(); process.exit(0); });
