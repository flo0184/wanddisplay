'use strict';
/*
 * Frigate (Videorekorder mit Personen-/Auto-/Tiererkennung, eigene Home-Assistant-App) für die Kamera-Historie.
 *  - Das Wanddisplay schreibt Frigate die Grundkonfiguration, solange Frigate noch keine eigenen Kameras hat
 *    oder die Konfiguration die Kennzeile „verwaltet vom Wanddisplay“ trägt. Frigate liest die Kameras über das
 *    go2rtc des Wanddisplays (rtsp://<wanddisplay>:18554/frigate_<kamera>_…) – Kamera-Passwörter bleiben hier.
 *  - Ereignisse, Vorschaubilder und Clips holt der Server über Frigates interne Schnittstelle (Port 5000, nur im
 *    Home-Assistant-Netz erreichbar) und reicht sie an iPad, iPhone und Panel weiter.
 */
const { Readable } = require('node:stream');
const { frigateName } = require('./go2rtc');

const MARK = '# verwaltet vom Wanddisplay';
const SELF = process.env.WANDDISPLAY_HOST || 'dbf97577-wanddisplay';
const RTSP_PORT = Number(process.env.GO2RTC_RTSP_PORT) || 18554;
const LABELS = { person: 'Person', car: 'Auto', cat: 'Katze', dog: 'Hund', bird: 'Vogel' };

function createFrigate(cfg = {}) {
  const base = String(cfg.url || process.env.FRIGATE_URL || 'http://ccab4aaf-frigate:5000').replace(/\/+$/, '');
  let ok = false, checkedAt = 0, lastKey = '', lastError = '', lastSync = '', names = new Map(); // frigate-Name -> Anzeigename

  async function req(p, opts = {}, ms = 8000) {
    return fetch(`${base}${p}`, { ...opts, signal: AbortSignal.timeout(ms) });
  }
  async function reachable() {
    if (Date.now() - checkedAt < 60000) return ok;
    checkedAt = Date.now();
    try {
      const r = await req('/api/version', {}, 3000);
      ok = r.ok; lastError = ok ? '' : `Frigate antwortet mit ${r.status}`;
    } catch (e) { ok = false; lastError = `${e.cause && e.cause.code ? e.cause.code : e.name}: ${e.message}`; }
    if (!ok) console.log(`Frigate: unter ${base} nicht erreichbar (${lastError})`);
    return ok;
  }

  const streamUrl = (n, role) => `rtsp://${SELF}:${RTSP_PORT}/frigate_${n}_${role}`;
  // Liefert der große Stream Frigate kein Bild (z. B. Netatmo 720p), nimmt die Aufnahme den kleinen.
  // Ab 1.28.13 mit Beharrung: einmal ausgefallen, bleibt die Aufnahme 24 h beim kleinen und wechselt erst nach
  // 3 guten Prüfungen hintereinander zurück – vorher pendelte sie hin und her und Frigate startete alle 20 min neu.
  const badRecord = new Set(), badSince = new Map(), goodRuns = new Map();
  const STICK_MS = 24 * 3600 * 1000, GOOD_NEEDED = 3;
  let restartedAt = 0, seeded = false; // nach einem eigenen Neustart läuft Frigate erst wieder an – dann nicht prüfen
  async function probeRecord(cameras) {
    if (Date.now() - restartedAt < 5 * 60 * 1000) return;
    for (const c of cameras) {
      const n = frigateName(c.name);
      try {
        const r = await req(`/api/ffprobe?paths=${encodeURIComponent(streamUrl(n, 'record'))}`, {}, 20000);
        const j = await r.json();
        const st = (j && j[0] && j[0].stdout && j[0].stdout.streams) || [];
        if (st.some((x) => Number(x.width) > 0)) {
          if (!badRecord.has(n)) continue;
          const g = (goodRuns.get(n) || 0) + 1; goodRuns.set(n, g);
          if (g >= GOOD_NEEDED && Date.now() - (badSince.get(n) || 0) >= STICK_MS) {
            badRecord.delete(n); badSince.delete(n); goodRuns.delete(n);
            console.log(`Frigate: großer Stream von ${c.name} liefert wieder stabil Bild – Aufnahme wieder über den großen.`);
          }
        } else {
          goodRuns.set(n, 0);
          if (!badRecord.has(n)) { badRecord.add(n); console.log(`Frigate: großer Stream von ${c.name} liefert kein Bild – Aufnahme über den kleinen (mindestens 24 h).`); }
          badSince.set(n, Date.now());
        }
      } catch { /* Prüfung nicht möglich: bisherigen Stand behalten */ }
    }
  }
  function configYaml(cameras) {
    const cams = cameras.map((c) => {
      const n = frigateName(c.name);
      const src = (role) => streamUrl(n, role === 'record' && badRecord.has(n) ? 'detect' : role);
      return [`  ${n}:`, '    ffmpeg:', '      inputs:',
        `        - path: ${src('detect')}`, '          input_args: preset-rtsp-restream', '          roles:', '            - detect',
        `        - path: ${src('record')}`, '          input_args: preset-rtsp-restream', '          roles:', '            - record'].join('\n');
    });
    return `${MARK} – Kennzeile löschen, wenn du die Konfiguration selbst pflegen willst
mqtt:
  enabled: false

# Erkennung auf dem Grafikchip (Intel) mit dem mitgelieferten Modell
detectors:
  ov:
    type: openvino
    device: GPU

model:
  width: 300
  height: 300
  input_tensor: nhwc
  input_pixel_format: bgr
  path: /openvino-model/ssdlite_mobilenet_v2.xml
  labelmap_path: /openvino-model/coco_91cl_bkgr.txt

# Videos ebenfalls über den Grafikchip entschlüsseln
ffmpeg:
  hwaccel_args: preset-vaapi

detect:
  enabled: true
  fps: 5

objects:
  track:
    - person
    - car
    - cat
    - dog

review:
  alerts:
    labels:
      - person
      - car
      - cat
      - dog

# Nur Ereignisse aufnehmen (keine Daueraufnahme), 7 Tage aufheben
record:
  enabled: true
  continuous:
    days: 0
  motion:
    days: 0
  alerts:
    pre_capture: 5
    post_capture: 10
    retain:
      days: 7
      mode: motion
  detections:
    pre_capture: 5
    post_capture: 10
    retain:
      days: 7
      mode: motion

snapshots:
  enabled: true
  retain:
    default: 7

# Die Kameras kommen über das Wanddisplay (go2rtc) – Frigate braucht keine Kamera-Passwörter
cameras:
${cams.join('\n')}
`;
  }

  // Kameras mit RTSP-Stream an Frigate übergeben (nur frische oder vom Wanddisplay verwaltete Konfiguration)
  async function syncConfig(cameras) {
    const rtsp = cameras.filter((c) => (c.streams || []).some((s) => /^rtsps?:/i.test(s.url || '')) || /^rtsps?:/i.test(c.snapshot || ''));
    names = new Map(cameras.map((c) => [frigateName(c.name), c.name]));
    if (!rtsp.length || !(await reachable())) return;
    if (!seeded) { // nach dem Start den bisherigen Stand aus Frigates Konfiguration übernehmen, statt gleich umzuschalten
      seeded = true;
      try {
        const r0 = await req('/api/config/raw'); let raw0 = await r0.text();
        try { const j = JSON.parse(raw0); if (typeof j === 'string') raw0 = j; } catch { /* Text */ }
        for (const c of rtsp) {
          const n = frigateName(c.name), det = streamUrl(n, 'detect').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          if (new RegExp(`path: ${det}\\s+input_args: \\S+\\s+roles:\\s+- record`).test(raw0)) { badRecord.add(n); badSince.set(n, Date.now()); }
        }
      } catch { /* dann eben neu prüfen */ }
    }
    await probeRecord(rtsp);
    let yaml = configYaml(rtsp);
    if (yaml === lastKey) return;
    let raw = '';
    try {
      const r = await req('/api/config/raw');
      raw = await r.text();
      try { const j = JSON.parse(raw); if (typeof j === 'string') raw = j; } catch { /* schon Text */ }
    } catch (e) { console.log(`Frigate: Konfiguration nicht lesbar (${e.message})`); return; }
    const fresh = /name_of_your_camera/.test(raw) || !/^\s*cameras\s*:/m.test(raw) || /^cameras:\s*\{\}/m.test(raw);
    if (!fresh && !raw.includes(MARK)) { lastKey = yaml; return; } // eigene Konfiguration: nicht anfassen
    const ver = /^version:\s*(\S+)/m.exec(raw); // Frigate führt die Version der Konfiguration – übernehmen, damit Updates richtig umstellen
    if (ver) yaml += `version: ${ver[1]}\n`;
    if (raw.trim() === yaml.trim()) { lastKey = yaml; return; }
    try {
      const r = await req('/api/config/save?save_option=restart', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: yaml }, 20000);
      const t = await r.text();
      if (!r.ok) throw new Error(`${r.status} ${t.slice(0, 200)}`);
      lastKey = yaml; lastSync = new Date().toISOString(); restartedAt = Date.now();
      console.log(`Frigate: Konfiguration geschrieben (${rtsp.map((c) => c.name).join(', ')}) – Frigate startet neu.`);
    } catch (e) { console.log(`Frigate: Konfiguration nicht gespeichert (${e.message})`); }
  }

  // Ereignisse (neueste zuerst)
  async function events({ label = '', camera = '', before = 0, limit = 60 } = {}) {
    if (!(await reachable())) return { ok: false, events: [] };
    const p = new URLSearchParams({ limit: String(Math.min(200, Math.max(1, limit))), include_thumbnails: '0' });
    if (label) p.set('labels', label === 'tier' ? 'cat,dog,bird' : label);
    if (camera) p.set('cameras', camera);
    if (before) p.set('before', String(before));
    const r = await req(`/api/events?${p}`);
    if (!r.ok) throw new Error(`Frigate antwortet mit ${r.status}.`);
    const list = await r.json();
    return { ok: true, events: (Array.isArray(list) ? list : []).map((e) => ({
      id: e.id, camera: e.camera, cameraName: names.get(e.camera) || e.camera, label: e.label, labelName: LABELS[e.label] || e.label,
      start: e.start_time ? Math.round(e.start_time * 1000) : null, end: e.end_time ? Math.round(e.end_time * 1000) : null,
      score: e.data && (e.data.top_score || e.data.score) ? Math.round((e.data.top_score || e.data.score) * 100) : null,
      clip: Boolean(e.has_clip), snapshot: Boolean(e.has_snapshot),
    })) };
  }

  const okId = (id) => /^[\w.-]{6,80}$/.test(String(id || ''));
  // Vorschaubild / Standbild
  async function image(id, kind = 'thumbnail') {
    if (!okId(id)) return null;
    const p = kind === 'snapshot' ? `/api/events/${id}/snapshot.jpg?bbox=0` : `/api/events/${id}/thumbnail.jpg`;
    const r = await req(p);
    if (!r.ok) return null;
    return { type: r.headers.get('content-type') || 'image/jpeg', buf: Buffer.from(await r.arrayBuffer()) };
  }
  // Clip mit Bereichsanfragen (Safari/iOS spielt Videos nur so ab)
  async function pipeClip(id, req0, res) {
    if (!okId(id)) { res.writeHead(400); return res.end(); }
    const headers = {};
    if (req0.headers.range) headers.Range = req0.headers.range;
    const r = await fetch(`${base}/api/events/${id}/clip.mp4`, { headers, signal: AbortSignal.timeout(60000) });
    const out = { 'Content-Type': r.headers.get('content-type') || 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
    for (const h of ['content-length', 'content-range']) { const v = r.headers.get(h); if (v) out[h.replace(/(^|-)\w/g, (m) => m.toUpperCase())] = v; }
    res.writeHead(r.status, out);
    if (!r.body) return res.end();
    Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
  }

  async function status() { checkedAt = 0; const r = await reachable(); return { ok: r, url: base, error: lastError, configWritten: lastSync, managed: Boolean(lastKey) }; }
  return { syncConfig, events, image, pipeClip, reachable, configYaml, status };
}

module.exports = { createFrigate };
