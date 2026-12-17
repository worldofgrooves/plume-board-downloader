// Metadata export helpers (CSV / JSON), shared by the offscreen doc and manager.

export const CSV_COLUMNS = [
  ['index', 'Index'], ['file', 'File'], ['pinId', 'Pin ID'], ['title', 'Title'],
  ['description', 'Description'], ['altText', 'Alt text'], ['board', 'Board'],
  ['section', 'Section'], ['kind', 'Type'], ['width', 'Width'], ['height', 'Height'],
  ['link', 'Source link'], ['pinUrl', 'Pin URL'], ['url', 'Media URL'],
  ['pinner', 'Pinner'], ['createdAt', 'Created'], ['repins', 'Repins'],
  ['dominantColor', 'Dominant colour'],
];

/**
 * RFC 4180 escaping. A leading =, +, - or @ is prefixed with a quote so
 * spreadsheets treat it as text rather than a formula.
 */
function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function toCsv(rows) {
  const header = CSV_COLUMNS.map(([, label]) => csvCell(label)).join(',');
  const body = rows.map((r) => CSV_COLUMNS.map(([key]) => csvCell(r[key])).join(','));
  // BOM keeps Excel from mangling UTF-8 board names.
  return `﻿${[header, ...body].join('\r\n')}\r\n`;
}

export function toJson(rows) {
  return JSON.stringify({
    generator: 'Plume Board Downloader',
    exportedAt: new Date().toISOString(),
    count: rows.length,
    pins: rows,
  }, null, 2);
}

/**
 * One manifest row for an asset. Prefers the URL that actually served the file
 * and the path it was actually saved to, so a row can never describe a file
 * that was fetched from somewhere else or renamed on the way.
 */
export function manifestRow(a) {
  return {
    index: a.index, pinId: a.pinId, title: a.title, description: a.description,
    link: a.link, pinUrl: a.pinUrl, board: a.boardName, section: a.sectionName,
    kind: a.kind, width: a.width, height: a.height,
    url: a.servedUrl || a.url, file: a.path,
    createdAt: a.createdAt, repins: a.repinCount, dominantColor: a.dominantColor,
    pinner: a.pinner, altText: a.altText,
  };
}
