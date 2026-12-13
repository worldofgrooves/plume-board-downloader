// Offscreen document: builds metadata sidecars and holds a keepalive port so
// the service worker stays resident for the length of a job.
//
// The worker cannot call URL.createObjectURL, so blob creation happens here.
// Blob URLs are owned by this document — the worker must finish downloading
// them before it closes us, which it does by awaiting download completion.

import { toCsv, toJson } from '../common/export.js';
import { stitchHls } from '../common/hls.js';

const PORT_KEEPALIVE = 'plm-keepalive';
const liveUrls = new Set();

function connectKeepalive() {
  let port;
  try {
    port = chrome.runtime.connect({ name: PORT_KEEPALIVE });
  } catch {
    // Worker unreachable; try again shortly rather than giving up for good.
    setTimeout(connectKeepalive, 2000);
    return;
  }
  port.onDisconnect.addListener(() => setTimeout(connectKeepalive, 1000));
  // Cycle inside the worker's ~30s idle timeout so each reconnect resets it.
  setTimeout(() => { try { port.disconnect(); } catch {} }, 20000);
}
connectKeepalive();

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
