// Home Assistant als Quelle für das Wanddisplay.
// Liest alle Geräte mit Raum (Bereich) aus Home Assistant und übersetzt sie in dieselbe Form wie die Homebridge-Geräte,
// damit die Oberfläche unverändert bleibt. Änderungen kommen live über die WebSocket-Schnittstelle (Fallback: Abfragen).
// Schalten läuft über die normalen Home-Assistant-Dienste (light.turn_on, media_player.media_pause, lawn_mower.dock …).
'use strict';

class HAError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

const SENSOR_KIND = { temperature: 'temperature', humidity: 'humidity', illuminance: 'lightlevel', carbon_dioxide: 'co2' };
const BINARY_KIND = {
  door: 'contact', window: 'contact', opening: 'contact', garage_door: 'contact',
  motion: 'motion', occupancy: 'occupancy', presence: 'occupancy', moisture: 'leak', smoke: 'smoke',
};

// Was ein Lautsprecher laut Home Assistant kann (supported_features)
function mediaCan(f) {
  return { seek: Boolean(f & 2), prev: Boolean(f & 16), next: Boolean(f & 32), stop: Boolean(f & 4096), shuffle: Boolean(f & 32768), repeat: Boolean(f & 262144),
    on: Boolean(f & 128), off: Boolean(f & 256) };
}

function createHA(cfg = {}) {
  const base = String(cfg.url || 'http://homeassistant.local:8123').replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' };
  const states = new Map(); // entity_id -> state-Objekt
  let meta = new Map(); // entity_id -> { area, device, hidden }
  let metaAt = 0;
  let loadedAt = 0;
  let lastError = null;
  let ws = null, wsOk = false, wsRetry = 5000;
  let wsId = 1;
  const wsPending = new Map(); // id -> { resolve, reject, timer }
  let started = false;
  let changed = 0; // Zähler für „hat sich etwas geändert“

  async function rest(method, p, body) {
    let res;
    try {
      res = await fetch(`${base}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
    } catch (err) {
      throw new HAError(`Home Assistant unter ${base} ist nicht erreichbar (${err.cause?.code || (err.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Antwort')}).`, 502);
    }
    if (res.status === 401) throw new HAError('Home Assistant lehnt den Zugangs-Token ab.', 401);
    if (!res.ok) throw new HAError(`Home Assistant antwortet mit ${res.status} (${p}).`, res.status);
    const text = await res.text();
    try { return JSON.parse(text); } catch { return text; }
  }

  // Bereich, Gerät und „versteckt“ je Entität – über eine Vorlage, das geht ohne WebSocket
  async function loadMeta() {
    const tpl = "{% for s in states %}{% set d = device_id(s.entity_id) %}{{ s.entity_id }}\t{{ area_name(s.entity_id) or '' }}\t{{ d or '' }}\t{{ 1 if is_hidden_entity(s.entity_id) else 0 }}\t{{ ((device_attr(d, 'name_by_user') or device_attr(d, 'name')) if d else '') }}\n{% endfor %}";
    const out = await rest('POST', '/api/template', { template: tpl });
    const m = new Map();
    for (const line of String(out).split('\n')) {
      const [id, area, device, hidden, devName] = line.split('\t');
      if (id) m.set(id.trim(), { area: (area || '').trim(), device: (device || '').trim(), hidden: (hidden || '').trim() === '1', devName: (devName || '').trim() });
    }
    // Einstellungs- und Diagnose-Entitäten (z. B. „Bewegungssensor aktiviert“ beim Hue-Bewegungsmelder, Batterie) gehören
    // nicht aufs Dashboard – die Kennzeichnung gibt es nur im Entitätsregister (WebSocket)
    try {
      const reg = await wsRequest({ type: 'config/entity_registry/list_for_display' }, 15000);
      const cats = (reg && reg.entity_categories) || {};
      for (const e of (reg && reg.entities) || []) {
        if (e.ec == null || !m.has(e.ei)) continue;
        m.get(e.ei).cat = cats[e.ec] || String(e.ec);
      }
    } catch { /* ohne WebSocket: alles anzeigen wie bisher */ }
    meta = m;
    metaAt = Date.now();
  }
  async function loadStates() {
    const list = await rest('GET', '/api/states');
    states.clear();
    for (const s of list) states.set(s.entity_id, s);
    loadedAt = Date.now();
    changed++;
  }

  // Live-Updates über WebSocket (in Node 22 eingebaut); sonst alle 3 Sekunden abfragen
  function openWs() {
    if (typeof WebSocket !== 'function') return false;
    // im Home-Assistant-Add-on läuft die Verbindung über den Supervisor-Proxy (…/core/websocket)
    const url = base.replace(/^http/, 'ws') + (/\/\/supervisor\/core$/.test(base) ? '/websocket' : '/api/websocket');
    try { ws = new WebSocket(url); } catch { return false; }
    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: cfg.token }));
      else if (msg.type === 'auth_ok') { wsOk = true; wsRetry = 5000; ws.send(JSON.stringify({ id: wsId++, type: 'subscribe_events', event_type: 'state_changed' })); loadStates().catch(() => {}); }
      else if (msg.type === 'result' && wsPending.has(msg.id)) {
        const p = wsPending.get(msg.id); wsPending.delete(msg.id); clearTimeout(p.timer);
        if (msg.success) p.resolve(msg.result);
        else p.reject(new HAError((msg.error && msg.error.message) || 'Home Assistant meldet einen Fehler.', 502));
      }
      else if (msg.type === 'auth_invalid') { lastError = 'Home Assistant lehnt den Zugangs-Token ab.'; ws.close(); }
      else if (msg.type === 'event' && msg.event && msg.event.data) {
        const { entity_id: eid, new_state: ns } = msg.event.data;
        if (ns) states.set(eid, ns); else states.delete(eid);
        if (!meta.has(eid)) metaAt = 0; // neue Entität: Bereiche neu laden
        changed++;
      }
    };
    ws.onclose = () => {
      wsOk = false; ws = null;
      for (const p of wsPending.values()) { clearTimeout(p.timer); p.reject(new HAError('Verbindung zu Home Assistant unterbrochen.', 502)); }
      wsPending.clear();
      setTimeout(openWs, wsRetry); wsRetry = Math.min(wsRetry * 2, 60000);
    };
    ws.onerror = () => { /* onclose folgt */ };
    return true;
  }
  // Anfrage über die WebSocket-Verbindung (für Dinge, die es nur dort gibt, z. B. Medien durchsuchen)
  function wsRequest(payload, ms = 20000) {
    return new Promise((resolve, reject) => {
      if (!ws || !wsOk) return reject(new HAError('Home Assistant ist gerade nicht verbunden.', 503));
      const i = wsId++;
      const timer = setTimeout(() => { wsPending.delete(i); reject(new HAError('Home Assistant antwortet nicht (Zeitüberschreitung).', 504)); }, ms);
      wsPending.set(i, { resolve, reject, timer });
      ws.send(JSON.stringify({ ...payload, id: i }));
    });
  }
  // Medien: durchsuchen (Sonos-Favoriten, Spotify, Radio …) und abspielen
  function browseMedia(entityId, contentId, contentType) {
    const msg = { type: 'media_player/browse_media', entity_id: entityId };
    // Sonos-Favoriten haben eine leere ID, aber den Typ „favorites“ – daher beides mitschicken, sobald eines gesetzt ist
    if (contentId || contentType) { msg.media_content_id = contentId || ''; msg.media_content_type = contentType || ''; }
    return wsRequest(msg);
  }
  function playMedia(entityId, contentId, contentType) {
    return call('media_player', 'play_media', { entity_id: entityId, media_content_id: contentId, media_content_type: contentType || 'music' });
  }
  // Bild aus Home Assistant holen (Cover, Senderlogos) – nur Pfade unter /api/
  async function fetchImage(p) {
    if (!/^\/api\/[\w./%?=&:+-]+$/.test(p)) throw new HAError('Ungültiger Bildpfad.', 400);
    const res = await fetch(`${base}${p}`, { headers, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new HAError(`Bild nicht gefunden (${res.status}).`, res.status);
    return { buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || 'image/jpeg' };
  }
  const mediaPlayers = () => [...states.values()].filter((x) => x.entity_id.startsWith('media_player.') && x.state !== 'unavailable')
    .map((x) => ({ id: x.entity_id, name: x.attributes.friendly_name || x.entity_id, area: (meta.get(x.entity_id) || {}).area || '', state: x.state,
      sonos: /sonos/i.test(`${x.entity_id} ${x.attributes.friendly_name || ''} ${(meta.get(x.entity_id) || {}).manufacturer || ''}`),
      group: Array.isArray(x.attributes.group_members) ? x.attributes.group_members : [], canBrowse: Boolean((x.attributes.supported_features || 0) & 131072) }));

  // Home Assistant Assist: ein Satz wie „Schalte das Küchenlicht aus“ geht an den Sprachassistenten von HA.
  // Es gelten die Freigaben aus HA (Einstellungen → Sprachassistenten → Freigeben).
  async function assist(text, conversationId) {
    const body = { text: String(text).slice(0, 300), language: 'de' };
    if (conversationId) body.conversation_id = String(conversationId).slice(0, 80);
    const r = await rest('POST', '/api/conversation/process', body);
    const resp = (r && r.response) || {};
    const speech = (resp.speech && resp.speech.plain && resp.speech.plain.speech) || '';
    const d = resp.data || {};
    return { ok: resp.response_type !== 'error', speech, kind: resp.response_type || '', code: d.code || '',
      done: (d.success || []).map((x) => x.name).filter(Boolean).slice(0, 12), failed: (d.failed || []).map((x) => x.name).filter(Boolean).slice(0, 12),
      conversationId: (r && r.conversation_id) || null };
  }

  async function tick() {
    try {
      if (!metaAt || Date.now() - metaAt > 10 * 60 * 1000) await loadMeta();
      if (!wsOk || Date.now() - loadedAt > 5 * 60 * 1000) await loadStates();
      lastError = null;
    } catch (err) { lastError = err.message; }
  }
  function start() {
    if (started) return;
    started = true;
    tick();
    openWs();
    setInterval(tick, 3000);
  }

  // ---------------------------------------------------------------- Übersetzen
  const num = (v) => (v == null || v === '' || v === 'unknown' || v === 'unavailable' || Number.isNaN(Number(v)) ? null : Number(v));
  const domain = (eid) => eid.split('.')[0];
  function cleanName(name, area) {
    if (!area) return name;
    const re = new RegExp(`^${area.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i');
    const n = name.replace(re, '');
    return n || name;
  }
  function batteryByDevice() {
    const map = new Map();
    for (const [eid, s] of states) {
      if (domain(eid) !== 'sensor' || (s.attributes || {}).device_class !== 'battery') continue;
      const m = meta.get(eid); const v = num(s.state);
      if (m && m.device && v != null) map.set(m.device, v);
    }
    return map;
  }
  // Einzelverbraucher aus dem Energie-Dashboard (ab 1.31.1): [{ key, name, energy, power }]. Die Leistung (W) ist der
  // Leistungssensor am selben Gerät. Alle 10 min neu gelesen.
  let energyDev = { at: 0, list: [] };
  function energyMeters() {
    if (Date.now() - energyDev.at > 10 * 60 * 1000 && wsOk) {
      energyDev.at = Date.now();
      wsRequest({ type: 'energy/get_prefs' }, 15000).then((r) => {
        energyDev.list = ((r && r.device_consumption) || []).map((d) => {
          const e = d.stat_consumption; if (!/^sensor\./.test(String(e || ''))) return null;
          const st = states.get(e), dv = (meta.get(e) || {}).device;
          let power = null;
          if (dv) for (const [eid, s2] of states) { const a2 = s2.attributes || {}; if (eid.startsWith('sensor.') && a2.device_class === 'power' && (meta.get(eid) || {}).device === dv) { power = eid; break; } }
          const name = d.name || (meta.get(e) || {}).devName || ((st && st.attributes && st.attributes.friendly_name) || e);
          return { key: e.slice(7), name, energy: e, power };
        }).filter(Boolean);
      }).catch(() => { energyDev.at = Date.now() - 9 * 60 * 1000; });
    }
    return energyDev.list;
  }
  function numState(eid) { const st = states.get(eid); return st ? num(st.state) : null; }
  // „my“-Position (Somfy io): eigener Knopf am selben Gerät, z. B. button.terrasse_zip_1_meine_position
  function myButtonFor(eid) {
    const dev = (meta.get(eid) || {}).device;
    if (!dev) return null;
    for (const [id, st] of states) {
      if (!id.startsWith('button.') || (meta.get(id) || {}).device !== dev) continue;
      if (/meine_position|my_position/.test(id) || /meine position|my position/i.test((st.attributes || {}).friendly_name || '')) return id;
    }
    return null;
  }
  function deviceFor(eid, s, area, batteries) {
    const a = s.attributes || {};
    const d = domain(eid);
    const m = meta.get(eid) || {};
    const name = cleanName(a.friendly_name || eid, area);
    const base0 = { id: `ha:${eid}`, name, accessory: '', fault: s.state === 'unavailable' };
    if (m.device) Object.assign(base0, { dev: m.device.slice(0, 12), devName: cleanName(m.devName || '', area) }); // Gerät, zu dem die Entität gehört (fasst z. B. Batterie-Hinweise zusammen)
    const bat = m.device ? batteries.get(m.device) : null;
    if (bat != null) Object.assign(base0, { battery: bat, lowBattery: bat < 20 });
    const on = s.state === 'on';
    if (d === 'light') {
      const modes = a.supported_color_modes || [];
      const dim = modes.some((x) => x !== 'onoff');
      const dev = { ...base0, kind: 'light', on };
      if (dim) { dev.brightness = on && a.brightness != null ? Math.round((a.brightness / 255) * 100) : 0; dev.brightnessRange = { min: 1, max: 100, step: 1 }; }
      if (modes.some((x) => ['hs', 'xy', 'rgb', 'rgbw', 'rgbww'].includes(x))) {
        const hs = a.hs_color || [0, 0];
        dev.color = { hue: Math.round(hs[0] || 0), saturation: Math.round(hs[1] || 0) };
      }
      if (modes.includes('color_temp')) {
        const minK = a.min_color_temp_kelvin || 2000, maxK = a.max_color_temp_kelvin || 6500;
        dev.colorTemperature = a.color_temp_kelvin ? Math.round(1e6 / a.color_temp_kelvin) : Math.round(1e6 / 2700);
        dev.colorTemperatureRange = { min: Math.round(1e6 / maxK), max: Math.round(1e6 / minK), step: 1 };
      }
      return dev;
    }
    if (d === 'switch' || d === 'input_boolean') {
      const outlet = a.device_class === 'outlet';
      return { ...base0, kind: outlet ? 'outlet' : 'switch', on };
    }
    if (d === 'media_player') {
      return { ...base0, kind: 'media', sonos: /sonos/i.test(`${eid} ${a.friendly_name || ''}`),
        tv: a.device_class === 'tv' || /\b(tv|fernseh)/i.test(`${eid} ${a.friendly_name || ''}`), power: !['off', 'standby', 'unavailable', 'unknown'].includes(s.state),
        playing: s.state === 'playing', play: { type: 'play', mode: 'on' },
        volume: a.volume_level != null ? Math.round(a.volume_level * 100) : null, volumeType: a.volume_level != null ? 'volume' : null, volumeRange: { min: 0, max: 100 },
        muted: a.is_volume_muted != null ? Boolean(a.is_volume_muted) : null, muteType: a.is_volume_muted != null ? 'mute' : null,
        track: [a.media_artist, a.media_title].filter(Boolean).join(' – '), group: Array.isArray(a.group_members) && a.group_members.length > 1 ? `${a.group_members.length} Lautsprecher` : '',
        // für die große Medienkarte (Homera): Cover, Titel, Position und was der Lautsprecher kann
        title: a.media_title || '', artist: a.media_artist || a.media_album_artist || '', album: a.media_album_name || '', source: a.app_name || a.source || '',
        channel: radioName(a), // Radiosender (Sonos meldet ihn oft nicht – dann aus Stream-Adresse und Senderliste)
        stream: radioStream(a), // Stream-Adresse des Senders (für das Senderlogo)
        speakers: Array.isArray(a.group_members) ? a.group_members.filter((x) => typeof x === 'string') : [], // gruppierte Lautsprecher (Entitäts-IDs)
        art: typeof a.entity_picture === 'string' ? a.entity_picture : '',
        position: Number.isFinite(a.media_position) ? a.media_position : null, duration: Number.isFinite(a.media_duration) ? a.media_duration : null,
        positionAt: a.media_position_updated_at || null, idle: s.state === 'idle' || s.state === 'off',
        shuffle: typeof a.shuffle === 'boolean' ? a.shuffle : null, repeat: typeof a.repeat === 'string' ? a.repeat : null,
        can: mediaCan(a.supported_features || 0) };
    }
    if (d === 'cover') {
      const f = a.supported_features || 0;
      const pos = Number.isFinite(a.current_position) ? Math.round(a.current_position) : s.state === 'open' ? 100 : s.state === 'closed' ? 0 : null;
      return { ...base0, kind: 'cover', coverType: a.device_class || '', position: pos,
        moving: s.state === 'opening' ? 'up' : s.state === 'closing' ? 'down' : null,
        can: { open: Boolean(f & 1), close: Boolean(f & 2), pos: Boolean(f & 4), stop: Boolean(f & 8), my: Boolean(myButtonFor(eid)) } };
    }
    if (d === 'lawn_mower') {
      const st = s.state;
      const status = st === 'error' ? 'fault' : st === 'paused' ? 'paused' : st === 'returning' ? 'goingHome' : st === 'mowing' ? 'mowing' : 'parked';
      return { ...base0, id: `ha:${eid}`, kind: 'mower', model: '', battery: bat, charging: false, lowBattery: bat != null && bat < 20,
        moving: st === 'mowing' || st === 'returning', fault: st === 'error', tampered: false, goingHome: st === 'returning', leaving: false,
        scheduleId: `ha:${eid}#main`, scheduleOn: ['mowing', 'paused'].includes(st), pauseId: `ha:${eid}#pause`, paused: st === 'paused', status };
    }
    if (d === 'lock') {
      const map = { locked: 'locked', unlocked: 'unlocked', locking: 'locking', unlocking: 'unlocking', jammed: 'jammed', open: 'unlatched', opening: 'unlatching' };
      const state = map[s.state] || 'unknown';
      return { ...base0, kind: 'lock', model: '', state, locked: state === 'locked', door: null, charging: false,
        canLock: !['locked', 'locking'].includes(state), updatedAt: s.last_updated, stale: s.state === 'unavailable', problem: s.state === 'unavailable' ? 'nicht erreichbar' : '' };
    }
    if (d === 'binary_sensor') {
      const kind = BINARY_KIND[a.device_class];
      if (!kind) return null;
      return { ...base0, kind, active: on };
    }
    if (d === 'sensor') {
      const kind = SENSOR_KIND[a.device_class];
      if (!kind) return null;
      return { ...base0, kind, value: num(s.state), unit: a.unit_of_measurement || '', active: kind === 'co2' ? (num(s.state) || 0) > 1200 : undefined };
    }
    return null;
  }

  // Räume mit Geräten: [{ name, devices }]
  function rooms() {
    start();
    const out = new Map();
    const batteries = batteryByDevice();
    for (const [eid, s] of states) {
      const m = meta.get(eid);
      if (!m || !m.area || m.hidden || m.cat) continue; // nur Entitäten mit Bereich, keine versteckten, keine Einstellungen/Diagnose
      const dev = deviceFor(eid, s, m.area, batteries);
      if (!dev) continue;
      if (!out.has(m.area)) out.set(m.area, []);
      out.get(m.area).push(dev);
    }
    return [...out.entries()].map(([name, devices]) => ({ name, devices }));
  }

  // ---------------------------------------------------------------- Lichtstimmungen
  // Szenen aus Home Assistant für die Stimmungskachel. Ohne eigene Auswahl: alle Szenen „scene.offen_…“
  // (offener Bereich Wohnzimmer/Esszimmer), in der Reihenfolge Hell, Essen, Kochen, Gemütlich, Film.
  const MOOD_ORDER = ['hell', 'normal', 'essen', 'kochen', 'gemutlich', 'film'];
  function moodIds(ids) {
    if (Array.isArray(ids) && ids.length) return ids.filter((e) => /^scene\./.test(e) && states.has(e));
    const rank = (e) => { const i = MOOD_ORDER.findIndex((k) => e.includes(k)); return i < 0 ? 99 : i; };
    return [...states.keys()].filter((e) => /^scene\.offen_/.test(e)).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  }
  const moodLamps = (ids) => [...new Set(moodIds(ids).flatMap((e) => (states.get(e).attributes || {}).entity_id || []))].filter((e) => states.has(e));
  function moods(ids) {
    start();
    const list = moodIds(ids).map((eid) => {
      const s = states.get(eid); const a = s.attributes || {};
      const at = Date.parse(s.state);
      return { id: `ha:${eid}`, name: String(a.friendly_name || eid).replace(/^Offen\s+/i, ''), members: Array.isArray(a.entity_id) ? a.entity_id : [], at: Number.isFinite(at) ? at : 0, fault: s.state === 'unavailable' };
    });
    // aktiv = zuletzt gewählte Stimmung, solange seither keine ihrer Lampen verstellt wurde und noch etwas leuchtet
    const last = list.reduce((m, x) => (x.at && x.at > (m ? m.at : 0) ? x : m), null);
    if (last) {
      const lamps = last.members.map((e) => states.get(e)).filter(Boolean);
      const touched = lamps.some((x) => Date.parse(x.last_updated) > last.at + 30000);
      if (!touched && lamps.some((x) => x.state === 'on')) last.active = true;
    }
    const anyOn = moodLamps(ids).some((e) => states.get(e).state === 'on');
    return { list: list.map(({ members, at, ...m }) => ({ ...m, lamps: members.map((e) => `ha:${e}`) })), anyOn };
  }
  // „Alles aus“: alle Lampen, die in einer der Stimmungen vorkommen
  async function moodsOff(ids) {
    const on = moodLamps(ids).filter((e) => states.get(e).state === 'on');
    const lightsOn = on.filter((e) => e.startsWith('light.')), switchesOn = on.filter((e) => e.startsWith('switch.'));
    if (lightsOn.length) await call('light', 'turn_off', { entity_id: lightsOn, transition: 2 });
    if (switchesOn.length) await call('switch', 'turn_off', { entity_id: switchesOn });
    return { switchedOff: lightsOn.length + switchesOn.length };
  }

  // ---------------------------------------------------------------- Lichtstimmungen bearbeiten (ab 1.24.0)
  // Liest und schreibt die Szenen-Konfiguration in Home Assistant (/api/config/scene/config/<id>), wie der Szenen-Editor.
  function lampInfo(eid) {
    const s = states.get(eid); if (!s) return null;
    const a = s.attributes || {}, m = meta.get(eid) || {};
    const modes = Array.isArray(a.supported_color_modes) ? a.supported_color_modes : [];
    return {
      entity: eid, name: cleanName(a.friendly_name || eid, m.area), room: m.area || '',
      dim: modes.some((x) => x !== 'onoff') && eid.startsWith('light.'),
      ct: modes.some((x) => ['color_temp', 'xy', 'hs', 'rgb', 'rgbw', 'rgbww'].includes(x)),
      color: modes.some((x) => ['xy', 'hs', 'rgb', 'rgbw', 'rgbww'].includes(x)),
      minK: a.min_color_temp_kelvin || 2000, maxK: a.max_color_temp_kelvin || 6500,
      state: s.state, unavailable: s.state === 'unavailable',
    };
  }
  async function moodEditor(ids) {
    start();
    const scenes = [];
    for (const eid of moodIds(ids)) {
      const a = (states.get(eid) || {}).attributes || {};
      if (!a.id) continue; // nur Szenen aus dem Szenen-Editor lassen sich bearbeiten
      const cfg = await rest('GET', `/api/config/scene/config/${encodeURIComponent(a.id)}`);
      scenes.push({ entity: eid, id: String(a.id), name: String(cfg.name || a.friendly_name || eid).replace(/^Offen\s+/i, ''), icon: cfg.icon || '', entities: cfg.entities || {} });
    }
    const used = new Set(scenes.flatMap((x) => Object.keys(x.entities)));
    const lamps = [...used].map(lampInfo).filter(Boolean);
    const others = [...states.keys()].filter((e) => /^light\./.test(e) && !used.has(e) && !(meta.get(e) || {}).hidden).map(lampInfo).filter(Boolean);
    return { scenes, lamps, others };
  }
  function cleanSceneValue(v) {
    if (v === 'off' || v === 'on') return v;
    if (!v || typeof v !== 'object') return null;
    if (v.state === 'off') return 'off';
    const o = { state: 'on' };
    if (Number.isFinite(v.brightness)) o.brightness = Math.max(1, Math.min(255, Math.round(v.brightness)));
    if (Number.isFinite(v.color_temp_kelvin)) o.color_temp_kelvin = Math.max(1500, Math.min(9000, Math.round(v.color_temp_kelvin)));
    else if (Array.isArray(v.hs_color) && v.hs_color.length === 2 && v.hs_color.every(Number.isFinite)) o.hs_color = [Math.round(v.hs_color[0]), Math.round(v.hs_color[1])];
    return Object.keys(o).length === 1 ? 'on' : o;
  }
  async function saveMood(id, entities) {
    start();
    const eid = moodIds().find((e) => String(((states.get(e) || {}).attributes || {}).id) === String(id));
    if (!eid) throw new HAError('Diese Stimmung gibt es nicht (mehr).', 404);
    const cfg = await rest('GET', `/api/config/scene/config/${encodeURIComponent(id)}`);
    const next = {};
    for (const [e, v] of Object.entries(entities || {})) {
      if (!/^(light|switch)\.[a-z0-9_]+$/.test(e) || !states.has(e)) continue;
      const c = cleanSceneValue(v); if (c) next[e] = c;
    }
    if (!Object.keys(next).length) throw new HAError('Eine Stimmung braucht mindestens eine Lampe.', 400);
    await rest('POST', `/api/config/scene/config/${encodeURIComponent(id)}`, { ...cfg, id: String(id), entities: next });
    return { saved: Object.keys(next).length };
  }
  async function previewLamp(eid, v) {
    if (!/^(light|switch)\.[a-z0-9_]+$/.test(eid) || !states.has(eid)) throw new HAError('Unbekannte Lampe.', 400);
    const dom = eid.split('.')[0], c = cleanSceneValue(v);
    if (!c) return { ok: true };
    if (c === 'off') return call(dom, 'turn_off', { entity_id: eid, ...(dom === 'light' ? { transition: 0.4 } : {}) });
    if (dom === 'switch' || c === 'on') return call(dom, 'turn_on', { entity_id: eid });
    const { state, ...attrs } = c;
    return call('light', 'turn_on', { entity_id: eid, transition: 0.4, ...attrs });
  }

  // ---------------------------------------------------------------- Schalten
  const call = (dom, service, data) => rest('POST', `/api/services/${dom}/${service}`, data);
  async function set(id, characteristic, value) {
    const raw = String(id).replace(/^ha:/, '');
    const [eid, part] = raw.split('#');
    const s = states.get(eid);
    if (!s) throw new HAError('Gerät nicht gefunden.', 404);
    const d = domain(eid);
    const a = s.attributes || {};
    if (d === 'lawn_mower') {
      if (part === 'pause') return call('lawn_mower', value ? 'pause' : 'start_mowing', { entity_id: eid });
      return call('lawn_mower', value ? 'start_mowing' : 'dock', { entity_id: eid });
    }
    if (d === 'lock') {
      // wie beim Nuki: am Wanddisplay nur zusperren
      if (characteristic !== 'lock') throw new HAError('Aufsperren ist am Wanddisplay nicht möglich.', 403);
      return call('lock', 'lock', { entity_id: eid });
    }
    if (d === 'media_player') {
      if (characteristic === 'play') return call('media_player', value ? 'media_play' : 'media_pause', { entity_id: eid });
      if (characteristic === 'power') {
        const f = ((states.get(eid) || {}).attributes || {}).supported_features || 0;
        if (value && !(f & 128)) throw new HAError('Dieses Gerät lässt sich über Home Assistant nicht einschalten – bitte mit der Fernbedienung.', 400);
        return call('media_player', value ? 'turn_on' : 'turn_off', { entity_id: eid });
      }
      if (characteristic === 'volume') return call('media_player', 'volume_set', { entity_id: eid, volume_level: Math.max(0, Math.min(100, Number(value))) / 100 });
      if (characteristic === 'mute') return call('media_player', 'volume_mute', { entity_id: eid, is_volume_muted: Boolean(value) });
      if (characteristic === 'next') return call('media_player', 'media_next_track', { entity_id: eid });
      if (characteristic === 'prev') return call('media_player', 'media_previous_track', { entity_id: eid });
      if (characteristic === 'stop') return call('media_player', 'media_stop', { entity_id: eid });
      if (characteristic === 'shuffle') return call('media_player', 'shuffle_set', { entity_id: eid, shuffle: Boolean(value) });
      if (characteristic === 'repeat') return call('media_player', 'repeat_set', { entity_id: eid, repeat: ['off', 'all', 'one'].includes(value) ? value : 'off' });
      if (characteristic === 'seek') return call('media_player', 'media_seek', { entity_id: eid, seek_position: Math.max(0, Number(value) || 0) });
      throw new HAError('Unbekannte Aktion.', 400);
    }
    if (d === 'cover') {
      if (characteristic === 'open') return call('cover', 'open_cover', { entity_id: eid });
      if (characteristic === 'close') return call('cover', 'close_cover', { entity_id: eid });
      if (characteristic === 'stop') return call('cover', 'stop_cover', { entity_id: eid });
      if (characteristic === 'position') return call('cover', 'set_cover_position', { entity_id: eid, position: Math.max(0, Math.min(100, Math.round(Number(value) || 0))) });
      if (characteristic === 'my') { const b = myButtonFor(eid); if (!b) throw new HAError('Keine „my“-Position hinterlegt.', 400); return call('button', 'press', { entity_id: b }); }
      throw new HAError('Unbekannte Aktion.', 400);
    }
    if (d === 'scene') {
      if (characteristic !== 'activate') throw new HAError('Unbekannte Aktion.', 400);
      return call('scene', 'turn_on', { entity_id: eid, transition: 2 });
    }
    if (d === 'switch' || d === 'input_boolean') {
      if (characteristic !== 'On') throw new HAError('Unbekannte Aktion.', 400);
      return call(d, value ? 'turn_on' : 'turn_off', { entity_id: eid });
    }
    if (d === 'light') {
      if (characteristic === 'On') return call('light', value ? 'turn_on' : 'turn_off', { entity_id: eid });
      if (characteristic === 'Brightness') return call('light', 'turn_on', { entity_id: eid, brightness_pct: Math.max(1, Math.min(100, Math.round(Number(value)))) });
      if (characteristic === 'ColorTemperature') return call('light', 'turn_on', { entity_id: eid, color_temp_kelvin: Math.round(1e6 / Math.max(100, Number(value))) });
      if (characteristic === 'Hue' || characteristic === 'Saturation') {
        const hs = a.hs_color || [0, 100];
        const h = characteristic === 'Hue' ? Number(value) : hs[0];
        const sat = characteristic === 'Saturation' ? Number(value) : hs[1];
        // lokal merken, damit Farbton und Sättigung kurz nacheinander zusammenpassen
        s.attributes = { ...a, hs_color: [h, sat] };
        return call('light', 'turn_on', { entity_id: eid, hs_color: [h, sat] });
      }
      throw new HAError('Unbekannte Aktion.', 400);
    }
    throw new HAError('Dieses Gerät lässt sich hier nicht schalten.', 400);
  }

  // Für das Einrichtungsskript
  async function probe() {
    const cfgInfo = await rest('GET', '/api/config');
    await loadMeta();
    await loadStates();
    return { version: cfgInfo.version, location: cfgInfo.location_name, rooms: rooms() };
  }

  return { energyMeters, numState, stateOf: (eid) => states.get(eid) || null, rooms, moods, moodsOff, moodEditor, saveMood, previewLamp, set, probe, browseMedia, playMedia, fetchImage, mediaPlayers, assist, callService: call, status: () => ({ live: wsOk, error: lastError, changed }) };
}

// Radiosender ermitteln: media_channel, sonst Stream-Adresse (z. B. „…orf-live…/oe3…“) mit der Senderliste des Lautsprechers abgleichen
function radioName(a) {
  if (a.media_channel) return String(a.media_channel);
  const id = String(a.media_content_id || '');
  if (!/^(x-rincon-mp3radio|x-sonosapi-stream|x-sonosapi-radio|x-sonosapi-hls|aac|hls-radio)/i.test(id) && a.media_content_type !== 'radio') return '';
  const norm = (x) => String(x).toLowerCase().replace(/ö/g, 'oe').replace(/ä/g, 'ae').replace(/ü/g, 'ue');
  const skip = /^(http|https|www|com|net|org|at|de|ch|live|stream|streams|mp3|aac|radio|icecast|shoutcast|ors|hq|lq|q2a|high|low|listen|sid|flags|sn)$/;
  const toks = norm(id.replace(/^[a-z-]+:\/*/i, '')).split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !skip.test(t) && !/^\d+$/.test(t));
  let best = '', score = 0;
  for (const src of Array.isArray(a.source_list) ? a.source_list : []) {
    const words = norm(src).split(/[^a-z0-9]+/);
    const sc = toks.filter((t) => words.includes(t)).length;
    if (sc > score || (sc && sc === score && String(src).length < best.length)) { best = String(src); score = sc; }
  }
  return best ? best.replace(/\s*\([^)]*\)\s*$/, '') : 'Radio';
}

// Stream-Adresse aus der Sonos-Radio-Adresse (x-rincon-mp3radio://host/pfad → http://host/pfad)
function radioStream(a) {
  const id = String(a.media_content_id || '');
  const m = /^(?:x-rincon-mp3radio|aac|hls-radio):\/*(.+)$/i.exec(id);
  if (m) return /^https?:\/\//i.test(m[1]) ? m[1] : `http://${m[1]}`;
  return /^https?:\/\//i.test(id) && (a.media_content_type === 'radio' || radioName(a)) ? id : '';
}

module.exports = { createHA, HAError, radioName, radioStream };
