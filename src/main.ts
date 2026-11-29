import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, PageViewport } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as ops from './core/pdf-ops';
import { extractPageTexts, searchTexts, textsToTxt, inspectDocument, compareTexts, diffReport, textRunsFromItems, type TextRun } from './core/text';
import { t, applyI18n, getLang, setLang } from './ui/i18n';
import { rasterizeText, rasterizeWatermark, imageFileToPng, canvasToBytes } from './ui/raster';
import { $, toast, busy, askText, askTextWithAlt, download, readFile, formatBytes, errorMessage, svgEl } from './ui/dom';
import './styles.css';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

const assetBase = new URL('pdfjs/', new URL(import.meta.env.BASE_URL, location.href)).href;
const loadPdf = (bytes: Uint8Array) =>
  pdfjsLib.getDocument({
    data: bytes.slice(),
    cMapUrl: `${assetBase}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assetBase}standard_fonts/`,
  }).promise;

type Mode = 'read' | 'edit' | 'comment' | 'organize' | 'tools';
type EditRun = TextRun & { page: number };
type Tool = 'none' | 'highlight' | 'rect' | 'ink' | 'text' | 'note' | 'stamp' | 'whiteout' | 'redact' | 'image' | 'eraser';
type NavTab = 'thumbs' | 'bookmarks' | 'attachments';
type Annot = ops.Annotation & { id: string };
type OrgItem = { key: number } & ops.PagePlanItem;

interface Snapshot {
  bytes: Uint8Array;
  annots: Annot[];
}
interface PageView {
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  svg: SVGSVGElement;
  viewport: PageViewport;
  rendered: boolean;
}

const state = {
  bytes: null as Uint8Array | null,
  fileName: 'document.pdf',
  pdf: null as PDFDocumentProxy | null,
  mode: 'read' as Mode,
  scale: 1,
  fit: true,
  annots: [] as Annot[],
  tool: 'none' as Tool,
  history: [] as Snapshot[],
  future: [] as Snapshot[],
  texts: null as string[] | null,
  pages: [] as PageView[],
  currentPage: 0,
  plan: [] as OrgItem[],
  renderGen: 0,
  docGen: 0,
  pendingImage: null as { png: Uint8Array; width: number; height: number; url: string } | null,
  nav: 'thumbs' as NavTab,
  bookmarks: [] as ops.Bookmark[],
  speaking: false,
  textRuns: [] as EditRun[],
};

let nextId = 1;
const uid = () => `a${nextId++}`;
const stem = () => state.fileName.replace(/\.pdf$/i, '');
const imageUrls = new Map<string, string>();

// ---------------------------------------------------------------- document lifecycle

async function openNew(bytes: Uint8Array, name: string) {
  const pdf = await loadPdf(bytes);
  if (state.speaking) stopSpeaking();
  state.history = [];
  state.future = [];
  state.annots = [];
  state.fileName = name;
  $('welcome').classList.add('hidden');
  document.body.classList.add('has-doc');
  await showDocument(bytes, pdf, false);
}

async function showDocument(bytes: Uint8Array, pdf?: PDFDocumentProxy, keepScroll = true) {
  pdf ??= await loadPdf(bytes);
  const old = state.pdf;
  state.pdf = pdf;
  state.bytes = bytes;
  state.texts = null;
  state.docGen++;
  thumbCache.clear();
  void old?.destroy();
  setMode(state.mode, true);
  await renderViewer(keepScroll);
  renderThumbs();
  void renderBookmarks();
  void renderAttachments();
  buildPlan();
  if (state.mode === 'organize') renderOrganizer();
  void fillMetadata();
  if (($<HTMLInputElement>('search-input')).value.trim()) void runSearch();
  updateChrome();
}

function snapshot(): Snapshot {
  return { bytes: state.bytes!, annots: [...state.annots] };
}

function pushHistory() {
  state.history.push(snapshot());
  if (state.history.length > 50) state.history.shift();
  state.future = [];
}

async function commit(bytes: Uint8Array) {
  pushHistory();
  state.annots = [];
  await showDocument(bytes);
}

async function restore(s: Snapshot) {
  const sameBytes = s.bytes === state.bytes;
  state.annots = s.annots;
  if (sameBytes) {
    redrawAllAnnots();
    updateChrome();
  } else {
    await showDocument(s.bytes);
  }
}

async function undo() {
  const s = state.history.pop();
  if (!s) return;
  state.future.push(snapshot());
  await restore(s);
}

async function redo() {
  const s = state.future.pop();
  if (!s) return;
  state.history.push(snapshot());
  await restore(s);
}

/** Convert UI annotations to core annotations, rasterizing text the standard fonts can't encode. */
async function toCoreAnnots(annots: Annot[]): Promise<ops.Annotation[]> {
  const out: ops.Annotation[] = [];
  for (const { id: _id, ...a } of annots) {
    if ((a.type === 'text' || a.type === 'stamp') && !ops.isWinAnsiEncodable(a.text)) {
      const { png, rect } = await rasterizeText(a.text, a.x, a.y, a.size, a.color, a.type === 'stamp');
      out.push({ type: 'image', page: a.page, rect, png });
    } else {
      out.push(a);
    }
  }
  return out;
}

/** Current bytes with pending annotations burned in; redacted pages are rasterized so their content is gone. */
async function flattenedBytes(): Promise<Uint8Array> {
  if (!state.bytes) throw new Error('No document');
  if (state.annots.length === 0) return state.bytes;
  const out = await ops.applyAnnotations(state.bytes, await toCoreAnnots(state.annots));
  const redacted = [...new Set(state.annots.filter((a) => a.type === 'redact').map((a) => a.page))];
  if (!redacted.length) return out;
  const images = new Map<number, Uint8Array>();
  const doc = await loadPdf(out);
  try {
    for (const i of redacted) images.set(i, await renderPageImage(doc, i, 2));
  } finally {
    await doc.destroy();
  }
  toast(t('redacted', { n: redacted.length }));
  return ops.replacePagesWithImages(out, images);
}

async function renderPageImage(doc: PDFDocumentProxy, idx: number, scale: number, type: 'image/png' | 'image/jpeg' = 'image/png') {
  const page = await doc.getPage(idx + 1);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvasToBytes(canvas, type, 0.92);
}

/** Run a document-changing operation on the (flattened) document and record it in history. */
async function runOp(fn: (b: Uint8Array) => Promise<Uint8Array>, message = t('done')) {
  try {
    await busy(async () => {
      const out = await fn(await flattenedBytes());
      await commit(out);
    });
    if (message) toast(message);
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

/** Run an export that does not change the document. */
async function runExport(fn: (b: Uint8Array) => Promise<void>) {
  try {
    await busy(async () => fn(await flattenedBytes()));
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

async function save() {
  if (!state.bytes) return;
  try {
    await busy(async () => {
      if (state.annots.length) await commit(await flattenedBytes());
      download(state.bytes!, state.fileName);
    });
    toast(t('saved', { name: state.fileName }));
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

// ---------------------------------------------------------------- chrome

function updateChrome() {
  const has = !!state.pdf;
  $<HTMLButtonElement>('btn-save').disabled = !has;
  $<HTMLButtonElement>('btn-print').disabled = !has;
  $<HTMLButtonElement>('btn-undo').disabled = state.history.length === 0;
  $<HTMLButtonElement>('btn-redo').disabled = state.future.length === 0;
  $('file-name').textContent = has ? state.fileName : '';
  $('page-total').textContent = String(state.pdf?.numPages ?? 0);
  $<HTMLInputElement>('page-input').value = String(state.currentPage + 1);
  $('btn-zoom-label').textContent = `${Math.round(state.scale * 100)}%`;
  const n = state.annots.length;
  $('pending-count').textContent = n ? t('pending', { n }) : '';
  $<HTMLButtonElement>('btn-apply-annots').disabled = n === 0;
  $('btn-lang').textContent = getLang() === 'ko' ? 'EN' : '한국어';
  document.querySelectorAll<HTMLElement>('.thumb').forEach((el, i) => el.classList.toggle('active', i === state.currentPage));
}

function setMode(mode: Mode, silent = false) {
  if (!state.pdf && !silent) return;
  state.mode = mode;
  document.querySelectorAll<HTMLElement>('.mode').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  const organize = mode === 'organize';
  $('viewer').classList.toggle('hidden', !state.pdf || organize);
  $('organizer').classList.toggle('hidden', !state.pdf || !organize);
  $('organize-bar').classList.toggle('hidden', !state.pdf || !organize);
  $('comment-bar').classList.toggle('hidden', !state.pdf || mode !== 'comment');
  $('edit-bar').classList.toggle('hidden', !state.pdf || mode !== 'edit');
  $('panel-tools').classList.toggle('hidden', mode !== 'tools');
  const searching = !!$<HTMLInputElement>('search-input').value.trim();
  $('panel-search').classList.toggle('hidden', mode === 'tools' || !searching);
  $('panel-thumbs').classList.toggle('hidden', mode === 'tools' || searching);
  document.body.dataset.mode = mode;
  document.body.dataset.tool = mode === 'comment' ? state.tool : 'none';
  if (organize && !silent) renderOrganizer();
  if (mode === 'edit') void loadTextRuns();
  else state.pages.forEach((p) => p.svg.querySelectorAll('.text-run').forEach((n) => n.remove()));
}

function setTool(tool: Tool) {
  state.tool = tool;
  document.querySelectorAll<HTMLElement>('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === tool));
  document.body.dataset.tool = tool;
  const color = $<HTMLInputElement>('annot-color');
  const defaults: Partial<Record<Tool, string>> = { highlight: '#ffd400', rect: '#e53935', ink: '#1e40af', text: '#111111', note: '#ffb300', stamp: '#d32f2f' };
  if (defaults[tool]) color.value = defaults[tool]!;
  const size = $<HTMLInputElement>('annot-size');
  if (tool === 'ink' || tool === 'rect') size.value = '2';
  else if (tool === 'stamp') size.value = '24';
  else if (tool === 'text') size.value = '14';
  if (tool === 'image' && !state.pendingImage) $<HTMLInputElement>('file-annot-image').click();
}

// ---------------------------------------------------------------- viewer

let observer: IntersectionObserver | null = null;

async function renderViewer(keepScroll: boolean) {
  const pdf = state.pdf!;
  const gen = ++state.renderGen;
  const viewer = $('viewer');
  const ratio = keepScroll && viewer.scrollHeight ? viewer.scrollTop / viewer.scrollHeight : 0;
  observer?.disconnect();
  const first = await pdf.getPage(1);
  if (state.fit) {
    const w = (viewer.clientWidth || 900) - 64;
    state.scale = Math.min(3, Math.max(0.3, w / first.getViewport({ scale: 1 }).width));
  }
  const frag = document.createDocumentFragment();
  const pages: PageView[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = i === 1 ? first : await pdf.getPage(i);
    if (gen !== state.renderGen) return;
    const viewport = page.getViewport({ scale: state.scale });
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.page = String(i - 1);
    el.style.width = `${viewport.width}px`;
    el.style.height = `${viewport.height}px`;
    const canvas = document.createElement('canvas');
    const svg = svgEl('svg', { width: viewport.width, height: viewport.height, class: 'overlay' });
    svg.addEventListener('pointerdown', (e) => onPointerDown(e, i - 1));
    el.append(canvas, svg);
    frag.append(el);
    pages.push({ el, canvas, svg, viewport, rendered: false });
  }
  viewer.replaceChildren(frag);
  state.pages = pages;
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const idx = Number((e.target as HTMLElement).dataset.page);
        void renderPage(idx, gen);
      }
    },
    { root: viewer, rootMargin: '600px 0px' },
  );
  pages.forEach((p) => observer!.observe(p.el));
  redrawAllAnnots();
  viewer.scrollTop = ratio * viewer.scrollHeight;
  updateChrome();
  if (state.mode === 'edit') void loadTextRuns();
}

async function renderPage(idx: number, gen: number) {
  const pv = state.pages[idx];
  if (!pv || pv.rendered) return;
  pv.rendered = true;
  const page = await state.pdf!.getPage(idx + 1);
  if (gen !== state.renderGen) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const { width, height } = pv.viewport;
  pv.canvas.width = Math.floor(width * dpr);
  pv.canvas.height = Math.floor(height * dpr);
  pv.canvas.style.width = `${width}px`;
  pv.canvas.style.height = `${height}px`;
  const ctx = pv.canvas.getContext('2d')!;
  await page.render({ canvasContext: ctx, viewport: pv.viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined }).promise;
  if (gen === state.renderGen) pv.el.dataset.rendered = '1';
}

function zoom(factor: number | 'fit') {
  if (!state.pdf) return;
  if (factor === 'fit') state.fit = true;
  else {
    state.fit = false;
    state.scale = Math.min(5, Math.max(0.25, state.scale * factor));
  }
  void renderViewer(true);
}

function scrollToPage(idx: number) {
  const pv = state.pages[idx];
  if (!pv) return;
  if (state.mode === 'organize') setMode('read');
  $('viewer').scrollTo({ top: pv.el.offsetTop - 16 });
  state.currentPage = idx;
  updateChrome();
}

function trackCurrentPage() {
  const viewer = $('viewer');
  const probe = viewer.scrollTop + viewer.clientHeight / 3;
  let idx = 0;
  for (let i = 0; i < state.pages.length; i++) {
    if (state.pages[i].el.offsetTop <= probe) idx = i;
    else break;
  }
  if (idx !== state.currentPage) {
    state.currentPage = idx;
    updateChrome();
    document.querySelector('.thumb.active')?.scrollIntoView({ block: 'nearest' });
  }
}

// ---------------------------------------------------------------- annotations overlay

const measureCtx = document.createElement('canvas').getContext('2d')!;
function textWidthPt(text: string, size: number, bold: boolean) {
  measureCtx.font = `${bold ? 'bold ' : ''}${size}px Helvetica, Arial, sans-serif`;
  return measureCtx.measureText(text).width;
}

function viewRect(vp: PageViewport, r: ops.Rect) {
  const [x1, y1] = vp.convertToViewportPoint(r[0], r[1]);
  const [x2, y2] = vp.convertToViewportPoint(r[2], r[3]);
  return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}

function annotNode(a: Annot, vp: PageViewport): SVGElement {
  const s = state.scale;
  const g = svgEl('g', { class: `annot annot-${a.type}`, 'data-id': a.id });
  switch (a.type) {
    case 'highlight':
      g.append(svgEl('rect', { ...viewRect(vp, a.rect), fill: a.color, 'fill-opacity': a.opacity ?? 0.35 }));
      break;
    case 'rect':
      g.append(svgEl('rect', { ...viewRect(vp, a.rect), fill: 'transparent', stroke: a.color, 'stroke-width': (a.width ?? 2) * s }));
      break;
    case 'whiteout':
      g.append(svgEl('rect', { ...viewRect(vp, a.rect), fill: '#fff', stroke: '#9e9e9e', 'stroke-dasharray': '4 3' }));
      break;
    case 'redact':
      g.append(svgEl('rect', { ...viewRect(vp, a.rect), fill: '#000', stroke: '#e53935', 'stroke-dasharray': '4 3' }));
      break;
    case 'ink': {
      const pts = a.points.map(([x, y]) => vp.convertToViewportPoint(x, y).join(',')).join(' ');
      g.append(svgEl('polyline', { points: pts, fill: 'none', stroke: a.color, 'stroke-width': (a.width ?? 2) * s, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      break;
    }
    case 'text': {
      const [x, y] = vp.convertToViewportPoint(a.x, a.y);
      const txt = svgEl('text', { x, y, fill: a.color, 'font-size': a.size * s, 'font-family': 'Helvetica, Arial, sans-serif' });
      a.text.split('\n').forEach((line, i) => {
        const span = svgEl('tspan', { x, dy: i === 0 ? 0 : a.size * 1.2 * s });
        span.textContent = line || ' ';
        txt.append(span);
      });
      g.append(txt);
      break;
    }
    case 'stamp': {
      const [x, y] = vp.convertToViewportPoint(a.x, a.y);
      const pad = a.size * 0.4 * s;
      const w = textWidthPt(a.text, a.size, true) * s;
      g.append(
        svgEl('rect', { x: x - pad, y: y - a.size * s, width: w + 2 * pad, height: a.size * s + pad, fill: 'transparent', stroke: a.color, 'stroke-width': Math.max(1.5, a.size / 10) * s, rx: 2 }),
      );
      const txt = svgEl('text', { x, y, fill: a.color, 'font-size': a.size * s, 'font-weight': 'bold', 'font-family': 'Helvetica, Arial, sans-serif' });
      txt.textContent = a.text;
      g.append(txt);
      break;
    }
    case 'note': {
      const [x, y] = vp.convertToViewportPoint(a.x, a.y);
      const size = 20 * s;
      g.append(svgEl('rect', { x, y, width: size, height: size, rx: 3 * s, fill: a.color, stroke: '#00000055' }));
      g.append(svgEl('path', { d: `M${x + 5 * s} ${y + 7 * s}h${10 * s}M${x + 5 * s} ${y + 10 * s}h${10 * s}M${x + 5 * s} ${y + 13 * s}h${6 * s}`, stroke: '#333', 'stroke-width': 1.2 * s }));
      const title = svgEl('title');
      title.textContent = a.text;
      g.append(title);
      break;
    }
    case 'image': {
      let url = imageUrls.get(a.id);
      if (!url) {
        url = URL.createObjectURL(new Blob([a.png as Uint8Array<ArrayBuffer>], { type: 'image/png' }));
        imageUrls.set(a.id, url);
      }
      g.append(svgEl('image', { ...viewRect(vp, a.rect), href: url, preserveAspectRatio: 'none' }));
      break;
    }
  }
  return g;
}

function redrawAnnots(page: number) {
  const pv = state.pages[page];
  if (!pv) return;
  pv.svg.querySelectorAll('.annot').forEach((n) => n.remove());
  for (const a of state.annots) if (a.page === page) pv.svg.append(annotNode(a, pv.viewport));
}

function redrawAllAnnots() {
  state.pages.forEach((_, i) => redrawAnnots(i));
}

function addAnnot(a: ops.Annotation) {
  pushHistory();
  state.annots = [...state.annots, { ...a, id: uid() } as Annot];
  redrawAnnots(a.page);
  updateChrome();
}

function removeAnnot(id: string) {
  const a = state.annots.find((x) => x.id === id);
  if (!a) return;
  pushHistory();
  state.annots = state.annots.filter((x) => x.id !== id);
  redrawAnnots(a.page);
  updateChrome();
}

async function loadTextRuns() {
  const pdf = state.pdf;
  const gen = state.docGen;
  if (!pdf || state.mode !== 'edit') return;
  const runs: EditRun[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const { items } = await page.getTextContent({ disableNormalization: true });
    if (gen !== state.docGen || state.mode !== 'edit') return;
    for (const run of textRunsFromItems(items)) runs.push({ ...run, page: i - 1 });
  }
  if (gen !== state.docGen || state.mode !== 'edit') return;
  state.textRuns = runs;
  drawTextRuns();
}

function drawTextRuns() {
  for (const pv of state.pages) pv.svg.querySelectorAll('.text-run').forEach((n) => n.remove());
  if (state.mode !== 'edit') return;
  state.textRuns.forEach((run, idx) => {
    const pv = state.pages[run.page];
    if (!pv) return;
    pv.svg.append(svgEl('rect', { ...viewRect(pv.viewport, run.rect), class: 'text-run', 'data-idx': idx, rx: 2 }));
  });
}

async function editTextRun(index: number) {
  const run = state.textRuns[index];
  if (!run) return;
  const next = await askText(t('askEdit'), run.str);
  if (next == null || next === run.str) return;
  try {
    await busy(async () => {
      const image = ops.isWinAnsiEncodable(next) ? undefined : await rasterizeText(next, run.x, run.y, run.size, '#1a1a1a');
      const result = await ops.replaceText(await flattenedBytes(), {
        page: run.page,
        from: run.str,
        to: next,
        occurrence: run.occurrence,
        x: run.x,
        y: run.y,
        size: run.size,
        rect: run.rect,
        png: image?.png,
        pngRect: image?.rect,
      });
      await commit(result.bytes);
      toast(result.removed ? t('textReplaced') : t('textCovered'));
    });
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

async function onPointerDown(e: PointerEvent, page: number) {
  if (state.mode === 'edit') {
    if (e.button !== 0) return;
    const hit = (e.target as Element).closest<SVGElement>('.text-run');
    if (!hit?.dataset.idx) return;
    e.preventDefault();
    void editTextRun(Number(hit.dataset.idx));
    return;
  }
  if (state.mode !== 'comment' || state.tool === 'none' || e.button !== 0) return;
  const pv = state.pages[page];
  const vp = pv.viewport;
  const box = pv.svg.getBoundingClientRect();
  const local = (ev: PointerEvent): [number, number] => [ev.clientX - box.left, ev.clientY - box.top];
  const toPdf = (p: [number, number]) => vp.convertToPdfPoint(p[0], p[1]) as [number, number];
  const color = $<HTMLInputElement>('annot-color').value;
  const size = Math.max(1, Number($<HTMLInputElement>('annot-size').value) || 12);
  const start = local(e);
  e.preventDefault();

  if (state.tool === 'eraser') {
    const target = (e.target as Element).closest<SVGElement>('.annot');
    if (target?.dataset.id) removeAnnot(target.dataset.id);
    return;
  }

  if (state.tool === 'text' || state.tool === 'note' || state.tool === 'stamp') {
    const tool = state.tool;
    const prompt = tool === 'text' ? t('askText') : tool === 'note' ? t('askNote') : t('askStamp');
    const text = await askText(prompt, tool === 'stamp' ? t('stampDefault') : '');
    if (!text) return;
    const s = state.scale;
    if (tool === 'note') {
      const [x, y] = toPdf(start);
      addAnnot({ type: 'note', page, x, y, text, color });
    } else {
      const [x, y] = toPdf([start[0] + (tool === 'stamp' ? size * 0.4 * s : 0), start[1] + size * s * (tool === 'stamp' ? 1 : 0.95)]);
      addAnnot({ type: tool, page, x, y, text, size, color });
    }
    return;
  }

  pv.svg.setPointerCapture(e.pointerId);
  let preview: SVGElement;
  const points: [number, number][] = [start];
  if (state.tool === 'ink') {
    preview = svgEl('polyline', { fill: 'none', stroke: color, 'stroke-width': size * state.scale, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', points: start.join(',') });
  } else {
    preview = svgEl('rect', { class: 'preview', x: start[0], y: start[1], width: 0, height: 0 });
  }
  pv.svg.append(preview);
  let last = start;
  const move = (ev: PointerEvent) => {
    last = local(ev);
    if (state.tool === 'ink') {
      points.push(last);
      preview.setAttribute('points', points.map((p) => p.join(',')).join(' '));
    } else {
      preview.setAttribute('x', String(Math.min(start[0], last[0])));
      preview.setAttribute('y', String(Math.min(start[1], last[1])));
      preview.setAttribute('width', String(Math.abs(last[0] - start[0])));
      preview.setAttribute('height', String(Math.abs(last[1] - start[1])));
    }
  };
  const up = () => {
    pv.svg.removeEventListener('pointermove', move);
    pv.svg.removeEventListener('pointerup', up);
    pv.svg.removeEventListener('pointercancel', up);
    preview.remove();
    const tool = state.tool;
    const small = Math.abs(last[0] - start[0]) < 4 && Math.abs(last[1] - start[1]) < 4;
    if (tool === 'ink') {
      addAnnot({ type: 'ink', page, points: points.map(toPdf), color, width: size });
      return;
    }
    if (tool === 'image') {
      const img = state.pendingImage;
      if (!img) return;
      let end = last;
      if (small) {
        const w = Math.min(200 * state.scale, img.width);
        end = [start[0] + w, start[1] + (w * img.height) / img.width];
      }
      addAnnot({ type: 'image', page, rect: [...toPdf(start), ...toPdf(end)], png: img.png });
      return;
    }
    if (small) return;
    const rect: ops.Rect = [...toPdf(start), ...toPdf(last)];
    if (tool === 'highlight') addAnnot({ type: 'highlight', page, rect, color });
    else if (tool === 'rect') addAnnot({ type: 'rect', page, rect, color, width: size });
    else if (tool === 'whiteout') addAnnot({ type: 'whiteout', page, rect });
    else if (tool === 'redact') addAnnot({ type: 'redact', page, rect });
  };
  pv.svg.addEventListener('pointermove', move);
  pv.svg.addEventListener('pointerup', up);
  pv.svg.addEventListener('pointercancel', up);
}

// ---------------------------------------------------------------- thumbnails

const thumbCache = new Map<number, Promise<string>>();

function thumb(idx: number): Promise<string> {
  let p = thumbCache.get(idx);
  if (!p) {
    const gen = state.docGen;
    p = (async () => {
      const page = await state.pdf!.getPage(idx + 1);
      const vp = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 220 / Math.max(vp.width, vp.height) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvasContext: canvas.getContext('2d')!, viewport }).promise;
      if (gen !== state.docGen) return '';
      return canvas.toDataURL('image/png');
    })();
    thumbCache.set(idx, p);
  }
  return p;
}

function renderThumbs() {
  const box = $('thumbs');
  box.replaceChildren();
  const n = state.pdf?.numPages ?? 0;
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const el = e.target as HTMLElement;
        io.unobserve(el);
        void thumb(Number(el.dataset.page)).then((url) => url && (el.querySelector('img')!.src = url));
      }
    },
    { root: box, rootMargin: '300px 0px' },
  );
  for (let i = 0; i < n; i++) {
    const el = document.createElement('button');
    el.className = 'thumb';
    el.dataset.page = String(i);
    el.innerHTML = `<img alt="" /><span>${i + 1}</span>`;
    el.addEventListener('click', () => scrollToPage(i));
    box.append(el);
    io.observe(el);
  }
}

// ---------------------------------------------------------------- navigation: bookmarks & attachments

function setNav(tab: NavTab) {
  state.nav = tab;
  document.querySelectorAll<HTMLElement>('.nav-tab').forEach((b) => b.classList.toggle('active', b.dataset.nav === tab));
  for (const id of ['thumbs', 'bookmarks', 'attachments'] as const) $(`nav-${id}`).classList.toggle('hidden', id !== tab);
}

type OutlineNode = { title: string; dest: string | unknown[] | null; items: OutlineNode[] };

async function readBookmarks(pdf: PDFDocumentProxy): Promise<ops.Bookmark[]> {
  const convert = async (items: OutlineNode[]): Promise<ops.Bookmark[]> => {
    const out: ops.Bookmark[] = [];
    for (const it of items) {
      let page = 0;
      try {
        const dest = typeof it.dest === 'string' ? await pdf.getDestination(it.dest) : it.dest;
        const target = dest?.[0];
        if (typeof target === 'number') page = target;
        else if (target) page = await pdf.getPageIndex(target as Parameters<PDFDocumentProxy['getPageIndex']>[0]);
      } catch {
        /* unresolved destinations fall back to the first page */
      }
      out.push({ title: it.title, page, children: await convert(it.items) });
    }
    return out;
  };
  return convert(((await pdf.getOutline()) ?? []) as OutlineNode[]);
}

async function renderBookmarks() {
  const pdf = state.pdf;
  if (!pdf) return;
  const gen = state.docGen;
  const list = await readBookmarks(pdf);
  if (gen !== state.docGen) return;
  state.bookmarks = list;
  const box = $('bookmarks');
  box.replaceChildren();
  if (!list.length) box.innerHTML = `<p class="hint">${t('noBookmarks')}</p>`;
  const add = (items: ops.Bookmark[], depth: number) => {
    items.forEach((b, i) => {
      const row = document.createElement('div');
      row.className = 'nav-item';
      row.style.paddingLeft = `${depth * 14}px`;
      const go = document.createElement('button');
      go.className = 'nav-link';
      go.textContent = b.title;
      go.title = `p.${b.page + 1}`;
      go.addEventListener('click', () => scrollToPage(b.page));
      const page = document.createElement('span');
      page.className = 'muted';
      page.textContent = String(b.page + 1);
      const del = document.createElement('button');
      del.className = 'btn icon small';
      del.title = t('remove');
      del.textContent = '×';
      del.addEventListener('click', () => {
        items.splice(i, 1);
        const next = state.bookmarks;
        void runOp((bytes) => ops.setBookmarks(bytes, next));
      });
      row.append(go, page, del);
      box.append(row);
      add(b.children ?? [], depth + 1);
    });
  };
  add(list, 0);
}

async function renderAttachments() {
  const pdf = state.pdf;
  if (!pdf) return;
  const gen = state.docGen;
  const files = Object.values(((await pdf.getAttachments()) ?? {}) as Record<string, { filename: string; content: Uint8Array }>);
  if (gen !== state.docGen) return;
  const box = $('attachments');
  box.replaceChildren();
  if (!files.length) box.innerHTML = `<p class="hint">${t('noAttachments')}</p>`;
  for (const f of files) {
    const row = document.createElement('div');
    row.className = 'nav-item';
    const name = document.createElement('span');
    name.className = 'nav-link';
    name.textContent = f.filename;
    const size = document.createElement('span');
    size.className = 'muted';
    size.textContent = formatBytes(f.content.length);
    const dl = document.createElement('button');
    dl.className = 'btn icon small';
    dl.title = t('download');
    dl.textContent = '↓';
    dl.addEventListener('click', () => download(f.content, f.filename, 'application/octet-stream'));
    row.append(name, size, dl);
    box.append(row);
  }
}

// ---------------------------------------------------------------- read aloud & theme

function stopSpeaking() {
  state.speaking = false;
  speechSynthesis.cancel();
  $('btn-read-aloud').classList.remove('active');
}

async function toggleReadAloud() {
  if (!('speechSynthesis' in window)) return toast(t('ttsUnsupported'), 'error');
  if (state.speaking) return stopSpeaking();
  const texts = await getTexts();
  state.speaking = true;
  $('btn-read-aloud').classList.add('active');
  const speak = (p: number) => {
    if (!state.speaking) return;
    if (p >= texts.length) return stopSpeaking();
    const text = texts[p].trim();
    if (!text) return speak(p + 1);
    scrollToPage(p);
    const u = new SpeechSynthesisUtterance(text);
    u.lang = /[\uac00-\ud7a3]/.test(text) ? 'ko-KR' : 'en-US';
    u.onend = () => speak(p + 1);
    u.onerror = () => stopSpeaking();
    speechSynthesis.speak(u);
  };
  speak(state.currentPage);
}

function applyTheme(value: string) {
  const [mode, accent] = value.split('-');
  document.documentElement.dataset.theme = mode;
  document.documentElement.dataset.accent = accent;
  localStorage.setItem('jpdf.theme', value);
  $<HTMLSelectElement>('theme-select').value = value;
}

// ---------------------------------------------------------------- reports

function pageChips(label: string, pages: number[]): HTMLElement {
  const row = document.createElement('div');
  row.className = 'report-row';
  const b = document.createElement('b');
  b.textContent = label;
  row.append(b);
  if (!pages.length) row.append(` ${t('none')}`);
  for (const p of pages.slice(0, 60)) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = String(p + 1);
    chip.addEventListener('click', () => scrollToPage(p));
    row.append(chip);
  }
  if (pages.length > 60) row.append(' …');
  return row;
}

async function runInspect() {
  try {
    const r = await busy(async () => inspectDocument(state.pdf!, await getTexts()));
    const box = $('inspect-result');
    box.replaceChildren();
    const words = document.createElement('div');
    words.className = 'report-row';
    words.textContent = t('inspWords', { words: r.words, chars: r.characters });
    box.append(
      words,
      pageChips(t('inspNoText'), r.noTextPages),
      pageChips(t('inspSize'), r.differentSizePages),
      pageChips(t('inspAnnots'), r.annotatedPages),
      pageChips(t('inspRotated'), r.rotatedPages),
    );
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

async function runCompare(file: File) {
  try {
    const { diffs, report } = await busy(async () => {
      const other = await loadPdf(await readFile(file));
      try {
        const diffs = compareTexts(await getTexts(), await extractPageTexts(other));
        return { diffs, report: diffReport(diffs, state.fileName, file.name) };
      } finally {
        await other.destroy();
      }
    });
    const box = $('compare-result');
    box.replaceChildren();
    const summary = document.createElement('div');
    summary.className = 'report-row';
    summary.textContent = diffs.length ? t('compareChanged', { n: diffs.length }) : t('compareSame');
    box.append(summary);
    if (!diffs.length) return;
    box.append(pageChips(file.name, diffs.map((d) => d.page).filter((p) => p < state.pdf!.numPages)));
    const pre = document.createElement('pre');
    pre.className = 'diff';
    for (const d of diffs.slice(0, 20)) {
      for (const l of d.removed) pre.append(Object.assign(document.createElement('div'), { className: 'del', textContent: `${d.page + 1}  - ${l}` }));
      for (const l of d.added) pre.append(Object.assign(document.createElement('div'), { className: 'ins', textContent: `${d.page + 1}  + ${l}` }));
    }
    const dl = document.createElement('button');
    dl.className = 'btn block';
    dl.textContent = t('downloadReport');
    dl.addEventListener('click', () => download(report, `${stem()}-compare.txt`, 'text/plain;charset=utf-8'));
    box.append(pre, dl);
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

// ---------------------------------------------------------------- organizer

let orgKey = 1;
function buildPlan() {
  const n = state.pdf?.numPages ?? 0;
  state.plan = [...Array(n).keys()].map((source) => ({ key: orgKey++, kind: 'page', source, rotate: 0 }));
}

function renderOrganizer() {
  const box = $('organizer');
  box.replaceChildren();
  let dragFrom = -1;
  state.plan.forEach((item, i) => {
    const card = document.createElement('div');
    card.className = 'org-card';
    card.draggable = true;
    card.dataset.index = String(i);
    const preview = document.createElement('div');
    preview.className = 'org-preview';
    if (item.kind === 'page') {
      const img = document.createElement('img');
      img.alt = '';
      img.style.transform = `rotate(${item.rotate ?? 0}deg)`;
      void thumb(item.source).then((url) => url && (img.src = url));
      preview.append(img);
    } else {
      preview.innerHTML = `<div class="blank">${t('blankPage')}</div>`;
    }
    const label = document.createElement('div');
    label.className = 'org-label';
    label.textContent = item.kind === 'page' ? `${i + 1} (p.${item.source + 1})` : `${i + 1}`;
    const actions = document.createElement('div');
    actions.className = 'org-actions';
    const act = (cls: string, title: string, text: string, fn: () => void) => {
      const b = document.createElement('button');
      b.className = `btn icon ${cls}`;
      b.title = title;
      b.textContent = text;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
        renderOrganizer();
      });
      actions.append(b);
    };
    if (item.kind === 'page') {
      act('rot-left', t('rotateLeft'), '↺', () => (item.rotate = ((item.rotate ?? 0) + 270) % 360));
      act('rot-right', t('rotateRight'), '↻', () => (item.rotate = ((item.rotate ?? 0) + 90) % 360));
    }
    act('insert-blank', t('insertBlank'), '+', () => state.plan.splice(i + 1, 0, { key: orgKey++, kind: 'blank' }));
    act('remove', t('remove'), '×', () => state.plan.splice(i, 1));
    card.append(preview, label, actions);
    card.addEventListener('dragstart', (e) => {
      dragFrom = i;
      card.classList.add('dragging');
      e.dataTransfer!.effectAllowed = 'move';
      e.dataTransfer!.setData('text/plain', String(i));
    });
    card.addEventListener('dragend', () => card.classList.remove('dragging'));
    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      card.classList.add('drop-target');
    });
    card.addEventListener('dragleave', () => card.classList.remove('drop-target'));
    card.addEventListener('drop', (e) => {
      e.preventDefault();
      const from = dragFrom >= 0 ? dragFrom : Number(e.dataTransfer!.getData('text/plain'));
      if (from === i || Number.isNaN(from)) return;
      const [moved] = state.plan.splice(from, 1);
      state.plan.splice(i, 0, moved);
      renderOrganizer();
    });
    box.append(card);
  });
}

// ---------------------------------------------------------------- tools

async function filesToBytes(list: FileList | File[]): Promise<Uint8Array[]> {
  return Promise.all([...list].map(readFile));
}

async function imagesFromFiles(files: File[]): Promise<ops.ImageInput[]> {
  const out: ops.ImageInput[] = [];
  for (const f of files) {
    if (f.type === 'image/jpeg') out.push({ bytes: await readFile(f), type: 'jpg' });
    else if (f.type === 'image/png') out.push({ bytes: await readFile(f), type: 'png' });
    else out.push({ bytes: (await imageFileToPng(f)).png, type: 'png' });
  }
  return out;
}

async function openImagesAsPdf(files: File[]) {
  if (!files.length) return;
  try {
    await busy(async () => openNew(await ops.imagesToPdf(await imagesFromFiles(files), 'a4'), 'images.pdf'));
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

async function openFiles(files: File[]) {
  const pdfs = files.filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  const images = files.filter((f) => f.type.startsWith('image/'));
  if (pdfs.length === 0 && images.length) return openImagesAsPdf(images);
  if (pdfs.length === 0) return;
  if (!confirmDiscard()) return;
  try {
    await busy(async () => {
      const bytes = await filesToBytes(pdfs);
      if (bytes.length === 1) await openNew(bytes[0], pdfs[0].name);
      else await openNew(await ops.merge(bytes), 'merged.pdf');
    });
  } catch (e) {
    toast(errorMessage(e), 'error');
  }
}

function confirmDiscard(): boolean {
  if (!state.pdf || (state.history.length === 0 && state.annots.length === 0)) return true;
  return window.confirm(t('discardChanges'));
}

function rangeOrAll(expr: string): number[] {
  const n = state.pdf!.numPages;
  return expr.trim() ? ops.parsePageRange(expr, n) : [...Array(n).keys()];
}

async function exportImages(type: 'png' | 'jpg') {
  const expr = $<HTMLInputElement>('img-range').value;
  await runExport(async (bytes) => {
    const indices = rangeOrAll(expr);
    const doc = await loadPdf(bytes);
    try {
      for (const i of indices) {
        const mime = type === 'png' ? 'image/png' : 'image/jpeg';
        download(await renderPageImage(doc, i, 2, mime), `${stem()}-p${i + 1}.${type}`, mime);
      }
    } finally {
      await doc.destroy();
    }
    toast(t('exported', { n: indices.length }));
  });
}

/**
 * Render the given pages of `bytes` into #print-root (shown only in print media).
 * Pages are images, so pending annotations and redactions print exactly as they will be saved.
 */
let printPngs: Uint8Array[] = [];
let printJob = 0;

async function preparePrint(bytes: Uint8Array, indices: number[]) {
  clearPrint();
  const root = $('print-root');
  const doc = await loadPdf(bytes);
  try {
    const first = (await doc.getPage(indices[0] + 1)).getViewport({ scale: 1 });
    $('print-page-style').textContent = `@page { size: ${first.width}pt ${first.height}pt; margin: 0; }`;
    for (const i of indices) {
      const png = await renderPageImage(doc, i, 2);
      printPngs.push(png);
      const img = new Image();
      img.alt = `p.${i + 1}`;
      img.src = URL.createObjectURL(new Blob([png as Uint8Array<ArrayBuffer>], { type: 'image/png' }));
      await img.decode();
      const sheet = document.createElement('div');
      sheet.className = 'print-page';
      sheet.append(img);
      root.append(sheet);
    }
  } finally {
    await doc.destroy();
  }
}

function clearPrint() {
  const root = $('print-root');
  root.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src));
  root.replaceChildren();
  printPngs = [];
}

async function printDocument() {
  if (!state.pdf) return;
  const n = state.pdf.numPages;
  const desktop = window.jpdfDesktop;
  const answer = await askTextWithAlt(t('printRange', { n }), n > 1 ? `1-${n}` : '1', desktop ? t('printSavePdf') : undefined);
  if (!answer) return;
  await runExport(async (bytes) => {
    await preparePrint(bytes, ops.parsePageRange(answer.text, n));
  });
  if (!$('print-root').childElementCount) return;
  if (!desktop) return window.print();
  const job = ++printJob;
  try {
    let toPdf = answer.alt;
    if (!toPdf) {
      const r = await desktop.print({ css: $('print-page-style').textContent ?? '', pages: printPngs });
      // A newer print request replaced this one (and owns #print-root now).
      if (job !== printJob) return;
      toPdf = !r.ok && r.reason !== 'cancelled' && window.confirm(t('printFailed', { reason: r.reason || '?' }));
    }
    if (toPdf) {
      const file = await desktop.printToPdf(`${stem()}-print.pdf`);
      if (file) toast(t('saved', { name: file }));
    }
  } catch (e) {
    toast(errorMessage(e), 'error');
  } finally {
    if (job === printJob) clearPrint();
  }
}

async function getTexts(): Promise<string[]> {
  state.texts ??= await extractPageTexts(state.pdf!);
  return state.texts;
}

async function fillMetadata() {
  if (!state.bytes) return;
  try {
    const m = await ops.getMetadata(state.bytes);
    $<HTMLInputElement>('meta-title').value = m.title ?? '';
    $<HTMLInputElement>('meta-author').value = m.author ?? '';
    $<HTMLInputElement>('meta-subject').value = m.subject ?? '';
    $<HTMLInputElement>('meta-keywords').value = (m.keywords ?? []).join(', ');
  } catch {
    /* metadata is optional */
  }
}

// ---------------------------------------------------------------- search

let searchTimer = 0;
async function runSearch() {
  const q = $<HTMLInputElement>('search-input').value;
  setMode(state.mode, true);
  if (!state.pdf || !q.trim()) return;
  const hits = searchTexts(await getTexts(), q);
  const box = $('search-results');
  box.replaceChildren();
  $('search-count').textContent = String(hits.length);
  if (!hits.length) {
    box.innerHTML = `<p class="hint">${t('noResults')}</p>`;
    return;
  }
  for (const h of hits) {
    const el = document.createElement('button');
    el.className = 'hit';
    const page = document.createElement('b');
    page.textContent = `p.${h.page + 1}`;
    const snip = document.createElement('span');
    const lower = h.snippet.toLocaleLowerCase();
    const at = lower.indexOf(q.trim().toLocaleLowerCase());
    if (at >= 0) {
      const mark = document.createElement('mark');
      mark.textContent = h.snippet.slice(at, at + q.trim().length);
      snip.append(h.snippet.slice(0, at), mark, h.snippet.slice(at + q.trim().length));
    } else snip.textContent = h.snippet;
    el.append(page, snip);
    el.addEventListener('click', () => {
      scrollToPage(h.page);
      const pv = state.pages[h.page];
      pv?.el.classList.remove('flash');
      void pv?.el.offsetWidth;
      pv?.el.classList.add('flash');
    });
    box.append(el);
  }
}

// ---------------------------------------------------------------- sample

async function makeSample(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle('jPDF sample');
  doc.setAuthor('jPDF');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const lorem =
    'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Integer posuere erat a ante venenatis dapibus. Donec ullamcorper nulla non metus auctor fringilla. Vestibulum id ligula porta felis euismod semper.';
  const colors = [rgb(0.49, 0.3, 1), rgb(0.12, 0.6, 0.5), rgb(0.95, 0.45, 0.2)];
  for (let p = 0; p < 3; p++) {
    const page = doc.addPage(ops.A4);
    const { width, height } = page.getSize();
    page.drawRectangle({ x: 0, y: height - 90, width, height: 90, color: colors[p] });
    page.drawText(`Chapter ${p + 1}`, { x: 50, y: height - 58, size: 28, font: bold, color: rgb(1, 1, 1) });
    let y = height - 140;
    for (let para = 0; para < 6; para++) {
      const words = `${para === 1 ? 'Important: jPDF can search this sentence. ' : ''}${lorem}`.split(' ');
      let line = '';
      for (const w of words) {
        const next = line ? `${line} ${w}` : w;
        if (font.widthOfTextAtSize(next, 12) > width - 100) {
          page.drawText(line, { x: 50, y, size: 12, font, color: rgb(0.15, 0.15, 0.15) });
          y -= 18;
          line = w;
        } else line = next;
      }
      page.drawText(line, { x: 50, y, size: 12, font, color: rgb(0.15, 0.15, 0.15) });
      y -= 32;
    }
    page.drawRectangle({ x: 50, y: 80, width: width - 100, height: 120, borderColor: colors[p], borderWidth: 1.5 });
    page.drawText(`Figure ${p + 1}`, { x: 60, y: 180, size: 11, font: bold, color: colors[p] });
  }
  return doc.save();
}

// ---------------------------------------------------------------- wiring

function wire() {
  const fileInput = $<HTMLInputElement>('file-pdf');
  const mergeInput = $<HTMLInputElement>('file-merge');
  const imagesInput = $<HTMLInputElement>('file-images');
  const annotImageInput = $<HTMLInputElement>('file-annot-image');
  let mergeAsNew = false;

  const openDialog = () => fileInput.click();
  $('btn-open').addEventListener('click', openDialog);
  $('welcome-open').addEventListener('click', openDialog);
  fileInput.addEventListener('change', () => {
    void openFiles([...(fileInput.files ?? [])]);
    fileInput.value = '';
  });
  $('welcome-sample').addEventListener('click', async () => {
    await busy(async () => openNew(await makeSample(), 'jpdf-sample.pdf'));
  });
  $('welcome-images').addEventListener('click', () => imagesInput.click());
  $('tool-from-images').addEventListener('click', () => imagesInput.click());
  imagesInput.addEventListener('change', () => {
    const files = [...(imagesInput.files ?? [])];
    imagesInput.value = '';
    if (confirmDiscard()) void openImagesAsPdf(files);
  });
  $('welcome-merge').addEventListener('click', () => {
    mergeAsNew = true;
    mergeInput.click();
  });
  $('tool-merge').addEventListener('click', () => {
    mergeAsNew = false;
    mergeInput.click();
  });
  mergeInput.addEventListener('change', async () => {
    const files = [...(mergeInput.files ?? [])];
    mergeInput.value = '';
    if (!files.length) return;
    if (mergeAsNew || !state.pdf) return openFiles(files);
    const extra = await filesToBytes(files);
    await runOp((b) => ops.merge([b, ...extra]), t('merged', { n: files.length + 1 }));
  });

  $('btn-save').addEventListener('click', () => void save());
  $('btn-print').addEventListener('click', () => void printDocument());
  if (!window.jpdfDesktop) window.addEventListener('afterprint', clearPrint);
  $('btn-undo').addEventListener('click', () => void undo());
  $('btn-redo').addEventListener('click', () => void redo());
  $('btn-zoom-in').addEventListener('click', () => zoom(1.2));
  $('btn-zoom-out').addEventListener('click', () => zoom(1 / 1.2));
  $('btn-zoom-label').addEventListener('click', () => zoom('fit'));
  $('btn-prev').addEventListener('click', () => scrollToPage(Math.max(0, state.currentPage - 1)));
  $('btn-next').addEventListener('click', () => scrollToPage(Math.min((state.pdf?.numPages ?? 1) - 1, state.currentPage + 1)));
  $<HTMLInputElement>('page-input').addEventListener('change', (e) => {
    const n = parseInt((e.target as HTMLInputElement).value, 10);
    if (n >= 1 && n <= (state.pdf?.numPages ?? 0)) scrollToPage(n - 1);
    else updateChrome();
  });
  $('viewer').addEventListener('scroll', trackCurrentPage, { passive: true });
  $('btn-lang').addEventListener('click', () => {
    setLang(getLang() === 'ko' ? 'en' : 'ko');
    updateChrome();
    if (state.mode === 'organize') renderOrganizer();
    void renderBookmarks();
    void renderAttachments();
  });

  document.querySelectorAll<HTMLElement>('.mode').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode as Mode)));
  document.querySelectorAll<HTMLElement>('.tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool as Tool)));
  annotImageInput.addEventListener('change', async () => {
    const f = annotImageInput.files?.[0];
    annotImageInput.value = '';
    if (!f) {
      if (!state.pendingImage) setTool('none');
      return;
    }
    const img = await imageFileToPng(f);
    if (state.pendingImage) URL.revokeObjectURL(state.pendingImage.url);
    state.pendingImage = { ...img, url: URL.createObjectURL(f) };
  });
  $('btn-apply-annots').addEventListener('click', () => void runOp(async (b) => b, t('annotsApplied')));

  $('org-reset').addEventListener('click', () => {
    buildPlan();
    renderOrganizer();
  });
  $('org-apply').addEventListener('click', () => {
    const plan = state.plan.map(({ key: _key, ...item }) => item as ops.PagePlanItem);
    void runOp((b) => ops.organize(b, plan));
  });

  $('tool-split').addEventListener('click', () =>
    runExport(async (b) => {
      const parts = await ops.splitEvery(b, parseInt($<HTMLInputElement>('split-n').value, 10));
      parts.forEach((p, i) => download(p, `${stem()}-part${i + 1}.pdf`));
      toast(t('splitDone', { n: parts.length }));
    }),
  );
  $('tool-extract').addEventListener('click', () =>
    runExport(async (b) => {
      const idx = ops.parsePageRange($<HTMLInputElement>('extract-range').value, state.pdf!.numPages);
      download(await ops.extractPages(b, idx), `${stem()}-extract.pdf`);
      toast(t('exported', { n: 1 }));
    }),
  );
  $('tool-delete-range').addEventListener('click', () => {
    const expr = $<HTMLInputElement>('extract-range').value;
    void runOp((b) => ops.deletePages(b, ops.parsePageRange(expr, state.pdf!.numPages)));
  });
  $('tool-watermark').addEventListener('click', async () => {
    const text = $<HTMLInputElement>('wm-text').value.trim();
    const color = $<HTMLInputElement>('wm-color').value;
    const opacity = Number($<HTMLInputElement>('wm-opacity').value);
    void runOp(async (b) =>
      ops.isWinAnsiEncodable(text)
        ? ops.addWatermark(b, { text, color, opacity })
        : ops.addWatermark(b, { png: await rasterizeWatermark(text, color), opacity }),
    );
  });
  $('tool-page-numbers').addEventListener('click', () => {
    const format = $<HTMLInputElement>('pn-format').value || '{n}';
    const position = $<HTMLSelectElement>('pn-position').value as ops.PageNumberOptions['position'];
    void runOp((b) => ops.addPageNumbers(b, { format, position }));
  });
  $('tool-to-png').addEventListener('click', () => void exportImages('png'));
  $('tool-to-jpg').addEventListener('click', () => void exportImages('jpg'));
  $('tool-to-txt').addEventListener('click', () =>
    runExport(async () => {
      download(textsToTxt(await getTexts()), `${stem()}.txt`, 'text/plain;charset=utf-8');
      toast(t('exported', { n: 1 }));
    }),
  );
  $('tool-metadata').addEventListener('click', () => {
    const v = (id: string) => $<HTMLInputElement>(id).value;
    void runOp((b) =>
      ops.setMetadata(b, {
        title: v('meta-title'),
        author: v('meta-author'),
        subject: v('meta-subject'),
        keywords: v('meta-keywords').split(',').map((s) => s.trim()).filter(Boolean),
      }),
    );
  });
  $('tool-optimize').addEventListener('click', async () => {
    const before = (await flattenedBytes()).length;
    let after = 0;
    await runOp(async (b) => {
      const out = await ops.optimize(b);
      after = out.length;
      return out;
    }, '');
    if (after) toast(t('optimized', { before: formatBytes(before), after: formatBytes(after) }));
  });

  document.querySelectorAll<HTMLElement>('.nav-tab').forEach((b) => b.addEventListener('click', () => setNav(b.dataset.nav as NavTab)));
  $('bm-add').addEventListener('click', async () => {
    const page = state.currentPage;
    const title = await askText(t('askBookmark'), `Page ${page + 1}`);
    if (!title) return;
    const next = [...state.bookmarks, { title, page }];
    void runOp((b) => ops.setBookmarks(b, next));
  });
  const attachInput = $<HTMLInputElement>('file-attach');
  $('att-add').addEventListener('click', () => attachInput.click());
  attachInput.addEventListener('change', async () => {
    const files = [...(attachInput.files ?? [])];
    attachInput.value = '';
    if (!files.length) return;
    const inputs = await Promise.all(files.map(async (f) => ({ name: f.name, bytes: await readFile(f), mimeType: f.type })));
    void runOp((b) => ops.addAttachments(b, inputs));
  });

  $('btn-read-aloud').addEventListener('click', () => void toggleReadAloud());
  $<HTMLSelectElement>('theme-select').addEventListener('change', (e) => applyTheme((e.target as HTMLSelectElement).value));

  $('tool-header-footer').addEventListener('click', () => {
    const v = (id: string) => $<HTMLInputElement>(id).value;
    const range = v('hf-range').trim();
    void runOp((b) =>
      ops.addHeaderFooter(b, {
        header: v('hf-header'),
        footer: v('hf-footer'),
        align: v('hf-align') as ops.Align,
        pages: range ? ops.parsePageRange(range, state.pdf!.numPages) : undefined,
        bates: { prefix: v('hf-prefix'), start: parseInt(v('hf-start'), 10) || 0 },
      }),
    );
  });
  $('tool-crop').addEventListener('click', () => {
    const n = (id: string) => Math.max(0, Number($<HTMLInputElement>(id).value) || 0);
    const margins = { top: n('crop-top'), right: n('crop-right'), bottom: n('crop-bottom'), left: n('crop-left') };
    const range = $<HTMLInputElement>('crop-range').value;
    void runOp((b) => ops.cropPages(b, rangeOrAll(range), margins));
  });
  const compareInput = $<HTMLInputElement>('file-compare');
  $('tool-compare').addEventListener('click', () => compareInput.click());
  compareInput.addEventListener('change', () => {
    const f = compareInput.files?.[0];
    compareInput.value = '';
    if (f) void runCompare(f);
  });
  $('tool-inspect').addEventListener('click', () => void runInspect());
  $('tool-sanitize').addEventListener('click', () => {
    const c = (id: string) => $<HTMLInputElement>(id).checked;
    const opts = { metadata: c('san-meta'), attachments: c('san-att'), javascript: c('san-js'), annotations: c('san-annots') };
    void runOp((b) => ops.sanitize(b, opts), t('sanitized'));
  });

  $('search-input').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => void runSearch(), 200);
  });

  // Drag & drop files anywhere.
  let dragDepth = 0;
  const overlay = $('drop-overlay');
  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    overlay.classList.remove('hidden');
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    if (--dragDepth <= 0) overlay.classList.add('hidden');
  });
  window.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    overlay.classList.add('hidden');
    void openFiles([...(e.dataTransfer?.files ?? [])]);
  });

  window.addEventListener('keydown', (e) => {
    const typing = (e.target as HTMLElement).closest('input, textarea, select');
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      openDialog();
    } else if (mod && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    } else if (mod && e.key.toLowerCase() === 'p') {
      e.preventDefault();
      void printDocument();
    } else if (mod && e.key.toLowerCase() === 'f' && state.pdf) {
      e.preventDefault();
      $('search-input').focus();
    } else if (typing) {
      return;
    } else if (mod && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
      e.preventDefault();
      void redo();
    } else if (mod && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      void undo();
    } else if (mod && (e.key === '=' || e.key === '+')) {
      e.preventDefault();
      zoom(1.2);
    } else if (mod && e.key === '-') {
      e.preventDefault();
      zoom(1 / 1.2);
    } else if (e.key === 'Escape') {
      setTool('none');
    }
  });

  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    if (!state.pdf || !state.fit) return;
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => void renderViewer(true), 150);
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.annots.length || state.history.length) e.preventDefault();
  });
}

applyI18n();
setLang(getLang());
applyTheme(localStorage.getItem('jpdf.theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark-purple' : 'light-purple'));
wire();
updateChrome();
setMode('read', true);

declare global {
  interface Window {
    jpdf: { state: typeof state; openNew: typeof openNew; preparePrint(range: string): Promise<void> };
    /** Present only in the Electron desktop build (see electron/preload.cjs). */
    jpdfDesktop?: {
      onOpenFile(cb: (file: { name: string; data: Uint8Array }) => void): void;
      ready(): void;
      print(job: { css: string; pages: Uint8Array[] }): Promise<{ ok: boolean; reason: string }>;
      printToPdf(name: string): Promise<string | null>;
    };
  }
}
window.jpdf = { state, openNew, preparePrint: async (expr: string) => preparePrint(await flattenedBytes(), ops.parsePageRange(expr, state.pdf!.numPages)) };

if (window.jpdfDesktop) {
  window.jpdfDesktop.onOpenFile(async (file) => {
    if (!confirmDiscard()) return;
    try {
      await busy(() => openNew(new Uint8Array(file.data), file.name));
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  });
  window.jpdfDesktop.ready();
}
