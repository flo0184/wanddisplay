// Wetterbericht über Open-Meteo (kostenlos, ohne Schlüssel): aktuelles Wetter, UV-Index, Vorhersage für 7 Tage.
'use strict';

const BASE = (process.env.WEATHER_MOCK || 'https://api.open-meteo.com').replace(/\/+$/, '');

function createWeather(cfg = {}) {
  const lat = Number(cfg.lat), lon = Number(cfg.lon);
  const every = Math.max(10, Number(cfg.interval) || 15) * 60 * 1000;
  let snap = null; // letzte gültige Antwort, aufbereitet
  let at = 0, lastTry = 0, lastError = '', busy = null;

  async function load() {
    lastTry = Date.now();
    const q = new URLSearchParams({
      latitude: String(lat), longitude: String(lon), timezone: 'auto', forecast_days: '7',
      current: 'temperature_2m,apparent_temperature,weather_code,is_day,uv_index,wind_speed_10m,relative_humidity_2m',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min,uv_index_max,precipitation_probability_max,sunrise,sunset',
    });
    try {
      const res = await fetch(`${BASE}/v1/forecast?${q}`, { signal: AbortSignal.timeout(12000) });
      if (!res.ok) throw new Error(`Wetterdienst antwortet mit Status ${res.status}`);
      const j = await res.json();
      const c = j.current || {}, d = j.daily || {};
      const days = (d.time || []).map((date, i) => ({
        date,
        code: d.weather_code?.[i] ?? null,
        max: d.temperature_2m_max?.[i] ?? null,
        min: d.temperature_2m_min?.[i] ?? null,
        uv: d.uv_index_max?.[i] ?? null,
        rain: d.precipitation_probability_max?.[i] ?? null,
        sunrise: d.sunrise?.[i] || null,
        sunset: d.sunset?.[i] || null,
      }));
      snap = {
        name: cfg.name || '',
        now: {
          temp: c.temperature_2m ?? null, feels: c.apparent_temperature ?? null, code: c.weather_code ?? null,
          day: c.is_day !== 0, uv: c.uv_index ?? null, wind: c.wind_speed_10m ?? null, humidity: c.relative_humidity_2m ?? null,
        },
        days,
      };
      at = Date.now();
      lastError = '';
    } catch (err) {
      lastError = err.name === 'TimeoutError' ? 'Wetterdienst nicht erreichbar (Zeitüberschreitung)' : err.cause?.code ? `Wetterdienst nicht erreichbar (${err.cause.code})` : err.message;
    }
  }
  function poll() {
    if (busy) return;
    const wait = lastError ? Math.min(every, 5 * 60 * 1000) : every;
    if (Date.now() - lastTry < wait) return;
    busy = load().finally(() => { busy = null; });
  }
  function snapshot() {
    poll();
    if (!snap) return lastError ? { problem: lastError, days: [], now: null, name: cfg.name || '' } : null;
    return { ...snap, updatedAt: new Date(at).toISOString(), stale: Date.now() - at > every * 4, problem: lastError };
  }
  async function probe() { await load(); if (lastError) throw new Error(lastError); return snapshot(); }

  return { snapshot, probe };
}

module.exports = { createWeather };
