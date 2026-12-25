// Bounded diagnostic trace log. python/trace_log.py writes the same file with the same rules; keep them in step.
// Errors and diagnostics are recorded as they are. Recognised, translated and pasted text is left out unless
// the BICAPTION_TRACE_CONTENT environment variable is 1. That is decided where each message is built, never by
// filtering lines here.
// Writing never throws and never waits: tracing must not disturb the live pipeline.
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname } from 'node:path';

export const TRACE_MAX_BYTES = 10 * 1024 * 1024;
export const TRACE_KEEP_FILES = 3;
const TRACE_MAX_ENTRY_BYTES = 64 * 1024;
const TRACE_LINE_CHARS = 500;
const TRACE_CONTENT_LINE_CHARS = 4000;
const STALE_LOCK_MS = 10_000;
// path -> size at the last stat, and bytes this process has written since
const sizes = new Map<string, { seen: number; added: number }>();

export function traceContentEnabled(): boolean {
  return process.env.BICAPTION_TRACE_CONTENT === '1';
}

/** The text itself in content-debug mode, otherwise only its length. */
export function privateText(text: string): string {
  return traceContentEnabled() ? JSON.stringify(text) : `<${text.length} chars>`;
}

function splitName(path: string) {
  const extension = extname(path);
  return { stem: path.slice(0, path.length - extension.length), extension: extension || '.log' };
}

export function rotatedPath(path: string, index: number): string {
  const { stem, extension } = splitName(path);
  return `${stem}.${index}${extension}`;
}

function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** An oversized file from before rotation is set aside once and never deleted automatically. */
function keepAsLegacy(path: string) {
  const { stem, extension } = splitName(path);
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  let target = `${stem}.legacy-${stamp}${extension}`;
  for (let counter = 2; existsSync(target); counter += 1) {
    target = `${stem}.legacy-${stamp}-${counter}${extension}`;
  }
  renameSync(path, target);
}

function rotate(path: string, keep: number) {
  // Move the live file aside first, so others start a new one at once while the older files are shifted.
  // A file left aside by a crash is filed by the next rotation.
  const aside = `${path}.rotating`;
  if (!existsSync(aside)) {
    renameSync(path, aside);
  }
  for (let index = keep; index > 1; index -= 1) {
    const source = rotatedPath(path, index - 1);
    if (existsSync(source)) {
      renameSync(source, rotatedPath(path, index));
    }
  }
  renameSync(aside, rotatedPath(path, 1));
}

function makeRoom(path: string, incoming: number, maxBytes: number, keep: number) {
  // Rotate a little early: other processes add lines this one has not counted yet. Each of them re-reads the size
  // after writing maxBytes / 80, so three writers stay within the margin.
  const full = maxBytes - Math.floor(maxBytes / 20);
  const state = sizes.get(path);
  if (state) {
    if (state.added + incoming <= maxBytes / 80 && state.seen + state.added + incoming <= full) {
      state.added += incoming;
      return;
    }
    const size = sizeOf(path);
    if (size + incoming <= full) {
      sizes.set(path, { seen: size, added: incoming });
      return;
    }
  }
  const lock = `${path}.lock`;
  try {
    closeSync(openSync(lock, 'wx'));
  } catch {
    // Someone else is rotating: skip it, never wait. A lock left by a crash expires.
    if (Math.abs(Date.now() - statSync(lock).mtimeMs) > STALE_LOCK_MS) {
      unlinkSync(lock);
    }
    return;
  }
  try {
    const marker = `${path}.rotation-v1`;
    const size = sizeOf(path);
    // This writer never leaves a file far over the limit, so such a file predates rotation.
    if (size > maxBytes && (!existsSync(marker) || size > 2 * maxBytes)) {
      keepAsLegacy(path);
    } else if (size > 0 && size + incoming > full) {
      rotate(path, keep);
    }
    if (!existsSync(marker)) {
      writeFileSync(marker, '');
    }
    sizes.set(path, { seen: sizeOf(path), added: incoming });
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      // Already removed as stale.
    }
  }
}

function clip(line: string): string {
  const limit = traceContentEnabled() ? TRACE_CONTENT_LINE_CHARS : TRACE_LINE_CHARS;
  if (line.length <= limit) {
    return line;
  }
  return line.split('\n').map((part) => (part.length <= limit ? part : `${part.slice(0, limit)}...`)).join('\n');
}

export function appendTrace(path: string, line: string, maxBytes = TRACE_MAX_BYTES, keep = TRACE_KEEP_FILES) {
  try {
    const limit = Math.min(TRACE_MAX_ENTRY_BYTES, maxBytes);
    let data = Buffer.from(clip(line), 'utf-8');
    if (data.length >= limit) {
      data = data.subarray(0, limit - 1);
    }
    const output = Buffer.concat([data, Buffer.from('\n')]);
    try {
      makeRoom(path, output.length, maxBytes, keep);
    } catch {
      // A failed rotation must not lose the line.
    }
    try {
      appendFileSync(path, output);
    } catch {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, output);
    }
  } catch {
    // Ignore trace write failures.
  }
}
