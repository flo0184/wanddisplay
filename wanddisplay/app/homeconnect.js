// Haushaltsgeräte über die offizielle Home-Connect-API (Siemens, Bosch, Neff, Gaggenau …).
// Nur lesen: Zustand, Programm, Restzeit, Tür, Ofentemperatur, Hinweise (Salz/Klarspüler, vorgeheizt …).
// Anmeldung per „Device Flow“ (einmalig im Einrichtungsskript homeconnect.sh), danach hält ein
// Event-Stream die Werte aktuell – das schont die Tagesgrenze von 1000 Abfragen.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const BASE = (process.env.HOMECONNECT_MOCK || 'https://api.home-connect.com').replace(/\/+$/, '');
const SCOPE = 'IdentifyAppliance Monitor';
const LANG = 'de-DE';

class HCError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

const OP = {
  Inactive: 'off', Ready: 'ready', DelayedStart: 'delayed', Run: 'run', Pause: 'pause',
  ActionRequired: 'action', Finished: 'finished', Error: 'error', Aborting: 'aborting',
};
const short = (v) => (typeof v === 'string' ? v.split('.').pop() : v);

// ---------------------------------------------------------------- Anmeldung
function tokenStore(file) {
  return {
    read() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } },
    write(t) { fs.writeFileSync(file, JSON.stringify(t, null, 2) + '\n', { mode: 0o600 }); try { fs.chmodSync(file, 0o600); } catch { /* egal */ } },
  };
}
async function form(url, params) {
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params), signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw new HCError(`Home Connect nicht erreichbar (${err.cause?.code || 'keine Antwort'}).`);
  }
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

// Schritt 1 des Device Flow: Code anfordern
async function deviceStart(clientId) {
  const { status, body } = await form(`${BASE}/security/oauth/device_authorization`, { client_id: clientId, scope: SCOPE });
  if (status !== 200 || !body.device_code) throw new HCError(`Home Connect lehnt die Anmeldung ab (${body.error_description || body.error || status}). Stimmt die Client ID?`);
  return body; // device_code, user_code, verification_uri, verification_uri_complete, interval, expires_in
}
// Schritt 2: warten, bis die Freigabe im Browser erteilt wurde
async function devicePoll(clientId, clientSecret, start, onWait) {
  let wait = Math.max(5, Number(start.interval) || 5);
  const until = Date.now() + (Number(start.expires_in) || 600) * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, wait * 1000));
    const p = { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: start.device_code, client_id: clientId };
    if (clientSecret) p.client_secret = clientSecret;
    const { status, body } = await form(`${BASE}/security/oauth/token`, p);
    if (status === 200 && body.access_token) return withExpiry(body);
    if (body.error === 'authorization_pending') { if (onWait) onWait(); continue; }
    if (body.error === 'slow_down') { wait += 5; continue; }
    throw new HCError(body.error === 'access_denied' ? 'Die Freigabe wurde abgelehnt.' : body.error === 'expired_token' ? 'Der Code ist abgelaufen – bitte noch einmal starten.' : `Anmeldung fehlgeschlagen (${body.error_description || body.error || status}).`);
  }
  throw new HCError('Der Code ist abgelaufen – bitte noch einmal starten.');
}
function withExpiry(t, old = {}) {
  return { access_token: t.access_token, refresh_token: t.refresh_token || old.refresh_token, expires_at: Date.now() + ((Number(t.expires_in) || 86400) - 300) * 1000 };
}

// ---------------------------------------------------------------- Geräte
function createHomeConnect(cfg = {}, { tokenFile = path.join(process.env.DASHBOARD_DATA || __dirname, 'homeconnect-token.json') } = {}) {
  const store = tokenStore(tokenFile);
  let token = store.read();
  const apps = new Map(); // haId -> Zustand
  let listed = false;
  let lastError = null;
  let started = false;
  let stream = null;
  let streamOk = false;
  let backoff = 30000;
  let blockedUntil = 0;
  const programFetch = new Map(); // haId -> Zeitpunkt der letzten Programm-Abfrage

  async function accessToken(force) {
    if (!token || !token.refresh_token) throw new HCError('Home Connect ist noch nicht angemeldet – bitte unter http://<Home-Assistant>:8090/homeconnect anmelden.', 401);
    if (!force && token.access_token && Date.now() < token.expires_at) return token.access_token;
    const p = { grant_type: 'refresh_token', refresh_token: token.refresh_token };
    if (cfg.clientSecret) p.client_secret = cfg.clientSecret;
    if (cfg.clientId) p.client_id = cfg.clientId;
    const { status, body } = await form(`${BASE}/security/oauth/token`, p);
    if (status !== 200 || !body.access_token) {
      if (status === 429) { blockedUntil = Date.now() + 15 * 60 * 1000; throw new HCError('Home Connect bremst gerade.', 429); }
      throw new HCError('Home-Connect-Anmeldung abgelaufen – bitte unter :8090/homeconnect neu anmelden.', 401);
    }
    token = withExpiry(body, token);
    store.write(token);
    return token.access_token;
  }

  async function api(p, { retry = true } = {}) {
    if (Date.now() < blockedUntil) throw new HCError('Home Connect bremst gerade die Abfragen.', 429);
    const at = await accessToken();
    let res;
    try {
      res = await fetch(`${BASE}${p}`, { headers: { Authorization: `Bearer ${at}`, Accept: 'application/vnd.bsh.sdk.v1+json', 'Accept-Language': LANG }, signal: AbortSignal.timeout(15000) });
    } catch (err) {
      throw new HCError(`Home Connect nicht erreichbar (${err.cause?.code || 'keine Antwort'}).`);
    }
    if (res.status === 401 && retry) { await accessToken(true); return api(p, { retry: false }); }
    if (res.status === 429) {
      const ra = Number(res.headers.get('retry-after')) || 600;
      blockedUntil = Date.now() + ra * 1000;
      throw new HCError('Home Connect bremst gerade die Abfragen.', 429);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new HCError((body.error && (body.error.description || body.error.key)) || `Home Connect antwortet mit ${res.status}.`, res.status);
    return body.data || body;
  }

  function app(haId) {
    if (!apps.has(haId)) apps.set(haId, { haId, name: '', type: '', brand: '', connected: false, status: {}, options: {}, events: {}, settings: {}, program: null, at: 0 });
    return apps.get(haId);
  }
  function setItem(a, item) {
    const k = item.key;
    if (!k) return;
    const v = item.value;
    a.at = Date.now();
    if (k.includes('.Status.')) {
      a.status[k] = { value: v, display: item.displayvalue, unit: item.unit, at: Date.now() };
      // Programm ist vorbei bzw. Gerät aus: Programm und Restzeit vergessen
      if (k === 'BSH.Common.Status.OperationState' && ['Ready', 'Inactive'].includes(short(v))) { a.program = null; a.options = {}; }
    }
    else if (k.includes('.Option.')) a.options[k] = { value: v, display: item.displayvalue, unit: item.unit, at: Date.now() };
    else if (k.includes('.Event.')) a.events[k] = { present: /Present$/.test(String(v)), at: Date.now() };
    else if (k.includes('.Setting.')) a.settings[k] = { value: v, display: item.displayvalue };
    else if (k === 'BSH.Common.Root.ActiveProgram') {
      if (!v) { a.program = null; a.options = {}; } else if (!a.program || a.program.key !== v) { a.program = { key: v, name: item.displayvalue || '' }; loadProgram(a.haId); }
    }
  }

  async function loadProgram(haId) {
    const last = programFetch.get(haId) || 0;
    if (Date.now() - last < 30000) return;
    programFetch.set(haId, Date.now());
    const a = app(haId);
    try {
      const p = await api(`/api/homeappliances/${encodeURIComponent(haId)}/programs/active`);
      a.program = { key: p.key, name: p.name || '' };
      for (const o of p.options || []) setItem(a, o);
    } catch (err) {
      if (err.status === 404 || /NoProgramActive/i.test(err.message)) return; // Name aus dem Ereignis bleibt stehen
      lastError = err.message;
    }
  }
  async function loadAppliance(haId) {
    const a = app(haId);
    if (!a.connected) return;
    try {
      const st = await api(`/api/homeappliances/${encodeURIComponent(haId)}/status`);
      for (const s of st.status || []) setItem(a, s);
    } catch (err) { if (err.status !== 409) lastError = err.message; }
    const op = short((a.status['BSH.Common.Status.OperationState'] || {}).value);
    if (['Run', 'Pause', 'DelayedStart', 'ActionRequired', 'Finished'].includes(op)) await loadProgram(haId);
  }
  async function loadAll() {
    const list = await api('/api/homeappliances');
    const wanted = cfg.only ? new Set([].concat(cfg.only)) : null;
    for (const h of list.homeappliances || []) {
      if (wanted && !wanted.has(h.haId) && !wanted.has(h.type)) continue;
      const a = app(h.haId);
      Object.assign(a, { name: h.name, type: h.type, brand: h.brand, connected: Boolean(h.connected), at: Date.now() });
    }
    listed = true;
    for (const a of apps.values()) await loadAppliance(a.haId);
    lastError = null;
  }

  // Event-Stream für alle Geräte (zählt als eine Abfrage, Nachrichten sind frei)
  async function openStream() {
    const at = await accessToken();
    const ctrl = new AbortController();
    stream = ctrl;
    const res = await fetch(`${BASE}/api/homeappliances/events`, { headers: { Authorization: `Bearer ${at}`, Accept: 'text/event-stream', 'Accept-Language': LANG }, signal: ctrl.signal });
    if (res.status === 429) { blockedUntil = Date.now() + (Number(res.headers.get('retry-after')) || 600) * 1000; throw new HCError('Home Connect bremst gerade die Abfragen.', 429); }
    if (res.status === 401) { await accessToken(true); throw new HCError('Anmeldung erneuert', 401); }
    if (!res.ok || !res.body) throw new HCError(`Event-Stream: Status ${res.status}`);
    streamOk = true;
    backoff = 30000;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let ev = { event: '', data: '', id: '' };
    let idle = setTimeout(() => ctrl.abort(), 150000); // Home Connect schickt etwa jede Minute ein KEEP-ALIVE
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line === '') { handle(ev); ev = { event: '', data: '', id: '' }; clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), 150000); continue; }
          if (line.startsWith(':')) continue;
          const i = line.indexOf(':');
          const f = i < 0 ? line : line.slice(0, i);
          const v = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
          if (f === 'event') ev.event = v; else if (f === 'data') ev.data += (ev.data ? '\n' : '') + v; else if (f === 'id') ev.id = v;
        }
      }
    } finally {
      clearTimeout(idle);
      streamOk = false;
    }
  }
  function handle(ev) {
    const type = (ev.event || '').toUpperCase();
    if (!type || type === 'KEEP-ALIVE') return;
    let data = {};
    try { data = ev.data ? JSON.parse(ev.data) : {}; } catch { return; }
    const haId = ev.id || data.haId || (data.items && data.items[0] && data.items[0].haId);
    if (!haId) return;
    const a = app(haId);
    if (type === 'CONNECTED' || type === 'PAIRED') { a.connected = true; loadAppliance(haId); return; }
    if (type === 'DISCONNECTED') { a.connected = false; a.at = Date.now(); return; }
    if (type === 'DEPAIRED') { apps.delete(haId); return; }
    for (const item of data.items || []) setItem(a, item);
  }

  async function loop() {
    for (;;) {
      try {
        if (!listed) await loadAll();
        await openStream();
        // Stream sauber beendet: kurz warten, dann einmal alles neu laden
        listed = false;
        await new Promise((r) => setTimeout(r, 10000));
      } catch (err) {
        if (err.status !== 401 || /homeconnect\.sh/.test(err.message)) lastError = err.message;
        const wait = Math.max(backoff, blockedUntil - Date.now());
        backoff = Math.min(backoff * 2, 30 * 60 * 1000);
        await new Promise((r) => setTimeout(r, wait));
        listed = false;
      }
    }
  }
  function start() {
    if (started) return;
    started = true;
    loop();
  }

  // ---------------------------------------------------------------- Für das Wanddisplay
  const val = (a, k) => (a.status[k] || a.options[k] || a.settings[k] || {}).value;
  function deviceFor(a) {
    const op = !a.connected ? 'offline' : OP[short(val(a, 'BSH.Common.Status.OperationState'))] || 'ready';
    const power = short(val(a, 'BSH.Common.Setting.PowerState'));
    const door = { Open: 'open', Closed: 'closed', Locked: 'locked' }[short(val(a, 'BSH.Common.Status.DoorState'))] || null;
    const rem = a.options['BSH.Common.Option.RemainingProgramTime'];
    let remaining = rem && rem.value != null ? Number(rem.value) : null;
    if (remaining != null && op === 'run') remaining = Math.max(0, Math.round(remaining - (Date.now() - rem.at) / 1000));
    const startIn = a.options['BSH.Common.Option.StartInRelative'];
    let startsIn = startIn && startIn.value != null ? Number(startIn.value) : null;
    if (startsIn != null && op === 'delayed') startsIn = Math.max(0, Math.round(startsIn - (Date.now() - startIn.at) / 1000));
    const progress = val(a, 'BSH.Common.Option.ProgramProgress');
    const temp = val(a, 'Cooking.Oven.Status.CurrentCavityTemperature');
    const setTemp = val(a, 'Cooking.Oven.Option.SetpointTemperature');
    const ev = (k) => a.events[k] && a.events[k].present;
    const notes = [];
    if (ev('Cooking.Oven.Event.PreheatFinished')) notes.push({ text: 'vorgeheizt', level: 'ok' });
    if (ev('Dishcare.Dishwasher.Event.SaltNearlyEmpty')) notes.push({ text: 'Salz fast leer', level: 'warn' });
    if (ev('Dishcare.Dishwasher.Event.RinseAidNearlyEmpty')) notes.push({ text: 'Klarspüler fast leer', level: 'warn' });
    if (ev('Cooking.Oven.Event.AlarmClockElapsed')) notes.push({ text: 'Wecker abgelaufen', level: 'warn' });
    if (ev('BSH.Common.Event.ProgramAborted')) notes.push({ text: 'Programm abgebrochen', level: 'warn' });
    const names = cfg.names || {};
    return {
      id: `hc:${a.haId}`,
      kind: 'appliance',
      type: a.type || 'Appliance',
      name: names[a.haId] || names[a.type] || a.name || a.type,
      brand: a.brand || '',
      connected: a.connected,
      op, // offline | off | ready | delayed | run | pause | action | finished | error | aborting
      power: power ? power.toLowerCase() : null,
      program: a.program && a.program.name ? a.program.name : a.program ? short(a.program.key).replace(/([a-z])([A-Z0-9])/g, '$1 $2') : null,
      remaining,
      startsIn,
      progress: progress != null ? Number(progress) : null,
      door,
      temp: temp != null ? Number(temp) : null,
      setTemp: setTemp != null ? Number(setTemp) : null,
      notes,
      updatedAt: a.at ? new Date(a.at).toISOString() : null,
      live: streamOk,
      problem: streamOk ? '' : lastError || '',
    };
  }
  function devices() {
    start();
    if (!apps.size) return lastError ? [{ id: 'hc:none', kind: 'appliance', type: 'Appliance', name: 'Home Connect', op: 'off', connected: false, notes: [], problem: lastError }] : [];
    return [...apps.values()].filter((a) => a.type).map(deviceFor);
  }

  // Für das Einrichtungsskript: Geräte auflisten
  async function probe() {
    await loadAll();
    return [...apps.values()].map(deviceFor);
  }

  // Anmeldung direkt aus der App (Device Flow): Code holen, im Hintergrund auf die Freigabe warten, Token speichern
  let login = null; // { code, uri, until, state: 'wait'|'ok'|'error', error }
  async function startLogin() {
    if (login && login.state === 'wait' && Date.now() < login.until) return login;
    if (!cfg.clientId) throw new HCError('In config.json fehlt homeconnect.clientId.');
    const st = await deviceStart(cfg.clientId);
    login = { code: st.user_code, uri: st.verification_uri_complete || st.verification_uri, until: Date.now() + (Number(st.expires_in) || 600) * 1000, state: 'wait', error: '' };
    const me = login;
    devicePoll(cfg.clientId, cfg.clientSecret, st).then((t) => {
      token = t; store.write(t); lastError = null; listed = false; blockedUntil = 0; me.state = 'ok';
      console.log('Home Connect: angemeldet');
    }).catch((err) => { me.state = 'error'; me.error = err.message; });
    return login;
  }
  const loginState = () => (token && token.refresh_token && (!login || login.state !== 'wait') ? { state: 'ok' } : login || { state: 'none' });
  return { devices, probe, startLogin, loginState };
}

module.exports = { createHomeConnect, deviceStart, devicePoll, tokenStore, HCError };
