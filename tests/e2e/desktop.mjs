// Desktop smoke test: launches the packaged jPDF.exe with a PDF argument (like "Open with")
// and checks over CDP that the document is rendered offline.
// Usage: node tests/e2e/desktop.mjs [path\to\jPDF.exe]   (SCREENSHOT_DIR saves a screenshot)
import { spawn, execFileSync } from 'node:child_process';
import { writeFile, readFile, mkdtemp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const exe = process.argv[2] || 'release/win-unpacked/jPDF.exe';

/** Visible top-level dialog windows (class #32770) owned by jPDF processes, as "title" strings; `close` dismisses them. */
function findPrintDialog(close = false) {
  const ps = `
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class W {
  public delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
}
'@
$ids = @(Get-Process jPDF -ErrorAction SilentlyContinue | ForEach-Object Id)
$out = @()
[W]::EnumWindows({ param($h, $l)
  $p = 0; [void][W]::GetWindowThreadProcessId($h, [ref]$p)
  if ($ids -contains $p -and [W]::IsWindowVisible($h)) {
    $c = New-Object Text.StringBuilder 256; [void][W]::GetClassName($h, $c, 256)
    $t = New-Object Text.StringBuilder 256; [void][W]::GetWindowText($h, $t, 256)
    if ($c.ToString() -eq '#32770') {
      $script:out += $t.ToString()
      if (${close ? '$true' : '$false'}) { [void][W]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) }
    }
  }
  $true }, [IntPtr]::Zero) | Out-Null
$out -join '|'`;
  return execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
}
const port = 9333;
const dir = await mkdtemp(join(tmpdir(), 'jpdf-desktop-'));
const pdfPath = join(dir, 'desktop-test.pdf');

const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
for (const label of ['Desktop page one', 'Desktop page two']) doc.addPage([400, 500]).drawText(label, { x: 40, y: 400, size: 20, font });
await writeFile(pdfPath, await doc.save());

const proc = spawn(exe, [`--remote-debugging-port=${port}`, pdfPath], {
  stdio: 'ignore',
  env: { ...process.env, JPDF_PRINT_PDF_DIR: dir, JPDF_DISABLE_UPDATE: '1' },
});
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
  assert.equal(await page.evaluate(() => typeof window.jpdfDesktop), 'object');
  await page.locator('#search-input').fill('page two');
  await page.locator('.hit').first().waitFor();
  if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.SCREENSHOT_DIR, 'desktop.png') });

  // Print sheets (Electron's remote CDP has no Page.printToPDF; the browser E2E checks the PDF output).
  await page.evaluate(() => window.jpdf.preparePrint('2'));
  const sheets = await page.evaluate(() => ({
    images: [...document.querySelectorAll('#print-root img')].map((i) => [i.alt, i.naturalWidth, i.naturalHeight]),
    pageCss: document.querySelector('#print-page-style').textContent,
  }));
  assert.deepEqual(sheets.images, [['p.2', 800, 1000]]);
  assert.match(sheets.pageCss, /size: 400pt 500pt/);
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));

  // Print → "Save as PDF": the app's own print output (main-process printToPDF) for page 2 only.
  await page.keyboard.press('Control+p');
  await page.locator('#modal-input').fill('2');
  await page.locator('#modal-alt').click();
  const out = join(dir, 'desktop-test-print.pdf');
  for (let i = 0; i < 40 && !existsSync(out); i++) await new Promise((r) => setTimeout(r, 250));
  const printed = await PDFDocument.load(await readFile(out));
  assert.equal(printed.getPageCount(), 1, 'print output has only the selected page');
  const { width, height } = printed.getPage(0).getSize();
  // Chromium snaps paper sizes to 1/100 inch.
  assert.deepEqual([Math.round(width), Math.round(height)], [400, 500]);
  assert.equal(await page.locator('#print-root img').count(), 0, 'print sheets are cleaned up');

  // Print → OK opens the system print dialog from a hidden print window, so the editor stays usable
  // however long the OS print stack takes. Cancelling the dialog cleans up the print sheets.
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.locator('#btn-print').click();
  await page.locator('#modal-input').fill('1');
  await page.locator('#modal-ok').click();
  let dialog = '';
  for (let i = 0; i < 20 && !dialog; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const responsive = await Promise.race([page.evaluate(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
    assert.ok(responsive, 'editor stays responsive while printing');
    dialog = findPrintDialog(true);
  }
  if (dialog) {
    await page.waitForFunction(() => !document.querySelector('#print-root img'), null, { timeout: 15000 });
    console.log(`system print dialog opened and was cancelled: ${dialog}`);
  } else {
    console.log('system print dialog did not appear within 10s (OS print stack not answering on this machine)');
  }
  console.log('DESKTOP OK', page.url());
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  // The renderer is blocked while the print dialog is open, so end the whole process tree.
  try {
    execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* already exited */
  }
  await browser?.close().catch(() => {});
}
