#!/usr/bin/env node
/*
 * Homebridge Wanddisplay – kleiner Server für den Raspberry Pi.
 *
 * - liefert das Dashboard (public/) aus
 * - meldet sich bei der Homebridge-Oberfläche an (Benutzer/Passwort oder Token)
 * - bündelt Geräte und Räume zu einer einfachen Liste
 * - erlaubt nur: Licht/Schalter/Steckdose an/aus, Helligkeit, Farbe, Farbtemperatur
 *
 * Keine Abhängigkeiten, braucht nur Node.js 18 oder neuer.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------- Konfiguration
function loadConfig() {
  let file = {};
  const configPath = process.env.DASHBOARD_CONFIG || path.join(__dirname, 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (err) {
      console.error(`config.json ist kein gültiges JSON: ${err.message}`);
      process.exit(1);
    }
  }
  const env = process.env;
  return {
    homebridgeUrl: (env.HOMEBRIDGE_URL || file.homebridgeUrl || 'http://localhost:8581').replace(/\/+$/, ''),
    username: env.HOMEBRIDGE_USERNAME || file.username || '',
    password: env.HOMEBRIDGE_PASSWORD || file.password || '',
    token: env.HOMEBRIDGE_TOKEN || file.token || '',
    port: Number(env.PORT || file.port || 8090),
    host: env.HOST || file.host || '0.0.0.0',
    title: env.DASHBOARD_TITLE || file.title || 'Zuhause',
    hiddenRooms: file.hiddenRooms || [],
    timezone: file.timezone || 'Europe/Vienna',
    // Kalender-Links (iCloud-Freigabe, webcal:// oder https://), z. B. [{ "name": "Familie", "url": "webcal://…" }]
    calendars: (Array.isArray(file.calendars) ? file.calendars : [])
      .concat(env.CALENDAR_URL ? [{ name: 'Kalender', url: env.CALENDAR_URL }] : [])
      .filter((c) => c && typeof c.url === 'string' && c.url.trim()),
    // Kameras: [{ "name": "Einfahrt", "snapshot": "http://…/snapshot.jpg" oder "rtsp://…" }]
    cameras: Array.isArray(file.cameras) ? file.cameras : [],
    autoCameras: file.autoCameras !== false,
    ffmpeg: file.ffmpeg || '',
    // Pooltechnik aus der iAquaLink-App: { "username": "…", "password": "…", "room": "Garten", "aux": { "aux_1": "Poollicht" } }
    pool: file.pool && file.pool.username && file.pool.password ? file.pool : null,
    // Nuki-Schloss über die Nuki-Web-API: { "token": "…", "room": "Flur" } – nur Status und Zusperren
    nuki: file.nuki && file.nuki.token ? file.nuki : null,
    // Haushaltsgeräte über Home Connect: { "clientId": "…", "room": "Küche" } – Anmeldung mit homeconnect.sh
    homeconnect: file.homeconnect && file.homeconnect.clientId ? file.homeconnect : null,
    // SolarEdge lokal per Modbus TCP: { "host": "192.168.x.y", "port": 1502, "unit": 1, "meterSign": 1 } – Einrichtung mit solar.sh
    solar: file.solar && file.solar.host ? file.solar : null,
    // SolarEdge über das Monitoring-Portal: { "username": "…", "password": "…", "siteId": "1234567" } – Einrichtung mit solarportal.sh
    // Türklingel: { "switchId": "<Homebridge-Schalter>", "camera": "Haustür", "pin": "1234", "openWindow": 180 } – Einrichtung mit klingel.sh
    // mehrere Klingeln (z. B. Aqara G410 über Home Assistant und G4 über Apple Home → Homebridge-Schalter);
    // ältere Einrichtungen mit nur einer „doorbell“ werden als erste Klingel übernommen
    doorbells: (Array.isArray(file.doorbells) ? file.doorbells : file.doorbell ? [{ name: 'Haustür', open: true, ...file.doorbell }] : [])
      .filter((b) => b && (b.switchId || b.haEntity)).map((b, i) => ({ ...b, id: String(b.id || `b${i + 1}`) })),
    // Home Assistant als Quelle: { "url": "http://homeassistant.local:8123", "token": "…" } – Einrichtung mit ha.sh
    // Als Home-Assistant-Add-on: automatisch mit dem eigenen Home Assistant verbinden (kein Token nötig)
    homeassistant: file.homeassistant && file.homeassistant.url && file.homeassistant.token ? file.homeassistant
      : env.SUPERVISOR_TOKEN && file.homeassistant !== false ? { url: 'http://supervisor/core', token: env.SUPERVISOR_TOKEN } : null,
    useHomebridge: file.useHomebridge !== false,
    solarPortal: file.solarPortal && file.solarPortal.username && file.solarPortal.siteId ? file.solarPortal : null,
    // Wetter (Open-Meteo): { "lat": 48.2, "lon": 16.37, "name": "Wien" } – Einrichtung mit wetter.sh
    // Bring!-Einkaufsliste: { "email": "…", "password": "…", "listUuid": "…" } – Einrichtung mit bring.sh
    bring: file.bring && file.bring.email && file.bring.password ? file.bring : null,
    weather: file.weather && Number.isFinite(Number(file.weather.lat)) && Number.isFinite(Number(file.weather.lon)) ? file.weather : null,
    // Energie-Check (ab 1.29.0): { "importPrice": 0.22, "exportPrice": 0.10, "notify": "notify.mobile_app_iphone_flo" } – alles optional
    energyCheck: file.energyCheck === false ? null : { importPrice: 0.22, exportPrice: 0.10, notify: 'notify.mobile_app_iphone_flo', ...(file.energyCheck || {}) },
  };
}

const config = loadConfig();
const PUBLIC_DIR = path.join(__dirname, 'public');
const { loadCalendars } = require('./calendar');
const cams = require('./cameras');
const radio = require('./radio');
const { createGo2rtc } = require('./go2rtc');
const { createFrigate } = require('./frigate');
const pool = config.pool ? require('./pool').createPool(config.pool) : null;
const nuki = config.nuki ? require('./nuki').createNuki(config.nuki) : null;
const homeconnect = config.homeconnect ? require('./homeconnect').createHomeConnect(config.homeconnect) : null;
const ha = config.homeassistant ? require('./ha').createHA(config.homeassistant) : null;
const useHb = !ha || config.useHomebridge;
const solar = config.solar ? require('./solar').createSolar(config.solar)
  : config.solarPortal ? require('./solarportal').createSolarPortal(config.solarPortal) : null;
let bring = config.bring ? require('./bring').createBring(config.bring) : null;
const weather = config.weather && config.weather.lat != null ? require('./weather').createWeather(config.weather) : null;
const insights = config.energyCheck && solar && solar.fetchDay ? require('./energyinsights').createInsights({
  portal: solar, weather: config.weather, dataDir: process.env.DASHBOARD_DATA || __dirname,
  prices: { import: config.energyCheck.importPrice, export: config.energyCheck.exportPrice },
  meters: ha ? { list: () => ha.energyMeters(), value: (eid) => ha.numState(eid) } : null,
  notify: ha && /^notify\.[a-z0-9_]+$/.test(String(config.energyCheck.notify || '')) ? ({ title, message }) => ha.callService('notify', config.energyCheck.notify.slice(7), { title, message, data: { tag: 'energie-check' } }) : null,
}) : null;

// ---------------------------------------------------------------- Saisonale Geräte
// Pool und Mähroboter lassen sich am Wanddisplay ein-/ausblenden oder nur in ihrer Saison zeigen.
// Gespeichert in settings.json (gilt für alle Geräte, die das Wanddisplay öffnen).
// Ablage für Einstellungen, Zwischenspeicher und Tokens (im Home-Assistant-Add-on: /config)
const DATA_DIR = process.env.DASHBOARD_DATA || __dirname;
const SETTINGS_PATH = process.env.DASHBOARD_SETTINGS || path.join(DATA_DIR, 'settings.json');
// go2rtc für schnelle Kamerabilder (im Add-on dabei; fehlt es, läuft alles direkt über ffmpeg)
const go2rtc = createGo2rtc({ dataDir: DATA_DIR, ffmpeg: cams.findFfmpeg(config) });
if (go2rtc.available) cams.setRelay(go2rtc);
// Kamera-Historie über Frigate (eigene HA-App); in config.json mit "frigate": false abschaltbar
const frigate = config.frigate === false ? null : createFrigate(config.frigate || {});
const SEASON_DEFAULTS = { pool: { mode: 'on', from: 5, to: 9 }, mower: { mode: 'on', from: 4, to: 10 } };
let settings = { seasonal: JSON.parse(JSON.stringify(SEASON_DEFAULTS)) };
try {
  const f = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
  for (const k of Object.keys(SEASON_DEFAULTS)) if (f.seasonal && f.seasonal[k]) settings.seasonal[k] = cleanSeason(f.seasonal[k], SEASON_DEFAULTS[k]);
  settings.lightGroups = cleanGroups(f.lightGroups);
  settings.favorites = cleanFavs(f.favorites);
  settings.devices = cleanDevices(f.devices);
  settings.alarms = cleanAlarms(f.alarms);
  settings.wichtel = cleanWichtel(f.wichtel);
  settings.quick = Array.isArray(f.quick) ? cleanFavs(f.quick) : null;
  settings.quickMerged = Boolean(f.quickMerged);
} catch { /* noch keine Einstellungen */ }
if (!settings.lightGroups) settings.lightGroups = [];
if (!settings.favorites) settings.favorites = [];
if (!settings.alarms) settings.alarms = [];
if (!Array.isArray(settings.quick)) settings.quick = null;
// Ab 1.8.0 gibt es nur noch die Favoriten (erste Seite in Homera). Die Geräte des früheren Schnellzugriffs
// (Fernseher, Terrasse, Außenbeleuchtung, Haustürlampe) werden einmalig hinten an die Favoriten angehängt.
// Bereiche für das Wandpanel (?ansicht=panel): stehen in panel.json neben config.json (Samba „addon_configs“),
// damit hausbezogene Namen und Entity-IDs nicht im Code liegen. Format: [{ name, icon, rooms, hide, order, dim, names, groups }]
const PANEL_PATH = path.join(DATA_DIR, 'panel.json');
let panelCache = { at: 0, zones: [] };
function panelZones() {
  let st;
  try { st = fs.statSync(PANEL_PATH); } catch { panelCache = { at: 0, zones: [] }; return panelCache.zones; }
  if (st.mtimeMs === panelCache.at) return panelCache.zones;
  try {
    const raw = JSON.parse(fs.readFileSync(PANEL_PATH, 'utf8'));
    panelCache = { at: st.mtimeMs, zones: Array.isArray(raw) ? raw : Array.isArray(raw.zones) ? raw.zones : [] };
  } catch (e) {
    console.warn(`panel.json ist ungültig: ${e.message}`); // einmal je Änderung melden, Panel läuft ohne Bereiche weiter
    panelCache = { at: st.mtimeMs, zones: [] };
  }
  return panelCache.zones;
}
const DEFAULT_QUICK = []; // früherer Schnellzugriff – bereits in die Favoriten übernommen (quickMerged)
mergeQuickIntoFavorites();
// Homera-Favoriten: Liste von Geräte- bzw. Kamera-IDs („cam:…“) in der gewünschten Reihenfolge
function mergeQuickIntoFavorites() {
  if (settings.quickMerged) return;
  settings.favorites = cleanFavs([...settings.favorites, ...(settings.quick || DEFAULT_QUICK)]);
  settings.quickMerged = true;
  try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + '\n'); } catch (err) { console.log(`Einstellungen: Favoriten nicht gespeichert (${err.message})`); }
}
// Geräte-Liste (ab 1.23.0, gepflegt in der Tabelle „Geräte im Wanddisplay“): je Geräte-ID ausblenden, umbenennen, in einen anderen Bereich legen.
// { "<id>": { hide: true, name: "…", room: "…" } } – gilt nur im Wanddisplay, Home Assistant bleibt unverändert.
// Alarme (ab 1.26.0): HA-Entitäten, deren Zustand am Wand-iPad und Wandpanel als rote Vollbild-Meldung erscheint,
// z. B. der Pegelsensor im Poolschacht. Stehen in settings.json (hausbezogen), nicht im Code.
function cleanAlarms(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const a of list.slice(0, 20)) {
    if (!a || typeof a !== 'object' || !/^[a-z_]+\.[a-z0-9_]+$/.test(String(a.entity || ''))) continue;
    out.push({ entity: a.entity, state: typeof a.state === 'string' && a.state ? a.state.slice(0, 40) : 'on',
      title: String(a.title || 'Alarm').trim().slice(0, 80), text: String(a.text || '').trim().slice(0, 200) });
  }
  return out;
}
// Wichtelstreich (ab 1.28.3): { ab: Zeitpunkt } – ab dann zeigen Wand-iPad und Panel im Ruhebildschirm einen Wichtel
// und Schneefall. Ein- und ausschalten über POST /api/settings { wichtel: { ab } } bzw. { wichtel: null }.
function cleanWichtel(v) {
  if (!v || typeof v !== 'object') return null;
  const t = Date.parse(v.ab);
  return Number.isFinite(t) ? { ab: new Date(t).toISOString() } : null;
}
function activeAlarms() {
  if (!ha || !settings.alarms || !settings.alarms.length) return [];
  return settings.alarms.map((a) => {
    const s = ha.stateOf(a.entity);
    return s && s.state === a.state ? { entity: a.entity, title: a.title, text: a.text, since: s.last_changed || null } : null;
  }).filter(Boolean);
}
function cleanDevices(map) {
  const out = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  for (const [id, v] of Object.entries(map).slice(0, 1000)) {
    if (!id || id.length > 200 || !v || typeof v !== 'object') continue;
    const e = {};
    if (v.hide === true) e.hide = true;
    if (v.readonly === true) e.readonly = true; // nur Anzeige: kein Ein/Aus (z. B. Wäschetrockner-Steckdose)
    if (typeof v.name === 'string' && v.name.trim()) e.name = v.name.trim().slice(0, 80);
    if (typeof v.room === 'string' && v.room.trim()) e.room = v.room.trim().slice(0, 60);
    if (Object.keys(e).length) out[id] = e;
  }
  return out;
}
function applyDeviceList(rooms) {
  const map = settings.devices || {};
  if (!Object.keys(map).length) return;
  const moves = [];
  for (const r of rooms) {
    r.devices = r.devices.filter((d) => {
      const e = map[d.id];
      if (!e) return true;
      if (e.hide) return false;
      if (e.readonly) d.readonly = true;
      if (e.name) { d.name = e.name; d.devName = e.name; }
      if (e.room && e.room !== r.name) { moves.push([e.room, d]); return false; }
      return true;
    });
  }
  for (const [name, d] of moves) {
    let room = rooms.find((r) => r.name === name);
    if (!room) { room = { name, devices: [] }; rooms.push(room); }
    room.devices.push(d);
  }
}
function cleanFavs(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(String).filter((x) => x && x.length <= 200))].slice(0, 60);
}
// Leuchten zusammenfassen (z. B. mehrere Deckenspots als eine Kachel): [{ id, name, members: [Geräte-IDs] }]
// Das Wanddisplay zeigt dann nur die Gruppe und schaltet/dimmt alle Mitglieder gemeinsam.
function cleanGroups(list) {
  if (!Array.isArray(list)) return [];
  const out = [], seen = new Set();
  for (const g of list.slice(0, 30)) {
    if (!g || typeof g !== 'object') continue;
    const id = String(g.id || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
    const name = String(g.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    const members = [...new Set((Array.isArray(g.members) ? g.members : []).map(String).filter((m) => m && m.length <= 200 && !m.startsWith('grp:')))].slice(0, 40);
    if (!id || seen.has(id) || !name || members.length < 2) continue;
    seen.add(id);
    out.push({ id, name, members });
  }
  return out;
}
function cleanSeason(v, base) {
  const month = (m, d) => (Number.isInteger(Number(m)) && Number(m) >= 1 && Number(m) <= 12 ? Number(m) : d);
  return { mode: ['on', 'off', 'season'].includes(v && v.mode) ? v.mode : base.mode, from: month(v && v.from, base.from), to: month(v && v.to, base.to) };
}
function seasonActive(key, now = new Date()) {
  const s = settings.seasonal[key];
  if (!s || s.mode === 'on') return true;
  if (s.mode === 'off') return false;
  const m = now.getMonth() + 1;
  return s.from <= s.to ? m >= s.from && m <= s.to : m >= s.from || m <= s.to; // auch über den Jahreswechsel
}
let mowerSeen = false;
function settingsView() {
  const out = {};
  for (const k of Object.keys(SEASON_DEFAULTS)) {
    out[k] = { ...settings.seasonal[k], active: seasonActive(k), available: k === 'pool' ? Boolean(pool) : mowerSeen };
  }
  return { seasonal: out, lightGroups: settings.lightGroups, favorites: settings.favorites, devices: settings.devices || {}, alarms: settings.alarms || [], wichtel: settings.wichtel || null };
}
function saveSettings(body) {
  const sea = (body && body.seasonal) || {};
  for (const k of Object.keys(SEASON_DEFAULTS)) if (sea[k]) settings.seasonal[k] = cleanSeason({ ...settings.seasonal[k], ...sea[k] }, settings.seasonal[k]);
  if (body && Array.isArray(body.lightGroups)) settings.lightGroups = cleanGroups(body.lightGroups);
  if (body && Array.isArray(body.favorites)) settings.favorites = cleanFavs(body.favorites);
  if (body && body.devices && typeof body.devices === 'object') settings.devices = cleanDevices(body.devices);
  if (body && Array.isArray(body.alarms)) settings.alarms = cleanAlarms(body.alarms);
  if (body && 'wichtel' in body) settings.wichtel = cleanWichtel(body.wichtel);
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2) + '\n');
  cache.at = 0;
  return settingsView();
}

// ---------------------------------------------------------------- Verbindungen im Betrieb einrichten
// Änderungen brauchen den Einrichtungscode aus dem Protokoll – sonst könnte jeder im WLAN z. B. den Klingel-PIN entfernen.
const SETUP_CODE = String(require('node:crypto').randomInt(100000, 1000000));
const setupFails = { n: 0, until: 0 };
function checkSetupCode(req) {
  if (Date.now() < setupFails.until) throw new HttpError(429, 'Zu viele falsche Codes – bitte in 10 Minuten nochmal.');
  const a = Buffer.from(String(req.headers['x-setup-code'] || '').trim()), b = Buffer.from(SETUP_CODE);
  if (a.length !== b.length || !require('node:crypto').timingSafeEqual(a, b)) {
    if (++setupFails.n >= 5) { setupFails.n = 0; setupFails.until = Date.now() + 10 * 60 * 1000; }
    throw new HttpError(403, 'Einrichtungscode falsch. Er steht im Protokoll des Wanddisplays.');
  }
  setupFails.n = 0;
}
function configFilePath() { return process.env.DASHBOARD_CONFIG || path.join(__dirname, 'config.json'); }
function saveConfigPart(key, value) {
  const p = configFilePath();
  let file = {};
  try { file = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* neu anlegen */ }
  if (value == null) delete file[key]; else file[key] = value;
  fs.writeFileSync(p, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch { /* egal */ }
  config[key] = value == null ? null : value;
  cache.at = 0;
}
async function connectionsView() {
  let haEntities = [], hbSwitches = [], cameras = [];
  if (config.homeassistant) {
    try {
      const r = await fetch(`${config.homeassistant.url.replace(/\/+$/, '')}/api/states`, { headers: { Authorization: `Bearer ${config.homeassistant.token}` }, signal: AbortSignal.timeout(6000) });
      const list = r.ok ? await r.json() : [];
      const bellish = (x) => /klingel|doorbell|ding|bell|ring|türklingel|g410|\bg4\b|_g4_/i.test(`${x.entity_id} ${x.attributes.friendly_name || ''}`);
      haEntities = list.filter((x) => /^(event|binary_sensor|input_boolean)\./.test(x.entity_id))
        .sort((a, b) => bellish(b) - bellish(a) || a.entity_id.localeCompare(b.entity_id)).slice(0, 60)
        .map((x) => ({ id: x.entity_id, name: x.attributes.friendly_name || x.entity_id, hint: bellish(x) }));
    } catch { /* Home Assistant gerade nicht erreichbar */ }
  }
  if (useHb) {
    try {
      const list = await hb('GET', '/api/accessories');
      hbSwitches = (list || []).filter((x) => x.type === 'Switch').map((x) => ({ id: x.uniqueId, name: x.serviceName || (x.accessoryInformation && x.accessoryInformation.Name) || 'Schalter' }))
        .sort((a, b) => /klingel|doorbell|bell/i.test(b.name) - /klingel|doorbell|bell/i.test(a.name));
    } catch { /* Homebridge gerade nicht erreichbar */ }
  }
  let camList = [];
  try { camList = await cams.listCameras(config, hb); cameras = camList.map((c) => c.name); } catch { /* keine */ }
  return {
    bring: config.bring ? { configured: true, email: config.bring.email, list: config.bring.listName || '' } : { configured: false },
    doorbells: config.doorbells.map((d) => ({ id: d.id, name: d.name || 'Klingel', source: d.haEntity ? 'ha' : 'homebridge', target: d.haEntity || d.switchId, camera: d.camera || '',
      hasPin: Boolean(d.pin), openWindow: Number(d.openWindow) || 180, open: d.open !== false, homeApp: Boolean(d.homeApp) })),
    nuki: Boolean(nuki), haEntities, hbSwitches, cameras,
    cameraList: camList.map((c) => ({ name: c.name, own: c.source === 'config', source: c.source, qualities: (c.streams || []).map((x) => x.name) })),
  };
}
async function saveBring(body) {
  if (body.remove) { saveConfigPart('bring', null); bring = null; return { ok: true, removed: true }; }
  const email = String(body.email || (config.bring && config.bring.email) || '').trim();
  const password = String(body.password || '') || (config.bring && body.email === config.bring.email ? config.bring.password : '');
  if (!email || !password) throw new HttpError(400, 'Bitte E-Mail und Passwort eingeben.');
  const probe = require('./bring').createBring({ email, password });
  let lists;
  try { lists = await probe.probe(); } catch (err) { throw new HttpError(err.status === 401 ? 401 : 502, err.message); }
  if (!body.listUuid) return { lists };
  const l = lists.find((x) => x.uuid === body.listUuid);
  if (!l) throw new HttpError(400, 'Diese Liste gibt es im Konto nicht.');
  const cfg = { email, password, listUuid: l.uuid, listName: l.name };
  saveConfigPart('bring', cfg);
  bring = require('./bring').createBring(cfg);
  console.log(`Bring!: Liste „${l.name}“ eingerichtet`);
  return { ok: true };
}
// Kamera hinzufügen (z. B. Aqara G100/G410 über RTSP): jeden Link testen, dann speichern
async function saveCamera(body) {
  const list = Array.isArray(config.cameras) ? config.cameras.slice() : [];
  const name = String(body.name || '').trim().slice(0, 40);
  if (body.remove) {
    saveConfigPart('cameras', list.filter((c) => c.name !== name));
    return { ok: true, removed: true };
  }
  if (!name) throw new HttpError(400, 'Bitte einen Namen für die Kamera eingeben.');
  const user = String(body.user || ''), pass = String(body.pass || '');
  const enc = (x) => x.replace(/[%@:\/?#\s]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
  const withAuth = (u) => {
    const i = u.indexOf('://') + 3;
    if (!user || u.slice(i).split('/')[0].includes('@')) return u;
    return u.slice(0, i) + enc(user) + ':' + enc(pass) + '@' + u.slice(i);
  };
  const urls = (Array.isArray(body.urls) ? body.urls : []).map((u) => String(u || '').trim()).filter(Boolean).slice(0, 3);
  if (!urls.length) throw new HttpError(400, 'Bitte mindestens einen Link (rtsp://… oder http://…) eingeben.');
  for (const u of urls) if (!/^(rtsps?|https?):\/\/[^\s]+$/i.test(u)) throw new HttpError(400, `Das ist kein gültiger Kamera-Link: ${u.slice(0, 60)}`);
  const full = urls.map(withAuth);
  const labels = full.length === 1 ? ['Standard'] : full.length === 2 ? ['Niedrig', 'Hoch'] : ['Niedrig', 'Mittel', 'Hoch'];
  const results = await Promise.all(full.map((u, i) => cams.snapshot({ id: `test-${Date.now()}-${i}`, snapshot: u }, config)
    .then(() => null).catch((err) => `${labels[i]}: ${err.message}`)));
  const bad = results.filter(Boolean);
  if (bad.length) throw new HttpError(502, `Kamera antwortet nicht – ${bad.join(' · ')}. Link, Benutzername und Passwort prüfen.`);
  const cam = { name, snapshot: full[0] };
  const rtsp = full.map((u, i) => ({ name: labels[i], url: u })).filter((x) => !/^https?:/i.test(x.url));
  if (rtsp.length) cam.streams = rtsp;
  saveConfigPart('cameras', list.filter((c) => c.name !== name).concat(cam));
  console.log(`Kamera „${name}“ eingerichtet (${labels.slice(0, full.length).join(' / ')})`);
  return { ok: true };
}
function saveDoorbell(body) {
  const list = config.doorbells.slice();
  const id = String(body.id || '');
  const old = list.find((b) => b.id === id) || {};
  if (body.remove) {
    saveConfigPart('doorbells', list.filter((b) => b.id !== id)); saveConfigPart('doorbell', null); bellStates.delete(id);
    return { ok: true, removed: true };
  }
  const name = String(body.name || '').trim().slice(0, 30) || 'Klingel';
  if (list.some((b) => b.id !== id && (b.name || '').toLowerCase() === name.toLowerCase())) throw new HttpError(400, `Es gibt schon eine Klingel „${name}“.`);
  const d = { id: old.id || `b${Date.now().toString(36)}`, name, camera: String(body.camera || ''), openWindow: Math.min(600, Math.max(30, Number(body.openWindow) || 180)),
    open: body.open !== false, homeApp: Boolean(body.homeApp) };
  if (body.source === 'ha') {
    if (!/^(event|binary_sensor|input_boolean)\.[\w]+$/.test(String(body.target || ''))) throw new HttpError(400, 'Bitte eine Entität aus Home Assistant wählen.');
    d.haEntity = body.target;
  } else {
    if (!body.target) throw new HttpError(400, 'Bitte den Klingel-Schalter aus Homebridge wählen.');
    d.switchId = String(body.target);
  }
  const clash = list.find((b) => b.id !== d.id && ((d.haEntity && b.haEntity === d.haEntity) || (d.switchId && b.switchId === d.switchId)));
  if (clash) throw new HttpError(400, `Dieser Auslöser gehört schon zur Klingel „${clash.name || 'Klingel'}“.`);
  if (body.clearPin) { /* ohne PIN */ } else if (body.pin) {
    if (!/^\d{4,8}$/.test(String(body.pin))) throw new HttpError(400, 'Der PIN muss aus 4 bis 8 Ziffern bestehen.');
    d.pin = String(body.pin);
  } else if (old.pin) d.pin = old.pin;
  if (old.lock) d.lock = old.lock;
  const i = list.findIndex((b) => b.id === d.id);
  if (i >= 0) list[i] = d; else list.push(d);
  saveConfigPart('doorbells', list); saveConfigPart('doorbell', null);
  bellStates.delete(d.id);
  console.log(`Klingel „${name}“: eingerichtet (${d.haEntity || 'Homebridge-Schalter'})${d.pin ? ' mit PIN' : ''}`);
  return { ok: true, id: d.id };
}

// ---------------------------------------------------------------- Türklingel
// Apple Home schaltet beim Klingeln einen (Dummy-)Schalter in Homebridge ein. Der Server merkt sich den Zeitpunkt,
// schaltet den Schalter gleich wieder aus und meldet das Klingeln an alle Wanddisplays.
// „Tür öffnen“ über Nuki ist nur kurz nach einem Klingeln möglich (und wenn eingestellt nur mit PIN).
const crypto = require('node:crypto');
const bellStates = new Map(); // id → { ringAt, error, lastHA, opens }
function bellState(id) { if (!bellStates.has(id)) bellStates.set(id, { ringAt: 0, error: null, lastHA: null, opens: [] }); return bellStates.get(id); }
function bellWindow(b) { return Math.max(30, Number(b && b.openWindow) || 180) * 1000; }
function rang(b, st) { st.ringAt = Date.now(); console.log(`Klingel „${b.name || 'Klingel'}“: ${new Date().toLocaleTimeString('de-AT')}`); }
let bellBusy = false;
async function bellPoll() {
  if (!config.doorbells.length || bellBusy) return;
  bellBusy = true;
  try { await Promise.all(config.doorbells.map((b) => (b.haEntity ? bellPollHA(b) : bellPollHB(b)))); } finally { bellBusy = false; }
}
async function bellPollHB(b) {
  const st = bellState(b.id), id = b.switchId;
  try {
    let svc;
    try { svc = await hb('GET', `/api/accessories/${encodeURIComponent(id)}`); } catch (err) {
      const list = await hb('GET', '/api/accessories');
      svc = (list || []).find((x) => x.uniqueId === id);
    }
    if (!svc) { st.error = 'Der Klingel-Schalter wurde in Homebridge nicht gefunden.'; return; }
    const on = (svc.serviceCharacteristics || []).find((c) => c.type === 'On');
    if (on && (on.value === true || on.value === 1)) {
      rang(b, st);
      await hb('PUT', `/api/accessories/${encodeURIComponent(id)}`, { characteristicType: 'On', value: false }).catch(() => {});
    }
    st.error = null;
  } catch (err) {
    st.error = err.message;
  }
}
// Klingel aus Home Assistant: event.* (neuer Zeitstempel = Klingeln), binary_sensor/input_boolean (wird „on“)
async function bellPollHA(b) {
  const st = bellState(b.id), eid = b.haEntity;
  if (!config.homeassistant) { st.error = 'Home Assistant ist nicht verbunden.'; return; }
  try {
    const r = await fetch(`${config.homeassistant.url.replace(/\/+$/, '')}/api/states/${encodeURIComponent(eid)}`, { headers: { Authorization: `Bearer ${config.homeassistant.token}` }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) { st.error = `Klingel-Entität ${eid} nicht gefunden (${r.status}).`; return; }
    const s2 = await r.json();
    if (eid.startsWith('event.')) {
      if (st.lastHA !== null && s2.state !== st.lastHA && s2.state !== 'unavailable' && s2.state !== 'unknown') rang(b, st);
      st.lastHA = s2.state;
    } else {
      const on = s2.state === 'on';
      if (on && st.lastHA !== 'on') rang(b, st);
      st.lastHA = s2.state;
      if (on && eid.startsWith('input_boolean.')) await fetch(`${config.homeassistant.url.replace(/\/+$/, '')}/api/services/input_boolean/turn_off`, { method: 'POST', headers: { Authorization: `Bearer ${config.homeassistant.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ entity_id: eid }) }).catch(() => {});
    }
    st.error = null;
  } catch (err) { st.error = err.message; }
}
// zuletzt geklingelt (oder die erste Klingel, wenn noch keine geklingelt hat)
function lastBell() {
  let best = null;
  for (const b of config.doorbells) if (!best || bellState(b.id).ringAt > bellState(best.id).ringAt) best = b;
  return best;
}
const canOpenAt = (b) => Boolean(nuki) && b.open !== false;
function bellView() {
  const b = lastBell();
  if (!b) return null;
  const st = bellState(b.id);
  const left = st.ringAt && st.usedAt !== st.ringAt ? st.ringAt + bellWindow(b) - Date.now() : 0;
  const problems = config.doorbells.map((x) => bellState(x.id).error && (config.doorbells.length > 1 ? `${x.name || 'Klingel'}: ${bellState(x.id).error}` : bellState(x.id).error)).filter(Boolean);
  return {
    id: b.id, name: b.name || 'Klingel', count: config.doorbells.length,
    ringAt: st.ringAt ? new Date(st.ringAt).toISOString() : null,
    camera: b.camera || '', homeApp: Boolean(b.homeApp),
    lock: canOpenAt(b) ? (b.lock || 'auto') : null,
    canOpen: canOpenAt(b) && left > 0,
    openUntil: canOpenAt(b) && left > 0 ? new Date(st.ringAt + bellWindow(b)).toISOString() : null,
    needsPin: Boolean(b.pin),
    problem: problems.join(' · '),
  };
}
async function bellOpen(body) {
  const b = (body && body.id && config.doorbells.find((x) => x.id === body.id)) || lastBell();
  if (!b || !nuki) throw new HttpError(404, 'Keine Klingel mit Nuki eingerichtet.');
  if (b.open === false) throw new HttpError(403, `Bei der Klingel „${b.name || 'Klingel'}“ ist „Tür öffnen“ ausgeschaltet.`);
  const st = bellState(b.id);
  if (!st.ringAt || st.usedAt === st.ringAt || Date.now() - st.ringAt > bellWindow(b)) throw new HttpError(403, 'Öffnen geht nur kurz nach dem Klingeln.');
  // Schutz gegen Durchprobieren: höchstens 5 Versuche pro Klingeln
  st.opens = st.opens.filter((t) => t > st.ringAt);
  if (st.opens.length >= 5) throw new HttpError(429, 'Zu viele Versuche – bitte die Nuki-App verwenden.');
  st.opens.push(Date.now());
  if (b.pin) {
    const x = Buffer.from(String((body && body.pin) || '')), y = Buffer.from(String(b.pin));
    if (x.length !== y.length || !crypto.timingSafeEqual(x, y)) throw new HttpError(403, 'PIN falsch.');
  }
  try {
    const r = await nuki.unlatch(b.lock && b.lock !== 'auto' ? b.lock : '');
    console.log(`Klingel „${b.name || 'Klingel'}“: Tür über das Wanddisplay geöffnet (${new Date().toLocaleTimeString('de-AT')})`);
    st.usedAt = st.ringAt; // nur einmal pro Klingeln
    cache.at = 0;
    return r;
  } catch (err) { throw new HttpError(err.status && err.status < 500 ? err.status : 502, err.message); }
}

// ---------------------------------------------------------------- Homebridge-Client
let accessToken = config.token || null;
let tokenExpiresAt = config.token ? Infinity : 0;
let loginPromise = null;

async function login() {
  if (config.token) return config.token;
  if (loginPromise) return loginPromise;
  loginPromise = (async () => {
    let res;
    try {
      res = await requestLogin();
    } catch (err) {
      throw new HttpError(502, `Homebridge unter ${config.homebridgeUrl} ist nicht erreichbar (${err.cause?.code || err.cause?.errors?.[0]?.code || (err.name === "TimeoutError" ? "Zeitüberschreitung" : "keine Antwort")}).`);
    }
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403
        ? 'Benutzername oder Passwort stimmen nicht.'
        : `Homebridge antwortet mit Status ${res.status}.`;
      throw new HttpError(502, `Anmeldung bei Homebridge fehlgeschlagen. ${hint}`);
    }
    const data = await res.json();
    accessToken = data.access_token;
    const ttl = Number(data.expires_in) || 3600;
    tokenExpiresAt = Date.now() + (ttl - 60) * 1000;
    return accessToken;
  })();
  try {
    return await loginPromise;
  } finally {
    loginPromise = null;
  }
}

async function requestLogin() {
  const signal = AbortSignal.timeout(8000);
  if (config.username) {
    return fetch(`${config.homebridgeUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: config.username, password: config.password }),
      signal,
    });
  }
  // Homebridge-Oberfläche ohne Anmeldung (auth: none)
  return fetch(`${config.homebridgeUrl}/api/auth/noauth`, { method: 'POST', signal });
}

async function hb(method, apiPath, body, retried = false) {
  if (!accessToken || Date.now() > tokenExpiresAt) await login();
  let res;
  try {
    res = await fetch(`${config.homebridgeUrl}${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new HttpError(502, `Homebridge unter ${config.homebridgeUrl} ist nicht erreichbar (${err.cause?.code || err.cause?.errors?.[0]?.code || (err.name === "TimeoutError" ? "Zeitüberschreitung" : "keine Antwort")}).`);
  }
  if (res.status === 401 && !retried && !config.token) {
    accessToken = null;
    return hb(method, apiPath, body, true);
  }
  if (res.status === 401 || res.status === 403) {
    throw new HttpError(502, config.token
      ? 'Der Homebridge-Token wird nicht akzeptiert.'
      : 'Homebridge verweigert den Zugriff.');
  }
  if (!res.ok) {
    let detail = '';
    try { detail = (await res.json()).message || ''; } catch { /* egal */ }
    if (apiPath.startsWith('/api/accessories') && /insecure|-I/i.test(String(detail))) {
      throw new HttpError(502, 'Homebridge läuft nicht im Modus „Zubehörsteuerung“ (Insecure Mode, -I). Bitte in den Homebridge-Einstellungen aktivieren.');
    }
    throw new HttpError(502, `Homebridge-Fehler ${res.status} bei ${apiPath}${detail ? `: ${detail}` : ''}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- Geräte aufbereiten
const CONTROLLABLE = { Lightbulb: 'light', Switch: 'switch', Outlet: 'outlet' };
const SENSORS = {
  TemperatureSensor: 'temperature',
  // Heizkörper-/Raumthermostate liefern ebenfalls die Raumtemperatur (nur Anzeige)
  Thermostat: 'temperature',
  HeaterCooler: 'temperature',
  HumiditySensor: 'humidity',
  MotionSensor: 'motion',
  OccupancySensor: 'occupancy',
  ContactSensor: 'contact',
  LightSensor: 'lightlevel',
  LeakSensor: 'leak',
  AirQualitySensor: 'airquality',
  CarbonDioxideSensor: 'co2',
  SmokeSensor: 'smoke',
};
const MEDIA_TYPES = new Set(['Speaker', 'SmartSpeaker', 'Television']);
const LIGHT_CHARS = ['On', 'Brightness', 'Hue', 'Saturation', 'ColorTemperature'];

function charMap(service) {
  const map = {};
  for (const c of service.serviceCharacteristics || []) map[c.type] = c;
  return map;
}

// Merkmal über Typ oder Beschreibung finden (Plugins wie homebridge-zp nutzen eigene Merkmale)
function findChar(service, re) {
  return (service.serviceCharacteristics || []).find((c) => re.test(String(c.type)) || re.test(String(c.description || '')));
}

function num(v) {
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Medien-Geräte (Sonos & Co.) erkennen und ihre Bedien-Merkmale bestimmen
function mediaInfo(service) {
  const maker = String(service.accessoryInformation?.Manufacturer || '');
  const name = String(service.serviceName || '');
  if (/\bleds?\b|alarm/i.test(name)) return null;
  const isSonos = /sonos/i.test(maker);
  let volume = findChar(service, /^volume$/i);
  if (!volume && isSonos) volume = findChar(service, /^(brightness|rotationspeed)$/i);
  if (!volume && !MEDIA_TYPES.has(service.type)) return null;
  if (!isSonos && !MEDIA_TYPES.has(service.type) && !findChar(service, /track|media/i)) {
    // ein beliebiges Gerät mit Lautstärke, aber ohne Wiedergabe – nur übernehmen, wenn es schaltbar ist
    if (!findChar(service, /^on$/i)) return null;
  }
  const on = findChar(service, /^on$/i);
  const target = findChar(service, /^targetmediastate$/i);
  const current = findChar(service, /^currentmediastate$/i);
  const active = findChar(service, /^active$/i);
  let play = null;
  if (on && on.canWrite) play = { type: on.type, mode: 'on' };
  else if (target && target.canWrite) play = { type: target.type, mode: 'media' };
  else if (active && active.canWrite) play = { type: active.type, mode: 'active' };
  let playing = false;
  if (on) playing = Boolean(num(on.value));
  else if (current) playing = num(current.value) === 0;
  else if (active) playing = num(active.value) === 1;
  const mute = findChar(service, /^mute$/i);
  const track = findChar(service, /current ?track|^track$/i);
  const group = findChar(service, /sonos ?group/i);
  return {
    playing,
    play,
    volume: volume ? num(volume.value) : null,
    volumeType: volume && volume.canWrite ? volume.type : null,
    volumeRange: volume ? { min: volume.minValue ?? 0, max: volume.maxValue ?? 100 } : null,
    muted: mute ? Boolean(num(mute.value)) : null,
    muteType: mute && mute.canWrite ? mute.type : null,
    track: track && typeof track.value === 'string' ? track.value : '',
    group: group && typeof group.value === 'string' ? group.value : '',
    maker,
  };
}

function normalize(service, customName) {
  const media = mediaInfo(service);
  const kind = media ? 'media' : CONTROLLABLE[service.type] || SENSORS[service.type];
  if (!kind) return null;
  const c = charMap(service);
  const val = (t) => (c[t] ? c[t].value : undefined);
  const range = (t) => (c[t] ? { min: c[t].minValue, max: c[t].maxValue, step: c[t].minStep } : null);

  const device = {
    id: service.uniqueId,
    kind,
    name: customName || service.serviceName || service.accessoryInformation?.Name || 'Gerät',
    accessory: service.accessoryInformation?.Name || '',
    lowBattery: val('StatusLowBattery') === 1,
    battery: num(val('BatteryLevel')),
    fault: num(val('StatusFault')) === 1,
  };

  if (media) {
    const { maker, ...rest } = media;
    return Object.assign(device, rest, { sonos: /sonos/i.test(maker) });
  }

  if (CONTROLLABLE[service.type]) {
    device.on = Boolean(num(val('On')));
    if (service.type === 'Outlet' && c.OutletInUse) device.inUse = Boolean(num(val('OutletInUse')));
    if (c.Brightness?.canWrite) {
      device.brightness = num(val('Brightness'));
      device.brightnessRange = range('Brightness');
    }
    if (c.Hue?.canWrite && c.Saturation?.canWrite) {
      device.color = { hue: num(val('Hue')), saturation: num(val('Saturation')) };
    }
    if (c.ColorTemperature?.canWrite) {
      device.colorTemperature = num(val('ColorTemperature')); // Mired
      device.colorTemperatureRange = range('ColorTemperature');
    }
    return device;
  }

  switch (kind) {
    case 'temperature': device.value = num(val('CurrentTemperature')); device.unit = '°C'; break;
    case 'humidity': device.value = num(val('CurrentRelativeHumidity')); device.unit = '%'; break;
    case 'lightlevel': device.value = num(val('CurrentAmbientLightLevel')); device.unit = 'lx'; break;
    case 'motion': device.active = Boolean(num(val('MotionDetected'))); break;
    case 'occupancy': device.active = num(val('OccupancyDetected')) === 1; break;
    case 'contact': device.active = num(val('ContactSensorState')) === 1; break; // 1 = offen
    case 'leak': device.active = num(val('LeakDetected')) === 1; break;
    case 'smoke': device.active = num(val('SmokeDetected')) === 1; break;
    case 'co2':
      device.active = num(val('CarbonDioxideDetected')) === 1;
      device.value = num(val('CarbonDioxideLevel')); device.unit = 'ppm';
      break;
    case 'airquality': device.value = num(val('AirQuality')); break; // 1 sehr gut … 5 schlecht
  }
  return device;
}

// welche Merkmale eines Dienstes das Dashboard ändern darf
function allowedChars(service) {
  const media = mediaInfo(service);
  if (media) return new Set([media.play?.type, media.volumeType, media.muteType].filter(Boolean));
  if (CONTROLLABLE[service.type]) return new Set(LIGHT_CHARS);
  return new Set();
}

// ---------------------------------------------------------------- Mähroboter
// Ein Mähroboter besteht in Homebridge aus mehreren Diensten (Zeitplan-Schalter, Pause-Schalter,
// Bewegungs-, Ankunfts- und Abfahrtssensor, Akku). Das Dashboard fasst sie zu einem Gerät zusammen.
const accKey = (s) => `${s.instance?.username || s.instance?.name || ''}:${s.aid}:${s.accessoryInformation?.Name || ''}`;
const isMowerService = (s) => /husqvarna|gardena|automower/i.test(`${s.accessoryInformation?.Manufacturer || ''} ${s.accessoryInformation?.Model || ''}`);

function buildMower(group, customName) {
  const first = group[0];
  const ch = (svc, t) => (svc ? charMap(svc)[t] : undefined);
  const val = (svc, t) => (ch(svc, t) ? ch(svc, t).value : undefined);
  const switches = group.filter((g) => g.type === 'Switch');
  const pause = switches.find((g) => /pause/i.test(g.serviceName || ''));
  const schedule = switches.find((g) => g !== pause);
  const motion = group.find((g) => g.type === 'MotionSensor');
  const contacts = group.filter((g) => g.type === 'ContactSensor');
  const arriving = contacts.find((g) => /ankunft|arriv|home|lade/i.test(g.serviceName || ''));
  const leaving = contacts.find((g) => g !== arriving && /verlass|leav|depart|abfahr/i.test(g.serviceName || ''));
  const battery = group.find((g) => g.type === 'Battery' || g.type === 'BatteryService') || group.find((g) => ch(g, 'BatteryLevel'));
  const m = {
    id: `mower:${accKey(first)}`,
    kind: 'mower',
    name: customName || first.accessoryInformation?.Name || 'Mähroboter',
    model: first.accessoryInformation?.Model || '',
    battery: num(val(battery, 'BatteryLevel')),
    charging: num(val(battery, 'ChargingState')) === 1,
    lowBattery: num(val(battery, 'StatusLowBattery')) === 1,
    moving: Boolean(num(val(motion, 'MotionDetected'))),
    fault: num(val(motion, 'StatusFault')) === 1,
    tampered: num(val(motion, 'StatusTampered')) === 1,
    goingHome: num(val(arriving, 'ContactSensorState')) === 1,
    leaving: num(val(leaving, 'ContactSensorState')) === 1,
    scheduleId: schedule && ch(schedule, 'On')?.canWrite ? schedule.uniqueId : null,
    scheduleOn: Boolean(num(val(schedule, 'On'))),
    pauseId: pause && ch(pause, 'On')?.canWrite ? pause.uniqueId : null,
    paused: Boolean(num(val(pause, 'On'))),
  };
  m.status = m.fault ? 'fault' : m.tampered ? 'tampered' : m.paused ? 'paused' : m.leaving ? 'leaving'
    : m.goingHome ? 'goingHome' : m.moving ? 'mowing' : m.charging ? 'charging' : 'parked';
  return m;
}

let cache = { at: 0, data: null, raw: null };

async function loadDevices(force = false) {
  if (!force && cache.data && Date.now() - cache.at < 1500) return cache.data;
  let services = [], layout = [], hbProblem = '';
  if (useHb) {
    try {
      [services, layout] = await Promise.all([
        hb('GET', '/api/accessories'),
        hb('GET', '/api/accessories/layout').catch(() => []),
      ]);
    } catch (err) {
      if (!ha) throw err; // ohne Home Assistant ist Homebridge die einzige Quelle
      hbProblem = err.message;
    }
  }

  const byId = new Map(services.map((s) => [s.uniqueId, s]));
  const used = new Set();
  const rooms = [];
  // Mähroboter-Dienste je Gerät bündeln
  const mowerGroups = new Map();
  for (const s of services) if (isMowerService(s)) {
    const k = accKey(s);
    if (!mowerGroups.has(k)) mowerGroups.set(k, []);
    mowerGroups.get(k).push(s);
  }
  const mowerEmitted = new Set();
  mowerSeen = mowerGroups.size > 0;
  const mowerOn = seasonActive('mower');
  const asDevice = (svc, customName) => {
    if (!mowerGroups.has(accKey(svc))) return normalize(svc, customName);
    const k = accKey(svc);
    if (mowerEmitted.has(k)) return null;
    mowerEmitted.add(k);
    for (const g of mowerGroups.get(k)) used.add(g.uniqueId);
    // außerhalb der Saison ganz ausblenden (auch nicht als einzelne Schalter)
    return mowerOn ? buildMower(mowerGroups.get(k), null) : null;
  };

  for (const room of Array.isArray(layout) ? layout : []) {
    const label = room.name === 'Default Room' ? 'Ohne Raum' : room.name;
    if (config.hiddenRooms.includes(room.name) || config.hiddenRooms.includes(label)) {
      for (const ref of room.services || []) used.add(ref.uniqueId);
      continue;
    }
    const devices = [];
    for (const ref of room.services || []) {
      used.add(ref.uniqueId);
      if (ref.hidden) continue;
      const svc = byId.get(ref.uniqueId);
      const d = svc && asDevice(svc, ref.customName);
      if (d) devices.push(d);
    }
    if (devices.length) rooms.push({ name: label, devices, ...(room.name === 'Default Room' ? { unassigned: true } : {}) });
  }

  const rest = services.filter((s) => !used.has(s.uniqueId)).map((s) => (used.has(s.uniqueId) ? null : asDevice(s))).filter(Boolean);
  if (rest.length && !config.hiddenRooms.includes('Weitere')) {
    rooms.push({ name: rooms.length ? 'Weitere' : 'Alle Geräte', devices: rest, ...(rooms.length ? { unassigned: true } : {}) });
  }
  // Pool (iAquaLink) in seinen Raum einhängen
  if (pool && seasonActive('pool')) {
    const pds = pool.devices();
    if (pds.length) {
      const label = config.pool.room || 'Garten';
      let room = rooms.find((r) => r.name === label);
      if (!room) { room = { name: label, devices: [] }; rooms.push(room); }
      room.devices.push(...pds);
    }
  }
  // Home Assistant: Bereiche als Räume, gleichnamige Räume werden zusammengeführt
  if (ha) {
    // Mähroboter aus Home Assistant: Saison beachten; gibt es dort einen, ersetzt er den aus Homebridge
    const haRooms = ha.rooms().map((r) => ({ ...r, devices: r.devices.filter((d) => d.kind !== 'mower' || seasonActive('mower')) }));
    if (ha.rooms().some((r) => r.devices.some((d) => d.kind === 'mower'))) {
      mowerSeen = true;
      for (const room of rooms) room.devices = room.devices.filter((d) => d.kind !== 'mower' || String(d.id).startsWith('ha:'));
    }
    // Parallelbetrieb: Geräte, die es in Home Assistant und Homebridge gibt (gleiche Art, gleicher Name), nur einmal –
    // die Home-Assistant-Variante gewinnt (meldet Änderungen sofort)
    const key = (d) => `${d.kind}|${String(d.name || '').toLowerCase().replace(/\s+/g, ' ').trim()}`;
    const haKeys = new Set(haRooms.flatMap((r) => r.devices.map(key)));
    for (const room of rooms) room.devices = room.devices.filter((d) => !haKeys.has(key(d)));
    for (const r of haRooms) {
      let room = rooms.find((x) => x.name === r.name);
      if (!room) { room = { name: r.name, devices: [] }; rooms.push(room); }
      room.devices.push(...r.devices);
    }
  }
  // Haushaltsgeräte (Home Connect) in ihren Raum einhängen
  if (homeconnect) {
    const hds = homeconnect.devices();
    if (hds.length) {
      const label = config.homeconnect.room || 'Küche';
      let room = rooms.find((r) => r.name === label);
      if (!room) { room = { name: label, devices: [] }; rooms.push(room); }
      room.devices.push(...hds);
    }
  }
  // Nuki-Schloss in seinen Raum einhängen
  if (nuki) {
    const nds = nuki.devices();
    if (nds.length) {
      const label = config.nuki.room || 'Flur';
      let room = rooms.find((r) => r.name === label);
      if (!room) { room = { name: label, devices: [] }; rooms.push(room); }
      room.devices.push(...nds);
    }
  }
  // Geräte ohne Raum immer ans Ende
  rooms.sort((a, b) => Boolean(a.unassigned) - Boolean(b.unassigned));

  // Klingel-Schalter nicht als Gerät anzeigen
  const bellIds = new Set(config.doorbells.flatMap((b) => [b.switchId, b.haEntity && `ha:${b.haEntity}`]).filter(Boolean));
  if (bellIds.size) for (const r of rooms) r.devices = r.devices.filter((d) => !bellIds.has(d.id));
  applyDeviceList(rooms);
  for (let i = rooms.length - 1; i >= 0; i--) if (!rooms[i].devices.length) rooms.splice(i, 1);
  const data = { title: config.title, updatedAt: new Date().toISOString(), pageVersion: pageVersion(), rooms, lightGroups: settings.lightGroups, favorites: settings.favorites, panelZones: panelZones(), alarms: activeAlarms(), wichtel: settings.wichtel || null,
    moods: ha ? ha.moods() : { list: [], anyOn: false }, energy: solar ? { ...solar.snapshot(), tip: insights ? insights.top() : null } : null, weather: weather ? weather.snapshot() : null, shopping: bring ? bring.snapshot() : null,
    sources: { homebridge: useHb ? (hbProblem ? 'error' : 'ok') : 'off', homeassistant: ha ? (ha.status().error ? 'error' : ha.status().live ? 'live' : 'ok') : 'off' },
    problems: [hbProblem && `Homebridge: ${hbProblem}`, ha && ha.status().error && `Home Assistant: ${ha.status().error}`].filter(Boolean) };
  cache = { at: Date.now(), data, raw: byId };
  return data;
}

async function setCharacteristic(id, characteristic, value) {
  if (typeof characteristic !== 'string' || !characteristic) throw new HttpError(400, 'Eigenschaft fehlt.');
  if (characteristic === 'On' && settings.devices && settings.devices[id] && settings.devices[id].readonly) throw new HttpError(403, 'Dieses Gerät ist im Wanddisplay nur zur Anzeige.');
  if (String(id).startsWith('ha:')) {
    if (!ha) throw new HttpError(404, 'Home Assistant ist nicht eingerichtet.');
    try { await ha.set(id, characteristic, value); cache.at = 0; return { id, characteristic, value }; } catch (err) { throw new HttpError(err.status && err.status < 500 ? err.status : 502, err.message); }
  }
  if (String(id).startsWith('nuki:')) {
    if (!nuki) throw new HttpError(404, 'Kein Nuki eingerichtet.');
    // Sicherheit: am Wanddisplay nur zusperren – aufsperren geht nur über die Nuki-App
    if (characteristic !== 'lock') throw new HttpError(403, 'Aufsperren ist am Wanddisplay nicht möglich – bitte die Nuki-App verwenden.');
    try { const r = await nuki.lock(id); cache.at = 0; return r; } catch (err) { throw new HttpError(err.status && err.status < 500 ? err.status : 502, err.message); }
  }
  if (String(id).startsWith('pool:')) {
    if (!pool) throw new HttpError(404, 'Kein Pool eingerichtet.');
    try { const r = await pool.set(id, characteristic, value); cache.at = 0; return r; } catch (err) { throw new HttpError(err.status && err.status < 500 ? err.status : 502, err.message); }
  }
  if (!cache.raw || !cache.raw.has(id)) await loadDevices(true);
  const svc = cache.raw.get(id);
  if (!svc) throw new HttpError(404, 'Gerät nicht gefunden.');
  if (!allowedChars(svc).has(characteristic)) {
    throw new HttpError(400, `„${characteristic}“ darf bei diesem Gerät über das Dashboard nicht geändert werden.`);
  }
  const c = charMap(svc)[characteristic];
  if (!c || !c.canWrite) throw new HttpError(400, `Das Gerät hat keine änderbare Eigenschaft „${characteristic}“.`);

  let v;
  if (c.format === 'bool' || characteristic === 'On') {
    v = Boolean(value);
  } else {
    v = Number(value);
    if (!Number.isFinite(v)) throw new HttpError(400, 'Ungültiger Wert.');
    if (typeof c.minValue === 'number') v = Math.max(c.minValue, v);
    if (typeof c.maxValue === 'number') v = Math.min(c.maxValue, v);
    v = Math.round(v);
  }
  await hb('PUT', `/api/accessories/${encodeURIComponent(id)}`, { characteristicType: characteristic, value: v });
  cache.at = 0; // nächste Abfrage frisch laden
  return { id, characteristic, value: v };
}

async function allLightsOff() {
  const data = await loadDevices(true);
  const targets = data.rooms.flatMap((r) => r.devices).filter((d) => d.kind === 'light' && d.on);
  const results = await Promise.allSettled(targets.map((d) => setCharacteristic(d.id, 'On', false)));
  return { switchedOff: results.filter((r) => r.status === 'fulfilled').length, failed: results.filter((r) => r.status === 'rejected').length };
}

async function pauseAllMedia() {
  const data = await loadDevices(true);
  const targets = data.rooms.flatMap((r) => r.devices).filter((d) => d.kind === 'media' && d.playing && d.play);
  const value = (d) => (d.play.mode === 'media' ? 1 : d.play.mode === 'active' ? 0 : false);
  const results = await Promise.allSettled(targets.map((d) => setCharacteristic(d.id, d.play.type, value(d))));
  return { paused: results.filter((r) => r.status === 'fulfilled').length };
}

// ---------------------------------------------------------------- HTTP-Server
const zlib = require('node:zlib');
const wantsGzip = (res) => /\bgzip\b/.test((res.req && res.req.headers['accept-encoding']) || '');
function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  let payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const headers = {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extra,
  };
  // Text ab 1 KB komprimiert ausliefern – spart beim iPad Ladezeit im WLAN
  if (!headers['Content-Encoding'] && /json|text|javascript|svg|manifest/.test(type) && Buffer.byteLength(payload) > 1024 && wantsGzip(res)) {
    payload = zlib.gzipSync(payload, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(status, headers);
  res.end(payload);
}

function readText(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) { reject(new HttpError(413, 'Anfrage zu groß.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
function readBody(req, limit = 10_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new HttpError(413, 'Anfrage zu groß.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new HttpError(400, 'Anfrage ist kein gültiges JSON.')); }
    });
    req.on('error', reject);
  });
}

const STATIC = {
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
  // Produktbilder für Homera (Herd, Geschirrspüler, Lautsprecher)
  ...Object.fromEntries(['oven', 'dishwasher', 'symfonisk', 'sonos-beam'].map((n) => [`/img/${n}.webp`, [`img/${n}.webp`, 'image/webp']])),
  // three.js (MIT) für Homera Next Gen, nur geladen, wenn die 3D-Ansicht eingeschaltet ist
  '/vendor/three.min.js': ['vendor/three.min.js', 'text/javascript; charset=utf-8'],
  '/vendor/OrbitControls.js': ['vendor/OrbitControls.js', 'text/javascript; charset=utf-8'],
  // Schrift Manrope (SIL Open Font License) für den Ruhebildschirm am Wandpanel
  ...Object.fromEntries([400, 500, 600, 700].map((w) => [`/fonts/manrope-${w}.woff2`, [`fonts/manrope-${w}.woff2`, 'font/woff2']])),
};

let pageCache = { mtime: 0, html: null, gz: null, etag: '' };
// Version der Seite (meta dashboard-version): geht mit jedem Geräte-Update raus, damit offene Seiten nach einem Update selbst neu laden (1.28.10)
let pv = { mtime: 0, v: '' };
function pageVersion() {
  try {
    const file = path.join(PUBLIC_DIR, 'index.html'), mtime = fs.statSync(file).mtimeMs;
    if (pv.mtime !== mtime) { const m = fs.readFileSync(file, 'utf8').slice(0, 2000).match(/name="dashboard-version" content="([^"]+)"/); pv = { mtime, v: m ? m[1] : '' }; }
  } catch { /* egal */ }
  return pv.v;
}
function servePage(res) {
  const file = path.join(PUBLIC_DIR, 'index.html');
  const mtime = fs.statSync(file).mtimeMs;
  if (pageCache.mtime !== mtime) pageCache = { mtime, ...buildPage(fs.readFileSync(file, 'utf8')) };
  const headers = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: pageCache.etag, Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  if (res.req && res.req.headers['if-none-match'] === pageCache.etag) { res.writeHead(304, headers); return res.end(); }
  if (wantsGzip(res)) { res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' }); return res.end(pageCache.gz); }
  res.writeHead(200, headers);
  res.end(pageCache.html);
}
function buildPage(fragment) {
  const html = '<!doctype html>\n<html lang="de">\n<head>\n<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">\n'
    + '<meta name="apple-mobile-web-app-capable" content="yes">\n'
    + '<meta name="mobile-web-app-capable" content="yes">\n'
    + '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n'
    + '<meta name="apple-mobile-web-app-title" content="Zuhause">\n'
    + '<link rel="apple-touch-icon" href="/apple-touch-icon.png">\n'
    + '<link rel="manifest" href="/manifest.webmanifest">\n<link rel="icon" href="/icon.svg">\n'
    + '<style>[hidden]{display:none!important}html,body{margin:0}</style>\n'
    + '</head>\n<body>\n' + fragment + '\n</body>\n</html>\n';
  const buf = Buffer.from(html);
  return { html: buf, gz: zlib.gzipSync(buf, { level: 9 }), etag: `"${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16)}"` };
}

// ---------------------------------------------------------------- Live-Verbindung zum iPad
// Statt dass jedes iPad alle paar Sekunden fragt, schickt der Server Änderungen sofort (Server-Sent Events).
// Home Assistant meldet Änderungen selbst – dann geht es ohne Wartezeit raus; Homebridge & Co. prüft der
// Server alle 1,5 Sekunden, aber nur solange ein iPad verbunden ist.
const sseClients = new Set();
let push = { json: '', key: '', busy: false, builtAt: 0, haChanged: -1, kick: false };
function pushKick() { push.kick = true; }
// Radio abspielen: Sonos (auch IKEA Symfonisk) nimmt einen Radio-Stream nur als Radio an, sonst bricht
// Home Assistant mit Fehler 500 ab. Deshalb nacheinander: über die HA-Integration „Radio Browser“ (HA wählt
// selbst den passenden Weg), dann die direkte Stream-Adresse, zuletzt die Sonos-Radio-Adresse.
async function playRadio(p, st) {
  const uuid = /^[\w-]{8,64}$/.test(String(st.id || '')) ? String(st.id) : '';
  const u = await radio.resolve(uuid, String(st.url));
  const tries = [];
  if (uuid) tries.push(['Radio Browser', `media-source://radio_browser/${uuid}`]);
  if (/^https?:\/\//i.test(u)) {
    tries.push(['Stream', u]);
    tries.push(['Sonos-Radio', `x-rincon-mp3radio://${u.replace(/^https?:\/\//i, '')}`]);
  }
  if (!tries.length) throw new HttpError(400, 'Ungültige Senderadresse.');
  let last;
  for (const [how, id] of tries) {
    try { await ha.playMedia(p.id, id, 'music'); return how; } catch (err) {
      last = err;
      console.log(`Medien: ${how} auf ${p.name} ging nicht (${err.message})`);
    }
  }
  throw new HttpError(502, `Der Sender lässt sich auf ${p.name} nicht abspielen (${last.message}).`);
}
// Sätze, die eine Tür aufsperren oder öffnen wollen – gehen am Wanddisplay nie durch
// (eine Tür/ein Schloss wird genannt UND es soll auf-/entsperrt oder geöffnet werden)
const DOOR_RE = /tür|tuer|schloss|nuki|lock|gate|door|(^|[^a-zäöüß])tor(e|en)?($|[^a-zäöüß])|[a-zäöüß]+tor($|[^a-zäöüß])/i;
const OPEN_RE = /sperr\w*\s+auf|aufsperr|entsperr|entriegel|aufschlie|unlock|open|öffne|oeffne|(^|\s)auf($|[\s.!?])/i;
const UNLOCK_RE = { test: (t) => DOOR_RE.test(t) && OPEN_RE.test(t) };
async function pushTick() {
  if (!sseClients.size || push.busy) return;
  const haCh = ha ? ha.status().changed : 0;
  if (!push.kick && haCh === push.haChanged && Date.now() - push.builtAt < 1500) return;
  push.busy = true;
  try {
    if (push.kick || haCh !== push.haChanged) cache.at = 0;
    push.kick = false; push.haChanged = haCh; push.builtAt = Date.now();
    const payload = { ...(await loadDevices()), doorbell: bellView() };
    const key = JSON.stringify(payload, (k, v) => (k === 'updatedAt' ? undefined : v));
    if (key !== push.key) {
      push.key = key;
      push.json = JSON.stringify(payload);
      const msg = `event: devices\ndata: ${push.json}\n\n`;
      for (const c of sseClients) c.write(msg);
    }
  } catch (err) {
    const msg = `event: problem\ndata: ${JSON.stringify({ error: err.message })}\n\n`;
    for (const c of sseClients) c.write(msg);
  } finally {
    push.busy = false;
  }
}
setInterval(pushTick, 250);
setInterval(() => { for (const c of sseClients) c.write('event: ping\ndata: {}\n\n'); }, 20000);
function openEvents(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write('retry: 3000\n\n');
  if (push.json) res.write(`event: devices\ndata: ${push.json}\n\n`);
  else pushKick();
  sseClients.add(res);
  res.on('close', () => sseClients.delete(res)); // nicht req: das meldet bei GET schon nach dem Lesen „close“
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return servePage(res);
    // Kurzadresse fürs Wandpanel: /p (erster Bereich aus panel.json) oder /p/2 (zweiter Bereich …)
    const pm = req.method === 'GET' && url.pathname.match(/^\/(?:p|panel)(?:\/(\d+))?\/?$/i);
    if (pm) {
      const zs = panelZones(), z = zs[Math.max(0, Math.min(zs.length - 1, (Number(pm[1]) || 1) - 1))];
      const q = new URLSearchParams({ ansicht: 'panel' });
      if (z && Array.isArray(z.rooms)) { q.set('raum', z.rooms.join(',')); q.set('titel', z.name || ''); }
      res.writeHead(302, { Location: `/?${q.toString()}`, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, file)), type, { 'Cache-Control': 'public, max-age=86400' });
    }
    // Home Connect anmelden: Seite mit Code und Link, die Freigabe macht man selbst bei Home Connect
    if (req.method === 'GET' && url.pathname === '/homeconnect') {
      const page = (inner) => send(res, 200, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Home Connect anmelden</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#16130f;color:#f4f1ea;font:16px/1.5 system-ui,sans-serif}main{max-width:440px;padding:28px}h1{font-size:24px;margin:0 0 12px}p{color:#bdb7ac}code{display:block;margin:16px 0;font-size:32px;letter-spacing:.12em;color:#f4f1ea}a.b{display:inline-block;padding:12px 22px;border-radius:999px;background:#1c7f48;color:#fff;text-decoration:none;font-weight:600}</style><main>${inner}</main>`, 'text/html; charset=utf-8', { 'Cache-Control': 'no-store' });
      if (!homeconnect) return page('<h1>Home Connect ist nicht eingerichtet</h1><p>In der Konfiguration fehlt der Eintrag „homeconnect“ mit der Client ID.</p>');
      let st = homeconnect.loginState();
      if (st.state === 'ok' && !url.searchParams.has('neu')) return page('<h1>Home Connect ist angemeldet ✓</h1><p>Die Geräte erscheinen in einigen Sekunden im Dashboard.</p>');
      if (st.state !== 'wait') { try { st = await homeconnect.startLogin(); } catch (err) { return page(`<h1>Anmeldung nicht möglich</h1><p>${String(err.message).replace(/[<&]/g, '')}</p>`); } }
      if (st.state === 'error') return page(`<h1>Anmeldung fehlgeschlagen</h1><p>${String(st.error).replace(/[<&]/g, '')}</p><p><a class="b" href="/homeconnect?neu">Noch einmal</a></p>`);
      const safe = (x) => String(x || '').replace(/[<>"&]/g, '');
      return page(`<h1>Home Connect anmelden</h1><p>1. Link öffnen und mit deinem Home-Connect-Konto anmelden.<br>2. Den Code bestätigen:</p><code>${safe(st.code)}</code><p><a class="b" href="${safe(st.uri)}" target="_blank" rel="noopener">Bei Home Connect freigeben</a></p><p>Diese Seite aktualisiert sich selbst.</p><script>setTimeout(()=>location.replace('/homeconnect'),5000)</script>`);
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return openEvents(req, res);
    // nach jeder Aktion sofort neu zusammenstellen und pushen
    if (req.method === 'POST') res.on('finish', pushKick);
    if (req.method === 'GET' && url.pathname === '/api/energy/insights') {
      if (!insights) return send(res, 200, { ready: false, tips: [], days: [], problem: 'Energie-Check braucht das SolarEdge-Portal.' });
      return send(res, 200, insights.compute());
    }
    if (req.method === 'GET' && url.pathname === '/api/devices') {
      return send(res, 200, { ...(await loadDevices()), doorbell: bellView() });
    }
    const m = url.pathname.match(/^\/api\/devices\/([^/]+)$/);
    if (req.method === 'POST' && m) {
      const body = await readBody(req);
      return send(res, 200, await setCharacteristic(decodeURIComponent(m[1]), body.characteristic, body.value));
    }
    if (req.method === 'POST' && url.pathname === '/api/doorbell/open') {
      return send(res, 200, await bellOpen(await readBody(req)));
    }
    if (req.method === 'POST' && url.pathname === '/api/bring') {
      if (!bring) return send(res, 404, { error: 'Bring! ist nicht eingerichtet.' });
      const b = await readBody(req);
      const fn = { add: bring.add, done: bring.done, undo: bring.undo, sync: bring.sync }[b.action];
      if (!fn) return send(res, 400, { error: 'Unbekannte Aktion.' });
      try { const r = await fn(b.name, b.spec); cache.at = 0; return send(res, 200, r); }
      catch (err) { return send(res, err.status && err.status < 500 ? err.status : 502, { error: err.message }); }
    }
    if (url.pathname === '/api/connections' && req.method === 'GET') return send(res, 200, await connectionsView());
    if (req.method === 'POST' && /^\/api\/connections\/(bring|doorbell|camera)$/.test(url.pathname)) {
      try {
        checkSetupCode(req);
        const b = await readBody(req);
        const what = url.pathname.split('/').pop();
        return send(res, 200, what === 'bring' ? await saveBring(b) : what === 'camera' ? await saveCamera(b) : saveDoorbell(b));
      } catch (err) { return send(res, err.status || 500, { error: err.message }); }
    }
    if (url.pathname === '/api/connections/check' && req.method === 'POST') {
      try { checkSetupCode(req); return send(res, 200, { ok: true }); } catch (err) { return send(res, err.status || 500, { error: err.message }); }
    }
    if (url.pathname === '/api/settings') {
      if (req.method === 'GET') return send(res, 200, settingsView());
      if (req.method === 'POST') return send(res, 200, saveSettings(await readBody(req)));
    }
    if (req.method === 'POST' && url.pathname === '/api/lights-off') {
      return send(res, 200, await allLightsOff());
    }
    if (req.method === 'POST' && url.pathname === '/api/moods-off') {
      if (!ha) return send(res, 404, { error: 'Dafür muss Home Assistant verbunden sein.' });
      try { const r = await ha.moodsOff(); cache.at = 0; pushKick(); return send(res, 200, r); } catch (err) { return send(res, 502, { error: err.message }); }
    }
    // ---------- Lichtstimmungen bearbeiten (Seite /stimmungen)
    if (url.pathname === '/api/moods/edit') {
      if (!ha) return send(res, 404, { error: 'Dafür muss Home Assistant verbunden sein.' });
      try {
        if (req.method === 'GET') return send(res, 200, await ha.moodEditor());
        if (req.method === 'POST') { const b = await readBody(req, 100_000); const r = await ha.saveMood(b.id, b.entities); cache.at = 0; pushKick(); return send(res, 200, r); }
      } catch (err) { return send(res, err.status && err.status < 500 ? err.status : 502, { error: err.message }); }
    }
    if (req.method === 'POST' && url.pathname === '/api/moods/preview') {
      if (!ha) return send(res, 404, { error: 'Dafür muss Home Assistant verbunden sein.' });
      try { const b = await readBody(req); await ha.previewLamp(b.entity, b.value); return send(res, 200, { ok: true }); } catch (err) { return send(res, 502, { error: err.message }); }
    }
    if (req.method === 'GET' && (url.pathname === '/stimmungen' || url.pathname === '/stimmungen/')) {
      return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'stimmungen.html')), 'text/html; charset=utf-8', { 'Cache-Control': 'no-cache' });
    }
    if (req.method === 'POST' && url.pathname === '/api/media-pause') {
      return send(res, 200, await pauseAllMedia());
    }
    // ---------- Homera-Befehlsfeld: Sätze an Home Assistant Assist weitergeben
    if (req.method === 'POST' && url.pathname === '/api/assist') {
      if (!ha) return send(res, 404, { error: 'Dafür muss Home Assistant verbunden sein.' });
      const body = await readBody(req);
      const text = String(body.text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!text) throw new HttpError(400, 'Bitte einen Befehl eingeben.');
      // Sicherheit wie beim Nuki: Aufsperren/Öffnen von Türen nie über das Wanddisplay
      if (UNLOCK_RE.test(text)) return send(res, 200, { ok: false, blocked: true, speech: 'Aufsperren und Türen öffnen geht nur über die Nuki-App.' });
      let r;
      try { r = await ha.assist(text, body.conversationId); } catch (err) { throw new HttpError(err.status && err.status < 500 ? err.status : 502, err.message); }
      console.log(`Assist: „${text.slice(0, 80)}“ → ${r.kind || 'Antwort'}${r.done.length ? ` (${r.done.join(', ')})` : ''}`);
      cache.at = 0; pushKick();
      return send(res, 200, r);
    }
    // ---------- Medien: Inhalte durchsuchen und auf Sonos & Co. abspielen (über Home Assistant)
    if (url.pathname.startsWith('/api/media/')) {
      if (!ha) return send(res, 404, { error: 'Dafür muss Home Assistant verbunden sein.' });
      const players = ha.mediaPlayers();
      const player = (id) => { const p = players.find((x) => x.id === id); if (!p) throw new HttpError(404, 'Lautsprecher nicht gefunden.'); return p; };
      if (req.method === 'GET' && url.pathname === '/api/media/players') return send(res, 200, { players });
      if (req.method === 'GET' && url.pathname === '/api/media/browse') {
        const p = player(url.searchParams.get('entity'));
        const r = await ha.browseMedia(p.id, url.searchParams.get('id') || '', url.searchParams.get('type') || '');
        const thumb = (t) => (!t ? '' : /^\/api\//.test(t) ? `/api/media/thumb?p=${encodeURIComponent(t)}` : /^https?:\/\//.test(t) ? t : '');
        const item = (x) => ({ title: x.title, id: x.media_content_id, type: x.media_content_type, canPlay: Boolean(x.can_play), canExpand: Boolean(x.can_expand), cls: x.media_class || '', thumb: thumb(x.thumbnail) });
        return send(res, 200, { ...item(r), children: (r.children || []).map(item) });
      }
      if (req.method === 'GET' && url.pathname === '/api/media/thumb') {
        const img = await ha.fetchImage(String(url.searchParams.get('p') || ''));
        res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=86400' });
        return res.end(img.buf);
      }
      if (req.method === 'GET' && url.pathname === '/api/media/logo') { // Senderlogo, wenn ein Livestream kein Cover liefert
        const img = await radio.logo(url.searchParams.get('n') || '', url.searchParams.get('u') || '');
        if (!img) { res.writeHead(404, { 'Cache-Control': 'private, max-age=3600' }); return res.end(); }
        res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=86400' });
        return res.end(img.buf);
      }
      if (req.method === 'GET' && url.pathname === '/api/media/radio') {
        return send(res, 200, { stations: await radio.search(url.searchParams.get('q') || '') });
      }
      if (req.method === 'POST' && url.pathname === '/api/media/play') {
        const body = await readBody(req);
        const p = player(String(body.entity || ''));
        if (body.radio && body.radio.url) {
          const how = await playRadio(p, body.radio);
          console.log(`Medien: „${String(body.radio.name || 'Radio').slice(0, 60)}“ auf ${p.name} (${how})`);
        } else {
          if (!body.id) throw new HttpError(400, 'Nichts zum Abspielen ausgewählt.');
          await ha.playMedia(p.id, String(body.id), String(body.type || 'music'));
        }
        cache.at = 0;
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: 'Unbekannt.' });
    }
    // Kamera-Historie (Frigate): Ereignisse, Vorschaubilder, Clips
    if (req.method === 'GET' && url.pathname === '/api/frigate/status') {
      if (!frigate) return send(res, 200, { ok: false, error: 'abgeschaltet' });
      const st = await frigate.status();
      if (st.ok && url.searchParams.get('sync') === '1') { await cams.listCameras(config, hb).then((l) => frigate.syncConfig(l)).catch(() => {}); Object.assign(st, await frigate.status()); }
      return send(res, 200, st);
    }
    if (req.method === 'GET' && url.pathname === '/api/frigate/events') {
      if (!frigate) return send(res, 200, { ok: false, events: [] });
      return send(res, 200, await frigate.events({ label: url.searchParams.get('label') || '', camera: url.searchParams.get('camera') || '', before: Number(url.searchParams.get('before')) || 0 }));
    }
    if (req.method === 'GET' && (url.pathname === '/api/frigate/thumb' || url.pathname === '/api/frigate/snapshot')) {
      const img = frigate ? await frigate.image(url.searchParams.get('id'), url.pathname.endsWith('snapshot') ? 'snapshot' : 'thumbnail') : null;
      if (!img) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=86400' });
      return res.end(img.buf);
    }
    if (req.method === 'GET' && url.pathname === '/api/frigate/clip') {
      if (!frigate) { res.writeHead(404); return res.end(); }
      return frigate.pipeClip(url.searchParams.get('id'), req, res);
    }
    if (req.method === 'GET' && url.pathname === '/api/cameras') {
      const list = await cams.listCameras(config, hb);
      return send(res, 200, { cameras: list.map((c) => ({ id: c.id, name: c.name, source: c.source, live: c.streams.length > 0, qualities: c.streams.map((x) => x.name),
        webrtc: go2rtc.available ? c.streams.map((x, i) => go2rtc.hasStream(c, i)) : [] })) });
    }
    // Live-Bild per WebRTC über go2rtc: das iPad schickt sein Angebot (SDP), go2rtc antwortet
    const wm = url.pathname.match(/^\/api\/cameras\/([\w-]+)\/webrtc$/);
    if (req.method === 'POST' && wm) {
      const cam = (await cams.listCameras(config, hb)).find((c) => c.id === wm[1]);
      if (!cam) return send(res, 404, { error: 'Kamera nicht gefunden.' });
      const offer = await readText(req, 20000);
      if (!/^v=0/.test(offer)) return send(res, 400, { error: 'Kein gültiges WebRTC-Angebot.' });
      try {
        const answer = await go2rtc.webrtc(cam, Math.max(0, Number(url.searchParams.get('q')) || 0), offer, req.headers.host);
        res.writeHead(200, { 'Content-Type': 'application/sdp', 'Cache-Control': 'no-store' });
        return res.end(answer);
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }
    // Live-Bild: Playlist, Stücke, Beenden
    // /api/cameras/<id>/live/<stufe>/index.m3u8 bzw. …/seg00001.ts (ältere Adresse /live.m3u8 = Stufe 0)
    const lm = url.pathname.match(/^\/api\/cameras\/([\w-]+)\/(?:live\/(\d{1,2})\/)?(live\.m3u8|index\.m3u8|seg\d{5}\.ts|live-stop)$/);
    if (lm) {
      const [, camId, qRaw, whatRaw] = lm;
      const q = Number(qRaw || 0);
      const what = whatRaw === 'index.m3u8' ? 'live.m3u8' : whatRaw;
      if (what === 'live-stop') { cams.stopLive(camId); return send(res, 200, { ok: true }); }
      if (what === 'live.m3u8') {
        const cam = (await cams.listCameras(config, hb)).find((c) => c.id === camId);
        if (!cam) return send(res, 404, { error: 'Kamera nicht gefunden.' });
        try {
          const playlist = await cams.livePlaylist(cam, config, q);
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-cache' });
          return res.end(playlist);
        } catch (err) {
          return send(res, 502, { error: err.message });
        }
      }
      const file = cams.liveSegment(camId, q, what);
      if (!file) return send(res, 404, { error: 'Stück nicht gefunden.' });
      res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(file).pipe(res);
    }
    const cm = url.pathname.match(/^\/api\/cameras\/([\w-]+)\/snapshot$/);
    if (req.method === 'GET' && cm) {
      const cam = (await cams.listCameras(config, hb)).find((c) => c.id === cm[1]);
      if (!cam) return send(res, 404, { error: 'Kamera nicht gefunden.' });
      try {
        const snap = await cams.snapshot(cam, config);
        // Alter des Bildes, damit die Übersicht „5 s“ wie in Apple Home anzeigen kann
        res.writeHead(200, { 'Content-Type': snap.type, 'Cache-Control': 'no-store', 'X-Image-Age': String(Math.max(0, Date.now() - (snap.at || Date.now()))) });
        return res.end(snap.buf);
      } catch (err) {
        return send(res, 502, { error: err.message });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/calendar') {
      if (!config.calendars.length) return send(res, 200, { configured: false, events: [], errors: [] });
      const days = Math.min(31, Math.max(1, Number(url.searchParams.get('days')) || 14));
      const from = Date.parse(url.searchParams.get('from') || '');
      const to = Date.parse(url.searchParams.get('to') || '');
      const range = Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= 62 * 86400000
        ? { from, to } : {};
      const result = await loadCalendars(config.calendars, { days, tz: config.timezone, ...range });
      return send(res, 200, { configured: true, ...result });
    }
    // eigenes Hintergrundfoto: public/background.jpg (optional)
    if (req.method === 'GET' && url.pathname === '/background.jpg') {
      const own = path.join(process.env.DASHBOARD_DATA || __dirname, 'background.jpg');
      const file = process.env.DASHBOARD_DATA && fs.existsSync(own) ? own : path.join(PUBLIC_DIR, 'background.jpg');
      if (!fs.existsSync(file)) return send(res, 404, { error: 'Kein Hintergrundbild.' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=3600' });
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
    send(res, 404, { error: 'Nicht gefunden.' });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[${new Date().toISOString()}] ${req.method} ${url.pathname}: ${err.message}`);
    send(res, status, { error: err.message || 'Unbekannter Fehler.' });
  }
});

// Nuki → Home Assistant (ab 1.25.9): beim Wechsel von „zugesperrt“ auf „aufgesperrt“ ein Ereignis an HA schicken.
// Nur eine Meldung – HA bekommt keine Möglichkeit, das Schloss zu steuern.
const NUKI_OPEN = new Set(['unlocking', 'unlocked', 'unlatching', 'unlatched']);
function startNukiWatch() {
  if (!config.homeassistant || !config.homeassistant.url || !config.homeassistant.token) return;
  const last = new Map();
  const fire = (d, from) => fetch(`${config.homeassistant.url.replace(/\/+$/, '')}/api/events/wanddisplay_nuki`, {
    method: 'POST', headers: { Authorization: `Bearer ${config.homeassistant.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ aktion: 'aufgesperrt', schloss: d.name, von: from, zu: d.state, tuer: d.door }), signal: AbortSignal.timeout(6000),
  }).then((r) => { if (!r.ok) console.warn(`Nuki → HA: Status ${r.status}`); else console.log(`Nuki → HA: ${d.name} aufgesperrt`); })
    .catch((err) => console.warn(`Nuki → HA: ${err.message}`));
  const check = () => {
    let list = [];
    try { list = nuki.devices(); } catch { return; }
    for (const d of list) {
      if (!d || d.stale || d.id === 'nuki:none') continue;
      const prev = last.get(d.id);
      if (prev === 'locked' && NUKI_OPEN.has(d.state)) fire(d, prev);
      if (d.state && d.state !== 'unknown') last.set(d.id, d.state);
    }
  };
  setInterval(check, 10000).unref();
  check();
}

if (require.main === module) {
  server.listen(config.port, config.host, () => {
    console.log(`Wanddisplay läuft auf http://${config.host === '0.0.0.0' ? (process.env.SUPERVISOR_TOKEN ? '<Adresse-von-Home-Assistant>' : '<IP-des-Pi>') : config.host}:${config.port}`);
    console.log(`Homebridge: ${!useHb ? 'nicht verwendet' : `${config.homebridgeUrl} (${config.token ? 'Token' : config.username ? `Benutzer ${config.username}` : 'ohne Anmeldung'})`}`);
    console.log(`Kalender: ${config.calendars.length ? `${config.calendars.length} verbunden` : 'keiner eingetragen'}`);
    console.log(`Pool: ${pool ? `iAquaLink (${config.pool.username})` : 'nicht eingerichtet'}`);
    if (pool && seasonActive('pool')) pool.devices();
    console.log(`Nuki: ${nuki ? 'Nuki Web (nur Status und Zusperren)' : 'nicht eingerichtet'}`);
    if (nuki) nuki.devices();
    if (nuki) startNukiWatch();
    console.log(`Home Connect: ${homeconnect ? 'eingerichtet (nur Anzeige)' : 'nicht eingerichtet'}`);
    if (homeconnect) homeconnect.devices();
    console.log(`Bring!: ${bring ? `Liste „${config.bring.listName || 'Standard'}“ (${config.bring.email})` : 'nicht eingerichtet'}`);
    console.log(`Wetter: ${weather ? `${config.weather.name || ''} (${config.weather.lat}, ${config.weather.lon})` : 'nicht eingerichtet'}`);
    console.log(`Kameras: ${go2rtc.available ? `go2rtc (WebRTC über Port ${go2rtc.port})` : 'direkt über ffmpeg (go2rtc nicht installiert)'}`);
    // Kameraliste einmal laden, damit go2rtc die Verbindungen gleich bereithält
    cams.listCameras(config, hb).catch(() => {});
    // Frigate: Kameras übergeben (kurz nach dem Start, dann alle 10 Minuten – z. B. wenn eine Kamera dazukommt)
    if (frigate) {
      const fsync = () => cams.listCameras(config, hb).then((l) => frigate.syncConfig(l)).catch((e) => console.log(`Frigate: ${e.message}`));
      setTimeout(fsync, 15000); setInterval(fsync, 10 * 60 * 1000);
    }
    console.log(`PV-Anlage: ${config.solar ? `SolarEdge per Modbus TCP (${config.solar.host}:${config.solar.port || 1502})` : config.solarPortal ? `SolarEdge-Portal (Anlage ${config.solarPortal.siteId})` : 'nicht eingerichtet'}`);
    if (solar) solar.snapshot();
    console.log(`Home Assistant: ${ha ? `${config.homeassistant.url}${useHb ? ' (zusammen mit Homebridge)' : ' (ohne Homebridge)'}` : 'nicht eingerichtet'}`);
    if (ha) ha.rooms();
    console.log(`Einrichtungscode für „Verbindungen“ (⚙︎ am iPad): ${SETUP_CODE}`);
    console.log(`Klingel: ${config.doorbells.length ? config.doorbells.map((x) => `${x.name || 'Klingel'}${canOpenAt(x) ? ` (Tür öffnen ${Math.round(bellWindow(x) / 1000)} s${x.pin ? ' mit PIN' : ''})` : ''}`).join(', ') : 'nicht eingerichtet'}`);
    setInterval(bellPoll, 1500); // läuft immer – die Klingel lässt sich im Betrieb einrichten
  });
}

module.exports = { server, normalize };
