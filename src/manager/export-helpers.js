// Pure helpers for the manager's ZIP / folder exports.

import { toCsv, toJson, manifestRow } from '../common/export.js';
import { rootSegmentCount } from '../common/filename.js';

/** Above this, building a ZIP in memory (no file picker) is how a big board exhausts the tab. */
export const ZIP_MEMORY_LIMIT_FILES = 1000;
export const canBuildInMemory = (count) => count <= ZIP_MEMORY_LIMIT_FILES;

/** The manager's output selector should open on what the job was started with. */
export const outputModeFor = (settings) => (settings?.outputMode === 'zip' ? 'zip' : 'files');

const extOf = (url) => {
  const m = /\.([a-z0-9]{2,5})(?:\?|$)/i.exec(String(url || '').split('#')[0]);
  if (!m) return '';
  return m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
};

/**
 * Path of an asset inside the archive: the download root is stripped (the
 * archive itself is the container) but the board folder is kept, and the
 * extension is that of what was actually fetched — an originals PNG must not be
 * stored as .jpg, nor a stitched video as .m3u8.
 */
export function entryName(asset, rootFolder = '') {
  const parts = String(asset.path || '').split('/');
  const name = parts.slice(rootSegmentCount(rootFolder)).join('/') || String(asset.path || '');
  const ext = asset.servedExt || extOf(asset.servedUrl);
  if (!ext || ext === 'm3u8') return name;
  return name.replace(/\.[a-z0-9]{2,5}$/i, `.${ext}`);
}

/**
 * Manifest files for an archive: only the ones the settings ask for, describing
 * only what was actually saved, with names as they sit inside the archive.
 */
export function zipManifest(settings, saved) {
  if (!saved?.length) return [];
  const rows = saved.map((a) => ({ ...manifestRow(a), file: entryName(a, settings?.rootFolder) }));
  const files = [];
  if (settings?.writeCsv) files.push({ name: 'pins.csv', text: toCsv(rows) });
  if (settings?.writeJson) files.push({ name: 'pins.json', text: toJson(rows) });
  return files;
}
