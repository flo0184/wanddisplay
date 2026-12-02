// Pooltechnik aus der iAquaLink-Cloud (Zodiac/Fluidra, z. B. eXO iQ Salzelektrolyse).
// Inoffizielle Schnittstelle – dieselbe, die auch die iAquaLink-App, Home Assistant und openHAB nutzen.
// Anmeldung mit den Zugangsdaten der App, danach wird der „Shadow“-Zustand jedes Geräts abgefragt.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const API_KEY = 'EOOEMOW4YR6QNB07';
const SIGNING_KEY = 'cj7iYKjiKxOqiLcN65PffA';
const MOCK = process.env.IAQUALINK_MOCK || '';
const URLS = {
  login: MOCK ? `${MOCK}/users/v1/login` : 'https://prod.zodiac-io.com/users/v1/login',
  refresh: MOCK ? `${MOCK}/users/v1/refresh` : 'https://prod.zodiac-io.com/users/v1/refresh',
  devices: MOCK ? `${MOCK}/v2/devices.json` : 'https://r-api.iaqualink.net/v2/devices.json',
  shadow: (serial) => `${MOCK || 'https://prod.zodiac-io.com'}/devices/v1/${encodeURIComponent(serial)}/shadow`,
};
const HEADERS = { 'user-agent': 'okhttp/3.14.7', 'content-type': 'application/json' };

class PoolError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function createPool(cfg = {}, { cacheFile = path.join(process.env.DASHBOARD_DATA || __dirname, 'pool-cache.json') } = {}) {
  const interval = Math.max(30, Number(cfg.interval) || 90) * 1000;
  const auth = { idToken: '', refreshToken: '', userId: '' };
  let systems = null; // [{ serial, type, name }]
  let systemsAt = 0;
  const state = new Map(); // serial -> { shadow, at }
  let lastError = null;
  let lastAttempt = 0;
  let busy = null;
  let backoffUntil = 0;
  let throttles = 0; // aufeinanderfolgende 429-Antworten
  const overrides = new Map(); // serial -> { patch, until }

  // letzte gültige Werte auf der SD-Karte merken – nach Neustart oder während iAquaLink bremst
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (c.user === cfg.username && Array.isArray(c.systems)) {
      systems = c.systems; systemsAt = Number(c.systemsAt) || 0;
      for (const [k, v] of Object.entries(c.state || {})) if (v && v.shadow) state.set(k, v);
      lastAttempt = Math.max(0, ...[...state.values()].map((v) => v.at || 0));
    }
  } catch { /* noch kein Zwischenspeicher */ }
  function saveCache() {
    try {
      fs.writeFileSync(cacheFile, JSON.stringify({ user: cfg.username, systems, systemsAt, state: Object.fromEntries(state) }), { mode: 0o600 });
    } catch { /* nicht schlimm */ }
  }

  async function request(url, { method = 'GET', headers = {}, body, query } = {}) {
    const u = new URL(url);
    if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
    let res;
    try {
      res = await fetch(u, { method, headers: { ...HEADERS, ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(12000) });
    } catch (err) {
      throw new PoolError(`iAquaLink-Cloud nicht erreichbar (${err.cause?.code || (err.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Antwort')}).`);
    }
    if (res.status === 401 || res.status === 403) throw new PoolError('Nicht angemeldet', 401);
    if (res.status === 429) {
      throttles++;
      backoffUntil = Date.now() + Math.min(30, 5 * 2 ** (throttles - 1)) * 60 * 1000;
      throw new PoolError('iAquaLink bremst gerade die Abfragen.', 429);
    }
    if (!res.ok) throw new PoolError(`iAquaLink antwortet mit Status ${res.status}.`, res.status);
    return res.json();
  }

  function applyLogin(d, fallbackRefresh) {
    const tok = d && d.userPoolOAuth && d.userPoolOAuth.IdToken;
    if (!tok) throw new PoolError('Anmeldung bei iAquaLink lieferte keinen Schlüssel.');
    auth.idToken = tok;
    auth.refreshToken = d.userPoolOAuth.RefreshToken || fallbackRefresh || '';
    auth.userId = String(d.id != null ? d.id : auth.userId);
  }
  async function login() {
    if (!cfg.username || !cfg.password) throw new PoolError('Für den Pool fehlen Benutzername und Passwort der iAquaLink-App.');
    try {
      applyLogin(await request(URLS.login, { method: 'POST', body: { api_key: API_KEY, email: cfg.username, password: cfg.password } }), '');
    } catch (err) {
      if (err.status === 401 || err.status === 400) throw new PoolError('Anmeldung bei iAquaLink fehlgeschlagen – E-Mail oder Passwort stimmen nicht.');
      throw err;
    }
  }
  async function reauth() {
    if (auth.refreshToken) {
      try {
        applyLogin(await request(URLS.refresh, { method: 'POST', body: { email: cfg.username, refresh_token: auth.refreshToken } }), auth.refreshToken);
        return;
      } catch (err) { if (err.status !== 401 && err.status !== 400) throw err; }
    }
    await login();
  }
  // Anfrage mit Anmeldung; bei abgelaufenem Schlüssel einmal neu anmelden
  async function authed(fn) {
    if (!auth.idToken) await login();
    try { return await fn(); } catch (err) {
      if (err.status !== 401) throw err;
      await reauth();
      return fn();
    }
  }

  async function loadSystems() {
    const list = await authed(() => {
      const ts = String(Math.floor(Date.now() / 1000));
      const signature = crypto.createHmac('sha1', SIGNING_KEY).update(`${auth.userId},${ts}`).digest('hex');
      return request(URLS.devices, { query: { user_id: auth.userId, signature, timestamp: ts }, headers: { api_key: API_KEY, Authorization: `Bearer ${auth.idToken}` } });
    });
    systems = (Array.isArray(list) ? list : []).map((s) => ({ serial: String(s.serial_number || ''), type: String(s.device_type || ''), name: s.name || '' })).filter((s) => s.serial);
    systemsAt = Date.now();
    return systems;
  }

  const shadowOf = (serial) => authed(() => request(URLS.shadow(serial), { headers: { Authorization: auth.idToken } }));

  async function refreshNow() {
    lastAttempt = Date.now();
    try {
      if (!systems || Date.now() - systemsAt > 6 * 3600 * 1000) await loadSystems();
      for (const s of systems.filter((x) => x.type === 'exo')) {
        state.set(s.serial, { shadow: await shadowOf(s.serial), at: Date.now() });
      }
      lastError = null;
      throttles = 0;
      saveCache();
    } catch (err) {
      lastError = err.message;
    }
  }
  function poll() {
    if (busy || Date.now() < backoffUntil) return busy;
    if (Date.now() - lastAttempt < (lastError ? Math.max(interval, 120000) : interval)) return null;
    busy = refreshNow().finally(() => { busy = null; });
    return busy;
  }

  // ---------------------------------------------------------------- Werte aufbereiten
  const num = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  function sensorsOf(swc) {
    const out = {};
    for (const [k, v] of Object.entries(swc)) {
      if (!/^sns_\d+$/.test(k) || !v || typeof v !== 'object') continue;
      const t = String(v.sensor_type || '').toLowerCase();
      const val = v.state === 1 || v.state === '1' ? num(v.value) : null;
      if (/ph/.test(t)) out.ph = val;
      else if (/orp|redox/.test(t)) out.orp = val;
      else if (/temp/.test(t)) out.temp = val;
    }
    return out;
  }
  function phLevel(ph, sp) {
    if (ph == null) return '';
    const target = sp != null ? sp : 7.2;
    const d = Math.abs(ph - target);
    return d <= 0.2 ? 'ok' : d <= 0.4 ? 'warn' : 'bad';
  }
  function orpLevel(orp, sp) {
    if (orp == null) return '';
    const target = sp != null ? sp : 700;
    if (orp >= target - 30 && orp <= target + 120) return 'ok';
    if (orp >= target - 120 && orp <= target + 200) return 'warn';
    return 'bad';
  }
  function deviceFor(sys, entry) {
    const rep = (entry && entry.shadow && entry.shadow.state && entry.shadow.state.reported) || {};
    const swc = (rep.equipment && rep.equipment.swc_0) || {};
    const s = sensorsOf(swc);
    const ph = s.ph != null ? (s.ph > 14 ? s.ph / 10 : s.ph) : null;
    const phSpRaw = num(swc.ph_sp);
    const phSet = phSpRaw != null ? (phSpRaw > 14 ? phSpRaw / 10 : phSpRaw) : null;
    const orpSet = num(swc.orp_sp);
    const awsStatus = String((rep.aws && rep.aws.status) || '').toLowerCase();
    const names = (cfg.aux && typeof cfg.aux === 'object') ? cfg.aux : {};
    const aux = Object.keys(swc).filter((k) => /^aux_\d+$/.test(k)).sort().map((k) => {
      const a = swc[k] && typeof swc[k] === 'object' ? swc[k] : { state: swc[k] };
      return { key: k, name: names[k] || `Aux ${k.split('_')[1]}`, on: Number(a.state) === 1, type: a.type || '' };
    }).filter((a) => names[a.key] !== false && names[a.key] !== '');
    const heating = rep.heating && typeof rep.heating === 'object' ? {
      enabled: Number(rep.heating.enabled) === 1, target: num(rep.heating.sp), min: num(rep.heating.sp_min), max: num(rep.heating.sp_max), active: Number(rep.heating.state) === 1,
    } : null;
    const pump = swc.filter_pump && typeof swc.filter_pump === 'object' ? { on: Number(swc.filter_pump.state) === 1 } : null;
    const errorCode = num(swc.error_code) || 0;
    const d = {
      id: `pool:${sys.serial}`,
      kind: 'pool',
      name: cfg.name || sys.name || 'Pool',
      model: 'eXO iQ',
      online: !awsStatus || awsStatus === 'connected' || awsStatus === 'online',
      temp: s.temp != null ? s.temp : null,
      ph: ph != null ? Math.round(ph * 10) / 10 : null,
      phSet,
      phLevel: phLevel(ph, phSet),
      orp: s.orp,
      orpSet,
      orpLevel: orpLevel(s.orp, orpSet),
      production: num(swc.swc),
      producing: Number(swc.production) === 1,
      boost: Number(swc.boost) === 1,
      low: Number(swc.low) === 1,
      pump,
      aux,
      heating,
      error: errorCode ? `Fehlercode ${errorCode}` : '',
      updatedAt: entry ? new Date(entry.at).toISOString() : null,
      stale: !entry || Date.now() - entry.at > Math.max(interval * 4, 5 * 60 * 1000),
      problem: lastError || '',
      throttled: Date.now() < backoffUntil,
      retryAt: Date.now() < backoffUntil ? new Date(backoffUntil).toISOString() : null,
    };
    const ov = overrides.get(d.id);
    if (ov && ov.until > Date.now()) {
      for (const [k, v] of Object.entries(ov.patch)) {
        if (k.startsWith('aux_')) { const a = d.aux.find((x) => x.key === k); if (a) a.on = v; } else d[k] = v;
      }
    }
    return d;
  }

  // Für die Geräteliste: liefert sofort den letzten Stand, holt im Hintergrund neu
  function devices() {
    poll();
    if (!systems) {
      return lastError ? [{ id: 'pool:none', kind: 'pool', name: cfg.name || 'Pool', problem: lastError, aux: [], stale: true }] : [];
    }
    const exo = systems.filter((s) => s.type === 'exo');
    if (!exo.length) {
      const types = [...new Set(systems.map((s) => s.type))].join(', ') || 'keine';
      return [{ id: 'pool:none', kind: 'pool', name: cfg.name || 'Pool', problem: `Im iAquaLink-Konto wurde kein eXO-Gerät gefunden (gefunden: ${types}).`, aux: [], stale: true }];
    }
    return exo.map((s) => deviceFor(s, state.get(s.serial)));
  }

  // Schalten: nur Aux-Ausgänge (z. B. Beleuchtung) und Boost
  async function set(id, key, value) {
    const serial = String(id).replace(/^pool:/, '');
    if (!systems || !systems.some((s) => s.serial === serial)) throw new PoolError('Poolgerät nicht gefunden.', 404);
    let desired;
    const v = value ? 1 : 0;
    if (/^aux_\d+$/.test(key)) desired = { equipment: { swc_0: { [key]: { state: v } } } };
    else if (key === 'boost') desired = { equipment: { swc_0: { boost: v } } };
    else throw new PoolError('Das lässt sich am Pool nicht schalten.', 400);
    await authed(() => request(URLS.shadow(serial), { method: 'POST', headers: { Authorization: auth.idToken }, body: { state: { desired } } }));
    overrides.set(id, { patch: { ...((overrides.get(id) || {}).patch || {}), [key]: Boolean(value) }, until: Date.now() + 20000 });
    // kurz danach den echten Zustand holen
    setTimeout(() => { lastAttempt = 0; poll(); }, 6000);
    return { ok: true };
  }

  // Für das Einrichtungsskript: anmelden, Geräte und Werte zeigen
  async function probe() {
    await login();
    const list = await loadSystems();
    const out = [];
    for (const s of list) {
      if (s.type !== 'exo') { out.push({ ...s, supported: false }); continue; }
      const shadow = await shadowOf(s.serial);
      state.set(s.serial, { shadow, at: Date.now() });
      out.push({ ...s, supported: true, device: deviceFor(s, state.get(s.serial)) });
    }
    saveCache();
    return out;
  }

  return { devices, set, probe, refreshNow };
}

module.exports = { createPool, PoolError };
