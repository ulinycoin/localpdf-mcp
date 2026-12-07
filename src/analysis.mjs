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
  let pendingPath = null;
  let opIndex = 0;

  // Page operators concatenate onto the running matrix (CTM = CTM x M), so the
  // newer transform must be applied to a point first. The inverse order here
  // turned a 30/300 translate+scale into 9000/9000 and put every image off-page.
  const multiply = (m, n) => [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
  const apply = (m, point) => [m[0] * point[0] + m[2] * point[1] + m[4], m[1] * point[0] + m[3] * point[1] + m[5]];

  for (let index = 0; index < ops.fnArray.length; index += 1) {
    const fn = ops.fnArray[index];
    const args = ops.argsArray[index];
    opIndex = index;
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
      const value = Math.round((gray <= 1 ? gray * 255 : gray));
      fillColor = `#${value.toString(16).padStart(2, '0').repeat(3)}`;
    } else if (fn === OPS.setFillCMYKColor) {
      const [c, m, y, k] = Array.from(args ?? []).slice(0, 4).map(Number);
      const conv = (v) => Math.round(255 * (1 - v) * (1 - k));
      fillColor = `#${[conv(c), conv(m), conv(y)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
    } else if (fn === OPS.constructPath) {
      // pdfjs 4+ merged path construction and painting into one op: args[0] lists
      // the sub-ops (moveTo/lineTo/closePath + fill/stroke flags), args[1] the points.
      const paintOp = args?.[0];
      const subOps = Array.isArray(paintOp) ? paintOp : [paintOp];
      const paintsPath = subOps.includes(OPS.fill) || subOps.includes(OPS.eoFill) || subOps.includes(OPS.fillStroke) || subOps.includes(OPS.eoFillStroke);
      const box = args?.[2];
      pendingPath = box && (Array.isArray(box) || ArrayBuffer.isView(box))
        ? { x: Number(box[0]), y: Number(box[1]), width: Number(box[2]) - Number(box[0]), height: Number(box[3]) - Number(box[1]) }
        : pathBounds(Array.from(args?.[1] ?? []).map(Number));
      if (pendingPath && paintsPath) {
        const [x, y] = apply(ctm, [pendingPath.x, pendingPath.y]);
        const [x2, y2] = apply(ctm, [pendingPath.x + pendingPath.width, pendingPath.y + pendingPath.height]);
        paints.push({
          opIndex,
          kind: 'fill',
          color: fillColor,
          rect: {
            xRatio: Math.min(x, x2) / pageWidth,
            yRatio: toTop(pageHeight, Math.min(y, y2), Math.abs(y2 - y)) / pageHeight,
            widthRatio: Math.abs(x2 - x) / pageWidth,
            heightRatio: Math.abs(y2 - y) / pageHeight,
          },
        });
      }
    } else if (fn === OPS.fill || fn === OPS.fillStroke || fn === OPS.eoFill || fn === OPS.eoFillStroke) {
      if (pendingPath) {
        const [x, y] = apply(ctm, [pendingPath.x, pendingPath.y]);
        const [x2, y2] = apply(ctm, [pendingPath.x + pendingPath.width, pendingPath.y + pendingPath.height]);
        paints.push({
          opIndex,
          kind: 'fill',
          color: fillColor,
          rect: {
            xRatio: Math.min(x, x2) / pageWidth,
            yRatio: toTop(pageHeight, Math.min(y, y2), Math.abs(y2 - y)) / pageHeight,
            widthRatio: Math.abs(x2 - x) / pageWidth,
            heightRatio: Math.abs(y2 - y) / pageHeight,
          },
        });
      }
      pendingPath = null;
    } else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) {
      const [x, y] = apply(ctm, [0, 0]);
      const [x2, y2] = apply(ctm, [1, 1]);
      paints.push({
        opIndex,
        kind: 'image',
        color: null,
        rect: {
          xRatio: Math.min(x, x2) / pageWidth,
          yRatio: toTop(pageHeight, Math.min(y, y2), Math.abs(y2 - y)) / pageHeight,
          widthRatio: Math.abs(x2 - x) / pageWidth,
          heightRatio: Math.abs(y2 - y) / pageHeight,
        },
      });
    } else if (fn === OPS.showText || fn === OPS.showSpacedText) {
      pendingPath = pendingPath ?? null;
    }
  }

  const showTextOps = [];
  for (let index = 0; index < ops.fnArray.length; index += 1) {
    if (ops.fnArray[index] === OPS.showText || ops.fnArray[index] === OPS.showSpacedText) {
      showTextOps.push(index);
    }
  }

  const items = text.items.filter((item) => 'str' in item && item.str.trim() !== '');
  const orderKnown = items.length === showTextOps.length;
  const covered = [];
  items.forEach((item, itemIndex) => {
    // item.width/height are already in the page's user space, so the box is
    // [e, f] .. [e + width, f + height]; rotated runs are approximated by their
    // axis-aligned box, which is honest enough for "is a cover on top of this".
    const [, b, , d, e, f] = item.transform;
    const width = Number(item.width) || 0;
    const height = Number(item.height) || Math.hypot(b, d) || 10;
    const centerX = (e + width / 2);
    const centerY = pageHeight - (f + height / 2);
    const textOpIndex = orderKnown ? showTextOps[itemIndex] : null;
    for (const paint of paints) {
      const { xRatio, yRatio, widthRatio, heightRatio } = paint.rect;
      const insideX = centerX / pageWidth >= xRatio && centerX / pageWidth <= xRatio + widthRatio;
      const insideY = centerY / pageHeight >= yRatio && centerY / pageHeight <= yRatio + heightRatio;
      if (!insideX || !insideY) {
        continue;
      }
      const drawnLater = textOpIndex === null ? null : paint.opIndex > textOpIndex;
      if (drawnLater === false) {
        continue;
      }
      covered.push({
        text: item.str.length > 160 ? `${item.str.slice(0, 157)}…` : item.str,
        shape: paint.opIndex,
        kind: paint.kind,
        color: paint.color,
        drawn_after_text: drawnLater,
      });
      break;
    }
  });

  return {
    page: pageNumber,
    shapes: paints.map((paint) => ({
      index: paint.opIndex,
      kind: paint.kind,
      color: paint.color,
      x: Number(paint.rect.xRatio.toFixed(4)),
      y: Number(paint.rect.yRatio.toFixed(4)),
      width: Number(paint.rect.widthRatio.toFixed(4)),
      height: Number(paint.rect.heightRatio.toFixed(4)),
    })),
    hidden_text_candidates: covered,
    z_order: orderKnown ? 'known' : 'approximate',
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
  const doc = await task.promise;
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
    coordinates: 'normalised 0–1, origin top-left, same space the Studio canvas uses',
    note: 'A shape is a later fill or image whose area contains the centre of a text run. z_order=known means the visible text operator order was recoverable; approximate means the counts did not line up, so verify the page before claiming a leak.',
    result,
  };
}
