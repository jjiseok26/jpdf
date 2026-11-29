/** Minimal structural types so this module works with both the browser and Node builds of pdf.js. */
export interface PdfPageLike {
  getTextContent(): Promise<{ items: object[] }>;
}
export interface PdfDocLike {
  numPages: number;
  getPage(n: number): Promise<PdfPageLike>;
}
export interface PdfInspectPageLike extends PdfPageLike {
  rotate: number;
  view: number[];
  getAnnotations(): Promise<{ subtype?: string }[]>;
}
export interface PdfInspectDocLike {
  numPages: number;
  getPage(n: number): Promise<PdfInspectPageLike>;
}

export interface DocReport {
  pages: number;
  words: number;
  characters: number;
  /** 0-based pages with no extractable text (scanned or image-only; OCR candidates). */
  noTextPages: number[];
  /** 0-based pages whose size differs from page 1. */
  differentSizePages: number[];
  /** 0-based pages that carry annotations (excluding links). */
  annotatedPages: number[];
  /** 0-based pages with a /Rotate value. */
  rotatedPages: number[];
}

export async function inspectDocument(doc: PdfInspectDocLike, texts?: string[]): Promise<DocReport> {
  texts ??= await extractPageTexts(doc);
  const r: DocReport = { pages: doc.numPages, words: 0, characters: 0, noTextPages: [], differentSizePages: [], annotatedPages: [], rotatedPages: [] };
  let first = '';
  for (let i = 0; i < doc.numPages; i++) {
    const page = await doc.getPage(i + 1);
    const text = texts[i] ?? '';
    r.words += text.split(/\s+/).filter(Boolean).length;
    r.characters += text.replace(/\s/g, '').length;
    if (!text.trim()) r.noTextPages.push(i);
    const [x1, y1, x2, y2] = page.view;
    const size = `${Math.round(Math.abs(x2 - x1))}x${Math.round(Math.abs(y2 - y1))}`;
    if (i === 0) first = size;
    else if (size !== first) r.differentSizePages.push(i);
    if (page.rotate % 360) r.rotatedPages.push(i);
    if ((await page.getAnnotations()).some((a) => a.subtype !== 'Link')) r.annotatedPages.push(i);
  }
  return r;
}

export interface PageDiff {
  page: number;
  added: string[];
  removed: string[];
}

function lines(text: string): string[] {
  return text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

/** Line-level LCS diff of two line lists. */
export function diffLines(a: string[], b: string[]): { added: string[]; removed: string[] } {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--)
    for (let j = n - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) removed.push(a[i++]);
    else added.push(b[j++]);
  }
  removed.push(...a.slice(i));
  added.push(...b.slice(j));
  return { added, removed };
}

/** Compare two documents page by page; only pages with differences are returned. */
export function compareTexts(left: string[], right: string[]): PageDiff[] {
  const out: PageDiff[] = [];
  for (let p = 0; p < Math.max(left.length, right.length); p++) {
    const d = diffLines(lines(left[p] ?? ''), lines(right[p] ?? ''));
    if (d.added.length || d.removed.length) out.push({ page: p, ...d });
  }
  return out;
}

export function diffReport(diffs: PageDiff[], leftName: string, rightName: string): string {
  const head = `Compare: ${leftName} ↔ ${rightName}\nChanged pages: ${diffs.length}\n`;
  return (
    head +
    diffs
      .map((d) => [`\n===== Page ${d.page + 1} =====`, ...d.removed.map((l) => `- ${l}`), ...d.added.map((l) => `+ ${l}`)].join('\n'))
      .join('\n') +
    '\n'
  );
}

export interface TextItemLike {
  str?: unknown;
  width?: number;
  height?: number;
  transform?: number[];
}

export interface TextRun {
  str: string;
  /** Index of this exact string among runs on the same page, in reading order. */
  occurrence: number;
  /** Baseline origin in PDF user space. */
  x: number;
  y: number;
  size: number;
  rect: [number, number, number, number];
}

/**
 * Text runs a user can click. Hit boxes assume horizontal text.
 * ponytail: vertical or rotated runs still edit if the box is hit; tighten the box from the text matrix when a rotated file needs it.
 */
export function textRunsFromItems(items: object[]): TextRun[] {
  const seen = new Map<string, number>();
  const runs: TextRun[] = [];
  for (const it of items as TextItemLike[]) {
    if (typeof it.str !== 'string' || !it.str.trim() || !it.transform || it.transform.length < 6) continue;
    const [a, b, c, d, x, y] = it.transform;
    const size = Math.hypot(c, d) || Math.hypot(a, b) || it.height || 12;
    const width = typeof it.width === 'number' && it.width > 0 ? it.width : size * it.str.length * 0.5;
    const occurrence = seen.get(it.str) ?? 0;
    seen.set(it.str, occurrence + 1);
    runs.push({
      str: it.str,
      occurrence,
      x,
      y,
      size,
      rect: [x, y - size * 0.25, x + width, y + size * 0.85],
    });
  }
  return runs;
}

export async function extractPageTexts(doc: PdfDocLike): Promise<string[]> {
  const out: string[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const { items } = await page.getTextContent();
    let s = '';
    for (const it of items as { str?: unknown; hasEOL?: boolean }[]) {
      if (typeof it.str !== 'string') continue;
      s += it.str;
      if (it.hasEOL) s += '\n';
    }
    out.push(s.replace(/[ \t]+\n/g, '\n').trim());
  }
  return out;
}

export function textsToTxt(pages: string[]): string {
  return pages.map((t, i) => `===== Page ${i + 1} =====\n${t}`).join('\n\n') + '\n';
}

export interface SearchHit {
  page: number;
  index: number;
  snippet: string;
}

export function searchTexts(pages: string[], query: string, opts: { caseSensitive?: boolean; limit?: number } = {}): SearchHit[] {
  const q = query.trim();
  if (!q) return [];
  const limit = opts.limit ?? 500;
  const needle = opts.caseSensitive ? q : q.toLocaleLowerCase();
  const hits: SearchHit[] = [];
  pages.forEach((raw, page) => {
    const text = raw.replace(/\s+/g, ' ');
    const hay = opts.caseSensitive ? text : text.toLocaleLowerCase();
    let from = 0;
    while (hits.length < limit) {
      const idx = hay.indexOf(needle, from);
      if (idx < 0) break;
      const a = Math.max(0, idx - 30);
      const b = Math.min(text.length, idx + q.length + 30);
      hits.push({
        page,
        index: idx,
        snippet: (a > 0 ? '…' : '') + text.slice(a, b) + (b < text.length ? '…' : ''),
      });
      from = idx + needle.length;
    }
  });
  return hits;
}
