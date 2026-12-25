import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendTrace, privateText, TRACE_KEEP_FILES, TRACE_MAX_BYTES } from '../electron/trace-log.js';

const SECRET = 'PURPLE-ELEPHANT-機密內容';

function withTempDir(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'bicaption-trace-'));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function withContentFlag(value: string | undefined, run: () => void) {
  const previous = process.env.BICAPTION_TRACE_CONTENT;
  if (value === undefined) delete process.env.BICAPTION_TRACE_CONTENT;
  else process.env.BICAPTION_TRACE_CONTENT = value;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.BICAPTION_TRACE_CONTENT;
    else process.env.BICAPTION_TRACE_CONTENT = previous;
  }
}

const totalSize = (dir: string) => readdirSync(dir).reduce((sum, name) => sum + statSync(join(dir, name)).size, 0);

test('the trace log rotates and its total size stays bounded', () => {
  withTempDir((dir) => {
    const path = join(dir, 'dictation-trace.log');
    for (let index = 0; index < 500; index += 1) {
      appendTrace(path, `${index} ${'x'.repeat(90)}`, 1000, 3);
    }
    assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.log')).sort(), [
      'dictation-trace.1.log', 'dictation-trace.2.log', 'dictation-trace.3.log', 'dictation-trace.log',
    ]);
    assert.ok(totalSize(dir) <= 1000 * 4, String(totalSize(dir)));
    assert.match(readFileSync(path, 'utf-8'), /499 x/);
    assert.equal(TRACE_MAX_BYTES, 10 * 1024 * 1024);
    assert.equal(TRACE_KEEP_FILES, 3);
  });
});

test('a single oversized line cannot break the bound', () => {
  withTempDir((dir) => {
    const path = join(dir, 'dictation-trace.log');
    appendTrace(path, '字'.repeat(5000), 1000, 3);
    assert.ok(statSync(path).size <= 1003);
  });
});

test('window titles are recorded only with the content switch', () => {
  withContentFlag(undefined, () => assert.equal(privateText(SECRET), `<${SECRET.length} chars>`));
  withContentFlag('1', () => assert.equal(privateText(SECRET), JSON.stringify(SECRET)));
});

test('a traceback from a child process stays readable in full, long lines are cut at 500 characters', () => {
  const stderr = spawnSync('python3', ['-c', 'def decode():\n    raise ValueError("model file is truncated")\ndecode()'], { encoding: 'utf-8' }).stderr;
  assert.match(stderr, /Traceback/);
  withTempDir((dir) => {
    const path = join(dir, 'dictation-trace.log');
    withContentFlag(undefined, () => {
      // The same formatting electron/sidecar.ts applies to each stderr line.
      for (const line of stderr.split('\n').filter((entry) => entry.trim())) appendTrace(path, `stderr ${line.trimEnd()}`);
      appendTrace(path, `stderr ${'e'.repeat(900)}`);
    });
    const written = readFileSync(path, 'utf-8');
    for (const line of stderr.split('\n').filter((entry) => entry.trim())) assert.ok(written.includes(`stderr ${line}`), line);
    assert.match(written, /ValueError: model file is truncated/);
    assert.ok(written.split('\n').every((line) => line.length <= 503));
    const source = readFileSync(new URL('../electron/sidecar.ts', import.meta.url), 'utf-8');
    assert.match(source, /traceSidecar\(`stderr \$\{line\.trimEnd\(\)\}`\)/);
    assert.match(source, /message=\$\{JSON\.stringify\(event\.message\)\}/);
  });
});

test('an oversized log from before rotation is renamed once and never deleted', () => {
  withTempDir((dir) => {
    const path = join(dir, 'dictation-trace.log');
    const old = 'o'.repeat(5000);
    writeFileSync(path, old);
    for (let index = 0; index < 500; index += 1) {
      appendTrace(path, 'y'.repeat(90), 1000, 3);
    }
    const legacy = readdirSync(dir).filter((name) => name.includes('.legacy-'));
    assert.equal(legacy.length, 1);
    assert.match(legacy[0]!, /^dictation-trace\.legacy-\d{8}\.log$/);
    assert.equal(readFileSync(join(dir, legacy[0]!), 'utf-8'), old);
    assert.ok(!existsSync(`${path}.lock`));
  });
});

test('a held rotation lock is skipped without waiting, and a lock left by a crash expires', () => {
  withTempDir((dir) => {
    const path = join(dir, 'dictation-trace.log');
    for (let index = 0; index < 8; index += 1) appendTrace(path, 'a'.repeat(90), 1000, 3);
    writeFileSync(`${path}.lock`, '');
    const started = performance.now();
    for (let index = 0; index < 8; index += 1) appendTrace(path, 'b'.repeat(90), 1000, 3);
    assert.ok(performance.now() - started < 500);
    assert.ok(!existsSync(join(dir, 'dictation-trace.1.log')));
    assert.equal(readFileSync(path, 'utf-8').split('\n').filter((line) => line.startsWith('b')).length, 8);
    const old = new Date(Date.now() - 60_000);
    utimesSync(`${path}.lock`, old, old);
    for (let index = 0; index < 3; index += 1) appendTrace(path, 'c'.repeat(90), 1000, 3);
    assert.ok(existsSync(join(dir, 'dictation-trace.1.log')));
    assert.ok(!existsSync(`${path}.lock`));
  });
});

test('a trace that cannot be written is skipped silently', () => {
  withTempDir((dir) => {
    writeFileSync(join(dir, 'file'), '');
    assert.doesNotThrow(() => appendTrace(join(dir, 'file', 'trace.log'), 'under a file'));
    assert.doesNotThrow(() => appendTrace(dir, 'onto a directory'));
    const locked = join(dir, 'read-only');
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      assert.doesNotThrow(() => appendTrace(join(locked, 'trace.log'), 'no permission'));
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});

test('three processes writing at once leave every line whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bicaption-trace-'));
  try {
    const path = join(dir, 'dictation-trace.log');
    const lines = 3000;
    const node = (name: string) => [process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      `import { appendTrace } from '${new URL('../electron/trace-log.ts', import.meta.url)}';
       for (let i = 0; i < ${lines}; i++) appendTrace(process.argv[1], '${name} ' + i + ' ' + '字'.repeat(i % 300) + ' end', 200000, 100);`, path]] as const;
    const python = ['python3', ['-c', [
      'import sys', 'sys.path.insert(0, sys.argv[2])', 'from trace_log import append_trace',
      `for i in range(${lines}): append_trace(sys.argv[1], "python " + str(i) + " " + "字" * (i % 300) + " end", 200000, 100)`,
    ].join('\n'), path, fileURLToPath(new URL('../python', import.meta.url))]] as const;
    await Promise.all([node('main'), node('sidecar'), python].map(([command, args]) => new Promise<void>((resolve, reject) => {
      const child = spawn(command, [...args], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer exited ${code}`))));
    })));
    const logs = readdirSync(dir).filter((name) => name.endsWith('.log'));
    assert.ok(logs.length > 1, 'the writers must have rotated while running');
    const written = logs.flatMap((name) => readFileSync(join(dir, name), 'utf-8').split('\n').filter(Boolean));
    for (const line of written) {
      const match = /^(?:main|sidecar|python) (\d+) (字*) end$/.exec(line);
      assert.ok(match && match[2]!.length === Number(match[1]) % 300, `broken line: ${line.slice(0, 80)}`);
    }
    assert.equal(new Set(written.map((line) => line.split(' ', 2).join(' '))).size, lines * 3);
    for (const name of logs) assert.ok(statSync(join(dir, name)).size <= 200000, `${name} ${statSync(join(dir, name)).size}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('both Electron trace writers go through the bounded log', () => {
  for (const file of ['../electron/main.ts', '../electron/sidecar.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf-8');
    assert.match(source, /appendTrace\(tracePath/);
    assert.doesNotMatch(source, /appendFileSync\(tracePath/);
  }
});
