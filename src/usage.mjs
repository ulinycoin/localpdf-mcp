import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * A local-only usage count: tool name, outcome and version, one JSON line per
 * call. It is never sent anywhere — there is no network code in this package.
 * The user can print the aggregate with `localpdf-mcp usage` and share it by
 * hand if they want to. Deliberately no arguments, paths, sizes or durations:
 * a counter must not become a document log.
 */
export const USAGE_FILE =
  process.env.LOCALPDF_MCP_USAGE_FILE || join(homedir(), '.localpdf-mcp', 'usage.jsonl');

/** Never throws: a failed counter write must not break a PDF tool. */
export function recordUsage(tool, outcome, version) {
  try {
    mkdirSync(dirname(USAGE_FILE), { recursive: true, mode: 0o700 });
    appendFileSync(
      USAGE_FILE,
      JSON.stringify({ ts: new Date().toISOString(), tool, outcome, version }) + '\n',
      { mode: 0o600 },
    );
  } catch {}
}

export function readUsageSummary(file = USAGE_FILE) {
  const summary = {
    file,
    total: 0,
    ok: 0,
    error: 0,
    first: null,
    last: null,
    tools: {},
  };
  let lines;
  try {
    lines = readFileSync(file, 'utf8').split('\n');
  } catch {
    return summary;
  }
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof entry?.tool !== 'string' || typeof entry?.outcome !== 'string') continue;
    summary.total += 1;
    if (entry.outcome === 'ok') summary.ok += 1;
    else summary.error += 1;
    summary.tools[entry.tool] = (summary.tools[entry.tool] || 0) + 1;
    if (typeof entry.ts === 'string') {
      if (!summary.first || entry.ts < summary.first) summary.first = entry.ts;
      if (!summary.last || entry.ts > summary.last) summary.last = entry.ts;
    }
  }
  return summary;
}

export function formatUsageSummary(file = USAGE_FILE) {
  const s = readUsageSummary(file);
  if (s.total === 0) {
    return [
      'localpdf-mcp usage: no calls recorded yet.',
      `File: ${s.file}`,
      'This counter is local only and is never sent anywhere.',
    ].join('\n');
  }
  const lines = [
    `localpdf-mcp usage: ${s.total} calls (${s.ok} ok, ${s.error} errors)`,
    `First: ${s.first || 'unknown'}`,
    `Last:  ${s.last || 'unknown'}`,
    '',
    'By tool:',
    ...Object.entries(s.tools)
      .sort((a, b) => b[1] - a[1])
      .map(([tool, count]) => `  ${tool}: ${count}`),
    '',
    `File: ${s.file}`,
    'This counter is local only: tool name, outcome and version. No paths, file names,',
    'document contents or arguments are recorded, and nothing is ever sent anywhere.',
  ];
  return lines.join('\n');
}
