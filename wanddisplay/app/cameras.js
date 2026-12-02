'use strict';
/*
 * Kameras für das Wanddisplay.
 * Quellen:
 *  1. "cameras" in config.json: [{ "name": "Einfahrt", "snapshot": "http://…/snapshot.jpg" | "rtsp://…",
 *        "streams": [{ "name": "360p", "url": "rtsp://…" }, { "name": "1080p", "url": "rtsp://…" }] }]
 *     "streams" ist optional: mehrere Qualitätsstufen, die erste (kleinste) ist Standard und liefert die Standbilder.
 *  2. automatisch aus Home Assistant (alle camera.*-Entitäten, Standbild über /api/camera_proxy)
 *  3. automatisch aus der Homebridge-Konfiguration (Plugin camera-ffmpeg: stillImageSource bzw. source)
 * Bei gleichem Namen gilt diese Reihenfolge (eigene Einträge haben Vorrang, weil sie ein Live-Bild liefern).
 * Die Bilder holt der Pi; Zugangsdaten der Kameras verlassen ihn nie.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SNAP_CACHE_MS = 2000;
const DETECT_CACHE_MS = 10 * 60 * 1000;
const snapCache = new Map(); // id -> { at, buf, type }
let detected = { at: 0, list: [] };
let haDetected = { at: 0, key: '', list: [] };
const HA_CACHE_MS = 2 * 60 * 1000;

async function fromHomeAssistant(ha) {
  const key = ha.url;
  if (haDetected.key === key && Date.now() - haDetected.at < HA_CACHE_MS) return haDetected.list;
  let list = haDetected.key === key ? haDetected.list : [];
  try {
    const r = await fetch(`${ha.url.replace(/\/+$/, '')}/api/states`, { headers: { Authorization: `Bearer ${ha.token}` }, signal: AbortSignal.timeout(6000) });
    if (r.ok) {
      list = (await r.json()).filter((x) => /^camera\./.test(x.entity_id) && x.state !== 'unavailable')
        .map((x) => ({ name: String(x.attributes.friendly_name || x.entity_id), snapshot: `ha:${x.entity_id}`, stream: '', streams: [], source: 'homeassistant', entity: x.entity_id }));
    }
  } catch { /* Home Assistant gerade nicht erreichbar – letzte Liste behalten */ }
  haDetected = { at: Date.now(), key, list };
  return list;
}

function idFor(name, url) {
  let h = 2166136261;
  for (const ch of `${name}|${url}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return `cam-${(h >>> 0).toString(36)}`;
}

// "-re -i rtsp://user:pw@host/stream" -> "rtsp://user:pw@host/stream"
function urlFromFfmpegArgs(s) {
  if (typeof s !== 'string') return '';
  const m = s.match(/-i\s+("?)([a-z]+:\/\/[^\s"]+)\1/i);
  if (m) return m[2];
  return /^[a-z]+:\/\//i.test(s.trim()) ? s.trim() : '';
}

// Qualitätsstufen einer Kamera vereinheitlichen
function normStreams(c) {
  const list = Array.isArray(c.streams)
    ? c.streams.filter((x) => x && typeof x.url === 'string' && x.url.trim()).map((x, i) => ({ name: String(x.name || `Stufe ${i + 1}`), url: x.url.trim() }))
    : [];
  if (!list.length && c.stream) list.push({ name: 'Standard', url: c.stream });
  return list.filter((x) => !/^https?:/i.test(x.url));
}

function fromHomebridgeConfig(hbConfig) {
  const out = [];
  for (const p of (hbConfig && hbConfig.platforms) || []) {
    if (!/camera-?ffmpeg/i.test(String(p.platform || ''))) continue;
    for (const cam of p.cameras || []) {
      const vc = cam.videoConfig || {};
      const stream = urlFromFfmpegArgs(vc.source);
      const url = urlFromFfmpegArgs(vc.stillImageSource) || stream;
      if (url) out.push({ name: cam.name || 'Kamera', snapshot: url, stream: /^https?:/i.test(stream) ? '' : stream, source: 'homebridge' });
    }
  }
  return out;
}

async function listCameras(config, hb) {
  const own = (config.cameras || [])
    .filter((c) => c && ((typeof c.snapshot === 'string' && c.snapshot.trim()) || Array.isArray(c.streams)))
    .map((c) => {
      const snap = String(c.snapshot || '').trim();
      const streams = normStreams({ ...c, stream: c.stream || (snap && !/^https?:/i.test(snap) ? snap : '') });
      // Standbilder: eigenes Kamerabild (http), sonst die kleinste Stufe – schont den Pi
      const snapshotUrl = /^https?:/i.test(snap) ? snap : (streams[0] ? streams[0].url : snap);
      return { name: c.name || 'Kamera', snapshot: snapshotUrl, streams, stream: streams[0] ? streams[0].url : '', source: 'config' };
    })
    .filter((c) => c.snapshot);
  const taken = new Set(own.map((o) => o.name.toLowerCase()));
  let fromHa = [];
  if (config.homeassistant && config.haCameras !== false) {
    fromHa = (await fromHomeAssistant(config.homeassistant)).filter((c) => !taken.has(c.name.toLowerCase()));
    for (const c of fromHa) taken.add(c.name.toLowerCase());
  }
  let auto = [];
  if (config.autoCameras !== false) {
    if (Date.now() - detected.at > DETECT_CACHE_MS) {
      try {
        detected = { at: Date.now(), list: fromHomebridgeConfig(await hb('GET', '/api/config-editor')) };
      } catch {
        detected = { at: Date.now(), list: [] };
      }
    }
    auto = detected.list.filter((a) => !taken.has(a.name.toLowerCase()));
  }
  const list = own.concat(fromHa, auto).map((c) => ({ ...c, streams: c.streams || normStreams(c), id: idFor(c.name, c.name) }));
  if (relayer) relayer.sync(list);
  return list;
}
// go2rtc (falls vorhanden) hält die Verbindungen zu den Kameras; Vorschau und HLS lesen dann von dort
let relayer = null;
function setRelay(r) { relayer = r; }

// ---------------------------------------------------------------- Standbild holen
// Aqara-Kameras über „HomeKit Device“ (G4, E1, G3 …) antworten nur auf Bildgrößen, die sie selbst anbieten.
// Ohne Größe fragt Home Assistant 640×480 an – darauf schweigt die Aqara-Firmware und es gibt nach 10 s kein Bild.
// Deshalb der Reihe nach probieren und merken, welche Größe bei dieser Kamera klappt.
const HA_SIZES = ['', '1280x720', '1920x1080', '640x360'];
const haSizeOk = new Map(); // entity -> Größe, die zuletzt funktioniert hat
async function haSnapshot(entity, config) {
  const ha = config.homeassistant;
  if (!ha) throw new Error('Home Assistant ist nicht verbunden.');
  const known = haSizeOk.get(entity);
  const order = known !== undefined ? [known, ...HA_SIZES.filter((x) => x !== known)] : HA_SIZES;
  let last = null;
  for (const size of order) {
    const q = size ? `?width=${size.split('x')[0]}&height=${size.split('x')[1]}` : '';
    try {
      const res = await fetch(`${ha.url.replace(/\/+$/, '')}/api/camera_proxy/${encodeURIComponent(entity)}${q}`, { headers: { Authorization: `Bearer ${ha.token}` }, signal: AbortSignal.timeout(13000) });
      if (!res.ok) { last = new Error(`Home Assistant liefert kein Kamerabild (Status ${res.status})`); if (res.status === 401 || res.status === 404) break; continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) { last = new Error('Home Assistant liefert ein leeres Kamerabild.'); continue; }
      haSizeOk.set(entity, size);
      return { buf, type: res.headers.get('content-type') || 'image/jpeg' };
    } catch (err) { last = err.name === 'TimeoutError' ? new Error('Kamera antwortet über Home Assistant nicht (Zeitüberschreitung).') : err; }
  }
  haSizeOk.delete(entity);
  throw last || new Error('Kein Kamerabild.');
}

async function httpSnapshot(raw) {
  const u = new URL(raw);
  const headers = {};
  if (u.username || u.password) {
    headers.Authorization = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
    u.username = ''; u.password = '';
  }
  const res = await fetch(u.toString(), { headers, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Kamera antwortet mit Status ${res.status}`);
  const type = res.headers.get('content-type') || 'image/jpeg';
  if (!/^image\//i.test(type)) throw new Error('Die Kamera liefert kein Bild.');
  return { buf: Buffer.from(await res.arrayBuffer()), type };
}

function findFfmpeg(config) {
  // zuerst das ffmpeg, das auch im Terminal läuft (bei Homebridge-Images: /usr/local/bin/ffmpeg)
  const fromPath = String(process.env.PATH || '').split(':').filter(Boolean).map((d) => `${d}/ffmpeg`);
  const candidates = [
    config.ffmpeg,
    '/usr/local/bin/ffmpeg',
    ...fromPath,
    '/usr/local/lib/node_modules/homebridge-camera-ffmpeg/node_modules/ffmpeg-for-homebridge/ffmpeg',
    '/var/lib/homebridge/node_modules/homebridge-camera-ffmpeg/node_modules/ffmpeg-for-homebridge/ffmpeg',
    '/opt/homebridge/lib/node_modules/homebridge-camera-ffmpeg/node_modules/ffmpeg-for-homebridge/ffmpeg',
    '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg',
  ].filter(Boolean);
  return candidates.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) || null;
}

const transportOk = new Map(); // url -> 'tcp' | 'udp', was zuletzt funktioniert hat
// ffmpeg analysiert einen Stream sonst bis zu 5 s, bevor es loslegt – 1,5 s reichen für Kameras
const FAST_PROBE = ['-analyzeduration', '1500000', '-probesize', '2000000'];

// ---------------------------------------------------------------- Vorschau ohne Wartezeit
// Solange das Wanddisplay Kamerabilder anfragt, bleibt pro Kamera eine Verbindung offen und liefert
// jede Sekunde ein frisches Bild in den Speicher. Anfragen werden dann sofort beantwortet.
// 60 s ohne Anfrage (z. B. Sperrbildschirm) → Verbindung wird beendet.
const WARM_IDLE_MS = 60000;
const MAX_WARM = 6;
const warm = new Map(); // url -> { proc, frame, at, last, dead, deadAt, waiters }
const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);
function startWarm(url, config) {
  const bin = findFfmpeg(config);
  if (!bin) return null;
  const relayUrl = relayer ? relayer.relay(url, true) : null;
  const rtsp = /^rtsps?:/i.test(url);
  const transport = relayUrl ? 'tcp' : transportOk.get(url) || 'tcp';
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
  if (rtsp) args.push('-rtsp_transport', transport);
  if (/^file:/i.test(url)) args.push('-re', '-stream_loop', '-1'); // nur für Tests mit Videodateien
  args.push(...FAST_PROBE, '-fflags', 'nobuffer', '-i', relayUrl || url, '-an', '-vf', "fps=1,scale='min(1280,iw)':-2", '-q:v', '5', '-f', 'image2pipe', '-c:v', 'mjpeg', '-');
  const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const w = { proc, frame: null, at: 0, last: Date.now(), dead: false, deadAt: 0, waiters: [], err: '', relayUrl };
  let buf = Buffer.alloc(0);
  proc.stdout.on('data', (c) => {
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    for (;;) {
      const a = buf.indexOf(SOI);
      if (a < 0) { buf = Buffer.alloc(0); break; }
      const b = buf.indexOf(EOI, a + 2);
      if (b < 0) { if (a > 0) buf = buf.subarray(a); if (buf.length > 8e6) buf = Buffer.alloc(0); break; }
      w.frame = Buffer.from(buf.subarray(a, b + 2)); w.at = Date.now();
      buf = buf.subarray(b + 2);
      if (rtsp && !relayUrl) transportOk.set(url, transport);
      w.waiters.splice(0).forEach((f) => f());
    }
  });
  proc.stderr.on('data', (c) => { w.err = (w.err + c).slice(-1000); });
  const end = () => {
    if (w.dead) return;
    w.dead = true; w.deadAt = Date.now();
    // nie ein Bild bekommen → über go2rtc: beim nächsten Mal direkt zur Kamera; direkt: das andere Protokoll probieren
    if (!w.frame && relayUrl) { relayer.relayFailed(relayUrl); w.deadAt -= 27000; } // gleich direkt neu versuchen
    else if (rtsp && !w.frame) transportOk.set(url, transport === 'tcp' ? 'udp' : 'tcp');
    w.waiters.splice(0).forEach((f) => f());
  };
  proc.on('exit', end); proc.on('error', end);
  return w;
}
function warmGet(url, config) {
  let w = warm.get(url);
  // abgestürzt: kurz Pause, dann neu versuchen (bis dahin übernimmt die alte Einzelbild-Methode)
  if (w && w.dead) { if (Date.now() - w.deadAt < (w.frame ? 3000 : 30000)) return null; warm.delete(url); w = null; }
  if (!w) {
    while (warm.size >= MAX_WARM) stopWarm([...warm.entries()].sort((a, b) => a[1].last - b[1].last)[0][0]);
    w = startWarm(url, config);
    if (!w) return null;
    warm.set(url, w);
  }
  w.last = Date.now();
  return w;
}
function stopWarm(url) {
  const w = warm.get(url);
  warm.delete(url);
  if (w && !w.dead) { w.dead = true; try { w.proc.kill('SIGKILL'); } catch { /* schon weg */ } }
}
const nextFrame = (w, ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); w.waiters.push(() => { clearTimeout(t); resolve(); }); });
setInterval(() => { for (const [url, w] of warm) if (Date.now() - w.last > WARM_IDLE_MS) stopWarm(url); }, 15000).unref();
process.on('exit', () => { for (const url of [...warm.keys()]) stopWarm(url); });
// beim Beenden des Add-ons (SIGTERM) sauber aufräumen, damit keine ffmpeg-Prozesse übrig bleiben
for (const sig of ['SIGTERM', 'SIGINT']) if (!process.listenerCount(sig)) process.on(sig, () => process.exit(0));

function ffmpegOnce(bin, url, transport, timeoutMs) {
  return new Promise((resolve, reject) => {
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
    if (/^rtsps?:/i.test(url)) args.push('-rtsp_transport', transport);
    args.push(...FAST_PROBE);
    // nur das Bild, kein Ton; auf 1280 px verkleinert, damit es schnell übers WLAN geht
    args.push('-i', url, '-an', '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", '-q:v', '5', '-f', 'image2', '-');
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('Kamera antwortet nicht (Zeitüberschreitung).')); }, timeoutMs);
    p.stdout.on('data', (c) => chunks.push(c));
    p.stderr.on('data', (c) => { err += c; });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && chunks.length) resolve({ buf: Buffer.concat(chunks), type: 'image/jpeg' });
      else {
        const line = err.trim().split('\n').pop() || '';
        const hint = /401|unauthori/i.test(err) ? 'Benutzername oder Passwort falsch'
          : /404|not found/i.test(err) ? 'Stream-Pfad nicht gefunden'
          : /refused/i.test(err) ? 'Verbindung abgelehnt (Port oder IP prüfen)' : line;
        reject(new Error(`Standbild fehlgeschlagen${hint ? `: ${hint}` : ''}`));
      }
    });
  });
}

async function ffmpegSnapshot(url, config) {
  const bin = findFfmpeg(config);
  if (!bin) throw new Error('Für Videostreams wird ffmpeg gebraucht, es wurde auf dem Pi nicht gefunden.');
  if (!/^rtsps?:/i.test(url)) return ffmpegOnce(bin, url, 'tcp', 20000);
  // zuerst TCP (stabiler), dann UDP – manche Kameras können nur eines davon
  const order = transportOk.get(url) === 'udp' ? ['udp', 'tcp'] : ['tcp', 'udp'];
  let lastErr;
  for (const t of order) {
    try {
      const r = await ffmpegOnce(bin, url, t, 20000);
      transportOk.set(url, t);
      return r;
    } catch (e) {
      lastErr = e;
      if (/Benutzername|Pfad/.test(e.message)) break; // anderes Protokoll hilft da nicht
    }
  }
  throw lastErr;
}

const inflight = new Map(); // id -> Promise

async function snapshot(camera, config) {
  const hit = snapCache.get(camera.id);
  const video = camera.snapshot && !/^(https?|ha):/i.test(camera.snapshot);
  if (video) {
    const w = warmGet(camera.snapshot, config);
    if (w) {
      const fresh = () => w.frame && Date.now() - w.at < 5000;
      const take = () => { const e = { at: w.at, buf: w.frame, type: 'image/jpeg' }; snapCache.set(camera.id, e); return e; };
      if (fresh()) return take();
      if (hit) return hit; // Verbindung startet gerade – bis dahin das letzte Bild
      await nextFrame(w, 8000);
      if (fresh()) return take();
    }
  }
  if (hit && Date.now() - hit.at < SNAP_CACHE_MS) return hit;
  const load = () => {
    if (!inflight.has(camera.id)) {
      const p = (async () => {
        const result = /^ha:/.test(camera.snapshot) ? await haSnapshot(camera.snapshot.slice(3), config)
          : /^https?:/i.test(camera.snapshot) ? await httpSnapshot(camera.snapshot) : await ffmpegSnapshot(camera.snapshot, config);
        const entry = { at: Date.now(), ...result };
        snapCache.set(camera.id, entry);
        return entry;
      })().finally(() => inflight.delete(camera.id));
      inflight.set(camera.id, p);
    }
    return inflight.get(camera.id);
  };
  // Videostreams brauchen ein paar Sekunden: altes Bild sofort liefern, neues im Hintergrund holen
  if (hit && !/^https?:/i.test(camera.snapshot)) { load().catch(() => {}); return hit; }
  return load();
}

// ---------------------------------------------------------------- Live-Bild (HLS)
// Der Videostream wird ohne Umrechnung in kleine HLS-Stücke umgepackt (-c:v copy).
// Das schafft auch ein Pi 3 mühelos; Safari auf dem iPad spielt HLS von Haus aus.
const LIVE_IDLE_MS = 25000;
const MAX_LIVE = 2;
const live = new Map(); // id -> { proc, dir, last, ready, err }
const LIVE_ROOT = path.join(os.tmpdir(), 'wanddisplay-live');

// stopLive('cam-x') beendet alle Stufen einer Kamera, stopLive('cam-x~1') nur eine
function stopLive(id) {
  if (!id.includes('~')) { for (const key of [...live.keys()]) if (key.startsWith(`${id}~`)) stopLive(key); return; }
  const s = live.get(id);
  if (!s) return;
  live.delete(id);
  try { s.proc.kill('SIGKILL'); } catch { /* schon beendet */ }
  setTimeout(() => fs.rm(s.dir, { recursive: true, force: true }, () => {}), 500);
}

setInterval(() => {
  for (const [id, s] of live) if (Date.now() - s.last > LIVE_IDLE_MS) stopLive(id);
}, 5000).unref();
process.on('exit', () => { for (const id of [...live.keys()]) stopLive(id); });

function startLive(camera, config, q = 0) {
  const stream = (camera.streams || [])[q];
  if (!stream) throw new Error('Für diese Kamera ist kein Videostream eingetragen.');
  const key = `${camera.id}~${q}`;
  const existing = live.get(key);
  if (existing && existing.proc.exitCode === null && !existing.proc.killed) { existing.last = Date.now(); return existing; }
  if (existing) stopLive(key);
  // beim Wechsel der Qualität die andere Stufe derselben Kamera beenden
  for (const k of [...live.keys()]) if (k.startsWith(`${camera.id}~`) && k !== key) stopLive(k);
  const bin = findFfmpeg(config);
  if (!bin) throw new Error('Für das Live-Bild wird ffmpeg gebraucht, es wurde auf dem Pi nicht gefunden.');
  while (live.size >= MAX_LIVE) stopLive([...live.entries()].sort((a, b) => a[1].last - b[1].last)[0][0]);

  const dir = path.join(LIVE_ROOT, key.replace('~', '-q'));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const relayUrl = relayer ? relayer.relay(stream.url, false) : null;
  const url = relayUrl || stream.url;
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error'];
  if (/^rtsps?:/i.test(url)) args.push('-rtsp_transport', relayUrl ? 'tcp' : transportOk.get(url) || 'tcp');
  if (/^file:/i.test(url)) args.push('-re'); // nur für Tests mit Videodateien
  args.push(...FAST_PROBE, '-fflags', '+genpts+nobuffer', '-i', url, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k',
    '-f', 'hls', '-hls_time', '1', '-hls_list_size', '8',
    '-hls_flags', 'delete_segments+omit_endlist+independent_segments',
    '-hls_segment_filename', path.join(dir, 'seg%05d.ts'), path.join(dir, 'index.m3u8'));
  const proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const s = { proc, dir, last: Date.now(), err: '' };
  proc.stderr.on('data', (c) => { s.err = (s.err + c).slice(-2000); });
  proc.on('exit', () => { if (live.get(key) === s) setTimeout(() => { if (live.get(key) === s) stopLive(key); }, 2000); });
  s.ready = new Promise((resolve, reject) => {
    const t0 = Date.now();
    const check = () => {
      const pl = path.join(dir, 'index.m3u8');
      // bereit, sobald die Playlist zwei Stücke enthält (Stücke enden an Schlüsselbildern, also meist 1–2 s)
      if (fs.existsSync(pl) && (fs.readFileSync(pl, 'utf8').match(/\.ts/g) || []).length >= 2) return resolve();
      if (proc.exitCode !== null || proc.killed) return reject(new Error(`Live-Bild konnte nicht gestartet werden${s.err ? `: ${s.err.trim().split('\n').pop()}` : ''}`));
      if (Date.now() - t0 > 25000) { stopLive(key); return reject(new Error('Live-Bild startet nicht (Zeitüberschreitung).')); }
      setTimeout(check, 150);
    };
    check();
  });
  s.ready.catch(() => {});
  live.set(key, s);
  return s;
}

async function livePlaylist(camera, config, q = 0) {
  const s = startLive(camera, config, q);
  await s.ready;
  s.last = Date.now();
  // ffmpeg schreibt die Playlist laufend neu – nie eine halb geschriebene Fassung ausliefern
  for (let i = 0; i < 20; i++) {
    let text = '';
    try { text = fs.readFileSync(path.join(s.dir, 'index.m3u8'), 'utf8'); } catch { /* gerade umbenannt */ }
    if (text.startsWith('#EXTM3U') && /\.ts\s*$/m.test(text)) return text;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Live-Bild gerade nicht lesbar.');
}

function liveSegment(id, q, name) {
  const s = live.get(`${id}~${q}`);
  if (!s || !/^seg\d{5}\.ts$/.test(name)) return null;
  s.last = Date.now();
  const file = path.join(s.dir, name);
  return fs.existsSync(file) ? file : null;
}

module.exports = { setRelay, listCameras, snapshot, fromHomebridgeConfig, urlFromFfmpegArgs, findFfmpeg, livePlaylist, liveSegment, stopLive };
