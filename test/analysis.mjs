/**
 * pdf_meta and pdf_shapes are read-only analysis tools. The cases below are the
 * ones an agent actually hits: a real info dictionary, an attachment nobody
 * notices, and the two paint orders that decide whether a "black box" leaked.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PDFDocument, StandardFonts, rgb, moveTo, lineTo, closePath, fill } from 'pdf-lib';

import { pdfMeta, pdfShapes, __geometry } from '../src/analysis.mjs';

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


// ---------------------------------------------------------- frame vs plate
{
  // Outer ring drawn one way, inner hole the other: the box covers everything, the paint
  // covers only the border. Text placed in the hole is readable and must not be reported.
  const buffer = [
    0, 0, 0, 1, 300, 0, 1, 300, 30, 1, 0, 30, 4,
    0, 30, 5, 1, 30, 25, 1, 270, 25, 1, 270, 5, 4,
  ];
  const subpaths = __geometry.pathSubpaths(buffer);
  assert.equal(subpaths.length, 2);
  const box = __geometry.subpathsBox(subpaths);
  const painted = Math.abs(subpaths.reduce((sum, points) => sum + __geometry.signedPolygonArea(points), 0));
  const coverage = painted / ((box.x2 - box.x1) * (box.y2 - box.y1));
  assert.ok(coverage < 0.5, `frame coverage ${coverage}`);
  assert.equal(__geometry.pointInSubpaths(subpaths, [150, 15]), false);
  assert.equal(__geometry.pointInSubpaths(subpaths, [5, 15]), true);
  ok('frame geometry', `hole excluded, coverage ${coverage.toFixed(2)}`);
}

// ------------------------------------------------------------ encrypted file
{
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  page.drawText('Secret', { x: 40, y: 320, size: 12, font });
  const plain = await save(doc, 'plain-for-encryption.pdf');
  const locked = join(dir, 'locked.pdf');
  let encrypted = false;
  try {
    execFileSync('/usr/local/bin/qpdf', ['--encrypt', 'user', 'owner', '256', '--', plain, locked]);
    encrypted = true;
  } catch {
    encrypted = false;
  }
  if (!encrypted) {
    console.log('ok - encrypted file (skipped: qpdf not available)');
    results.push('skipped');
  } else {
    const meta = await pdfMeta({ path: locked });
    assert.equal(meta.readable, false);
    assert.equal(meta.encrypted, true);
    assert.ok(!meta.info || Object.keys(meta.info).length === 0, 'no ciphertext decoded as strings');
    await assert.rejects(() => pdfShapes({ path: locked }), /password-protected/);
    ok('encrypted file', 'readable:false, no garbage metadata');
  }
}

// ------------------------------------------------- frame painted as four bars
{
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([400, 400]);
  page.drawText('CLASS 1 LASER PRODUCT', { x: 60, y: 200, size: 12, font });
  page.drawRectangle({ x: 40, y: 190, width: 320, height: 2, color: rgb(0.17, 0.18, 0.21) });
  page.drawRectangle({ x: 40, y: 215, width: 320, height: 2, color: rgb(0.17, 0.18, 0.21) });
  page.drawRectangle({ x: 40, y: 190, width: 2, height: 27, color: rgb(0.17, 0.18, 0.21) });
  page.drawRectangle({ x: 358, y: 190, width: 2, height: 27, color: rgb(0.17, 0.18, 0.21) });
  const report = await pdfShapes({ path: await save(doc, 'frame.pdf') });
  const pageReport = report.result[0];
  assert.equal(pageReport.shapes.length, 4);
  assert.equal(pageReport.hidden_text_candidates.length, 0);
  ok('frame painted as bars', 'readable text inside a border is not a leak');
}

// ------------------------------------------- nonzero fill with an inner contour
{
  // Both contours run the same way, so `f` (nonzero) paints the whole plate: the inner
  // contour is not a hole. An even-odd reader would call it a hole and miss the leak.
  const buffer = [
    0, 40, 80, 1, 260, 80, 1, 260, 130, 1, 40, 130, 4,
    0, 60, 90, 1, 240, 90, 1, 240, 120, 1, 60, 120, 4,
  ];
  const subpaths = __geometry.pathSubpaths(buffer);
  assert.equal(__geometry.pointInSubpaths(subpaths, [150, 105], 'evenodd'), false);
  assert.equal(__geometry.pointInSubpaths(subpaths, [150, 105], 'nonzero'), true);
  assert.equal(Math.abs(__geometry.windingNumber(subpaths, [150, 105])), 2);
  ok('nonzero winding', 'same-wound inner contour stays painted');

  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([300, 200]);
  page.drawText('inside the plate', { x: 70, y: 95, size: 10, font });
  page.pushOperators(
    moveTo(40, 80), lineTo(260, 80), lineTo(260, 130), lineTo(40, 130), closePath(),
    moveTo(60, 90), lineTo(240, 90), lineTo(240, 120), lineTo(60, 120), closePath(),
    fill(),
  );
  const report = await pdfShapes({ path: await save(doc, 'nonzero.pdf') });
  const shape = report.result[0].shapes[0];
  assert.equal(shape.fill_rule, 'nonzero');
  assert.equal(report.result[0].hidden_text_candidates.length, 1);
  ok('nonzero in a real page', 'text under f-painted plate is reported');
}

rmSync(dir, { recursive: true, force: true });
console.log(`\n${results.length}/${results.length} analysis checks passed`);
