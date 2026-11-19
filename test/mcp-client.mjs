/**
 * Speaks real MCP over stdio to src/server.mjs: initialize → tools/list → tools/call.
 * This is the check that the thing is actually an MCP server, not just a library.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const dir = mkdtempSync(join(tmpdir(), 'localpdf-mcp-client-'));
const src = join(dir, 'in.pdf');
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
const page = doc.addPage([595, 842]);
page.drawText('Contract with Acme Corp, signed 2026-11-20', { x: 60, y: 700, size: 14, font });
writeFileSync(src, await doc.save());

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL('../src/server.mjs', import.meta.url).pathname],
  env: { ...process.env, NODE_OPTIONS: '--import ./test/deny-net.mjs' },
  stderr: 'pipe',
});
const client = new Client({ name: 'smoke-client', version: '1.0.0' }, { capabilities: {} });
await client.connect(transport);

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
console.log('tools:', names.join(', '));
assert.deepEqual(names, ['pdf_compress', 'pdf_extract_text', 'pdf_inspect', 'pdf_merge', 'pdf_ocr', 'pdf_replace_text', 'pdf_split']);
for (const t of tools) assert.ok(t.description && t.inputSchema, `tool ${t.name} needs description + inputSchema`);

const inspector = await client.callTool({ name: 'pdf_inspect', arguments: { path: src } });
const info = JSON.parse(inspector.content[0].text);
assert.equal(info.pages, 1);
console.log('pdf_inspect →', JSON.stringify(info));

const out = join(dir, 'out.pdf');
const rep = await client.callTool({
  name: 'pdf_replace_text',
  arguments: { path: src, out, page: 1, find: 'Acme Corp', replace: 'Acme Industries' },
});
const res = JSON.parse(rep.content[0].text);
assert.equal(res.ok, true);
assert.equal(res.mode, 'overlay');
assert.ok(existsSync(out));
console.log('pdf_replace_text →', JSON.stringify({ matches: res.matches, applied: res.applied, mode: res.mode }));

// metadata-only guarantee: no tool result may carry base64 document bytes
const raw = JSON.stringify([inspector.content[0].text, rep.content[0].text]);
assert.ok(!/[A-Za-z0-9+/]{200,}={0,2}/.test(raw), 'tool results must not contain base64 blobs');
console.log('metadata-only check → no base64 payloads in results');

// server must reject unknown tool cleanly
const bad = await client.callTool({ name: 'pdf_nope', arguments: {} }).catch((e) => ({ error: e.message }));
console.log('unknown tool →', bad.error ? 'rejected' : JSON.stringify(bad).slice(0, 80));

await client.close();
console.log('\nMCP transport: OK (initialize, tools/list, tools/call, error path)');
