// Offline review of one build's redacted tap + MediaSession/AudioService traces.
// node scripts/vivo-playback-progress.mjs <trace directory>. Never touches the device.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const maxGapMs = 1800; // Normal sampling interval is about 700 ms.
const observationMs = 8000;
const positive = n => Number.isSafeInteger(n) && n > 0;

export function parseTrace(text) {
  const lines = text.split(/\r?\n/);
  const rows = [];
  let truncated = false;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A cut-off final write is possible. Never hide a broken complete row.
      if (i !== lines.length - 1 || !line.trimStart().startsWith('{') || line.trimEnd().endsWith('}')) {
        throw new Error('Invalid trace row ' + (i + 1));
      }
      truncated = true;
    }
  }
  return { rows, truncated };
}

function playing(sample) {
  return sample?.state === 3 && sample.active === true &&
    Number.isFinite(sample.speed) && sample.speed > 0 &&
    Number.isFinite(sample.pos) && sample.pos >= 0;
}

function inspect(tap, events, stop) {
  const { index, t } = tap;
  const before = events.findLast(e => e.type === 'sample' && e.t + e.ms <= t && t - e.t <= maxGapMs);
  const mode = playing(before) ? 'switch' :
    before?.active === false && [0, 1, 2].includes(before.state) ? 'start' : 'unknown';
  const window = events.filter(e => e.t >= t && e.t < stop);
  const samples = window.filter(e => e.type === 'sample' && Number.isFinite(e.ms) &&
    e.ms >= 0 && e.ms < maxGapMs && e.t + e.ms < stop);
  const audio = window.filter(e => e.type === 'audio');
  const base = { index, mode, startMs: null, gapMs: null, advanceMs: null };
  const matching = s => playing(s) && s.index === index && s.exact === true &&
    s.artist === true && s.alt === false && positive(s.update);
  let first, last;
  for (const s of samples) {
    if (!matching(s)) {
      first = last = null;
      continue;
    }
    // Avoid counting seeks, old-session snapshots, sampling gaps or a stalled ticker.
    if (!last || s.t - last.t > maxGapMs || s.pos < last.pos || s.update < last.update ||
        Math.abs(s.pos - last.pos - (s.update - last.update) * last.speed) > 650) first = s;
    last = s;
    if (s.t - first.t < observationMs || s.pos - first.pos < observationMs ||
        s.update - first.update < observationMs) continue;

    const start = audio.findLast(e => e.ev === 'started' && e.t >= first.t - maxGapMs &&
      e.t <= first.t + first.ms && positive(e.pi));
    // Reusing an already active session does not prove a new point of playback.
    if (!start || (playing(before) && before.index === index) ||
        audio.some(e => e.t > start.t && e.t < s.t &&
          (e.ev === 'started' || (e.pi === start.pi &&
            ['paused', 'stopped', 'released'].includes(e.ev))))) continue;
    const pause = audio.findLast(e => e.ev === 'paused' && e.pi !== start.pi && e.t < start.t);
    return {
      index, mode, status: 'advancing', startMs: start.t - t,
      gapMs: mode === 'switch' && pause ? start.t - pause.t : null,
      advanceMs: s.pos - first.pos
    };
  }
  const observedMs = samples.length ? samples.at(-1).t - t : 0;
  const continuous = samples.every((s, i) => s.t - (i ? samples[i - 1].t : t) <= maxGapMs);
  const noStart = continuous && observedMs >= 12000 && !audio.some(e => e.ev === 'started') &&
    !samples.some(s => s.index === index && playing(s)) &&
    samples.at(-1).active === false && [0, 1, 2].includes(samples.at(-1).state);
  return { ...base, status: noStart ? 'no-start-observed' : 'review', observedMs };
}

export function summarize(taps, sessions, count = 60) {
  const first = new Map();
  const attempts = [];
  const ordered = [...taps].sort((a, b) => a.t - b.t);
  for (const [i, tap] of ordered.entries()) {
    if (!positive(tap.session) || !positive(tap.t) || !positive(tap.index) || tap.index > count ||
        !Number.isSafeInteger(tap.until) || tap.until < tap.t || tap.t < tap.session) {
      throw new Error('Invalid tap at row ' + (i + 1));
    }
    if (tap.t === ordered[i - 1]?.t) {
      const prev = ordered[i - 1];
      if (tap.index !== prev.index || tap.session !== prev.session || tap.until !== prev.until) {
        throw new Error('Conflicting tap times');
      }
      continue;
    }
    const events = sessions.get(tap.session) || [];
    const next = ordered.find(e => e.t > tap.t && e.session === tap.session);
    const stop = Math.min(tap.t + 55000, next?.t ?? Infinity);
    const result = inspect(tap, events, stop);
    attempts.push(result);
    if (!first.has(tap.index)) first.set(tap.index, result);
  }
  const all = Array.from({length: count}, (_, i) => i + 1);
  return {
    firstAttempts: [...first.values()],
    retries: attempts.filter(a => first.get(a.index) !== a),
    pending: all.filter(i => !first.has(i)),
    review: all.filter(i => first.get(i)?.status === 'review')
  };
}

export function readProgress(dir) {
  const presses = parseTrace(readFileSync(resolve(dir, 'press.jsonl'), 'utf8'));
  const sessions = new Map();
  let truncated = presses.truncated;
  for (const { session } of presses.rows) {
    if (!positive(session)) throw new Error('Invalid session');
    if (sessions.has(session)) continue;
    const path = resolve(dir, 'session-' + session + '.jsonl');
    const trace = parseTrace(existsSync(path) ? readFileSync(path, 'utf8') : '');
    truncated ||= trace.truncated;
    if (trace.rows.length && (trace.rows[0].type !== 'begin' || trace.rows[0].t !== session)) {
      throw new Error('Trace does not match the tapped session');
    }
    sessions.set(session, trace.rows.sort((a, b) => a.t - b.t));
  }
  const result = summarize(presses.rows, sessions);
  // A lost tap index could be any song. Do not offer a list that could cause duplicate taps.
  if (presses.truncated) result.pending = null;
  return { ...result, truncated };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Supply one directory of redacted traces');
  const result = readProgress(process.argv[2]);
  console.log(JSON.stringify(result, null, 2));
  if (result.truncated || result.review.length) process.exitCode = 2;
}
