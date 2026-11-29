import {
  PDFDocument,
  PDFName,
  PDFString,
  PDFHexString,
  PDFDict,
  PDFArray,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
  StandardFonts,
  degrees,
  rgb,
  type PDFPage,
  type PDFFont,
  type RGB,
} from 'pdf-lib';

export type Bytes = Uint8Array;

/** A page in an organize plan: either a copy of a source page (0-based) or a blank page. */
export type PagePlanItem =
  | { kind: 'page'; source: number; rotate?: number }
  | { kind: 'blank'; width?: number; height?: number };

export interface DocMetadata {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string[];
  creator?: string;
  producer?: string;
}

/** Rect in PDF user space: [x1, y1, x2, y2] (any corner order). */
export type Rect = [number, number, number, number];

export type Annotation =
  | { type: 'highlight'; page: number; rect: Rect; color: string; opacity?: number }
  | { type: 'rect'; page: number; rect: Rect; color: string; width?: number }
  | { type: 'whiteout'; page: number; rect: Rect }
  /** Drawn as a black box; callers must rasterize the page to actually remove the content underneath. */
  | { type: 'redact'; page: number; rect: Rect }
  | { type: 'ink'; page: number; points: [number, number][]; color: string; width?: number }
  | { type: 'text'; page: number; x: number; y: number; text: string; size: number; color: string }
  | { type: 'stamp'; page: number; x: number; y: number; text: string; size: number; color: string }
  | { type: 'note'; page: number; x: number; y: number; text: string; color: string }
  | { type: 'image'; page: number; rect: Rect; png: Bytes };

export const A4: [number, number] = [595.28, 841.89];

export function hexToRgb(hex: string): RGB {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`Invalid color: ${hex}`);
  const n = parseInt(m[1], 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/** True if the text can be drawn with a standard 14 font (WinAnsi encoding). */
export function isWinAnsiEncodable(text: string): boolean {
  // Latin-1 range plus the CP1252 extras that pdf-lib's WinAnsi encoder knows.
  const extras = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (ch === '\n' || ch === '\r' || ch === '\t') continue;
    if ((c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff)) continue;
    if (extras.includes(ch)) continue;
    return false;
  }
  return true;
}

/**
 * Parse a 1-based page range expression like "1-3, 5, 8-" into 0-based indices.
 * Order and duplicates are preserved as written so it can also express reordering.
 */
export function parsePageRange(expr: string, pageCount: number): number[] {
  const out: number[] = [];
  const parts = expr.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('Empty page range');
  for (const part of parts) {
    const m = /^(\d*)\s*-\s*(\d*)$/.exec(part);
    let start: number;
    let end: number;
    if (m) {
      start = m[1] ? parseInt(m[1], 10) : 1;
      end = m[2] ? parseInt(m[2], 10) : pageCount;
    } else if (/^\d+$/.test(part)) {
      start = end = parseInt(part, 10);
    } else {
      throw new Error(`Invalid page range segment: "${part}"`);
    }
    if (start < 1 || end < 1 || start > pageCount || end > pageCount) {
      throw new Error(`Page range "${part}" is outside 1-${pageCount}`);
    }
    const step = start <= end ? 1 : -1;
    for (let p = start; step > 0 ? p <= end : p >= end; p += step) out.push(p - 1);
  }
  return out;
}

export async function load(bytes: Bytes): Promise<PDFDocument> {
  return PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
}

export async function getPageCount(bytes: Bytes): Promise<number> {
  return (await load(bytes)).getPageCount();
}

function normRotation(deg: number): number {
  return (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
}

/** Combine several PDFs, in order, into one document. */
export async function merge(files: Bytes[]): Promise<Bytes> {
  if (files.length === 0) throw new Error('Nothing to merge');
  const out = await PDFDocument.create();
  for (const f of files) {
    const src = await load(f);
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((p) => out.addPage(p));
  }
  return out.save();
}

/** Build a new document from a page plan (reorder / rotate / delete / insert blank). */
export async function organize(bytes: Bytes, plan: PagePlanItem[]): Promise<Bytes> {
  if (plan.length === 0) throw new Error('A document needs at least one page');
  const src = await load(bytes);
  const out = await PDFDocument.create();
  copyMetadata(src, out);
  const sources = plan.flatMap((p) => (p.kind === 'page' ? [p.source] : []));
  const copied = await out.copyPages(src, sources);
  let ci = 0;
  let lastSize: [number, number] = A4;
  for (const item of plan) {
    if (item.kind === 'page') {
      const page = copied[ci++];
      const base = page.getRotation().angle;
      page.setRotation(degrees(normRotation(base + (item.rotate ?? 0))));
      out.addPage(page);
      const { width, height } = page.getSize();
      lastSize = [width, height];
    } else {
      out.addPage([item.width ?? lastSize[0], item.height ?? lastSize[1]]);
    }
  }
  return out.save();
}

export async function extractPages(bytes: Bytes, indices: number[]): Promise<Bytes> {
  return organize(bytes, indices.map((source) => ({ kind: 'page', source })));
}

export async function deletePages(bytes: Bytes, indices: number[]): Promise<Bytes> {
  const n = await getPageCount(bytes);
  const drop = new Set(indices);
  const keep = [...Array(n).keys()].filter((i) => !drop.has(i));
  return extractPages(bytes, keep);
}

export async function rotatePages(bytes: Bytes, indices: number[], delta: number): Promise<Bytes> {
  const n = await getPageCount(bytes);
  const sel = new Set(indices);
  return organize(
    bytes,
    [...Array(n).keys()].map((source) => ({ kind: 'page', source, rotate: sel.has(source) ? delta : 0 })),
  );
}

/** Split into chunks of `every` pages. */
export async function splitEvery(bytes: Bytes, every: number): Promise<Bytes[]> {
  if (!Number.isInteger(every) || every < 1) throw new Error('Split size must be a positive integer');
  const n = await getPageCount(bytes);
  const out: Bytes[] = [];
  for (let s = 0; s < n; s += every) {
    out.push(await extractPages(bytes, [...Array(Math.min(every, n - s)).keys()].map((i) => s + i)));
  }
  return out;
}

export interface WatermarkOptions {
  text?: string;
  /** PNG image used instead of text (e.g. pre-rendered non-Latin text). */
  png?: Bytes;
  color?: string;
  opacity?: number;
  size?: number;
  angle?: number;
}

export async function addWatermark(bytes: Bytes, opts: WatermarkOptions): Promise<Bytes> {
  const doc = await load(bytes);
  const opacity = opts.opacity ?? 0.2;
  const angle = opts.angle ?? 45;
  if (opts.png) {
    const img = await doc.embedPng(opts.png);
    for (const page of doc.getPages()) {
      const { width, height } = page.getSize();
      const scale = Math.min((width * 0.7) / img.width, (height * 0.7) / img.height);
      const w = img.width * scale;
      const h = img.height * scale;
      page.drawImage(img, { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h, opacity });
    }
    return doc.save();
  }
  const text = opts.text?.trim();
  if (!text) throw new Error('Watermark text is empty');
  if (!isWinAnsiEncodable(text)) throw new Error('Watermark text needs a PNG fallback for non-Latin characters');
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const color = hexToRgb(opts.color ?? '#ff0000');
  for (const page of doc.getPages()) {
    const { width, height } = page.getSize();
    const size = opts.size ?? Math.min(width, height) / Math.max(4, text.length * 0.6);
    const tw = font.widthOfTextAtSize(text, size);
    const rad = (angle * Math.PI) / 180;
    // Center the rotated text box on the page.
    const x = width / 2 - (Math.cos(rad) * tw) / 2 + (Math.sin(rad) * size) / 3;
    const y = height / 2 - (Math.sin(rad) * tw) / 2 - (Math.cos(rad) * size) / 3;
    page.drawText(text, { x, y, size, font, color, opacity, rotate: degrees(angle) });
  }
  return doc.save();
}

export interface PageNumberOptions {
  /** Template; {n} = page number, {total} = page count. */
  format?: string;
  position?: 'bottom-center' | 'bottom-right' | 'bottom-left' | 'top-center' | 'top-right' | 'top-left';
  size?: number;
  startAt?: number;
  margin?: number;
}

export async function addPageNumbers(bytes: Bytes, opts: PageNumberOptions = {}): Promise<Bytes> {
  const doc = await load(bytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const format = opts.format ?? '{n} / {total}';
  const size = opts.size ?? 10;
  const margin = opts.margin ?? 24;
  const pos = opts.position ?? 'bottom-center';
  const pages = doc.getPages();
  const total = pages.length;
  pages.forEach((page, i) => {
    const label = format.replace(/\{n\}/g, String((opts.startAt ?? 1) + i)).replace(/\{total\}/g, String(total));
    const { width, height } = page.getSize();
    const tw = font.widthOfTextAtSize(label, size);
    const x = pos.endsWith('left') ? margin : pos.endsWith('right') ? width - margin - tw : (width - tw) / 2;
    const y = pos.startsWith('top') ? height - margin - size : margin;
    page.drawText(label, { x, y, size, font, color: rgb(0.2, 0.2, 0.2) });
  });
  return doc.save();
}

export interface ImageInput {
  bytes: Bytes;
  type: 'png' | 'jpg';
}

/** Create a PDF with one image per page. `fit: 'a4'` centers images on A4 pages. */
export async function imagesToPdf(images: ImageInput[], fit: 'image' | 'a4' = 'image'): Promise<Bytes> {
  if (images.length === 0) throw new Error('No images selected');
  const doc = await PDFDocument.create();
  for (const im of images) {
    const img = im.type === 'png' ? await doc.embedPng(im.bytes) : await doc.embedJpg(im.bytes);
    if (fit === 'image') {
      const page = doc.addPage([img.width, img.height]);
      page.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
    } else {
      const landscape = img.width > img.height;
      const [pw, ph] = landscape ? [A4[1], A4[0]] : A4;
      const m = 36;
      const s = Math.min((pw - 2 * m) / img.width, (ph - 2 * m) / img.height, 1);
      const w = img.width * s;
      const h = img.height * s;
      doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
    }
  }
  return doc.save();
}

export async function getMetadata(bytes: Bytes): Promise<DocMetadata> {
  const doc = await load(bytes);
  return {
    title: doc.getTitle(),
    author: doc.getAuthor(),
    subject: doc.getSubject(),
    keywords: doc.getKeywords()?.split(/[,;]\s*|\s+/).filter(Boolean),
    creator: doc.getCreator(),
    producer: doc.getProducer(),
  };
}

export async function setMetadata(bytes: Bytes, meta: DocMetadata): Promise<Bytes> {
  const doc = await load(bytes);
  if (meta.title !== undefined) doc.setTitle(meta.title);
  if (meta.author !== undefined) doc.setAuthor(meta.author);
  if (meta.subject !== undefined) doc.setSubject(meta.subject);
  if (meta.keywords !== undefined) doc.setKeywords(meta.keywords);
  if (meta.creator !== undefined) doc.setCreator(meta.creator);
  doc.setProducer(meta.producer ?? 'jPDF');
  doc.setModificationDate(new Date());
  return doc.save();
}

function copyMetadata(src: PDFDocument, out: PDFDocument) {
  const t = src.getTitle();
  const a = src.getAuthor();
  const s = src.getSubject();
  const k = src.getKeywords();
  if (t) out.setTitle(t);
  if (a) out.setAuthor(a);
  if (s) out.setSubject(s);
  if (k) out.setKeywords([k]);
}

/** Re-save with object streams; removes unused objects and usually shrinks the file. */
export async function optimize(bytes: Bytes): Promise<Bytes> {
  const src = await load(bytes);
  const out = await PDFDocument.create();
  copyMetadata(src, out);
  const pages = await out.copyPages(src, src.getPageIndices());
  pages.forEach((p) => out.addPage(p));
  return out.save({ useObjectStreams: true });
}

function rectBox(r: Rect) {
  const x = Math.min(r[0], r[2]);
  const y = Math.min(r[1], r[3]);
  return { x, y, width: Math.abs(r[2] - r[0]), height: Math.abs(r[3] - r[1]) };
}

function addTextNote(doc: PDFDocument, page: PDFPage, a: Extract<Annotation, { type: 'note' }>) {
  const c = hexToRgb(a.color);
  const annot = doc.context.obj({
    Type: 'Annot',
    Subtype: 'Text',
    Rect: [a.x, a.y - 20, a.x + 20, a.y],
    Contents: PDFHexString.fromText(a.text),
    T: PDFString.of('jPDF'),
    Name: 'Comment',
    C: [c.red, c.green, c.blue],
    F: 4,
    M: PDFString.fromDate(new Date()),
  });
  const ref = doc.context.register(annot);
  const existing = page.node.Annots();
  if (existing) existing.push(ref);
  else page.node.set(PDFName.of('Annots'), doc.context.obj([ref]));
}

/**
 * Burn annotations into the page content (like "flatten"), except sticky notes,
 * which are written as real /Text annotations so other readers show them as comments.
 * Coordinates are in each page's PDF user space.
 */
export async function applyAnnotations(bytes: Bytes, annotations: Annotation[]): Promise<Bytes> {
  if (annotations.length === 0) return bytes;
  const doc = await load(bytes);
  const pages = doc.getPages();
  let helv: PDFFont | undefined;
  let helvBold: PDFFont | undefined;
  const font = async (bold: boolean) =>
    bold
      ? (helvBold ??= await doc.embedFont(StandardFonts.HelveticaBold))
      : (helv ??= await doc.embedFont(StandardFonts.Helvetica));

  for (const a of annotations) {
    const page = pages[a.page];
    if (!page) throw new Error(`Annotation refers to missing page ${a.page + 1}`);
    switch (a.type) {
      case 'highlight':
        page.drawRectangle({ ...rectBox(a.rect), color: hexToRgb(a.color), opacity: a.opacity ?? 0.35 });
        break;
      case 'rect':
        page.drawRectangle({ ...rectBox(a.rect), borderColor: hexToRgb(a.color), borderWidth: a.width ?? 2 });
        break;
      case 'whiteout':
        page.drawRectangle({ ...rectBox(a.rect), color: rgb(1, 1, 1) });
        break;
      case 'redact':
        page.drawRectangle({ ...rectBox(a.rect), color: rgb(0, 0, 0) });
        break;
      case 'ink': {
        const pts = a.points;
        const color = hexToRgb(a.color);
        const thickness = a.width ?? 2;
        if (pts.length === 1) {
          page.drawCircle({ x: pts[0][0], y: pts[0][1], size: thickness / 2, color });
        }
        for (let i = 1; i < pts.length; i++) {
          page.drawLine({
            start: { x: pts[i - 1][0], y: pts[i - 1][1] },
            end: { x: pts[i][0], y: pts[i][1] },
            thickness,
            color,
            lineCap: 1,
          });
        }
        break;
      }
      case 'text': {
        if (!isWinAnsiEncodable(a.text)) throw new Error('Text needs an image fallback for non-Latin characters');
        const f = await font(false);
        a.text.split('\n').forEach((line, i) => {
          page.drawText(line, { x: a.x, y: a.y - i * a.size * 1.2, size: a.size, font: f, color: hexToRgb(a.color) });
        });
        break;
      }
      case 'stamp': {
        if (!isWinAnsiEncodable(a.text)) throw new Error('Stamp needs an image fallback for non-Latin characters');
        const f = await font(true);
        const color = hexToRgb(a.color);
        const tw = f.widthOfTextAtSize(a.text, a.size);
        const pad = a.size * 0.4;
        page.drawRectangle({
          x: a.x - pad,
          y: a.y - pad,
          width: tw + 2 * pad,
          height: a.size + pad,
          borderColor: color,
          borderWidth: Math.max(1.5, a.size / 10),
          opacity: 0,
          borderOpacity: 0.9,
        });
        page.drawText(a.text, { x: a.x, y: a.y, size: a.size, font: f, color, opacity: 0.9 });
        break;
      }
      case 'note':
        addTextNote(doc, page, a);
        break;
      case 'image': {
        const img = await doc.embedPng(a.png);
        page.drawImage(img, rectBox(a.rect));
        break;
      }
    }
  }
  return doc.save();
}

export interface Bookmark {
  title: string;
  /** 0-based page index. */
  page: number;
  children?: Bookmark[];
}

/** Replace the document outline (bookmarks). An empty list removes it. */
export async function setBookmarks(bytes: Bytes, items: Bookmark[]): Promise<Bytes> {
  const doc = await load(bytes);
  const pages = doc.getPages();
  const ctx = doc.context;
  const count = (list: Bookmark[]): number => list.reduce((n, b) => n + 1 + count(b.children ?? []), 0);
  const build = (list: Bookmark[], parent: PDFRef): PDFRef[] => {
    const refs = list.map(() => ctx.nextRef());
    list.forEach((b, i) => {
      const page = pages[b.page];
      if (!page) throw new Error(`Bookmark "${b.title}" refers to missing page ${b.page + 1}`);
      const dict = ctx.obj({
        Title: PDFHexString.fromText(b.title),
        Parent: parent,
        Dest: [page.ref, 'XYZ', null, page.getHeight(), null],
      }) as PDFDict;
      if (i > 0) dict.set(PDFName.of('Prev'), refs[i - 1]);
      if (i < list.length - 1) dict.set(PDFName.of('Next'), refs[i + 1]);
      const kids = build(b.children ?? [], refs[i]);
      if (kids.length) {
        dict.set(PDFName.of('First'), kids[0]);
        dict.set(PDFName.of('Last'), kids[kids.length - 1]);
        dict.set(PDFName.of('Count'), ctx.obj(count(b.children!)));
      }
      ctx.assign(refs[i], dict);
    });
    return refs;
  };
  if (items.length === 0) {
    doc.catalog.delete(PDFName.of('Outlines'));
    return doc.save();
  }
  const rootRef = ctx.nextRef();
  const top = build(items, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', First: top[0], Last: top[top.length - 1], Count: count(items) }));
  doc.catalog.set(PDFName.of('Outlines'), rootRef);
  doc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
  return doc.save();
}

export interface AttachmentInput {
  name: string;
  bytes: Bytes;
  mimeType?: string;
  description?: string;
}

export async function addAttachments(bytes: Bytes, files: AttachmentInput[]): Promise<Bytes> {
  const doc = await load(bytes);
  for (const f of files) {
    await doc.attach(f.bytes, f.name, {
      mimeType: f.mimeType || 'application/octet-stream',
      description: f.description,
      creationDate: new Date(),
      modificationDate: new Date(),
    });
  }
  return doc.save();
}

/** Margins in PDF points, measured on the unrotated page. */
export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Shrink the visible area (CropBox) of the given pages. */
export async function cropPages(bytes: Bytes, indices: number[], m: Margins): Promise<Bytes> {
  const doc = await load(bytes);
  const pages = doc.getPages();
  for (const i of indices) {
    const page = pages[i];
    if (!page) throw new Error(`Page ${i + 1} does not exist`);
    const box = page.getCropBox();
    const width = box.width - m.left - m.right;
    const height = box.height - m.top - m.bottom;
    if (width < 1 || height < 1) throw new Error(`Margins are larger than page ${i + 1}`);
    page.setCropBox(box.x + m.left, box.y + m.bottom, width, height);
  }
  return doc.save();
}

export type Align = 'left' | 'center' | 'right';

export interface HeaderFooterOptions {
  header?: string;
  footer?: string;
  align?: Align;
  size?: number;
  margin?: number;
  color?: string;
  /** 0-based pages to stamp; default all. */
  pages?: number[];
  /** Bates numbering: {bates} = prefix + zero-padded counter + suffix. */
  bates?: { prefix?: string; suffix?: string; start?: number; digits?: number };
  date?: Date;
}

/**
 * Stamp header/footer text. Tokens: {n} page number, {total} page count,
 * {bates} Bates number (counts stamped pages only), {date} yyyy-mm-dd.
 */
export async function addHeaderFooter(bytes: Bytes, opts: HeaderFooterOptions): Promise<Bytes> {
  const header = opts.header?.trim() ?? '';
  const footer = opts.footer?.trim() ?? '';
  if (!header && !footer) throw new Error('Header and footer are empty');
  for (const s of [header, footer]) {
    if (!isWinAnsiEncodable(s)) throw new Error('Header/footer text must use Latin characters');
  }
  const doc = await load(bytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const size = opts.size ?? 10;
  const margin = opts.margin ?? 24;
  const align = opts.align ?? 'center';
  const color = hexToRgb(opts.color ?? '#333333');
  const all = doc.getPages();
  const targets = opts.pages ?? [...all.keys()];
  const d = opts.date ?? new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const b = opts.bates ?? {};
  targets.forEach((idx, k) => {
    const page = all[idx];
    if (!page) throw new Error(`Page ${idx + 1} does not exist`);
    const bates = `${b.prefix ?? ''}${String((b.start ?? 1) + k).padStart(b.digits ?? 6, '0')}${b.suffix ?? ''}`;
    const fill = (tpl: string) =>
      tpl.replace(/\{n\}/g, String(idx + 1)).replace(/\{total\}/g, String(all.length)).replace(/\{bates\}/g, bates).replace(/\{date\}/g, date);
    const { x: bx, y: by, width, height } = page.getCropBox();
    const draw = (tpl: string, y: number) => {
      if (!tpl) return;
      const label = fill(tpl);
      const tw = font.widthOfTextAtSize(label, size);
      const x = align === 'left' ? bx + margin : align === 'right' ? bx + width - margin - tw : bx + (width - tw) / 2;
      page.drawText(label, { x, y, size, font, color });
    };
    draw(header, by + height - margin - size);
    draw(footer, by + margin);
  });
  return doc.save();
}

/** Replace pages with full-page PNG images of the same size (used for true redaction). */
export async function replacePagesWithImages(bytes: Bytes, images: Map<number, Bytes>): Promise<Bytes> {
  const doc = await load(bytes);
  const pages = doc.getPages();
  for (const [idx, png] of images) {
    const old = pages[idx];
    if (!old) throw new Error(`Page ${idx + 1} does not exist`);
    const { width, height } = old.getSize();
    const rotation = old.getRotation().angle;
    const img = await doc.embedPng(png);
    // The image is the rendered (already rotated) view, so the new page is unrotated in display orientation.
    const [w, h] = rotation % 180 === 0 ? [width, height] : [height, width];
    doc.removePage(idx);
    doc.insertPage(idx, [w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
  }
  return doc.save();
}

export interface SanitizeOptions {
  metadata?: boolean;
  attachments?: boolean;
  javascript?: boolean;
  annotations?: boolean;
}

/** Remove hidden information: metadata, embedded files, document JavaScript/actions, annotations. */
export async function sanitize(bytes: Bytes, opts: SanitizeOptions = { metadata: true, attachments: true, javascript: true }): Promise<Bytes> {
  const doc = await load(bytes);
  const cat = doc.catalog;
  if (opts.metadata) {
    cat.delete(PDFName.of('Metadata'));
    const info = doc.context.trailerInfo.Info;
    if (info) doc.context.assign(info as PDFRef, doc.context.obj({}));
    doc.setProducer('jPDF');
  }
  const names = cat.lookupMaybe(PDFName.of('Names'), PDFDict);
  if (opts.attachments) names?.delete(PDFName.of('EmbeddedFiles'));
  if (opts.javascript) {
    names?.delete(PDFName.of('JavaScript'));
    cat.delete(PDFName.of('OpenAction'));
    cat.delete(PDFName.of('AA'));
    for (const page of doc.getPages()) page.node.delete(PDFName.of('AA'));
  }
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    if (!annots) continue;
    if (opts.annotations) {
      page.node.delete(PDFName.of('Annots'));
      continue;
    }
    for (let i = annots.size() - 1; i >= 0; i--) {
      const a = annots.lookup(i);
      if (!(a instanceof PDFDict)) continue;
      const sub = a.get(PDFName.of('Subtype'));
      if (opts.attachments && sub === PDFName.of('FileAttachment')) annots.remove(i);
      else if (opts.javascript) {
        a.delete(PDFName.of('AA'));
        const action = a.lookupMaybe(PDFName.of('A'), PDFDict);
        if (action?.get(PDFName.of('S')) === PDFName.of('JavaScript')) a.delete(PDFName.of('A'));
      }
    }
  }
  return doc.save();
}

export interface TextEdit {
  page: number;
  /** Exact text of one run, as extracted. */
  from: string;
  to: string;
  /** Which matching run on the page, in content-stream order. */
  occurrence: number;
  /** Baseline origin and size in PDF user space. Used when the original font cannot draw `to`. */
  x: number;
  y: number;
  size: number;
  /** Glyph box in PDF user space. Covered when the original operators cannot be found. */
  rect: Rect;
  /** Image replacement for text the standard fonts cannot encode. */
  png?: Bytes;
  pngRect?: Rect;
}

/**
 * Replace one existing text run.
 * `removed` is false when the run's operators could not be matched (custom encoding);
 * the new text is then painted over a white rectangle and the old characters can remain searchable.
 */
export async function replaceText(bytes: Bytes, edit: TextEdit): Promise<{ bytes: Bytes; removed: boolean }> {
  const doc = await load(bytes);
  const page = doc.getPages()[edit.page];
  if (!page) throw new Error(`Page ${edit.page + 1} does not exist`);

  let removed = false;
  let reuse = false;
  let left = edit.occurrence;
  for (const piece of contentPieces(doc, page)) {
    const hits = scanShows(piece.text).filter((op) => sameText(op.raw, edit.from));
    if (left >= hits.length) {
      left -= hits.length;
      continue;
    }
    const op = hits[left];
    reuse = op.raw === edit.from && isAsciiText(edit.to) && [...edit.to].every((ch) => edit.from.includes(ch));
    const replacement = reuse ? `${encodePdfLiteral(edit.to)} Tj` : '() Tj';
    const next = piece.text.slice(0, op.start) + replacement + piece.text.slice(op.end);
    doc.context.assign(piece.ref, doc.context.stream(latin1ToBytes(next)));
    removed = true;
    break;
  }

  if (!removed) {
    const [x1, y1, x2, y2] = edit.rect;
    page.drawRectangle({ ...rectBox([x1 - 1, y1 - 1, x2 + 1, y2 + 1]), color: rgb(1, 1, 1) });
  }
  if (edit.to && !(removed && reuse)) await paintReplacement(doc, page, edit);
  return { bytes: await doc.save(), removed };
}

async function paintReplacement(doc: PDFDocument, page: PDFPage, edit: TextEdit) {
  if (edit.png && edit.pngRect) {
    const img = await doc.embedPng(edit.png);
    page.drawImage(img, rectBox(edit.pngRect));
    return;
  }
  if (!isWinAnsiEncodable(edit.to)) throw new Error('Text needs an image fallback for non-Latin characters');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const size = edit.size > 0 ? edit.size : 12;
  const color = rgb(0.1, 0.1, 0.1);
  edit.to.split('\n').forEach((line, i) => {
    if (line) page.drawText(line, { x: edit.x, y: edit.y - i * size * 1.2, size, font, color });
  });
}

function contentPieces(doc: PDFDocument, page: PDFPage): { ref: PDFRef; text: string }[] {
  const pieces: { ref: PDFRef; text: string }[] = [];
  const push = (ref: PDFRef) => {
    const obj = doc.context.lookup(ref);
    if (!(obj instanceof PDFRawStream)) return;
    pieces.push({ ref, text: latin1(decodePDFRawStream(obj).decode()) });
  };
  const entry = page.node.get(PDFName.of('Contents'));
  const walk = (array: PDFArray) => {
    for (let i = 0; i < array.size(); i++) {
      const item = array.get(i);
      if (item instanceof PDFRef) push(item);
    }
  };
  if (entry instanceof PDFRef) {
    const obj = doc.context.lookup(entry);
    if (obj instanceof PDFArray) walk(obj);
    else push(entry);
  } else if (entry instanceof PDFArray) walk(entry);
  return pieces;
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 0x8000)));
  }
  return s;
}

function latin1ToBytes(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 255;
  return out;
}

function isAsciiText(text: string): boolean {
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

function encodePdfLiteral(text: string): string {
  let out = '(';
  for (const ch of text) out += ch === '(' || ch === ')' || ch === '\\' ? `\\${ch}` : ch;
  return `${out})`;
}

/** UTF-16BE text, including a leading BOM, or null when the bytes are not that encoding. */
function utf16Text(raw: string): string | null {
  let s = raw;
  if (s.length >= 2 && s.charCodeAt(0) === 0xfe && s.charCodeAt(1) === 0xff) s = s.slice(2);
  if (s.length < 2 || s.length % 2 !== 0) return null;
  let zeros = 0;
  let out = '';
  for (let i = 0; i < s.length; i += 2) {
    if (s.charCodeAt(i) === 0) zeros++;
    out += String.fromCharCode((s.charCodeAt(i) << 8) | s.charCodeAt(i + 1));
  }
  return zeros >= s.length / 4 ? out : null;
}

function sameText(raw: string, from: string): boolean {
  return raw === from || utf16Text(raw) === from;
}

interface ShowOp {
  raw: string;
  start: number;
  end: number;
}

function readLiteral(s: string, i: number): { text: string; end: number } {
  let text = '';
  let depth = 1;
  i++;
  while (i < s.length && depth > 0) {
    const c = s[i++];
    if (c === '\\') {
      const n = s[i++];
      if (n === undefined) break;
      if (n === 'n') text += '\n';
      else if (n === 'r') text += '\r';
      else if (n === 't') text += '\t';
      else if (n === 'b') text += '\b';
      else if (n === 'f') text += '\f';
      else if (n === '\n') continue;
      else if (n === '\r') {
        if (s[i] === '\n') i++;
      } else if (n >= '0' && n <= '7') {
        let oct = n;
        for (let k = 0; k < 2 && s[i] >= '0' && s[i] <= '7'; k++) oct += s[i++];
        text += String.fromCharCode(parseInt(oct, 8));
      } else text += n;
    } else if (c === '(') {
      depth++;
      text += '(';
    } else if (c === ')') {
      depth--;
      if (depth > 0) text += ')';
    } else text += c;
  }
  return { text, end: i };
}

function readHex(s: string, i: number): { text: string; end: number } {
  i++;
  let hex = '';
  while (i < s.length && s[i] !== '>') {
    const c = s[i++];
    if (c !== ' ' && c !== '\n' && c !== '\r' && c !== '\t' && c !== '\f') hex += c;
  }
  if (s[i] === '>') i++;
  if (hex.length % 2) hex += '0';
  let text = '';
  for (let k = 0; k < hex.length; k += 2) {
    const b = parseInt(hex.slice(k, k + 2), 16);
    text += String.fromCharCode(Number.isNaN(b) ? 0 : b);
  }
  return { text, end: i };
}

function readArray(s: string, i: number): { text: string; end: number } {
  let text = '';
  i++;
  while (i < s.length && s[i] !== ']') {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length || s[i] === ']') break;
    if (s[i] === '(') {
      const lit = readLiteral(s, i);
      text += lit.text;
      i = lit.end;
    } else if (s[i] === '<' && s[i + 1] !== '<') {
      const hex = readHex(s, i);
      text += hex.text;
      i = hex.end;
    } else if (s[i] === '<' && s[i + 1] === '<') i = skipDict(s, i);
    else {
      i++;
      while (i < s.length && !/[\s\[\]()<>]/.test(s[i])) i++;
    }
  }
  if (s[i] === ']') i++;
  return { text, end: i };
}

function skipDict(s: string, i: number): number {
  let depth = 0;
  while (i < s.length) {
    if (s[i] === '(') {
      i = readLiteral(s, i).end;
      continue;
    }
    if (s[i] === '<' && s[i + 1] === '<') {
      depth++;
      i += 2;
      continue;
    }
    if (s[i] === '>' && s[i + 1] === '>') {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    if (s[i] === '<') {
      i = readHex(s, i).end;
      continue;
    }
    i++;
  }
  return i;
}

/** Show-text operators (Tj, TJ, ', "). Operand bytes are latin-1. */
function scanShows(s: string): ShowOp[] {
  const ops: ShowOp[] = [];
  let i = 0;
  let pending: { raw: string; start: number } | null = null;
  const skipWs = () => {
    while (i < s.length) {
      if (/\s/.test(s[i])) i++;
      else if (s[i] === '%') while (i < s.length && s[i] !== '\n') i++;
      else break;
    }
  };
  while (i < s.length) {
    skipWs();
    if (i >= s.length) break;
    const c = s[i];
    if (c === '(') {
      const start = i;
      const lit = readLiteral(s, i);
      pending = { raw: lit.text, start };
      i = lit.end;
      continue;
    }
    if (c === '<' && s[i + 1] !== '<') {
      const start = i;
      const hex = readHex(s, i);
      pending = { raw: hex.text, start };
      i = hex.end;
      continue;
    }
    if (c === '<' && s[i + 1] === '<') {
      i = skipDict(s, i);
      pending = null;
      continue;
    }
    if (c === '[') {
      const start = i;
      const arr = readArray(s, i);
      pending = { raw: arr.text, start };
      i = arr.end;
      continue;
    }
    if (c === '/') {
      i++;
      while (i < s.length && !/[\s<>\[\](){}/%]/.test(s[i])) i++;
      pending = null;
      continue;
    }
    const num = (c >= '0' && c <= '9') || c === '.' || ((c === '+' || c === '-') && /[0-9.]/.test(s[i + 1] ?? ''));
    if (num) {
      i++;
      while (i < s.length && /[0-9.]/.test(s[i])) i++;
      pending = null;
      continue;
    }
    const startWord = i;
    if (c === "'" || c === '"') i++;
    else while (i < s.length && /[A-Za-z*]/.test(s[i])) i++;
    const word = s.slice(startWord, i);
    if (pending && (word === 'Tj' || word === 'TJ' || word === "'" || word === '"')) {
      ops.push({ raw: pending.raw, start: pending.start, end: i });
    }
    pending = null;
    if (word === 'BI') {
      const mark = s.slice(i).search(/\sEI(\s|$)/);
      i = mark < 0 ? s.length : i + mark + 3;
    }
    if (i === startWord) i++;
  }
  return ops;
}
