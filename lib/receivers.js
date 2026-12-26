'use strict';
// Network Audio Receivers discovery + sending, Node stdlib only.
// Honest evidence rule: a protocol is only claimed when a real signal proved
// it (mDNS DNS-SD record, SSDP description with the service, or a TCP/HTTP
// probe answer identifying the protocol). Nothing is guessed from an open
// port alone. Sending is implemented for MPD (lib/mpd), MQTT (server) and
// DLNA/UPnP AVTransport (here); other protocols are discovered-only.
// Destination filter: a device is shown only with a VERIFIED audio-receiver
// service. Classification per protocol: verified / detected_not_verified /
// not_receiver. mDNS presence or an open port alone never verifies.
const dgram = require('dgram');
const net = require('net');
const http = require('http');
const https = require('https');

const PROTOCOLS = {
  mpd: { label: 'MPD', sendable: true },
  mqtt: { label: 'MQTT (Home Assistant)', sendable: true },
  dlna: { label: 'DLNA / UPnP', sendable: true },
  openhome: { label: 'OpenHome', sendable: false },
  airplay: { label: 'AirPlay / RAOP', sendable: false },
  cast: { label: 'Chromecast (Cast)', sendable: false },
  sendspin: { label: 'Sendspin', sendable: false },
  snapcast: { label: 'Snapcast', sendable: false },
  spotify: { label: 'Spotify Connect', sendable: false },
  'music-assistant': { label: 'Music Assistant', sendable: false },
  bluetooth: { label: 'Bluetooth', sendable: false }
};
const SENDABLE = Object.keys(PROTOCOLS).filter(k => PROTOCOLS[k].sendable);

// mDNS service type -> protocol id. A protocol is claimed only if the
// service actually answers on the LAN.
const SERVICE_TYPES = {
  '_airplay._tcp': 'airplay',
  '_raop._tcp': 'airplay',
  '_googlecast._tcp': 'cast',
  '_spotify-connect._tcp': 'spotify',
  '_sendspin._tcp': 'sendspin',
  '_sendspin-server._tcp': 'sendspin',
  '_sendspin-client._tcp': 'sendspin',
  '_mpd._tcp': 'mpd',
  '_snapcast._tcp': 'snapcast',
  '_music-assistant._tcp': 'music-assistant',
  '_mass._tcp': 'music-assistant'
};
const SCAN_SCOPE = 'mDNS/DNS-SD + SSDP (multicast LAN) + vérification des services récepteurs ' +
  '(MPD, DLNA/OpenHome, AirPlay/RAOP, Cast, Sendspin, Spotify) sur les adresses découvertes ou configurées ' +
  '— aucun balayage de sous-réseau, Bluetooth non recherché (pas d\'adaptateur)';
// mDNS service role: a server/controller advertisement is NOT a receiver.
const SERVICE_ROLE = {
  '_sendspin-server._tcp': 'server', '_mass._tcp': 'controller',
  '_music-assistant._tcp': 'controller', '_snapcast._tcp': 'server'
};
const VERIFIED = 'verified', DETECTED = 'detected_not_verified', NOT_RECEIVER = 'not_receiver';
function classifyDevice(d) {
  const ps = (d && d.protocols) || [];
  if (ps.some(x => x.verification === VERIFIED)) return VERIFIED;
  if (ps.some(x => x.verification === DETECTED)) return DETECTED;
  return NOT_RECEIVER;
}
function annotateDevice(d) {
  d.classification = classifyDevice(d);
  d.receivingState = d.classification === VERIFIED
    ? (d.online ? 'ready' : 'offline') : d.classification;
  return d;
}
function filterVerifiedReceivers(devices) {
  return (devices || []).filter(d => classifyDevice(d) === VERIFIED);
}

function slug(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'device';
}
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h === '::1') return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  return /^(fe[89ab]|f[cd])/.test(h); // IPv6 link-local / ULA
}

// ---------- Destination model {deviceId, protocol, address, name} ----------
function mpdCfgOf(v) {
  if (v && typeof v === 'object') return {
    enabled: v.enabled === true,
    host: typeof v.host === 'string' && v.host.trim() ? v.host.trim() : 'localhost',
    port: Number.isInteger(Number(v.port)) && Number(v.port) >= 1 && Number(v.port) <= 65535 ? Number(v.port) : 6600
  };
  return { enabled: v === true, host: 'localhost', port: 6600 };
}
function defaultDestination(mpdCfgOrBool) {
  const m = mpdCfgOf(mpdCfgOrBool);
  if (m.enabled) return { deviceId: 'mpd-' + slug(m.host) + '-' + m.port, protocol: 'mpd',
    address: m.host + ':' + m.port, name: 'MPD ' + m.host };
  return { deviceId: 'home-assistant-mqtt', protocol: 'mqtt', address: 'audio/play',
    name: 'Home Assistant (MQTT)' };
}
function normalizeDestination(raw, mpdCfgOrBool) {
  if (typeof raw === 'string') { // legacy 'mpd' | 'mqtt'
    if (raw === 'mqtt') return { deviceId: 'home-assistant-mqtt', protocol: 'mqtt',
      address: 'audio/play', name: 'Home Assistant (MQTT)' };
    if (raw === 'mpd') { const m = mpdCfgOf(mpdCfgOrBool);
      return { deviceId: 'mpd-' + slug(m.host) + '-' + m.port, protocol: 'mpd',
        address: m.host + ':' + m.port, name: 'MPD ' + m.host }; }
    return defaultDestination(mpdCfgOrBool);
  }
  if (raw && typeof raw === 'object' && PROTOCOLS[String(raw.protocol || '').toLowerCase()]) {
    const protocol = String(raw.protocol).toLowerCase();
    const address = typeof raw.address === 'string' ? raw.address.trim().slice(0, 500) : '';
    const deviceId = typeof raw.deviceId === 'string' && /^[A-Za-z0-9._-]{1,120}$/.test(raw.deviceId)
      ? raw.deviceId : slug(protocol + '-' + (address || raw.name || 'device'));
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 80) : '';
    return { deviceId, protocol, address, name };
  }
  return defaultDestination(mpdCfgOrBool);
}
function validateDestination(raw, key, mpdCfgOrBool) {
  if (raw === undefined || raw === null) return defaultDestination(mpdCfgOrBool);
  if (typeof raw === 'string') {
    if (!['mpd', 'mqtt'].includes(raw)) throw new Error('audio destination invalide: ' + key);
    return normalizeDestination(raw, mpdCfgOrBool);
  }
  if (typeof raw !== 'object') throw new Error('audio destination invalide: ' + key);
  const protocol = String(raw.protocol || '').toLowerCase();
  if (!PROTOCOLS[protocol]) throw new Error('audio destination protocole inconnu: ' + key);
  if (!PROTOCOLS[protocol].sendable)
    throw new Error('Destination ' + PROTOCOLS[protocol].label +
      ' : découvert — envoi non encore supporté, choisir MPD, DLNA ou Home Assistant (MQTT) (' + key + ')');
  if (typeof raw.deviceId !== 'string' || !/^[A-Za-z0-9._-]{1,120}$/.test(raw.deviceId))
    throw new Error('audio destination appareil invalide: ' + key);
  const address = typeof raw.address === 'string' ? raw.address.trim() : '';
  if (!address || address.length > 500 || /[\s\x00-\x1f]/.test(address))
    throw new Error('audio destination adresse invalide: ' + key);
  if (protocol === 'mpd') {
    const m = address.match(/^([A-Za-z0-9._-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})$/);
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535)
      throw new Error('audio destination MPD adresse:port invalide: ' + key);
  } else if (protocol === 'dlna') {
    let u; try { u = new URL(address); } catch (_) { throw new Error('audio destination DLNA URL invalide: ' + key); }
    if (!['http:', 'https:'].includes(u.protocol) || !isPrivateHost(u.hostname))
      throw new Error('audio destination DLNA: URL locale (LAN) uniquement: ' + key);
  } else if (protocol === 'mqtt') {
    if (!/^[A-Za-z0-9._/-]+$/.test(address) || address.includes('+') || address.includes('#'))
      throw new Error('audio destination MQTT topic invalide: ' + key);
  }
  return normalizeDestination({ ...raw, protocol, address }, mpdCfgOrBool);
}

// ---------- mDNS / DNS-SD ----------
function encodeName(name) {
  const parts = String(name).replace(/\.$/, '').split('.');
  const bufs = [];
  for (const p of parts) { const b = Buffer.from(p, 'utf8'); bufs.push(Buffer.from([b.length]), b); }
  bufs.push(Buffer.from([0]));
  return Buffer.concat(bufs);
}
function buildMdnsQuery(serviceTypes, opts = {}) {
  const types = serviceTypes && serviceTypes.length ? serviceTypes : Object.keys(SERVICE_TYPES);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(opts.id || 0, 0);
  header.writeUInt16BE(0, 2); // standard query
  header.writeUInt16BE(types.length, 4);
  const questions = types.map(t => {
    const q = Buffer.alloc(4);
    q.writeUInt16BE(12, 0); // PTR
    q.writeUInt16BE(opts.unicastResponse ? 0x8001 : 0x0001, 2); // QU bit + IN
    return Buffer.concat([encodeName(t + '.local'), q]);
  });
  return Buffer.concat([header, ...questions]);
}
function readName(buf, offset, depth = 0) {
  const labels = [];
  let pos = offset, jumped = false, next = offset, guard = 0;
  while (pos < buf.length && guard++ < 128) {
    const len = buf[pos];
    if (len === 0) { if (!jumped) next = pos + 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length || depth > 16) break;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) next = pos + 2;
      jumped = true; pos = ptr; continue;
    }
    if (pos + 1 + len > buf.length) break;
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next };
}
const RTYPE = { 1: 'A', 5: 'CNAME', 12: 'PTR', 16: 'TXT', 28: 'AAAA', 33: 'SRV' };
function parseDnsPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { records: [] };
  const qd = buf.readUInt16BE(4), an = buf.readUInt16BE(6),
    ns = buf.readUInt16BE(8), ar = buf.readUInt16BE(10);
  let pos = 12;
  const records = [];
  for (let i = 0; i < qd && pos < buf.length; i++) {
    const n = readName(buf, pos); pos = n.next + 4;
  }
  const total = an + ns + ar;
  for (let i = 0; i < total && pos + 10 <= buf.length; i++) {
    const n = readName(buf, pos); pos = n.next;
    if (pos + 10 > buf.length) break;
    const type = buf.readUInt16BE(pos);
    const ttl = buf.readUInt32BE(pos + 4);
    const rdlen = buf.readUInt16BE(pos + 8);
    const rdata = pos + 10;
    if (rdata + rdlen > buf.length) break;
    const rec = { name: n.name, type: RTYPE[type] || String(type), ttl };
    try {
      if (type === 12 || type === 5) rec.target = readName(buf, rdata).name;
      else if (type === 33 && rdlen >= 7) {
        rec.priority = buf.readUInt16BE(rdata); rec.weight = buf.readUInt16BE(rdata + 2);
        rec.port = buf.readUInt16BE(rdata + 4); rec.target = readName(buf, rdata + 6).name;
      } else if (type === 16) {
        rec.txt = {}; rec.strings = [];
        let p = rdata;
        while (p < rdata + rdlen) {
          const l = buf[p]; if (p + 1 + l > rdata + rdlen) break;
          const s = buf.toString('utf8', p + 1, p + 1 + l); rec.strings.push(s);
          const eq = s.indexOf('=');
          if (eq > 0) rec.txt[s.slice(0, eq).toLowerCase()] = s.slice(eq + 1);
          else if (s) rec.txt[s.toLowerCase()] = '';
          p += 1 + l;
        }
      } else if (type === 1 && rdlen === 4) {
        rec.address = [buf[rdata], buf[rdata + 1], buf[rdata + 2], buf[rdata + 3]].join('.');
      } else if (type === 28 && rdlen === 16) {
        const parts = [];
        for (let j = 0; j < 16; j += 2) parts.push(buf.readUInt16BE(rdata + j).toString(16));
        rec.address = parts.join(':');
      }
    } catch (_) { /* one bad record must not kill the packet */ }
    records.push(rec);
    pos = rdata + rdlen;
  }
  return { records };
}
function unescapeInstance(s) {
  return String(s || '').replace(/\\(\d{3})/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/\\(.)/g, '$1');
}
function serviceOf(name) {
  const lower = String(name || '').toLowerCase().replace(/\.local$/, '');
  for (const svc of Object.keys(SERVICE_TYPES)) {
    if (lower === svc || lower.endsWith('.' + svc)) return svc;
  }
  return null;
}
function inferType(protocol, txt, model) {
  const m = String(model || (txt && (txt.md || txt.model)) || '');
  if (/appletv/i.test(m)) return 'Apple TV';
  if (/homepod/i.test(m)) return 'HomePod';
  if (/chromecast|google home|nest/i.test(m)) return 'Chromecast / Google';
  if (/\btv\b|television|bravia|webos|tizen/i.test(m)) return 'Smart TV';
  if (txt && /hifi|renderer|speaker|enceinte/i.test(txt.fn || txt.name || '')) return 'Enceinte / HiFi';
  return { airplay: 'AirPlay', cast: 'Chromecast / Cast', mpd: 'MPD',
    snapcast: 'Snapcast', sendspin: 'Sendspin', spotify: 'Spotify Connect',
    'music-assistant': 'Music Assistant', dlna: 'Lecteur DLNA' }[protocol] || 'Récepteur audio';
}
// Records (with optional fromIp) -> device list, one per service instance.
function mdnsRecordsToDevices(records, nowIso) {
  const now = nowIso || new Date().toISOString();
  const srvByInstance = new Map(), txtByInstance = new Map(), aByHost = new Map();
  const instances = new Map(); // instanceName -> {service, fromIp}
  for (const r of records || []) {
    if (r.type === 'A' && r.address) {
      const host = r.name.toLowerCase();
      if (!aByHost.has(host)) aByHost.set(host, r.address);
    } else if (r.type === 'PTR' && r.target) {
      const svc = serviceOf(r.name);
      if (svc) instances.set(r.target, { service: svc, fromIp: r.fromIp || null });
    } else if (r.type === 'SRV') {
      srvByInstance.set(r.name, r);
      const svc = serviceOf(r.name);
      if (svc && !instances.has(r.name)) instances.set(r.name, { service: svc, fromIp: r.fromIp || null });
    } else if (r.type === 'TXT') {
      txtByInstance.set(r.name, r);
      const svc = serviceOf(r.name);
      if (svc && !instances.has(r.name)) instances.set(r.name, { service: svc, fromIp: r.fromIp || null });
    }
  }
  const devices = [];
  for (const [instance, info] of instances) {
    const protocol = SERVICE_TYPES[info.service];
    const srv = srvByInstance.get(instance);
    const txt = (txtByInstance.get(instance) || {}).txt || {};
    const host = srv && srv.target ? srv.target : '';
    const ip = (host && aByHost.get(host.toLowerCase())) || info.fromIp || null;
    const instNoLocal = instance.replace(/\.local$/i, '');
    let name = unescapeInstance(instNoLocal.toLowerCase().endsWith('.' + info.service)
      ? instNoLocal.slice(0, instNoLocal.length - info.service.length - 1) : instNoLocal);
    if (protocol === 'airplay') name = name.replace(/^[0-9A-Fa-f]{12}@/, '');
    name = txt.fn || txt.name || name || host.replace(/\.local$/i, '') || 'Récepteur';
    const model = txt.md || txt.model || '';
    const port = srv && srv.port ? srv.port : null;
    const address = protocol === 'mpd' && ip && port ? ip + ':' + port
      : (ip && port ? ip + ':' + port : (ip || host));
    devices.push(annotateDevice({
      id: ip ? 'dev-' + slug(ip) : 'dev-' + slug(name + '-' + protocol),
      name, ip: ip || null, type: inferType(protocol, txt, model),
      model: (model && !/^\d+,\d+$/.test(model)) ? model : null, manufacturer: txt.manufacturer || null,
      stableId: txt.deviceid || txt.id || txt.mac || null,
      protocols: [{ id: protocol, label: PROTOCOLS[protocol].label,
        sendable: PROTOCOLS[protocol].sendable && (protocol !== 'mpd' || Boolean(ip && port)),
        address, evidence: 'mDNS ' + info.service, service: info.service,
        host: host || null, port, txt,
        verification: SERVICE_ROLE[info.service] ? NOT_RECEIVER : DETECTED,
        reason: SERVICE_ROLE[info.service]
          ? 'service ' + SERVICE_ROLE[info.service] + ' (' + info.service + '), pas un récepteur audio'
          : 'mDNS seul insuffisant — vérification du service requise' }],
      sources: ['mDNS ' + info.service], lastSeen: now, online: true
    }));
  }
  return devices;
}

// ---------- SSDP / DLNA ----------
function buildSsdpSearch(st) {
  return ['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900',
    'MAN: "ssdp:discover"', 'MX: 2', 'ST: ' + st, '', ''].join('\r\n');
}
function parseSsdpResponse(text, fromIp) {
  const headers = {};
  for (const line of String(text || '').split(/\r?\n/).slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  if (!headers.location) return null;
  return { location: headers.location, st: headers.st || '', usn: headers.usn || '',
    server: headers.server || '', fromIp: fromIp || null };
}
function xmlTag(xml, tag) {
  const m = String(xml || '').match(new RegExp('<(?:[A-Za-z0-9_-]+:)?' + tag + '[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?' + tag + '>', 'i'));
  return m ? decodeXml(m[1].trim()) : '';
}
function decodeXml(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}
function xmlEscape(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
// Description XML -> device with classification. DLNA verified only for a
// MediaRenderer exposing AVTransport + RenderingControl control URLs.
// MediaServer / ControlPoint / gateway = not_receiver (kept in discovery DB,
// hidden from Destination). OpenHome verified with Playlist + Volume/Product.
function parseDescriptionXml(xml, location, nowIso) {
  const now = nowIso || new Date().toISOString();
  let loc; try { loc = new URL(location); } catch (_) { return null; }
  const friendly = xmlTag(xml, 'friendlyName');
  const model = xmlTag(xml, 'modelName') || xmlTag(xml, 'modelDescription');
  const manufacturer = xmlTag(xml, 'manufacturer');
  const deviceTypes = [...String(xml || '').matchAll(/<deviceType>([^<]+)<\/deviceType>/gi)].map(m => m[1]);
  const udn = xmlTag(xml, 'UDN');
  const services = {};
  const serviceBlocks = String(xml || '').match(/<service>[\s\S]*?<\/service>/gi) || [];
  for (const block of serviceBlocks) {
    const st = xmlTag(block, 'serviceType');
    const control = xmlTag(block, 'controlURL');
    let controlUrl = '';
    if (control) { try { controlUrl = new URL(control, loc).toString(); } catch (_) {} }
    if (st) services[st.toLowerCase()] = controlUrl;
  }
  const svc = re => {
    const k = Object.keys(services).find(x => re.test(x));
    return k ? services[k] : null;
  };
  const avTransport = svc(/AVTransport/i);
  const rendering = svc(/RenderingControl/i);
  const ohPlaylist = svc(/av-openhome-org:service:Playlist/i);
  const ohVolume = svc(/av-openhome-org:service:(Volume|Product)/i);
  const isRenderer = deviceTypes.some(t => /MediaRenderer/i.test(t));
  const isServer = deviceTypes.some(t => /MediaServer/i.test(t));
  const isControlPoint = deviceTypes.some(t => /ControlPoint/i.test(t));
  const protocols = [];
  if (isRenderer && avTransport && rendering) {
    protocols.push({ id: 'dlna', label: PROTOCOLS.dlna.label, sendable: true,
      address: avTransport, verification: VERIFIED,
      evidence: 'SSDP MediaRenderer + AVTransport + RenderingControl',
      reason: 'MediaRenderer avec AVTransport et RenderingControl' });
  } else if (isRenderer || avTransport) {
    protocols.push({ id: 'dlna', label: PROTOCOLS.dlna.label, sendable: false,
      address: avTransport || location, verification: DETECTED,
      evidence: 'SSDP ' + (deviceTypes[0] || 'description'),
      reason: !isRenderer ? 'AVTransport sans deviceType MediaRenderer'
        : !avTransport ? 'MediaRenderer sans AVTransport'
        : 'MediaRenderer sans RenderingControl' });
  } else {
    protocols.push({ id: 'dlna', label: PROTOCOLS.dlna.label, sendable: false,
      address: location, verification: NOT_RECEIVER,
      evidence: 'SSDP ' + (deviceTypes[0] || 'description'),
      reason: isServer ? 'MediaServer (source), pas un récepteur'
        : isControlPoint ? 'Control Point (contrôleur), pas un récepteur'
        : 'aucun service de réception audio dans la description' });
  }
  if (ohPlaylist && ohVolume) {
    protocols.push({ id: 'openhome', label: PROTOCOLS.openhome.label, sendable: false,
      address: ohPlaylist, verification: VERIFIED,
      evidence: 'SSDP OpenHome Playlist + Volume/Product',
      reason: 'services OpenHome Playlist et Volume/Product présents' });
  } else if (ohPlaylist || ohVolume) {
    protocols.push({ id: 'openhome', label: PROTOCOLS.openhome.label, sendable: false,
      address: ohPlaylist || ohVolume, verification: DETECTED,
      evidence: 'SSDP OpenHome partiel',
      reason: 'OpenHome incomplet (Playlist + Volume/Product requis)' });
  }
  const ip = net.isIP(loc.hostname) ? loc.hostname : null;
  const name = friendly || model || ('DLNA ' + loc.hostname);
  const type = /hifi|renderer|speaker|enceinte/i.test(name) ? 'Enceinte / HiFi (DLNA)'
    : /\btv\b|television|bravia|webos|tizen|lg|sony|samsung|philips/i.test(model + ' ' + manufacturer + ' ' + name)
    ? 'Smart TV (DLNA)' : isServer ? 'MediaServer DLNA' : 'Lecteur DLNA';
  return annotateDevice({
    id: ip ? 'dev-' + slug(ip) : 'dev-' + slug(udn || name),
    name, ip, type, model: model || null, manufacturer: manufacturer || null,
    stableId: udn || null, protocols,
    sources: ['SSDP'], lastSeen: now, online: true
  });
}

// ---------- Merge / dedupe ----------
function nameScore(d) {
  let s = 0;
  const n = String(d.name || '');
  if (n && !/\.local$/i.test(n)) s += 2;
  if (n && !/^[0-9a-f:.-]+$/i.test(n)) s += 2;
  if (d.model) s += 1;
  if (d.sources && d.sources.includes('SSDP')) s += 1; // friendlyName is usually best
  return s;
}
function mergeDevices(list) {
  const byKey = new Map();
  for (const d of list || []) {
    if (!d) continue;
    const key = d.ip ? 'ip:' + d.ip : 'name:' + slug(d.name);
    const cur = byKey.get(key);
    if (!cur) {
      byKey.set(key, { ...d, protocols: [...(d.protocols || [])], sources: [...(d.sources || [])] });
      continue;
    }
    if (nameScore(d) > nameScore(cur)) { cur.name = d.name; }
    if (!cur.model && d.model) cur.model = d.model;
    if (!cur.manufacturer && d.manufacturer) cur.manufacturer = d.manufacturer;
    if (!cur.stableId && d.stableId) cur.stableId = d.stableId;
    if (cur.type === 'Récepteur audio' && d.type) cur.type = d.type;
    else if (/Smart TV|Apple TV|HomePod|Enceinte/.test(d.type || '') && !/Smart TV|Apple TV|HomePod|Enceinte/.test(cur.type || '')) cur.type = d.type;
    if (d.lastSeen > cur.lastSeen) cur.lastSeen = d.lastSeen;
    cur.online = cur.online || d.online;
    for (const s of d.sources || []) if (!cur.sources.includes(s)) cur.sources.push(s);
    for (const p of d.protocols || []) {
      const existing = cur.protocols.find(x => x.id === p.id);
      if (!existing) cur.protocols.push(p);
      else if (p.verification === VERIFIED && existing.verification !== VERIFIED) Object.assign(existing, p);
      else if (p.sendable && !existing.sendable && existing.verification === p.verification) Object.assign(existing, p);
      else if (p.evidence && !existing.evidence.includes(p.evidence)) existing.evidence += ' + ' + p.evidence;
    }
  }
  const out = [...byKey.values()].map(annotateDevice);
  for (const d of out) d.protocols.sort((a, b) =>
    (b.sendable - a.sendable) || a.label.localeCompare(b.label));
  out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return out;
}

// ---------- TCP / HTTP probes (evidence only) ----------
function tcpProbe(host, port, send, expect, timeoutMs = 800) {
  return new Promise(resolve => {
    let done = false, buf = '';
    const sock = net.createConnection({ host, port });
    const finish = v => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(null));
    sock.on('error', () => finish(null));
    sock.on('connect', () => { if (send) sock.write(send); });
    sock.on('data', chunk => {
      buf += chunk.toString('utf8');
      const v = expect(buf);
      if (v) finish(v);
      else if (buf.length > 8192) finish(null);
    });
    sock.on('close', () => finish(expect(buf)));
  });
}
function probeMpd(host, port = 6600, timeoutMs) {
  return tcpProbe(host, port, null, buf => {
    const m = buf.match(/^OK MPD\s*([^\r\n]*)/);
    return m ? { version: m[1].trim() || null } : null;
  }, timeoutMs);
}
function probeSnapcast(host, port = 1705, timeoutMs) {
  const req = JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'Server.GetStatus' }) + '\r\n';
  return tcpProbe(host, port, req, buf => {
    try {
      const j = JSON.parse(buf.split(/\r?\n/).find(l => l.trim().startsWith('{')) || '');
      if (j && j.result && (j.result.server || j.result.clients)) return { ok: true };
    } catch (_) {}
    return null;
  }, timeoutMs);
}
function httpGet(url, timeoutMs = 2000, maxBytes = 262144) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, { timeout: timeoutMs, headers: { 'User-Agent': 'SalatAdhan/1.0' } }, res => {
      let size = 0; const chunks = [];
      res.on('data', c => { size += c.length; if (size <= maxBytes) chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}
async function probeMusicAssistant(host, port = 8095, timeoutMs = 1500) {
  try {
    const r = await httpGet('http://' + host + ':' + port + '/', timeoutMs, 65536);
    if (r.status >= 200 && r.status < 400 && /music assistant/i.test(r.body)) return { ok: true };
  } catch (_) {}
  return null;
}

function tcpConnect(host, port, timeoutMs = 900) {
  return new Promise(resolve => {
    if (!host || !port) return resolve(false);
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = v => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on('error', () => finish(false));
    sock.on('connect', () => finish(true));
  });
}
// WebSocket upgrade probe (Sendspin player endpoint): 101 = service answers.
function wsProbe(host, port, path, timeoutMs = 1500) {
  return new Promise(resolve => {
    if (!host || !port) return resolve(false);
    const sock = net.createConnection({ host, port });
    let done = false, buf = '';
    const finish = v => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.on('error', () => finish(false));
    sock.on('connect', () => sock.write(
      'GET ' + (path || '/sendspin') + ' HTTP/1.1\r\nHost: ' + host + ':' + port +
      '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + require('node:crypto').randomBytes(16).toString('base64') + '\r\nSec-WebSocket-Version: 13\r\n\r\n'));
    sock.on('data', c => { buf += c.toString('utf8');
      if (/^HTTP\/1\.[01] 101/.test(buf)) finish(true);
      else if (buf.includes('\r\n\r\n') || buf.length > 4096) finish(false); });
  });
}
// MPD greeting + status (auth-aware when password supplied for configured MPD).
function probeMpdStatus(host, port = 6600, password = '', timeoutMs = 2500) {
  return new Promise(resolve => {
    const sock = net.createConnection({ host, port });
    let done = false, buf = '', version = null, state = null, sentStatus = false;
    const finish = v => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(version ? { version, state } : null));
    sock.on('error', () => finish(null));
    sock.on('data', c => {
      buf += c.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!version) {
          const m = line.match(/^OK MPD\s*(.*)$/);
          if (!m) return finish(null);
          version = m[1].trim() || 'MPD';
          if (password) sock.write('password "' +
            String(password).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"\n');
          else { sock.write('status\n'); sentStatus = true; }
        } else if (password && !sentStatus) {
          if (line === 'OK' || line.startsWith('ACK')) { sock.write('status\n'); sentStatus = true; }
        } else if (line.startsWith('state:')) state = line.slice(6).trim();
        else if (line === 'OK' && sentStatus) return finish({ version, state });
        else if (line.startsWith('ACK') && sentStatus) return finish({ version, state, statusError: line });
      }
    });
  });
}
function txtHas(txt, keys) { return keys.some(k => txt && txt[k]); }
// Verification probes: upgrade detected protocols to verified only with
// service evidence + a live answer. opts: {mpdConfig, probes:{...} for tests}
async function verifyReceivers(devices, opts = {}) {
  const mpdCfg = mpdCfgOf(opts.mpdConfig);
  const mpdPassword = opts.mpdConfig && typeof opts.mpdConfig.password === 'string'
    ? opts.mpdConfig.password : '';
  const P = Object.assign({ tcpConnect, wsProbe, probeMpdStatus }, opts.probes || {});
  await Promise.all((devices || []).map(async d => {
    await Promise.all((d.protocols || []).map(async pr => {
      if (pr.verification === VERIFIED || pr.verification === NOT_RECEIVER) return;
      const ip = d.ip, port = pr.port || null, txt = pr.txt || {};
      const fail = reason => { pr.verification = DETECTED; pr.reason = reason; };
      const ok = (evidence, reason) => { pr.verification = VERIFIED;
        pr.evidence += ' + ' + evidence; pr.reason = reason; };
      try {
        if (pr.id === 'mpd') {
          const host = ip || mpdCfg.host, p = port || mpdCfg.port;
          const r = await P.probeMpdStatus(host, p,
            host === mpdCfg.host && p === mpdCfg.port ? mpdPassword : '');
          if (r) { pr.address = host + ':' + p; pr.sendable = true;
            ok('greeting OK MPD ' + r.version + (r.state ? ', status state=' + r.state : ''),
              'serveur MPD répond (greeting' + (r.state ? ' + status' : '') + ')'); }
          else fail('service MPD annoncé mais aucune réponse greeting');
        } else if (pr.id === 'airplay') {
          const isRaop = pr.service === '_raop._tcp';
          const txtOk = isRaop ? txtHas(txt, ['et', 'sr', 'cn', 'tp'])
            : txtHas(txt, ['deviceid', 'features', 'model', 'pi']);
          if (!txtOk) return fail('TXT ' + (isRaop ? 'RAOP' : 'AirPlay') + ' insuffisant');
          if (!ip || !port || !(await P.tcpConnect(ip, port)))
            return fail('service ' + (isRaop ? 'RAOP' : 'AirPlay') + ' annoncé, port SRV injoignable');
          ok('TXT ' + (isRaop ? 'RAOP (et/sr)' : 'AirPlay (deviceid/features)') +
            ' + TCP ' + port + ' répond',
            'récepteur ' + (isRaop ? 'RAOP' : 'AirPlay') + ' vérifié');
        } else if (pr.id === 'cast') {
          if (!txt.id || !(txt.fn || txt.md)) return fail('TXT Cast sans id/fn/md');
          if (!ip || !port || !(await P.tcpConnect(ip, port)))
            return fail('service Cast annoncé, port SRV injoignable');
          ok('TXT Cast id/fn/md + TCP ' + port + ' répond', 'récepteur Cast vérifié');
        } else if (pr.id === 'spotify') {
          if (!txtHas(txt, ['version', 'cpath', 'stack', 'deviceid']))
            return fail('TXT Spotify Connect insuffisant');
          if (!ip || !port || !(await P.tcpConnect(ip, port)))
            return fail('service Spotify Connect annoncé, port SRV injoignable');
          ok('TXT Spotify Connect + TCP ' + port + ' répond', 'récepteur Spotify Connect vérifié');
        } else if (pr.id === 'sendspin') {
          if (pr.service === '_sendspin-server._tcp') {
            pr.verification = NOT_RECEIVER;
            pr.reason = 'serveur Sendspin (source/contrôle), pas un récepteur'; return;
          }
          const path = txt.path || '/sendspin';
          if (!ip || !port || !(await P.wsProbe(ip, port, path)))
            return fail('service Sendspin annoncé, WebSocket ' + path + ' sans réponse 101');
          ok('WebSocket ' + path + ' 101', 'lecteur/récepteur Sendspin vérifié');
        } else if (pr.id === 'snapcast') {
          fail('Snapcast: serveur/contrôle détecté, aucun client vérifiable (1705 = contrôle serveur)');
        } else if (pr.id === 'music-assistant') {
          pr.verification = NOT_RECEIVER;
          pr.reason = 'Music Assistant = serveur/contrôleur, pas un récepteur';
        }
      } catch (e) { fail('vérification impossible: ' + e.message); }
    }));
    annotateDevice(d);
  }));
  return devices;
}

// ---------- Discovery scan ----------
function mdnsDiscover(timeoutMs, errors) {
  return new Promise(resolve => {
    const records = [];
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); }
    catch (e) { errors.push('mDNS: ' + e.message); return resolve(records); }
    let done = false;
    const finish = () => { if (done) return; done = true; try { sock.close(); } catch (_) {} resolve(records); };
    sock.on('error', e => { errors.push('mDNS: ' + e.message); finish(); });
    sock.on('message', (msg, rinfo) => {
      try {
        for (const r of parseDnsPacket(msg).records) { r.fromIp = rinfo.address; records.push(r); }
      } catch (_) {}
    });
    sock.bind(0, () => {
      try { sock.setMulticastTTL(2); } catch (_) {}
      const sendAll = () => {
        for (const qu of [true, false]) {
          const pkt = buildMdnsQuery(null, { unicastResponse: qu });
          sock.send(pkt, 5353, '224.0.0.251', () => {});
        }
      };
      sendAll();
      setTimeout(sendAll, Math.min(900, timeoutMs / 2));
    });
    setTimeout(finish, timeoutMs);
  });
}
function ssdpDiscover(timeoutMs, errors) {
  return new Promise(resolve => {
    const found = new Map(); // location -> parsed
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); }
    catch (e) { errors.push('SSDP: ' + e.message); return resolve([]); }
    let done = false;
    const finish = () => { if (done) return; done = true; try { sock.close(); } catch (_) {} resolve([...found.values()]); };
    sock.on('error', e => { errors.push('SSDP: ' + e.message); finish(); });
    sock.on('message', (msg, rinfo) => {
      const p = parseSsdpResponse(msg.toString('utf8'), rinfo.address);
      if (p && !found.has(p.location)) found.set(p.location, p);
    });
    sock.bind(0, () => {
      const sts = ['urn:schemas-upnp-org:device:MediaRenderer:1',
        'urn:schemas-upnp-org:service:AVTransport:1',
        'urn:schemas-upnp-org:device:MediaServer:1',
        'urn:av-openhome-org:service:Playlist:1',
        'urn:av-openhome-org:service:Product:1'];
      const sendAll = () => { for (const st of sts) sock.send(Buffer.from(buildSsdpSearch(st)), 1900, '239.255.255.250', () => {}); };
      sendAll();
      setTimeout(sendAll, Math.min(900, timeoutMs / 2));
    });
    setTimeout(finish, timeoutMs);
  });
}
// opts: {timeoutMs, mpdConfig:{enabled,host,port}, mqttOnline, probes=true,
//        now: () => ISO string (the server clock; defaults to the host clock)}
async function discoverReceivers(opts = {}) {
  const timeoutMs = opts.timeoutMs || 2800;
  const errors = [];
  const scannedAt = typeof opts.now === 'function' ? opts.now() : new Date().toISOString();
  const [records, ssdpHits] = await Promise.all([
    mdnsDiscover(timeoutMs, errors), ssdpDiscover(timeoutMs, errors)
  ]);
  let devices = mdnsRecordsToDevices(records, scannedAt);
  // SSDP descriptions (LAN only, capped)
  const hits = ssdpHits.filter(h => {
    try { return isPrivateHost(new URL(h.location).hostname); } catch (_) { return false; }
  }).slice(0, 20);
  const described = await Promise.all(hits.map(async h => {
    try {
      const r = await httpGet(h.location, 2000);
      if (r.status >= 200 && r.status < 300) return parseDescriptionXml(r.body, h.location, scannedAt);
    } catch (e) { errors.push('SSDP description ' + h.location + ': ' + e.message); }
    return null;
  }));
  devices = devices.concat(described.filter(Boolean));
  devices = mergeDevices(devices);

  // TCP probes on discovered + configured addresses only.
  const mpdCfg = mpdCfgOf(opts.mpdConfig);
  if (opts.probes !== false) {
    const ips = new Set(devices.map(d => d.ip).filter(Boolean));
    if (mpdCfg.host && net.isIP(mpdCfg.host)) ips.add(mpdCfg.host);
    const probeDevices = [];
    await Promise.all([...ips].map(async ip => {
      const [mpdR, snapR, maR] = await Promise.all([
        probeMpdStatus(ip, ip === mpdCfg.host ? mpdCfg.port : 6600,
          ip === mpdCfg.host && opts.mpdConfig ? (opts.mpdConfig.password || '') : ''),
        probeSnapcast(ip), probeMusicAssistant(ip)
      ]);
      const protocols = [], sources = [];
      if (mpdR) { protocols.push({ id: 'mpd', label: PROTOCOLS.mpd.label, sendable: true,
        address: ip + ':' + (ip === mpdCfg.host ? mpdCfg.port : 6600), verification: VERIFIED,
        reason: 'serveur MPD répond (greeting' + (mpdR.state ? ' + status' : '') + ')',
        evidence: 'TCP greeting OK MPD' + (mpdR.version ? ' ' + mpdR.version : '') +
          (mpdR.state ? ', status state=' + mpdR.state : '') }); sources.push('Sonde TCP MPD'); }
      if (snapR) { protocols.push({ id: 'snapcast', label: PROTOCOLS.snapcast.label, sendable: false,
        address: ip + ':1705', verification: NOT_RECEIVER,
        reason: 'port 1705 = contrôle du serveur Snapcast, pas un client récepteur',
        evidence: 'TCP 1705 JSON-RPC Server.GetStatus' }); sources.push('Sonde TCP Snapcast'); }
      if (maR) { protocols.push({ id: 'music-assistant', label: PROTOCOLS['music-assistant'].label, sendable: false,
        address: ip + ':8095', verification: NOT_RECEIVER,
        reason: 'Music Assistant = serveur/contrôleur, pas un récepteur',
        evidence: 'HTTP 8095 page Music Assistant' }); sources.push('Sonde HTTP Music Assistant'); }
      if (protocols.length) probeDevices.push({ id: 'dev-' + slug(ip),
        name: ip === mpdCfg.host && mpdR ? 'MPD ' + ip : ip, ip,
        type: mpdR ? 'MPD' : (maR ? 'Music Assistant' : 'Snapcast'),
        model: null, manufacturer: null, stableId: null,
        protocols, sources, lastSeen: scannedAt, online: true });
    }));
    devices = mergeDevices(devices.concat(probeDevices));
  }

  if (opts.probes !== false) await verifyReceivers(devices, { mpdConfig: opts.mpdConfig });
  else devices.forEach(annotateDevice);
  // Configured MPD keeps its migrated identity; if the probe/mDNS did not
  // see it, it stays listed as configured-but-not-seen (never silently lost).
  const configuredId = 'mpd-' + slug(mpdCfg.host) + '-' + mpdCfg.port;
  const configured = devices.find(d => d.ip === mpdCfg.host &&
    d.protocols.some(p => p.id === 'mpd'));
  if (configured) {
    configured.id = configuredId;
    if (!configured.sources.includes('MPD configuré')) configured.sources.push('MPD configuré');
  } else if (opts.mpdConfig) {
    devices.push({ id: configuredId, name: 'MPD ' + mpdCfg.host, ip: net.isIP(mpdCfg.host) ? mpdCfg.host : null,
      type: 'MPD', model: null, manufacturer: null, stableId: null, configured: true,
      protocols: [{ id: 'mpd', label: PROTOCOLS.mpd.label, sendable: true,
        address: mpdCfg.host + ':' + mpdCfg.port, verification: DETECTED,
        reason: 'MPD configuré non vu/non vérifié au dernier scan — choix conservé, masqué de Destination',
        evidence: 'MPD configuré — non vu au dernier scan' }],
      sources: ['MPD configuré'], lastSeen: null, online: false,
      classification: DETECTED, receivingState: DETECTED });
  }
  // Virtual Home Assistant (MQTT) receiver: existing behaviour preserved.
  devices.push({ id: 'home-assistant-mqtt', name: 'Home Assistant (MQTT)', ip: null,
    type: 'Home Assistant', model: null, manufacturer: null, stableId: null, virtual: true,
    protocols: [{ id: 'mqtt', label: PROTOCOLS.mqtt.label, sendable: true,
      address: 'audio/play', verification: VERIFIED,
      reason: 'récepteur de commande MQTT Home Assistant',
      evidence: 'Commande MQTT salat/audio/play' }],
    sources: ['Virtuel'], lastSeen: scannedAt, online: opts.mqttOnline !== false,
    classification: VERIFIED,
    receivingState: opts.mqttOnline !== false ? 'ready' : 'offline' });
  devices.forEach(annotateDevice);
  devices.sort((a, b) => (b.online - a.online) || String(a.name).localeCompare(String(b.name)));
  return { scannedAt, scope: SCAN_SCOPE, devices, errors };
}
// Previous active devices missing from a fresh scan become stale (separate
// list, removed from active). Virtual/configured entries are not staled.
function splitStale(previous, current) {
  const currentIds = new Set((current || []).map(d => d.id));
  const currentIps = new Set((current || []).map(d => d.ip).filter(Boolean));
  return (previous || []).filter(d => !d.virtual && !d.configured &&
    !currentIds.has(d.id) && !(d.ip && currentIps.has(d.ip)))
    .map(d => ({ ...d, online: false, stale: true }));
}

// ---------- DLNA AVTransport sending ----------
function dlnaSoapBody(action, inner) {
  return '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    '<u:' + action + ' xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">' +
    inner + '</u:' + action + '></s:Body></s:Envelope>';
}
function didlMetadata(audioUrl, title) {
  const ext = String(audioUrl).split('.').pop().toLowerCase().split(/[?#]/)[0];
  const mime = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg' }[ext] || 'audio/mpeg';
  return '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    '<item id="adhan" parentID="-1" restricted="1"><dc:title>' + xmlEscape(title || 'Adhan') + '</dc:title>' +
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    '<res protocolInfo="http-get:*:' + mime + ':*">' + xmlEscape(audioUrl) + '</res></item></DIDL-Lite>';
}
function httpRequest(url, { method, headers, body }, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { return reject(e); }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers, timeout: timeoutMs }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('DLNA: délai dépassé')));
    req.on('error', reject);
    req.end(body);
  });
}
async function dlnaAction(controlUrl, action, inner, opts = {}) {
  const request = opts.request || httpRequest;
  const body = dlnaSoapBody(action, inner);
  const r = await request(controlUrl, { method: 'POST', body, headers: {
    'Content-Type': 'text/xml; charset="utf-8"',
    SOAPACTION: '"urn:schemas-upnp-org:service:AVTransport:1#' + action + '"',
    'Content-Length': Buffer.byteLength(body)
  } }, opts.timeoutMs);
  const fault = String(r.body || '').match(/<faultstring[^>]*>([\s\S]*?)<\/faultstring>/i) ||
    String(r.body || '').match(/<errorDescription[^>]*>([\s\S]*?)<\/errorDescription>/i);
  if (r.status < 200 || r.status >= 300 || fault)
    throw new Error('DLNA ' + action + ' refusé (HTTP ' + r.status + ')' +
      (fault ? ' — ' + decodeXml(fault[1].trim()) : ''));
  return r;
}
async function playDlna(controlUrl, audioUrl, opts = {}) {
  await dlnaAction(controlUrl, 'SetAVTransportURI',
    '<InstanceID>0</InstanceID><CurrentURI>' + xmlEscape(audioUrl) + '</CurrentURI>' +
    '<CurrentURIMetaData>' + xmlEscape(didlMetadata(audioUrl, opts.title)) + '</CurrentURIMetaData>', opts);
  await dlnaAction(controlUrl, 'Play', '<InstanceID>0</InstanceID><Speed>1</Speed>', opts);
  return { ok: true, controlUrl, audioUrl };
}
async function stopDlna(controlUrl, opts = {}) {
  await dlnaAction(controlUrl, 'Stop', '<InstanceID>0</InstanceID>', opts);
  return { ok: true };
}

module.exports = { PROTOCOLS, SENDABLE, SERVICE_TYPES, SCAN_SCOPE, slug, isPrivateHost,
  defaultDestination, normalizeDestination, validateDestination,
  buildMdnsQuery, parseDnsPacket, mdnsRecordsToDevices,
  buildSsdpSearch, parseSsdpResponse, parseDescriptionXml, mergeDevices, splitStale,
  probeMpd, probeSnapcast, probeMusicAssistant, discoverReceivers,
  VERIFIED, DETECTED, NOT_RECEIVER, classifyDevice, annotateDevice,
  filterVerifiedReceivers, verifyReceivers, tcpConnect, wsProbe, probeMpdStatus,
  dlnaSoapBody, didlMetadata, playDlna, stopDlna, xmlEscape, decodeXml };
