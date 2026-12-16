// Year Budget, optional sync between devices through the buyer's own Google Drive.
// One file per Google account: appDataFolder/budget.json = { v, updatedAt, device, data }.
// Loaded only when sync-config.js has a client id and the buyer uses the account card.

let backend = null, user = null, hooks = null, timer = null, busy = false, again = false, started = false, tapShown = false;
const META = 'abp.sync';
const meta = {
  get() { try { return JSON.parse(localStorage.getItem(META)) || {}; } catch (e) { return {}; } },
  set(m) { try { localStorage.setItem(META, JSON.stringify(m)); } catch (e) {} },
};
const device = (() => {
  try { let d = localStorage.getItem('abp.device'); if (!d) { d = Math.random().toString(36).slice(2, 10); localStorage.setItem('abp.device', d); } return d; }
  catch (e) { return 'unknown'; }
})();

// Google Drive backend: the budget lives in the buyer's own Drive, in the hidden app folder
// (scope drive.appdata: the app sees only its own file, never the rest of their Drive).
// Sign-in uses Google Identity Services (token model). Tokens last about an hour; after that a tap
// ("Sync now" or the toast button) gets a new one, because browsers block popups without a tap.
async function driveBackend(cfg) {
  const APPDATA = 'https://www.googleapis.com/auth/drive.appdata';
  const SKEY = 'abp.gdrive';
  const err = code => Object.assign(new Error(code), { code });
  await new Promise((res, rej) => {
    if (window.google && window.google.accounts && window.google.accounts.oauth2) return res();
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client'; s.async = true;
    s.onload = res; s.onerror = () => rej(err('auth/network-request-failed'));
    document.head.appendChild(s);
  });
  // Not `google`: that name is this module's own export below.
  const GA = () => window.google.accounts;
  const saved = () => { try { return JSON.parse(localStorage.getItem(SKEY)) || null; } catch (e) { return null; } };
  let cb = null, fileId = null, tok = null;
  const sv = saved(); if (sv && sv.tok && sv.exp > Date.now()) tok = { tok: sv.tok, exp: sv.exp };
  const tc = GA().oauth2.initTokenClient({ client_id: cfg.clientId, scope: APPDATA + ' openid email', callback: () => {} });
  const ask = (prompt, hint) => new Promise((res, rej) => {
    tc.callback = r => r.error ? rej(err(r.error === 'access_denied' ? 'auth/popup-closed-by-user' : 'auth/' + r.error)) : res(r);
    tc.error_callback = e => rej(err(e.type === 'popup_closed' ? 'auth/popup-closed-by-user' : e.type === 'popup_failed_to_open' ? 'app/google-unavailable' : 'auth/' + e.type));
    tc.requestAccessToken(hint ? { prompt, login_hint: hint } : { prompt });
  });
  async function take(r) {
    if (!GA().oauth2.hasGrantedAllScopes(r, APPDATA)) throw err('app/drive-not-allowed');
    const t = { tok: r.access_token, exp: Date.now() + (Number(r.expires_in || 3600) - 120) * 1000 };
    let me; try { me = await (await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: 'Bearer ' + t.tok } })).json(); }
    catch (e) { throw err('auth/network-request-failed'); }
    const u = { uid: me.sub, email: me.email || '', name: me.name || '' };
    tok = t; localStorage.setItem(SKEY, JSON.stringify({ ...t, user: u }));
    return u;
  }
  async function api(url, init = {}) {
    if (!tok || tok.exp < Date.now()) throw err('auth/needs-tap');
    let r; try { r = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: 'Bearer ' + tok.tok } }); }
    catch (e) { throw err('auth/network-request-failed'); }
    if (r.status === 401) { tok = null; throw err('auth/needs-tap'); }
    if (!r.ok) throw err('sync/failed');
    return r;
  }
  async function find() {
    if (fileId) return fileId;
    const q = encodeURIComponent("name='budget.json' and trashed=false");
    const r = await api('https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&fields=files(id)&q=' + q);
    const f = (await r.json()).files || [];
    return (fileId = f[0] ? f[0].id : null);
  }
  return {
    onUser(f) { cb = f; const s = saved(); setTimeout(() => f(s && s.user || null), 0); },
    async google() { const u = await take(await ask('select_account')); fileId = null; cb(u); },
    async refresh() { const s = saved(); await take(await ask('', s && s.user && s.user.email)); },
    async out() {
      const t = tok; tok = null; fileId = null; localStorage.removeItem(SKEY);
      if (t) try { GA().oauth2.revoke(t.tok, () => {}); } catch (e) {}
      cb(null);
    },
    async get() { const id = await find(); if (!id) return null; return (await api('https://www.googleapis.com/drive/v3/files/' + id + '?alt=media')).json(); },
    async put(uid, doc) {
      const id = await find(); const body = JSON.stringify(doc);
      if (id) { await api('https://www.googleapis.com/upload/drive/v3/files/' + id + '?uploadType=media', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body }); return; }
      const b = 'ybp' + Math.random().toString(36).slice(2);
      const md = JSON.stringify({ name: 'budget.json', parents: ['appDataFolder'], mimeType: 'application/json' });
      const r = await api('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
        method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + b },
        body: `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${md}\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${b}--`,
      });
      fileId = (await r.json()).id;
    },
    async del() { const id = await find(); if (id) await api('https://www.googleapis.com/drive/v3/files/' + id, { method: 'DELETE' }); fileId = null; },
  };
}

// Test double: same interface, talks to a tiny HTTP store (tests/sync.py). Never used by buyers.
function mockBackend(cfg) {
  let cb = null;
  const KEY = 'abp.mockuser';
  const set = u => { if (u) localStorage.setItem(KEY, JSON.stringify(u)); else localStorage.removeItem(KEY); cb && cb(u); };
  const uidOf = e => 'u_' + String(e).toLowerCase().replace(/[^a-z0-9]/g, '');
  const err = code => Object.assign(new Error(code), { code });
  const call = async (uid, init) => {
    let r; try { r = await fetch(cfg.mock + uid, init); } catch (e) { throw err('auth/network-request-failed'); }
    return r;
  };
  return {
    onUser(f) { cb = f; setTimeout(() => { if (user) return; let u = null; try { u = JSON.parse(localStorage.getItem(KEY)); } catch (e) {} f(u); }, 0); },
    async google() {
      const e = localStorage.getItem('abp.mockpick'); if (!e) throw err('auth/popup-closed-by-user');
      localStorage.removeItem('abp.mockexpired'); set({ uid: uidOf(e), email: e, name: '' });
    },
    async refresh() { localStorage.removeItem('abp.mockexpired'); },
    async out() { set(null); },
    async get(uid) { if (localStorage.getItem('abp.mockexpired')) throw err('auth/needs-tap'); const r = await call(uid); if (!r.ok) throw err('sync/failed'); return r.json(); },
    async put(uid, doc) { if (localStorage.getItem('abp.mockexpired')) throw err('auth/needs-tap'); const r = await call(uid, { method: 'PUT', body: JSON.stringify(doc) }); if (!r.ok) throw err('sync/failed'); },
    async del(uid) { await call(uid, { method: 'DELETE' }); },
  };
}

function status(s) { lastStatus = s; hooks.status(s, meta.get().last || 0); }

async function apply(remote, msg) {
  hooks.keepCopy();
  hooks.setState(JSON.parse(remote.data));
  const m = meta.get(); m.base = remote.updatedAt; m.dirty = false; m.mod = remote.updatedAt; m.last = Date.now(); meta.set(m);
  hooks.changed(msg);
}

async function push(m) {
  const mod = m.mod || Date.now();
  await backend.put(user.uid, { v: 1, updatedAt: mod, device, data: hooks.getState() });
  m.base = mod; m.mod = mod; m.dirty = false; m.last = Date.now(); meta.set(m);
}

// First time this device meets this account.
async function first() {
  status('syncing');
  const remote = await backend.get(user.uid);
  const m = { uid: user.uid, base: 0, dirty: false, mod: 0, last: 0 };
  meta.set(m);
  const real = hooks.hasReal();
  if (!remote) { if (real) { m.mod = Date.now(); await push(m); } }
  else if (!real) await apply(remote, 'Your budget is here');
  else if (remote.data === hooks.getState()) { m.base = m.mod = remote.updatedAt; m.last = Date.now(); meta.set(m); }
  else {
    const pick = await hooks.choose(remote.updatedAt);
    if (pick === 'account') await apply(remote, 'Your budget from your account is here');
    else { m.mod = Date.now(); await push(m); }
  }
  status('ok');
}

export async function syncNow() {
  if (!user || !backend) return;
  if (busy) { again = true; return; }
  busy = true;
  try {
    status('syncing');
    const m = meta.get();
    if (m.uid !== user.uid) { await first(); return; }
    const remote = await backend.get(user.uid);
    const newer = remote && remote.updatedAt > (m.base || 0);
    if (m.dirty && hooks.hasReal()) {
      if (newer && remote.updatedAt > (m.mod || 0)) await apply(remote, 'Updated from your other device');
      else await push(m);
    } else if (newer) await apply(remote, 'Updated from your other device');
    else if (!remote && hooks.hasReal()) { m.mod = m.mod || Date.now(); await push(m); }
    else { m.last = Date.now(); meta.set(m); }
    status('ok');
  } catch (e) { fail(e); } finally {
    busy = false;
    if (again) { again = false; setTimeout(syncNow, 50); }
  }
}

function fail(e) {
  if (e && e.code === 'auth/needs-tap') {
    status('tap');
    if (!tapShown) { tapShown = true; hooks.needTap(); }
    return;
  }
  status(navigator.onLine ? 'error' : 'offline');
  if (!/network|sync\/failed|unavailable/.test((e && (e.code || e.message)) || '')) hooks.error(e);
}

// Call from a tap: gets a fresh Google token if needed (popups need a tap), then syncs.
export async function resume() {
  if (!user || !backend) return;
  if (ACCT_TAP()) { try { await backend.refresh(); tapShown = false; } catch (e) { hooks.error(e); return; } }
  await syncNow();
}
const ACCT_TAP = () => lastStatus === 'tap';
let lastStatus = 'out';

export function markDirty() {
  if (!user) return;
  const m = meta.get(); m.dirty = true; m.mod = Date.now(); meta.set(m);
  clearTimeout(timer); timer = setTimeout(syncNow, 1500);
}

export async function start(cfg, h) {
  hooks = h;
  if (started) return;
  backend = cfg.mock ? mockBackend(cfg) : await driveBackend(cfg);
  started = true;
  backend.onUser(async u => {
    user = u;
    hooks.user(u);
    if (!u) { status('out'); return; }
    try { if (meta.get().uid !== u.uid) { busy = true; try { await first(); } finally { busy = false; } } else await syncNow(); }
    catch (e) { fail(e); }
  });
  addEventListener('online', () => syncNow());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
  setInterval(() => { if (!document.hidden) syncNow(); }, 60000);
}

export const google = () => backend.google();
export async function signOut() { await backend.out(); meta.set({}); }
export async function deleteCloud() { if (user) await backend.del(user.uid); await signOut(); }
export const current = () => user;
