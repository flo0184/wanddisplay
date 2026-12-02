// SolarEdge-Wechselrichter lokal über Modbus TCP (SunSpec) – ohne Cloud, Werte im Sekundenbereich.
// Liest Wechselrichter (Leistung, Ertrag, Status), optional den SolarEdge-Zähler (Netzbezug/Einspeisung)
// und optional eine Batterie. Tageswerte und der Tagesverlauf werden in solar-state.json gemerkt.
// Hinweis: Ein SolarEdge-Wechselrichter erlaubt nur EINE Modbus-TCP-Verbindung gleichzeitig.
'use strict';
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

class ModbusError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

// ---------------------------------------------------------------- Modbus-TCP-Client (Funktion 3)
function modbusClient({ host, port = 1502, unit = 1, timeout = 4000 }) {
  let sock = null;
  let connecting = null;
  let tid = 0;
  let buf = Buffer.alloc(0);
  let pending = null;
  let queue = Promise.resolve();

  function drop(err) {
    if (sock) { sock.destroy(); sock = null; }
    connecting = null;
    buf = Buffer.alloc(0);
    if (pending) { const p = pending; pending = null; clearTimeout(p.timer); p.reject(err || new ModbusError('Verbindung getrennt')); }
  }
  function connect() {
    if (sock) return Promise.resolve();
    if (connecting) return connecting;
    connecting = new Promise((resolve, reject) => {
      const s = net.createConnection({ host, port });
      const t = setTimeout(() => { s.destroy(); reject(new ModbusError(`Wechselrichter ${host}:${port} antwortet nicht.`)); }, timeout);
      s.once('connect', () => { clearTimeout(t); sock = s; connecting = null; resolve(); });
      s.once('error', (e) => {
        clearTimeout(t);
        const msg = e.code === 'ECONNREFUSED' ? `Wechselrichter ${host}:${port} lehnt ab – ist Modbus TCP aktiviert und der Port richtig?`
          : e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH' ? `Wechselrichter ${host} ist im Netz nicht erreichbar.`
          : `Modbus-Fehler: ${e.code || e.message}`;
        drop(new ModbusError(msg));
        reject(new ModbusError(msg));
      });
      s.on('close', () => { if (sock === s) drop(); });
      s.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 7) {
          const len = buf.readUInt16BE(4);
          if (buf.length < 6 + len) break;
          const frame = buf.subarray(0, 6 + len);
          buf = buf.subarray(6 + len);
          if (!pending || frame.readUInt16BE(0) !== pending.tid) continue;
          const p = pending; pending = null; clearTimeout(p.timer);
          const fc = frame[7];
          if (fc & 0x80) p.reject(new ModbusError(`Modbus-Ausnahme ${frame[8]} bei Adresse ${p.addr}`, frame[8]));
          else p.resolve(frame.subarray(9, 9 + frame[8]));
        }
      });
    });
    return connecting;
  }
  function read(addr, count) {
    const run = async () => {
      await connect();
      return new Promise((resolve, reject) => {
        tid = (tid + 1) & 0xffff;
        const req = Buffer.alloc(12);
        req.writeUInt16BE(tid, 0); req.writeUInt16BE(0, 2); req.writeUInt16BE(6, 4);
        req.writeUInt8(unit, 6); req.writeUInt8(3, 7); req.writeUInt16BE(addr, 8); req.writeUInt16BE(count, 10);
        pending = { tid, addr, resolve, reject, timer: setTimeout(() => drop(new ModbusError('Zeitüberschreitung bei der Abfrage.')), timeout) };
        sock.write(req);
      });
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }
  return { read, close: () => drop() };
}

// ---------------------------------------------------------------- Werte lesen
const r16 = (b, i) => b.readUInt16BE(i * 2);
const s16 = (b, i) => b.readInt16BE(i * 2);
const u32 = (b, i) => b.readUInt32BE(i * 2);
const sc = (v, s) => v * 10 ** s;
// SolarEdge-Batterie: float32 mit vertauschten Wörtern
const sefloat = (b, i) => { const x = Buffer.alloc(4); b.copy(x, 0, i * 2 + 2, i * 2 + 4); b.copy(x, 2, i * 2, i * 2 + 2); return x.readFloatBE(0); };
const str = (b) => b.toString('latin1').replace(/\0+$/g, '').trim();

const STATUS = { 1: 'off', 2: 'sleeping', 3: 'starting', 4: 'producing', 5: 'throttled', 6: 'shutdown', 7: 'fault', 8: 'standby' };
const NA16 = 0x8000; // „nicht verfügbar“ bei int16-Werten

async function readInverter(mb) {
  const b = await mb.read(40069, 39); // 40069 … 40107
  const did = r16(b, 0);
  if (did < 101 || did > 103) throw new ModbusError(`Kein SunSpec-Wechselrichter gefunden (Kennung ${did}).`);
  const pAc = s16(b, 14), pAcS = s16(b, 15); // 40083/40084
  const eTot = u32(b, 24), eS = s16(b, 26); // 40093–40095
  const pDc = s16(b, 31), pDcS = s16(b, 32); // 40100/40101
  const temp = s16(b, 34), tS = s16(b, 37); // 40103 / 40106
  const st = r16(b, 38); // 40107
  return {
    acPower: pAc === -NA16 ? 0 : sc(pAc, pAcS),
    dcPower: pDc === -NA16 ? null : sc(pDc, pDcS),
    energyTotal: sc(eTot, eS),
    temperature: temp === -NA16 ? null : sc(temp, tS),
    status: STATUS[st] || 'unknown',
  };
}
async function readMeter(mb) {
  const b = await mb.read(40188, 55); // 40188 … 40242
  const did = r16(b, 0);
  if (did < 201 || did > 204) return null;
  const p = s16(b, 18), pS = s16(b, 22); // 40206 / 40210
  const exp = u32(b, 38), imp = u32(b, 46), eS = s16(b, 54); // 40226 / 40234 / 40242
  return { power: sc(p, pS), exported: sc(exp, eS), imported: sc(imp, eS) };
}
async function readBatteryInfo(mb) {
  const b = await mb.read(0xe100, 16);
  const maker = str(b);
  if (!maker || /^[\xff\s]*$/.test(maker)) return null;
  return { maker };
}
async function readBattery(mb) {
  const b = await mb.read(0xe174, 20); // 0xE174 … 0xE187
  const power = sefloat(b, 0); // + laden, − entladen
  const soe = sefloat(b, 16); // 0xE184
  return { power: Number.isFinite(power) ? power : 0, soc: Number.isFinite(soe) ? Math.max(0, Math.min(100, soe)) : null };
}

// ---------------------------------------------------------------- Anlage
function createSolar(cfg = {}, { stateFile = path.join(process.env.DASHBOARD_DATA || __dirname, 'solar-state.json') } = {}) {
  const mb = modbusClient({ host: cfg.host, port: Number(cfg.port) || 1502, unit: Number(cfg.unit) || 1 });
  const interval = Math.max(2, Number(cfg.interval) || 5) * 1000;
  const sign = Number(cfg.meterSign) === -1 ? -1 : 1; // +1: positiver Zählerwert = Einspeisung
  let hasMeter = cfg.meter !== false;
  let hasBattery = cfg.battery !== false ? undefined : false;
  let now = null;
  let lastError = null;
  let lastOk = 0;
  let timer = null;
  let busy = false;
  let state = { day: '', start: null, hist: [] };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, 'utf8')) }; } catch { /* erster Start */ }
  let acc = { t: 0, n: 0, pv: 0, house: 0 };
  let saved = 0;

  const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  function save() { try { fs.writeFileSync(stateFile, JSON.stringify(state)); saved = Date.now(); } catch { /* nicht schlimm */ } }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const inv = await readInverter(mb);
      let meter = null;
      if (hasMeter) { try { meter = await readMeter(mb); if (!meter) hasMeter = false; } catch { hasMeter = false; } }
      // Zähler andersherum eingebaut: Vorzeichen und Zählwerke tauschen
      if (meter && sign === -1) meter = { ...meter, exported: meter.imported, imported: meter.exported };
      let batt = null;
      if (hasBattery === undefined) { try { hasBattery = Boolean(await readBatteryInfo(mb)); } catch { hasBattery = false; } }
      if (hasBattery) { try { batt = await readBattery(mb); } catch { batt = null; } }

      const ac = inv.acPower;
      const battPower = batt ? batt.power : 0;
      const pv = Math.max(0, ac + battPower);
      const exportW = meter ? meter.power * sign : null; // + Einspeisung, − Bezug
      const house = meter ? Math.max(0, ac - exportW) : null;

      // Tageswerte über die Zählerstände
      const today = dayKey();
      if (state.day !== today || !state.start) {
        state.day = today;
        state.start = { inv: inv.energyTotal, exp: meter ? meter.exported : null, imp: meter ? meter.imported : null };
        state.hist = [];
        save();
      }
      if (meter && state.start.exp == null) { state.start.exp = meter.exported; state.start.imp = meter.imported; }
      const prod = Math.max(0, inv.energyTotal - state.start.inv);
      const exp = meter ? Math.max(0, meter.exported - state.start.exp) : null;
      const imp = meter ? Math.max(0, meter.imported - state.start.imp) : null;
      const cons = meter ? Math.max(0, prod - exp + imp) : null;

      // Verlauf in 5-Minuten-Schritten (Mittelwerte)
      const slot = Math.floor(Date.now() / 300000) * 300000;
      if (acc.t && acc.t !== slot && acc.n) {
        state.hist.push({ t: acc.t, pv: Math.round(acc.pv / acc.n), house: house != null ? Math.round(acc.house / acc.n) : null });
        acc = { t: slot, n: 0, pv: 0, house: 0 };
        if (Date.now() - saved > 60000) save();
      }
      if (!acc.t) acc.t = slot;
      acc.n++; acc.pv += pv; acc.house += house || 0;

      now = {
        pv, house, gridExport: exportW != null ? Math.max(0, exportW) : null, gridImport: exportW != null ? Math.max(0, -exportW) : null,
        battery: batt ? { soc: batt.soc, power: battPower } : null,
        status: inv.status, temperature: inv.temperature, lifetime: inv.energyTotal,
        today: { production: prod, exported: exp, imported: imp, consumption: cons,
          selfUse: prod > 0 && exp != null ? Math.max(0, Math.min(1, (prod - exp) / prod)) : null,
          autarky: cons ? Math.max(0, Math.min(1, 1 - imp / cons)) : null },
      };
      lastOk = Date.now();
      lastError = null;
    } catch (err) {
      lastError = err.message;
      mb.close();
    } finally {
      busy = false;
    }
  }
  function start() {
    if (timer) return;
    tick();
    timer = setInterval(tick, interval);
  }

  function snapshot() {
    start();
    const stale = !lastOk || Date.now() - lastOk > Math.max(interval * 6, 60000);
    const hist = state.day === dayKey() ? state.hist.slice() : [];
    if (acc.n) hist.push({ t: acc.t, pv: Math.round(acc.pv / acc.n), house: now && now.house != null ? Math.round(acc.house / acc.n) : null, live: true });
    return { ...(now || {}), meter: hasMeter, hasBattery: Boolean(hasBattery), hist, updatedAt: lastOk ? new Date(lastOk).toISOString() : null, stale, problem: stale ? lastError || 'Noch keine Werte vom Wechselrichter.' : '' };
  }

  // Für das Einrichtungsskript: einmal alles lesen
  async function probe() {
    const inv = await readInverter(mb);
    let meter = null; try { meter = await readMeter(mb); } catch { meter = null; }
    let batt = null; try { if (await readBatteryInfo(mb)) batt = await readBattery(mb); } catch { batt = null; }
    let model = '';
    try { const b = await mb.read(40020, 16); model = str(b); } catch { /* egal */ }
    mb.close();
    return { inv, meter, batt, model };
  }

  return { snapshot, probe, close: () => { clearInterval(timer); mb.close(); } };
}

module.exports = { createSolar, modbusClient };
