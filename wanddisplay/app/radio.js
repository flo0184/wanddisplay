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

module.exports = { search, resolve };
