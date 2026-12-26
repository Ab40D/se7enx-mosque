'use strict';
// Why MAWAQIT times are (or are not) in use today, from recorded facts only:
// whether today's entry exists in the calendar, whether a MAWAQIT mosque is
// configured, whether this server fetches at all, and the times of the last
// successful and last failed fetch in this process. No guess, no error text
// (the MAWAQIT URL identifies the mosque, so failure messages stay in the log).
//   null             — the mosque does not use MAWAQIT
//   'ok'             — today's MAWAQIT times are in use
//   'not_configured' — MAWAQIT is the source but no mosque page is set (the
//                      default of a fresh install): nothing can be fetched
//   'failed'         — the most recent fetch failed: calculated times are in use
//   'no_entry'       — the last fetch succeeded but its calendar has no entry
//                      for today: calculated times are in use
//   'loading'        — nothing fetched or failed yet in this process (the first
//                      fetch after start-up is under way)
//   'disabled'       — nothing fetched or failed, and this server never fetches
//                      (SALAT_DISABLE_SCHEDULERS or the public demo)
function mawaqitStatus({ source, hasToday, configured = true, fetchEnabled = true, lastOkAt = null, lastErrorAt = null }) {
  if (source !== 'mawaqit') return null;
  if (hasToday) return 'ok';
  if (!configured) return 'not_configured';
  const ok = lastOkAt ? Date.parse(lastOkAt) : NaN;
  const err = lastErrorAt ? Date.parse(lastErrorAt) : NaN;
  if (Number.isFinite(err) && !(ok > err)) return 'failed';
  if (Number.isFinite(ok)) return 'no_entry';
  return fetchEnabled ? 'loading' : 'disabled';
}

module.exports = { mawaqitStatus };
