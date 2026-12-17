// Offscreen document: builds metadata sidecars and holds a keepalive port so
// the service worker stays resident for the length of a job.
//
// The worker cannot call URL.createObjectURL, so blob creation happens here.
// Blob URLs are owned by this document — the worker must finish downloading
// them before it closes us, which it does by awaiting download completion.

import { toCsv, toJson } from '../common/export.js';
import { stitchHls } from '../common/hls.js';

const liveUrls = new Set();

// Keepalive. Chrome resets a service worker's 30s idle timer when it receives
// an event or an API call. Merely holding a port open stopped counting in
// Chrome 114, and a port this document disconnects itself never fires its own
// onDisconnect — so the earlier connect/disconnect/reconnect scheme never
// reconnected. A periodic message is what actually works. This document exists
// only while a job runs (the worker closes it afterwards), so the ping stops
// with the job.
const PING_EVERY_MS = 20000;
function ping() {
  try {
    const p = chrome.runtime.sendMessage({ type: 'plm:ping' });
    p?.catch?.(() => {});   // the worker may be mid-restart; the next tick retries
  } catch {}
}
ping();
setInterval(ping, PING_EVERY_MS);

function blobUrl(text, mime) {
  const url = URL.createObjectURL(new Blob([text], { type: mime }));
  liveUrls.add(url);
  return url;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'plm:build-sidecars') {
    try {
      const files = [];
      if (msg.csv) files.push({ name: 'pins.csv', url: blobUrl(toCsv(msg.assets), 'text/csv;charset=utf-8') });
      if (msg.json) files.push({ name: 'pins.json', url: blobUrl(toJson(msg.assets), 'application/json;charset=utf-8') });
      sendResponse({ ok: true, files });
    } catch (err) {
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
    return true;
  }

  if (msg?.type === 'plm:stitch-hls') {
    // Async: keep the channel open by returning true below.
    (async () => {
      try {
        const r = await stitchHls(msg.url);
        const url = URL.createObjectURL(new Blob([r.bytes], { type: 'video/mp2t' }));
        liveUrls.add(url);
        sendResponse({ ok: true, url, container: r.container, bytes: r.bytes.length, segments: r.segmentCount });
      } catch (err) {
        sendResponse({ ok: false, error: String(err?.message || err) });
      }
    })();
    return true;
  }

  if (msg?.type === 'plm:revoke-blobs') {
    for (const url of msg.urls || []) {
      try { URL.revokeObjectURL(url); } catch {}
      liveUrls.delete(url);
    }
    sendResponse({ ok: true });
    return true;
  }
  return false;
});
