import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { MeetingRetranscribeMeta, MeetingRetranscribeResult } from './types.js';

/**
 * Offline re-transcription of a saved meeting recording. The recording is one mixed track (microphone + system), so
 * who spoke is not in the audio: each new segment takes the label of the old transcript segments it overlaps in time.
 * The original transcript is never touched; the result is a candidate file next to it. The candidate's name does not
 * end in `_meeting.md`, which is how the latest transcript is picked, so it can never be mistaken for the original.
 */

export interface OldSegment { startSec: number; endSec: number; label: string; text: string }
export interface NewSegment { startMs: number; endMs: number; text: string }
export interface LabelledSegment extends NewSegment { label: string }

/** Labels that are not a speaker. */
export const LABEL_MIXED = '混合';
export const LABEL_UNKNOWN = '未定';

const stamp = (seconds: number) => {
  const total = Math.max(0, Math.round(seconds));
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`;
};

/** `Started: <ISO>` converted to seconds since local midnight, the clock the transcript's `[HH:MM:SS]` marks use. */
export function startedSecondsOfDay(markdown: string): number | null {
  const match = /^Started:\s*(\S+)/m.exec(markdown);
  if (!match) return null;
  const date = new Date(match[1]);
  if (Number.isNaN(date.getTime())) return null;
  return date.getHours() * 3600 + date.getMinutes() * 60 + date.getSeconds() + date.getMilliseconds() / 1000;
}

/**
 * The saved transcript's segments as seconds from the start of the recording. Times are clock times without a date, so
 * a meeting that crosses midnight is unwrapped; `> [time] translation` lines are not segments and are skipped.
 */
export function parseTranscript(markdown: string): OldSegment[] {
  const matches = [...markdown.matchAll(/^## \[(\d\d):(\d\d):(\d\d) - (\d\d):(\d\d):(\d\d)\] (.*)\n\n([^\n]+)/gm)];
  const seconds = (h: string, m: string, s: string) => Number(h) * 3600 + Number(m) * 60 + Number(s);
  // The recording starts at `Started:`; a transcript without it is measured from its first segment.
  const origin = startedSecondsOfDay(markdown) ?? (matches[0] ? seconds(matches[0][1], matches[0][2], matches[0][3]) : 0);
  const segments: OldSegment[] = [];
  let dayShift = 0;
  let previousStart = -Infinity;
  for (const match of matches) {
    const start = seconds(match[1], match[2], match[3]) - origin;
    const end = seconds(match[4], match[5], match[6]) - origin;
    // The clock jumping far back means midnight passed; a small step back is just overlapping segments.
    if (start + dayShift < previousStart - 43200) dayShift += 86400;
    let relStart = start + dayShift;
    let relEnd = end + dayShift;
    if (relEnd < relStart) relEnd += 86400;
    if (segments.length === 0 && relStart < -43200) { dayShift += 86400; relStart += 86400; relEnd += 86400; }
    previousStart = relStart;
    segments.push({ startSec: relStart, endSec: relEnd, label: match[7].trim() || '（無標籤）', text: match[8].trim() });
  }
  return segments;
}

/**
 * How far the old transcript and the recording agree: the last old segment should end where the recording does. A
 * larger gap means the two clocks drifted (or the files are not a pair) and the labels are only a guess.
 */
export function checkAlignment(old: OldSegment[], audioSeconds: number, aheadSec = 3, trailingSilenceSec = 90): { reliable: boolean; gapSec: number } {
  if (!old.length) return { reliable: false, gapSec: Number.NaN };
  const gap = Math.max(...old.map(segment => segment.endSec)) - audioSeconds;
  // The old transcript may end well before the recording (a quiet last stretch) but never after it.
  return { reliable: gap <= aheadSec && gap >= -trailingSilenceSec, gapSec: Math.round(gap * 10) / 10 };
}

/**
 * Each new segment takes the label of the old segments it overlaps. Shares are measured against the time the old
 * transcript actually covers inside the segment (the old VAD cut the pauses out, so the segment's full length would
 * make a single speaker look uncertain). Little coverage means unknown; a close second label with real airtime
 * (`minSecondSec`) makes it mixed; otherwise the main label wins.
 */
export function assignLabels(newSegments: NewSegment[], old: OldSegment[], minCoveredSec = 0.5, minCoveredShare = 0.2, minSecondSec = 1.5, dominance = 1.5): LabelledSegment[] {
  return newSegments.map(segment => {
    const start = segment.startMs / 1000;
    const end = segment.endMs / 1000;
    const length = Math.max(0.001, end - start);
    const overlap = new Map<string, number>();
    for (const item of old) {
      const shared = Math.min(end, item.endSec) - Math.max(start, item.startSec);
      if (shared > 0) overlap.set(item.label, (overlap.get(item.label) ?? 0) + shared);
    }
    const covered = [...overlap.values()].reduce((sum, value) => sum + value, 0);
    if (covered < Math.max(minCoveredSec, minCoveredShare * length)) return { ...segment, label: LABEL_UNKNOWN };
    const ranked = [...overlap.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length > 1 && ranked[1][1] >= minSecondSec && ranked[0][1] < ranked[1][1] * dominance) return { ...segment, label: LABEL_MIXED };
    return { ...segment, label: ranked[0][0] };
  });
}

/** Merges neighbouring segments that carry the same label into the transcript text the notes read. */
export function candidateMarkdown(segments: LabelledSegment[], meta: Pick<MeetingRetranscribeMeta, 'audioFile' | 'alignment' | 'engine'>): string {
  const header = [
    '# Meeting Transcript（重轉稿，候選版本）',
    '',
    `Source audio: ${meta.audioFile}`,
    `Engine: ${meta.engine}`,
    `Alignment: ${meta.alignment}`,
    'Times: 距離錄音開始的相對時間（不是時鐘時間）',
    '',
  ];
  const blocks = segments.map(segment => `## [${stamp(segment.startMs / 1000)} - ${stamp(segment.endMs / 1000)}] ${segment.label}\n\n${segment.text}`);
  return [...header, ...blocks].join('\n\n') + '\n';
}

/** The `[HH:MM:SS] label: text` lines the notes feature expects. */
export function candidateTranscriptText(segments: LabelledSegment[]): string {
  return segments.map(segment => `[${stamp(segment.startMs / 1000)}] ${segment.label}: ${segment.text}`).join('\n');
}

/** The recording that belongs to a transcript: same `YYMMDD_HHMM` stamp, else the nearest within two minutes. */
export function findAudioFor(transcriptPath: string): string | null {
  const directory = dirname(transcriptPath);
  const stampOf = (name: string) => /^(\d{6})_(\d{4})_meeting/.exec(name);
  const mine = stampOf(basename(transcriptPath));
  if (!mine) return null;
  const minutes = (date: string, time: string) => Number(date) * 1440 + Number(time.slice(0, 2)) * 60 + Number(time.slice(2));
  const target = minutes(mine[1], mine[2]);
  let best: { path: string; gap: number; rank: number } | null = null;
  for (const name of readdirSync(directory)) {
    const found = stampOf(name);
    if (!found || !/_meeting_(mix|microphone|system)\.(wav|m4a)$/.test(name)) continue;
    const gap = Math.abs(minutes(found[1], found[2]) - target);
    if (gap > 2) continue;
    // A mix is preferred. When both formats exist the wav is still there because the m4a transcode failed (a successful
    // one deletes it), so the m4a may be a truncated leftover: the wav wins.
    const rank = (name.includes('_mix') ? 0 : 2) + (name.endsWith('.wav') ? 0 : 1);
    if (!best || gap < best.gap || (gap === best.gap && rank < best.rank)) best = { path: join(directory, name), gap, rank };
  }
  return best?.path ?? null;
}

/** Next free `<base>.retranscript-N.md` beside the original. */
export function nextCandidatePath(transcriptPath: string): string {
  const base = transcriptPath.replace(/\.md$/, '');
  for (let n = 1; ; n += 1) {
    const path = `${base}.retranscript-${n}.md`;
    if (!existsSync(path)) return path;
  }
}

export function parseSegmentLines(jsonl: string): NewSegment[] {
  return jsonl.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as NewSegment)
    .filter(item => typeof item.text === 'string' && item.text.trim() && Number.isFinite(item.startMs) && Number.isFinite(item.endMs));
}

export type RetranscribeEngine = 'tea-asr' | 'breeze-gguf';
export interface RetranscribeCommand { command: string; args: string[]; env?: Record<string, string>; cwd?: string; engine: RetranscribeEngine; sourceLang: string }

export const RETRANSCRIBE_NEEDS_MODEL = '重轉需要 TEA-ASR 或 Breeze 模型，兩個都還沒下載。請先到「語音模型」下載。';
export const RETRANSCRIBE_LANGUAGE_UNSUPPORTED = '這場會議是日語、韓語或粵語，重轉用的 TEA-ASR 與 Breeze 只辨識中文與英文，無法重轉。';

/** TEA-ASR when it is there, otherwise Breeze. */
export function pickRetranscribeEngine(ready: { teaAsr: boolean; breezeGguf: boolean }): RetranscribeEngine | null {
  return ready.teaAsr ? 'tea-asr' : ready.breezeGguf ? 'breeze-gguf' : null;
}

/** The meeting's language setting, or a transcript that is visibly Japanese or Korean (the setting may be "auto"). */
export function isRetranscribeLanguageUnsupported(sourceLang: string, transcriptText: string): boolean {
  if (/^(ja|ko|yue)\b/i.test(sourceLang.trim())) return true;
  const letters = transcriptText.match(/\p{L}/gu)?.length ?? 0;
  const japaneseOrKorean = transcriptText.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  return letters > 0 && japaneseOrKorean / letters > 0.1;
}

let running: ChildProcess | null = null;
let cancelled = false;
export const isRetranscribing = () => running !== null;
export function cancelRetranscribe() { if (running) { cancelled = true; running.kill('SIGTERM'); } }

/** A wav's length from its size (16 kHz mono 16-bit); anything else gets a generous fixed share. */
export function expectedSeconds(audioPath: string): number {
  try { return audioPath.endsWith('.wav') ? statSync(audioPath).size / 32000 : 3 * 3600; } catch { return 3 * 3600; }
}
/** Twice the audio plus five minutes: far slower than the measured ~7x speed, so only a stuck process hits it. */
export const retranscribeTimeoutMs = (audioSeconds: number) => Math.round((audioSeconds * 2 + 300) * 1000);

/** Runs the sidecar's offline mode as its own process and resolves with its summary line. */
export function runSidecarRetranscribe(command: RetranscribeCommand, audioPath: string, outPath: string, onProgress: (fraction: number) => void, timeoutMs = retranscribeTimeoutMs(expectedSeconds(audioPath))): Promise<{ segments: number; audioSeconds: number; elapsedSeconds: number; peakRssMb: number; segmenter: string; maxSpeechSeconds: number }> {
  if (running) return Promise.reject(new Error('已有一份重轉進行中。'));
  return new Promise((resolve, reject) => {
    const child = spawn(command.command, [...command.args, '--retranscribe', '--audio-path', audioPath, '--out', outPath], { cwd: command.cwd, env: { ...process.env, ...command.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    running = child;
    cancelled = false;
    let timedOut = false;
    let out = '';
    let err = '';
    let pending = '';
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref(); }, timeoutMs);
    child.stdout.on('data', chunk => { out += chunk.toString(); });
    child.stderr.on('data', chunk => {
      // A chunk can end mid-line, so only complete lines are read.
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        const progress = /^\{"progress":\s*([\d.]+)\}/.exec(line.trim());
        if (progress) onProgress(Number(progress[1])); else if (line.trim()) err = (err + line + '\n').slice(-600);
      }
    });
    child.on('error', error => { clearTimeout(timer); running = null; reject(error); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      running = null;
      if (timedOut) { reject(new Error('重轉逾時，已中止。')); return; }
      if (signal) { reject(new Error(cancelled ? '重轉已取消。' : `重轉異常結束（${signal}）${err.trim() ? `：${err.trim().split('\n').pop()}` : ''}`)); return; }
      if (code !== 0) { reject(new Error(`重轉失敗：${err.trim().split('\n').pop() || `結束碼 ${code}`}`)); return; }
      try { resolve(JSON.parse(out.trim().split('\n').pop() ?? '')); } catch { reject(new Error('重轉結束但沒有回報結果。')); }
    });
  });
}

/** Whole flow for one transcript: run the sidecar, label the segments, write the candidate and its meta file. */
export async function retranscribeMeeting(transcriptPath: string, command: RetranscribeCommand, onProgress: (fraction: number) => void): Promise<MeetingRetranscribeResult> {
  if (!existsSync(transcriptPath)) throw new Error('找不到逐字稿檔。');
  const audioPath = findAudioFor(transcriptPath);
  if (!audioPath) throw new Error('找不到這份逐字稿對應的存檔音檔（需要開啟「儲存逐字稿」才會錄音）。');
  const markdown = readFileSync(transcriptPath, 'utf-8');
  const old = parseTranscript(markdown);
  if (isRetranscribeLanguageUnsupported(command.sourceLang, old.map(segment => segment.text).join(''))) throw new Error(RETRANSCRIBE_LANGUAGE_UNSUPPORTED);
  const candidatePath = nextCandidatePath(transcriptPath);
  const rawPath = candidatePath.replace(/\.md$/, '.segments.jsonl');
  try {
    const summary = await runSidecarRetranscribe(command, audioPath, rawPath, onProgress);
    const alignment = checkAlignment(old, summary.audioSeconds);
    const labelled = assignLabels(parseSegmentLines(readFileSync(rawPath, 'utf-8')), old);
    const undecided = labelled.filter(item => item.label === LABEL_UNKNOWN || item.label === LABEL_MIXED).length;
    const meta: MeetingRetranscribeMeta = {
      status: 'CANDIDATE',
      transcriptFile: basename(transcriptPath),
      audioFile: basename(audioPath),
      engine: `${command.engine}（${summary.segmenter}，單段上限 ${summary.maxSpeechSeconds} 秒）`,
      alignment: alignment.reliable ? 'aligned' : Number.isNaN(alignment.gapSec) ? 'unreliable（舊稿沒有可比對的段落，標籤全部未定）' : `unreliable（舊稿與錄音長度相差 ${alignment.gapSec} 秒，標籤僅供參考）`,
      segments: labelled.length,
      undecidedLabels: undecided,
      oldSegments: old.length,
      audioSeconds: summary.audioSeconds,
      elapsedSeconds: summary.elapsedSeconds,
      peakRssMb: summary.peakRssMb,
      createdAt: new Date().toISOString(),
    };
    writeFileSync(candidatePath, candidateMarkdown(labelled, meta), 'utf-8');
    writeFileSync(candidatePath.replace(/\.md$/, '.json'), JSON.stringify(meta, null, 2), 'utf-8');
    return { candidatePath, meta, transcriptText: candidateTranscriptText(labelled) };
  } catch (error) {
    for (const leftover of [rawPath, rawPath + '.partial']) { try { unlinkSync(leftover); } catch { /* not there */ } }
    throw error;
  }
}

/** Existing candidates of one transcript, newest last, for the "use this version" choice. */
export function listCandidates(transcriptPath: string): string[] {
  const directory = dirname(transcriptPath);
  const base = basename(transcriptPath).replace(/\.md$/, '');
  return readdirSync(directory).filter(name => name.startsWith(`${base}.retranscript-`) && name.endsWith('.md')).sort().map(name => join(directory, name));
}
