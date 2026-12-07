#!/usr/bin/env node
/**
 * localpdf-mcp — local, offline PDF engine exposed as an MCP server.
 *
 * Design rules (enforced by test/deny-net.mjs):
 *  - no network calls at all: no telemetry, no CDN, no "phone home"; a local
 *    usage count (tool, outcome, version) stays in ~/.localpdf-mcp/usage.jsonl;
 *  - tool results carry paths, sizes, hashes and counts — never document bytes
 *    and (by default) never document text, so nothing lands in the model context;
 *  - nothing is written to ~/Desktop or ~/Documents (iCloud sync leak);
 *  - the input PDF is never overwritten.
 */
import './require-node.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { readFileSync } from 'node:fs';

import { inspect, merge, split, compress, extractText, replaceText, ocr } from './engine.mjs';
import { pdfMeta, pdfShapes } from './analysis.mjs';
import { WORKDIR, pruneWorkdir } from './workdir.mjs';
import { formatUsageSummary, recordUsage } from './usage.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const log = (...a) => console.error('[localpdf-mcp]', ...a);

if (process.argv[2] === 'usage') {
  console.log(formatUsageSummary());
  process.exit(0);
}

const server = new McpServer(
  { name: 'localpdf-mcp', version: VERSION },
  {
    instructions: [
      'Local PDF engine. Files never leave this machine and this server makes no network requests.',
      'Every tool takes absolute file paths and returns metadata (paths, sizes, sha256, counts), not document content.',
      'Page numbers are 1-based. The input file is never modified; always pass a different `out` path.',
      `Scratch files live in ${WORKDIR}.`,
      // The canonical boundary, so a model quoting this server repeats the scope instead of
      // inventing "100% private": the engine and the files are local, the agent is not.
      'Scope you must repeat accurately: the PDF is opened, processed, and exported on this machine and is not uploaded; hosting, analytics, billing and license validation belong to the website, not to this tool. Whatever the agent itself reads still goes to its model provider.',
    ].join(' '),
  },
);

const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });

async function run(tool, fn, args) {
  try {
    const result = await fn(args);
    recordUsage(tool, 'ok', VERSION);
    return text(result);
  } catch (err) {
    recordUsage(tool, 'error', VERSION);
    log('tool error:', err?.message);
    return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message ?? String(err) }) }], isError: true };
  }
}

const pageList = z
  .array(z.number().int().min(1))
  .optional()
  .describe('1-based page numbers. Omit for all pages.');

server.registerTool(
  'pdf_inspect',
  {
    title: 'Inspect PDF',
    description: 'Read a PDF header: page count, byte size, encryption flag, producer, sha256. No content is returned.',
    inputSchema: { path: z.string().describe('absolute path to the PDF') },
  },
  (args) => run('pdf_inspect', inspect, args),
);

server.registerTool(
  'pdf_meta',
  {
    title: 'Full metadata and attachments',
    description:
      'Read the whole metadata picture: header version, info dictionary as written, XMP packet presence/size, embedded file names and sizes, annotations, form fields, open actions, incremental-update count. Read-only; attachments are listed, not extracted.',
    inputSchema: { path: z.string().describe('absolute path to the PDF') },
  },
  (args) => run('pdf_meta', pdfMeta, args),
);

server.registerTool(
  'pdf_shapes',
  {
    title: 'Shapes and hidden-text candidates',
    description:
      'Walk a page in paint order and report filled shapes and images with normalised rectangles, plus text runs whose centre sits under a shape drawn later. This is how "black box redaction" leaks are found. Coordinates are 0–1 with a top-left origin. When the text-operator order cannot be recovered the page is marked approximate instead of claiming a leak.',
    inputSchema: {
      path: z.string(),
      pages: pageList,
      max_shapes: z.number().int().min(1).max(2000).optional().describe('per-page shape cap (default 200)'),
    },
  },
  (args) => run('pdf_shapes', pdfShapes, args),
);

server.registerTool(
  'pdf_merge',
  {
    title: 'Merge PDFs',
    description: 'Concatenate two or more PDFs into a new file, in the given order.',
    inputSchema: {
      paths: z.array(z.string()).min(2).describe('absolute paths, in order'),
      out: z.string().describe('output path; must differ from every input'),
    },
  },
  (args) => run('pdf_merge', merge, args),
);

server.registerTool(
  'pdf_split',
  {
    title: 'Split / extract pages',
    description: 'Write each requested page of a PDF into its own file inside out_dir.',
    inputSchema: {
      path: z.string(),
      pages: pageList,
      out_dir: z.string().optional().describe('directory for the page files (default: scratch dir)'),
    },
  },
  (args) => run('pdf_split', split, args),
);

server.registerTool(
  'pdf_compress',
  {
    title: 'Compress PDF',
    description:
      'Structural resave with object streams. No image recompression: text-only PDFs may barely shrink, already-optimised ones may grow. Reports before/after sizes honestly.',
    inputSchema: {
      path: z.string(),
      out: z.string().optional(),
      use_object_streams: z.boolean().optional(),
    },
  },
  (args) => run('pdf_compress', compress, args),
);

server.registerTool(
  'pdf_extract_text',
  {
    title: 'Extract text',
    description:
      'Extract the text layer to a .txt file and return per-page character counts. The text is NOT returned by default — set inline=true only if the caller really needs the content in its context (it then lands in the model provider logs).',
    inputSchema: {
      path: z.string(),
      pages: pageList,
      out: z.string().optional().describe('output .txt path'),
      inline: z.boolean().optional().describe('also return the text in the tool result (opt-in)'),
    },
  },
  (args) => run('pdf_extract_text', extractText, args),
);

server.registerTool(
  'pdf_replace_text',
  {
    title: 'Replace text (overlay)',
    description:
      'Find a string on a page and draw a white patch with the replacement on top. IMPORTANT: this is an overlay, not a true content-stream edit — the original text layer stays, so copy-paste still returns the old string. Font is substituted with Helvetica (Latin-1 only). Use it for cosmetic fixes, not for redaction.',
    inputSchema: {
      path: z.string(),
      out: z.string().optional(),
      page: z.number().int().min(1).optional().describe('limit to one page'),
      find: z.string().describe('exact substring as it appears in a single text item'),
      replace: z.string(),
      all: z.boolean().optional().describe('replace every match (default: first only)'),
    },
  },
  (args) => run('pdf_replace_text', replaceText, args),
);

server.registerTool(
  'pdf_ocr',
  {
    title: 'OCR (offline)',
    description:
      'Add an invisible text layer to a scanned PDF using tesseract with locally installed traineddata. Done for: eng, rus. Recognised text is not returned, only counts and confidence.',
    inputSchema: {
      path: z.string(),
      out: z.string().optional(),
      pages: pageList,
      langs: z.array(z.enum(['eng', 'rus'])).optional(),
      scale: z.number().min(1).max(4).optional().describe('render scale before OCR, default 2'),
    },
  },
  (args) => run('pdf_ocr', ocr, args),
);

const transport = new StdioServerTransport();
await server.connect(transport);
log(`v${VERSION} ready · workdir ${WORKDIR} · pruned ${pruneWorkdir()} stale file(s)`);
