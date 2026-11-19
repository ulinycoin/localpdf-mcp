import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * All intermediate files (OCR PNGs, extracted text dumps) live here.
 * Deliberately NOT ~/Desktop or ~/Documents: those two can be synced to
 * iCloud Drive ("Desktop & Documents Folders"), which is a real data leak
 * that needs no network call from this process.
 */
export const WORKDIR = process.env.LOCALPDF_MCP_WORKDIR || join(homedir(), '.localpdf-mcp', 'tmp');

export function ensureWorkdir() {
  mkdirSync(WORKDIR, { recursive: true, mode: 0o700 });
  return WORKDIR;
}

/** Remove workdir entries older than maxAgeMs (default 1h). */
export function pruneWorkdir(maxAgeMs = 60 * 60 * 1000) {
  let removed = 0;
  try {
    const now = Date.now();
    for (const name of readdirSync(WORKDIR)) {
      const p = join(WORKDIR, name);
      try {
        if (now - statSync(p).mtimeMs > maxAgeMs) {
          rmSync(p, { recursive: true, force: true });
          removed++;
        }
      } catch {}
    }
  } catch {}
  return removed;
}

export function workPath(name) {
  ensureWorkdir();
  return join(WORKDIR, name);
}

/** Refuse to write over the input file — an agent typo must not eat the source PDF. */
export function assertNotSameFile(inputPath, outputPath) {
  const a = resolve(inputPath);
  const b = resolve(outputPath);
  if (a === b) {
    throw new Error('output path must differ from input path (input is never overwritten)');
  }
}

import { existsSync } from 'node:fs';
export function requireFile(p) {
  const abs = resolve(p);
  if (!existsSync(abs)) throw new Error(`file not found: ${abs}`);
  const st = statSync(abs);
  if (!st.isFile()) throw new Error(`not a file: ${abs}`);
  if (st.size === 0) throw new Error(`empty file: ${abs}`);
  return abs;
}
