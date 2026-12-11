// Browser replacement for preload.js: exposes the same window.snipe API, but talks
// to web/server.js over fetch + Server-Sent Events. renderer.js runs unchanged.
(() => {
  const listeners = { event: [], lanes: [], 'upi-status': [], orders: [], metrics: [] };

  async function invoke(channel, ...args) {
    const res = await fetch('/api/invoke', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
      body: JSON.stringify({ channel, args }),
    });
    if (res.status === 401) { location.href = '/login'; return null; }
    const json = await res.json().catch(() => ({}));
    if (json.error && !('result' in json)) return { ok: false, error: json.error };
    return json.result;
  }
  const subscribe = (name) => (cb) => {
    listeners[name].push(cb);
    return () => { listeners[name] = listeners[name].filter((f) => f !== cb); };
  };

  // ── on-screen helpers: UPI QR + payment-page links ─────────────────────
  function ensureHost() {
    let host = document.getElementById('snipe-web-overlays');
    if (!host) {
      host = document.createElement('div');
      host.id = 'snipe-web-overlays';
      host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99999;display:flex;flex-direction:column;gap:10px;max-width:340px;font:12px ui-monospace,Consolas,monospace';
      document.body.appendChild(host);
    }
    return host;
  }
  const card = (id) => {
    const host = ensureHost();
    let el = document.getElementById(id);
    if (!el) {
      el = document.createElement('div');
      el.id = id;
      el.style.cssText = 'background:#14141a;border:1px solid #f59e0b;color:#e5e7eb;padding:12px;box-shadow:0 6px 24px #000a';
      host.appendChild(el);
    }
    return el;
  };
  const closeBtn = (el) => {
    const b = document.createElement('button');
    b.textContent = '✕';
    b.style.cssText = 'float:right;background:none;border:0;color:#9ca3af;cursor:pointer;font:inherit';
    b.onclick = () => el.remove();
    return b;
  };
  function showUpi(d) {
    const el = card(`upi-${d.targetId}`);
    el.textContent = '';
    el.appendChild(closeBtn(el));
    const h = document.createElement('div'); h.textContent = 'UPI PAYMENT · ' + (d.accountName || ''); h.style.cssText = 'color:#f59e0b;margin-bottom:8px;letter-spacing:1px';
    const box = document.createElement('div'); box.style.cssText = 'background:#fff;padding:10px;text-align:center';
    const img = document.createElement('img'); img.alt = 'UPI QR'; img.style.cssText = 'width:100%;max-width:260px;image-rendering:pixelated';
    const qr = d.qrCode || '';
    img.src = qr.startsWith('data:') ? qr : `data:image/png;base64,${qr}`;
    const sub = document.createElement('div'); sub.className = 'upi-sub'; sub.style.cssText = 'color:#555;margin-top:8px'; sub.textContent = d.pollingText || 'Scan to pay';
    box.append(img, sub);
    el.append(h, box);
    if (d.upiIntent) {
      const a = document.createElement('a'); a.href = d.upiIntent; a.textContent = 'OPEN UPI APP (on phone)';
      a.style.cssText = 'display:block;margin-top:8px;color:#f59e0b;text-align:center';
      el.appendChild(a);
    }
    el.dataset.box = '1';
  }
  function updateUpi(p) {
    const el = document.getElementById(`upi-${p.targetId}`);
    if (!el) return;
    const sub = el.querySelector('.upi-sub');
    const box = sub?.parentElement;
    if (p.kind === 'success') {
      if (box) { box.style.background = '#052e1a'; box.querySelector('img').style.display = 'none'; }
      if (sub) { sub.style.color = '#43d17a'; sub.textContent = p.orderRef ? `Paid · Order ${p.orderRef}` : 'Paid · order confirmed'; }
      setTimeout(() => el.remove(), 15000);
    } else if (p.kind === 'failed') {
      if (box) box.style.background = '#2a0a0a';
      if (sub) { sub.style.color = '#ff6b6b'; sub.textContent = `Failed · ${p.reason || 'payment did not complete'}`; }
    }
  }
  function showPay(d) {
    const el = card(`pay-${d.id}`);
    el.textContent = '';
    el.appendChild(closeBtn(el));
    const h = document.createElement('div'); h.textContent = 'PAYMENT READY'; h.style.cssText = 'color:#f59e0b;margin-bottom:6px;letter-spacing:1px';
    const t = document.createElement('div'); t.textContent = d.label || ''; t.style.marginBottom = '8px';
    const a = document.createElement('a'); a.href = d.url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'OPEN PAYMENT PAGE →';
    a.style.cssText = 'display:block;background:#f59e0b;color:#0a0a0b;text-align:center;padding:9px;text-decoration:none';
    const n = document.createElement('div'); n.textContent = 'If Flipkart asks you to sign in, log in with the same account in this browser.'; n.style.cssText = 'color:#9ca3af;margin-top:6px;font-size:11px';
    el.append(h, t, a, n);
    try { window.open(d.url, '_blank', 'noopener'); } catch {}
  }

  // ── server-sent events ────────────────────────────────────────────────
  function connect() {
    const es = new EventSource('/api/stream');
    const fan = (name) => (e) => { let d; try { d = JSON.parse(e.data); } catch { return; } for (const cb of listeners[name] || []) cb(d); };
    for (const name of Object.keys(listeners)) es.addEventListener(name, fan(name));
    es.addEventListener('upi', (e) => { try { showUpi(JSON.parse(e.data)); } catch {} });
    es.addEventListener('upi-status', (e) => { try { updateUpi(JSON.parse(e.data)); } catch {} });
    es.addEventListener('pay', (e) => { try { showPay(JSON.parse(e.data)); } catch {} });
    es.onerror = () => { /* browser auto-reconnects (retry: 2000) */ };
  }
  connect();

  function pickJsonFile() {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = '.json,application/json';
      input.onchange = async () => {
        const f = input.files?.[0];
        if (!f) return resolve(null);
        try { resolve(JSON.parse(await f.text())); } catch { resolve({ __error: 'File is not valid JSON' }); }
      };
      input.addEventListener('cancel', () => resolve(null));
      input.click();
    });
  }

  window.snipe = {
    getState: () => invoke('state:get'),
    saveState: (state) => invoke('state:save', state),
    captureCurrentAccount: () => invoke('account:capture-current'),
    parseAccountCookies: (raw) => invoke('account:parse-cookies', raw),
    sendLoginOtp: (phone) => invoke('login:send-otp', phone),
    verifyLoginOtp: (payload) => invoke('login:verify-otp', payload),
    cancelLogin: () => invoke('login:cancel'),
    importExtensionData: async () => {
      const raw = await pickJsonFile();
      if (!raw) return { ok: false, canceled: true };
      if (raw.__error) return { ok: false, error: raw.__error };
      return invoke('data:import', raw);
    },
    exportDesktopData: async () => {
      const r = await invoke('data:export-desktop');
      if (!r?.ok) return r;
      const blob = new Blob([JSON.stringify(r.state, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'snipe-backup.json'; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      return { ok: true, path: 'your Downloads folder (snipe-backup.json)' };
    },
    openSession: async () => {
      if (typeof toast === 'function') toast('Not needed in web mode — use ACCOUNTS → LOGIN VIA OTP or PASTE COOKIES', 'err');
      return true;
    },
    launch: (payload) => invoke('targets:launch', payload),
    stop: () => invoke('targets:close'),
    onEvent: subscribe('event'),
    onLanes: subscribe('lanes'),
    onUpiStatus: subscribe('upi-status'),
    stopLane: (id) => invoke('lanes:stop', id),
    pushAddressToAll: (a) => invoke('address:push-all', a),
    batchSendOtp: (items) => invoke('login:batch-send', items),
    batchVerifyOtp: (v) => invoke('login:batch-verify', v),
    imapTest: () => invoke('imap:test'),
    imapFetchOtps: (ids) => invoke('imap:fetch-otps', ids),
    testTelegram: () => invoke('telegram:test'),
    onMenuAction: () => () => {},
    onOrders: subscribe('orders'),
    onMetrics: subscribe('metrics'),
  };
})();
