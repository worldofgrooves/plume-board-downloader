// Generates the extension icons: a rounded accent tile with a download glyph.
// Supersampled 4x for clean edges, then written as 8-bit RGBA PNGs.
import fs from 'node:fs';
import zlib from 'node:zlib';

const ACCENT = [168, 50, 31];   // --accent
const WHITE  = [255, 255, 255];
const SS = 4;                   // supersample factor

function crc32(buf) {
  let c, table = [];
  for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  let r = 0xffffffff;
  for (const b of buf) r = table[(r ^ b) & 255] ^ (r >>> 8);
  return (r ^ 0xffffffff) >>> 0;
}

function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;   // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Signed-distance helpers, evaluated in unit space (0..1). */
const roundedRect = (x, y, r) => {
  const dx = Math.max(Math.abs(x - 0.5) - (0.5 - r), 0);
  const dy = Math.max(Math.abs(y - 0.5) - (0.5 - r), 0);
  return Math.hypot(dx, dy) - r;
};

function glyphAlpha(x, y) {
  // Downward arrow above a tray — reads as "save these".
  const inRect = (x0, y0, x1, y1) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

  // shaft
  if (inRect(0.445, 0.20, 0.555, 0.52)) return 1;
  // arrow head (triangle pointing down)
  if (y >= 0.47 && y <= 0.665) {
    const t = (y - 0.47) / (0.665 - 0.47);
    const halfW = 0.20 * (1 - t);
    if (Math.abs(x - 0.5) <= halfW) return 1;
  }
  // tray
  if (inRect(0.24, 0.715, 0.76, 0.815)) return 1;
  return 0;
}

function render(size) {
  const S = size * SS;
  const buf = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let rSum = 0, gSum = 0, bSum = 0, aSum = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const ux = (px + (sx + 0.5) / SS) / size;
          const uy = (py + (sy + 0.5) / SS) / size;
          const inTile = roundedRect(ux, uy, 0.22) <= 0;
          if (!inTile) continue;
          const g = glyphAlpha(ux, uy);
          const col = g ? WHITE : ACCENT;
          rSum += col[0]; gSum += col[1]; bSum += col[2]; aSum += 255;
        }
      }
      const n = SS * SS;
      const i = (py * size + px) * 4;
      if (aSum === 0) { buf[i] = buf[i+1] = buf[i+2] = buf[i+3] = 0; continue; }
      const cover = aSum / (n * 255);
      buf[i]   = Math.round(rSum / (aSum / 255));
      buf[i+1] = Math.round(gSum / (aSum / 255));
      buf[i+2] = Math.round(bSum / (aSum / 255));
      buf[i+3] = Math.round(cover * 255);
    }
  }
  return png(size, size, buf);
}

fs.mkdirSync('icons', { recursive: true });
for (const size of [16, 32, 48, 128]) {
  fs.writeFileSync(`icons/icon${size}.png`, render(size));
  console.log(`icons/icon${size}.png`);
}
