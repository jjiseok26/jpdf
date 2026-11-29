import { describe, it, expect } from 'vitest';
import { PDFDocument, PDFName, PDFArray, PDFDict, PDFString, StandardFonts } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  merge,
  organize,
  extractPages,
  deletePages,
  rotatePages,
  splitEvery,
  parsePageRange,
  addWatermark,
  addPageNumbers,
  imagesToPdf,
  getMetadata,
  setMetadata,
  optimize,
  applyAnnotations,
  isWinAnsiEncodable,
  hexToRgb,
  setBookmarks,
  addAttachments,
  cropPages,
  addHeaderFooter,
  replacePagesWithImages,
  sanitize,
  replaceText,
} from '../../src/core/pdf-ops';
import { extractPageTexts, searchTexts, textsToTxt, inspectDocument, compareTexts, diffLines, diffReport, textRunsFromItems } from '../../src/core/text';

// 1x1 red PNG
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
);

async function makePdf(labels: string[], size: [number, number] = [300, 400]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const l of labels) doc.addPage(size).drawText(l, { x: 20, y: 300, size: 18, font });
  return doc.save();
}

async function texts(bytes: Uint8Array): Promise<string[]> {
  const doc = await pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: false }).promise;
  try {
    return await extractPageTexts(doc);
  } finally {
    await doc.destroy();
  }
}

const pageCount = async (b: Uint8Array) => (await PDFDocument.load(b)).getPageCount();

describe('parsePageRange', () => {
  it('parses singles, ranges, open ranges, and reverse ranges', () => {
    expect(parsePageRange('1-3, 5', 10)).toEqual([0, 1, 2, 4]);
    expect(parsePageRange('8-', 10)).toEqual([7, 8, 9]);
    expect(parsePageRange('-2', 10)).toEqual([0, 1]);
    expect(parsePageRange('3-1', 10)).toEqual([2, 1, 0]);
  });
  it('rejects invalid input', () => {
    expect(() => parsePageRange('', 3)).toThrow();
    expect(() => parsePageRange('0', 3)).toThrow();
    expect(() => parsePageRange('4', 3)).toThrow();
    expect(() => parsePageRange('a-b', 3)).toThrow();
  });
});

describe('page operations', () => {
  it('merges documents in order', async () => {
    const out = await merge([await makePdf(['A1', 'A2']), await makePdf(['B1'])]);
    expect(await texts(out)).toEqual(['A1', 'A2', 'B1']);
  });

  it('organizes: reorder, rotate, insert blank', async () => {
    const src = await makePdf(['P1', 'P2', 'P3']);
    const out = await organize(src, [
      { kind: 'page', source: 2, rotate: 90 },
      { kind: 'blank' },
      { kind: 'page', source: 0, rotate: -90 },
    ]);
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(3);
    expect(doc.getPage(0).getRotation().angle).toBe(90);
    expect(doc.getPage(2).getRotation().angle).toBe(270);
    expect(doc.getPage(1).getSize()).toEqual({ width: 300, height: 400 });
    expect(await texts(out)).toEqual(['P3', '', 'P1']);
  });

  it('extracts, deletes, rotates, and splits', async () => {
    const src = await makePdf(['1', '2', '3', '4', '5']);
    expect(await texts(await extractPages(src, [4, 0]))).toEqual(['5', '1']);
    expect(await texts(await deletePages(src, [1, 3]))).toEqual(['1', '3', '5']);
    const rot = await PDFDocument.load(await rotatePages(src, [1], 180));
    expect(rot.getPage(0).getRotation().angle).toBe(0);
    expect(rot.getPage(1).getRotation().angle).toBe(180);
    const parts = await splitEvery(src, 2);
    expect(await Promise.all(parts.map(pageCount))).toEqual([2, 2, 1]);
    expect(await texts(parts[2])).toEqual(['5']);
    await expect(splitEvery(src, 0)).rejects.toThrow();
    await expect(organize(src, [])).rejects.toThrow();
  });
});

describe('page decorations', () => {
  it('adds a text watermark and page numbers', async () => {
    const src = await makePdf(['x', 'y']);
    const wm = await addWatermark(src, { text: 'CONFIDENTIAL' });
    expect((await texts(wm)).every((t) => t.includes('CONFIDENTIAL'))).toBe(true);
    const num = await addPageNumbers(src, { format: 'Page {n} of {total}' });
    const t = await texts(num);
    expect(t[0]).toContain('Page 1 of 2');
    expect(t[1]).toContain('Page 2 of 2');
  });

  it('requires a PNG fallback for non-Latin watermark text', async () => {
    const src = await makePdf(['x']);
    await expect(addWatermark(src, { text: '기밀' })).rejects.toThrow(/PNG/);
    const out = await addWatermark(src, { png: PNG });
    expect(await pageCount(out)).toBe(1);
  });
});

describe('conversion and metadata', () => {
  it('converts images to PDF', async () => {
    const out = await imagesToPdf([{ bytes: PNG, type: 'png' }, { bytes: PNG, type: 'png' }]);
    const doc = await PDFDocument.load(out);
    expect(doc.getPageCount()).toBe(2);
    expect(doc.getPage(0).getSize()).toEqual({ width: 1, height: 1 });
    const a4 = await PDFDocument.load(await imagesToPdf([{ bytes: PNG, type: 'png' }], 'a4'));
    expect(Math.round(a4.getPage(0).getWidth())).toBe(595);
  });

  it('reads and writes metadata (including Unicode)', async () => {
    const out = await setMetadata(await makePdf(['m']), { title: '보고서 Report', author: 'Kim', keywords: ['a', 'b'] });
    const meta = await getMetadata(out);
    expect(meta.title).toBe('보고서 Report');
    expect(meta.author).toBe('Kim');
    expect(meta.keywords).toEqual(['a', 'b']);
    expect(meta.producer).toBe('jPDF');
  });

  it('optimizes without losing pages or text', async () => {
    const src = await makePdf(['o1', 'o2']);
    expect(await texts(await optimize(src))).toEqual(['o1', 'o2']);
  });

  it('extracts text and searches', async () => {
    const pages = await texts(await makePdf(['Hello World', 'hello again']));
    expect(searchTexts(pages, 'hello').map((h) => h.page)).toEqual([0, 1]);
    expect(searchTexts(pages, 'hello', { caseSensitive: true }).map((h) => h.page)).toEqual([1]);
    expect(searchTexts(pages, '  ')).toEqual([]);
    expect(textsToTxt(pages)).toContain('===== Page 2 =====\nhello again');
  });
});

describe('annotations', () => {
  it('burns in drawings/text and writes sticky notes as real annotations', async () => {
    const src = await makePdf(['base', 'second']);
    const out = await applyAnnotations(src, [
      { type: 'highlight', page: 0, rect: [10, 10, 100, 40], color: '#ffeb3b' },
      { type: 'rect', page: 0, rect: [100, 100, 20, 20], color: '#ff0000' },
      { type: 'whiteout', page: 1, rect: [0, 0, 50, 50] },
      { type: 'ink', page: 1, points: [[1, 1], [50, 50], [80, 20]], color: '#0000ff', width: 3 },
      { type: 'ink', page: 1, points: [[5, 5]], color: '#0000ff' },
      { type: 'text', page: 0, x: 20, y: 200, text: 'Added text\nline two', size: 12, color: '#000000' },
      { type: 'stamp', page: 1, x: 20, y: 200, text: 'APPROVED', size: 20, color: '#d32f2f' },
      { type: 'note', page: 0, x: 200, y: 380, text: '검토 필요 / please review', color: '#ffc107' },
      { type: 'image', page: 1, rect: [100, 100, 150, 150], png: PNG },
    ]);
    const t = await texts(out);
    expect(t[0]).toContain('Added text');
    expect(t[0]).toContain('line two');
    expect(t[1]).toContain('APPROVED');

    const doc = await PDFDocument.load(out);
    const annots = doc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray);
    expect(annots.size()).toBe(1);
    const note = annots.lookup(0, PDFDict);
    expect(note.get(PDFName.of('Subtype'))).toEqual(PDFName.of('Text'));

    const js = await pdfjs.getDocument({ data: out.slice() }).promise;
    const pjAnnots = await (await js.getPage(1)).getAnnotations();
    expect(pjAnnots[0].contentsObj.str).toBe('검토 필요 / please review');
    await js.destroy();
  });

  it('returns input unchanged for no annotations and validates input', async () => {
    const src = await makePdf(['a']);
    expect(await applyAnnotations(src, [])).toBe(src);
    await expect(applyAnnotations(src, [{ type: 'whiteout', page: 5, rect: [0, 0, 1, 1] }])).rejects.toThrow(/page 6/);
    await expect(
      applyAnnotations(src, [{ type: 'text', page: 0, x: 0, y: 0, text: '한글', size: 10, color: '#000000' }]),
    ).rejects.toThrow(/image fallback/);
  });
});

const openJs = (b: Uint8Array) => pdfjs.getDocument({ data: b.slice() }).promise;

describe('navigation: bookmarks and attachments', () => {
  it('writes a nested outline that pdf.js resolves to pages', async () => {
    const out = await setBookmarks(await makePdf(['1', '2', '3']), [
      { title: '개요 Intro', page: 0, children: [{ title: 'Detail', page: 1 }] },
      { title: 'End', page: 2 },
    ]);
    const js = await openJs(out);
    const outline = (await js.getOutline())!;
    expect(outline.map((o) => o.title)).toEqual(['개요 Intro', 'End']);
    expect(outline[0].items[0].title).toBe('Detail');
    expect(await js.getPageIndex((outline[1].dest as unknown[])[0] as never)).toBe(2);
    await js.destroy();
    const cleared = await openJs(await setBookmarks(out, []));
    expect(await cleared.getOutline()).toBeNull();
    await cleared.destroy();
    await expect(setBookmarks(out, [{ title: 'x', page: 9 }])).rejects.toThrow(/page 10/);
  });

  it('embeds file attachments', async () => {
    const out = await addAttachments(await makePdf(['a']), [{ name: 'notes.txt', bytes: new TextEncoder().encode('hi'), mimeType: 'text/plain' }]);
    const js = await openJs(out);
    const att = (await js.getAttachments()) as Record<string, { filename: string; content: Uint8Array }>;
    const first = Object.values(att)[0];
    expect(first.filename).toBe('notes.txt');
    expect(new TextDecoder().decode(first.content)).toBe('hi');
    await js.destroy();
  });
});

describe('page tools: crop, header/footer, redaction, sanitize', () => {
  it('crops pages by margins', async () => {
    const out = await cropPages(await makePdf(['a', 'b']), [1], { top: 10, right: 20, bottom: 30, left: 40 });
    const doc = await PDFDocument.load(out);
    expect(doc.getPage(0).getCropBox()).toEqual({ x: 0, y: 0, width: 300, height: 400 });
    expect(doc.getPage(1).getCropBox()).toEqual({ x: 40, y: 30, width: 240, height: 360 });
    await expect(cropPages(out, [0], { top: 300, right: 0, bottom: 300, left: 0 })).rejects.toThrow(/larger/);
  });

  it('stamps header/footer with page, total, and Bates tokens on selected pages', async () => {
    const out = await addHeaderFooter(await makePdf(['a', 'b', 'c']), {
      header: 'ACME {date}',
      footer: '{bates} - {n}/{total}',
      pages: [1, 2],
      bates: { prefix: 'ACME', digits: 4, start: 7 },
      date: new Date(2026, 0, 5),
    });
    const t = await texts(out);
    expect(t[0]).toBe('a');
    expect(t[1]).toContain('ACME 2026-01-05');
    expect(t[1]).toContain('ACME0007 - 2/3');
    expect(t[2]).toContain('ACME0008 - 3/3');
    await expect(addHeaderFooter(out, {})).rejects.toThrow(/empty/);
    await expect(addHeaderFooter(out, { footer: '기밀' })).rejects.toThrow(/Latin/);
  });

  it('replaces redacted pages with images so their text is gone', async () => {
    const src = await rotatePages(await makePdf(['secret', 'keep']), [0], 90);
    const out = await replacePagesWithImages(src, new Map([[0, PNG]]));
    expect(await texts(out)).toEqual(['', 'keep']);
    const page = (await PDFDocument.load(out)).getPage(0);
    expect(page.getRotation().angle).toBe(0);
    expect(page.getSize()).toEqual({ width: 400, height: 300 });
  });

  it('sanitizes metadata, attachments, JavaScript, and annotations', async () => {
    let b = await setMetadata(await makePdf(['s']), { title: 'Secret title', author: 'Kim' });
    b = await addAttachments(b, [{ name: 'x.bin', bytes: new Uint8Array([1]) }]);
    b = await applyAnnotations(b, [{ type: 'note', page: 0, x: 10, y: 10, text: 'n', color: '#ffcc00' }]);
    const doc = await PDFDocument.load(b);
    doc.catalog.set(PDFName.of('OpenAction'), doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
    b = await doc.save();

    const keepAnnots = await sanitize(b, { metadata: true, attachments: true, javascript: true });
    const meta = await getMetadata(keepAnnots);
    expect(meta.title).toBeUndefined();
    expect(meta.author).toBeUndefined();
    const clean = await PDFDocument.load(keepAnnots);
    expect(clean.catalog.get(PDFName.of('OpenAction'))).toBeUndefined();
    const js = await openJs(keepAnnots);
    expect(await js.getAttachments()).toBeNull();
    expect((await (await js.getPage(1)).getAnnotations()).length).toBe(1);
    await js.destroy();

    const noAnnots = await openJs(await sanitize(b, { annotations: true }));
    expect((await (await noAnnots.getPage(1)).getAnnotations()).length).toBe(0);
    await noAnnots.destroy();
  });
});

describe('inspect and compare', () => {
  it('reports words, text-less, odd-size, annotated, and rotated pages', async () => {
    let b = await merge([await makePdf(['one two three', 'four']), await makePdf(['wide'], [500, 300])]);
    b = await organize(b, [{ kind: 'page', source: 0 }, { kind: 'blank' }, { kind: 'page', source: 1, rotate: 90 }, { kind: 'page', source: 2 }]);
    b = await applyAnnotations(b, [{ type: 'note', page: 0, x: 10, y: 10, text: 'n', color: '#ffcc00' }]);
    const js = await openJs(b);
    const r = await inspectDocument(js);
    await js.destroy();
    expect(r).toEqual({
      pages: 4,
      words: 5,
      characters: 19,
      noTextPages: [1],
      differentSizePages: [3],
      annotatedPages: [0],
      rotatedPages: [2],
    });
  });

  it('diffs lines and pages', () => {
    expect(diffLines(['a', 'b', 'c'], ['a', 'x', 'c', 'd'])).toEqual({ added: ['x', 'd'], removed: ['b'] });
    const diffs = compareTexts(['same\ntext', 'old line'], ['same\ntext', 'new line', 'extra page']);
    expect(diffs).toEqual([
      { page: 1, added: ['new line'], removed: ['old line'] },
      { page: 2, added: ['extra page'], removed: [] },
    ]);
    const report = diffReport(diffs, 'a.pdf', 'b.pdf');
    expect(report).toContain('Changed pages: 2');
    expect(report).toContain('===== Page 2 =====\n- old line\n+ new line');
  });
});

describe('replaceText', () => {
  const box = { x: 20, y: 300, size: 18, rect: [20, 280, 80, 320] as [number, number, number, number] };
  const flat = (s: string) => s.replace(/\s+/g, '');

  async function twoHellos() {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([300, 400]);
    page.drawText('Hello', { x: 20, y: 300, size: 18, font });
    page.drawText('Hello', { x: 20, y: 260, size: 18, font });
    page.drawText('World (ok)', { x: 40, y: 200, size: 14, font });
    return doc.save();
  }

  it('rewrites a run in place when the new characters already exist in it', async () => {
    const src = await twoHellos();
    const out = await replaceText(src, { ...box, page: 0, from: 'Hello', to: 'He', occurrence: 0 });
    expect(out.removed).toBe(true);
    expect(flat((await texts(out.bytes))[0])).toBe('HeHelloWorld(ok)');
    const second = await replaceText(out.bytes, { ...box, y: 260, page: 0, from: 'Hello', to: 'Hole', occurrence: 0 });
    expect(flat((await texts(second.bytes))[0])).toBe('HeHoleWorld(ok)');
  });

  it('removes the old run and draws text the original glyphs cannot show', async () => {
    const src = await twoHellos();
    const out = await replaceText(src, { ...box, page: 0, from: 'World (ok)', to: 'World (yes)', occurrence: 0, x: 40, y: 200, size: 14 });
    expect(out.removed).toBe(true);
    const page = flat((await texts(out.bytes))[0]);
    expect(page).toContain('World(yes)');
    expect(page).not.toContain('World(ok)');
  });

  it('drops the old run when the replacement is not WinAnsi', async () => {
    const src = await makePdf(['Hello']);
    const out = await replaceText(src, { ...box, page: 0, from: 'Hello', to: '안녕', occurrence: 0, png: PNG, pngRect: [20, 280, 40, 320] });
    expect(out.removed).toBe(true);
    expect(flat((await texts(out.bytes))[0])).not.toContain('Hello');
  });

  it('covers the box when the source text is not in the content stream', async () => {
    const src = await makePdf(['Hello']);
    const out = await replaceText(src, { ...box, page: 0, from: 'Missing', to: 'Hi', occurrence: 0 });
    expect(out.removed).toBe(false);
    const page = flat((await texts(out.bytes))[0]);
    expect(page).toContain('Hello');
    expect(page).toContain('Hi');
  });
});

describe('text runs', () => {
  it('numbers duplicate strings and keeps PDF baseline coordinates', () => {
    const runs = textRunsFromItems([
      { str: 'Hello', width: 41, height: 18, transform: [18, 0, 0, 18, 20, 300] },
      { str: ' ', transform: [12, 0, 0, 12, 0, 0] },
      { str: 'Hello', width: 41, height: 18, transform: [18, 0, 0, 18, 20, 260] },
    ]);
    expect(runs.map((r) => [r.str, r.occurrence, r.x, r.y, r.size])).toEqual([
      ['Hello', 0, 20, 300, 18],
      ['Hello', 1, 20, 260, 18],
    ]);
    expect(runs[0].rect[2]).toBeCloseTo(61);
  });
});

describe('helpers', () => {
  it('detects WinAnsi-encodable text', () => {
    expect(isWinAnsiEncodable('Hello, café €5')).toBe(true);
    expect(isWinAnsiEncodable('안녕')).toBe(false);
    expect(isWinAnsiEncodable('日本')).toBe(false);
  });
  it('parses hex colors', () => {
    const c = hexToRgb('#ff8000');
    expect([c.red, c.green, Math.round(c.blue)]).toEqual([1, 128 / 255, 0]);
    expect(() => hexToRgb('red')).toThrow();
  });
});
