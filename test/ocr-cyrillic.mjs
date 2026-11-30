// pdf_ocr used to embed StandardFonts.Helvetica for its invisible layer, which
// throws "WinAnsi cannot encode ..." on Cyrillic. Recognised Russian text must
// embed and stay extractable, using the bundled Latin/Cyrillic/Greek font.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let canvasPkg;
try {
  canvasPkg = (await import('@napi-rs/canvas')).default;
  await import('tesseract.js');
  await import('@tesseract.js-data/rus');
} catch {
  console.log('ocr-cyrillic: optional OCR dependencies are not installed — skipped');
  process.exit(0);
}

const { createCanvas, GlobalFonts } = canvasPkg;
const { PDFDocument } = await import('pdf-lib');
const { ocr, extractText } = await import('../src/engine.mjs');

const dir = await mkdtemp(join(tmpdir(), 'localpdf-mcp-ocr-'));
try {
  GlobalFonts.registerFromPath(new URL('../src/assets/ocr-text.ttf', import.meta.url).pathname, 'OcrCyrillic');
  const canvas = createCanvas(900, 220);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, 900, 220);
  ctx.fillStyle = '#111';
  ctx.font = '48px OcrCyrillic';
  ctx.fillText('Проверка распознавания', 40, 90);
  ctx.fillText('русского текста 2026', 40, 165);

  const doc = await PDFDocument.create();
  const image = await doc.embedPng(await canvas.encode('png'));
  const page = doc.addPage([900, 220]);
  page.drawImage(image, { x: 0, y: 0, width: 900, height: 220 });
  const source = join(dir, 'source.pdf');
  await writeFile(source, await doc.save());

  const result = await ocr({ path: source, out: join(dir, 'out.pdf'), langs: ['rus'] });
  assert.equal(result.ok, true);
  assert.equal(result.lines_skipped, 0, 'Russian lines must not be skipped');
  assert.ok(result.pages[0].lines >= 1, 'at least one OCR line is drawn');

  const extracted = await extractText({ path: result.out, inline: true });
  const text = String(extracted.text || '');
  assert.match(text, /Проверка/i, `expected «Проверка» in the OCR layer, got: ${text.slice(0, 160)}`);
  assert.match(text, /распознавания/i, `expected «распознавания» in the OCR layer, got: ${text.slice(0, 160)}`);
  console.log(`ocr-cyrillic: ok (${result.chars_total} chars, confidence ${result.pages[0].confidence}, layer extractable)`);
} finally {
  await rm(dir, { recursive: true, force: true });
}
