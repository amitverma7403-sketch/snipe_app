# Snipe Desktop

This is a separate Electron desktop control surface for the Snipe workflow. It keeps its own local profile and opens Flipkart in Electron windows, so the browser session used by the app is independent from Chrome.

## Run

```powershell
npm install
npm start
```

Use **Open session** once to sign in to Flipkart, add product URLs containing `pid`, configure the runtime, and engage. Targets are tracked through the Flipkart API in the Electron main process; product pages are not opened. When checkout returns a Flipkart payment URL, Snipe opens only that payment page in a separate window for the target/account. Stopping the lanes closes payment windows.

## Important architecture note

The checkout engine is now migrated into `engine/checkout.js`. Electron supplies a compatibility bridge for the engine's cookie and runtime calls, and the dispatcher runs independent target/account jobs concurrently with a bounded worker pool. Payment modes that require user interaction still open Flipkart's own payment UI; the app does not store CVV or silently bypass OTP/3DS.

The lane dispatcher is isolated in `main.js`, so the current checkout engine can be ported behind that boundary later without changing the desktop UI. The existing extension remains untouched.

## Running on a Linux VPS

Snipe is an Electron (GUI) app, so a headless server needs a virtual display.

```bash
# Ubuntu/Debian system libraries Electron needs
sudo apt update && sudo apt install -y xvfb libgtk-3-0 libnss3 libxss1 libasound2t64 libgbm1 libxtst6 xauth

# Node 20+ (example using NodeSource)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs

git clone <your-repo-url> snipe_app && cd snipe_app
npm install
npm run start:vps          # xvfb-run -a electron . --no-sandbox
```

Notes:

- **First-time setup needs a visible window** (OTP login, "Open session", settings). Use a VNC/RDP session
  (`x11vnc` or `xrdp`) once, or do the setup on your PC and use **Export data** / **Import data** to move
  accounts, targets and settings to the VPS.
- **Keep it alive** with `pm2` or a systemd service wrapping `npm run start:vps`.
- **No OS keyring on a server:** card number and CVV are then kept in memory only and are *not* written to disk.
  Cookies, Telegram token and IMAP password are stored in the state file (owner-only permissions, `0600`).
  Keep the VPS locked down (key-only SSH, firewall).
- Pick a VPS region close to Flipkart (India/Mumbai) for lower poll latency. Datacenter IPs may be
  challenged or blocked by Flipkart more often than home connections.
- State lives in `~/.config/Snipe Desktop/snipe-state.json`. Never commit it.

## Web mode (recommended for a VPS — no VNC, no Electron)

`web/server.js` runs the same checkout engine as a plain Node server and serves the same screen in your browser,
behind a password login.

```bash
git pull && npm install --omit=dev      # --omit=dev skips downloading Electron
npm run web                             # or: pm2 start web/server.js --name snipe-web
```

- First start prints a generated password (also saved in `~/.snipe-web/password.txt`). Set `SNIPE_PASSWORD` to choose your own.
- Listens on `127.0.0.1:8787` only. Put an HTTPS reverse proxy in front (CloudPanel / nginx) or use an SSH tunnel.
- Data lives in `~/.snipe-web/` (cookies, tokens encrypted with AES-256-GCM). Set `SNIPE_SECRET` to also allow saved cards.
- Log in to Flipkart with **ACCOUNTS → LOGIN VIA OTP** (or PASTE COOKIES). "Open session" / "Capture current" are desktop-only.
- UPI QR codes appear on the page. Card/netbank/manual payments show an **OPEN PAYMENT PAGE** button.
- Env vars: `PORT`, `HOST`, `SNIPE_DATA`, `SNIPE_PASSWORD`, `SNIPE_SECRET`.
