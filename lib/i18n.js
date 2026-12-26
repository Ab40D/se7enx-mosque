'use strict';
// SE7ENX P2 — Internationalization foundation.
//
// Locales: English (en), Arabic (ar, RTL), French (fr).
// Design rules (owner design directive):
//   * Arabic is a first-class product language: professional Modern Standard
//     Arabic, complete RTL support, no decorative religious text.
//   * Religious/operational terminology comes from the shared GLOSSARY below
//     — one reviewed source for both editions and (later) the website.
//   * No hardcoded user-facing strings in new components: UI code references
//     catalog keys (public/locales/<locale>.json), never literals.
//   * Adding a language = adding a catalog + glossary entry; components and
//     the translator are language-agnostic.

const LOCALES = ['en', 'ar', 'fr'];
const RTL_LOCALES = new Set(['ar']);

// Reviewed terminology glossary (owner directive §3). Religious terms use
// established MSA forms; nothing here paraphrases scripture.
const GLOSSARY = {
  en: {
    prayerTimes: 'Prayer Times',
    nextPrayer: 'Next Prayer',
    adhan: 'Adhan',
    iqama: 'Iqama',
    imam: 'Imam',
    muezzin: 'Muezzin',
    jumuah: "Jumu'ah",
    fajr: 'Fajr',
    sunrise: 'Sunrise',
    dhuhr: 'Dhuhr',
    asr: 'Asr',
    maghrib: 'Maghrib',
    isha: 'Isha',
    ramadan: 'Ramadan',
  },
  ar: {
    prayerTimes: 'مواقيت الصلاة',
    nextPrayer: 'الصلاة القادمة',
    adhan: 'الأذان',
    iqama: 'الإقامة',
    imam: 'الإمام',
    muezzin: 'المؤذن',
    jumuah: 'صلاة الجمعة',
    fajr: 'الفجر',
    sunrise: 'الشروق',
    dhuhr: 'الظهر',
    asr: 'العصر',
    maghrib: 'المغرب',
    isha: 'العشاء',
    ramadan: 'رمضان',
  },
  fr: {
    prayerTimes: 'Horaires de prière',
    nextPrayer: 'Prochaine prière',
    adhan: 'Adhan',
    iqama: 'Iqama',
    imam: 'Imam',
    muezzin: 'Muezzin',
    jumuah: 'Jumua',
    fajr: 'Fajr',
    sunrise: 'Chourouk',
    dhuhr: 'Dhuhr',
    asr: 'Asr',
    maghrib: 'Maghrib',
    isha: 'Isha',
    ramadan: 'Ramadan',
  },
};

function isLocale(value) {
  return typeof value === 'string' && LOCALES.includes(value.toLowerCase());
}

// Resolve any user/setting input to a supported locale (default en).
function resolveLocale(value) {
  if (isLocale(value)) return String(value).toLowerCase();
  if (typeof value === 'string' && value.toLowerCase().startsWith('ar')) return 'ar';
  if (typeof value === 'string' && value.toLowerCase().startsWith('fr')) return 'fr';
  if (typeof value === 'string' && value.toLowerCase().startsWith('en')) return 'en';
  return 'en';
}

function dirFor(locale) {
  return RTL_LOCALES.has(resolveLocale(locale)) ? 'rtl' : 'ltr';
}

// Replace {name} placeholders. Missing params are left as-is (visible, honest).
function interpolate(text, params) {
  if (!params || typeof params !== 'object') return text;
  return String(text).replace(/\{(\w+)\}/g, (m, k) =>
    Object.prototype.hasOwnProperty.call(params, k) && params[k] !== undefined ? String(params[k]) : m
  );
}

// Build a translator over a catalog. Lookup: dot path in the locale catalog,
// then the English catalog, then the key itself (visible in review builds).
// Missing keys are counted so tests can enforce catalog parity.
function createTranslator(locale, catalog, fallbackCatalog) {
  const l = resolveLocale(locale);
  function lookup(cat, key) {
    if (!cat) return undefined;
    let cur = cat;
    for (const part of key.split('.')) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = cur[part];
    }
    return typeof cur === 'string' ? cur : undefined;
  }
  const t = (key, params) => {
    const raw = lookup(catalog, key) ?? lookup(fallbackCatalog, key) ?? key;
    return interpolate(raw, params);
  };
  t.locale = l;
  t.dir = dirFor(l);
  return t;
}

// Collect all leaf-key paths of a catalog object ("a.b.c").
function catalogKeys(cat, prefix = '', out = []) {
  for (const [k, v] of Object.entries(cat || {})) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') catalogKeys(v, path, out);
    else out.push(path);
  }
  return out;
}

module.exports = { LOCALES, RTL_LOCALES, GLOSSARY, isLocale, resolveLocale, dirFor, interpolate, createTranslator, catalogKeys };
