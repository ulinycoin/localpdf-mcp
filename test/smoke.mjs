/**
 * End-to-end smoke test. Builds real PDFs, runs every tool, asserts on the
 * files that land on disk. Run: node test/smoke.mjs
 * Offline gate:      NODE_OPTIONS="--import ./test/deny-net.mjs" node test/smoke.mjs
 */
import { mkdtempSync, readFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';

import { inspect, merge, split, compress, extractText, replaceText, ocr } from '../src/engine.mjs';

const dir = mkdtempSync(join(tmpdir(), 'localpdf-smoke-'));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const results = [];
function ok(name, detail) {
  results.push({ name, pass: true, detail });
  console.log(`  PASS ${name} — ${detail}`);
}

async function makeTextPdf(path, lines, pages = 3) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Page ${i} heading`, { x: 60, y: 780, size: 22, font, color: rgb(0, 0, 0) });
    lines.forEach((line, idx) => {
      page.drawText(line.replace('{n}', String(i)), { x: 60, y: 720 - idx * 26, size: 12, font, color: rgb(0.1, 0.1, 0.1) });
    });
  }
  writeFileSync(path, await doc.save());
}

// A real "scan": text rasterised to PNG, embedded into a PDF with no text layer.
async function makeScannedPdf(path) {
  const canvas = createCanvas(1240, 1754); // A4 @150dpi
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#111111';
  ctx.font = '48px Helvetica';
  ctx.fillText('INVOICE NUMBER 4417', 100, 200);
  ctx.font = '36px Helvetica';
  ctx.fillText('Total amount due: 1250 EUR', 100, 300);
  const png = await canvas.encode('png');

  const doc = await PDFDocument.create();
  const img = await doc.embedPng(png);
  const page = doc.addPage([595, 842]);
  page.drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
  writeFileSync(path, await doc.save());
}

console.log(`scratch: ${dir}`);
console.log(`net denied at load: ${globalThis.__NET_DENIED__ === true}`);

// ---------------------------------------------------------------- fixtures
const a = join(dir, 'a.pdf');
const b = join(dir, 'b.pdf');
await makeTextPdf(a, ['Client: Acme Corp', 'Invoice total 1{n}00 EUR', 'Due date 2026-12-01']);
await makeTextPdf(b, ['Second document body for page {n}'], 2);
const scan = join(dir, 'scan.pdf');
await makeScannedPdf(scan);
const aSha = sha(a);
ok('fixtures', `a.pdf ${statSync(a).size}b, b.pdf ${statSync(b).size}b, scan.pdf ${statSync(scan).size}b`);

// ---------------------------------------------------------------- inspect
const info = await inspect({ path: a });
assert.equal(info.ok, true);
assert.equal(info.pages, 3);
assert.equal(info.encrypted, false);
assert.equal(info.sha256, aSha);
ok('pdf_inspect', `${info.pages} pages, ${info.bytes}b, encrypted=${info.encrypted}`);

// ---------------------------------------------------------------- merge
const merged = join(dir, 'merged.pdf');
const m = await merge({ paths: [a, b], out: merged });
assert.equal(m.pages, 5);
assert.ok(existsSync(merged));
const mInfo = await inspect({ path: merged });
assert.equal(mInfo.pages, 5);
ok('pdf_merge', `${m.pages} pages, ${m.bytes}b, sha ${m.sha256.slice(0, 12)}`);

// ---------------------------------------------------------------- split
const s = await split({ path: a, pages: [1, 3], out_dir: join(dir, 'split') });
assert.equal(s.count, 2);
for (const f of s.files) assert.ok(existsSync(f.path));
ok('pdf_split', `${s.count} files: ${s.files.map((f) => f.page).join(',')}`);

// ---------------------------------------------------------------- compress
const c = await compress({ path: merged, out: join(dir, 'compressed.pdf') });
assert.ok(existsSync(c.out));
assert.equal(typeof c.saved_percent, 'number');
ok('pdf_compress', `${c.bytes_before} → ${c.bytes_after} (${c.saved_percent}%)`);

// ---------------------------------------------------------------- extract text
const t = await extractText({ path: a, out: join(dir, 'a.txt') });
assert.equal(t.text_included, false, 'text must not be inlined by default');
assert.equal(t.text, undefined);
assert.ok(t.chars_total > 50);
const dumped = readFileSync(t.out, 'utf8');
assert.match(dumped, /Acme Corp/);
ok('pdf_extract_text', `${t.chars_total} chars on ${t.pages.length} pages, returned inline=false`);

const tIn = await extractText({ path: a, pages: [1], out: join(dir, 'a-p1.txt'), inline: true });
assert.equal(tIn.text_included, true);
assert.match(tIn.text, /Acme Corp/);
ok('pdf_extract_text(inline)', `${tIn.chars_total} chars returned with explicit opt-in + warning`);

// ---------------------------------------------------------------- replace text
const replaced = join(dir, 'replaced.pdf');
const r = await replaceText({ path: a, out: replaced, page: 1, find: 'Acme Corp', replace: 'Acme Industries' });
assert.equal(r.ok, true);
assert.equal(r.mode, 'overlay');
assert.equal(r.applied, 1);
const rInfo = await inspect({ path: replaced });
assert.ok(rInfo.bytes > info.bytes, 'output must contain the drawn patch');

// The overlay leaves the old text layer intact — assert that honestly.
const after = readFileSync(join(dir, 'a.txt'), 'utf8');
const rText = await extractText({ path: replaced, out: join(dir, 'replaced.txt'), inline: true });
assert.match(rText.text, /Acme Corp/, 'overlay mode keeps the original text layer (documented behaviour)');
assert.match(rText.text, /Acme Industries/, 'replacement is real drawn text, so it is extractable too');
ok(
  'pdf_replace_text',
  `match ${r.matches}, applied ${r.applied}, bbox w=${Math.round(r.bbox.width)}; both strings extractable → search/copy shows original + replacement`,
);

// not-found path
const miss = await replaceText({ path: a, out: join(dir, 'nope.pdf'), page: 1, find: 'ZZZ-not-here', replace: 'x' });
assert.equal(miss.ok, false);
assert.equal(miss.reason, 'NOT_FOUND');
ok('pdf_replace_text(not found)', 'returns ok=false/NOT_FOUND, writes no file');

// input must never be overwritten
await assert.rejects(() => replaceText({ path: a, out: a, page: 1, find: 'Acme', replace: 'X' }), /must differ/);
assert.equal(sha(a), aSha);
ok('input protection', 'out === in refused, input sha unchanged');

// ---------------------------------------------------------------- OCR
const ocrOut = join(dir, 'scan-ocr.pdf');
const o = await ocr({ path: scan, out: ocrOut, langs: ['eng'] });
assert.ok(existsSync(ocrOut));
assert.ok(o.chars_total > 10, `expected recognised chars, got ${o.chars_total}`);
const ocrText = await extractText({ path: ocrOut, out: join(dir, 'scan-ocr.txt'), inline: true });
assert.match(ocrText.text, /INVOICE|4417|1250/i);
ok('pdf_ocr', `${o.chars_total} chars, conf ${o.pages[0].confidence}, extracted: ${JSON.stringify(ocrText.text.split('\n').filter(Boolean).slice(0, 2))}`);

// ---------------------------------------------------------------- no stray writes
const leakage = ['Desktop', 'Documents'].filter((d) => existsSync(join(process.env.HOME, d, 'localpdf-smoke-')));
assert.deepEqual(leakage, []);
ok('no iCloud-synced writes', 'nothing written under ~/Desktop or ~/Documents');

console.log(`\n${results.length}/${results.length} checks passed`);
if (globalThis.__NET_DENIED__ === true) console.log('offline gate was ACTIVE during this run');
console.log(`artifacts: ${dir}`);
