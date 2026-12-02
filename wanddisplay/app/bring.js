// Bring! Einkaufsliste – Liste lesen, Artikel hinzufügen und abhaken.
// Bring! hat keine offizielle Schnittstelle für Dritte; genutzt wird dieselbe wie von der Bring!-Web-App
// (so macht es auch die Home-Assistant-Integration). Ändert Bring! etwas, kann das ohne Vorwarnung aufhören zu funktionieren.
'use strict';

const crypto = require('node:crypto');

const BASE = (process.env.BRING_MOCK || 'https://api.getbring.com/rest').replace(/\/+$/, '');
const API_KEY = 'cof4Nc6D8saplXjE3h3HXqHH8m7VU2i1Gs0g85Sp';

class BringError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function createBring(cfg = {}) {
  const every = Math.max(20, Number(cfg.interval) || 30) * 1000;
  let auth = null; // { uuid, token, until }
  let list = null; // { uuid, name }
  let items = null, recently = [];
  let at = 0, lastTry = 0, lastError = '', busy = null, fastUntil = 0;

  let client = 'webApp'; // wechselt auf 'android', falls Bring! der Web-App eine leere Liste liefert
  function headers(extra = {}) {
    return {
      'X-BRING-API-KEY': API_KEY, 'X-BRING-CLIENT': client, 'X-BRING-CLIENT-SOURCE': client, 'X-BRING-APPLICATION': 'bring',
      'X-BRING-COUNTRY': cfg.country || 'AT', ...(auth ? { Authorization: `Bearer ${auth.token}`, 'X-BRING-USER-UUID': auth.uuid } : {}), ...extra,
    };
  }
  async function call(path, { method = 'GET', json, form, retry = true } = {}) {
    if (!auth || Date.now() > auth.until) await login();
    let res;
    try {
      res = await fetch(`${BASE}${path}`, {
        method,
        headers: headers(json ? { 'Content-Type': 'application/json' } : form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
        body: json ? JSON.stringify(json) : form ? new URLSearchParams(form).toString() : undefined,
        signal: AbortSignal.timeout(12000),
      });
    } catch (err) {
      throw new BringError(`Bring! nicht erreichbar (${err.cause?.code || (err.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Antwort')}).`);
    }
    if (res.status === 401 && retry) { auth = null; return call(path, { method, json, form, retry: false }); }
    if (!res.ok) throw new BringError(`Bring! antwortet mit Status ${res.status}.`, res.status);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  async function login() {
    let res;
    try {
      res = await fetch(`${BASE}/v2/bringauth`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ email: cfg.email || '', password: cfg.password || '' }).toString(), signal: AbortSignal.timeout(12000),
      });
    } catch (err) {
      throw new BringError(`Bring! nicht erreichbar (${err.cause?.code || 'keine Antwort'}).`);
    }
    if (res.status === 401 || res.status === 404) throw new BringError('Anmeldung bei Bring! fehlgeschlagen – E-Mail oder Passwort stimmt nicht.', 401);
    if (!res.ok) throw new BringError(`Bring!-Anmeldung antwortet mit Status ${res.status}.`, res.status);
    const j = await res.json();
    auth = { uuid: j.uuid, token: j.access_token, until: Date.now() + Math.max(600, (Number(j.expires_in) || 3600) - 300) * 1000, defaultList: j.bringListUUID };
    return j;
  }
  async function lists() {
    if (!auth) await login();
    const j = await call(`/bringusers/${encodeURIComponent(auth.uuid)}/lists`);
    return (j && j.lists || []).map((l) => ({ uuid: l.listUuid, name: l.name }));
  }
  const norm = (x) => ({ id: String(x.itemId || x.name || x.id || ''), spec: x.specification || x.spec || '', uuid: x.uuid || '' });
  // Bring! hat die Antwort schon mehrmals umgebaut – alle bekannten Formen lesen:
  //  v2: { items: { purchase: [...], recently: [...] } } · alt: { purchase: [...], recently: [...] }
  //  Liste: { items: [ { itemId, status: 'TO_PURCHASE' | 'TO_RECENTLY' } ] }
  function pickItems(j) {
    if (!j || typeof j !== 'object') return null;
    const it = j.items;
    if (it && !Array.isArray(it) && (Array.isArray(it.purchase) || Array.isArray(it.recently))) return { purchase: it.purchase || [], recently: it.recently || [] };
    if (Array.isArray(j.purchase) || Array.isArray(j.recently)) return { purchase: j.purchase || [], recently: j.recently || [] };
    if (Array.isArray(it)) {
      const rec = (x) => /recent/i.test(String(x.status || x.operation || x.listType || x.state || ''));
      return { purchase: it.filter((x) => !rec(x)), recently: it.filter(rec) };
    }
    return null;
  }
  // nur Aufbau, keine Inhalte: Schlüssel und Längen (für das Protokoll)
  function shape(v, depth = 0) {
    if (Array.isArray(v)) return `[${v.length}${v.length && depth < 2 ? ` × ${shape(v[0], depth + 1)}` : ''}]`;
    if (v && typeof v === 'object') return depth >= 2 ? '{…}' : `{${Object.keys(v).slice(0, 12).map((k) => `${k}:${shape(v[k], depth + 1)}`).join(', ')}}`;
    return typeof v;
  }
  const logged = new Set();
  function logOnce(key, msg) { if (!logged.has(key)) { logged.add(key); console.log(msg); } }
  async function readList(uuid) {
    const tries = [['webApp', `/v2/bringlists/${encodeURIComponent(uuid)}`], ['android', `/v2/bringlists/${encodeURIComponent(uuid)}`], ['android', `/bringlists/${encodeURIComponent(uuid)}`]];
    const start = tries.findIndex(([c]) => c === client);
    let first = null;
    for (const [c, path] of tries.slice(Math.max(0, start))) {
      const was = client; client = c;
      let j;
      try { j = await call(path); } catch (err) { client = was; if (!first) throw err; continue; }
      const got = pickItems(j);
      if (!first) first = { j, got };
      if (got && (got.purchase.length || got.recently.length)) {
        if (c !== 'webApp' || path !== tries[0][1]) logOnce(`ok:${c}:${path}`, `Bring!: Liste wird über ${c === 'android' ? 'die App-Schnittstelle' : 'die Web-Schnittstelle'}${path.startsWith('/v2') ? '' : ' (alt)'} gelesen.`);
        return got;
      }
      logOnce(`empty:${c}:${path}`, `Bring!: ${c} ${path.replace(uuid, '…')} liefert keine Artikel – Aufbau: ${shape(j)}`);
      client = was;
    }
    client = 'webApp';
    return first.got || { purchase: [], recently: [] };
  }
  async function load() {
    lastTry = Date.now();
    try {
      if (!list) {
        const all = await lists();
        list = all.find((l) => l.uuid === cfg.listUuid) || all.find((l) => l.uuid === auth.defaultList) || all[0] || null;
        if (!list) throw new BringError('Keine Einkaufsliste im Bring!-Konto gefunden.');
      }
      const it = await readList(list.uuid);
      items = it.purchase.map(norm).filter((x) => x.id);
      recently = it.recently.map(norm).filter((x) => x.id).slice(0, 16);
      at = Date.now();
      lastError = '';
    } catch (err) {
      lastError = err.message;
    }
  }
  function poll() {
    if (busy) return;
    const wait = Date.now() < fastUntil ? 6000 : lastError ? Math.min(every * 2, 120000) : every;
    if (Date.now() - lastTry < wait) return;
    busy = load().finally(() => { busy = null; });
  }
  function snapshot() {
    poll();
    if (!items) return lastError ? { problem: lastError, items: [], recently: [], list: cfg.listName || 'Einkaufsliste' } : null;
    return { list: list ? list.name : cfg.listName || 'Einkaufsliste', items, recently, updatedAt: new Date(at).toISOString(), problem: lastError };
  }

  async function change(op, name, spec = '', uuid = '') {
    if (!list) await load();
    if (!list) throw new BringError(lastError || 'Bring! ist nicht erreichbar.', 502);
    await call(`/v2/bringlists/${encodeURIComponent(list.uuid)}/items`, {
      method: 'PUT', json: { changes: [{ accountUuid: auth.uuid, itemId: name, spec, uuid, operation: op }], sender: '' },
    });
    fastUntil = Date.now() + 30000;
    lastTry = 0;
  }
  // Hinzufügen: steht der Artikel schon drauf, nur die Angabe aktualisieren
  async function add(name, spec = '') {
    name = String(name || '').trim().slice(0, 80); spec = String(spec || '').trim().slice(0, 80);
    if (!name) throw new BringError('Bitte einen Artikel eingeben.', 400);
    const had = items && items.find((x) => x.id.toLowerCase() === name.toLowerCase());
    const back = !had && recently.find((x) => x.id.toLowerCase() === name.toLowerCase());
    const uuid = had ? had.uuid : back ? back.uuid : crypto.randomUUID();
    if (had) name = had.id; else if (back) name = back.id;
    await change('TO_PURCHASE', name, spec || (had ? had.spec : ''), uuid);
    if (items) {
      items = items.filter((x) => x.id !== name);
      items.unshift({ id: name, spec: spec || (had ? had.spec : ''), uuid });
      recently = recently.filter((x) => x.id !== name);
    }
    return { ok: true };
  }
  async function done(name) {
    const x = items && items.find((i) => i.id === name);
    if (!x) throw new BringError('Artikel steht nicht mehr auf der Liste.', 404);
    await change('TO_RECENTLY', x.id, x.spec, x.uuid);
    items = items.filter((i) => i.id !== x.id);
    recently = [x, ...recently.filter((i) => i.id !== x.id)].slice(0, 16);
    return { ok: true };
  }
  async function undo(name) {
    const x = recently.find((i) => i.id === name);
    if (!x) return add(name);
    await change('TO_PURCHASE', x.id, x.spec, x.uuid);
    recently = recently.filter((i) => i.id !== x.id);
    if (items) items.unshift(x);
    return { ok: true };
  }
  // sofort neu laden (z. B. beim Öffnen der Liste am Wanddisplay)
  async function sync() { if (busy) await busy; lastTry = Date.now(); await load(); return { ok: !lastError, error: lastError || undefined }; }
  async function probe() { await login(); return lists(); }

  return { snapshot, add, done, undo, sync, probe };
}

module.exports = { createBring, BringError };
