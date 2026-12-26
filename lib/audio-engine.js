'use strict';
// SE7ENX P2 — Audio engine: adhan delivery to network receivers.
//
// Extracted from server.js with identical behavior. Honest-device rules are
// preserved (receivers.js): a destination is only claimed sendable when its
// protocol really is; unsupported protocols are refused explicitly, never
// simulated. Dependencies are injected so the engine is testable without
// touching real devices (DRY_RUN and unit-test mocks).

// deps:
//   getMpd()            -> current MPD config (live reference)
//   normalizeDest(d, m) -> receivers.normalizeDestination
//   playViaMpd(cfg, file, volume, {audioPath}) -> {warnings?}
//   audioPath(file) -> '/audio/...' (optional; signed URL for receivers)
//   playDlna(address, url, {title})
//   mqttPublish(topic, payload, opts) -> Promise (already-connected client)
//   mqttOnline()        -> boolean
//   baseTopic()         -> MQTT topic base (e.g. 'salat')
//   protocols           -> PROTOCOLS label table from receivers.js
function createAudioEngine(deps) {
  const d = deps || {};
  // P3: receivers fetch audio without credentials — use a signed, short-lived
  // path when the host provides one (lib/audio-url.js); legacy bare path otherwise.
  const audioPath = (file) => (typeof d.audioPath === 'function' ? d.audioPath(file) : '/audio/' + encodeURIComponent(file));
  async function sendToReceiver(destinationRaw, file, volume, prayerKey, eventId, test) {
    const mpdCfg = d.getMpd();
    const dest = d.normalizeDest(destinationRaw, mpdCfg);
    if (dest.protocol === 'mpd') {
      if (!mpdCfg.enabled) return { status: 'mpd_disabled', dest,
        message: 'Destination MPD mais MPD désactivé dans les réglages' };
      const m = String(dest.address).match(/^(.+):(\d{1,5})$/);
      const host = m ? m[1].replace(/^\[|\]$/g, '') : mpdCfg.host;
      const port = m ? Number(m[2]) : mpdCfg.port;
      const sameAsConfigured = host === mpdCfg.host && port === mpdCfg.port;
      const effCfg = { ...mpdCfg, host, port, password: sameAsConfigured ? mpdCfg.password : '' };
      const ar = await d.playViaMpd(effCfg, file, volume, { audioPath: audioPath(file) });
      return { status: 'mpd_sent', dest, warnings: ar.warnings || [],
        message: 'Adhan envoyé à ' + (dest.name || 'MPD') + ' (' + host + ':' + port + ') ✓ ' + file };
    }
    if (dest.protocol === 'dlna') {
      const audioUrl = mpdCfg.audioBaseUrl + audioPath(file);
      await d.playDlna(dest.address, audioUrl, { title: 'Adhan — ' + prayerKey });
      return { status: 'dlna_sent', dest,
        message: 'Adhan envoyé en DLNA à ' + (dest.name || dest.address) + ' ✓ ' + file +
          ' (volume: celui de l\'appareil, non forcé)' };
    }
    if (dest.protocol === 'mqtt') {
      if (typeof d.mqttEnabled === 'function' && !d.mqttEnabled()) return { status: 'mqtt_disabled', dest,
        message: 'Destination Home Assistant (MQTT) mais MQTT est désactivé (SE7ENX_MQTT=off)' };
      if (!d.mqttOnline()) return { status: 'mqtt_offline', dest,
        message: 'Destination Home Assistant (MQTT) mais broker hors ligne' };
      const cmd = { action: 'play', prayer: prayerKey, file,
        url: audioPath(file), volume, event_id: eventId, test: Boolean(test) };
      await d.mqttPublish(d.baseTopic() + '/audio/play', JSON.stringify(cmd), { qos: 1 });
      return { status: 'mqtt_command_sent', dest,
        message: 'Commande audio MQTT envoyée ✓ ' + file };
    }
    return { status: 'unsupported', dest,
      message: 'Destination ' + ((d.protocols && d.protocols[dest.protocol] && d.protocols[dest.protocol].label) || dest.protocol) +
        ' : découvert — envoi non encore supporté' };
  }
  return { sendToReceiver };
}

module.exports = { createAudioEngine };
