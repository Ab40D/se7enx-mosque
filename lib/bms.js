'use strict';
// SE7ENX Mosque Edition — building monitoring (lighting, HVAC, energy).
//
// READ-ONLY by design. Two data sources:
//   * 'simulated' — a deterministic building model driven by today's prayer
//     schedule (demo mode, evaluation, training). Clearly labelled as
//     simulated everywhere it is shown. Overrides change the SIMULATION only.
//   * 'mqtt' — passive subscription to state topics published by an existing
//     building controller / Home Assistant / Node-RED bridge:
//        <base>/bms/light/<pointId>   "ON" | "OFF" | 0-100 | {"state","level"}
//        <base>/bms/hvac/<zoneId>     {"temperature","setpoint","mode","humidity"}
//        <base>/bms/meter/<meterId>   {"power_kw","energy_today_kwh"}
//     SE7ENX never publishes to these topics (no hardware writes).
//   * 'off' (default) — nothing configured.
//
// Physical control stays with the existing prayer-time triggers and their
// own gates (STAGE/DRY_RUN, KNX production switch). This module never
// writes to KNX, MQTT or any device.

const MODES = ['off', 'simulated', 'mqtt'];

// Default mosque model (also the template for MQTT installations).
const DEFAULT_MODEL = Object.freeze({
  zones: [
    { id: 'hall', occupancy: 1, lighting: [{ id: 'hall-main', kind: 'dimmer', kw: 2.4 }, { id: 'hall-mihrab', kind: 'switch', kw: 0.3 }],
      hvac: { kw: 9, strength: 0.07 } },
    { id: 'women', occupancy: 0.6, lighting: [{ id: 'women-main', kind: 'dimmer', kw: 1.2 }],
      hvac: { kw: 4, strength: 0.03 } },
    { id: 'ablution', occupancy: 0.5, lighting: [{ id: 'ablution-lights', kind: 'switch', kw: 0.4 }], hvac: null, waterHeaterKw: 3 },
    { id: 'courtyard', occupancy: 0, lighting: [{ id: 'courtyard-lights', kind: 'switch', kw: 0.8 }], hvac: null },
    { id: 'minaret', occupancy: 0, lighting: [{ id: 'minaret-lights', kind: 'switch', kw: 0.5 }], hvac: null },
  ],
  meters: [{ id: 'main' }],
});

// Generic semi-arid northern-hemisphere climate (monthly mean °C).
const MONTH_MEAN = [7, 8, 11, 14, 19, 24, 28, 27, 22, 17, 11, 8];
const BUCKET_MIN = 15;
const BASE_KW = 0.9;           // network, displays, refrigeration
const OCCUPIED_EXTRA_KW = 0.6; // sound system, fans

function localParts(ms, tz) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const o = {};
  for (const p of parts) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o;
}
function localMidnight(ms, tz) {
  const p = localParts(ms, tz);
  return ms - ((p.hour * 60 + p.minute) * 60 + p.second) * 1000 - (ms % 1000);
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

function seasonFor(month) {
  const mean = MONTH_MEAN[month - 1];
  if (mean < 16) return { mode: 'heat', comfort: 21, eco: 16 };
  if (mean > 22) return { mode: 'cool', comfort: 24, eco: 29 };
  return { mode: 'fan', comfort: null, eco: null };
}
function outdoorTemp(ms, tz) {
  const p = localParts(ms, tz);
  const h = p.hour + p.minute / 60;
  const mean = MONTH_MEAN[p.month - 1];
  return mean + 6 * Math.cos(2 * Math.PI * (h - 15) / 24);
}

// schedule: [{ key, adhanMs, iqamaMs, jumua }], sunriseMs, maghribMs (today)
function windowsFor(schedule) {
  const out = [];
  for (const p of schedule.prayers || []) {
    if (!Number.isFinite(p.adhanMs)) continue;
    const iq = Number.isFinite(p.iqamaMs) ? p.iqamaMs : p.adhanMs + 10 * 60e3;
    const big = p.jumua === true;
    out.push({ key: p.key, jumua: big,
      occupied: [p.adhanMs - (big ? 40 : 10) * 60e3, iq + (big ? 45 : 25) * 60e3],
      ablution: [p.adhanMs - (big ? 50 : 20) * 60e3, iq + 5 * 60e3],
      comfort: [p.adhanMs - (big ? 60 : 30) * 60e3, iq + (big ? 45 : 25) * 60e3] });
  }
  return out;
}
const inside = (t, [a, b]) => t >= a && t < b;

function createBmsMonitor({ mode = 'off', model = DEFAULT_MODEL, nowMs = () => Date.now(), schedule = () => ({ prayers: [] }), tz = () => 'UTC', staleMs = 15 * 60e3 } = {}) {
  let currentMode = MODES.includes(mode) ? mode : 'off';
  const m = model && Array.isArray(model.zones) ? model : DEFAULT_MODEL;
  const overrides = new Map(); // pointId|zoneId -> { value, until, by }
  const live = new Map();      // mqtt: key -> { value, at }
  const liveProfile = new Map(); // day -> [{sum, n}] per bucket (mqtt power samples)

  // ---- simulation ----
  function simulate(now) {
    const zoneTz = tz();
    const start = localMidnight(now, zoneTz);
    const sched = schedule(now) || { prayers: [] };
    const wins = windowsFor(sched);
    const month = localParts(now, zoneTz).month;
    const season = seasonFor(month);
    const sunrise = Number.isFinite(sched.sunriseMs) ? sched.sunriseMs : start + 6.5 * 3600e3;
    const maghrib = Number.isFinite(sched.maghribMs) ? sched.maghribMs : start + 18 * 3600e3;
    const fajr = (sched.prayers || []).find(p => p.key === 'fajr');
    const isha = (sched.prayers || []).find(p => p.key === 'isha');
    const fajrMs = fajr ? fajr.adhanMs : start + 5.5 * 3600e3;
    const ishaMs = isha ? isha.adhanMs : maghrib + 90 * 60e3;
    const temps = {};
    for (const z of m.zones) if (z.hvac) temps[z.id] = season.mode === 'heat' ? season.eco + 1.5 : season.mode === 'cool' ? season.eco - 1 : 22;
    const comfortSince = {};
    const buckets = Array.from({ length: 24 * 60 / BUCKET_MIN }, () => ({ sum: 0, n: 0 }));
    const kwh = { lighting: 0, hvac: 0, other: 0 };
    let last = null;
    const minutes = Math.max(0, Math.floor((now - start) / 60e3));
    for (let i = 0; i <= minutes; i++) {
      const t = start + i * 60e3;
      const tOut = MONTH_MEAN[month - 1] + 6 * Math.cos(2 * Math.PI * ((t - start) / 3600e3 - 15) / 24);
      const night = t < sunrise || t >= maghrib - 10 * 60e3;
      const occWin = wins.find(w => inside(t, w.occupied));
      const ablWin = wins.find(w => inside(t, w.ablution));
      const comfort = wins.some(w => inside(t, w.comfort));
      const zones = [];
      let pLight = 0; let pHvac = 0;
      let pOther = BASE_KW + (occWin ? OCCUPIED_EXTRA_KW : 0);
      for (const z of m.zones) {
        const occ = z.id === 'ablution' ? (ablWin ? 1 : 0) : occWin ? z.occupancy * (occWin.jumua ? 1 : 0.7) : 0;
        const lights = z.lighting.map(pt => {
          let level = 0;
          if (z.id === 'courtyard') level = (inside(t, [maghrib - 10 * 60e3, ishaMs + 60 * 60e3]) || inside(t, [fajrMs - 30 * 60e3, sunrise])) ? 100 : 0;
          else if (z.id === 'minaret') level = inside(t, [maghrib, start + 23 * 3600e3]) ? 100 : 0;
          else if (occ > 0) level = pt.kind === 'dimmer' ? (night ? 100 : 70) : 100;
          const ov = overrides.get(pt.id);
          if (ov && t >= ov.from && t < ov.until) level = clamp(Number(ov.value), 0, 100);
          pLight += pt.kw * level / 100;
          return { id: pt.id, kind: pt.kind, level, on: level > 0 };
        });
        let hvac = null;
        if (z.hvac) {
          let sp = season.mode === 'fan' ? null : comfort ? season.comfort : season.eco;
          const ov = overrides.get(z.id + ':setpoint');
          if (ov && t >= ov.from && t < ov.until && sp !== null) sp = clamp(Number(ov.value), 10, 32);
          let T = temps[z.id];
          T += 0.004 * (tOut - T) + 0.0015 * occ * 4;
          let effort = 0;
          if (sp !== null) {
            const need = season.mode === 'heat' ? sp - T : T - sp;
            if (need > 0.2) {
              effort = clamp(need / 2, 0.25, 1);
              T += (season.mode === 'heat' ? 1 : -1) * z.hvac.strength * effort * 2.2;
            }
          }
          temps[z.id] = T;
          const p = z.hvac.kw * effort;
          pHvac += p;
          if (comfort && sp !== null) comfortSince[z.id] = comfortSince[z.id] ?? t; else delete comfortSince[z.id];
          hvac = { mode: season.mode === 'fan' ? 'ventilation' : comfort ? 'comfort' : 'eco', season: season.mode,
            temperature: T, setpoint: sp, powerKw: p, comfortSince: comfortSince[z.id] ?? null };
        }
        if (z.waterHeaterKw) pOther += z.waterHeaterKw * (ablWin ? 1 : 0.12);
        zones.push({ id: z.id, occupancy: occ, lighting: lights, hvac });
      }
      const total = pLight + pHvac + pOther;
      kwh.lighting += pLight / 60; kwh.hvac += pHvac / 60; kwh.other += pOther / 60;
      const b = buckets[Math.min(buckets.length - 1, Math.floor(i / BUCKET_MIN))];
      b.sum += total; b.n += 1;
      last = { t, zones, power: { total, lighting: pLight, hvac: pHvac, other: pOther }, outdoor: tOut };
    }
    return { start, last, buckets, kwh, season };
  }

  function alarmsFor(zones, now) {
    const out = [];
    for (const z of zones) {
      const h = z.hvac;
      if (h && h.mode === 'comfort' && h.setpoint !== null && h.comfortSince !== null && now - h.comfortSince >= 20 * 60e3
          && Math.abs(h.temperature - h.setpoint) > 2.5) {
        out.push({ code: 'temperature_deviation', severity: 'warning', zone: z.id, temperature: round1(h.temperature), setpoint: h.setpoint });
      }
      if (z.stale) out.push({ code: 'stale', severity: 'warning', zone: z.id });
    }
    for (const [id, ov] of overrides) {
      if (now < ov.until) out.push({ code: 'override_active', severity: 'info', point: id, until: new Date(ov.until).toISOString(), by: ov.by });
    }
    return out;
  }

  function simulatedOverview(now) {
    const s = simulate(now);
    const zones = s.last.zones.map(z => ({
      id: z.id, occupied: z.occupancy > 0,
      lighting: z.lighting,
      hvac: z.hvac ? { mode: z.hvac.mode, season: z.hvac.season, temperature: round1(z.hvac.temperature),
        setpoint: z.hvac.setpoint, powerKw: round2(z.hvac.powerKw), comfortSince: z.hvac.comfortSince } : null,
    }));
    const profile = s.buckets.map((b, i) => ({ at: new Date(s.start + i * BUCKET_MIN * 60e3).toISOString(), kw: b.n ? round2(b.sum / b.n) : null }));
    return {
      ok: true, mode: 'simulated', simulated: true, readOnly: true, at: new Date(now).toISOString(),
      outdoorTemperature: round1(s.last.outdoor),
      zones: zones.map(z => ({ ...z, hvac: z.hvac ? { ...z.hvac, comfortSince: undefined } : null })),
      energy: { powerKw: round2(s.last.power.total), todayKwh: round1(s.kwh.lighting + s.kwh.hvac + s.kwh.other),
        byUse: { lighting: round1(s.kwh.lighting), hvac: round1(s.kwh.hvac), other: round1(s.kwh.other) },
        powerByUse: { lighting: round2(s.last.power.lighting), hvac: round2(s.last.power.hvac), other: round2(s.last.power.other) },
        bucketMinutes: BUCKET_MIN, profile },
      alarms: alarmsFor(zones, now),
      overridable: true,
    };
  }

  // ---- live (MQTT, read-only) ----
  function parsePayload(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (/^(on|off)$/i.test(s)) return { state: s.toUpperCase() };
    if (/^-?\d+(\.\d+)?$/.test(s)) return { value: Number(s) };
    try { const j = JSON.parse(s); return j && typeof j === 'object' ? j : null; } catch (_) { return null; }
  }
  // Returns true when the topic belonged to the building model.
  function ingest(suffix, payload, at = nowMs()) {
    const mm = /^bms\/(light|hvac|meter)\/([A-Za-z0-9._-]{1,64})$/.exec(String(suffix || ''));
    if (!mm) return false;
    const v = parsePayload(payload);
    if (!v) return false;
    live.set(mm[1] + ':' + mm[2], { value: v, at });
    if (mm[1] === 'meter' && Number.isFinite(Number(v.power_kw))) {
      const zoneTz = tz();
      const day = localMidnight(at, zoneTz);
      if (!liveProfile.has(day)) { liveProfile.clear(); liveProfile.set(day, Array.from({ length: 24 * 60 / BUCKET_MIN }, () => ({ sum: 0, n: 0 }))); }
      const idx = Math.min(24 * 60 / BUCKET_MIN - 1, Math.floor((at - day) / (BUCKET_MIN * 60e3)));
      const b = liveProfile.get(day)[idx]; b.sum += Number(v.power_kw); b.n += 1;
    }
    return true;
  }
  function liveOverview(now) {
    const fresh = (e) => e && now - e.at < staleMs;
    const zones = m.zones.map(z => {
      const lighting = z.lighting.map(pt => {
        const e = live.get('light:' + pt.id);
        if (!e) return { id: pt.id, kind: pt.kind, level: null, on: null, name: pt.name };
        const v = e.value;
        const level = v.level !== undefined ? clamp(Number(v.level), 0, 100) : v.value !== undefined ? clamp(Number(v.value), 0, 100)
          : v.state ? (String(v.state).toUpperCase() === 'ON' ? 100 : 0) : null;
        return { id: pt.id, kind: pt.kind, level, on: level === null ? null : level > 0, name: pt.name, stale: !fresh(e) };
      });
      let hvac = null;
      if (z.hvac) {
        const e = live.get('hvac:' + z.id);
        hvac = e ? { mode: e.value.mode || null, temperature: Number.isFinite(Number(e.value.temperature)) ? round1(Number(e.value.temperature)) : null,
          setpoint: Number.isFinite(Number(e.value.setpoint)) ? Number(e.value.setpoint) : null,
          humidity: Number.isFinite(Number(e.value.humidity)) ? Number(e.value.humidity) : null, stale: !fresh(e) }
          : { mode: null, temperature: null, setpoint: null, humidity: null, stale: true };
      }
      const anyStale = lighting.some(l => l.stale) || Boolean(hvac && hvac.stale && live.has('hvac:' + z.id));
      return { id: z.id, name: z.name, occupied: null, lighting, hvac, stale: anyStale };
    });
    const meter = live.get('meter:' + ((m.meters && m.meters[0] && m.meters[0].id) || 'main'));
    const zoneTz = tz();
    const day = localMidnight(now, zoneTz);
    const buckets = liveProfile.get(day) || [];
    return {
      ok: true, mode: 'mqtt', simulated: false, readOnly: true, at: new Date(now).toISOString(), outdoorTemperature: null,
      zones,
      energy: meter ? { powerKw: Number.isFinite(Number(meter.value.power_kw)) ? round2(Number(meter.value.power_kw)) : null,
        todayKwh: Number.isFinite(Number(meter.value.energy_today_kwh)) ? round1(Number(meter.value.energy_today_kwh)) : null,
        byUse: null, powerByUse: null, bucketMinutes: BUCKET_MIN, stale: !fresh(meter),
        profile: buckets.map((b, i) => ({ at: new Date(day + i * BUCKET_MIN * 60e3).toISOString(), kw: b.n ? round2(b.sum / b.n) : null })) }
        : null,
      alarms: alarmsFor(zones.map(z => ({ ...z, hvac: null })), now),
      overridable: false,
    };
  }

  function overview() {
    const now = nowMs();
    if (currentMode === 'simulated') return simulatedOverview(now);
    if (currentMode === 'mqtt') return liveOverview(now);
    return { ok: true, mode: 'off', simulated: false, readOnly: true, at: new Date(now).toISOString(), zones: [], energy: null, alarms: [], overridable: false };
  }

  // Simulation-only override: lights level or HVAC setpoint for N minutes.
  function override({ point, value, minutes } = {}, by = null) {
    if (currentMode !== 'simulated') return { ok: false, code: 'hardware_writes_disabled' };
    const id = String(point || '');
    const known = m.zones.some(z => z.lighting.some(p => p.id === id) || (z.hvac && id === z.id + ':setpoint'));
    if (!known) return { ok: false, code: 'unknown_point' };
    const v = Number(value);
    if (!Number.isFinite(v)) return { ok: false, code: 'invalid' };
    const mins = clamp(Math.round(Number(minutes) || 30), 5, 240);
    const now = nowMs();
    // Lighting level 0–100 %, HVAC setpoint 10–32 °C.
    const isSetpoint = id.endsWith(':setpoint');
    if (isSetpoint ? (v < 10 || v > 32) : (v < 0 || v > 100)) return { ok: false, code: 'out_of_range' };
    overrides.set(id, { value: v, from: now - (now % 60e3), until: now + mins * 60e3, by });
    return { ok: true, simulated: true, point: id, value: v, until: new Date(now + mins * 60e3).toISOString() };
  }
  function clearOverrides() { overrides.clear(); }

  return {
    overview, override, clearOverrides, ingest,
    mode: () => currentMode,
    setMode(next) { if (!MODES.includes(next)) return false; currentMode = next; return true; },
    model: () => m,
  };
}

module.exports = { createBmsMonitor, DEFAULT_MODEL, MODES, localMidnight, windowsFor, outdoorTemp, seasonFor };
