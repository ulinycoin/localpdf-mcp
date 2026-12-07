/**
 * pdf_meta and pdf_shapes are read-only analysis tools. The cases below are the
 * ones an agent actually hits: a real info dictionary, an attachment nobody
 * notices, and the two paint orders that decide whether a "black box" leaked.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

import { pdfMeta, pdfShapes } from '../src/analysis.mjs';

const dir = mkdtempSync(join(tmpdir(), 'localpdf-analysis-'));
const results = [];
const ok = (name, detail) => {
  results.push(name);
  console.log(`ok ${results.length} - ${name}${detail ? ` (${detail})` : ''}`);
};

async function save(doc, name) {
  const path = join(dir, name);
  await writeFile(path, await doc.save());
  return path;
}

// ------------------------------------------------------------ covered text
{
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  page.drawText('Salary band 7 (confidential)', { x: 40, y: 320, size: 12, font });
  page.drawRectangle({ x: 30, y: 300, width: 300, height: 30, color: rgb(0, 0, 0) });
  const path = await save(doc, 'covered.pdf');

  const report = await pdfShapes({ path });
  const pageReport = report.result[0];
  assert.equal(pageReport.z_order, 'known');
  assert.equal(pageReport.shapes.length, 1);
  assert.equal(pageReport.shapes[0].kind, 'fill');
  assert.equal(pageReport.shapes[0].color, '#000000');
  assert.equal(pageReport.hidden_text_candidates.length, 1);
  assert.match(pageReport.hidden_text_candidates[0].text, /Salary band 7/);
  assert.equal(pageReport.hidden_text_candidates[0].drawn_after_text, true);
  ok('pdf_shapes', `${pageReport.hidden_text_candidates.length} candidate under a ${pageReport.shapes[0].color} fill`);
}

// ------------------------------------------------------- text drawn on top
{
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  page.drawRectangle({ x: 30, y: 300, width: 300, height: 30, color: rgb(0.9, 0.9, 0.9) });
  page.drawText('Printed on top', { x: 40, y: 312, size: 12, font });
  const path = await save(doc, 'on-top.pdf');

  const report = await pdfShapes({ path });
  assert.equal(report.result[0].shapes.length, 1);
  assert.equal(report.result[0].hidden_text_candidates.length, 0);
  ok('pdf_shapes order', 'text painted after the shape is not a candidate');
}

// -------------------------------------------------------------- image over text
{
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  page.drawText('Under a picture', { x: 40, y: 320, size: 12, font });
  // A 1x1 PNG is enough: the detector only needs the paint operator.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const image = await doc.embedPng(png);
  page.drawImage(image, { x: 30, y: 300, width: 300, height: 30 });
  const path = await save(doc, 'image.pdf');

  const report = await pdfShapes({ path });
  const candidates = report.result[0].hidden_text_candidates;
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].kind, 'image');
  ok('pdf_shapes image', 'text under an image XObject is reported as an image cover');
}

// ------------------------------------------------------------ metadata + attachment
{
  const doc = await PDFDocument.create();
  doc.addPage([200, 200]);
  doc.setTitle('Handover packet');
  doc.setAuthor('A. Example');
  doc.setSubject('internal');
  doc.setKeywords(['contract', 'annex']);
  doc.setProducer('unit-test-suite');
  await doc.attach(new TextEncoder().encode('spreadsheet source'), 'source-notes.txt', {
    mimeType: 'text/plain',
  });
  const path = await save(doc, 'meta.pdf');

  const meta = await pdfMeta({ path });
  assert.equal(meta.readable, true);
  assert.equal(meta.pages, 1);
  assert.equal(meta.info.Title, 'Handover packet');
  assert.equal(meta.info.Author, 'A. Example');
  assert.equal(meta.info.Producer, 'unit-test-suite');
  assert.equal(meta.incremental_updates, 1);
  assert.equal(meta.embedded_files.length, 1);
  assert.equal(meta.embedded_files[0].name, 'source-notes.txt');
  assert.equal(meta.embedded_files[0].bytes, Buffer.byteLength('spreadsheet source'));
  assert.match(meta.embedded_files[0].sha256, /^[0-9a-f]{64}$/);
  ok('pdf_meta', `${Object.keys(meta.info).length} info keys, ${meta.embedded_files.length} attachment`);
}

// ------------------------------------------------------- unreadable file is not a crash
{
  const path = join(dir, 'broken.pdf');
  await writeFile(path, Buffer.from('%PDF-1.7\nnot really a pdf'));
  const meta = await pdfMeta({ path });
  assert.equal(meta.ok, true);
  assert.equal(meta.readable, false);
  assert.match(meta.note, /could not be parsed/);
  ok('pdf_meta unreadable', 'byte-level facts only, no throw');
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${results.length}/${results.length} analysis checks passed`);
