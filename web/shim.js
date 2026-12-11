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
      host.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99999;display:flex;flex-direction:column;gap:10px;max-width:340px;font:600 14px "Bricolage Grotesque","Segoe UI",system-ui,sans-serif';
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
      el.style.cssText = 'background:#fff;border:1.5px solid #14202b;color:#14202b;border-radius:14px;padding:14px;box-shadow:0 14px 34px -14px rgba(20,32,43,.55)';
      host.appendChild(el);
    }
    return el;
  };
  const closeBtn = (el) => {
    const b = document.createElement('button');
    b.textContent = '✕';
    b.style.cssText = 'float:right;background:none;border:0;color:#44566a;cursor:pointer;font:inherit';
    b.onclick = () => el.remove();
    return b;
  };
  function showUpi(d) {
    const el = card(`upi-${d.targetId}`);
    el.textContent = '';
    el.appendChild(closeBtn(el));
    const h = document.createElement('div'); h.textContent = 'Pay with UPI: ' + (d.accountName || ''); h.style.cssText = 'font-weight:700;margin-bottom:8px';
    const box = document.createElement('div'); box.style.cssText = 'background:#fff;border:1px solid #c9d4dc;border-radius:10px;padding:10px;text-align:center';
    const img = document.createElement('img'); img.alt = 'UPI QR'; img.style.cssText = 'width:100%;max-width:260px;image-rendering:pixelated';
    const qr = d.qrCode || '';
    img.src = qr.startsWith('data:') ? qr : `data:image/png;base64,${qr}`;
    const sub = document.createElement('div'); sub.className = 'upi-sub'; sub.style.cssText = 'color:#44566a;margin-top:8px;font-weight:500'; sub.textContent = d.pollingText || 'Scan to pay';
    box.append(img, sub);
    el.append(h, box);
    if (d.upiIntent) {
      const a = document.createElement('a'); a.href = d.upiIntent; a.textContent = 'Open UPI app (on a phone)';
      a.style.cssText = 'display:block;margin-top:8px;color:#14202b;text-align:center;text-decoration:underline';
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
      if (box) { box.style.background = '#dcf2e8'; box.querySelector('img').style.display = 'none'; }
      if (sub) { sub.style.color = '#09663f'; sub.textContent = p.orderRef ? `Paid · Order ${p.orderRef}` : 'Paid · order confirmed'; }
      setTimeout(() => el.remove(), 15000);
    } else if (p.kind === 'failed') {
      if (box) box.style.background = '#fbe4e1';
      if (sub) { sub.style.color = '#8e2a1f'; sub.textContent = `Failed · ${p.reason || 'payment did not complete'}`; }
    }
  }
  function showPay(d) {
    const el = card(`pay-${d.id}`);
    el.textContent = '';
    el.appendChild(closeBtn(el));
    const h = document.createElement('div'); h.textContent = 'Payment is ready'; h.style.cssText = 'font-weight:700;margin-bottom:6px';
    const t = document.createElement('div'); t.textContent = d.label || ''; t.style.marginBottom = '8px';
    const a = document.createElement('a'); a.href = d.url; a.target = '_blank'; a.rel = 'noopener'; a.textContent = 'Open payment page';
    a.style.cssText = 'display:block;background:#0b7a53;color:#fff;text-align:center;padding:11px;border-radius:10px;text-decoration:none';
    const n = document.createElement('div'); n.textContent = 'If Flipkart asks you to sign in, use the same account in this browser.'; n.style.cssText = 'color:#44566a;margin-top:8px;font-size:13px;font-weight:500';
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

  document.documentElement.dataset.web = '1';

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
      a.href = URL.createObjectURL(blob); a.download = 'grabix-backup.json'; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      return { ok: true, path: 'your Downloads folder (grabix-backup.json)' };
    },
    trackingStatus: () => invoke('tracking:status'),
    openSession: async () => {
      if (typeof toast === 'function') toast('Not needed here. Use "Log in with OTP" in the Accounts step.', 'err');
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
