// Minimal streaming ZIP writer (store method, ZIP64-aware).
//
// Images and MP4s are already compressed, so deflate would cost CPU for ~0%
// gain — we store. Entries are emitted one at a time through a write callback,
// so peak memory is a single file, not the whole archive. ZIP64 kicks in
// automatically past the 4 GB / 65,535-entry limits.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, seed = 0) {
  let c = (seed ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const ZIP64_LIMIT = 0xfffffffe;

class ByteWriter {
  constructor(size) { this.buf = new Uint8Array(size); this.view = new DataView(this.buf.buffer); this.pos = 0; }
  u16(v) { this.view.setUint16(this.pos, v, true); this.pos += 2; return this; }
  u32(v) { this.view.setUint32(this.pos, v >>> 0, true); this.pos += 4; return this; }
  u64(v) { this.view.setBigUint64(this.pos, BigInt(v), true); this.pos += 8; return this; }
  raw(b) { this.buf.set(b, this.pos); this.pos += b.length; return this; }
  done() { return this.buf; }
}

function dosDateTime(date) {
  const y = Math.max(date.getFullYear(), 1980);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

export class ZipWriter {
  /** @param write async (Uint8Array) => void — receives the archive byte stream in order. */
  constructor(write) {
    this.write = write;
    this.entries = [];
    this.offset = 0;
    this.encoder = new TextEncoder();
  }

  async #emit(bytes) { await this.write(bytes); this.offset += bytes.length; }

  /**
   * Append one file. `data` is a Uint8Array; the name is stored UTF-8
   * (general-purpose bit 11) so non-Latin board names survive.
   */
  async add(name, data, modified = new Date()) {
    const nameBytes = this.encoder.encode(name.replace(/\\/g, '/').replace(/^\/+/, ''));
    const crc = crc32(data);
    const size = data.length;
    const { time, date } = dosDateTime(modified);
    const needsZip64 = size > ZIP64_LIMIT || this.offset > ZIP64_LIMIT;
    const localOffset = this.offset;

    // Local file header (+ zip64 extra when the entry itself is huge)
    const extraLen = needsZip64 ? 20 : 0;
    const lfh = new ByteWriter(30 + nameBytes.length + extraLen);
    lfh.u32(0x04034b50)
      .u16(needsZip64 ? 45 : 20)
      .u16(0x0800)              // UTF-8 filename
      .u16(0)                   // store
      .u16(time).u16(date)
      .u32(crc)
      .u32(needsZip64 ? 0xffffffff : size)
      .u32(needsZip64 ? 0xffffffff : size)
      .u16(nameBytes.length)
      .u16(extraLen)
      .raw(nameBytes);
    if (needsZip64) lfh.u16(0x0001).u16(16).u64(size).u64(size);
    await this.#emit(lfh.done());
    await this.#emit(data);

    this.entries.push({ nameBytes, crc, size, localOffset, time, date });
  }

  /** Write the central directory and close the archive. */
  async finish() {
    const cdStart = this.offset;

    for (const e of this.entries) {
      const bigEntry = e.size > ZIP64_LIMIT;
      const bigOffset = e.localOffset > ZIP64_LIMIT;
      const extraPayload = (bigEntry ? 16 : 0) + (bigOffset ? 8 : 0);
      const extraLen = extraPayload ? extraPayload + 4 : 0;

      const cd = new ByteWriter(46 + e.nameBytes.length + extraLen);
      cd.u32(0x02014b50)
        .u16(45)                                  // version made by
        .u16(extraLen ? 45 : 20)                  // version needed
        .u16(0x0800)
        .u16(0)
        .u16(e.time).u16(e.date)
        .u32(e.crc)
        .u32(bigEntry ? 0xffffffff : e.size)
        .u32(bigEntry ? 0xffffffff : e.size)
        .u16(e.nameBytes.length)
        .u16(extraLen)
        .u16(0)                                   // comment length
        .u16(0)                                   // disk start
        .u16(0)                                   // internal attrs
        .u32(0)                                   // external attrs
        .u32(bigOffset ? 0xffffffff : e.localOffset)
        .raw(e.nameBytes);
      if (extraLen) {
        cd.u16(0x0001).u16(extraPayload);
        if (bigEntry) cd.u64(e.size).u64(e.size);
        if (bigOffset) cd.u64(e.localOffset);
      }
      await this.#emit(cd.done());
    }

    const cdSize = this.offset - cdStart;
    const count = this.entries.length;
    const needsZip64 = count > 0xfffe || cdSize > ZIP64_LIMIT || cdStart > ZIP64_LIMIT;

    if (needsZip64) {
      const z64 = new ByteWriter(56);
      z64.u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0)
        .u64(count).u64(count).u64(cdSize).u64(cdStart);
      const eocdOffset = this.offset;
      await this.#emit(z64.done());

      const loc = new ByteWriter(20);
      loc.u32(0x07064b50).u32(0).u64(eocdOffset).u32(1);
      await this.#emit(loc.done());
    }

    const eocd = new ByteWriter(22);
    eocd.u32(0x06054b50).u16(0).u16(0)
      .u16(needsZip64 ? 0xffff : count)
      .u16(needsZip64 ? 0xffff : count)
      .u32(needsZip64 ? 0xffffffff : cdSize)
      .u32(needsZip64 ? 0xffffffff : cdStart)
      .u16(0);
    await this.#emit(eocd.done());

    return this.offset;
  }
}
