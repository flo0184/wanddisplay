// Nuki Smart Lock (z. B. Smart Lock Pro) über die offizielle Nuki-Web-API.
// Bewusst eingeschränkt: Status anzeigen und ZUSPERREN. Aufsperren/Öffnen ist hier nicht möglich –
// das Wanddisplay ist für alle im WLAN erreichbar, daher geht Aufsperren nur über die Nuki-App.
'use strict';

const BASE = (process.env.NUKI_MOCK || 'https://api.nuki.io').replace(/\/+$/, '');
const ACTION_LOCK = 2;
const ACTION_UNLATCH = 3; // aufsperren + Falle ziehen = Tür öffnen
const STATE = { 0: 'uncalibrated', 1: 'locked', 2: 'unlocking', 3: 'unlocked', 4: 'locking', 5: 'unlatched', 6: 'unlocked', 7: 'unlatching', 253: 'booting', 254: 'jammed', 255: 'unknown' };
const DOOR = { 0: null, 1: null, 2: 'closed', 3: 'open', 4: null, 5: null };

class NukiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function createNuki(cfg = {}) {
  const interval = Math.max(15, Number(cfg.interval) || 30) * 1000;
  let locks = null; // letzte Antwort von /smartlock
  let at = 0;
  let lastError = null;
  let lastAttempt = 0;
  let busy = null;
  let fastUntil = 0; // nach dem Zusperren kurz öfter nachsehen
  const overrides = new Map();

  async function request(path, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetch(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Bearer ${cfg.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
    } catch (err) {
      throw new NukiError(`Nuki Web nicht erreichbar (${err.cause?.code || (err.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Antwort')}).`);
    }
    if (res.status === 401 || res.status === 403) throw new NukiError('Der Nuki-API-Token ist ungültig oder hat nicht die nötigen Rechte.', 401);
    if (res.status === 429) throw new NukiError('Nuki Web bremst gerade die Abfragen.', 429);
    if (!res.ok) throw new NukiError(`Nuki Web antwortet mit Status ${res.status}.`, res.status);
    if (res.status === 204) return null;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  async function refreshNow() {
    lastAttempt = Date.now();
    try {
      const list = await request('/smartlock');
      // nur Türschlösser – Opener und Box haben andere Zustände
      locks = (Array.isArray(list) ? list : []).filter((l) => l && l.smartlockId != null && l.type !== 2 && l.type !== 1);
      at = Date.now();
      lastError = null;
    } catch (err) {
      lastError = err.message;
    }
  }
  function poll() {
    if (busy) return busy;
    const every = Date.now() < fastUntil ? 4000 : lastError ? Math.max(interval, 60000) : interval;
    if (Date.now() - lastAttempt < every) return null;
    busy = refreshNow().finally(() => { busy = null; });
    return busy;
  }

  function deviceFor(l) {
    const st = l.state || {};
    const id = `nuki:${l.smartlockId}`;
    let state = STATE[st.state] || 'unknown';
    const door = DOOR[st.doorState] || null;
    const ov = overrides.get(id);
    if (ov && ov.until > Date.now() && state !== 'locked') state = ov.state;
    const charge = st.batteryCharge != null && !Number.isNaN(Number(st.batteryCharge)) ? Number(st.batteryCharge) : null;
    return {
      id,
      kind: 'lock',
      name: (cfg.names && cfg.names[l.smartlockId]) || cfg.name || l.name || 'Haustür',
      model: 'Nuki',
      state, // locked | unlocked | unlatched | locking | unlocking | unlatching | jammed | …
      locked: state === 'locked',
      door, // closed | open | null (kein Türsensor)
      battery: charge,
      lowBattery: Boolean(st.batteryCritical),
      charging: Boolean(st.batteryCharging),
      canLock: !['locked', 'locking'].includes(state) && door !== 'open',
      updatedAt: at ? new Date(at).toISOString() : null,
      stale: !at || Date.now() - at > Math.max(interval * 4, 5 * 60 * 1000),
      problem: lastError || '',
    };
  }

  function devices() {
    poll();
    if (!locks) return lastError ? [{ id: 'nuki:none', kind: 'lock', name: cfg.name || 'Haustür', state: 'unknown', problem: lastError, stale: true, canLock: false }] : [];
    return locks.map(deviceFor);
  }

  // Einzige Aktion: zusperren
  async function lock(id) {
    const smartlockId = String(id).replace(/^nuki:/, '');
    const l = locks && locks.find((x) => String(x.smartlockId) === smartlockId);
    if (!l) throw new NukiError('Schloss nicht gefunden.', 404);
    if (DOOR[(l.state || {}).doorState] === 'open') throw new NukiError('Die Tür ist offen – bitte zuerst schließen.', 409);
    await request(`/smartlock/${encodeURIComponent(smartlockId)}/action`, { method: 'POST', body: { action: ACTION_LOCK } });
    overrides.set(`nuki:${smartlockId}`, { state: 'locking', until: Date.now() + 20000 });
    fastUntil = Date.now() + 30000;
    lastAttempt = 0;
    return { ok: true };
  }

  // Tür öffnen – wird NUR von der Klingel-Funktion des Servers aufgerufen (kurz nach dem Klingeln, ggf. mit PIN)
  async function unlatch(id) {
    const smartlockId = String(id || '').replace(/^nuki:/, '');
    const l = locks && (smartlockId ? locks.find((x) => String(x.smartlockId) === smartlockId) : locks[0]);
    if (!l) throw new NukiError('Schloss nicht gefunden.', 404);
    await request(`/smartlock/${encodeURIComponent(l.smartlockId)}/action`, { method: 'POST', body: { action: ACTION_UNLATCH } });
    overrides.set(`nuki:${l.smartlockId}`, { state: 'unlatching', until: Date.now() + 15000 });
    fastUntil = Date.now() + 30000;
    lastAttempt = 0;
    return { ok: true, id: `nuki:${l.smartlockId}` };
  }

  // Für das Einrichtungsskript
  async function probe() {
    await refreshNow();
    if (lastError) throw new NukiError(lastError);
    return locks.map(deviceFor);
  }

  return { devices, lock, unlatch, probe };
}

module.exports = { createNuki, NukiError };
