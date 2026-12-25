/**
 * The one source of the numbers shown for each recognition engine (models page, comparison table, the line under the
 * engine menu on every captioning page). Text in the app takes its figures from here; do not type a number into copy.
 *
 * Conditions: 114 recorded clips of real Chinese speech (14 of one user, 100 Common Voice zh-TW; 12 of them mix in
 * English), Apple M2 Pro 16 GB, 2026-12-25. Character error rate with the app's current Traditional conversion
 * (python/zh_convert.py). p90: the whole clip handed in until text comes back. Memory: `/usr/bin/time -l` peak memory
 * footprint of a process holding only that model. English accuracy was never measured.
 *
 * Every measured figure comes from the table of the developer's benchmark report, which is not part of the published
 * source (table rows are cited per entry below as [table]).
 * `null` means not measured: never fill it with an estimate or a vendor's own figure.
 */
import type { EngineFeature } from '../electron/default-engines.js';

export interface EngineMetrics {
  /** Short name used in the comparison table and in sentences. */
  name: string;
  /** Character error rate in percent. */
  cer: { all: number; chinese: number; mixed: number } | null;
  p90Ms: number | null;
  peakMemoryMiB: number | null;
  /** Bytes fetched when the model is downloaded, in MB (10^6). `null`: nothing to download. */
  downloadMB: number | null;
  languages: string;
  features: readonly EngineFeature[];
  offline: string;
}

export const ENGINE_METRICS = {
  'tea-asr': {
    name: 'TEA-ASR 1.1',
    cer: { all: 8.1, chinese: 5.4, mixed: 14.2 }, // [table] TEA-ASR 1.1
    p90Ms: 278, // [table] TEA-ASR 1.1
    peakMemoryMiB: 3050, // [table] TEA-ASR 1.1
    downloadMB: 1692, // [table] TEA-ASR 1.1
    languages: '中文、英文',
    features: ['meeting', 'dictation'],
    offline: '可離線',
  },
  'breeze-gguf': {
    name: 'Breeze',
    cer: { all: 11.7, chinese: 9.4, mixed: 16.9 }, // [table] Breeze
    p90Ms: 983, // [table] Breeze
    peakMemoryMiB: 1492, // [table] Breeze
    downloadMB: 997, // [table] Breeze
    languages: '中文（可夾英文）',
    features: ['dictation'],
    offline: '可離線',
  },
  sensevoice: {
    name: 'SenseVoice',
    cer: { all: 19.8, chinese: 9.4, mixed: 42.6 }, // [table] SenseVoice
    p90Ms: 103, // [table] SenseVoice
    peakMemoryMiB: 1014, // [table] SenseVoice
    downloadMB: 1048, // [table] SenseVoice (size of the archive the app downloads)
    languages: '中、英、日、韓、粵',
    features: ['subtitle', 'meeting', 'dictation'],
    offline: '可離線',
  },
  'apple-stt': {
    name: 'Apple 原生語音',
    cer: null,
    p90Ms: null,
    peakMemoryMiB: null,
    downloadMB: null,
    languages: '依所選語言（中、英、日、韓）',
    features: ['subtitle', 'meeting', 'dictation'],
    // swift/apple-stt.swift only sets requiresOnDeviceRecognition when asked to.
    offline: '不保證，可能連到 Apple',
  },
  'groq-whisper': {
    name: 'Groq Whisper',
    cer: null,
    p90Ms: null,
    peakMemoryMiB: null,
    downloadMB: null,
    languages: '多語',
    features: ['dictation'],
    offline: '需網路，聲音會傳到 Groq',
  },
} as const satisfies Record<string, EngineMetrics>;

export type EngineKey = keyof typeof ENGINE_METRICS;

export const NOT_MEASURED = '尚未實測';

export function engineMetrics(key: string): EngineMetrics | undefined {
  return (ENGINE_METRICS as Record<string, EngineMetrics>)[key];
}

export function engineSupports(key: string, feature: EngineFeature): boolean {
  return engineMetrics(key)?.features.includes(feature) ?? false;
}

export function formatCer(percent: number): string {
  return `每 100 字約錯 ${Math.round(percent)} 字`;
}

export function formatSeconds(ms: number | null): string {
  return ms === null ? NOT_MEASURED : `${(ms / 1000).toFixed(1)} 秒`;
}

export function formatMemory(mib: number | null): string {
  return mib === null ? NOT_MEASURED : `${(mib / 1024).toFixed(1)} GB`;
}

export function formatDownload(mb: number | null): string {
  if (mb === null) return '免下載';
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`;
}

/**
 * The one line shown under the engine menu. With `about` (another engine standing in, or "after download") the line
 * says whose figures these are and drops the words 出字 and 記憶體 so it still fits the column.
 */
export function summarizeEngine(key: string, about?: string): string {
  const metrics = engineMetrics(key);
  if (!metrics) return '';
  const prefix = about ? `${about}：` : '';
  if (!metrics.cer && metrics.p90Ms === null && metrics.peakMemoryMiB === null) return `${prefix}字錯率、速度、記憶體：尚未實測`;
  const rate = `字錯率 ${metrics.cer ? `${metrics.cer.all.toFixed(1)}%` : NOT_MEASURED}`;
  const speed = formatSeconds(metrics.p90Ms);
  const memory = formatMemory(metrics.peakMemoryMiB);
  return prefix + [rate, about ? speed : `出字 ${speed}`, about ? memory : `記憶體 ${memory}`].join('・');
}

/** Comparison table order: measured engines by overall error rate, then the unmeasured ones. */
export function compareOrder(): EngineKey[] {
  return (Object.keys(ENGINE_METRICS) as EngineKey[]).sort((a, b) =>
    (engineMetrics(a)!.cer?.all ?? Infinity) - (engineMetrics(b)!.cer?.all ?? Infinity));
}
