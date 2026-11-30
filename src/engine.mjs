import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

import { workPath, requireFile, assertNotSameFile } from './workdir.mjs';

// Absolutely no network in this module. pdfjs would otherwise fetch standard
// font data and (for CJK) cmaps from a CDN, and tesseract.js would fetch
// traineddata from jsDelivr — both are pointed at local node_modules paths.
const require = createRequire(import.meta.url);
const PDFJS_DIR = dirname(require.resolve('pdfjs-dist/package.json'));
export const STANDARD_FONTS = join(PDFJS_DIR, 'standard_fonts/');
if (!existsSync(STANDARD_FONTS)) throw new Error(`standard_fonts missing: ${STANDARD_FONTS}`);

/**
 * The invisible OCR layer has to embed a font that can encode every recognised
 * character. StandardFonts.Helvetica is Latin-1 only and throws on Cyrillic;
 * the bundled Roboto subset covers Latin, Cyrillic and Greek. pdf-lib subsets it
 * again to the glyphs a file actually uses.
 */
const OCR_FONT = new URL('./assets/ocr-text.ttf', import.meta.url);
let ocrFontBytes;

async function loadOcrFont() {
  if (!ocrFontBytes) ocrFontBytes = await readFile(OCR_FONT);
  return ocrFontBytes;
}

/**
 * OCR assets are optional dependencies: `npm i localpdf-mcp` must install and run
 * without a 40 MB tesseract core, so missing traineddata is only an error when
 * pdf_ocr is actually called. Resolved lazily, never at import time.
 */
function loadTessdata() {
  const langs = ['eng', 'rus'];
  const dirs = {};
  for (const lang of langs) {
    let pkg;
    try {
      pkg = require.resolve(`@tesseract.js-data/${lang}/package.json`);
    } catch {
      continue; // language pack not installed
    }
    const dir = join(dirname(pkg), '4.0.0');
    if (existsSync(join(dir, `${lang}.traineddata.gz`))) dirs[lang] = dir;
  }
  return dirs;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const bytes = (n) => `${n} bytes`;
const normPages = (list, total) =>
  (list && list.length ? list : Array.from({ length: total }, (_, i) => i + 1))
    .map((p) => {
      if (!Number.isInteger(p) || p < 1 || p > total) {
        throw new Error(`page ${p} out of range 1..${total}`);
      }
      return p;
    });

async function loadPdfjs(path) {
  const data = new Uint8Array(await readFile(requireFile(path)));
  const task = pdfjs.getDocument({
    data,
    disableWorker: true, // we are the process; no nested worker, no fetch
    standardFontDataUrl: STANDARD_FONTS,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
  });
  return task.promise;
}

/** pdfjs v5 moved teardown to the loading task; keep one helper so callers stay simple. */
async function closePdfjs(doc) {
  try {
    if (typeof doc.destroy === "function") return await doc.destroy();
    if (doc.loadingTask?.destroy) return await doc.loadingTask.destroy();
  } catch {}
}

// ---------------------------------------------------------------- inspect

export async function inspect({ path }) {
  const abs = requireFile(path);
  const buf = await readFile(abs);
  let encrypted = false;
  let doc;
  try {
    doc = await PDFDocument.load(buf, { ignoreEncryption: true });
    encrypted = doc.isEncrypted;
  } catch {
    encrypted = true;
  }
  return {
    ok: true,
    path: abs,
    bytes: buf.length,
    pages: doc ? doc.getPageCount() : null,
    encrypted,
    producer: doc?.getProducer?.() ?? null,
    sha256: sha256(buf),
  };
}

// ---------------------------------------------------------------- merge

export async function merge({ paths, out }) {
  if (!Array.isArray(paths) || paths.length < 2) throw new Error('paths: at least 2 files');
  const outAbs = resolve(out);
  for (const p of paths) assertNotSameFile(p, outAbs);
  await mkdir(dirname(outAbs), { recursive: true });

  const target = await PDFDocument.create();
  const perFile = [];
  for (const p of paths) {
    const src = await PDFDocument.load(await readFile(requireFile(p)));
    const copied = await target.copyPages(src, src.getPageIndices());
    copied.forEach((page) => target.addPage(page));
    perFile.push({ path: resolve(p), pages: copied.length });
  }
  const outBytes = await target.save({ useObjectStreams: true });
  await writeFile(outAbs, outBytes);
  return { ok: true, out: outAbs, pages: target.getPageCount(), inputs: perFile, bytes: outBytes.length, sha256: sha256(outBytes) };
}

// ---------------------------------------------------------------- split

export async function split({ path, pages, out_dir }) {
  const abs = requireFile(path);
  const src = await PDFDocument.load(await readFile(abs));
  const total = src.getPageCount();
  const want = normPages(pages, total);
  const dir = resolve(out_dir || workPath(`split-${Date.now()}`));
  await mkdir(dir, { recursive: true });

  const stem = abs.split('/').pop().replace(/\.pdf$/i, '');
  const files = [];
  for (const p of want) {
    const doc = await PDFDocument.create();
    const [copied] = await doc.copyPages(src, [p - 1]);
    doc.addPage(copied);
    const buf = await doc.save({ useObjectStreams: true });
    const outPath = join(dir, `${stem}-p${String(p).padStart(3, '0')}.pdf`);
    await writeFile(outPath, buf);
    files.push({ path: outPath, page: p, bytes: buf.length, sha256: sha256(buf) });
  }
  return { ok: true, out_dir: dir, count: files.length, files };
}

// ---------------------------------------------------------------- compress

export async function compress({ path, out, use_object_streams = true }) {
  const abs = requireFile(path);
  const buf = await readFile(abs);
  const outAbs = resolve(out || workPath(`${abs.split('/').pop().replace(/\.pdf$/i, '')}-compressed.pdf`));
  assertNotSameFile(abs, outAbs);
  await mkdir(dirname(outAbs), { recursive: true });

  const doc = await PDFDocument.load(buf);
  const outBytes = await doc.save({ useObjectStreams: !!use_object_streams });
  await writeFile(outAbs, outBytes);
  return {
    ok: true,
    out: outAbs,
    bytes_before: buf.length,
    bytes_after: outBytes.length,
    saved_percent: Number(((1 - outBytes.length / buf.length) * 100).toFixed(1)),
    sha256: sha256(outBytes),
    note: 'structural resave only (object streams). No image recompression — text-only PDFs may barely shrink, already-optimised files may grow.',
  };
}

// ---------------------------------------------------------------- extract text

export async function extractText({ path, pages, out, inline = false }) {
  const abs = requireFile(path);
  const doc = await loadPdfjs(abs);
  const want = normPages(pages, doc.numPages);
  const lines = [];
  const perPage = [];

  for (const p of want) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const text = tc.items.map((i) => ('str' in i ? i.str : '') + (i.hasEOL ? '\n' : '')).join('');
    lines.push(`--- page ${p} ---\n${text}`);
    perPage.push({ page: p, chars: text.length, items: tc.items.length });
    page.cleanup();
  }
  await closePdfjs(doc);

  const outAbs = resolve(out || workPath(`${abs.split('/').pop().replace(/\.pdf$/i, '')}-text.txt`));
  await mkdir(dirname(outAbs), { recursive: true });
  const body = lines.join('\n');
  await writeFile(outAbs, body, 'utf8');

  const result = {
    ok: true,
    out: outAbs,
    chars_total: body.length,
    pages: perPage,
    // Deliberate: the text stays on disk unless the caller explicitly asks for it.
    // Returning it by default would push the whole document into the model context.
    text_included: false,
  };
  const unmapped = (body.match(/\u0000/g) || []).length;
  if (unmapped) {
    result.warnings = [
      `${unmapped} unmapped glyph(s) (U+0000) in the extracted text — the page uses Type3/subset fonts without a usable ToUnicode map, so ligatures and some letters come out as NUL. The PDF is not damaged; the extractor cannot map those glyphs. Workaround: pdf_ocr on the same file adds a correct (invisible) text layer, after which the text contains both layers.`,
    ];
  }
  if (inline) {
    result.text = body;
    result.text_included = true;
    result.warning = 'inline text returned — it now lives in the agent context and in the model provider logs';
  }
  return result;
}

// ---------------------------------------------------------------- replace text (overlay)

export async function replaceText({ path, out, page: pageNo, find, replace, all = false }) {
  if (!find) throw new Error('find is required');
  const abs = requireFile(path);
  const outAbs = resolve(out || workPath(`${abs.split('/').pop().replace(/\.pdf$/i, '')}-replaced.pdf`));
  assertNotSameFile(abs, outAbs);
  await mkdir(dirname(outAbs), { recursive: true });

  const pdfjsDoc = await loadPdfjs(abs);
  const want = normPages(pageNo ? [pageNo] : null, pdfjsDoc.numPages);
  const hits = [];
  for (const p of want) {
    const page = await pdfjsDoc.getPage(p);
    const tc = await page.getTextContent();
    tc.items.forEach((item, idx) => {
      if (!('str' in item) || !item.str.includes(find)) return;
      hits.push({
        page: p,
        item: idx,
        before: item.str,
        after: all ? item.str.split(find).join(replace) : item.str.replace(find, replace),
        x: item.transform[4],
        y: item.transform[5],
        width: item.width,
        height: item.height || Math.abs(item.transform[3]),
        fontSize: Math.hypot(item.transform[2], item.transform[3]) || Math.abs(item.transform[3]) || 10,
      });
      if (!all) return; // collect every hit; caller decides via `all` how many to apply
    });
    page.cleanup();
  }
  await closePdfjs(pdfjsDoc);

  if (!hits.length) {
    return { ok: false, reason: 'NOT_FOUND', matches: 0, note: 'the string does not appear as a single text item on the requested page(s)' };
  }

  const doc = await PDFDocument.load(await readFile(abs));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const applied = all ? hits : hits.slice(0, 1);
  const pages = doc.getPages();

  for (const hit of applied) {
    const page = pages[hit.page - 1];
    const pad = 1;
    page.drawRectangle({
      x: hit.x - pad,
      y: hit.y - hit.fontSize * 0.28 - pad,
      width: hit.width + pad * 2,
      height: hit.fontSize * 1.25 + pad * 2,
      color: rgb(1, 1, 1),
      opacity: 1,
      borderWidth: 0,
    });
    page.drawText(hit.after, {
      x: hit.x,
      y: hit.y,
      size: hit.fontSize,
      font,
      color: rgb(0, 0, 0),
    });
  }

  const outBytes = await doc.save({ useObjectStreams: true });
  await writeFile(outAbs, outBytes);
  return {
    ok: true,
    out: outAbs,
    matches: hits.length,
    applied: applied.length,
    page: applied[0].page,
    bbox: { x: applied[0].x, y: applied[0].y, width: applied[0].width, height: applied[0].height },
    mode: 'overlay',
    bytes: outBytes.length,
    sha256: sha256(outBytes),
    note: 'overlay only: a white patch plus new drawn text. The original text layer is kept, so search/copy-paste returns the OLD string as well as the new one. Font is substituted with Helvetica — fine for Latin-1, wrong for Cyrillic/CJK. Not suitable for redaction.',
  };
}

// ---------------------------------------------------------------- OCR

export async function ocr({ path, out, pages, langs = ['eng'], scale = 2 }) {
  const abs = requireFile(path);
  const TESSDATA = loadTessdata();
  if (!Object.keys(TESSDATA).length) {
    throw new Error(
      'OCR dependencies are not installed: run `npm i tesseract.js @tesseract.js-data/eng` (they are optionalDependencies, skipped by --omit=optional)',
    );
  }
  for (const l of langs) {
    if (!TESSDATA[l]) throw new Error(`offline language not installed: ${l} (available: ${Object.keys(TESSDATA).join(', ')})`);
  }
  const outAbs = resolve(out || workPath(`${abs.split('/').pop().replace(/\.pdf$/i, '')}-ocr.pdf`));
  assertNotSameFile(abs, outAbs);
  await mkdir(dirname(outAbs), { recursive: true });

  const { createWorker } = await import('tesseract.js');
  // tesseract reads `<langPath>/<lang>.traineddata.gz` for every requested language,
  // so all languages must sit in ONE directory. Stage symlinks into our own workdir
  // instead of relying on the per-language npm package layout.
  const tessDir = workPath('tessdata');
  await mkdir(tessDir, { recursive: true });
  const { symlinkSync } = await import('node:fs');
  for (const l of langs) {
    const link = join(tessDir, `${l}.traineddata.gz`);
    if (!existsSync(link)) symlinkSync(join(TESSDATA[l], `${l}.traineddata.gz`), link);
  }
  const worker = await createWorker(langs.join('+'), undefined, {
    langPath: tessDir,
    cacheMethod: 'none', // never write a cache next to cwd
    cachePath: workPath('tesseract-cache'),
  });

  const pdfjsDoc = await loadPdfjs(abs);
  const want = normPages(pages, pdfjsDoc.numPages);
  const doc = await PDFDocument.load(await readFile(abs));
  const fontkitModule = await import('@pdf-lib/fontkit');
  doc.registerFontkit(fontkitModule.default || fontkitModule);
  const font = await doc.embedFont(await loadOcrFont(), { subset: true });
  const supportedCodePoints = new Set(font.getCharacterSet());
  const { createCanvas } = await import('@napi-rs/canvas');
  const perPage = [];

  try {
    for (const p of want) {
      const page = await pdfjsDoc.getPage(p);
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport, canvas }).promise;
      const png = Buffer.from(await canvas.encode('png'));
      page.cleanup();

      const { data } = await worker.recognize(png, {}, { blocks: true, text: true });
      const ocrLines =
        data.lines?.length
          ? data.lines
          : (data.blocks || []).flatMap((b) => (b.paragraphs || []).flatMap((p) => p.lines || []));
      const target = doc.getPages()[p - 1];
      const { width, height } = target.getSize();
      const k = width / viewport.width;
      let drawn = 0;
      let skipped = 0;
      for (const line of ocrLines) {
        const text = (line.text || '').trim();
        if (!text) continue;
        // Latin, Cyrillic and Greek are covered; a CJK/Arabic line has no glyphs
        // in the bundled font, so it gets no layer instead of silently dropping
        // characters.
        if ([...text].some((ch) => !supportedCodePoints.has(ch.codePointAt(0)))) {
          skipped++;
          continue;
        }
        const b = line.bbox;
        const size = Math.max(6, Math.min(28, (b.y1 - b.y0) * k * 0.85));
        target.drawText(text, {
          x: Math.max(0, Math.min(b.x0 * k, width - size)),
          y: Math.max(size, Math.min(height - b.y1 * k, height - size)),
          size,
          font,
          opacity: 0, // invisible text layer, keeps the scan looking like a scan
        });
        drawn++;
      }
      perPage.push({ page: p, lines: drawn, skipped, chars: (data.text || '').length, confidence: data.confidence ?? null });
    }
  } finally {
    await worker.terminate();
    await closePdfjs(pdfjsDoc);
  }

  const outBytes = await doc.save({ useObjectStreams: true });
  await writeFile(outAbs, outBytes);
  const linesSkipped = perPage.reduce((a, x) => a + x.skipped, 0);
  const note =
    'recognised text is embedded as an invisible layer; recognised text itself is not returned (use pdf_extract_text on the output to read it)' +
    (linesSkipped
      ? `. ${linesSkipped} line(s) were left without a layer because their script is not covered by the bundled Latin/Cyrillic/Greek font.`
      : '');
  return {
    ok: true,
    out: outAbs,
    pages_ocr: perPage.length,
    chars_total: perPage.reduce((a, x) => a + x.chars, 0),
    lines_skipped: linesSkipped,
    pages: perPage,
    bytes: outBytes.length,
    sha256: sha256(outBytes),
    note,
  };
}
