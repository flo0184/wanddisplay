// Radiosender suchen über radio-browser.info (freies Verzeichnis, über 30.000 Sender, ohne Anmeldung).
// Abgespielt wird über Home Assistant auf Sonos & Co.
'use strict';

const SERVERS = (process.env.RADIO_MOCK ? [process.env.RADIO_MOCK] : ['https://de1.api.radio-browser.info', 'https://de2.api.radio-browser.info', 'https://fi1.api.radio-browser.info'])
  .map((u) => u.replace(/\/+$/, ''));
const UA = 'Wanddisplay/1.1 (Home-Assistant-Add-on)';
// Sonos spielt diese Formate als Radiostream zuverlässig ab
const OK_CODECS = /^(mp3|aac|aac\+|he-aac|ogg|flac)$/i;

let good = 0; // zuletzt funktionierender Server
const cache = new Map(); // Anfrage -> { at, list }

async function get(path) {
  let last = null;
  for (let k = 0; k < SERVERS.length; k++) {
    const i = (good + k) % SERVERS.length;
    try {
      const res = await fetch(`${SERVERS[i]}${path}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`Status ${res.status}`);
      good = i;
      return await res.json();
    } catch (err) { last = err; }
  }
  throw new Error(`Radioverzeichnis nicht erreichbar (${last ? last.message : 'keine Antwort'}).`);
}

const norm = (x) => ({
  id: x.stationuuid, name: String(x.name || '').trim(), url: x.url_resolved || x.url, favicon: /^https?:\/\//.test(x.favicon || '') ? x.favicon : '',
  country: x.countrycode || '', codec: x.codec || '', bitrate: Number(x.bitrate) || 0, tags: String(x.tags || '').split(',').filter(Boolean).slice(0, 3),
});

// q leer → beliebteste Sender aus Österreich
async function search(q, country = 'AT') {
  q = String(q || '').trim().slice(0, 60);
  const key = `${q}|${country}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.list;
  const p = new URLSearchParams({ limit: '60', hidebroken: 'true', order: 'clickcount', reverse: 'true' });
  if (q) p.set('name', q); else p.set('countrycode', country);
  const raw = await get(`/json/stations/search?${p}`);
  const seen = new Set();
  const list = (Array.isArray(raw) ? raw : []).map(norm)
    .filter((x) => x.url && x.name && (!x.codec || OK_CODECS.test(x.codec)))
    .filter((x) => { const k = x.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, 40);
  cache.set(key, { at: Date.now(), list });
  if (cache.size > 100) cache.delete(cache.keys().next().value);
  return list;
}

// beim Abspielen: aktuelle Stream-Adresse holen (zählt zugleich den Klick, so bleibt das Verzeichnis aktuell)
async function resolve(uuid, fallbackUrl) {
  if (!/^[\w-]{8,64}$/.test(String(uuid || ''))) return fallbackUrl;
  try {
    const j = await get(`/json/url/${encodeURIComponent(uuid)}`);
    return (j && (j.url_resolved || j.url)) || fallbackUrl; // direkte Stream-Adresse statt Playlist (.m3u/.pls)
  } catch { return fallbackUrl; }
}

// Senderlogo für das, was gerade läuft (Sonos liefert bei Livestreams wie Ö3 kein Cover):
// erst über die Stream-Adresse suchen, dann über den Namen („ORF Hitradio OE3“ → „Hitradio Ö3“). Ergebnis wird gemerkt.
const logoCache = new Map(); // Schlüssel -> { at, url }
const imgCache = new Map(); // Logo-Adresse -> { at, type, buf }
const umlaut = (x) => String(x).replace(/OE(?=\d|\b)/g, 'Ö').replace(/AE(?=\d|\b)/g, 'Ä').replace(/UE(?=\d|\b)/g, 'Ü');
async function findLogo(name, stream) {
  if (/^https?:\/\//i.test(stream)) {
    const bare = stream.replace(/^https?:\/\//i, '');
    for (const u of [`http://${bare}`, `https://${bare}`]) {
      const r = await get(`/json/stations/byurl?url=${encodeURIComponent(u)}`).catch(() => []);
      const hit = (Array.isArray(r) ? r : []).map(norm).find((x) => x.favicon);
      if (hit) return hit.favicon;
    }
  }
  const words = umlaut(String(name || '').replace(/\s*\([^)]*\)\s*$/, '')).split(/\s+/).filter(Boolean);
  const tries = [];
  for (let i = 0; i < words.length && tries.length < 3; i++) { const q = words.slice(i).join(' '); if (q.length >= 2) tries.push(q); }
  for (const q of tries) {
    const p = new URLSearchParams({ name: q, limit: '10', hidebroken: 'true', order: 'clickcount', reverse: 'true' });
    const r = await get(`/json/stations/search?${p}`).catch(() => []);
    const hit = (Array.isArray(r) ? r : []).map(norm).find((x) => x.favicon);
    if (hit) return hit.favicon;
  }
  return '';
}
async function logo(name, stream) {
  name = String(name || '').slice(0, 80); stream = String(stream || '').slice(0, 300);
  const key = `${name}|${stream}`;
  let hit = logoCache.get(key);
  if (!hit || Date.now() - hit.at > (hit.url ? 7 * 864e5 : 6 * 36e5)) {
    hit = { at: Date.now(), url: await findLogo(name, stream).catch(() => '') };
    logoCache.set(key, hit);
    if (logoCache.size > 200) logoCache.delete(logoCache.keys().next().value);
  }
  if (!hit.url) return null;
  const img = imgCache.get(hit.url);
  if (img && Date.now() - img.at < 7 * 864e5) return img;
  try {
    const res = await fetch(hit.url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    const type = String(res.headers.get('content-type') || '').split(';')[0];
    if (!res.ok || !/^image\//.test(type)) throw new Error('kein Bild');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 600 * 1024) throw new Error('zu groß');
    const out = { at: Date.now(), type, buf };
    imgCache.set(hit.url, out);
    if (imgCache.size > 40) imgCache.delete(imgCache.keys().next().value);
    return out;
  } catch { hit.url = ''; return null; }
}

module.exports = { search, resolve, logo };
