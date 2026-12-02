'use strict';
/*
 * Kalender für das Wanddisplay.
 * Lädt Kalender-Links im iCalendar-Format (z. B. ein freigegebener iCloud-Kalender,
 * webcal://p…-caldav.icloud.com/published/…), löst Wiederholungen und Zeitzonen auf
 * und liefert die Termine der nächsten Tage.
 */

const DEFAULT_TZ = 'Europe/Vienna';
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map(); // url -> { at, text }

// ---------------------------------------------------------------- Zeitzonen
function validTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

// Versatz einer Zeitzone zu einem Zeitpunkt in Millisekunden
function tzOffset(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms));
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// Wanduhrzeit (als UTC-Zahl kodiert) in einer Zeitzone -> echter Zeitpunkt
function wallToInstant(wallMs, tz) {
  let guess = wallMs - tzOffset(wallMs, tz);
  const off2 = tzOffset(guess, tz);
  guess = wallMs - off2;
  return guess;
}

// ---------------------------------------------------------------- ICS lesen
function unfold(text) {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}

function parseLine(line) {
  const colon = line.indexOf(':');
  if (colon < 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);
  const [name, ...paramParts] = head.split(';');
  const params = {};
  for (const p of paramParts) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: name.toUpperCase(), params, value };
}

function unescapeText(s) {
  return s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1').trim();
}

// Datum/Zeit-Wert -> { wall (UTC-kodierte Wanduhrzeit), tz, allDay, utc }
function parseDate(value, params, fallbackTz) {
  const v = value.trim();
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/);
  if (!m) return null;
  const [, y, mo, d, h, mi, s, z] = m;
  const allDay = params.VALUE === 'DATE' || h === undefined;
  const wall = Date.UTC(+y, +mo - 1, +d, +(h || 0), +(mi || 0), +(s || 0));
  if (allDay) return { wall, allDay: true, tz: fallbackTz };
  if (z) return { wall, allDay: false, tz: 'UTC', utc: true };
  const tz = params.TZID && validTz(params.TZID) ? params.TZID : fallbackTz;
  return { wall, allDay: false, tz };
}

function parseDuration(v) {
  const m = v.match(/^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return 0;
  const [, sign, w, d, h, mi, s] = m;
  const ms = ((+(w || 0) * 7 + +(d || 0)) * 86400 + +(h || 0) * 3600 + +(mi || 0) * 60 + +(s || 0)) * 1000;
  return sign === '-' ? -ms : ms;
}

function parseIcs(text, fallbackTz) {
  const events = [];
  let cur = null;
  let calName = '';
  for (const line of unfold(text)) {
    if (line === 'BEGIN:VEVENT') { cur = { exdates: [] }; continue; }
    if (line === 'END:VEVENT') { if (cur && cur.start) events.push(cur); cur = null; continue; }
    const p = parseLine(line);
    if (!p) continue;
    if (!cur) { if (p.name === 'X-WR-CALNAME') calName = unescapeText(p.value); continue; }
    switch (p.name) {
      case 'UID': cur.uid = p.value.trim(); break;
      case 'SUMMARY': cur.title = unescapeText(p.value); break;
      case 'LOCATION': cur.location = unescapeText(p.value); break;
      case 'STATUS': cur.status = p.value.trim().toUpperCase(); break;
      case 'DTSTART': cur.start = parseDate(p.value, p.params, fallbackTz); break;
      case 'DTEND': cur.end = parseDate(p.value, p.params, fallbackTz); break;
      case 'DURATION': cur.duration = parseDuration(p.value.trim()); break;
      case 'RRULE': cur.rrule = Object.fromEntries(p.value.trim().split(';').map((kv) => kv.split('='))); break;
      case 'EXDATE':
        for (const part of p.value.split(',')) {
          const d = parseDate(part, p.params, fallbackTz);
          if (d) cur.exdates.push(d);
        }
        break;
      case 'RECURRENCE-ID': cur.recurrenceId = parseDate(p.value, p.params, fallbackTz); break;
    }
  }
  return { calName, events };
}

// ---------------------------------------------------------------- Wiederholungen
const DAY = 86400000;
const WD = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function instantOf(d) {
  if (d.allDay) return wallToInstant(d.wall, d.tz);
  return d.utc ? d.wall : wallToInstant(d.wall, d.tz);
}

function addMonths(wall, n) {
  const t = new Date(wall);
  return Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + n, 1, t.getUTCHours(), t.getUTCMinutes(), t.getUTCSeconds());
}

function daysInMonth(y, m) { return new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); }

// liefert Wanduhr-Startzeiten (UTC-kodiert) aller Vorkommen bis windowEndWall
function expand(ev, windowEndWall) {
  const start = ev.start.wall;
  const r = ev.rrule;
  if (!r) return [start];
  const freq = r.FREQ;
  const interval = Math.max(1, Number(r.INTERVAL) || 1);
  const count = r.COUNT ? Number(r.COUNT) : Infinity;
  let until = Infinity;
  if (r.UNTIL) {
    const u = parseDate(r.UNTIL, {}, ev.start.tz);
    if (u) until = u.utc && !ev.start.utc ? u.wall + tzOffset(u.wall, ev.start.tz) : u.wall + (u.allDay ? DAY - 1 : 0);
  }
  const limit = Math.min(windowEndWall, until);
  const tod = start % DAY;
  const out = [];
  const push = (w) => { if (w >= start && w <= limit && out.length < count) out.push(w); };
  const s = new Date(start);

  if (freq === 'DAILY') {
    for (let w = start; w <= limit && out.length < count; w += interval * DAY) push(w);
  } else if (freq === 'WEEKLY') {
    const days = r.BYDAY ? r.BYDAY.split(',').map((x) => WD[x.slice(-2)]).filter((x) => x !== undefined) : [s.getUTCDay()];
    // Wochenbeginn Montag
    const weekStart = start - tod - ((s.getUTCDay() + 6) % 7) * DAY;
    for (let wk = weekStart; wk <= limit && out.length < count; wk += interval * 7 * DAY) {
      const occ = days.map((d) => wk + ((d + 6) % 7) * DAY + tod).sort((a, b) => a - b);
      for (const w of occ) push(w);
    }
  } else if (freq === 'MONTHLY') {
    const byday = r.BYDAY ? r.BYDAY.match(/^([+-]?\d)?(MO|TU|WE|TH|FR|SA|SU)$/) : null;
    const monthDay = r.BYMONTHDAY ? Number(r.BYMONTHDAY) : s.getUTCDate();
    for (let i = 0; out.length < count; i += interval) {
      const base = addMonths(start - tod, i);
      if (base > limit) break;
      const b = new Date(base);
      const y = b.getUTCFullYear(), m = b.getUTCMonth(), dim = daysInMonth(y, m);
      let day;
      if (byday) {
        const n = Number(byday[1] || 1), wd = WD[byday[2]];
        if (n > 0) {
          const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
          day = 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
        } else {
          const last = new Date(Date.UTC(y, m, dim)).getUTCDay();
          day = dim - ((last - wd + 7) % 7) + (n + 1) * 7;
        }
      } else {
        day = monthDay > 0 ? monthDay : dim + monthDay + 1;
      }
      if (day >= 1 && day <= dim) push(Date.UTC(y, m, day) + tod);
    }
  } else if (freq === 'YEARLY') {
    for (let i = 0; out.length < count; i += interval) {
      const y = s.getUTCFullYear() + i;
      const w = Date.UTC(y, s.getUTCMonth(), s.getUTCDate()) + tod;
      if (w > limit) break;
      if (new Date(w).getUTCMonth() === s.getUTCMonth()) push(w);
    }
  } else {
    return [start];
  }
  return out;
}

// ---------------------------------------------------------------- Abruf
async function fetchIcs(url) {
  const httpsUrl = url.replace(/^webcals?:\/\//i, 'https://');
  const hit = cache.get(httpsUrl);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.text;
  const res = await fetch(httpsUrl, { signal: AbortSignal.timeout(15000), headers: { Accept: 'text/calendar' } });
  if (!res.ok) throw new Error(`Kalender antwortet mit Status ${res.status}`);
  const text = await res.text();
  if (!text.includes('BEGIN:VCALENDAR')) throw new Error('Der Link liefert keinen Kalender.');
  cache.set(httpsUrl, { at: Date.now(), text });
  return text;
}

function eventsFromIcs(text, { name, color, tz = DEFAULT_TZ, from, to }) {
  const { calName, events } = parseIcs(text, tz);
  const label = name || calName || 'Kalender';
  const overrides = new Map(); // uid -> Set(instant)
  for (const ev of events) {
    if (ev.recurrenceId && ev.uid) {
      if (!overrides.has(ev.uid)) overrides.set(ev.uid, new Set());
      overrides.get(ev.uid).add(instantOf(ev.recurrenceId));
    }
  }
  const out = [];
  for (const ev of events) {
    if (ev.status === 'CANCELLED') continue;
    const length = ev.end
      ? instantOf(ev.end) - instantOf(ev.start)
      : ev.duration || (ev.start.allDay ? DAY : 0);
    const excluded = new Set(ev.exdates.map(instantOf));
    const skip = ev.recurrenceId ? new Set() : (overrides.get(ev.uid) || new Set());
    // Wanduhr-Fenster großzügig, danach exakt filtern
    const windowEndWall = to + 2 * DAY;
    for (const wall of expand(ev, windowEndWall)) {
      const start = ev.start.allDay ? wallToInstant(wall, tz) : (ev.start.utc ? wall : wallToInstant(wall, ev.start.tz));
      if (excluded.has(start) || skip.has(start)) continue;
      const end = start + Math.max(0, length);
      if (end <= from || start >= to) continue;
      out.push({
        title: ev.title || '(ohne Titel)',
        location: ev.location || '',
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        allDay: ev.start.allDay,
        calendar: label,
        color: color || null,
      });
    }
  }
  return out;
}

async function loadCalendars(calendars, { days = 14, tz = DEFAULT_TZ, from: fromMs, to: toMs } = {}) {
  const now = Date.now();
  // ab heute 0 Uhr (lokal), oder ein ausdrücklich angefragter Zeitraum (Monatsansicht)
  const todayWall = Math.floor((now + tzOffset(now, tz)) / DAY) * DAY;
  const from = Number.isFinite(fromMs) ? fromMs : wallToInstant(todayWall, tz);
  const to = Number.isFinite(toMs) ? toMs : from + days * DAY;
  const results = await Promise.allSettled(calendars.map(async (c) => {
    const text = await fetchIcs(c.url);
    return eventsFromIcs(text, { ...c, tz, from, to });
  }));
  const events = [];
  const errors = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') events.push(...r.value);
    else errors.push(`${calendars[i].name || 'Kalender'}: ${r.reason.message}`);
  });
  events.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : (b.allDay - a.allDay)));
  return { events, errors };
}

module.exports = { loadCalendars, eventsFromIcs, parseIcs, wallToInstant, tzOffset };
