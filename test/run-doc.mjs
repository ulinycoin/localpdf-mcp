/**
 * Drive the MCP server over stdio with one tool call, from the CLI.
 * Usage: node test/run-doc.mjs pdf_inspect '{"path":"/abs/file.pdf"}'
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const [tool, jsonArgs] = process.argv.slice(2);
if (!tool) {
  console.error('usage: node test/run-doc.mjs <tool> [json-args]');
  process.exit(2);
}
const args = jsonArgs ? JSON.parse(jsonArgs) : {};

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [new URL('../src/server.mjs', import.meta.url).pathname],
  env: { ...process.env, NODE_OPTIONS: '--import ./test/deny-net.mjs' },
  stderr: 'inherit',
});
const client = new Client({ name: 'cli-driver', version: '1.0.0' }, { capabilities: {} });
await client.connect(transport);
const t0 = Date.now();
const res = await client.callTool({ name: tool, arguments: args });
console.log(res.content?.[0]?.text ?? JSON.stringify(res));
console.error(`[${tool}] ${Date.now() - t0}ms`);
await client.close();
