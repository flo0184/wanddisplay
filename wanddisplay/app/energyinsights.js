'use strict';
/*
 * Energie-Check (ab 1.29.0): Viertelstundenwerte aus dem SolarEdge-Portal sammeln, je Tag auswerten und daraus
 * klare Empfehlungen machen – Auffälligkeiten (Grundlast, Verbrauch für die Temperatur, Lastspitzen) und
 * Vorschläge (sonnige Stunden für Geschirrspüler/Waschmaschine, Wochenvergleich).
 *  - Daten: DASHBOARD_DATA/energy-days.json, je Tag 96 Viertelstunden (W) für PV, Verbrauch, Bezug, Einspeisung.
 *  - Temperatur: Open-Meteo (Tagesmittel der letzten 92 Tage + Vorhersage), Sonnenstunden für morgen.
 *  - Wärmepumpe und Haus hängen am selben Zähler: der Verbrauch wird über die Außentemperatur eingeordnet.
 */
const fs = require('node:fs');
const path = require('node:path');

const KEEP_DAYS = 400, BACKFILL_DAYS = 60;
const WX = (process.env.WEATHER_MOCK || 'https://api.open-meteo.com').replace(/\/+$/, '');

function isoDay(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function addDays(day, n) { const d = new Date(`${day}T12:00:00`); d.setDate(d.getDate() + n); return isoDay(d); }
const sum = (a) => a.reduce((s, v) => s + (v || 0), 0);
const kwh = (a) => (a && a.some((v) => v != null) ? sum(a) * 0.25 / 1000 : null);
const median = (a) => { const b = a.filter((v) => v != null && Number.isFinite(v)).sort((x, y) => x - y); if (!b.length) return null; const m = Math.floor(b.length / 2); return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
const hhmm = (i) => `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`;

function createInsights({ portal, weather: wcfg, dataDir, prices = {}, notify = null, meters = null, log = console.log }) {
  const file = path.join(dataDir || process.env.DASHBOARD_DATA || __dirname, 'energy-days.json');
  const price = { import: Number(prices.import) || 0.22, export: Number(prices.export) || 0.10 };
  let days = {}; // "YYYY-MM-DD" -> { pv, use, imp, exp }
  try { days = JSON.parse(fs.readFileSync(file, 'utf8')).days || {}; } catch { /* erster Start */ }
  let wx = { at: 0, temp: {}, sun: {}, rad: {} }, lastFetch = 0, busy = false, lastError = '', pushed = {};
  try { pushed = JSON.parse(fs.readFileSync(`${file}.push`, 'utf8')); } catch { /* noch nichts */ }
  let cache = null, cacheKey = '';
  // Einzelne Verbraucher mit eigenem Zähler (ab 1.31.1, z. B. Wäschetrockner an einer Eve Energy): die Liste kommt aus dem
  // Energie-Dashboard von Home Assistant (meters() → [{ key, name, energy, power }], Werte über stateOf). Je Tag merken wir
  // den Zählerstand um Mitternacht; heute = jetzt − Stand um 0 Uhr.
  const devFile = `${file.replace(/\.json$/, '')}-devices.json`;
  let dev = { base: {}, first: {} };
  try { dev = { base: {}, first: {}, ...JSON.parse(fs.readFileSync(devFile, 'utf8')) }; } catch { /* erster Start */ }
  function sampleMeters() {
    if (!meters) return;
    let list; try { list = meters.list() || []; } catch { return; }
    const today = isoDay(new Date()); let changed = false;
    for (const m of list) {
      const v = meters.value(m.energy); if (v == null) continue;
      dev.base[today] = dev.base[today] || {};
      if (dev.base[today][m.key] == null) { dev.base[today][m.key] = v; if (!dev.first[m.key]) dev.first[m.key] = Date.now(); changed = true; }
    }
    if (changed) {
      const keys = Object.keys(dev.base).sort(); for (const k of keys.slice(0, Math.max(0, keys.length - 70))) delete dev.base[k];
      try { fs.writeFileSync(devFile, JSON.stringify(dev)); } catch (e) { log(`Energie-Check: Speichern fehlgeschlagen (${e.message})`); }
    }
  }
  setInterval(sampleMeters, 60 * 1000); setTimeout(sampleMeters, 20 * 1000);
  function meterStats() {
    if (!meters) return [];
    let list; try { list = meters.list() || []; } catch { return []; }
    const today = isoDay(new Date()), yday = addDays(today, -1), d0 = new Date(); d0.setHours(0, 5, 0, 0);
    return list.map((m) => {
      const now = meters.value(m.energy), w = m.power ? meters.value(m.power) : null;
      const b0 = dev.base[today] && dev.base[today][m.key], b1 = dev.base[yday] && dev.base[yday][m.key];
      const todayK = now != null && b0 != null ? Math.max(0, now - b0) : null;
      const ydayK = b0 != null && b1 != null ? Math.max(0, b0 - b1) : null;
      let week = 0, wdays = 0;
      for (let n = 1; n <= 7; n++) { const a = dev.base[addDays(today, -n + 1)], b = dev.base[addDays(today, -n)]; if (a && b && a[m.key] != null && b[m.key] != null) { week += a[m.key] - b[m.key]; wdays++; } }
      return { key: m.key, name: m.name, today: r2(todayK), yesterday: r2(ydayK), week: wdays ? r2(week) : null, weekDays: wdays,
        power: w != null ? Math.round(w) : null, running: w != null && w > 30, costToday: todayK != null ? r2(todayK * price.import) : null,
        since: dev.first[m.key] && dev.first[m.key] > d0.getTime() && !b1 ? new Date(dev.first[m.key]).toISOString() : null };
    });
  }

  function save() {
    const keys = Object.keys(days).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - KEEP_DAYS))) delete days[k];
    try { fs.writeFileSync(file, JSON.stringify({ v: 1, days })); } catch (e) { log(`Energie-Check: Speichern fehlgeschlagen (${e.message})`); }
  }

  async function loadWeather() {
    if (!wcfg || Date.now() - wx.at < 3 * 3600 * 1000) return;
    try {
      const q = new URLSearchParams({ latitude: String(wcfg.lat), longitude: String(wcfg.lon), timezone: 'auto', past_days: '92', forecast_days: '3', daily: 'temperature_2m_mean,sunshine_duration,shortwave_radiation_sum' });
      const r = await fetch(`${WX}/v1/forecast?${q}`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`Status ${r.status}`);
      const d = (await r.json()).daily || {};
      const next = { at: Date.now(), temp: {}, sun: {}, rad: {} };
      (d.time || []).forEach((t, i) => { next.temp[t] = d.temperature_2m_mean?.[i] ?? null; next.sun[t] = d.sunshine_duration?.[i] != null ? d.sunshine_duration[i] / 3600 : null; next.rad[t] = d.shortwave_radiation_sum?.[i] ?? null; });
      wx = next;
    } catch (e) { log(`Energie-Check: Wetterverlauf nicht geladen (${e.message})`); wx.at = Date.now() - 2.5 * 3600 * 1000; }
  }

  // Ein fehlender Tag pro Durchlauf (alle 3 min) – so bremst das Portal nicht; gestern zuerst
  async function step() {
    if (busy || !portal || !portal.fetchDay) return;
    busy = true;
    try {
      await loadWeather();
      const today = isoDay(new Date());
      const todo = [];
      for (let n = 1; n <= BACKFILL_DAYS; n++) { const d = addDays(today, -n); if (!days[d] || days[d].partial) todo.push(d); }
      if (!todo.length || Date.now() - lastFetch < 3 * 60 * 1000) return;
      lastFetch = Date.now();
      const d = todo[0];
      const q = await portal.fetchDay(d);
      const filled = q.use.filter((v) => v != null).length;
      days[d] = { ...q, partial: filled < 90 && d === addDays(today, -1) };
      if (!q.use.some((v) => v != null) && !q.pv.some((v) => v != null)) days[d].empty = true;
      save(); cache = null; lastError = '';
    } catch (e) { lastError = e.message; } finally { busy = false; }
  }

  // ---------------------------------------------------------------- Auswertung
  function dayStats(d) {
    const q = days[d]; if (!q || q.empty) return null;
    const use = kwh(q.use); if (use == null) return null;
    const night = q.use.slice(4, 20); // 01:00–05:00
    let peak = null, peakAt = null;
    q.use.forEach((v, i) => { if (v != null && (peak == null || v > peak)) { peak = v; peakAt = i; } });
    const pv = kwh(q.pv) || 0, imp = kwh(q.imp), exp = kwh(q.exp);
    return { date: d, use: r1(use), pv: r1(pv), imp: r1(imp), exp: r1(exp), base: median(night), peak, peakAt: peakAt != null ? hhmm(peakAt) : null,
      self: pv > 0.2 && exp != null ? Math.max(0, Math.min(1, (pv - exp) / pv)) : null, temp: wx.temp[d] ?? null };
  }

  // Verbrauch ~ a + b·Temperatur (Wärmepumpe): kleinste Quadrate über die letzten 30 Tage
  function tempModel(list, key = 'use') {
    const pts = list.filter((s) => s.temp != null && s[key] != null).map((s) => ({ temp: s.temp, use: s[key] }));
    if (pts.length < 10) return null;
    const n = pts.length, mx = sum(pts.map((p) => p.temp)) / n, my = sum(pts.map((p) => p.use)) / n;
    let sxy = 0, sxx = 0; for (const p of pts) { sxy += (p.temp - mx) * (p.use - my); sxx += (p.temp - mx) ** 2; }
    const b = sxx > 0.5 ? sxy / sxx : 0, a = my - b * mx;
    const resid = pts.map((p) => Math.abs(p.use - (a + b * p.temp)));
    return { a, b, mad: median(resid) || 1, n, at: (t) => Math.max(0, a + b * t) };
  }

  function compute() { return { ...computeDays(), devices: meterStats() }; }
  function computeDays() {
    const key = `${Object.keys(days).length}|${wx.at}|${isoDay(new Date())}`;
    if (cache && cacheKey === key) return cache;
    const today = isoDay(new Date()), yday = addDays(today, -1), tomorrow = addDays(today, 1);
    const list = [];
    for (let n = 30; n >= 1; n--) { const s = dayStats(addDays(today, -n)); if (s) list.push(s); }
    const model = tempModel(list.filter((s) => s.date !== yday));
    for (const s of list) s.expected = model && s.temp != null ? r1(model.at(s.temp)) : null;
    const y = list.find((s) => s.date === yday);
    const tips = [];
    const eur = (v) => `${(Math.round(v * 100) / 100).toLocaleString('de-AT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

    // 1. Verbrauch für die Temperatur
    if (y && y.expected != null && y.use - y.expected > Math.max(3, 2.5 * model.mad) && y.use > y.expected * 1.15) {
      const extra = y.use - y.expected;
      tips.push({ level: 'alert', icon: 'flame', title: `Gestern ${Math.round(extra)} kWh mehr als üblich`,
        text: `${nfk(y.use)} kWh bei ${nft(y.temp)} – sonst wären bei dieser Temperatur etwa ${nfk(y.expected)} kWh normal (+${Math.round((y.use / y.expected - 1) * 100)} %, rund ${eur(extra * price.import)}). Lief etwas außer der Reihe (E-Auto, Sauna, Heizstab)? Sonst Wärmepumpe/Warmwasser prüfen.` });
    }
    // 2. Grundlast der Nacht – auf die Temperatur bezogen (die Wärmepumpe läuft bei Kälte auch nachts mehr)
    const baseModel = tempModel(list.filter((s) => s.date !== yday), 'base');
    const prevBase = median(list.filter((s) => s.date !== yday).slice(-14).map((s) => s.base));
    const expBase = baseModel && y && y.temp != null ? baseModel.at(y.temp) : prevBase;
    if (y && y.base != null && expBase != null && y.base > expBase * 1.25 && y.base - expBase > Math.max(150, baseModel ? 2.5 * baseModel.mad : 0)) {
      tips.push({ level: 'alert', icon: 'moon', title: `Grundlast nachts gestiegen: ${Math.round(y.base)} W`,
        text: `Bei dieser Temperatur sonst etwa ${Math.round(expBase)} W zwischen 1 und 5 Uhr. ${Math.round(y.base - expBase)} W mehr rund um die Uhr wären etwa ${eur((y.base - expBase) * 8.76 * price.import)} im Jahr. Ist ein Gerät an geblieben (Heizstab, Pool-Pumpe, Entfeuchter)?` });
    }
    // 3. Lastspitze
    if (y && y.peak != null && y.peak > 8000) {
      tips.push({ level: y.peak > 11000 ? 'alert' : 'info', icon: 'bolt', title: `Lastspitze ${nfk(y.peak / 1000)} kW um ${y.peakAt}`,
        text: `Deine Anschlussleistung ist 8 kW. Liefen da mehrere große Verbraucher gleichzeitig (Wärmepumpe, Backofen, Waschmaschine, E-Auto)? Nacheinander statt gleichzeitig schont das Netz – und spart, falls Leistungsspitzen künftig verrechnet werden.` });
    }
    // 4. Sonne morgen
    const sunT = wx.sun[tomorrow], radT = wx.rad[tomorrow];
    const pvDays = list.filter((s) => wx.rad[s.date] > 0.5 && s.pv > 0);
    const kPerRad = pvDays.length >= 5 ? median(pvDays.map((s) => s.pv / wx.rad[s.date])) : null;
    const pvTomorrow = kPerRad != null && radT != null ? kPerRad * radT : null;
    if (sunT != null && sunT >= 4 && (pvTomorrow == null || pvTomorrow >= 6)) {
      const save = 1.5 * (price.import - price.export);
      tips.push({ level: 'tip', icon: 'sun', title: 'Morgen sonnig – Geräte mittags starten',
        text: `Etwa ${Math.round(sunT)} Sonnenstunden${pvTomorrow != null ? `, rund ${Math.round(pvTomorrow)} kWh PV erwartet` : ''}. ${meterNames().length ? `Geschirrspüler, Waschmaschine und ${meterNames().join(', ')}` : 'Geschirrspüler und Waschmaschine'} zwischen 11 und 14 Uhr laufen lassen – je Waschgang etwa ${eur(save)} günstiger als am Abend.${seasonSnap(tomorrow) ? ' Dazu gilt 10–16 Uhr der günstigere Sommer-Netzpreis (SNAP).' : ''}` });
    }
    // 5. Einspeisung, die man selbst hätte nutzen können
    if (y && y.exp != null && y.exp > 3 && y.self != null && y.self < 0.6) {
      tips.push({ level: 'tip', icon: 'plug', title: `Gestern ${nfk(y.exp)} kWh eingespeist`,
        text: `Nur ${Math.round(y.self * 100)} % der PV selbst genutzt. Selbst verbraucht ist jede kWh etwa ${eur(price.import)} wert, eingespeist bzw. im Solar.Depot nur rund ${eur(price.export)} – große Verbraucher (Pool-Pumpe, E-Auto, Warmwasser) in die Sonnenstunden legen.` });
    }
    // 6. Wochenvergleich (temperaturbereinigt)
    const last7 = list.slice(-7), prev7 = list.slice(-14, -7);
    if (last7.length === 7 && prev7.length === 7) {
      const a = sum(last7.map((s) => s.use)), b = sum(prev7.map((s) => s.use));
      const ta = median(last7.map((s) => s.temp)), tb = median(prev7.map((s) => s.temp));
      const ea = model && ta != null ? model.at(ta) * 7 : null, eb = model && tb != null ? model.at(tb) * 7 : null;
      const adj = ea && eb ? (a / ea) / (b / eb) - 1 : a / b - 1;
      tips.push({ level: 'info', icon: adj <= 0 ? 'trend-down' : 'trend-up', title: `Woche: ${Math.round(a)} kWh (${a >= b ? '+' : '−'}${Math.abs(Math.round((a / b - 1) * 100))} %)`,
        text: `Vorwoche ${Math.round(b)} kWh${ta != null && tb != null ? `, im Schnitt ${nft(ta)} statt ${nft(tb)}` : ''}. Auf die Temperatur bezogen ${Math.abs(Math.round(adj * 100)) < 3 ? 'gleich wie in der Vorwoche' : adj < 0 ? `${Math.abs(Math.round(adj * 100))} % sparsamer` : `${Math.round(adj * 100)} % mehr`}.` });
    }
    const order = { alert: 0, tip: 1, info: 2 };
    tips.sort((p, q) => order[p.level] - order[q.level]);
    cache = { updatedAt: new Date().toISOString(), price, days: list, model: model ? { perDegree: r1(-model.b), n: model.n } : null,
      yesterday: y || null, tips, ready: list.length >= 3, collecting: Object.keys(days).length < BACKFILL_DAYS, problem: lastError };
    cacheKey = key;
    return cache;
  }
  function meterNames() { try { return meters ? (meters.list() || []).map((m) => m.name) : []; } catch { return []; } }
  function nfk(v) { return v == null ? '–' : (Math.round(v * 10) / 10).toLocaleString('de-AT'); }
  function nft(t) { return t == null ? '–' : `${(Math.round(t * 10) / 10).toLocaleString('de-AT')} °C`; }
  function seasonSnap(day) { const m = Number(day.slice(5, 7)); return m >= 4 && m <= 9; }

  // Morgens (7:30) eine Mitteilung, wenn es etwas Wichtiges gibt – höchstens einmal am Tag
  async function maybePush() {
    if (!notify) return;
    const now = new Date(), d = isoDay(now);
    if (pushed[d] || now.getHours() < 7 || (now.getHours() === 7 && now.getMinutes() < 30) || now.getHours() >= 11) return;
    const r = compute();
    if (!days[addDays(d, -1)] || days[addDays(d, -1)].partial) return; // auf gestern warten
    const t = r.tips.find((x) => x.level === 'alert') || r.tips.find((x) => x.level === 'tip' && x.icon === 'sun');
    pushed[d] = t ? t.title : '-';
    try { fs.writeFileSync(`${file}.push`, JSON.stringify(Object.fromEntries(Object.entries(pushed).slice(-14)))); } catch { /* egal */ }
    if (!t) return;
    try { await notify({ title: `Energie-Check: ${t.title}`, message: t.text }); log(`Energie-Check: Mitteilung gesendet (${t.title})`); }
    catch (e) { log(`Energie-Check: Mitteilung fehlgeschlagen (${e.message})`); }
  }

  const timer = setInterval(() => { step().then(maybePush).catch(() => {}); }, 60 * 1000);
  if (timer.unref) timer.unref();
  setTimeout(() => step().catch(() => {}), 20000);

  function top() { const r = compute(); const t = r.tips[0]; return t ? { level: t.level, icon: t.icon, title: t.title } : null; }
  return { compute, top, step };
}

module.exports = { createInsights };
