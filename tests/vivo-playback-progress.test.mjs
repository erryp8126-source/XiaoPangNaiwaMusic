import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { parseTrace, readProgress, summarize } from '../scripts/vivo-playback-progress.mjs';

const session = 1000;
const tap = { session, t: 2000, until: 2140, index: 11 };
const sample = (t, change = {}) => ({
  type: 'sample', t, ms: 80, state: 3, index: 11, active: true, pos: t - 4600,
  speed: 1, update: t, exact: true, artist: true, alt: false, ...change
});
const earlier = sample(1480, { index: 10, pos: 80000 });
const start = { type: 'audio', t: 4500, pi: 12, ev: 'started' };
const pause = { type: 'audio', t: 2170, pi: 9, ev: 'paused' };
const progress = Array.from({ length: 14 }, (_, i) => sample(4600 + i * 700));
const idle = Array.from({ length: 22 }, (_, i) =>
  sample(2300 + i * 700, { active: false, state: 0, speed: 0, index: 10, pos: 80012 })
);
const analyze = (rows, presses = [tap]) => summarize(presses, new Map([[session, rows]]));
const one = rows => analyze(rows).firstAttempts[0];

test('a switch starts at the tap, and the preceding track pause defines the gap', () => {
  assert.deepEqual(one([earlier, pause, start, ...progress]), {
    index: 11, status: 'advancing', mode: 'switch', startMs: 2500, gapMs: 2330, advanceMs: 8400
  });
  const initial = one([{ ...earlier, state: 0, active: false }, start, ...progress]);
  assert.equal(initial.mode, 'start');
  assert.equal(initial.gapMs, null);
  assert.equal(one([start, ...progress]).mode, 'unknown');
});

test('a press without a final summary is never replayed just because a session was interrupted', () => {
  const report = analyze([earlier, pause, ...idle], [tap, { ...tap }]);
  assert.equal(report.firstAttempts.length, 1);
  assert.equal(report.firstAttempts[0].status, 'no-start-observed');
  assert.equal(report.firstAttempts[0].startMs, null);
  assert.equal(report.pending.length, 59);
  assert.ok(!report.pending.includes(tap.index));
  const paused = analyze([earlier, pause, ...idle.slice(0, 5)]);
  assert.deepEqual(paused.review, [11]);
  assert.ok(!paused.pending.includes(11));
  assert.deepEqual(analyze([]).review, [11]);
});

test('rejects stale progress, a different singer or version, stalls, jumps and missing audio', () => {
  for (const tracks of [
    progress.map(s => ({ ...s, index: 10 })),
    progress.map(s => ({ ...s, artist: false })),
    progress.map(s => ({ ...s, alt: true })),
    progress.map(s => ({ ...s, exact: false })),
    progress.map(s => ({ ...s, pos: 0 })),
    progress.map(s => ({ ...s, update: 4600 })),
    progress.map((s, i) => i > 4 ? { ...s, pos: s.pos + 40000 } : s),
    progress.filter((_, i) => i < 4 || i > 8),
    progress.map(s => ({ ...s, active: false })),
    progress.slice(0, 8)
  ]) {
    assert.equal(one([earlier, pause, start, ...tracks]).status, 'review');
  }
  assert.equal(one([earlier, pause, ...progress]).status, 'review');
  assert.equal(one([{ ...earlier, index: 11 }, start, ...progress]).status, 'review');
  assert.equal(one([earlier, start, { ...start, t: 5200, ev: 'released' }, ...progress]).status, 'review');
  assert.equal(one([earlier, start, { ...start, t: 5100, pi: 42 }, ...progress]).status, 'review');
});

test('a retry stays separate and a subsequent press closes the previous observation', () => {
  const retry = { ...tap, t: 4000, until: 4111 };
  const report = analyze([earlier, pause, start, ...progress], [retry, tap]);
  assert.equal(report.firstAttempts[0].status, 'review');
  assert.equal(report.retries[0].status, 'advancing');
  assert.equal(report.retries[0].startMs, 500);
  assert.equal(report.pending.length, 59);
  assert.throws(() => analyze([], [tap, { ...tap, index: 15 }]), /Conflicting/);
  assert.throws(() => analyze([], [{ ...tap, index: 61 }]), /Invalid/);
});

test('only a trailing unfinished line may be skipped; no sensitive fields are emitted', t => {
  assert.throws(() => parseTrace('{"t":\n{}\n'), /Invalid/);
  assert.throws(() => parseTrace('{oops}'), /Invalid/);
  const dir = mkdtempSync(join(tmpdir(), 'naiwa-progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = [{ type: 'begin', t: session }, earlier, start, ...progress];
  const write = (name, data) => writeFileSync(join(dir, name), data);
  write('press.jsonl', JSON.stringify({ ...tap, cookie: 'do-not-print' }) + '\n');
  write('session-1000.jsonl', rows.map(s => JSON.stringify(s)).join('\n') + '\n{"ty');
  const result = readProgress(dir);
  assert.equal(result.truncated, true);
  assert.equal(result.firstAttempts[0].status, 'advancing');
  assert.ok(!JSON.stringify(result).includes('do-not-print'));
  write('press.jsonl', JSON.stringify(tap) + '\n{"index":');
  assert.equal(readProgress(dir).pending, null);
  write('session-1000.jsonl', JSON.stringify({ type: 'begin', t: 2000 }));
  assert.throws(() => readProgress(dir), /does not match/);
});
