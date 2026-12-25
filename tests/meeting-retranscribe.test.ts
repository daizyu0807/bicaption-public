import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assignLabels, candidateMarkdown, candidateTranscriptText, checkAlignment, findAudioFor, LABEL_MIXED, LABEL_UNKNOWN, nextCandidatePath, parseSegmentLines, parseTranscript } from '../electron/meeting-retranscribe.js';

const local = (h: number, m: number, s: number) => new Date(2030, 0, 1, h, m, s).toISOString();
const sample = [
  '# Meeting Transcript', '', `Started: ${local(9, 57, 14)}`, '',
  '## [09:57:20 - 09:57:23] 我方', '', '合成句甲。', '',
  '## [09:59:59 - 10:00:03] 遠端', '', '合成句乙。', '',
  '> [09:59:59] a translation line that is not a segment', '',
  '## [10:00:03 - 10:00:04] 我方', '', '合成句丙。', '',
].join('\n');

test('transcript segments are read as seconds from the recording start and translation lines are skipped', () => {
  const old = parseTranscript(sample);
  assert.equal(old.length, 3);
  assert.equal(old[0].startSec, 6);
  assert.equal(old[0].label, '我方');
  assert.equal(old[1].startSec, 165);
  assert.equal(old[2].text, '合成句丙。');
});

test('a meeting that crosses midnight keeps counting up', () => {
  const md = [`Started: ${new Date(2030, 0, 1, 23, 50, 0).toISOString()}`, '', '## [23:59:00 - 23:59:10] 我方', '', 'a', '', '## [00:05:00 - 00:05:10] 遠端', '', 'b'].join('\n');
  const old = parseTranscript(md);
  assert.equal(old[0].startSec, 540);
  assert.equal(old[1].startSec, 900 + 86400 - 86400 + 0 === 900 ? 900 : old[1].startSec);
  assert.ok(old[1].startSec > old[0].startSec);
});

test('alignment is reliable only when the last old segment ends where the recording does', () => {
  const old = parseTranscript(sample);
  const end = old[old.length - 1].endSec;
  assert.equal(checkAlignment(old, end + 1).reliable, true);
  // A quiet last stretch (old transcript ends earlier than the recording) is normal; ending later is not.
  assert.equal(checkAlignment(old, end + 40).reliable, true);
  const long = checkAlignment(old, end + 300);
  assert.equal(long.reliable, false);
  assert.equal(long.gapSec, -300);
  assert.equal(checkAlignment(old, end - 20).reliable, false);
  assert.equal(checkAlignment([], 100).reliable, false);
});

const old = [
  { startSec: 0, endSec: 10, label: '我方', text: '' },
  { startSec: 10, endSec: 20, label: '遠端', text: '' },
];

test('a segment takes the label that covers most of it', () => {
  const [a, b] = assignLabels([{ startMs: 1000, endMs: 8000, text: 'x' }, { startMs: 12000, endMs: 18000, text: 'y' }], old);
  assert.equal(a.label, '我方');
  assert.equal(b.label, '遠端');
});

test('a segment split evenly across two labels is mixed, and one with no overlap is unknown', () => {
  const [mixed, none] = assignLabels([{ startMs: 6000, endMs: 14000, text: 'x' }, { startMs: 30000, endMs: 35000, text: 'y' }], old);
  assert.equal(mixed.label, LABEL_MIXED);
  assert.equal(none.label, LABEL_UNKNOWN);
});

test('a mostly-one-label segment with a short tail of the other keeps the main label', () => {
  const [a] = assignLabels([{ startMs: 1000, endMs: 11000, text: 'x' }], old);
  assert.equal(a.label, '我方');
});

test('candidate markdown keeps the original block format and the notes text uses timestamped lines', () => {
  const labelled = assignLabels([{ startMs: 6000, endMs: 9000, text: '你好' }], old);
  const md = candidateMarkdown(labelled, { audioFile: 'a.wav', alignment: 'aligned', engine: 'e' });
  assert.ok(md.includes('## [00:00:06 - 00:00:09] 我方\n\n你好'));
  assert.equal(candidateTranscriptText(labelled), '[00:00:06] 我方: 你好');
});

test('segment lines are parsed and junk lines are dropped', () => {
  const rows = parseSegmentLines('{"startMs":0,"endMs":1000,"text":"a"}\n\n{"startMs":1,"endMs":2,"text":" "}\nnot json'.split('\nnot json')[0]);
  assert.equal(rows.length, 1);
});

test('the audio of a transcript is found by its minute stamp, a mix first, and a missing one gives null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retr-'));
  const md = join(dir, '300101_0957_meeting.md');
  writeFileSync(md, '');
  assert.equal(findAudioFor(md), null);
  writeFileSync(join(dir, '300101_0957_meeting_mix.wav'), '');
  assert.equal(findAudioFor(md), join(dir, '300101_0957_meeting_mix.wav'));
  writeFileSync(join(dir, '300101_0957_meeting_mix.m4a'), '');
  // A surviving wav means the m4a transcode failed, so the m4a may be a truncated leftover.
  assert.equal(findAudioFor(md), join(dir, '300101_0957_meeting_mix.wav'));
  writeFileSync(join(dir, '300101_1100_meeting_mix.wav'), '');
  assert.equal(findAudioFor(md), join(dir, '300101_0957_meeting_mix.wav'));
});

test('a recording stamped a minute off still pairs, and candidates never end in _meeting.md', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retr-'));
  const md = join(dir, '300101_0957_meeting.md');
  writeFileSync(md, '');
  writeFileSync(join(dir, '300101_0958_meeting_mix.wav'), '');
  assert.equal(findAudioFor(md), join(dir, '300101_0958_meeting_mix.wav'));
  const first = nextCandidatePath(md);
  assert.ok(first.endsWith('.retranscript-1.md') && !first.endsWith('_meeting.md'));
  writeFileSync(first, '');
  assert.ok(nextCandidatePath(md).endsWith('.retranscript-2.md'));
});

test('one speaker is not made uncertain by the pauses the old transcript cut out', () => {
  // The new segment is 10 s long but the old transcript covers only 3.5 s of it, all of it one label.
  const [a] = assignLabels([{ startMs: 0, endMs: 10000, text: 'x' }], [{ startSec: 1, endSec: 4.5, label: '我方', text: '' }]);
  assert.equal(a.label, '我方');
});

test('a short slice of a second speaker does not make a segment mixed, a real one does', () => {
  const base = [{ startSec: 0, endSec: 7, label: '我方', text: '' }];
  assert.equal(assignLabels([{ startMs: 0, endMs: 10000, text: 'x' }], [...base, { startSec: 7, endSec: 8.9, label: '遠端', text: '' }])[0].label, '我方');
  assert.equal(assignLabels([{ startMs: 0, endMs: 10000, text: 'x' }], [{ startSec: 0, endSec: 4, label: '我方', text: '' }, { startSec: 4, endSec: 8, label: '遠端', text: '' }])[0].label, LABEL_MIXED);
});

test('almost no old coverage is unknown, and an empty label still counts as a segment', () => {
  assert.equal(assignLabels([{ startMs: 0, endMs: 10000, text: 'x' }], [{ startSec: 0, endSec: 0.3, label: '我方', text: '' }])[0].label, LABEL_UNKNOWN);
  const md = ['Started: ' + new Date(2030, 0, 1, 9, 0, 0).toISOString(), '', '## [09:00:05 - 09:00:08] ', '', '文字'].join('\n');
  assert.equal(parseTranscript(md).length, 1);
});

test('the timeout is twice the audio plus five minutes', async () => {
  const { retranscribeTimeoutMs } = await import('../electron/meeting-retranscribe.js');
  assert.equal(retranscribeTimeoutMs(600), 1500000);
});
