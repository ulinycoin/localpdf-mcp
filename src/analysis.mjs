/**
 * Read-only analysis tools: pdf_meta and pdf_shapes.
 *
 * Both are deliberately descriptive rather than judgmental: they return what is
 * actually in the file (metadata, attachments, paint order, text that sits under
 * a later fill) and let the agent phrase the conclusion. Nothing here edits a
 * document, touches the network, or returns document text beyond the short
 * fragment that was found hidden — the caller decides what to do with it.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef, PDFRawStream } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

import { requireFile } from './workdir.mjs';

const require = createRequire(import.meta.url);
const PDFJS_DIR = dirname(require.resolve('pdfjs-dist/package.json'));
const STANDARD_FONTS = join(PDFJS_DIR, 'standard_fonts/');
if (!existsSync(STANDARD_FONTS)) throw new Error(`standard_fonts missing: ${STANDARD_FONTS}`);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const nameOf = (name) => (name && typeof name.asString === 'function' ? name.asString().replace(/^\//, '') : String(name));

function pdfStringValue(value) {
  if (!value) {
    return null;
  }
  if (typeof value.decodeText === 'function') {
    const text = value.decodeText();
    return text === '' ? null : text;
  }
  if (typeof value.asNumber === 'function') {
    return value.asNumber();
  }
  return null;
}

/** The info dictionary as written, including keys other readers drop. */
function readInfoDict(doc) {
  const ref = doc.context.trailerInfo?.Info;
  const dict = ref ? doc.context.lookup(ref) : null;
  if (!(dict instanceof PDFDict)) {
    return {};
  }
  const out = {};
  for (const [key, value] of dict.entries()) {
    const name = nameOf(key);
    const resolved = value instanceof PDFRef ? doc.context.lookup(value) : value;
    const decoded = pdfStringValue(resolved);
    if (decoded !== null) {
      out[name] = decoded;
    } else if (resolved instanceof PDFDict) {
      out[name] = { type: 'dict', keys: resolved.entries().map(([k]) => nameOf(k)) };
    } else if (resolved instanceof PDFArray) {
      out[name] = { type: 'array', size: resolved.size() };
    } else {
      out[name] = { type: resolved?.constructor?.name ?? 'unknown' };
    }
  }
  return out;
}

/**
 * Embedded files are the usual leak nobody checks: a PDF that looks clean still
 * carries the spreadsheet it was built from. Returns names and sizes only.
 */
/** Attachment and XMP streams are usually Flate-compressed; report what the user would unzip. */
function decodedStreamBytes(stream) {
  const filter = stream.dict.get(PDFName.of('Filter'));
  if (filter instanceof PDFName && filter.toString() === '/FlateDecode') {
    try {
      return inflateSync(stream.contents);
    } catch {
      return stream.contents;
    }
  }
  return stream.contents;
}

function readEmbeddedFiles(doc) {
  const catalog = doc.catalog;
  const namesRef = catalog.get(PDFName.of('Names'));
  const names = namesRef instanceof PDFRef ? doc.context.lookup(namesRef) : namesRef;
  if (!(names instanceof PDFDict)) {
    return [];
  }
  const treeRef = names.get(PDFName.of('EmbeddedFiles'));
  const tree = treeRef instanceof PDFRef ? doc.context.lookup(treeRef) : treeRef;
  const files = [];
  const walk = (node, depth) => {
    if (!(node instanceof PDFDict) || depth > 12) {
      return;
    }
    const pairs = node.get(PDFName.of('Names'));
    const array = pairs instanceof PDFRef ? doc.context.lookup(pairs) : pairs;
    if (array instanceof PDFArray) {
      for (let index = 0; index + 1 < array.size(); index += 2) {
        const key = array.get(index);
        const specRef = array.get(index + 1);
        const spec = specRef instanceof PDFRef ? doc.context.lookup(specRef) : specRef;
        if (!(spec instanceof PDFDict)) {
          continue;
        }
        const efRef = spec.get(PDFName.of('EF'));
        const ef = efRef instanceof PDFRef ? doc.context.lookup(efRef) : efRef;
        let bytes = null;
        if (ef instanceof PDFDict) {
          const streamRef = ef.get(PDFName.of('F')) ?? ef.get(PDFName.of('UF'));
          const stream = streamRef instanceof PDFRef ? doc.context.lookup(streamRef) : streamRef;
          if (stream instanceof PDFRawStream) {
            const content = decodedStreamBytes(stream);
            bytes = content.length;
            files.push({
              name: pdfStringValue(key) || nameOf(key) || 'attachment',
              bytes,
              sha256: sha256(content),
            });
            continue;
          }
        }
        files.push({ name: pdfStringValue(key) || nameOf(key) || 'attachment', bytes, sha256: null });
      }
    }
    const kids = node.get(PDFName.of('Kids'));
    const kidArray = kids instanceof PDFRef ? doc.context.lookup(kids) : kids;
    if (kidArray instanceof PDFArray) {
      for (let index = 0; index < kidArray.size(); index += 1) {
        const kid = kidArray.get(index);
        walk(kid instanceof PDFRef ? doc.context.lookup(kid) : kid, depth + 1);
      }
    }
  };
  walk(tree, 0);
  return files;
}

function readXmp(doc) {
  const metadataRef = doc.catalog.get(PDFName.of('Metadata'));
  const stream = metadataRef instanceof PDFRef ? doc.context.lookup(metadataRef) : metadataRef;
  if (!(stream instanceof PDFRawStream)) {
    return null;
  }
  const filter = stream.dict.get(PDFName.of('Filter'));
  const filtered = filter !== undefined;
  const raw = Buffer.from(stream.contents).toString('latin1');
  return {
    bytes: stream.contents.length,
    compressed: filtered,
    // An uncompressed XMP packet is readable text; a compressed one is not, and
    // decoding it here would mean shipping a second inflater into the package.
    packet: filtered ? null : raw.slice(0, 4000),
  };
}

function countIncrementalUpdates(buf) {
  const text = buf.toString('latin1');
  let count = 0;
  let index = text.indexOf('%%EOF');
  while (index !== -1) {
    count += 1;
    index = text.indexOf('%%EOF', index + 5);
  }
  return Math.max(1, count);
}

function readHeaderVersion(buf) {
  const head = buf.subarray(0, 16).toString('latin1');
  const match = head.match(/%PDF-(\d+\.\d+)/);
  return match ? match[1] : null;
}

export async function pdfMeta({ path }) {
  const abs = requireFile(path);
  const buf = await readFile(abs);
  let doc;
  try {
    doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  } catch (error) {
    return {
      ok: true,
      path: abs,
      bytes: buf.length,
      sha256: sha256(buf),
      readable: false,
      error: error?.message ?? String(error),
      note: 'The PDF could not be parsed; only byte-level facts are reported. Password-protected files land here.',
    };
  }

  if (doc.isEncrypted) {
    // pdf-lib can open the structure without the password, but every info value is
    // ciphertext; decoding it as a string produced believable-looking garbage.
    return {
      ok: true,
      path: abs,
      bytes: buf.length,
      sha256: sha256(buf),
      readable: false,
      encrypted: true,
      incremental_updates: countIncrementalUpdates(buf),
      pdf_version: readHeaderVersion(buf),
      error: 'The file is password-protected, so its metadata and text are encrypted.',
      note: 'Open it with the password in the LocalPDF Studio workspace, or decrypt it first.',
    };
  }

  let annotationCount = 0;
  let pageCount = 0;
  try {
    const pages = doc.getPages();
    pageCount = pages.length;
    for (const page of pages) {
      const annots = page.node.lookup(PDFName.of('Annots'));
      if (annots instanceof PDFArray) {
        annotationCount += annots.size();
      }
    }
  } catch (error) {
    // pdf-lib accepts the header, then fails while resolving the page tree.
    return {
      ok: true,
      path: abs,
      bytes: buf.length,
      sha256: sha256(buf),
      readable: false,
      error: error?.message ?? String(error),
      note: 'The PDF could not be parsed; only byte-level facts are reported. Password-protected files land here.',
    };
  }

  let formFields = null;
  try {
    formFields = doc.getForm().getFields().length;
  } catch {
    formFields = null;
  }

  const acroForm = doc.catalog.get(PDFName.of('AcroForm'));
  const openAction = doc.catalog.get(PDFName.of('OpenAction'));

  return {
    ok: true,
    path: abs,
    bytes: buf.length,
    sha256: sha256(buf),
    readable: true,
    pdf_version: readHeaderVersion(buf),
    pages: pageCount,
    encrypted: doc.isEncrypted,
    incremental_updates: countIncrementalUpdates(buf),
    info: readInfoDict(doc),
    xmp: readXmp(doc),
    embedded_files: readEmbeddedFiles(doc),
    annotations: annotationCount,
    form_fields: formFields,
    has_acroform: acroForm !== undefined,
    has_open_action: openAction !== undefined,
    note: 'Names and sizes only: attachment bytes and XMP packet text stay out of the result unless they are plain text.',
  };
}

/** Colour arguments arrive either as 0–1 floats or 0–255 bytes depending on the operator. */
function colorToHex(args) {
  if (!args || args.length < 3) {
    return null;
  }
  const values = Array.from(args).slice(0, 3).map((value) => {
    const number = Number(value);
    return Math.max(0, Math.min(255, Math.round(number <= 1 ? number * 255 : number)));
  });
  if (values.some((value) => !Number.isFinite(value))) {
    return null;
  }
  return `#${values.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
}

function pathBounds(coords) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let index = 0; index + 1 < coords.length; index += 2) {
    const x = Number(coords[index]);
    const y = Number(coords[index + 1]);
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (!Number.isFinite(minX)) {
    return null;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

const toTop = (pageHeight, y, height) => pageHeight - (y + height);

/**
 * pdfjs already parses content streams, tracking the CTM and the colour state for
 * us, so paint order and geometry come from the same engine a browser would use.
 * Text runs are paired with showText operators by order; when the counts differ we
 * say so instead of guessing, because a wrong z-order claim is worse than none.
 */
function pathSubpaths(buffer) {
  // pdfjs 4 hands constructPath a flat buffer of "command, coords..." where the commands are
  // its own path ops: 0 move, 1 line, 2 cubic curve (6 coords), 3 quad curve (4), 4 close.
  // They are not OPS.*, so the numbers are decoded here and validated by exact consumption.
  const values = Array.from(buffer ?? []).map(Number);
  const subpaths = [];
  let current = null;
  let i = 0;
  const take = (count) => {
    if (i + count > values.length) {
      throw new Error('truncated path');
    }
    const point = [values[i], values[i + 1]];
    i += count;
    return point;
  };

  try {
    while (i < values.length) {
      const command = values[i++];
      if (command === 0) {
        current = [take(2)];
        subpaths.push(current);
      } else if (command === 1) {
        if (!current) {
          current = [];
          subpaths.push(current);
        }
        current.push(take(2));
      } else if (command === 2) {
        take(6);
        current.push([values[i - 2], values[i - 1]]);
      } else if (command === 3) {
        take(4);
        current.push([values[i - 2], values[i - 1]]);
      } else if (command === 4) {
        // The fill rule closes open subpaths; no point is stored.
      } else {
        return null;
      }
    }
  } catch {
    return null;
  }
  return subpaths.filter((points) => points.length >= 3);
}

function signedPolygonArea(points) {
  let area = 0;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    area += points[j][0] * points[i][1] - points[i][0] * points[j][1];
  }
  return area / 2;
}

function subpathsBox(subpaths) {
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const points of subpaths) {
    for (const [x, y] of points) {
      x1 = Math.min(x1, x);
      y1 = Math.min(y1, y);
      x2 = Math.max(x2, x);
      y2 = Math.max(y2, y);
    }
  }
  return Number.isFinite(x1) && x2 > x1 && y2 > y1 ? { x1, y1, x2, y2 } : null;
}

/**
 * Winding number of the path around a point. `f` and `B` fill by the nonzero rule, so two
 * contours wound the same way still cover the area between them; only opposite windings
 * carve a hole.
 */
function windingNumber(subpaths, point) {
  const [px, py] = point;
  let winding = 0;
  for (const points of subpaths) {
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [xi, yi] = points[i];
      const [xj, yj] = points[j];
      const side = (xj - xi) * (py - yi) - (px - xi) * (yj - yi);
      if (yi <= py && yj > py && side > 0) {
        winding += 1;
      } else if (yi > py && yj <= py && side < 0) {
        winding -= 1;
      }
    }
  }
  return winding;
}

/**
 * Is the point inside the painted area? `rule` follows the fill operator that produced the
 * shape: nonzero (`f`, `B`) or even-odd (`f*`, `B*`). Honouring it matters the other way
 * round too: a solid shape with an identically wound inner contour is fully painted under
 * nonzero and a hole under even-odd.
 */
function pointInSubpaths(subpaths, point, rule = 'evenodd') {
  if (rule === 'nonzero') {
    return windingNumber(subpaths, point) !== 0;
  }
  const [px, py] = point;
  let inside = false;
  for (const points of subpaths) {
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [xi, yi] = points[i];
      const [xj, yj] = points[j];
      if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
        inside = !inside;
      }
    }
  }
  return inside;
}

export const __geometry = {
  pathSubpaths,
  signedPolygonArea,
  subpathsBox,
  pointInSubpaths,
  windingNumber,
};

async function pageShapes(page, pageNumber) {
  const viewport = page.getViewport({ scale: 1 });
  const pageHeight = viewport.height;
  const pageWidth = viewport.width;
  const ops = await page.getOperatorList();
  const text = await page.getTextContent({ includeMarkedContent: false });
  const OPS = pdfjs.OPS;

  const paints = [];
  const ctmStack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let fillColor = null;
  let pending = null;

  // PDF operators concatenate onto the running matrix (CTM = CTM x M), so the newer
  // transform is applied to a point first; the inverse order put images off-page.
  const multiply = (m, n) => [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
  const apply = (m, point) => [
    m[0] * point[0] + m[2] * point[1] + m[4],
    m[1] * point[0] + m[3] * point[1] + m[5],
  ];

  const pushPathPaint = (opIndex) => {
    if (!pending) {
      return;
    }
    const subpaths = (pending.subpaths ?? []).map((points) => points.map((point) => apply(ctm, point)));
    const box = subpathsBox(subpaths);
    if (!box) {
      return;
    }
    // A frame or a ring paints only its border: the box says "whole plate" while the
    // paint says a few percent. Summing signed areas keeps holes out of the coverage.
    const painted = Math.abs(subpaths.reduce((sum, points) => sum + signedPolygonArea(points), 0));
    const boxArea = (box.x2 - box.x1) * (box.y2 - box.y1);
    paints.push({
      opIndex,
      kind: 'fill',
      color: fillColor,
      subpaths,
      box,
      fillRule: pending.fillRule ?? 'nonzero',
      fillRatio: boxArea > 0 ? Math.min(1, painted / boxArea) : 0,
    });
  };

  for (let index = 0; index < ops.fnArray.length; index += 1) {
    const fn = ops.fnArray[index];
    const args = ops.argsArray[index];
    if (fn === OPS.save) {
      ctmStack.push(ctm);
    } else if (fn === OPS.restore) {
      ctm = ctmStack.pop() ?? ctm;
    } else if (fn === OPS.transform) {
      ctm = multiply(ctm, args.slice(0, 6).map(Number));
    } else if (fn === OPS.setFillRGBColor) {
      fillColor = Array.isArray(args) && typeof args[0] === 'string' ? args[0] : colorToHex(args);
    } else if (fn === OPS.setFillGray) {
      const gray = Number(args?.[0] ?? 0);
      const value = Math.round(gray <= 1 ? gray * 255 : gray);
      fillColor = `#${value.toString(16).padStart(2, '0').repeat(3)}`;
    } else if (fn === OPS.setFillCMYKColor) {
      const [c, m, y, k] = Array.from(args ?? []).slice(0, 4).map(Number);
      const convert = (value) => Math.round(255 * (1 - value) * (1 - k));
      fillColor = `#${[convert(c), convert(m), convert(y)].map((value) => value.toString(16).padStart(2, '0')).join('')}`;
    } else if (fn === OPS.constructPath) {
      // pdfjs 4+ merged path construction and painting: args[0] holds the paint op(s),
      // args[1] the sub-op codes interleaved with coordinates.
      const paintOp = args?.[0];
      const paintOps = Array.isArray(paintOp) ? paintOp : [paintOp];
      const paintsPath = paintOps.includes(OPS.fill) || paintOps.includes(OPS.eoFill)
        || paintOps.includes(OPS.fillStroke) || paintOps.includes(OPS.eoFillStroke);
      // args[1] is a one-element array holding the path buffer (Float32Array or Array).
      const pathArg = args?.[1];
      const pathBuffer = Array.isArray(pathArg) ? pathArg[0] ?? pathArg : pathArg;
      pending = {
        subpaths: pathSubpaths(pathBuffer),
        fillRule: paintOps.includes(OPS.eoFill) || paintOps.includes(OPS.eoFillStroke)
          ? 'evenodd'
          : 'nonzero',
      };
      if (paintsPath) {
        pushPathPaint(index);
      }
      if (!paintsPath) {
        pending = null;
      }
    } else if (fn === OPS.fill || fn === OPS.eoFill || fn === OPS.fillStroke || fn === OPS.eoFillStroke) {
      pushPathPaint(index);
      pending = null;
    } else if (fn === OPS.stroke || fn === OPS.closeStroke) {
      pending = null;
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      const [x, y] = apply(ctm, [0, 0]);
      const [x2, y2] = apply(ctm, [1, 1]);
      paints.push({
        opIndex: index,
        kind: 'image',
        color: null,
        subpaths: [[[Math.min(x, x2), Math.min(y, y2)], [Math.max(x, x2), Math.min(y, y2)], [Math.max(x, x2), Math.max(y, y2)], [Math.min(x, x2), Math.max(y, y2)]]],
        box: { x1: Math.min(x, x2), y1: Math.min(y, y2), x2: Math.max(x, x2), y2: Math.max(y, y2) },
        fillRatio: 1,
      });
    }
  }

  const showTextOps = [];
  for (let index = 0; index < ops.fnArray.length; index += 1) {
    if (ops.fnArray[index] === OPS.showText || ops.fnArray[index] === OPS.showSpacedText) {
      const glyphs = Array.isArray(ops.argsArray[index]?.[0]) ? ops.argsArray[index][0].length : 0;
      showTextOps.push({ index, glyphs, start: 0, end: 0 });
    }
  }

  // pdfjs emits one showText per glyph run and splits a single drawText on spaces, so
  // counting text items against operators lies. Align them by character offsets: the
  // total glyph count has to equal the total text length, and then every glyph range
  // maps to exactly one operator range.
  const items = text.items.filter((item) => 'str' in item);
  const totalGlyphs = showTextOps.reduce((sum, op) => sum + op.glyphs, 0);
  const totalChars = items.reduce((sum, item) => sum + item.str.length, 0);
  let cursor = 0;
  const itemRanges = items.map((item) => {
    const start = cursor;
    cursor += item.str.length;
    return { start, end: cursor };
  });
  cursor = 0;
  for (const op of showTextOps) {
    op.start = cursor;
    cursor += op.glyphs;
    op.end = cursor;
  }
  const aligned = totalGlyphs > 0 && totalGlyphs === totalChars;
  const opForChar = (charIndex) => {
    if (!aligned) {
      return null;
    }
    const op = showTextOps.find((entry) => charIndex >= entry.start && charIndex < entry.end);
    return op ? op.index : null;
  };

  const covered = [];
  items.forEach((item, itemIndex) => {
    if (item.str.trim() === '') {
      return;
    }
    // item.width/height are already in the page's user space and paths stay in the same
    // frame (y up), so the run centre needs no flip.
    const [, b, , d, e, f] = item.transform;
    const width = Number(item.width) || 0;
    const height = Number(item.height) || Math.hypot(b, d) || 10;
    const center = [e + width / 2, f + height / 2];
    const range = itemRanges[itemIndex];
    const textStartOp = opForChar(range.start);
    const textEndOp = opForChar(Math.max(range.start, range.end - 1));
    if (textStartOp === null || textEndOp === null) {
      return;
    }
    for (const paint of paints) {
      if (paint.opIndex <= textEndOp) {
        continue;
      }
      const hits = paint.kind === 'image'
        ? center[0] >= paint.box.x1 && center[0] <= paint.box.x2 && center[1] >= paint.box.y1 && center[1] <= paint.box.y2
        : pointInSubpaths(paint.subpaths, center, paint.fillRule ?? 'nonzero');
      if (!hits) {
        continue;
      }
      // A frame or ring keeps most of its bounding box empty; text inside the hole is
      // readable, so only a shape that actually fills its box may claim a cover.
      if (paint.kind === 'fill' && paint.fillRatio < 0.5) {
        continue;
      }
      covered.push({
        text: item.str.length > 160 ? `${item.str.slice(0, 157)}…` : item.str,
        shape: paint.opIndex,
        kind: paint.kind,
        color: paint.color,
        drawn_after_text: true,
      });
      break;
    }
  });

  return {
    page: pageNumber,
    shapes: paints.slice(0, 200).map((paint) => ({
      index: paint.opIndex,
      kind: paint.kind,
      color: paint.color,
      x: Number(Math.max(0, paint.box.x1 / pageWidth).toFixed(4)),
      y: Number(Math.max(0, toTop(pageHeight, paint.box.y1, paint.box.y2 - paint.box.y1) / pageHeight).toFixed(4)),
      width: Number(Math.max(0, (paint.box.x2 - paint.box.x1) / pageWidth).toFixed(4)),
      height: Number(Math.max(0, (paint.box.y2 - paint.box.y1) / pageHeight).toFixed(4)),
      fill_ratio: Number(paint.fillRatio.toFixed(3)),
      fill_rule: paint.fillRule ?? 'nonzero',
      frame: paint.fillRatio < 0.5,
    })),
    hidden_text_candidates: covered,
    z_order: aligned ? 'known' : 'approximate',
    ...(aligned ? {} : { z_order_note: 'The glyph counts of the text runs did not add up to the characters the reader extracted, so candidates are omitted rather than guessed.' }),
  };
}

export async function pdfShapes({ path, pages, max_shapes = 200 }) {
  const abs = requireFile(path);
  const data = new Uint8Array(await readFile(abs));
  const task = pdfjs.getDocument({
    data,
    disableWorker: true,
    standardFontDataUrl: STANDARD_FONTS,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: pdfjs.VerbosityLevel?.ERRORS ?? 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (error) {
    if (error?.name === 'PasswordException') {
      throw new Error('The PDF is password-protected; pdf_shapes needs the password to read its content.');
    }
    throw error;
  }
  const wanted = [];
  for (let page = 1; page <= doc.numPages; page += 1) {
    if (!pages || pages.includes(page)) {
      wanted.push(page);
    }
  }

  const result = [];
  let totalShapes = 0;
  let totalCovered = 0;
  for (const pageNumber of wanted) {
    const page = await doc.getPage(pageNumber);
    const info = await pageShapes(page, pageNumber);
    totalShapes += info.shapes.length;
    totalCovered += info.hidden_text_candidates.length;
    result.push({
      page: info.page,
      z_order: info.z_order,
      ...(info.z_order_note ? { z_order_note: info.z_order_note } : {}),
      shapes: info.shapes.slice(0, Math.max(1, max_shapes)),
      hidden_text_candidates: info.hidden_text_candidates,
    });
    page.cleanup();
    if (totalShapes > 5000) {
      break;
    }
  }
  try {
    if (typeof doc.destroy === 'function') await doc.destroy();
    else if (doc.loadingTask?.destroy) await doc.loadingTask.destroy();
  } catch {
    /* teardown is best-effort */
  }

  return {
    ok: true,
    path: abs,
    pages: result.length,
    shapes_total: totalShapes,
    hidden_text_total: totalCovered,
    approximate_pages: result.filter((page) => page.z_order === 'approximate').map((page) => page.page),
    coordinates: 'normalised 0–1, origin top-left, same space the Studio canvas uses',
    note: 'A candidate is a later fill or image whose actually painted area (frames excluded) contains the centre of a text run, with the operator order recovered. z_order=approximate means the reader could not pair text ops one-to-one, so that page reports no candidates instead of guessing.',
    result,
  };
}
