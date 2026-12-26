'use strict';
// Mosque/city identity derived from Mawaqit source, consistent everywhere.
function locationInfo(input = {}) {
  const mosqueRaw = String(input.mosqueName || '').trim();
  const cityRaw = String(input.city || '').trim();
  let mosque = mosqueRaw || null;
  let city = cityRaw || null;
  if (mosque && mosque.includes(' - ')) {
    const parts = mosque.split(' - ').map(s => s.trim()).filter(Boolean);
    if (!city && parts.length > 1) city = parts[parts.length - 1];
  }
  const label = mosque && city ? mosque + ' — ' + city : (mosque || city || 'Mosquée');
  return { mosque, city, label };
}
// The next Jumua, from planning days [{day:'YYYY-MM-DD', prayers:[...]}] (today
// first). With nowMs, a Friday whose Jumua has started (the dhuhr entry carries the
// Jumua time) is skipped, so on Friday afternoon the screens announce the
// following Friday instead of the one that is over. Give it 8 days for that.
function jumuaInfo(days, jumuaTime, nowMs) {
  const list = Array.isArray(days) ? days : [];
  for (const d of list) {
    const date = new Date(d.day + 'T12:00:00Z');
    if (date.getUTCDay() !== 5) continue;
    const dhuhr = (d.prayers || []).find(p => p.key === 'dhuhr');
    if (Number.isFinite(nowMs) && dhuhr && Date.parse(dhuhr.iso) <= nowMs) continue;
    return { day: d.day, time: jumuaTime || (dhuhr && dhuhr.time) || null,
             configured: Boolean(jumuaTime), iqama: dhuhr && dhuhr.iqama ? dhuhr.iqama.time : null };
  }
  const dhuhr = list[0] && (list[0].prayers || []).find(p => p.key === 'dhuhr');
  return { day: null, time: jumuaTime || (dhuhr && dhuhr.time) || null, configured: Boolean(jumuaTime), iqama: null };
}
module.exports = { locationInfo, jumuaInfo };
