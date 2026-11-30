import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const file = join(tmpdir(), `localpdf-mcp-usage-${process.pid}.jsonl`);
process.env.LOCALPDF_MCP_USAGE_FILE = file;
rmSync(file, { force: true });

const { formatUsageSummary, readUsageSummary, recordUsage } = await import('../src/usage.mjs');

recordUsage('pdf_inspect', 'ok', '9.9.9');
recordUsage('pdf_ocr', 'error', '9.9.9');
recordUsage('pdf_inspect', 'ok', '9.9.9');

const summary = readUsageSummary();
assert.equal(summary.total, 3);
assert.equal(summary.ok, 2);
assert.equal(summary.error, 1);
assert.deepEqual(summary.tools, { pdf_inspect: 2, pdf_ocr: 1 });
assert.ok(summary.first && summary.last);

const lines = readFileSync(file, 'utf8').trim().split('\n');
assert.equal(lines.length, 3);
for (const line of lines) {
  const entry = JSON.parse(line);
  assert.deepEqual(Object.keys(entry).sort(), ['outcome', 'tool', 'ts', 'version']);
  assert.equal(JSON.stringify(entry).includes(tmpdir()), false);
  assert.equal(JSON.stringify(entry).includes('/'), false, 'usage entries must not contain paths');
}

const printed = formatUsageSummary();
assert.match(printed, /3 calls \(2 ok, 1 errors\)/);
assert.match(printed, /pdf_inspect: 2/);
assert.match(printed, /ever sent anywhere/);

const cli = spawnSync(process.execPath, ['src/server.mjs', 'usage'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, LOCALPDF_MCP_USAGE_FILE: file },
  encoding: 'utf8',
});
assert.equal(cli.status, 0, cli.stderr);
assert.match(cli.stdout, /3 calls \(2 ok, 1 errors\)/);
assert.match(cli.stdout, /local only/);
assert.equal(cli.stderr.includes('[localpdf-mcp]'), false, 'usage command must not start the MCP server');

rmSync(file, { force: true });
console.log('usage: ok (3 recorded calls, aggregate printed, no paths in entries)');
