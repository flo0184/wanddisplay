// SolarEdge über das Monitoring-Portal (monitoring.solaredge.com) – mit dem normalen Portal-Login, ohne API-Schlüssel.
// Inoffiziell: nutzt dieselben Abfragen wie die SolarEdge-Webseite (Anmeldung per OAuth2/PKCE wie im Browser).
// Liefert dieselben Werte wie solar.js (Modbus), damit der Energie-Tab unverändert funktioniert.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MOCK = (process.env.SOLARPORTAL_MOCK || '').replace(/\/+$/, '');
const LOGIN = MOCK || 'https://login.solaredge.com';
const MON = MOCK || 'https://monitoring.solaredge.com';
const CLIENT_ID = 'ugfnsujd3384sshcjehaphlh3'; // öffentliche Kennung der SolarEdge-Webseite, kein Geheimnis
const REDIRECT = 'https://monitoring.solaredge.com/mfe/auth/callback';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const okHost = (u) => { try { const h = new URL(u).hostname; return MOCK ? true : h === 'solaredge.com' || h.endsWith('.solaredge.com'); } catch { return false; } };

class PortalError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// ---------------------------------------------------------------- kleiner Cookie-Speicher
function cookieJar() {
  const list = []; // { name, value, domain }
  return {
    store(url, setCookies) {
      const host = new URL(url).hostname;
      for (const sc of setCookies || []) {
        const [pair, ...attrs] = sc.split(';');
        const i = pair.indexOf('=');
        if (i < 1) continue;
        const name = pair.slice(0, i).trim(), value = pair.slice(i + 1).trim();
        const dom = attrs.map((a) => a.trim()).find((a) => /^domain=/i.test(a));
        const domain = dom ? dom.slice(7).replace(/^\./, '').toLowerCase() : host;
        const k = list.findIndex((c) => c.name === name && c.domain === domain);
        if (k >= 0) list.splice(k, 1);
        if (value && !/max-age=0|expires=thu, 01 jan 1970/i.test(sc)) list.push({ name, value, domain });
      }
    },
    header(url) {
      const host = new URL(url).hostname;
      return list.filter((c) => host === c.domain || host.endsWith(`.${c.domain}`)).map((c) => `${c.name}=${c.value}`).join('; ');
    },
    get(name) { const c = list.find((x) => x.name === name); return c ? c.value : null; },
    clear() { list.length = 0; },
  };
}
const setCookies = (res) => (typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : (res.headers.get('set-cookie') || '').split(/,(?=[^;]+=)/));

function createSolarPortal(cfg = {}, { stateFile = path.join(process.env.DASHBOARD_DATA || __dirname, 'solar-state.json') } = {}) {
  const jar = cookieJar();
  let auth = null; // { headers, at }
  const interval = Math.max(15, Number(cfg.interval) || 30) * 1000;
  let components = null, componentsAt = 0;
  let live = null, flow = null, liveAt = 0;
  let chart = null, totals = null, chartAt = 0;
  let lastError = null, lastAttempt = 0, backoffUntil = 0;
  let busy = null;

  // Anfrage mit Cookies; Weiterleitungen selbst verfolgen, um den Anmelde-Code abzufangen
  async function go(url, { method = 'GET', headers = {}, body } = {}) {
    let u = url;
    for (let hop = 0; hop < 12; hop++) {
      let res;
      try {
        res = await fetch(u, { method, body, redirect: 'manual', headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.8', ...headers, Cookie: jar.header(u) }, signal: AbortSignal.timeout(15000) });
      } catch (err) {
        throw new PortalError(`SolarEdge-Portal nicht erreichbar (${err.cause?.code || (err.name === 'TimeoutError' ? 'Zeitüberschreitung' : 'keine Antwort')}).`);
      }
      jar.store(u, setCookies(res));
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        const next = new URL(res.headers.get('location'), u).toString();
        const p = new URL(next);
        if (/callback/.test(p.pathname) && (p.searchParams.get('code') || p.searchParams.get('error'))) {
          if (p.searchParams.get('error')) throw new PortalError(`Anmeldung abgelehnt (${p.searchParams.get('error_description') || p.searchParams.get('error')}).`);
          return { code: p.searchParams.get('code') };
        }
        if (!okHost(next)) throw new PortalError('Unerwartete Weiterleitung beim Anmelden – abgebrochen.');
        if (res.status !== 307 && res.status !== 308) { method = 'GET'; body = undefined; delete headers['Content-Type']; }
        u = next;
        continue;
      }
      return { res, url: u };
    }
    throw new PortalError('Zu viele Weiterleitungen beim Anmelden.');
  }

  async function login() {
    if (!cfg.username || !cfg.password || !cfg.siteId) throw new PortalError('Für das SolarEdge-Portal fehlen E-Mail, Passwort oder Anlagen-ID.');
    jar.clear();
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const authUrl = `${LOGIN}/oauth2/authorize?client_id=${CLIENT_ID}&response_type=code&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${challenge}&code_challenge_method=S256`;
    let r = await go(authUrl);
    let code = r.code;
    if (!code) {
      // Anmeldeformular ausfüllen (alle versteckten Felder übernehmen)
      const html = await r.res.text();
      const fm = html.match(/<form[^>]+action=["']([^"']+)["']/i);
      const action = fm ? new URL(fm[1].replace(/&amp;/g, '&'), r.url).toString() : r.url;
      if (!okHost(action)) throw new PortalError('Das Anmeldeformular zeigt auf eine fremde Adresse – abgebrochen.');
      const fEnd = fm ? html.toLowerCase().indexOf('</form>', fm.index) : -1;
      const formHtml = fm ? html.slice(fm.index, fEnd === -1 ? html.length : fEnd + 7) : html;
      const data = new URLSearchParams();
      for (const m of formHtml.matchAll(/<input[^>]+>/gi)) {
        const n = m[0].match(/name=["']([^"']+)["']/i);
        const v = m[0].match(/value=["']([^"']*)["']/i);
        if (n) data.set(n[1].replace(/&amp;/g, '&'), v ? v[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"') : '');
      }
      data.set('username', cfg.username);
      data.set('password', cfg.password);
      r = await go(action, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: data.toString() });
      code = r.code;
      if (!code) {
        const t = r.res ? await r.res.text().catch(() => '') : '';
        if (/captcha|recaptcha|hcaptcha/i.test(t)) throw new PortalError('SolarEdge verlangt beim Anmelden ein Captcha – der Portal-Weg geht so leider nicht.');
        if (/(otp|one-time|verification code|bestätigungscode|mfa)/i.test(t)) throw new PortalError('Für dein Konto ist eine Zwei-Faktor-Anmeldung aktiv – der Portal-Weg geht so leider nicht.');
        throw new PortalError('Anmeldung im SolarEdge-Portal fehlgeschlagen – E-Mail oder Passwort stimmen nicht.', 401);
      }
    }
    // Code gegen Token tauschen und die Portal-Sitzung eröffnen
    let res;
    try {
      res = await fetch(`${LOGIN}/oauth2/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA, Cookie: jar.header(`${LOGIN}/`) },
        body: new URLSearchParams({ grant_type: 'authorization_code', client_id: CLIENT_ID, redirect_uri: REDIRECT, code, code_verifier: verifier }).toString(), signal: AbortSignal.timeout(15000) });
    } catch { throw new PortalError('SolarEdge-Anmeldung nicht erreichbar.'); }
    if (!res.ok) throw new PortalError(`SolarEdge-Anmeldung: Token-Tausch fehlgeschlagen (${res.status}).`);
    const tokens = await res.json();
    const headers = { Authorization: `Bearer ${tokens.access_token}` };
    const ex = await go(`${MON}/services/auth/token?legacy=false`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(tokens) });
    if (!ex.res || !ex.res.ok) throw new PortalError(`SolarEdge-Portal: Sitzung konnte nicht eröffnet werden (${ex.res ? ex.res.status : '?'}).`);
    auth = { headers, at: Date.now() };
  }

  async function getJson(p, retry = true) {
    if (!auth || Date.now() - auth.at > 50 * 60 * 1000) await login();
    const csrf = jar.get('CSRF-TOKEN');
    const { res } = await go(`${MON}${p}`, { headers: { ...auth.headers, Accept: 'application/json', ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}) } });
    if ((res.status === 401 || res.status === 403) && retry) { auth = null; return getJson(p, false); }
    if (res.status === 429) { backoffUntil = Date.now() + 10 * 60 * 1000; throw new PortalError('Das SolarEdge-Portal bremst gerade die Abfragen.', 429); }
    if (!res.ok) throw new PortalError(`SolarEdge-Portal antwortet mit ${res.status} (${p.split('?')[0]}).`, res.status);
    return res.json();
  }

  const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const types = () => ['production', 'consumption', 'import', 'export', `production-distribution-${components && components.hasStorage ? 'with' : 'without'}-storage`, `consumption-distribution-${components && components.hasStorage ? 'with' : 'without'}-storage`].map((t) => `measurement-types=${t}`).join('&');

  async function refreshNow(force) {
    lastAttempt = Date.now();
    const id = encodeURIComponent(cfg.siteId);
    try {
      if (!components || Date.now() - componentsAt > 6 * 3600 * 1000) { components = await getJson(`/services/dashboard/site-details/${id}/components`); componentsAt = Date.now(); }
      live = await getJson(`/services/dashboard/live-power/sites/${id}`);
      flow = await getJson(`/services/dashboard/power-flow/v2/sites/${id}`);
      liveAt = Date.now();
      if (force || !chart || Date.now() - chartAt > 5 * 60 * 1000) {
        const d = today();
        chart = await getJson(`/services/dashboard/power/sites/${id}?chart-time-unit=quarter-hours&start-date=${d}&end-date=${d}&${types()}`);
        totals = await getJson(`/services/dashboard/energy/sites/${id}?chart-time-unit=days&start-date=${d}&end-date=${d}&${types()}`);
        chartAt = Date.now();
        try { fs.writeFileSync(stateFile, JSON.stringify({ portal: true, day: d, chart, totals, at: chartAt })); } catch { /* egal */ }
      }
      lastError = null;
    } catch (err) {
      lastError = err.message;
    }
  }
  // letzte Werte nach einem Neustart
  try {
    const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (s.portal && s.day === today()) { chart = s.chart; totals = s.totals; chartAt = 0; }
  } catch { /* erster Start */ }

  function poll() {
    if (busy || Date.now() < backoffUntil) return;
    if (Date.now() - lastAttempt < (lastError ? Math.max(interval, 120000) : interval)) return;
    busy = refreshNow().finally(() => { busy = null; });
  }

  // ---------------------------------------------------------------- Werte aufbereiten
  const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
  // Teil des Energieflusses suchen (Feldnamen je nach Anlage etwas unterschiedlich)
  function leg(re) {
    if (!flow || typeof flow !== 'object') return null;
    for (const [k, v] of Object.entries(flow)) if (re.test(k) && v && typeof v === 'object' && !Array.isArray(v)) return v;
    return null;
  }
  const kw = (o) => (o && num(o.currentPower) != null ? num(o.currentPower) * 1000 : null);
  function connections() {
    const c = flow && (flow.connections || flow.flows);
    return Array.isArray(c) ? c.map((x) => [String(x.from || '').toLowerCase(), String(x.to || '').toLowerCase()]) : [];
  }

  function snapshot() {
    poll();
    const ms = (chart && Array.isArray(chart.measurements) ? chart.measurements : []).filter((m) => m && m.measurementTime);
    const hist = ms.map((m) => ({ t: Date.parse(m.measurementTime), pv: num(m.production), house: num(m.consumption) })).filter((p) => p.t && (p.pv != null || p.house != null)).map((p) => ({ ...p, pv: p.pv || 0 }));
    const lastSlot = [...ms].reverse().find((m) => m.production != null || m.consumption != null);
    const metered = components ? Boolean(components.hasConsumptionAndGrid) : hist.some((p) => p.house != null);

    const pv = live ? num(live.currentAcPower) : lastSlot ? num(lastSlot.production) : null;
    const solarLeg = leg(/solar|production|pv/i);
    let house = kw(leg(/consum|load|home|house|building/i));
    if (house == null && metered && lastSlot) house = num(lastSlot.consumption);
    // Batterie
    const st = leg(/storage|battery/i);
    let battery = null;
    let soc = st ? num(st.chargeLevel != null ? st.chargeLevel : st.soc) : null;
    if (soc == null) { const withLevel = [...ms].reverse().find((m) => m.storageLevel != null); if (withLevel) soc = num(withLevel.storageLevel); }
    if (st || soc != null) {
      let p = kw(st) || 0;
      const s = String((st && st.status) || '').toLowerCase();
      const con = connections();
      const discharging = /discharg/.test(s) || con.some(([f]) => /storage|battery/.test(f));
      if (discharging) p = -Math.abs(p); else p = Math.abs(p);
      battery = { soc: soc != null ? Math.max(0, Math.min(100, soc)) : null, power: p };
    }
    // Netz: aus dem Energiefluss oder als Bilanz
    let gridExport = null, gridImport = null;
    if (metered && pv != null && house != null) {
      const g = leg(/grid/i);
      const gw = kw(g);
      const con = connections();
      const s = String((g && g.status) || '').toLowerCase();
      let exporting = con.length ? con.some(([, t]) => /grid/.test(t)) : /export|feed/.test(s) ? true : /import|consum/.test(s) ? false : null;
      const balance = pv - house - (battery ? battery.power : 0);
      if (exporting == null) exporting = balance > 0;
      const amount = gw != null ? gw : Math.abs(balance);
      gridExport = exporting ? amount : 0;
      gridImport = exporting ? 0 : amount;
    }
    const sum = (totals && totals.summary) || {};
    const t = {
      production: num(sum.production), consumption: metered ? num(sum.consumption) : null,
      exported: metered ? num(sum.export) : null, imported: metered ? num(sum.import) : null,
      selfUse: num(sum.selfConsumptionRatio) != null ? num(sum.selfConsumptionRatio) / 100 : null,
      autarky: num(sum.selfSufficiencyRatio) != null ? num(sum.selfSufficiencyRatio) / 100 : null,
    };
    const communicating = flow ? flow.isCommunicating !== false : true;
    const producing = solarLeg ? solarLeg.isProducing !== false && (pv || 0) > 0 : (pv || 0) > 0;
    const stale = !liveAt || Date.now() - liveAt > Math.max(interval * 6, 10 * 60 * 1000);
    return {
      source: 'portal',
      pv, house: metered ? house : null, gridExport, gridImport, battery,
      status: !communicating ? 'offline' : producing ? 'producing' : 'sleeping',
      temperature: null, lifetime: null, today: t,
      meter: metered, hasBattery: Boolean(battery), hist,
      updatedAt: liveAt ? new Date(liveAt).toISOString() : null,
      stale, problem: stale || lastError ? lastError || 'Noch keine Werte vom SolarEdge-Portal.' : '',
    };
  }

  // Für das Einrichtungsskript: einmal alles holen, Rohdaten zur Kontrolle zurückgeben
  async function probe() {
    await login();
    await refreshNow(true);
    if (lastError) throw new PortalError(lastError);
    return { snapshot: snapshot(), raw: { components, live, flow } };
  }

  // Viertelstundenwerte eines ganzen Tages (für den Energie-Check, ab 1.29.0): Leistung in W je Viertelstunde
  async function fetchDay(day) {
    if (Date.now() < backoffUntil) throw new PortalError('Das SolarEdge-Portal bremst gerade die Abfragen.', 429);
    const id = encodeURIComponent(cfg.siteId);
    if (!components) { components = await getJson(`/services/dashboard/site-details/${id}/components`); componentsAt = Date.now(); }
    const j = await getJson(`/services/dashboard/power/sites/${id}?chart-time-unit=quarter-hours&start-date=${day}&end-date=${day}&${types()}`);
    const out = { pv: new Array(96).fill(null), use: new Array(96).fill(null), imp: new Array(96).fill(null), exp: new Array(96).fill(null) };
    for (const m of (j && Array.isArray(j.measurements) ? j.measurements : [])) {
      let t = m && m.measurementTime ? String(m.measurementTime) : '';
      if (/(Z|[+-]\d\d:?\d\d)$/.test(t)) { // mit Zeitzone: in Ortszeit umrechnen
        const d = new Date(t); if (Number.isNaN(d.getTime())) continue;
        const p = Object.fromEntries(new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map((x) => [x.type, x.value]));
        t = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
      }
      const hm = /T(\d\d):(\d\d)/.exec(t); if (!hm || !t.startsWith(day)) continue;
      const i = Number(hm[1]) * 4 + Math.floor(Number(hm[2]) / 15); if (i < 0 || i > 95) continue;
      out.pv[i] = num(m.production); out.use[i] = num(m.consumption); out.imp[i] = num(m.import); out.exp[i] = num(m.export);
    }
    return out;
  }

  return { snapshot, probe, fetchDay };
}

module.exports = { createSolarPortal, PortalError };
