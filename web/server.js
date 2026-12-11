/**
 * Grabix gateway. This is the file you start (npm run web / pm2).
 *
 *  - Password-only sign-in. No usernames and no sign-up.
 *  - The ADMIN password comes from the environment (GRABIX_ADMIN_PASSWORD or a .env file).
 *  - The admin adds people in /admin; each person gets a password to sign in with.
 *  - 5 wrong passwords from one IP block that IP for 10 minutes.
 *  - Every person gets their OWN engine (web/worker.js): own accounts, products, cards,
 *    settings, activity and runs, in their own folder. Nothing is shared between people.
 *  - The admin can set one outgoing proxy for everybody (admin panel only).
 *
 * Env:  GRABIX_ADMIN_PASSWORD   admin password (falls back to SNIPE_PASSWORD, then the old password file)
 *       SNIPE_SECRET            master key for encrypting saved cards/cookies (strongly recommended)
 *       PORT (8792)  HOST (127.0.0.1)  SNIPE_DATA (~/.snipe-web)
 */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { fork } = require('node:child_process');
const { parseProxy, maskProxy, testProxy } = require('./proxy');

const ROOT = path.join(__dirname, '..');

// ─── .env (optional, never overrides real environment) ───────────────────
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2]; if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
} catch { /* no .env */ }

const PORT = Number(process.env.PORT) || 8792;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.SNIPE_DATA || path.join(os.homedir(), '.snipe-web');
fs.mkdirSync(path.join(DATA_DIR, 'users'), { recursive: true, mode: 0o700 });
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const CONFIG_FILE = path.join(DATA_DIR, 'gateway.json');
const SESSION_TTL = 7 * 24 * 3600 * 1000;
const MAX_FAILS = 5;
const BLOCK_MS = Number(process.env.GRABIX_BLOCK_MS) || 10 * 60 * 1000;
const GATEWAY_TOKEN = crypto.randomBytes(32).toString('hex');

// ─── small helpers ───────────────────────────────────────────────────────
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function writeJson(file, data) { const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file); }
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
const SEC = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' };
function send(res, status, body, type = 'text/html; charset=utf-8', extra = {}) { res.writeHead(status, { 'Content-Type': type, ...SEC, ...extra }); res.end(body); }
function redirect(res, to, extra = {}) { res.writeHead(302, { Location: to, ...SEC, ...extra }); res.end(); }
function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const safeEqual = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(/;\s*/)) { const i = part.indexOf('='); if (i > 0) out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1)); }
  return out;
}
// Only trust X-Forwarded-For when the connection comes from this machine (nginx).
function clientIp(req) {
  const direct = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (direct === '127.0.0.1' || direct === '::1') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim().replace(/^::ffff:/, '');
    if (xff) return xff;
  }
  return direct || 'unknown';
}
const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https';

// ─── admin password ──────────────────────────────────────────────────────
function loadAdminPassword() {
  if (process.env.GRABIX_ADMIN_PASSWORD) return { value: process.env.GRABIX_ADMIN_PASSWORD, from: 'GRABIX_ADMIN_PASSWORD' };
  if (process.env.SNIPE_PASSWORD) return { value: process.env.SNIPE_PASSWORD, from: 'SNIPE_PASSWORD' };
  const file = path.join(DATA_DIR, 'password.txt');
  if (fs.existsSync(file)) return { value: fs.readFileSync(file, 'utf8').trim(), from: file };
  const value = crypto.randomBytes(9).toString('base64url');
  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
  return { value, from: file, generated: true };
}
const ADMIN_PASSWORD = loadAdminPassword();

// ─── people ──────────────────────────────────────────────────────────────
const MASTER_KEY = (() => {
  if (process.env.SNIPE_SECRET) return process.env.SNIPE_SECRET;
  const file = path.join(DATA_DIR, 'master.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
})();
const userSecret = (id) => crypto.createHmac('sha256', MASTER_KEY).update('user:' + id).digest('hex');

let users = readJson(USERS_FILE, []);           // [{id,name,salt,hash,banned,createdAt,lastLogin}]
for (const u of users) { if (u.disabled !== undefined) { if (u.banned === undefined) u.banned = !!u.disabled; delete u.disabled; } }
const saveUsers = () => writeJson(USERS_FILE, users);
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
function newPassword() { let out = ''; const b = crypto.randomBytes(12); for (const x of b) out += ALPHABET[x % ALPHABET.length]; return out; }
const ADMIN = { id: 'admin', name: 'Admin', admin: true, dir: DATA_DIR };
const dirOf = (u) => (u.id === 'admin' ? DATA_DIR : path.join(DATA_DIR, 'users', u.id));

// Returns {user} | {disabled:true} | null. Checks everyone so timing does not reveal who matched.
function checkPassword(pw) {
  let hit = safeEqual(pw, ADMIN_PASSWORD.value) ? { user: ADMIN } : null;
  let off = false;
  for (const u of users) {
    const ok = crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
    if (ok && !hit) { if (u.banned) off = true; else hit = { user: { id: u.id, name: u.name, admin: false } }; }
  }
  return hit || (off ? { disabled: true } : null);
}

// ─── outgoing proxy (admin only) ─────────────────────────────────────────
let config = readJson(CONFIG_FILE, { proxy: '' });
const saveConfig = () => writeJson(CONFIG_FILE, config);

// ─── sessions + brute-force block ────────────────────────────────────────
const sessions = new Map();   // token -> {userId, exp, flash}
const attempts = new Map();   // ip -> {fails, blockedUntil}
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of sessions) if (s.exp < now) sessions.delete(t);
  for (const [t, e] of replaced) if (e < now) replaced.delete(t);
  for (const [ip, a] of attempts) if (a.blockedUntil < now && !a.fails) attempts.delete(ip);
}, 60_000).unref();
function blockedMinutes(ip) { const a = attempts.get(ip); return a && a.blockedUntil > Date.now() ? Math.ceil((a.blockedUntil - Date.now()) / 60000) : 0; }
function recordFail(ip) {
  const a = attempts.get(ip) || { fails: 0, blockedUntil: 0 };
  a.fails += 1;
  if (a.fails >= MAX_FAILS) { a.fails = 0; a.blockedUntil = Date.now() + BLOCK_MS; }
  attempts.set(ip, a);
  return a;
}
function sessionOf(req) {
  const tok = parseCookies(req).grabix_sess;
  const s = tok && sessions.get(tok);
  if (!s) return null;
  if (s.exp < Date.now()) { sessions.delete(tok); return null; }
  let user = null;
  if (s.userId === 'admin') user = ADMIN;
  else { const u = users.find((x) => x.id === s.userId); if (u && u.banned) { sessions.delete(tok); return { banned: true }; } if (u) user = { id: u.id, name: u.name, admin: false }; }
  if (!user) { sessions.delete(tok); return null; }
  return { token: tok, user, session: s };
}
const replaced = new Map();   // token -> expiry; sessions ended because the same person signed in elsewhere
function endOtherSessions(userId) { for (const [t, s] of sessions) if (s.userId === userId) { sessions.delete(t); replaced.set(t, Date.now() + 24 * 3600 * 1000); } }
function dropSessionsOf(userId) { for (const [t, s] of sessions) if (s.userId === userId) sessions.delete(t); }

// ─── one engine per person ───────────────────────────────────────────────
const workers = new Map();   // userId -> Promise<{child, port}>
const freePort = () => new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); s.on('error', reject); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startWorker(user) {
  const dir = dirOf(user);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', SNIPE_DATA: dir, SNIPE_PASSWORD: crypto.randomBytes(24).toString('hex'), GRABIX_GATEWAY_TOKEN: GATEWAY_TOKEN, GRABIX_PROXY: config.proxy || '' };
  delete env.GRABIX_ADMIN_PASSWORD;
  if (user.id === 'admin') { if (!process.env.SNIPE_SECRET) delete env.SNIPE_SECRET; }   // keep the admin's existing saved data readable
  else env.SNIPE_SECRET = userSecret(user.id);
  const child = fork(path.join(__dirname, 'worker.js'), [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const tag = `[${user.name}] `;
  const pipeLines = (stream, out) => { let buf = ''; stream.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) out(tag + l); } }); };
  pipeLines(child.stdout, console.log); pipeLines(child.stderr, console.error);
  const entry = { child, port, dead: false };
  child.on('exit', (code) => { entry.dead = true; console.log(`${tag}engine stopped (${code})`); if (workers.get(user.id)?.entry === entry) workers.delete(user.id); });
  for (let i = 0; i < 100; i++) {
    if (entry.dead) throw new Error('engine exited while starting');
    try { const ok = await new Promise((res) => { const r = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 800 }, (x) => { x.resume(); res(x.statusCode === 200); }); r.on('error', () => res(false)); r.on('timeout', () => { r.destroy(); res(false); }); }); if (ok) return entry; } catch { /* retry */ }
    await sleep(200);
  }
  child.kill(); throw new Error('engine did not start in time');
}
function ensureWorker(user) {
  let w = workers.get(user.id);
  if (!w) {
    const p = startWorker(user);
    w = { promise: p, entry: null };
    workers.set(user.id, w);
    p.then((e) => { w.entry = e; }).catch((err) => { console.error(`[${user.name}] could not start engine:`, err.message); if (workers.get(user.id) === w) workers.delete(user.id); });
  }
  return w.promise;
}
async function stopWorker(userId) {
  const w = workers.get(userId); if (!w) return;
  workers.delete(userId);
  try { const e = await w.promise; if (!e.dead) await new Promise((res) => { e.child.once('exit', res); e.child.kill('SIGTERM'); setTimeout(res, 4000).unref(); }); } catch { /* never started */ }
}
const stopAllWorkers = () => Promise.all([...workers.keys()].map(stopWorker));

// ─── forward a request to the person's own engine ────────────────────────
function pill(viewer, target) {
  const base = "position:fixed;right:12px;bottom:12px;z-index:50;border-radius:999px;padding:7px 14px;font:600 13px 'Bricolage Grotesque','Segoe UI',system-ui,sans-serif;color:#14202b;box-shadow:0 8px 20px -12px rgba(20,32,43,.5)";
  if (viewer.admin && target.id !== viewer.id) {
    return `<div style="${base};background:#f5c518;border:1.5px solid #14202b">Viewing <strong>${esc(target.name)}</strong>'s workspace · <a href="/admin/view/self" style="color:#14202b">Back to mine</a> · <a href="/admin" style="color:#14202b">Admin</a> · <a href="/logout" style="color:#14202b">Sign out</a></div>`;
  }
  return `<div style="${base};background:#fff;border:1px solid #c9d4dc">${esc(viewer.name)}${viewer.admin ? ' · <a href="/admin" style="color:#0b7a53;text-decoration:none">Admin</a>' : ''} · <a href="/logout" style="color:#44566a;text-decoration:none">Sign out</a></div>`;
}
async function forward(req, res, user, viewer = user) {
  let entry;
  try { entry = await ensureWorker(user); } catch (err) {
    return send(res, 503, `<meta http-equiv="refresh" content="3"><body style="font:16px system-ui;padding:40px">Starting your workspace… this page will retry. <br><small>${esc(err.message)}</small></body>`);
  }
  const wantsHtml = req.method === 'GET' && (req.url === '/' || req.url === '/index.html' || req.url.startsWith('/?'));
  const headers = { ...req.headers, host: `127.0.0.1:${entry.port}`, 'x-grabix-gateway': GATEWAY_TOKEN };
  delete headers.cookie;
  if (wantsHtml) headers['accept-encoding'] = 'identity';
  const up = http.request({ host: '127.0.0.1', port: entry.port, path: req.url, method: req.method, headers }, (r) => {
    const type = String(r.headers['content-type'] || '');
    if (wantsHtml && type.includes('text/html')) {
      const chunks = []; r.on('data', (c) => chunks.push(c));
      r.on('end', () => {
        const html = Buffer.concat(chunks).toString('utf8').replace('</body>', pill(viewer, user) + '</body>');
        const h = { ...r.headers, 'content-length': Buffer.byteLength(html) }; delete h['content-encoding']; delete h['transfer-encoding'];
        res.writeHead(r.statusCode, h); res.end(html);
      });
      return;
    }
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
    res.on('close', () => r.destroy());
  });
  up.on('error', () => { if (!res.headersSent) send(res, 502, 'Your workspace is restarting. Refresh in a few seconds.', 'text/plain; charset=utf-8'); else res.end(); });
  res.on('close', () => up.destroy());
  req.pipe(up);
}

function workerCall(entry, channel, args = []) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ channel, args });
    const r = http.request({ host: '127.0.0.1', port: entry.port, path: '/api/invoke', method: 'POST', timeout: 2000, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'x-grabix-gateway': GATEWAY_TOKEN } }, (x) => {
      const c = []; x.on('data', (d) => c.push(d)); x.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString()).result); } catch { resolve(null); } });
    });
    r.on('error', () => resolve(null)); r.on('timeout', () => { r.destroy(); resolve(null); });
    r.end(body);
  });
}
async function buildReports() {
  const out = {};
  for (const u of users) {
    const st = readJson(path.join(dirOf(u), 'snipe-state.json'), {});
    const w = workers.get(u.id)?.entry;
    const running = !!w && !w.dead;
    const live = running ? await workerCall(w, 'tracking:status') : null;
    out[u.id] = { running, watching: !!live?.active, accounts: (st.accounts || []).length, products: (st.targets || []).length,
      orders: (st.orders || []), events: (st.events || []).slice(0, 8) };
  }
  return out;
}
const fmtTime = (t) => (t ? new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }) : '');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// ─── pages ───────────────────────────────────────────────────────────────
const BASE_CSS = `*{box-sizing:border-box}body{margin:0;background:#e6ecf0;color:#14202b;font:16px/1.45 "Segoe UI",system-ui,-apple-system,Roboto,sans-serif}
h1{margin:0;font-size:34px;letter-spacing:-1px;font-weight:800}h2{margin:0 0 4px;font-size:20px}p.sub{margin:4px 0 0;color:#44566a;font-size:15px}
input,button,select{font:inherit}input[type=text],input[type=password]{width:100%;padding:11px 13px;border:1.5px solid #c9d4dc;border-radius:10px;background:#fff;color:inherit}
input:focus,button:focus-visible,a:focus-visible{outline:3px solid #f5c518;outline-offset:2px}
button{padding:10px 16px;border-radius:10px;border:1.5px solid #c9d4dc;background:#fff;color:#14202b;font-weight:600;cursor:pointer}button:hover{border-color:#9fb0bd}
button.dark{background:#14202b;border-color:#14202b;color:#fff}button.dark:hover{background:#22364a}button.red{color:#c0392b;border-color:#e3b3ad}
.err{color:#8e2a1f;background:#fbe4e1;border-radius:10px;padding:10px 12px;margin:0 0 14px;font-size:14px}.ok{color:#09663f;background:#dcf2e8;border-radius:10px;padding:10px 12px;margin:0 0 14px;font-size:14px}`;
const REPLACED_MSG = 'You were signed out because this account signed in on another device.';
const BANNED_MSG = 'Warning: your account has been banned. Please connect to the admin.';
const LOGIN_HTML = (err) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Grabix · Sign in</title><style>${BASE_CSS}
body{min-height:100vh;display:grid;place-items:center}form{background:#fff;border:1px solid #c9d4dc;border-radius:18px;padding:32px;width:min(360px,calc(100% - 32px));box-shadow:0 24px 48px -30px rgba(20,32,43,.55)}
label{display:block;font-weight:600;font-size:14px;margin:20px 0 6px}form button{width:100%;margin-top:14px;padding:13px}</style></head>
<body><form method="POST" action="/login"><h1>Grabix</h1><p class="sub">Sign in with your password</p>${err ? `<p class="err" style="margin-top:16px">${esc(err)}</p>` : ''}<label for="pw">Password</label><input id="pw" type="password" name="password" autofocus autocomplete="current-password"><button class="dark">Sign in</button></form></body></html>`;

function adminPage(me, flash, reports = {}) {
  const rows = users.map((u) => {
    const r = reports[u.id] || { orders: [], events: [] };
    const state = u.banned ? '<span class="tag off">banned</span>' : r.watching ? '<span class="tag on">watching for stock</span>' : r.running ? '<span class="tag on">engine on, nothing running</span>' : '<span class="tag">idle</span>';
    const orders = (r.orders || []).slice(0, 6).map((o) => `<li><strong>${esc(o.orderRef || 'placed')}</strong> · ${esc(o.targetName || '')} · ${esc(o.accountName || '')} · ${esc(fmtTime(o.at))}</li>`).join('') || '<li class="muted">No orders yet.</li>';
    const events = (r.events || []).map((e) => `<li class="ev ${esc(e.kind || '')}"><time>${esc(fmtTime(e.at))}</time> ${esc(e.text)}</li>`).join('') || '<li class="muted">No activity yet.</li>';
    return `<tr><td><strong>${esc(u.name)}</strong><br>${state}</td>
<td>${plural(r.accounts ?? 0, 'account')}<br>${plural(r.products ?? 0, 'product')}<br>${plural((r.orders || []).length, 'order')}</td>
<td>${u.lastLogin ? esc(fmtTime(u.lastLogin)) : 'never'}</td>
<td class="acts"><a class="btn dark" href="/admin/view/${u.id}">Open workspace</a>
${r.watching || r.running ? `<form method="POST" action="/admin/users/${u.id}/stop"><button>Stop run</button></form>` : ''}
<form method="POST" action="/admin/users/${u.id}/reset"><button title="Make a new password">New password</button></form>
<form method="POST" action="/admin/users/${u.id}/toggle"><button class="${u.banned ? '' : 'red'}">${u.banned ? 'Unban' : 'Ban'}</button></form>
<form method="POST" action="/admin/users/${u.id}/delete" class="del"><input type="text" name="confirm" placeholder="type name to delete" size="14" autocomplete="off"><button class="red">Delete</button></form></td></tr>
<tr class="rep"><td colspan="4"><details><summary>Report: orders and recent activity</summary><div class="two"><div><h3>Orders placed</h3><ul>${orders}</ul></div><div><h3>Latest activity</h3><ul>${events}</ul></div></div></details></td></tr>`;
  }).join('') || '<tr><td colspan="4" class="muted">No team members yet. Add the first one below.</td></tr>';
  const blocked = [...attempts].filter(([, a]) => a.blockedUntil > Date.now()).map(([ip, a]) => `<tr><td>${esc(ip)}</td><td>${Math.ceil((a.blockedUntil - Date.now()) / 60000)} min left</td><td><form method="POST" action="/admin/unblock"><input type="hidden" name="ip" value="${esc(ip)}"><button>Unblock</button></form></td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Grabix · Admin</title><style>${BASE_CSS}
.wrap{max-width:1000px;margin:0 auto;padding:24px 16px 80px}header{display:flex;justify-content:space-between;align-items:center;margin-bottom:22px;gap:12px;flex-wrap:wrap}
.card{background:#fff;border:1px solid #c9d4dc;border-radius:16px;padding:22px;margin-bottom:18px;box-shadow:0 18px 36px -30px rgba(20,32,43,.5)}
table{width:100%;border-collapse:collapse;margin-top:12px}td,th{text-align:left;padding:10px 8px;border-bottom:1px dashed #c9d4dc;vertical-align:top}th{font-size:13px;color:#44566a}tr.rep td{border-bottom:2px solid #e6ecf0;padding-top:0}
.acts{display:flex;gap:8px;flex-wrap:wrap}.acts form{margin:0;display:flex;gap:6px}.muted{color:#44566a}.tag{font-size:12px;font-weight:700;border-radius:99px;padding:3px 9px;background:#eef2f5;color:#44566a;display:inline-block;margin-top:4px}.tag.on{background:#dcf2e8;color:#09663f}.tag.off{background:#fbe4e1;color:#8e2a1f}
a.btn{display:inline-block;padding:10px 16px;border-radius:10px;border:1.5px solid #14202b;background:#14202b;color:#fff;font-weight:600;text-decoration:none}
.pw{font:700 22px ui-monospace,Consolas,monospace;background:#fff8d6;border:1.5px dashed #d98a00;border-radius:10px;padding:10px 14px;display:inline-block;margin:6px 0;user-select:all}
.row{display:flex;gap:10px;margin-top:12px}.row input{flex:1}a.back{color:#0b7a53;font-weight:600;text-decoration:none}
details summary{cursor:pointer;font-weight:600;color:#0b7a53;padding:4px 0}.two{display:grid;grid-template-columns:1fr 1fr;gap:18px}@media(max-width:760px){.two{grid-template-columns:1fr}}
h3{font-size:14px;margin:10px 0 6px}ul{margin:0;padding-left:18px;font-size:14px}li.ev{list-style:none;margin-left:-18px;padding:3px 0;border-bottom:1px dotted #dfe6eb}li.ev time{color:#44566a;font-size:12px;margin-right:6px}li.ev.err{color:#8e2a1f}li.ev.ok{color:#09663f}</style></head><body><div class="wrap">
<header><div><h1>Admin</h1><p class="sub">Signed in as ${esc(me.name)}</p></div><div><a class="back" href="/admin/view/self">Open my workspace</a> · <a class="back" style="color:#44566a" href="/logout">Sign out</a></div></header>
${flash ? `<div class="${flash.kind === 'err' ? 'err' : 'ok'}">${flash.html}</div>` : ''}
<section class="card"><h2>Team</h2><p class="sub">Everyone signs in with just a password and has their own accounts, products, cards and runs. Use "Open workspace" to see exactly what they see and start or stop anything for them.</p>
<table><tr><th>Name</th><th>What they have</th><th>Last sign-in</th><th></th></tr>${rows}</table>
<form method="POST" action="/admin/users/add" class="row"><input type="text" name="name" placeholder="New person's name (e.g. Rahul)" maxlength="40" required><button class="dark">Add person</button></form></section>
<section class="card"><h2>Proxy for everyone</h2><p class="sub">${config.proxy ? `All Flipkart requests currently go through <strong>${esc(maskProxy(config.proxy))}</strong>.` : 'No proxy is set. Requests leave directly from this server.'} Format: <code>http://user:password@host:port</code></p>
<form method="POST" action="/admin/proxy"><div class="row"><input type="text" name="proxy" placeholder="http://user:password@host:port" value="" autocomplete="off"><button name="do" value="test">Test</button><button class="dark" name="do" value="save">Save and apply</button>${config.proxy ? '<button class="red" name="do" value="clear">Remove proxy</button>' : ''}</div>
<p class="sub">"Test" shows the IP address Flipkart will see. Saving restarts everyone's engine, which stops any run in progress. Leave the box empty with "Test" to test the saved proxy.</p></form></section>
${blocked ? `<section class="card"><h2>Blocked IP addresses</h2><p class="sub">Blocked after ${MAX_FAILS} wrong passwords.</p><table>${blocked}</table></section>` : ''}
</div></body></html>`;
}

// ─── server ──────────────────────────────────────────────────────────────
const sameOrigin = (req) => {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const o = req.headers.origin; if (!o) return true;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
};
function setFlash(s, kind, html) { s.session.flash = { kind, html }; }
const takeFlash = (s) => { const f = s.session.flash; delete s.session.flash; return f; };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/healthz') return send(res, 200, 'ok', 'text/plain');

    if (p === '/login') {
      const ip = clientIp(req);
      const noticeCookie = parseCookies(req).grabix_notice; const notice = noticeCookie === 'banned';
      if (req.method === 'POST') {
        if (!sameOrigin(req)) return send(res, 403, LOGIN_HTML('Request blocked.'));
        const mins = blockedMinutes(ip);
        if (mins) return send(res, 429, LOGIN_HTML(`Too many wrong passwords. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`));
        const pw = new URLSearchParams(await readBody(req, 4096)).get('password') || '';
        const found = pw ? checkPassword(pw) : null;
        if (found?.user) {
          attempts.delete(ip);
          if (found.user.id !== 'admin') endOtherSessions(found.user.id);   // one device at a time; the admin can use many
          const token = crypto.randomBytes(32).toString('base64url');
          sessions.set(token, { userId: found.user.id, exp: Date.now() + SESSION_TTL });
          if (found.user.id !== 'admin') { const u = users.find((x) => x.id === found.user.id); u.lastLogin = Date.now(); saveUsers(); }
          console.log(`[login] ${found.user.name} from ${ip}`);
          return redirect(res, '/', { 'Set-Cookie': `grabix_sess=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${isHttps(req) ? '; Secure' : ''}` });
        }
        if (found?.disabled) return send(res, 403, LOGIN_HTML(BANNED_MSG));
        const a = recordFail(ip);
        console.warn(`[login] wrong password from ${ip}${a.blockedUntil > Date.now() ? ` — blocked for ${Math.round(BLOCK_MS / 60000)} min` : ''}`);
        if (a.blockedUntil > Date.now()) return send(res, 429, LOGIN_HTML(`Too many wrong passwords. This device is blocked for ${Math.round(BLOCK_MS / 60000)} minutes.`));
        return send(res, 401, LOGIN_HTML(`Wrong password. ${MAX_FAILS - a.fails} ${MAX_FAILS - a.fails === 1 ? 'try' : 'tries'} left.`));
      }
      const cur = sessionOf(req);
      if (cur && !cur.banned) return redirect(res, '/');
      const mins = blockedMinutes(ip);
      const msg = mins ? `This device is blocked for ${mins} more minute${mins === 1 ? '' : 's'}.` : (notice || cur?.banned) ? BANNED_MSG : noticeCookie === 'replaced' ? REPLACED_MSG : '';
      return send(res, mins ? 429 : 200, LOGIN_HTML(msg), 'text/html; charset=utf-8', { 'Set-Cookie': 'grabix_notice=; Max-Age=0; Path=/' });
    }
    if (p === '/logout') { const s = sessionOf(req); if (s?.token) sessions.delete(s.token); return redirect(res, '/login', { 'Set-Cookie': 'grabix_sess=; Max-Age=0; Path=/' }); }

    const me = sessionOf(req);
    if (me?.banned) {
      const clear = ['grabix_sess=; Max-Age=0; Path=/', 'grabix_notice=banned; Max-Age=300; Path=/; SameSite=Strict'];
      if (p.startsWith('/api/') || p.startsWith('/pay/')) return send(res, 401, JSON.stringify({ ok: false, banned: true, error: BANNED_MSG }), 'application/json', { 'Set-Cookie': clear });
      return redirect(res, '/login', { 'Set-Cookie': clear });
    }
    if (!me) {
      const oldTok = parseCookies(req).grabix_sess;
      const wasReplaced = oldTok && replaced.has(oldTok);
      const hdr = wasReplaced ? { 'Set-Cookie': ['grabix_sess=; Max-Age=0; Path=/', 'grabix_notice=replaced; Max-Age=300; Path=/; SameSite=Strict'] } : {};
      if (p.startsWith('/api/') || p.startsWith('/pay/')) return send(res, 401, JSON.stringify({ ok: false, replaced: !!wasReplaced, error: wasReplaced ? REPLACED_MSG : 'Not signed in' }), 'application/json', hdr);
      if (wasReplaced) return redirect(res, '/login', hdr);
      return redirect(res, '/login');
    }

    // ── admin panel ──
    if (p === '/admin' || p.startsWith('/admin/')) {
      if (!me.user.admin) return send(res, 403, '<body style="font:16px system-ui;padding:40px">Only the admin can open this page. <a href="/">Go back</a></body>');
      if (req.method === 'GET' && p === '/admin') return send(res, 200, adminPage(me.user, takeFlash(me), await buildReports()));
      let vm;
      if (req.method === 'GET' && (vm = p.match(/^\/admin\/view\/(self|u[0-9a-f]+)$/))) {
        if (vm[1] === 'self') delete me.session.viewAs;
        else if (users.some((x) => x.id === vm[1])) me.session.viewAs = vm[1];
        return redirect(res, '/');
      }
      if (req.method !== 'POST') return send(res, 404, 'Not found', 'text/plain');
      if (!sameOrigin(req)) return send(res, 403, 'Blocked', 'text/plain');
      const form = new URLSearchParams(await readBody(req));
      const back = () => redirect(res, '/admin');
      let m;
      if (p === '/admin/users/add') {
        const name = (form.get('name') || '').trim().slice(0, 40);
        if (!name) { setFlash(me, 'err', 'Type a name first.'); return back(); }
        if (users.some((u) => u.name.toLowerCase() === name.toLowerCase())) { setFlash(me, 'err', `There is already someone called ${esc(name)}.`); return back(); }
        let pw; do { pw = newPassword(); } while (safeEqual(pw, ADMIN_PASSWORD.value) || users.some((u) => crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex'))));
        const salt = crypto.randomBytes(16).toString('hex');
        users.push({ id: 'u' + crypto.randomBytes(5).toString('hex'), name, salt, hash: hashPw(pw, salt), banned: false, createdAt: Date.now(), lastLogin: null });
        saveUsers();
        setFlash(me, 'ok', `Added <strong>${esc(name)}</strong>. Their password (shown only once, copy it now):<br><span class="pw">${esc(pw)}</span>`);
        return back();
      }
      if ((m = p.match(/^\/admin\/users\/(u[0-9a-f]+)\/(reset|toggle|delete|stop)$/))) {
        const u = users.find((x) => x.id === m[1]);
        if (!u) { setFlash(me, 'err', 'That person no longer exists.'); return back(); }
        if (m[2] === 'reset') {
          let pw; do { pw = newPassword(); } while (safeEqual(pw, ADMIN_PASSWORD.value) || users.some((x) => crypto.timingSafeEqual(Buffer.from(hashPw(pw, x.salt), 'hex'), Buffer.from(x.hash, 'hex'))));
          u.salt = crypto.randomBytes(16).toString('hex'); u.hash = hashPw(pw, u.salt); saveUsers(); dropSessionsOf(u.id);
          setFlash(me, 'ok', `New password for <strong>${esc(u.name)}</strong> (shown only once, copy it now):<br><span class="pw">${esc(pw)}</span>`);
        } else if (m[2] === 'stop') {
          const w = workers.get(u.id)?.entry;
          if (w && !w.dead) { await workerCall(w, 'targets:close'); setFlash(me, 'ok', `Stopped everything ${esc(u.name)} had running.`); }
          else setFlash(me, 'ok', `${esc(u.name)} has nothing running.`);
        } else if (m[2] === 'toggle') {
          u.banned = !u.banned; saveUsers();
          if (u.banned) await stopWorker(u.id);   // stops every run of theirs; their next click signs them out with a warning
          setFlash(me, 'ok', u.banned ? `${esc(u.name)} is <strong>banned</strong>. Their engine and all running jobs were stopped, and they are signed out. When they try to sign in they see a warning to contact you.` : `${esc(u.name)} is unbanned and can sign in again.`);
        } else {
          if ((form.get('confirm') || '').trim().toLowerCase() !== u.name.toLowerCase()) { setFlash(me, 'err', `To delete ${esc(u.name)}, type their name in the box next to Delete. This erases their accounts, cards and data.`); return back(); }
          dropSessionsOf(u.id); for (const sx of sessions.values()) if (sx.viewAs === u.id) delete sx.viewAs; await stopWorker(u.id);
          fs.rmSync(dirOf(u), { recursive: true, force: true });
          users = users.filter((x) => x.id !== u.id); saveUsers();
          setFlash(me, 'ok', `Deleted ${esc(u.name)} and all their data.`);
        }
        return back();
      }
      if (p === '/admin/unblock') { attempts.delete((form.get('ip') || '').trim()); setFlash(me, 'ok', 'Unblocked.'); return back(); }
      if (p === '/admin/proxy') {
        const action = form.get('do');
        const typed = (form.get('proxy') || '').trim();
        if (action === 'clear') { config.proxy = ''; saveConfig(); await stopAllWorkers(); setFlash(me, 'ok', 'Proxy removed. Everyone\'s engine restarted and now connects directly.'); return back(); }
        const parsed = parseProxy(typed || (action === 'test' ? config.proxy : ''));
        if (!parsed.ok) { setFlash(me, 'err', esc(parsed.error)); return back(); }
        if (action === 'test') {
          const r = await testProxy(parsed.url);
          if (!r.ok) setFlash(me, 'err', esc(r.error));
          else setFlash(me, 'ok', `Proxy works. Flipkart will see the IP <strong>${esc(r.ip)}</strong> (${r.ms} ms). Flipkart answered: ${r.flipkart ? `HTTP ${r.flipkart}` : `no answer (${esc(r.flipkartError)})`}.`);
          return back();
        }
        if (!parsed.url) { setFlash(me, 'err', 'Type a proxy address, or press "Remove proxy".'); return back(); }
        config.proxy = parsed.url; saveConfig(); await stopAllWorkers();
        setFlash(me, 'ok', `Proxy saved: ${esc(maskProxy(parsed.url))}. Everyone's engine was restarted and now uses it.`);
        return back();
      }
      return send(res, 404, 'Not found', 'text/plain');
    }

    // ── everything else belongs to the signed-in person's own engine ──
    let target = me.user;
    if (me.user.admin && me.session.viewAs) {
      const v = users.find((x) => x.id === me.session.viewAs);
      if (v) target = { id: v.id, name: v.name, admin: false }; else delete me.session.viewAs;
    }
    return forward(req, res, target, me.user);
  } catch (err) {
    console.error('[gateway]', p, err.message);
    if (!res.headersSent) send(res, 500, 'Something went wrong.', 'text/plain; charset=utf-8');
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Grabix listening on http://${HOST}:${PORT}`);
  console.log(`Data folder: ${DATA_DIR}  ·  team members: ${users.length}  ·  proxy: ${config.proxy ? maskProxy(config.proxy) : 'none'}`);
  if (ADMIN_PASSWORD.generated) console.log(`\n  First run: admin password is ${ADMIN_PASSWORD.value}\n  (saved in ${ADMIN_PASSWORD.from}; set GRABIX_ADMIN_PASSWORD to choose your own)\n`);
  else console.log(`Admin password comes from ${ADMIN_PASSWORD.from}`);
  if (!process.env.SNIPE_SECRET) console.log('Note: SNIPE_SECRET is not set. Team members\' cards are saved (a key is made for you), but the admin\'s own saved cards are kept in memory only.');
});

let closing = false;
async function shutdown() { if (closing) return; closing = true; await Promise.race([stopAllWorkers(), sleep(5000)]); process.exit(0); }
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, shutdown);
