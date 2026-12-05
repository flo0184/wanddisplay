// go2rtc: hält pro Kamera genau eine Verbindung offen und verteilt sie weiter –
//  · per WebRTC ans iPad (Live-Bild in unter einer Sekunde)
//  · per RTSP intern (127.0.0.1) an die Vorschaubilder und das HLS-Live-Bild als Rückfall
// go2rtc ist ein eigenständiges Programm (https://github.com/AlexxIT/go2rtc, MIT-Lizenz); das Add-on bringt es mit.
// Fehlt es (z. B. auf dem Pi), läuft alles wie bisher direkt über ffmpeg.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const net = require('node:net');
const { spawn } = require('node:child_process');

const API_PORT = Number(process.env.GO2RTC_API_PORT) || 11984;
const RTSP_PORT = Number(process.env.GO2RTC_RTSP_PORT) || 18554;
const WEBRTC_PORT = Number(process.env.GO2RTC_WEBRTC_PORT) || 8557;
const API = `http://127.0.0.1:${API_PORT}`;

function findBin() {
  const list = [process.env.GO2RTC_BIN, '/usr/local/bin/go2rtc', '/usr/bin/go2rtc', path.join(__dirname, 'go2rtc')].filter(Boolean);
  return list.find((p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } }) || null;
}

const q = (s) => JSON.stringify(String(s)); // YAML versteht JSON-Zeichenketten
const nameFor = (camId, i) => `c_${String(camId).replace(/[^\w-]/g, '_')}_${i}`;
// Kameraname für Frigate: „Türklingel“ → tuerklingel
const frigateName = (name) => String(name || 'kamera').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'kamera';

function createGo2rtc({ dataDir, ffmpeg }) {
  const bin = findBin();
  const cfgPath = path.join(dataDir, 'go2rtc.yaml');
  const hostPath = path.join(dataDir, 'go2rtc-host.json');
  let proc = null, streams = {}, key = '', host = '', starting = null, restarts = 0, lastStart = 0, stopping = false;
  const byUrl = new Map(); // Kamera-URL -> go2rtc-Name
  const badRelay = new Set(); // Namen, bei denen die Weitergabe nicht klappt → direkt zur Kamera
  try { host = JSON.parse(fs.readFileSync(hostPath, 'utf8')).host || ''; } catch { /* noch unbekannt */ }

  function writeConfig() {
    const lines = [
      '# wird vom Wanddisplay erzeugt – Änderungen hier werden überschrieben',
      `api: { listen: ${q(`127.0.0.1:${API_PORT}`)} }`,
      // RTSP auch im internen Home-Assistant-Netz (nicht nach außen freigegeben): Frigate liest die Kameras darüber,
      // ohne die Kamera-Passwörter zu kennen
      `rtsp: { listen: ${q(`:${RTSP_PORT}`)} }`,
      `webrtc: { listen: ${q(`:${WEBRTC_PORT}`)}${host ? `, candidates: [ ${q(`${host}:${WEBRTC_PORT}`)} ]` : ''} }`,
      'srtp: { listen: "" }', 'rtmp: { listen: "" }',
      ffmpeg ? `ffmpeg: { bin: ${q(ffmpeg)} }` : '',
      'log: { level: warn }',
      'streams:',
      ...Object.entries(streams).map(([n, url]) => (n.startsWith('frigate_') ? `  ${n}: [ ${q(url)} ]` : `  ${n}: [ ${q(url)}, ${q(`ffmpeg:${n}#audio=opus`)} ]`)),
    ].filter(Boolean);
    if (!Object.keys(streams).length) lines.push('  {}');
    fs.writeFileSync(cfgPath, lines.join('\n').replace('streams:\n  {}', 'streams: {}') + '\n', { mode: 0o600 });
  }

  function waitPort(ms) {
    const t0 = Date.now();
    return new Promise((resolve, reject) => {
      const tryOnce = () => {
        const s = net.connect(API_PORT, '127.0.0.1');
        s.once('connect', () => { s.destroy(); resolve(); });
        s.once('error', () => { s.destroy(); if (Date.now() - t0 > ms) reject(new Error('go2rtc startet nicht.')); else setTimeout(tryOnce, 100); });
      };
      tryOnce();
    });
  }

  function start() {
    if (!bin) return Promise.reject(new Error('go2rtc fehlt'));
    if (starting) return starting;
    stop();
    writeConfig();
    lastStart = Date.now();
    const p = spawn(bin, ['-config', cfgPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    proc = p;
    let err = '';
    p.stderr.on('data', (c) => { err = (err + c).slice(-2000); });
    p.on('exit', (code) => {
      if (proc !== p) return;
      proc = null;
      if (stopping) return;
      const line = err.trim().split('\n').pop() || `Code ${code}`;
      console.log(`go2rtc beendet (${line}) – starte neu.`);
      // Absturzschleife vermeiden: nach jedem Versuch länger warten
      restarts = Date.now() - lastStart > 60000 ? 0 : restarts + 1;
      setTimeout(() => { if (!proc) start().catch(() => {}); }, Math.min(60000, 1000 * 2 ** restarts));
    });
    starting = waitPort(8000).finally(() => { starting = null; });
    return starting;
  }
  function stop() {
    if (!proc) return;
    const p = proc; proc = null;
    try { p.kill('SIGTERM'); } catch { /* schon weg */ }
    setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* weg */ } }, 1500).unref();
  }
  process.on('exit', () => { stopping = true; stop(); });

  // Kameraliste übernehmen: jede RTSP-Qualitätsstufe wird ein go2rtc-Stream
  function sync(cameras) {
    if (!bin) return;
    const next = {};
    byUrl.clear();
    const aliases = {};
    for (const c of cameras) {
      const urls = (c.streams || []).map((s) => s.url);
      if (c.snapshot && !urls.includes(c.snapshot)) urls.unshift(c.snapshot);
      const mine = [];
      urls.forEach((u, i) => {
        if (!/^rtsps?:\/\//i.test(u || '')) return;
        const n = nameFor(c.id, i);
        next[n] = u; byUrl.set(u, n);
        const q0 = (c.streams || []).find((s) => s.url === u);
        mine.push({ n, res: q0 ? parseInt(String(q0.name).replace(/\D+/g, ''), 10) || 0 : 0 });
      });
      // feste Namen für Frigate: frigate_<kamera>_detect (kleinste Auflösung) und frigate_<kamera>_record (größte)
      if (mine.length) {
        const slug = frigateName(c.name);
        mine.sort((a, b) => a.res - b.res);
        aliases[`frigate_${slug}_detect`] = `rtsp://127.0.0.1:${RTSP_PORT}/${mine[0].n}`;
        aliases[`frigate_${slug}_record`] = `rtsp://127.0.0.1:${RTSP_PORT}/${mine[mine.length - 1].n}`;
      }
    }
    Object.assign(next, aliases);
    const k = JSON.stringify(next);
    if (k === key && (proc || starting)) return;
    key = k; streams = next;
    badRelay.clear();
    start().catch((e) => console.log(`go2rtc: ${e.message}`));
    if (Object.keys(next).length) console.log(`go2rtc: ${Object.keys(next).length} Kamera-Streams eingerichtet.`);
  }

  // RTSP-Adresse, über die Vorschau/HLS die Kamera über go2rtc lesen (oder null → direkt zur Kamera)
  function relay(url, videoOnly) {
    const n = byUrl.get(url);
    if (!n || !proc || badRelay.has(n)) return null;
    return `rtsp://127.0.0.1:${RTSP_PORT}/${n}${videoOnly ? '?video' : ''}`;
  }
  function relayFailed(relayUrl) {
    const m = String(relayUrl).match(/\/(c_[\w-]+)(?:\?|$)/);
    if (m) badRelay.add(m[1]);
  }
  const hasStream = (camera, i) => Boolean(bin && byUrl.get(((camera.streams || [])[i] || {}).url));

  // Für WebRTC muss go2rtc die Adresse kennen, unter der das iPad den Dell erreicht –
  // die steht in der Anfrage des iPads („Host“). Ändert sie sich, wird go2rtc neu gestartet.
  async function learnHost(hostHeader) {
    let h = String(hostHeader || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h === '127.0.0.1') return;
    if (!net.isIP(h)) { try { h = (await dns.lookup(h, { family: 4 })).address; } catch { return; } }
    if (!net.isIPv4(h) || h === host) return;
    host = h;
    try { fs.writeFileSync(hostPath, JSON.stringify({ host }) + '\n'); } catch { /* egal */ }
    console.log(`go2rtc: Live-Bild per WebRTC über ${host}:${WEBRTC_PORT}`);
    await start();
  }

  async function webrtc(camera, i, offerSdp, hostHeader) {
    if (!bin) throw new Error('go2rtc ist nicht installiert.');
    const n = nameFor(camera.id, i);
    if (!streams[n]) throw new Error('Diese Kamera hat keinen Videostream für WebRTC.');
    await learnHost(hostHeader);
    if (!proc) await start();
    if (starting) await starting;
    const res = await fetch(`${API}/api/webrtc?src=${encodeURIComponent(n)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/sdp' }, body: offerSdp, signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    if (!res.ok || !/^v=0/.test(text)) throw new Error(`Kamera antwortet nicht (${res.status}${text && !/^v=0/.test(text) ? `: ${text.trim().slice(0, 120)}` : ''})`);
    return text;
  }

  return { available: Boolean(bin), bin, sync, relay, relayFailed, hasStream, webrtc, stop: () => { stopping = true; stop(); }, port: WEBRTC_PORT };
}

module.exports = { createGo2rtc, nameFor, frigateName };
