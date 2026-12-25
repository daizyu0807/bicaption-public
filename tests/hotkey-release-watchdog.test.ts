import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Compiles the helper's decision struct on its own, so no event tap or input permission is involved.
const source = readFileSync(new URL('../swift/global-hotkey.swift', import.meta.url), 'utf8');
const watchdog = source.slice(source.indexOf('// release-watchdog:begin'), source.indexOf('// release-watchdog:end'));
const hasSwift = spawnSync('xcrun', ['-f', 'swiftc']).status === 0;

test('a lost release is recovered; a long hold or an unreadable key state never is', { skip: !hasSwift }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'watchdog-'));
  try {
    writeFileSync(join(directory, 'main.swift'), `${watchdog}
func run(_ reads: [Bool]) -> [Int] {
    var watchdog = ReleaseWatchdog()
    return reads.enumerated().compactMap { watchdog.poll(isDown: $0.element) ? $0.offset : nil }
}
let held = Array(repeating: true, count: 6000)
print(run(held))
print(run(Array(repeating: false, count: 100)))
print(run([true, true, false, false, false, false, false]))
print(run([true, false, false, true, false, false, true]))
`);
    execFileSync('xcrun', ['swiftc', '-module-cache-path', join(directory, 'cache'), '-o', join(directory, 'run'), join(directory, 'main.swift')]);
    assert.deepEqual(execFileSync(join(directory, 'run'), { encoding: 'utf8' }).trim().split('\n'), ['[]', '[]', '[4]', '[]']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
