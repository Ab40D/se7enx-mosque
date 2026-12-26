'use strict';
// SE7ENX Mosque Edition — Home Assistant entity layer (MQTT discovery).
// Pure module: builds payloads only; the server publishes them.
//
// One retained JSON state topic `${base}/mosque/state` feeds every entity
// through value templates, so a single publish updates Home Assistant.
// All entities are READ-ONLY: no HA entity can trigger audio, KNX or any
// other output (hardware writes stay behind the server's own gates).
//
// Entities (grouped on the existing "Salat Adhan" device):
//   sensor   <prayer> adhan time   x6  (device_class timestamp; Jumu'ah on Fridays)
//   sensor   <prayer> iqama time   x5  (timestamp; unknown when the mosque has none)
//   sensor   next prayer / next adhan / next iqama
//   sensor   Hijri date (YYYY-MM-DD, Umm al-Qura + installation correction)
//   sensor   notices awaiting acknowledgement / missed today
//   binary   Ramadan, Jumu'ah today, simulation mode, MAWAQIT fallback (problem)
// Per-notice events are published separately on `${base}/notices` (QoS 1,
// not retained) for HA automations (see docs/HA-ENTITIES.md).
//
// Null values render as "None", which the HA MQTT sensor maps to `unknown`
// — no fabricated times.

const ADHAN_KEYS = Object.freeze(['fajr', 'sunrise', 'dhuhr', 'asr', 'maghrib', 'isha']);
const IQAMA_KEYS = Object.freeze(['fajr', 'dhuhr', 'asr', 'maghrib', 'isha']);
const LABELS = { fajr: 'Fajr', sunrise: 'Sunrise', dhuhr: 'Dhuhr', asr: 'Asr', maghrib: 'Maghrib', isha: 'Isha' };

function pad2(n) { return String(n).padStart(2, '0'); }

// overview: shape of server mosqueOverview() -> compact state payload.
function mosqueStatePayload(overview) {
  const o = overview || {};
  const prayers = {};
  const iqama = {};
  let jumuaToday = false;
  for (const p of o.prayers || []) {
    prayers[p.key] = p.iso || null;
    if (p.key !== 'sunrise') iqama[p.key] = p.iqama && p.iqama.iso ? p.iqama.iso : null;
    if (p.jumua) jumuaToday = true;
  }
  for (const k of ADHAN_KEYS) if (!(k in prayers)) prayers[k] = null;
  for (const k of IQAMA_KEYS) if (!(k in iqama)) iqama[k] = null;
  const h = o.hijri;
  const summary = (o.notices && o.notices.summary) || {};
  const sys = o.system || {};
  return {
    day: o.day || null,
    hijri: h ? `${h.year}-${pad2(h.month)}-${pad2(h.day)}` : null,
    hijri_month: h ? h.month : null,
    next_prayer: o.next ? (o.next.jumua ? 'jumua' : o.next.key) : null,
    next_adhan: o.next ? o.next.iso : null,
    next_iqama: o.next && o.next.iqama ? o.next.iqama.iso : null,
    prayers,
    iqama,
    jumua_today: jumuaToday,
    ramadan: Boolean(o.ramadan),
    notices_awaiting: Number(summary.awaitingAck) || 0,
    notices_missed: Number(summary.missedAck) || 0,
    notices_enabled: Boolean(o.notices && o.notices.settings && o.notices.settings.enabled),
    simulation: Boolean(sys.dry_run),
    fallback_active: Boolean(sys.fallback_active),
    source: o.source || null,
    updated_at: o.now || null,
  };
}

function mosqueDiscoveryPayloads({ base = 'salat' } = {}) {
  const b = String(base || 'salat').replace(/\/+$/, '');
  const stateTopic = `${b}/mosque/state`;
  const device = { identifiers: ['salat_adhan'], name: 'Salat Adhan', manufacturer: 'CODA', model: 'adhan-server' };
  const avail = { availability_topic: `${b}/availability`, payload_available: 'online', payload_not_available: 'offline' };
  const out = [];
  const sensor = (id, name, template, extra = {}) => out.push({
    topic: `homeassistant/sensor/salat_mosque_${id}/config`,
    payload: { name, unique_id: `salat_mosque_${id}`, object_id: `salat_mosque_${id}`, state_topic: stateTopic,
      value_template: template, device, ...avail, ...extra },
  });
  const binary = (id, name, field, extra = {}) => out.push({
    topic: `homeassistant/binary_sensor/salat_mosque_${id}/config`,
    payload: { name, unique_id: `salat_mosque_${id}`, object_id: `salat_mosque_${id}`, state_topic: stateTopic,
      value_template: `{{ 'ON' if value_json.${field} else 'OFF' }}`, payload_on: 'ON', payload_off: 'OFF', device, ...avail, ...extra },
  });
  for (const k of ADHAN_KEYS) {
    sensor(`${k}_adhan`, `Salat ${LABELS[k]}${k === 'sunrise' ? '' : ' Adhan'}`, `{{ value_json.prayers.${k} }}`, { device_class: 'timestamp', icon: 'mdi:mosque' });
  }
  for (const k of IQAMA_KEYS) {
    sensor(`${k}_iqama`, `Salat ${LABELS[k]} Iqama`, `{{ value_json.iqama.${k} }}`, { device_class: 'timestamp', icon: 'mdi:account-group' });
  }
  sensor('next_prayer', 'Salat Mosque Next Prayer', '{{ value_json.next_prayer }}', { json_attributes_topic: stateTopic, icon: 'mdi:clock-outline' });
  sensor('next_adhan', 'Salat Next Adhan', '{{ value_json.next_adhan }}', { device_class: 'timestamp' });
  sensor('next_iqama', 'Salat Next Iqama', '{{ value_json.next_iqama }}', { device_class: 'timestamp' });
  sensor('hijri_date', 'Salat Hijri Date', '{{ value_json.hijri }}', { icon: 'mdi:calendar-star' });
  sensor('notices_awaiting', 'Salat Notices Awaiting Acknowledgement', '{{ value_json.notices_awaiting }}', { state_class: 'measurement', icon: 'mdi:bell-alert' });
  sensor('notices_missed', 'Salat Notices Missed Today', '{{ value_json.notices_missed }}', { state_class: 'measurement', icon: 'mdi:bell-cancel' });
  binary('ramadan', 'Salat Ramadan', 'ramadan', { icon: 'mdi:moon-waning-crescent' });
  binary('jumua_today', "Salat Jumu'ah Today", 'jumua_today', { icon: 'mdi:mosque' });
  binary('simulation', 'Salat Simulation Mode', 'simulation', { icon: 'mdi:test-tube', entity_category: 'diagnostic' });
  binary('fallback', 'Salat MAWAQIT Fallback Active', 'fallback_active', { device_class: 'problem', entity_category: 'diagnostic' });
  return out;
}

module.exports = { mosqueStatePayload, mosqueDiscoveryPayloads, ADHAN_KEYS, IQAMA_KEYS };
