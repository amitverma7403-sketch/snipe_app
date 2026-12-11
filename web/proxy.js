'use strict';
// Outgoing proxy support. Used by the worker (applyProxy) and the admin "Test proxy" button.
let undici = null;
try { undici = require('undici'); } catch { /* optional until npm install is run */ }

function parseProxy(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: true, url: '' };
  let u;
  try { u = new URL(/^[a-z]+:\/\//i.test(text) ? text : `http://${text}`); } catch { return { ok: false, error: 'That is not a valid proxy address.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'Use an http:// or https:// proxy. SOCKS is not supported.' };
  if (!u.hostname) return { ok: false, error: 'The proxy address has no host.' };
  return { ok: true, url: u.toString().replace(/\/$/, '') };
}

function maskProxy(raw) {
  try { const u = new URL(raw); return `${u.protocol}//${u.username ? '***@' : ''}${u.host}`; } catch { return ''; }
}

// Makes every fetch() in this process go through the proxy (empty = direct).
function applyProxy(raw) {
  const p = parseProxy(raw);
  if (!p.ok || !p.url) return false;
  if (!undici) { console.warn('[proxy] "undici" is not installed; run npm install. Going direct.'); return false; }
  undici.setGlobalDispatcher(new undici.ProxyAgent(p.url));
  console.log(`[proxy] all requests go through ${maskProxy(p.url)}`);
  return true;
}

// Checks a proxy: what IP the world sees, and whether Flipkart answers through it.
async function testProxy(raw) {
  const p = parseProxy(raw);
  if (!p.ok) return { ok: false, error: p.error };
  if (!p.url) return { ok: false, error: 'Type a proxy address first.' };
  if (!undici) return { ok: false, error: 'Run npm install on the server first (the "undici" package is missing).' };
  const dispatcher = new undici.ProxyAgent(p.url);
  const out = { ok: true };
  try {
    const t0 = Date.now();
    const r = await undici.fetch('https://api.ipify.org?format=json', { dispatcher, signal: AbortSignal.timeout(12000) });
    out.ip = (await r.json()).ip; out.ms = Date.now() - t0;
  } catch (e) { return { ok: false, error: `Could not connect through this proxy: ${e?.cause?.code || e?.cause?.message || e.message}` }; }
  try {
    const r = await undici.fetch('https://www.flipkart.com/', { dispatcher, method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(12000) });
    out.flipkart = r.status;
  } catch (e) { out.flipkartError = e?.cause?.code || e.message; }
  return out;
}

module.exports = { parseProxy, maskProxy, applyProxy, testProxy };
