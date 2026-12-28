import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

register(new URL('./helpers/electron-app-stub.mjs', import.meta.url));
// The constructor may link a cache found under HOME; keep it away from the real one.
process.env.HOME = mkdtempSync(join(tmpdir(), 'bicaption-home-'));
const { ModelDownloader, SPEAKER_MODEL_FILE } = await import('../electron/model-downloader.js');

/** A downloader whose requests are answered in memory: nothing goes on the network.
 *  `answers(n)` false leaves the n-th request without a response, like a stalled connection. */
function setup(respond: (response: PassThrough) => void, idleTimeoutMs?: number, answers = (_request: number) => true) {
  let requests = 0;
  const dir = mkdtempSync(join(tmpdir(), 'bicaption-models-'));
  const get = ((_url: string, onResponse: (response: unknown) => void) => {
    const response = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
    const request = ++requests;
    queueMicrotask(() => {
      if (!answers(request)) return;
      onResponse(response);
      respond(response);
    });
    return new EventEmitter();
  }) as never;
  return { dir, downloader: new ModelDownloader(dir, join(dir, 'hf'), get, idleTimeoutMs), target: join(dir, SPEAKER_MODEL_FILE) };
}

const files = (dir: string) => readdirSync(dir).filter((name) => name !== 'hf');

test('a download whose hash does not match is reported and leaves no file under either name', async () => {
  const { dir, downloader, target } = setup((response) => response.end('not the pinned model'));
  const seenWhileDownloading: boolean[] = [];
  downloader.on('progress', () => seenWhileDownloading.push(existsSync(target)));
  await assert.rejects(downloader.downloadOne('speaker'), /SHA-256/);
  assert.deepEqual(files(dir), []);
  assert.ok(seenWhileDownloading.length > 0 && seenWhileDownloading.every((exists) => !exists));
});

test('a connection lost mid-download is reported and the partial file is removed', async () => {
  const { dir, downloader } = setup((response) => {
    response.write('half');
    setTimeout(() => response.destroy(new Error('connection reset')), 20);
  });
  await assert.rejects(downloader.downloadOne('speaker'), /connection reset/);
  assert.deepEqual(files(dir), []);
});

test('a file that cannot be written ends the download with an error instead of an uncaught exception', async () => {
  const { downloader, target } = setup((response) => response.end('data'));
  mkdirSync(`${target}.tmp`); // opening the temporary file fails
  await assert.rejects(downloader.downloadOne('speaker'), /無法寫入/);
  assert.equal(existsSync(target), false);
});

test('a model without a pinned hash is still renamed into place', async () => {
  const { dir, downloader } = setup((response) => response.end('vad bytes'));
  await downloader.downloadOne('vad');
  assert.deepEqual(files(dir), ['silero_vad.onnx']);
});

test('a verified download reaches the final name', async () => {
  const content = 'pretend model';
  const { dir, downloader } = setup((response) => response.end(content));
  const map = (ModelDownloader as unknown as { MODEL_MAP: Record<string, { sha256?: string }> }).MODEL_MAP;
  const pinned = map.speaker.sha256;
  map.speaker.sha256 = createHash('sha256').update(content).digest('hex');
  try {
    await downloader.downloadOne('speaker');
  } finally {
    map.speaker.sha256 = pinned;
  }
  assert.deepEqual(files(dir), [SPEAKER_MODEL_FILE]);
});

test('deleting a model also removes what an interrupted download left behind', () => {
  const { dir, downloader, target } = setup(() => {});
  writeFileSync(`${target}.tmp`, 'partial');
  writeFileSync(join(dir, 'sensevoice.tar.bz2.tmp'), 'partial');
  writeFileSync(join(dir, 'silero_vad.onnx'), 'kept');
  downloader.deleteModel('speaker');
  downloader.deleteModel('sensevoice');
  assert.deepEqual(files(dir), ['silero_vad.onnx']);
});

test('a second request for a model that is still downloading starts nothing, and a later one does', async () => {
  let requests = 0;
  let finish = () => {};
  const { dir, downloader } = setup((response) => {
    requests += 1;
    finish = () => response.end('vad bytes');
  });
  const first = downloader.downloadOne('vad');
  await downloader.downloadOne('vad');
  await downloader.downloadAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 1);
  finish();
  await first;
  assert.deepEqual(files(dir), ['silero_vad.onnx']);
  const again = downloader.downloadOne('vad');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 2);
  finish();
  await again;
});

test('a connection that never answers times out, and the same model can then be downloaded', async () => {
  const { dir, downloader } = setup((response) => response.end('vad bytes'), 50, (request) => request > 1);
  await assert.rejects(downloader.downloadOne('vad'), /逾時/);
  assert.deepEqual(files(dir), []);
  await downloader.downloadOne('vad');
  assert.deepEqual(files(dir), ['silero_vad.onnx']);
});

test('a transfer that goes quiet midway times out, removes the partial file and can be retried', async () => {
  let attempts = 0;
  const { dir, downloader } = setup((response) => {
    if (++attempts === 1) response.write('half');
    else response.end('vad bytes');
  }, 50);
  await assert.rejects(downloader.downloadOne('vad'), /逾時/);
  assert.deepEqual(files(dir), []);
  await downloader.downloadOne('vad');
  assert.deepEqual(files(dir), ['silero_vad.onnx']);
});

test('data arriving within the idle limit keeps a slow download alive', async () => {
  const { dir, downloader } = setup((response) => {
    let sent = 0;
    const timer = setInterval(() => {
      if (++sent < 6) response.write('x');
      else {
        clearInterval(timer);
        response.end();
      }
    }, 100);
  }, 400);
  await downloader.downloadOne('vad');
  assert.deepEqual(files(dir), ['silero_vad.onnx']);
});

test('after an ordinary failure the same model can be downloaded again', async () => {
  let attempts = 0;
  const { dir, downloader } = setup((response) => {
    if (++attempts === 1) response.destroy(new Error('connection reset'));
    else response.end('vad bytes');
  });
  await assert.rejects(downloader.downloadOne('vad'), /connection reset/);
  await downloader.downloadOne('vad');
  assert.deepEqual(files(dir), ['silero_vad.onnx']);
});

test('abort() ends a running download as cancelled, and the same model can then be downloaded', async () => {
  let requests = 0;
  // A real socket on the loopback interface, so destroying the request and response behaves as it does in the app.
  const server = createServer((_request, response) => {
    if (++requests > 1) {
      response.end('vad bytes');
      return;
    }
    const timer = setInterval(() => response.write('x'.repeat(1024)), 10);
    response.on('close', () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const map = (ModelDownloader as unknown as { MODEL_MAP: Record<string, { url?: string }> }).MODEL_MAP;
  const url = map.vad.url;
  map.vad.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/vad`;
  try {
    const dir = mkdtempSync(join(tmpdir(), 'bicaption-models-'));
    const downloader = new ModelDownloader(dir, join(dir, 'hf'));
    const receiving = new Promise((resolve) => downloader.once('progress', resolve));
    const first = downloader.downloadOne('vad');
    await receiving;
    const startedAt = Date.now();
    downloader.abort();
    await assert.rejects(first, /已取消/);
    assert.ok(Date.now() - startedAt < 2000);
    assert.deepEqual(files(dir), []);
    await downloader.downloadOne('vad');
    assert.equal(requests, 2);
    assert.deepEqual(files(dir), ['silero_vad.onnx']);
  } finally {
    map.vad.url = url;
    server.closeAllConnections();
    server.close();
  }
});

test('the punctuation model lands where the sidecar looks for it', () => {
  const downloader = readFileSync(new URL('../electron/model-downloader.ts', import.meta.url), 'utf8');
  const sidecar = readFileSync(new URL('../python/dictation_local_fix.py', import.meta.url), 'utf8');
  const dir = downloader.match(/PUNCT_MODEL_DIR = '([^']+)'/)?.[1];
  assert.ok(dir && sidecar.includes(`PUNCT_MODEL_PATH = os.path.join("${dir}", "model.int8.onnx")`));
  assert.match(downloader, /punctuation: \{[^}]*sha256: PUNCT_ARCHIVE_SHA256/);
  assert.match(downloader, /downloadFile\(entry\.url!, archivePath, entry\.stage, entry\.sha256\)/);
});
