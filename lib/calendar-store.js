"use strict";

const fs = require("fs");
const path = require("path");

const HEADERS = ["Day", "Fajr", "Shuruk", "Duhr", "Asr", "Maghrib", "Isha"];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const IQAMA = /^\+\d{1,3}$/;

function expectedDays(month, febDays = 29) {
  return month === 2 ? febDays : new Date(Date.UTC(2024, month, 0)).getUTCDate();
}

function validateCalendar(calendar, iqamaCalendar) {
  if (!Array.isArray(calendar) || calendar.length !== 12)
    throw new Error("Le calendrier doit contenir exactement 12 mois");

  const normalized = calendar.map((month, index) => {
    if (!month || typeof month !== "object" || Array.isArray(month))
      throw new Error(`Mois ${index + 1}: format invalide`);

    const days = Object.keys(month).map(Number).sort((a, b) => a - b);
    const expected = expectedDays(index + 1, 29);
    const validCount = index === 1 ? (days.length == 28 || days.length == 29) : days.length == expected;

    if (!validCount || days.some((d, i) => d !== i + 1))
      throw new Error(`Mois ${index + 1}: nombre de jours ou séquence invalide`);

    const out = {};
    for (const day of days) {
      const values = month[String(day)];
      if (!Array.isArray(values) || values.length !== 6 ||
          !values.every(v => typeof v === "string" && TIME.test(v)))
        throw new Error(`Horaire invalide: ${String(index + 1).padStart(2, "0")}/${day}`);
      const mins = values.map(v => Number(v.slice(0,2)) * 60 + Number(v.slice(3,5)));
      for (let i = 1; i < mins.length; i++)
        if (mins[i] <= mins[i-1])
          throw new Error(`Ordre des prières invalide: ${String(index + 1).padStart(2, "0")}/${day}`);
      out[String(day)] = values.slice();
    }
    return out;
  });
  // Sauts jour-à-jour: DST ~60 min max; >90 min = données suspectes.
  let prev = null;
  for (const month of normalized) {
    for (const day of Object.keys(month).map(Number).sort((a,b)=>a-b)) {
      const mins = month[String(day)].map(v => Number(v.slice(0,2)) * 60 + Number(v.slice(3,5)));
      if (prev) for (let i = 0; i < 6; i++)
        if (Math.abs(mins[i] - prev[i]) > 90)
          throw new Error(`Saut d'horaire suspect (>90 min) jour ${day}`);
      prev = mins;
    }
  }

  if (iqamaCalendar != null) {
    if (!Array.isArray(iqamaCalendar) || iqamaCalendar.length !== 12)
      throw new Error("iqamaCalendar doit contenir 12 mois");

    iqamaCalendar.forEach((month, i) => {
      if (!month || typeof month !== "object" || Array.isArray(month))
        throw new Error(`Iqama mois ${i + 1}: format invalide`);
      for (const [day, values] of Object.entries(month)) {
        if (!/^\d{1,2}$/.test(day) || Number(day) < 1 ||
            Number(day) > Object.keys(normalized[i]).length ||
            !Array.isArray(values) || values.length !== 5 ||
            !values.every(v => typeof v === "string" && IQAMA.test(v)))
          throw new Error(`Iqama invalide: mois ${i + 1}, jour ${day}`);
      }
    });
  }

  return { calendar: normalized, iqamaCalendar: iqamaCalendar || null };
}

function parseCsvBatch(files) {
  if (!files || typeof files !== "object")
    throw new Error("Aucun fichier CSV reçu");

  const calendar = [];
  for (let month = 1; month <= 12; month++) {
    const filename = `${String(month).padStart(2, "0")}.csv`;
    const content = files[filename];
    if (typeof content !== "string" || !content.trim())
      throw new Error(`Fichier manquant ou vide: ${filename}`);

    const lines = content.replace(/^\uFEFF/, "").trim().split(/\r?\n/);
    const header = lines.shift().split(",").map(x => x.trim());
    if (header.join("|") !== HEADERS.join("|"))
      throw new Error(`En-tête CSV incorrect: ${filename}`);

    const monthData = {};
    for (const line of lines) {
      if (!line.trim()) continue;
      const cols = line.split(",").map(x => x.trim());
      if (cols.length !== 7)
        throw new Error(`Ligne CSV invalide dans ${filename}: ${line}`);

      const day = Number(cols[0]);
      if (!Number.isInteger(day) || day < 1 || day > 31 ||
          monthData[String(day)])
        throw new Error(`Jour invalide ou dupliqué dans ${filename}: ${cols[0]}`);

      monthData[String(day)] = cols.slice(1);
    }
    calendar.push(monthData);
  }

  return validateCalendar(calendar).calendar;
}

function comparable(data) {
  return JSON.stringify({
    calendar: data.calendar,
    iqamaCalendar: data.iqamaCalendar || null
  });
}

function readCalendar(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const checked = validateCalendar(data.calendar, data.iqamaCalendar);
    return { ...data, ...checked };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

function saveCalendar(file, candidate) {
  const checked = validateCalendar(candidate.calendar, candidate.iqamaCalendar);
  const next = {
    version: 1,
    source: candidate.source || "mawaqit",
    mosqueName: candidate.mosqueName || "",
    times: Array.isArray(candidate.times) ? candidate.times.slice() : [],
    mawaqitUrl: candidate.mawaqitUrl || "",
    timezone: candidate.timezone || "Europe/Paris",
    updatedAt: new Date().toISOString(),
    ...checked
  };

  const previous = readCalendar(file);
  if (previous && comparable(previous) === comparable(next))
    return { changed: false, data: previous, backup: null };

  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = null;

  if (previous) {
    const dir = path.join(path.dirname(file), "calendar-backups");
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backup = path.join(dir, `calendar-${stamp}.json`);
    fs.copyFileSync(file, backup);
  }

  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(next, null, 2), {
      encoding: "utf8", mode: 0o600, flag: "wx"
    });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (e) {
    try { fs.unlinkSync(temp); } catch (_) {}
    if (backup) {
      try { fs.unlinkSync(backup); } catch (_) {}
    }
    throw e;
  }

  return { changed: true, data: next, backup };
}

function rollbackCalendar(file, backup) {
  if (backup) {
    if (!fs.existsSync(backup)) throw new Error("Backup introuvable pour rollback");
    const temp = file + ".rollback.tmp";
    fs.copyFileSync(backup, temp);
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
    fs.unlinkSync(backup);
    return;
  }
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
}

module.exports = {
  validateCalendar,
  parseCsvBatch,
  readCalendar,
  saveCalendar,
  rollbackCalendar
};
