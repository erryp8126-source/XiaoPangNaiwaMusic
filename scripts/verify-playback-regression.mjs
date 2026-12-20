import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VALID_FAULT_CATEGORIES = new Set([
  'timeout',
  'playback_failed',
  'insufficient_evidence',
  'version_mismatch',
  'control'
]);

const FORBIDDEN_KEY_NAMES = new Set([
  'url',
  'playurl',
  'cookie',
  'cookies',
  'token',
  'password',
  'authorization',
  'secret',
  'music_u'
]);

const URL_LIKE_RE = /https?:\/\/\S+/gi;
const SECRET_FRAGMENT_RE = /\b(?:music_u|cookie|token|authorization|password|secret)\s*=\s*[^\s,;&]+/gi;

export function sanitizeDesensitizedHint(raw) {
  if (!raw || typeof raw !== 'string') return 'none';
  const cleaned = raw
    .replace(URL_LIKE_RE, '[redacted-url]')
    .replace(SECRET_FRAGMENT_RE, '[redacted]')
    .trim();
  if (!cleaned) return 'none';
  const safeParts = cleaned
    .split(',')
    .map((p) => p.trim())
    .filter((p) => /^(?:cat|plat|fb)=[A-Za-z0-9_.-]+$|^diskCache=1$|^none$/.test(p));
  return safeParts.length > 0 ? safeParts.join(',') : 'none';
}

function scanObjectForForbiddenContent(value, pathLabel, errors) {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (/https?:\/\//i.test(value)) {
      errors.push(`${pathLabel} contains forbidden URL`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanObjectForForbiddenContent(item, `${pathLabel}[${idx}]`, errors));
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEY_NAMES.has(k.toLowerCase())) {
        errors.push(`${pathLabel}.${k} is a forbidden sensitive key`);
      }
      scanObjectForForbiddenContent(v, `${pathLabel}.${k}`, errors);
    }
  }
}

export function validateFixture(fixture) {
  const errors = [];
  if (!fixture || typeof fixture !== 'object' || !Array.isArray(fixture.samples)) {
    return { valid: false, errors: ['fixture.samples must be an array'] };
  }
  if (fixture.samples.length === 0) {
    errors.push('fixture.samples must not be empty');
  }
  scanObjectForForbiddenContent(fixture, 'fixture', errors);

  const seenIds = new Set();
  fixture.samples.forEach((sample, idx) => {
    const label = `samples[${idx}]`;
    if (!sample || typeof sample !== 'object') {
      errors.push(`${label} must be an object`);
      return;
    }
    const idKey = String(sample.id ?? '').trim();
    if (!idKey || !/^[A-Za-z0-9_-]{1,180}$/.test(idKey)) {
      errors.push(`${label}.id is invalid`);
    } else if (seenIds.has(idKey)) {
      errors.push(`${label}.id duplicates ${idKey}`);
    } else {
      seenIds.add(idKey);
    }
    if (typeof sample.name !== 'string' || !sample.name.trim()) {
      errors.push(`${label}.name must be a non-empty string`);
    }
    if (typeof sample.artist !== 'string' || !sample.artist.trim()) {
      errors.push(`${label}.artist must be a non-empty string`);
    }
    if (
      sample.expectedDurationMs !== null &&
      sample.expectedDurationMs !== undefined &&
      (!Number.isInteger(sample.expectedDurationMs) || sample.expectedDurationMs <= 0)
    ) {
      errors.push(`${label}.expectedDurationMs must be a positive integer or null`);
    }
    if (!VALID_FAULT_CATEGORIES.has(sample.faultCategory)) {
      errors.push(`${label}.faultCategory "${sample.faultCategory}" is invalid`);
    }
    if (!Array.isArray(sample.sourceRounds) || sample.sourceRounds.length === 0) {
      errors.push(`${label}.sourceRounds must be a non-empty array`);
    }
  });

  return { valid: errors.length === 0, errors };
}

export function exportApkPlaybackInput(fixture, options = {}) {
  const check = validateFixture(fixture);
  if (!check.valid) {
    throw new Error(`Invalid fixture: ${check.errors.join('; ')}`);
  }
  const batchId = String(options.batchId || 'r32-retest-01').trim();
  const mode = options.mode === 'adjacent' ? 'adjacent' : 'pick';
  return {
    schemaVersion: 1,
    batchId,
    offlineOnly: true,
    historicalResultsDoNotAutoPass: true,
    sampleCount: fixture.samples.length,
    items: fixture.samples.map((s, idx) => ({
      seq: idx + 1,
      r23Seq: s.r23Seq ?? null,
      id: s.id,
      source: s.source || 'netease',
      name: s.name,
      artist: s.artist,
      expectedDurationMs: s.expectedDurationMs ?? null,
      mode,
      faultCategory: s.faultCategory
    }))
  };
}

function percentile(values, q) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1));
  return sorted[idx];
}

export function parseQaLogBatches(logText) {
  const rawLines = String(logText || '').split(/\r?\n/);
  const seenRaw = new Set();
  const allEvents = [];
  let seqIndex = 0;

  for (const line of rawLines) {
    const m = line.match(/(QA\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
    if (!m) continue;
    const canonical = m[0].trim();
    if (seenRaw.has(canonical)) continue;
    seenRaw.add(canonical);
    const ts = Number(m[2]);
    if (!Number.isFinite(ts)) continue;
    allEvents.push({
      tag: m[1],
      ts,
      kind: m[3],
      args: m[4] ? m[4].trim().split(/\s+/) : [],
      order: seqIndex++
    });
  }

  const batches = [];
  let current = null;
  let autoBatchSeq = 0;

  function ensureBatch(id) {
    const batch = { batchId: id, events: [], endedAtSamples: false };
    batches.push(batch);
    current = batch;
    return batch;
  }

  for (const ev of allEvents) {
    if (ev.kind === 'BATCH_START') {
      ensureBatch(ev.args[0] || `batch-${++autoBatchSeq}`);
      continue;
    }
    if (ev.kind === 'QUEUE_READY' && current && current.events.some((e) => e.kind === 'PICK' || e.kind === 'SAMPLES')) {
      ensureBatch(`batch-${++autoBatchSeq}`);
    }
    if (!current) {
      ensureBatch(`batch-${++autoBatchSeq}`);
    }
    if (current.endedAtSamples) continue;
    current.events.push(ev);
    if (ev.kind === 'SAMPLES') {
      current.endedAtSamples = true;
    }
  }

  for (const batch of batches) {
    batch.events.sort((a, b) => (a.ts - b.ts) || (a.order - b.order));
  }
  return batches;
}

function buildAttemptsFromLogEvents(events) {
  const attemptsById = new Map();
  let active = null;

  function recordAttempt(idKey, attempt) {
    if (!attemptsById.has(idKey)) attemptsById.set(idKey, []);
    attemptsById.get(idKey).push(attempt);
  }

  for (const ev of events) {
    if (ev.kind === 'PICK') {
      const idKey = String(ev.args[1] ?? '');
      active = {
        seq: Number(ev.args[0] || 0),
        id: idKey,
        mode: ev.args[2] || 'pick',
        expectedDtMs: Number(ev.args[3] || 0) || 0,
        pickTs: ev.ts,
        resultTs: null,
        storeStatus: 'none',
        resultReason: null,
        resultElapsedMs: null,
        durSec: 0,
        posSec: 0,
        hint: 'none',
        audioEvents: [],
        missing: false
      };
      recordAttempt(idKey, active);
    } else if (ev.kind === 'MISSING') {
      const idKey = String(ev.args[1] ?? '');
      recordAttempt(idKey, {
        seq: Number(ev.args[0] || 0),
        id: idKey,
        mode: ev.args[2] || 'pick',
        expectedDtMs: 0,
        pickTs: ev.ts,
        resultTs: ev.ts,
        storeStatus: 'none',
        resultReason: 'missing',
        durSec: 0,
        posSec: 0,
        hint: 'none',
        audioEvents: [],
        missing: true
      });
      active = null;
    } else if (active) {
      if (ev.kind === 'STORE') {
        if (String(ev.args[0]) === active.id) {
          active.storeStatus = String(ev.args[1] || 'none');
        }
      } else if (ev.kind === 'AUDIO') {
        active.audioEvents.push({
          songId: String(ev.args[0] ?? ''),
          ts: ev.ts,
          playoutStartMs: Number(ev.args[1]),
          durMs: Number(ev.args[2] || 0)
        });
      } else if (ev.kind === 'RESULT') {
        if (Number(ev.args[0]) === active.seq && String(ev.args[1]) === active.id) {
          active.resultTs = ev.ts;
          active.resultReason = String(ev.args[3] || '');
          active.resultElapsedMs = Number(ev.args[4] || 0);
          active.durSec = Number(ev.args[5] || 0);
          active.posSec = Number(ev.args[6] || 0);
          active.hint = sanitizeDesensitizedHint(ev.args[7] || 'none');
          active = null;
        }
      }
    }
  }

  return attemptsById;
}

function buildAttemptsFromEvidence(batchObj) {
  const attemptsById = new Map();
  const records = Array.isArray(batchObj?.records) ? batchObj.records : [];
  for (const r of records) {
    const idKey = String(r?.id ?? '').trim();
    if (!idKey) continue;
    const attempt = {
      seq: Number(r.seq || 0),
      id: idKey,
      mode: r.mode || 'pick',
      expectedDtMs: Number(r.expectedDurationMs || r.expectedDtMs || 0) || 0,
      pickTs: Number(r.pickTs),
      resultTs: r.resultTs !== undefined && r.resultTs !== null ? Number(r.resultTs) : null,
      storeStatus: String(r.storeStatus || 'none'),
      resultReason: r.resultReason ? String(r.resultReason) : null,
      resultElapsedMs: r.resultElapsedMs !== undefined ? Number(r.resultElapsedMs) : null,
      durSec: Number(r.durSec || (Number(r.actualDurationMs || 0) / 1000) || 0),
      posSec: Number(r.posSec || 0),
      hint: sanitizeDesensitizedHint(r.hint || 'none'),
      audioEvents: Array.isArray(r.audioEvents)
        ? r.audioEvents.map((ae) => ({
            songId: String(ae.songId ?? ae.id ?? ''),
            ts: Number(ae.ts),
            playoutStartMs: Number(ae.playoutStartMs),
            durMs: Number(ae.durMs || 0)
          }))
        : [],
      missing: r.missing === true
    };
    if (!attemptsById.has(idKey)) attemptsById.set(idKey, []);
    attemptsById.get(idKey).push(attempt);
  }
  return attemptsById;
}

function evaluateSample(sample, attempts) {
  const base = {
    id: sample.id,
    r23Seq: sample.r23Seq ?? null,
    name: sample.name,
    artist: sample.artist,
    faultCategory: sample.faultCategory,
    sourceRounds: sample.sourceRounds,
    expectedDurationMs: sample.expectedDurationMs ?? null,
    actualDurationMs: null,
    durationDeltaMs: null,
    playoutMs: null,
    hint: 'none'
  };

  if (!attempts || attempts.length === 0) {
    return { ...base, status: 'missing', reasonDetail: 'no_attempt_in_batch' };
  }
  if (attempts.length > 1) {
    return { ...base, status: 'unconfirmed', reasonDetail: 'duplicate_attempt_in_batch' };
  }

  const a = attempts[0];
  base.hint = sanitizeDesensitizedHint(a.hint);

  if (a.missing) {
    return { ...base, status: 'missing', reasonDetail: 'missing_sample' };
  }
  if (a.resultReason === 'timeout') {
    return { ...base, status: 'failed', reasonDetail: 'timeout' };
  }
  if (
    a.resultReason === 'fail' ||
    a.resultReason === 'error' ||
    a.storeStatus === 'fail' ||
    a.storeStatus === 'error'
  ) {
    return { ...base, status: 'failed', reasonDetail: 'playback_failed' };
  }
  if (!Number.isFinite(a.pickTs) || !Number.isFinite(a.resultTs) || a.resultTs < a.pickTs) {
    return { ...base, status: 'unconfirmed', reasonDetail: 'missing_or_invalid_window' };
  }

  const inWindowAudio = a.audioEvents.filter(
    (ae) => Number.isFinite(ae.ts) && ae.ts >= a.pickTs && ae.ts <= a.resultTs
  );
  if (inWindowAudio.some((ae) => ae.songId !== String(sample.id))) {
    return { ...base, status: 'failed', reasonDetail: 'cross_song' };
  }

  if (a.storeStatus !== 'ok' || a.resultReason !== 'progress') {
    return {
      ...base,
      status: 'unconfirmed',
      reasonDetail: `store=${a.storeStatus};result=${a.resultReason || 'none'}`
    };
  }

  if (!Number.isFinite(a.posSec) || a.posSec < 0.65) {
    return { ...base, status: 'unconfirmed', reasonDetail: 'progress_stalled' };
  }

  const validPlayout = inWindowAudio.filter(
    (ae) =>
      ae.songId === String(sample.id) &&
      Number.isFinite(ae.playoutStartMs) &&
      ae.playoutStartMs >= a.pickTs &&
      ae.playoutStartMs <= a.resultTs
  );
  if (validPlayout.length === 0) {
    return { ...base, status: 'unconfirmed', reasonDetail: 'no_valid_audio_playout_in_window' };
  }

  const firstAudio = validPlayout[0];
  const expectedDt = sample.expectedDurationMs > 0 ? sample.expectedDurationMs : a.expectedDtMs;
  const actualDurMs = firstAudio.durMs > 0 ? Math.round(firstAudio.durMs) : Math.round(a.durSec * 1000);
  if (expectedDt <= 0 || actualDurMs <= 0) {
    return { ...base, status: 'unconfirmed', reasonDetail: 'unknown_duration' };
  }

  const deltaMs = actualDurMs - expectedDt;
  base.expectedDurationMs = expectedDt;
  base.actualDurationMs = actualDurMs;
  base.durationDeltaMs = deltaMs;
  base.playoutMs = Math.round(firstAudio.playoutStartMs - a.pickTs);

  if (expectedDt >= 90_000 && actualDurMs * 100 < expectedDt * 55) {
    return { ...base, status: 'failed', reasonDetail: 'trial_or_truncated' };
  }
  if (Math.abs(deltaMs) > 10_000) {
    return { ...base, status: 'version_mismatch', reasonDetail: 'duration_delta_gt_10s' };
  }

  return { ...base, status: 'confirmed', reasonDetail: 'confirmed_playout' };
}

function summarizeGroup(rows) {
  const confirmed = rows.filter((r) => r.status === 'confirmed');
  const failed = rows.filter((r) => r.status === 'failed');
  const unconfirmed = rows.filter((r) => r.status === 'unconfirmed');
  const missing = rows.filter((r) => r.status === 'missing');
  const versionMismatch = rows.filter((r) => r.status === 'version_mismatch');
  const latencies = confirmed.map((r) => r.playoutMs).filter((v) => typeof v === 'number' && v >= 0);

  return {
    total: rows.length,
    confirmed: confirmed.length,
    failed: failed.length,
    unconfirmed: unconfirmed.length,
    missing: missing.length,
    versionMismatch: versionMismatch.length,
    crossSongCount: rows.filter((r) => r.reasonDetail === 'cross_song').length,
    medianPlayoutMs: percentile(latencies, 0.5),
    p95PlayoutMs: percentile(latencies, 0.95),
    le500Ms: latencies.filter((v) => v <= 500).length,
    le1500Ms: latencies.filter((v) => v <= 1500).length,
    gt5000Ms: latencies.filter((v) => v > 5000).length
  };
}

export function verifyRegressionBatch({
  fixture,
  logText = null,
  evidence = null,
  batchId = null,
  selfCheckHistorical = false
}) {
  const check = validateFixture(fixture);
  if (!check.valid) {
    throw new Error(`Invalid fixture: ${check.errors.join('; ')}`);
  }

  let selectedBatchId = batchId;
  let attemptsById = null;

  if (evidence !== null && evidence !== undefined) {
    const batches = Array.isArray(evidence.batches)
      ? evidence.batches
      : [{ batchId: evidence.batchId || 'batch-1', records: evidence.records || [] }];
    if (batches.length > 1 && !batchId) {
      return { ok: false, batchError: 'multiple_batches_require_explicit_batch_id', availableBatches: batches.map((b) => b.batchId) };
    }
    const target = batchId ? batches.find((b) => b.batchId === batchId) : batches[0];
    if (!target) {
      return { ok: false, batchError: 'batch_not_found', requestedBatchId: batchId };
    }
    selectedBatchId = target.batchId;
    attemptsById = buildAttemptsFromEvidence(target);
  } else {
    const batches = parseQaLogBatches(logText);
    if (batches.length === 0) {
      return { ok: false, batchError: 'no_batches_found' };
    }
    if (batches.length > 1 && !batchId) {
      return { ok: false, batchError: 'multiple_batches_require_explicit_batch_id', availableBatches: batches.map((b) => b.batchId) };
    }
    const target = batchId ? batches.find((b) => b.batchId === batchId) : batches[0];
    if (!target) {
      return { ok: false, batchError: 'batch_not_found', requestedBatchId: batchId };
    }
    selectedBatchId = target.batchId;
    attemptsById = buildAttemptsFromLogEvents(target.events);
  }

  const rows = fixture.samples.map((sample) => evaluateSample(sample, attemptsById.get(String(sample.id))));
  const controlRows = rows.filter((r) => r.faultCategory === 'control');
  const historicalRows = rows.filter((r) => r.faultCategory !== 'control');

  return {
    ok: true,
    schemaVersion: 1,
    batchId: selectedBatchId,
    selfCheckOnly: Boolean(selfCheckHistorical),
    summary: summarizeGroup(rows),
    controls: summarizeGroup(controlRows),
    historicalFailures: summarizeGroup(historicalRows),
    suspectedVersionMismatches: rows
      .filter((r) => r.status === 'version_mismatch' || r.faultCategory === 'version_mismatch')
      .map((r) => ({
        id: r.id,
        r23Seq: r.r23Seq,
        name: r.name,
        status: r.status,
        expectedDurationMs: r.expectedDurationMs,
        actualDurationMs: r.actualDurationMs,
        durationDeltaMs: r.durationDeltaMs,
        hint: r.hint
      })),
    rows
  };
}

export function formatSummaryText(report) {
  if (!report?.ok) {
    return `BATCH_ERROR=${report?.batchError || 'unknown'}`;
  }
  const s = report.summary;
  const c = report.controls;
  const h = report.historicalFailures;
  const lines = [
    `BATCH=${report.batchId} SELF_CHECK_ONLY=${report.selfCheckOnly}`,
    `ALL (${s.total}): confirmed=${s.confirmed}/${s.total} failed=${s.failed} unconfirmed=${s.unconfirmed} missing=${s.missing} versionMismatch=${s.versionMismatch} crossSong=${s.crossSongCount} medianMs=${s.medianPlayoutMs ?? 'n/a'} p95Ms=${s.p95PlayoutMs ?? 'n/a'} <=500ms=${s.le500Ms} <=1500ms=${s.le1500Ms} >5000ms=${s.gt5000Ms}`,
    `HISTORICAL_FAILURES (${h.total}): confirmed=${h.confirmed}/${h.total} failed=${h.failed} unconfirmed=${h.unconfirmed} missing=${h.missing} versionMismatch=${h.versionMismatch}`,
    `CONTROLS (${c.total}): confirmed=${c.confirmed}/${c.total} failed=${c.failed} unconfirmed=${c.unconfirmed} missing=${c.missing} versionMismatch=${c.versionMismatch}`,
    `SUSPECTED_VERSION_MISMATCH: ${report.suspectedVersionMismatches.map((v) => `#${v.r23Seq ?? '?'}:${v.id}:${v.status}(delta=${v.durationDeltaMs ?? 'n/a'}ms)`).join(', ') || 'none'}`
  ];
  for (const r of report.rows) {
    if (r.status !== 'confirmed') {
      lines.push(`NON_PASS #${r.r23Seq ?? '?'} id=${r.id} cat=${r.faultCategory} status=${r.status} reason=${r.reasonDetail} deltaMs=${r.durationDeltaMs ?? 'n/a'} hint=${r.hint}`);
    }
  }
  return lines.join('\n').replace(URL_LIKE_RE, '[redacted-url]').replace(SECRET_FRAGMENT_RE, '[redacted]');
}

function parseCliArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function writeTextFile(filePath, content) {
  const full = resolve(filePath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const cmd = args._[0];
  const fixturePath = args.fixture || 'tests/fixtures/historical-playback-failures.json';
  const fixture = JSON.parse(readFileSync(resolve(fixturePath), 'utf8'));

  if (cmd === 'export') {
    const exported = exportApkPlaybackInput(fixture, {
      batchId: args.batch || 'r32-retest-01',
      mode: args.mode || 'pick'
    });
    const out = JSON.stringify(exported, null, 2);
    if (args.out) writeTextFile(args.out, `${out}\n`);
    else console.log(out);
    return;
  }

  if (cmd === 'verify') {
    const logText = args.log ? readFileSync(resolve(args.log), 'utf8') : null;
    const evidence = args.evidence ? JSON.parse(readFileSync(resolve(args.evidence), 'utf8')) : null;
    const report = verifyRegressionBatch({
      fixture,
      logText,
      evidence,
      batchId: typeof args.batch === 'string' ? args.batch : null,
      selfCheckHistorical: Boolean(args['self-check-historical'])
    });
    const summary = formatSummaryText(report);
    if (args['out-json']) {
      writeTextFile(args['out-json'], `${JSON.stringify(report, null, 2)}\n`);
    }
    if (args['out-summary']) {
      writeTextFile(args['out-summary'], `${summary}\n`);
    }
    console.log(summary);
    if (!report.ok) process.exitCode = 1;
    return;
  }

  console.error('Usage: node scripts/verify-playback-regression.mjs <export|verify> --fixture <path> [--log <path> | --evidence <path>] [--batch <id>] [--out <path>] [--out-json <path>] [--out-summary <path>] [--self-check-historical]');
  process.exitCode = 2;
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main();
}
