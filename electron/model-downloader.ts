import { app } from 'electron';
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFile, execFileSync, spawn } from 'node:child_process';
import https from 'node:https';
import http from 'node:http';
import { PRUNED_ENGINES } from './pruned-engines.js';
import type { ModelStatus, RetiredModel } from './types.js';

const SENSEVOICE_MODEL_DIR = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
const SENSEVOICE_ARCHIVE_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2';
const VAD_MODEL_FILE = 'silero_vad.onnx';
const VAD_MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx';
const TRANSCRIBE_RUNTIME_MARKER = 'transcribe-runtime.enabled';
const BREEZE_GGUF_MODEL_FILE = 'Breeze-ASR-25-Q4_K_M.gguf';
const BREEZE_GGUF_MODEL_URL = 'https://huggingface.co/handy-computer/Breeze-ASR-25-gguf/resolve/main/Breeze-ASR-25-Q4_K_M.gguf';
/** What the two removed engines left on disk (see pruned-engines.ts). Nothing here is deleted without the user asking. */
const RETIRED_MODEL_DIR_FILES = ['Qwen3-ASR-0.6B-Q4_K_M.gguf', 'Qwen3-ASR-0.6B-Q4_K_M.gguf.tmp'];
const RETIRED_HUB_REPO = 'models--Kenji8000--Breeze-ASR-25-mlx';
/** TEA-ASR 1.1 (MIT; Qwen3-ASR base under Apache-2.0) in a third-party transcribe.cpp conversion: revision and hash pin the
 *  exact file that was benchmarked. */
const TEA_ASR_MODEL_FILE = 'TEA-ASR-1.1-Q6_K.gguf';
const TEA_ASR_MODEL_URL = 'https://huggingface.co/mukiwu/TEA-ASR-1.1-transcribe-gguf/resolve/83f5b0668c4718db9f16e43940c83bef7e61df61/TEA-ASR-1.1-Q6_K.gguf';
const TEA_ASR_MODEL_SHA256 = '2417fa52d49f852bfc11704190e10ddb681c343a661a3a3d1bb213876c780b68';
/** 3D-Speaker CAM++ zh/en (Apache-2.0 upstream) as converted for sherpa-onnx; the hash pins the exact file that was benchmarked. */
export const SPEAKER_MODEL_FILE = '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx';
const SPEAKER_MODEL_URL = 'https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx';
const SPEAKER_MODEL_SHA256 = 'aa3cfc16963a10586a9393f5035d6d6b57e98d358b347f80c2a30bf4f00ceba2';

/** CT-Transformer zh/en punctuation as converted for sherpa-onnx (FunASR); the hash pins the archive that was checked.
 *  The directory name is the one dictation_local_fix.py looks for. */
const PUNCT_MODEL_DIR = 'sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8';
const PUNCT_ARCHIVE_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2';
const PUNCT_ARCHIVE_SHA256 = 'c0d5aa5f8eeb686032345e180bedf39319dc2e0556781c6264bcadba8328a6e1';

export type { ModelStatus, RetiredModel } from './types.js';

export interface ModelDownloadProgress {
  stage: 'sensevoice' | 'breeze-gguf' | 'tea-asr' | 'vad' | 'speaker' | 'punctuation' | 'extracting';
  percent: number;
  downloadedMB: number;
  totalMB: number;
}

/** SHA-256 of a file, streamed so a large model never sits in memory. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/** Bytes a path takes, without following links (a Hugging Face snapshot links to the blobs beside it). */
function bytesOnDisk(path: string): number {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory()) return readdirSync(path).reduce((sum, name) => sum + bytesOnDisk(join(path, name)), 0);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/** A download that receives nothing for this long is given up, so the model can be requested again. */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000;

export class ModelDownloader extends EventEmitter {
  private pythonDir: string;
  private huggingFaceHome: string;
  private aborted = false;
  /** Ends each transfer under way; see abort(). */
  private readonly cancels = new Set<() => void>();
  /** Models being fetched: a second request would write the same temporary file. */
  private readonly inFlight = new Set<string>();

  /**
   * @param modelDir - Directory where models are stored.
   *   In dev: projectRoot/python. In production: userData/models.
   */
  constructor(
    modelDir: string,
    huggingFaceHome: string,
    private readonly httpGet?: typeof https.get,
    private readonly idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS,
  ) {
    super();
    this.pythonDir = modelDir;
    this.huggingFaceHome = huggingFaceHome;
    this.migrateLegacyHuggingFaceCache();
  }

  checkStatus(): ModelStatus {
    const sensevoice = existsSync(join(this.pythonDir, SENSEVOICE_MODEL_DIR, 'model.int8.onnx'));
    // Packaged builds carry the transcribe.cpp runtime next to the sidecar and mark it; development builds use the venv.
    const breezeGgufRuntime = this.checkTranscribeRuntimeReady();
    const breezeGguf = breezeGgufRuntime && existsSync(join(this.pythonDir, BREEZE_GGUF_MODEL_FILE));
    const teaAsrRuntime = breezeGgufRuntime;
    const teaAsr = teaAsrRuntime && existsSync(join(this.pythonDir, TEA_ASR_MODEL_FILE));
    const vad = existsSync(join(this.pythonDir, VAD_MODEL_FILE));
    const speakerEmbedding = existsSync(join(this.pythonDir, SPEAKER_MODEL_FILE));
    const punctuation = existsSync(join(this.pythonDir, PUNCT_MODEL_DIR, 'model.int8.onnx'));
    let ffmpeg = false;
    try {
      execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
      ffmpeg = true;
    } catch {
      ffmpeg = false;
    }
    return {
      sensevoice,
      breezeGgufRuntime,
      breezeGguf,
      teaAsrRuntime,
      teaAsr,
      vad,
      speakerEmbedding,
      punctuation,
      ffmpeg,
      ready: sensevoice && vad,
      retired: this.retiredModels(),
    };
  }

  /** Every HTTP transfer under way fails with a cancellation error and leaves no temporary file. A pip install and an
   *  archive extraction are not interrupted. */
  abort() {
    this.aborted = true;
    for (const cancel of [...this.cancels]) cancel();
  }

  private static readonly MODEL_MAP: Record<string, { dir?: string; file?: string; url?: string; stage: 'sensevoice' | 'breeze-gguf' | 'tea-asr' | 'vad' | 'speaker' | 'punctuation'; isArchive: boolean; packageName?: string; sha256?: string }> = {
    sensevoice: { dir: SENSEVOICE_MODEL_DIR, url: SENSEVOICE_ARCHIVE_URL, stage: 'sensevoice', isArchive: true },
    'breeze-gguf': { file: BREEZE_GGUF_MODEL_FILE, url: BREEZE_GGUF_MODEL_URL, stage: 'breeze-gguf', isArchive: false, packageName: 'transcribe-cpp' },
    'tea-asr': { file: TEA_ASR_MODEL_FILE, url: TEA_ASR_MODEL_URL, stage: 'tea-asr', isArchive: false, packageName: 'transcribe-cpp', sha256: TEA_ASR_MODEL_SHA256 },
    vad: { file: VAD_MODEL_FILE, url: VAD_MODEL_URL, stage: 'vad', isArchive: false },
    speaker: { file: SPEAKER_MODEL_FILE, url: SPEAKER_MODEL_URL, stage: 'speaker', isArchive: false, sha256: SPEAKER_MODEL_SHA256 },
    punctuation: { dir: PUNCT_MODEL_DIR, url: PUNCT_ARCHIVE_URL, stage: 'punctuation', isArchive: true, sha256: PUNCT_ARCHIVE_SHA256 },
  };

  async downloadOne(modelKey: string): Promise<void> {
    if (this.inFlight.has(modelKey)) return;
    this.inFlight.add(modelKey);
    try {
      await this.fetchModel(modelKey);
    } finally {
      this.inFlight.delete(modelKey);
    }
  }

  private async fetchModel(modelKey: string): Promise<void> {
    this.aborted = false;
    const entry = ModelDownloader.MODEL_MAP[modelKey];
    if (!entry) throw new Error(`Unknown model: ${modelKey}`);

    if (entry.isArchive) {
      const archiveName = `${modelKey}.tar.bz2`;
      const archivePath = join(this.pythonDir, archiveName);
      await this.downloadFile(entry.url!, archivePath, entry.stage, entry.sha256);
      if (this.aborted) return;
      this.emitProgress({ stage: 'extracting', percent: 0, downloadedMB: 0, totalMB: 0 });
      await this.extractTarBz2(archivePath, this.pythonDir);
      try { rmSync(archivePath); } catch {}
    } else {
      if ((entry.stage === 'breeze-gguf' || entry.stage === 'tea-asr') && entry.packageName && !app.isPackaged && !this.checkPythonPackage(entry.packageName)) {
        await this.installPythonPackage(entry.packageName, entry.stage);
        if (this.aborted) return;
      }
      const target = join(this.pythonDir, entry.file!);
      await this.downloadFile(entry.url!, target, entry.stage, entry.sha256);
    }

    if (!this.aborted) {
      this.emit('done', this.checkStatus());
    }
  }

  deleteModel(modelKey: string): void {
    const entry = ModelDownloader.MODEL_MAP[modelKey];
    if (!entry) return;

    // Partial downloads left by a quit or a crash. SenseVoice is also fetched by downloadAll under its own key.
    for (const name of [entry.file, entry.isArchive ? `${modelKey}.tar.bz2` : undefined]) {
      if (!name) continue;
      for (const leftover of entry.isArchive ? [name, `${name}.tmp`] : [`${name}.tmp`]) {
        try {
          rmSync(join(this.pythonDir, leftover), { force: true });
        } catch (error) {
          console.error(`Failed to delete partial download ${leftover}: ${error}`);
        }
      }
    }
    const dirPath = entry.dir ? join(this.pythonDir, entry.dir) : null;
    const filePath = entry.file ? join(this.pythonDir, entry.file) : null;
    
    if (dirPath && existsSync(dirPath)) {
      try {
        rmSync(dirPath, { recursive: true, force: true });
      } catch (error) {
        console.error(`Failed to delete model directory ${dirPath}: ${error}`);
      }
    } else if (filePath && existsSync(filePath)) {
      try {
        rmSync(filePath, { force: true });
      } catch (error) {
        console.error(`Failed to delete model file ${filePath}: ${error}`);
      }
    }

    this.emit('done', this.checkStatus());
  }

  async downloadAll(): Promise<void> {
    const keys = ['vad', 'sensevoice'];
    if (keys.some((key) => this.inFlight.has(key))) return;
    keys.forEach((key) => this.inFlight.add(key));
    try {
      await this.fetchRequiredModels();
    } finally {
      keys.forEach((key) => this.inFlight.delete(key));
    }
  }

  private async fetchRequiredModels(): Promise<void> {
    this.aborted = false;
    const status = this.checkStatus();

    if (!status.vad) {
      await this.downloadFile(VAD_MODEL_URL, join(this.pythonDir, VAD_MODEL_FILE), 'vad');
      if (this.aborted) return;
    }

    if (!status.sensevoice) {
      const archivePath = join(this.pythonDir, 'sensevoice.tar.bz2');
      await this.downloadFile(SENSEVOICE_ARCHIVE_URL, archivePath, 'sensevoice');
      if (this.aborted) return;

      this.emitProgress({ stage: 'extracting', percent: 0, downloadedMB: 0, totalMB: 0 });
      await this.extractTarBz2(archivePath, this.pythonDir);
      try {
        rmSync(archivePath);
      } catch {}
    }

    if (!this.aborted) {
      this.emit('done', this.checkStatus());
    }
  }

  private emitProgress(progress: ModelDownloadProgress) {
    this.emit('progress', progress);
  }

  /** Writes to `dest.tmp` and renames only a complete file that matches `sha256` (when given), so `dest` never holds an
   *  unverified download. */
  private downloadFile(url: string, dest: string, stage: ModelDownloadProgress['stage'], sha256?: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const tmpDest = dest + '.tmp';
      // One stalled connection would otherwise hold the in-flight mark until the app restarts.
      let settled = false;
      let idleTimer: NodeJS.Timeout | undefined;
      let request: any;
      let response: any;
      let file: ReturnType<typeof createWriteStream> | undefined;
      const stopTimer = () => clearTimeout(idleTimer);
      const settle = () => {
        settled = true;
        stopTimer();
        this.cancels.delete(cancel);
      };
      const cancel = () => {
        fail(new Error(`已取消下載 ${stage} 模型。`));
        response?.destroy?.();
        request?.destroy?.();
      };
      this.cancels.add(cancel);
      const fail = (error: Error) => {
        if (settled) return;
        settle();
        const cleanUp = () => {
          try { rmSync(tmpDest, { force: true }); } catch {}
          reject(error);
        };
        // A stream still opening would create the temporary file after it was removed.
        if (file && !file.closed) {
          file.once('close', cleanUp);
          file.destroy();
        } else {
          cleanUp();
        }
      };
      const restartTimer = () => {
        stopTimer();
        idleTimer = setTimeout(() => {
          fail(new Error(`下載 ${stage} 模型逾時：${Math.round(this.idleTimeoutMs / 1000)} 秒沒有收到任何資料，請重試。`));
          response?.destroy?.();
          request?.destroy?.();
        }, this.idleTimeoutMs);
      };
      const finish = async () => {
        if (sha256) {
          const actual = await sha256File(tmpDest);
          if (actual !== sha256) {
            throw new Error(`下載的 ${stage} 模型檔案校驗失敗（SHA-256 不符），已刪除，請重試。`);
          }
        }
        if (settled) return; // cancelled while hashing
        renameSync(tmpDest, dest);
        settle();
        resolve();
      };
      const doRequest = (requestUrl: string) => {
        const get = this.httpGet ?? (requestUrl.startsWith('https') ? https : http).get;
        restartTimer();
        request = get(requestUrl, (res: any) => {
          if (settled) {
            res.destroy?.();
            return;
          }
          response = res;
          restartTimer();
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            doRequest(res.headers.location);
            return;
          }
          if (res.statusCode !== 200) {
            fail(new Error(`HTTP ${res.statusCode} downloading ${stage}`));
            return;
          }

          const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
          let downloadedBytes = 0;
          const output = createWriteStream(tmpDest);
          file = output;
          // A full disk or an unwritable folder ends this download instead of crashing the main process.
          const writeFailed = (error: Error) => {
            res.destroy();
            fail(new Error(`無法寫入 ${stage} 模型檔案：${error.message}`));
          };
          output.on('error', writeFailed);

          res.on('data', (chunk: Buffer) => {
            if (settled) return;
            restartTimer();
            downloadedBytes += chunk.length;
            output.write(chunk);
            this.emitProgress({
              stage,
              percent: totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0,
              downloadedMB: Math.round(downloadedBytes / 1048576),
              totalMB: Math.round(totalBytes / 1048576),
            });
          });

          res.on('end', () => {
            if (settled) return;
            stopTimer(); // hashing a large model takes a while and receives nothing
            output.end((error?: Error | null) => {
              if (error) {
                writeFailed(error);
                return;
              }
              finish().catch(fail);
            });
          });

          res.on('error', fail);
        }).on('error', fail);
      };
      doRequest(url);
    });
  }

  private extractTarBz2(archivePath: string, cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile('tar', ['xjf', archivePath], { cwd }, (error) => {
        if (error) {
          reject(new Error(`Failed to extract model archive: ${error.message}`));
        } else {
          this.emitProgress({ stage: 'extracting', percent: 100, downloadedMB: 0, totalMB: 0 });
          resolve();
        }
      });
    });
  }

  private getPythonCommand(): string {
    const venvPython = join(process.cwd(), '.venv', 'bin', 'python');
    return existsSync(venvPython) ? venvPython : 'python3';
  }

  private checkPythonPackage(packageName: string): boolean {
    try {
      execFileSync(this.getPythonCommand(), ['-c', `from importlib.metadata import version; version(${JSON.stringify(packageName)})`], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  private installPythonPackage(packageName: string, stage: 'breeze-gguf' | 'tea-asr'): Promise<void> {
    if (app.isPackaged) {
      this.emitProgress({ stage, percent: 100, downloadedMB: 0, totalMB: 0 });
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const command = this.getPythonCommand();
      this.emitProgress({ stage, percent: 5, downloadedMB: 0, totalMB: 0 });
      const child = spawn(command, ['-m', 'pip', 'install', packageName], {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', () => {
        this.emitProgress({ stage, percent: 60, downloadedMB: 0, totalMB: 0 });
      });
      child.stderr.on('data', () => {
        this.emitProgress({ stage, percent: 60, downloadedMB: 0, totalMB: 0 });
      });
      child.on('exit', (code) => {
        if (code === 0) {
          this.emitProgress({ stage, percent: 100, downloadedMB: 0, totalMB: 0 });
          resolve();
        } else {
          reject(new Error(`Failed to install ${packageName}`));
        }
      });
      child.on('error', reject);
    });
  }

  private migrateLegacyHuggingFaceCache() {
    const managedHubDir = join(this.huggingFaceHome, 'hub');
    if (existsSync(managedHubDir)) {
      return;
    }

    const legacyHubDir = join(process.env.HOME || '', '.cache', 'huggingface', 'hub');
    if (!legacyHubDir || !existsSync(legacyHubDir)) {
      return;
    }

    try {
      mkdirSync(dirname(managedHubDir), { recursive: true });
      const legacyStat = lstatSync(legacyHubDir);
      if (!legacyStat.isDirectory() && !legacyStat.isSymbolicLink()) {
        return;
      }
      symlinkSync(legacyHubDir, managedHubDir, 'dir');
    } catch {
      // Ignore migration failures and fall back to downloading into the managed cache.
    }
  }

  /** The files of each removed engine that are still on disk. Only these paths are ever touched. The managed hub can be
   *  a symlink to ~/.cache/huggingface/hub, so the Breeze repo may be one other tools use as well; the confirmation
   *  says so. */
  private retiredPaths(): { key: keyof typeof PRUNED_ENGINES; paths: string[] }[] {
    return [
      { key: 'breeze-asr-25', paths: [join(this.huggingFaceHome, 'hub', RETIRED_HUB_REPO)] },
      { key: 'qwen3-asr', paths: RETIRED_MODEL_DIR_FILES.map((name) => join(this.pythonDir, name)) },
    ];
  }

  private retiredModels(): RetiredModel[] {
    return this.retiredPaths()
      .map(({ key, paths }) => ({ key, name: PRUNED_ENGINES[key], bytes: paths.reduce((sum, path) => sum + bytesOnDisk(path), 0) }))
      .filter((model) => model.bytes > 0);
  }

  deleteRetiredModels(): void {
    for (const { paths } of this.retiredPaths()) {
      // A path that is itself a symlink is removed as a link; a symlinked parent folder is followed.
      for (const path of paths) rmSync(path, { recursive: true, force: true });
    }
    this.emit('done', this.checkStatus());
  }

  private checkTranscribeRuntimeReady(): boolean {
    if (!app.isPackaged) {
      return this.checkPythonPackage('transcribe-cpp');
    }
    return Boolean(process.resourcesPath)
      && existsSync(join(process.resourcesPath, 'sidecar', TRANSCRIBE_RUNTIME_MARKER));
  }

}
