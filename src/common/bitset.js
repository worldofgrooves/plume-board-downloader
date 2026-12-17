// A compact set of small non-negative integers that survives chrome.storage.
//
// Per-job completion records are keyed by each asset's run index. A boolean per
// asset as a JSON array would be ~5 bytes each and rewritten on every progress
// tick; a bitmap is one bit each, so 5,000 files serialise to about 840
// characters and can be saved as often as the summary is.

export class Bitset {
  constructor(size = 0) {
    this.bytes = new Uint8Array(Math.ceil(Math.max(size, 0) / 8));
    this._count = 0;
  }

  #grow(index) {
    const need = (index >> 3) + 1;
    if (need <= this.bytes.length) return;
    const next = new Uint8Array(Math.max(need, this.bytes.length * 2));
    next.set(this.bytes);
    this.bytes = next;
  }

  has(i) {
    if (!Number.isInteger(i) || i < 0 || (i >> 3) >= this.bytes.length) return false;
    return (this.bytes[i >> 3] & (1 << (i & 7))) !== 0;
  }

  set(i) {
    if (!Number.isInteger(i) || i < 0 || i > 1e7) return;   // refuse absurd indexes
    this.#grow(i);
    if (!this.has(i)) { this.bytes[i >> 3] |= 1 << (i & 7); this._count += 1; }
  }

  clear(i) {
    if (this.has(i)) { this.bytes[i >> 3] &= ~(1 << (i & 7)); this._count -= 1; }
  }

  count() { return this._count; }

  *indexes() {
    for (let byte = 0; byte < this.bytes.length; byte++) {
      const v = this.bytes[byte];
      if (!v) continue;
      for (let bit = 0; bit < 8; bit++) if (v & (1 << bit)) yield (byte << 3) + bit;
    }
  }

  toBase64() {
    let bin = '';
    for (let i = 0; i < this.bytes.length; i++) bin += String.fromCharCode(this.bytes[i]);
    return btoa(bin);
  }

  /** Never throws: unreadable input is an empty set, which only costs a re-download. */
  static fromBase64(text, size = 0) {
    const set = new Bitset(size);
    if (typeof text !== 'string' || !text) return set;
    let bin;
    try { bin = atob(text); } catch { return set; }
    const bytes = new Uint8Array(Math.max(bin.length, set.bytes.length));
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    set.bytes = bytes;
    let n = 0;
    for (let i = 0; i < bytes.length; i++) { let v = bytes[i]; while (v) { n += v & 1; v >>= 1; } }
    set._count = n;
    return set;
  }
}
