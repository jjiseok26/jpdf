// Desktop smoke test: launches the packaged vPDF.exe with a PDF argument (like "Open with")
// and checks over CDP that the document is rendered offline.
// Usage: node tests/e2e/desktop.mjs [path\to\vPDF.exe]   (SCREENSHOT_DIR saves a screenshot)
import { spawn } from 'node:child_process';
import { writeFile, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const exe = process.argv[2] || 'release/win-unpacked/vPDF.exe';
const port = 9333;
const dir = await mkdtemp(join(tmpdir(), 'vpdf-desktop-'));
const pdfPath = join(dir, 'desktop-test.pdf');

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
for (const label of ['Desktop page one', 'Desktop page two']) doc.addPage([400, 500]).drawText(label, { x: 40, y: 400, size: 20, font });
await writeFile(pdfPath, await doc.save());

const proc = spawn(exe, [`--remote-debugging-port=${port}`, pdfPath], { stdio: 'ignore' });
let browser;
try {
  for (let i = 0; i < 60 && !browser; i++) {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`).catch(() => new Promise((r) => setTimeout(r, 500)));
  }
  assert.ok(browser, 'connected to the app');
  let page;
  for (let i = 0; i < 40 && !page; i++) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith('app://'));
    if (!page) await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(page, 'app window loaded');
  await page.waitForFunction(() => document.querySelector('#page-total')?.textContent === '2', null, { timeout: 20000 });
  await page.locator('.page[data-page="0"][data-rendered="1"]').waitFor();
  assert.equal(await page.locator('#file-name').innerText(), 'desktop-test.pdf');
  assert.equal(await page.evaluate(() => typeof window.vpdfDesktop), 'object');
  await page.locator('#search-input').fill('page two');
  await page.locator('.hit').first().waitFor();
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'desktop.png') });
  console.log('DESKTOP OK', await page.title(), page.url());
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  proc.kill();
}
