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
