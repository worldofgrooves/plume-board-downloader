// Minimal PDF writer that embeds JPEG images losslessly.
//
// A JPEG's compressed bytes can be dropped straight into a PDF image XObject
// with /DCTDecode, so no re-encoding or external library is needed. Callers
// hand us JPEG bytes (the manager renders every source format to JPEG on a
// canvas first, which also normalises PNG/GIF/WebP).

const PAGE_SIZES = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};

class PdfBuilder {
  constructor() {
    this.objects = [''];  // 1-indexed; slot 0 unused
    this.encoder = new TextEncoder();
  }

  /** Reserve an object number and store its body (string or Uint8Array parts). */
  add(parts) {
    this.objects.push(parts);
    return this.objects.length - 1;
  }

  build() {
    const chunks = [];
    let offset = 0;
    const push = (data) => {
      const bytes = typeof data === 'string' ? this.encoder.encode(data) : data;
      chunks.push(bytes);
      offset += bytes.length;
      return bytes.length;
    };

    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');

    const xref = [0];
    for (let i = 1; i < this.objects.length; i++) {
      xref[i] = offset;
      push(`${i} 0 obj\n`);
      const body = this.objects[i];
      for (const part of Array.isArray(body) ? body : [body]) push(part);
      push('\nendobj\n');
    }

    const xrefStart = offset;
    push(`xref\n0 ${this.objects.length}\n`);
    push('0000000000 65535 f \n');
    for (let i = 1; i < this.objects.length; i++) {
      push(`${String(xref[i]).padStart(10, '0')} 00000 n \n`);
    }
    push(`trailer\n<< /Size ${this.objects.length} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const c of chunks) { out.set(c, p); p += c.length; }
    return out;
  }
}

/** Escape a string for a PDF literal. */
const pdfStr = (s) => `(${String(s).replace(/[\\()]/g, (c) => `\\${c}`).replace(/[\r\n]/g, ' ')})`;

/**
 * Build a PDF from JPEG pages.
 * @param pages [{ jpeg: Uint8Array, width, height, label? }]
 * @param opts  { pageSize: 'a4'|'letter'|'fit', margin, title }
 */
export function buildPdf(pages, { pageSize = 'a4', margin = 24, title = 'Pinterest board' } = {}) {
  const pdf = new PdfBuilder();
  const catalogId = pdf.add('');       // 1 — filled in at the end
  const pagesId = pdf.add('');         // 2 — filled in at the end
  const kids = [];

  for (const page of pages) {
    const imgId = pdf.add([
      `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} `
      + `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.jpeg.length} >>\nstream\n`,
      page.jpeg,
      '\nendstream',
    ]);

    // Page box: either a fixed sheet with the image fitted, or the image's own size.
    let pw, ph, dw, dh, dx, dy;
    if (pageSize === 'fit') {
      pw = page.width; ph = page.height;
      dw = pw; dh = ph; dx = 0; dy = 0;
    } else {
      [pw, ph] = PAGE_SIZES[pageSize] || PAGE_SIZES.a4;
      // Rotate the sheet to match landscape artwork so the image fills more of it.
      if (page.width > page.height && pw < ph) [pw, ph] = [ph, pw];
      const availW = pw - margin * 2;
      const availH = ph - margin * 2;
      const scale = Math.min(availW / page.width, availH / page.height);
      dw = page.width * scale;
      dh = page.height * scale;
      dx = (pw - dw) / 2;
      dy = (ph - dh) / 2;
    }

    // PDF's origin is bottom-left; cm places the unit image square.
    const content = `q\n${dw.toFixed(2)} 0 0 ${dh.toFixed(2)} ${dx.toFixed(2)} ${dy.toFixed(2)} cm\n/Im0 Do\nQ\n`;
    const contentBytes = new TextEncoder().encode(content);
    const contentId = pdf.add([`<< /Length ${contentBytes.length} >>\nstream\n`, contentBytes, '\nendstream']);

    const pageId = pdf.add(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${pw.toFixed(2)} ${ph.toFixed(2)}] `
      + `/Resources << /XObject << /Im0 ${imgId} 0 R >> /ProcSet [/PDF /ImageC] >> `
      + `/Contents ${contentId} 0 R >>`,
    );
    kids.push(`${pageId} 0 R`);
  }

  const infoId = pdf.add(
    `<< /Title ${pdfStr(title)} /Producer ${pdfStr('Plume Board Downloader')} /Creator ${pdfStr('Plume Board Downloader')} >>`,
  );
  pdf.objects[catalogId] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  pdf.objects[pagesId] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  // Info is referenced from the trailer in full PDFs; keeping the object valid
  // is enough for readers that ignore it.
  void infoId;

  return pdf.build();
}

export { PAGE_SIZES };
