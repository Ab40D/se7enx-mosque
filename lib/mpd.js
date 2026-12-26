'use strict';
// MPD (Music Player Daemon) direct control via TCP protocol.
// Default OFF: only used when user enables MPD in settings (with MQTT broker / KNX block).
const net = require('net');
// Neutral defaults (MPD on this machine); set the real addresses in the settings.
const DEFAULTS = { enabled:false, host:'localhost', port:6600, password:'',
  audioBaseUrl:'http://localhost:3000', volumeMode:'prayer', fixedVolume:70,
  restorePrevious:false };
const VOLUME_MODES = ['prayer','fixed','keep'];
function normalizeMpd(saved) {
  const s = (saved && typeof saved === 'object') ? saved : {};
  const port = Number(s.port);
  const fv = Number(s.fixedVolume);
  return {
    enabled: s.enabled === true,
    host: typeof s.host === 'string' && s.host.trim() ? s.host.trim() : DEFAULTS.host,
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULTS.port,
    password: typeof s.password === 'string' ? s.password : '',
    audioBaseUrl: typeof s.audioBaseUrl === 'string' && /^https?:\/\/[^\s]+$/.test(s.audioBaseUrl.trim())
      ? s.audioBaseUrl.trim().replace(/\/+$/, '') : DEFAULTS.audioBaseUrl,
    volumeMode: VOLUME_MODES.includes(s.volumeMode) ? s.volumeMode : DEFAULTS.volumeMode,
    fixedVolume: Number.isFinite(fv) ? Math.max(0, Math.min(100, Math.round(fv))) : DEFAULTS.fixedVolume,
    restorePrevious: s.restorePrevious === true
  };
}
// Public view: never leak the password, only whether one is set.
function publicMpd(mpd) {
  const m = normalizeMpd(mpd);
  return { enabled:m.enabled, host:m.host, port:m.port, audioBaseUrl:m.audioBaseUrl,
    volumeMode:m.volumeMode, fixedVolume:m.fixedVolume, restorePrevious:m.restorePrevious,
    hasPassword: Boolean(m.password) };
}
function validateMpd(input, existing) {
  if (!input || typeof input !== 'object') throw new Error('Paramètres MPD invalides');
  const host = String(input.host ?? DEFAULTS.host).trim();
  if (!host || host.length > 255 || /[\s\/]/.test(host)) throw new Error('Adresse MPD invalide (IP ou nom)');
  const port = Number(input.port ?? DEFAULTS.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port MPD invalide (1-65535)');
  const audioBaseUrl = String(input.audioBaseUrl ?? DEFAULTS.audioBaseUrl).trim().replace(/\/+$/, '');
  let u; try { u = new URL(audioBaseUrl); } catch (_) { throw new Error('URL audio MPD invalide'); }
  if (!['http:','https:'].includes(u.protocol)) throw new Error('URL audio MPD: http/https uniquement');
  // Garde anti "Failed to decode http": l'URL audio doit pointer ce serveur
  // d'adhan (ex. http://se7enx.local:3001), pas l'adresse MPD sans port.
  if (u.hostname === host && !u.port)
    throw new Error('URL audio invalide: ce doit être l\'adresse du serveur d\'adhan avec son port (ex. http://se7enx.local:3001), pas l\'adresse MPD — رابط الصوت لازم يكون عنوان سيرفر الأذان مع البور');
  const volumeMode = input.volumeMode ?? DEFAULTS.volumeMode;
  if (!VOLUME_MODES.includes(volumeMode)) throw new Error('Mode volume MPD invalide');
  const fixedVolume = Number(input.fixedVolume ?? DEFAULTS.fixedVolume);
  if (!Number.isFinite(fixedVolume) || fixedVolume < 0 || fixedVolume > 100)
    throw new Error('Volume MPD fixe invalide (0-100)');
  // Password: empty field keeps the saved one; clearPassword removes it.
  let password = existing && typeof existing.password === 'string' ? existing.password : '';
  if (input.clearPassword === true) password = '';
  else if (typeof input.password === 'string' && input.password !== '') {
    if (input.password.length > 200 || /[\r\n]/.test(input.password))
      throw new Error('Mot de passe MPD invalide');
    password = input.password;
  }
  return normalizeMpd({ enabled: input.enabled === true, host, port, password, audioBaseUrl,
    volumeMode, fixedVolume, restorePrevious: input.restorePrevious === true });
}
function quoteArg(v) { return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }
function authCommands(mpd) { return mpd && mpd.password ? ['password ' + quoteArg(mpd.password)] : []; }
function playCommands(url, volume, mpd) {
  const m = normalizeMpd(mpd || {});
  const cmds = [...authCommands(m), 'clearerror', 'clear', 'add ' + quoteArg(url)];
  if (m.volumeMode === 'fixed') cmds.push('setvol ' + m.fixedVolume);
  else if (m.volumeMode === 'prayer') {
    const vol = Math.max(0, Math.min(100, Math.round(Number(volume) || 0)));
    cmds.push('setvol ' + vol);
  } // 'keep': do not touch MPD volume
  cmds.push('play');
  return cmds;
}
// Runs commands one by one; resolves {ok, version, responses:[linesPerCommand]}.
function runMpdCommands(mpd, commands, opts = {}) {
  const createConnection = opts.createConnection || net.createConnection;
  const timeoutMs = opts.timeoutMs || 5000;
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: mpd.host, port: mpd.port });
    let buf = '', greeted = false, idx = 0, done = false, version = null;
    const responses = commands.map(() => []);
    const warnings = [];
    const tolerate = new Set(opts.tolerateAckFor || []);
    const timer = setTimeout(() => finish(new Error('MPD: délai dépassé (' + mpd.host + ':' + mpd.port + ')')), timeoutMs);
    function finish(err) {
      if (done) return; done = true; clearTimeout(timer);
      try { sock.end(); } catch (_) {}
      err ? reject(err) : resolve({ ok:true, version, commands: commands.length, responses, warnings });
    }
    sock.setEncoding && sock.setEncoding('utf8');
    sock.on('error', e => finish(new Error('MPD injoignable ' + mpd.host + ':' + mpd.port + ' — ' + e.message)));
    sock.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!greeted) {
          if (!line.startsWith('OK MPD')) return finish(new Error('MPD: réponse inattendue « ' + line.slice(0, 60) + ' »'));
          version = line.replace(/^OK MPD\s*/, '') || null;
          greeted = true;
        } else if (line === 'OK') {
          idx++;
        } else if (line.startsWith('ACK')) {
          const cmdName = String(commands[idx] || '').split(' ')[0];
          if (!tolerate.has(cmdName)) return finish(new Error('MPD: ' + line));
          warnings.push(line); idx++; // e.g. setvol ACK No mixer (httpd output): continue to play
        } else {
          if (idx < commands.length) responses[idx].push(line);
          continue;
        }
        if (idx >= commands.length && greeted) return finish(null);
        if (greeted && idx < commands.length) sock.write(commands[idx] + '\n');
      }
    });
  });
}
function parseKeyValues(lines) {
  const out = {};
  for (const line of lines || []) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}
// Read-only connection test: greeting + status + outputs. No playback.
async function testConnection(mpdInput, opts = {}) {
  const mpd = normalizeMpd(mpdInput);
  const cmds = [...authCommands(mpd), 'status', 'outputs'];
  const r = await runMpdCommands(mpd, cmds, opts);
  const statusLines = r.responses[cmds.indexOf('status')] || [];
  const outputLines = r.responses[cmds.indexOf('outputs')] || [];
  const status = parseKeyValues(statusLines);
  const outputs = [];
  let cur = null;
  for (const line of outputLines) {
    const kv = parseKeyValues([line]);
    if (kv.outputid !== undefined) { cur = { id: kv.outputid }; outputs.push(cur); }
    else if (cur && kv.outputname !== undefined) cur.name = kv.outputname;
    else if (cur && kv.outputenabled !== undefined) cur.enabled = kv.outputenabled === '1';
  }
  return { connected:true, version:r.version, host:mpd.host, port:mpd.port,
    state: status.state || null,
    volume: status.volume !== undefined ? Number(status.volume) : null,
    outputs,
    message: 'MPD connecté ✓ ' + mpd.host + ':' + mpd.port +
      (r.version ? ' (version ' + r.version + ')' : '') +
      (status.state ? ' — état: ' + status.state : '') +
      (status.volume !== undefined && Number(status.volume) >= 0 ? ', volume ' + status.volume + '%' : '') +
      (outputs.length ? ', sorties: ' + outputs.map(o => (o.name || o.id) + (o.enabled ? '' : ' (off)')).join(', ') : '') };
}
// Previous-playback snapshot for restorePrevious (in memory only).
const pendingRestore = new Map();
async function playViaMpd(mpdInput, file, volume, opts = {}) {
  const mpd = normalizeMpd(mpdInput);
  // P3: opts.audioPath = signed, short-lived path (MPD cannot send credentials).
  const url = mpd.audioBaseUrl + (typeof opts.audioPath === 'string' && opts.audioPath.startsWith('/audio/')
    ? opts.audioPath : '/audio/' + encodeURIComponent(file));
  if (mpd.restorePrevious) {
    try {
      const cmds = [...authCommands(mpd), 'status', 'currentsong'];
      const r = await runMpdCommands(mpd, cmds, opts);
      const status = parseKeyValues(r.responses[cmds.indexOf('status')]);
      const song = parseKeyValues(r.responses[cmds.indexOf('currentsong')]);
      pendingRestore.set(mpd.host + ':' + mpd.port, {
        volume: status.volume !== undefined ? Number(status.volume) : null,
        file: song.file || null, wasPlaying: status.state === 'play' });
    } catch (_) { /* snapshot best-effort, adhan still plays */ }
  }
  const r = await runMpdCommands(mpd, playCommands(url, volume, mpd),
    { ...opts, tolerateAckFor: ['setvol'] });
  const warnings = r.warnings || [];
  // Verify playback actually started (decode errors surface async as state=stop + error).
  const delay = opts.verifyDelayMs !== undefined ? opts.verifyDelayMs : 1200;
  if (delay > 0) await new Promise(res => setTimeout(res, delay));
  const vcmds = [...authCommands(mpd), 'status'];
  const vr = await runMpdCommands(mpd, vcmds, opts);
  const status = parseKeyValues(vr.responses[vcmds.indexOf('status')]);
  if (status.state !== 'play')
    throw new Error('MPD: lecture non démarrée (état: ' + (status.state || '?') + ')' +
      (status.error ? ' — ' + status.error : ''));
  return { ok:true, url, state: status.state, warnings };
}
async function stopViaMpd(mpdInput, opts = {}) {
  const mpd = normalizeMpd(mpdInput);
  const key = mpd.host + ':' + mpd.port;
  const prev = mpd.restorePrevious ? pendingRestore.get(key) : null;
  const cmds = [...authCommands(mpd), 'stop'];
  if (prev) {
    if (prev.volume !== null && prev.volume >= 0) cmds.push('setvol ' + prev.volume);
    if (prev.wasPlaying && prev.file) cmds.push('clear', 'add ' + quoteArg(prev.file), 'play');
    pendingRestore.delete(key);
  }
  return runMpdCommands(mpd, cmds, { ...opts, tolerateAckFor: ['setvol'] });
}
module.exports = { DEFAULTS, VOLUME_MODES, normalizeMpd, publicMpd, validateMpd, quoteArg,
  playCommands, runMpdCommands, parseKeyValues, testConnection, playViaMpd, stopViaMpd, _pendingRestore: pendingRestore };
