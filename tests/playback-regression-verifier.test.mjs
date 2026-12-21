import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  exportApkPlaybackInput,
  formatSummaryText,
  sanitizeDesensitizedHint,
  validateFixture,
  verifyRegressionBatch
} from '../scripts/verify-playback-regression.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const FIXTURE_PATH = join(REPO_ROOT, 'tests', 'fixtures', 'historical-playback-failures.json');

const MINI_FIXTURE = {
  schemaVersion: 1,
  historicalResultsDoNotAutoPass: true,
  samples: [
    { id: 101, source: 'netease', r23Seq: 1, name: 'PassSong', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' },
    { id: 102, source: 'netease', r23Seq: 2, name: 'ControlSong', artist: 'B', expectedDurationMs: 180000, sourceRounds: ['R25'], faultCategory: 'control' },
    { id: 103, source: 'netease', r23Seq: 3, name: 'MismatchSong', artist: 'C', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'version_mismatch' }
  ]
};

test('historical failure fixture satisfies schema, dedup, coverage, and zero-secret rules', () => {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  const check = validateFixture(fixture);
  assert.equal(check.valid, true, check.errors.join('; '));
  assert.equal(fixture.historicalResultsDoNotAutoPass, true);
  assert.ok(fixture.samples.length >= 14 && fixture.samples.length <= 20);

  const ids = new Set(fixture.samples.map((s) => s.id));
  assert.equal(ids.size, fixture.samples.length);
  for (const requiredId of [
    3452898433, 1394617453, 3383947322, 3445505050, 3467083068,
    2717089390, 1334270252,
    1442253642, 21924988, 560780790,
    2096364214
  ]) {
    assert.ok(ids.has(requiredId), `Missing required sample ID ${requiredId}`);
  }

  const exported = exportApkPlaybackInput(fixture, { batchId: 'r32-test-01' });
  assert.equal(exported.sampleCount, fixture.samples.length);
  assert.equal(exported.offlineOnly, true);
  assert.equal(exported.batchId, 'r32-test-01');
  assert.equal(exported.items[0].mode, 'pick');

  // Rejects forbidden URL and cookie keys.
  assert.equal(
    validateFixture({
      samples: [{
        id: 1, name: 'Bad', artist: 'X', expectedDurationMs: 100000,
        sourceRounds: ['R25'], faultCategory: 'timeout', url: 'https://evil.example/a.mp3'
      }]
    }).valid,
    false
  );
});

test('verifier passes clean playback and separates controls and version mismatches on full denominator', () => {
  const log = [
    'QA23 1000 BATCH_START b1',
    'QA23 1100 PICK 1 101 pick 200000',
    'QA23 1800 STORE 101 ok',
    'QA24 2000 AUDIO 101 1900 200500',
    'QA23 2600 RESULT 1 101 pick progress 1500 200.500 0.900 cat=unblock,plat=kuwo',
    'QA23 3000 PICK 2 102 pick 180000',
    'QA23 3300 STORE 102 ok',
    'QA24 3500 AUDIO 102 3400 180000',
    'QA23 4100 RESULT 2 102 pick progress 1100 180.000 0.800 cat=official,plat=official',
    'QA23 5000 PICK 3 103 pick 200000',
    'QA23 5300 STORE 103 ok',
    'QA24 5600 AUDIO 103 5500 212000',
    'QA23 6200 RESULT 3 103 pick progress 1200 212.000 0.820 cat=unblock,plat=migu',
    'QA23 6300 SAMPLES 3 3'
  ].join('\n');

  const report = verifyRegressionBatch({ fixture: MINI_FIXTURE, logText: log, batchId: 'b1' });
  assert.equal(report.ok, true);
  assert.equal(report.summary.total, 3);
  assert.equal(report.summary.confirmed, 2);
  assert.equal(report.summary.versionMismatch, 1);
  assert.equal(report.controls.confirmed, 1);
  assert.equal(report.historicalFailures.confirmed, 1);
  assert.equal(report.rows[0].playoutMs, 800);
  assert.equal(report.rows[2].status, 'version_mismatch');
  assert.equal(report.suspectedVersionMismatches.length, 1);
});

test('verifier catches residual/out-of-order audio, cross-song, stalled progress, store-only, trial, timeout, and missing', () => {
  const fixture = {
    schemaVersion: 1,
    samples: [
      { id: 1, name: 'Residual', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' },
      { id: 2, name: 'CrossSong', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' },
      { id: 3, name: 'Missing', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' },
      { id: 4, name: 'Stalled', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' },
      { id: 5, name: 'StoreOnly', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' },
      { id: 6, name: 'Trial', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' },
      { id: 7, name: 'TimedOut', artist: 'A', expectedDurationMs: 200000, sourceRounds: ['R25'], faultCategory: 'timeout' }
    ]
  };

  const log = [
    'QA23 100 BATCH_START neg',
    // #1 residual pre-pick playoutStartMs (950 < pickTs 1000)
    'QA23 1000 PICK 1 1 pick 200000',
    'QA23 1200 STORE 1 ok',
    'QA24 1400 AUDIO 1 950 200000',
    'QA23 2000 RESULT 1 1 pick progress 1000 200.000 0.800 cat=official,plat=official',
    // #2 cross-song AUDIO inside window
    'QA23 3000 PICK 2 2 pick 200000',
    'QA23 3200 STORE 2 ok',
    'QA24 3400 AUDIO 999 3350 200000',
    'QA23 4000 RESULT 2 2 pick progress 1000 200.000 0.800 cat=official,plat=official',
    // #3 missing (no PICK event)
    // #4 stalled progress (posSec 0.30 < 0.65)
    'QA23 5000 PICK 4 4 pick 200000',
    'QA23 5200 STORE 4 ok',
    'QA24 5400 AUDIO 4 5350 200000',
    'QA23 6000 RESULT 4 4 pick progress 1000 200.000 0.300 cat=official,plat=official',
    // #5 store-only without AUDIO
    'QA23 7000 PICK 5 5 pick 200000',
    'QA23 7200 STORE 5 ok',
    'QA23 8000 RESULT 5 5 pick progress 1000 200.000 0.800 cat=official,plat=official',
    // #6 trial/truncated audio (30s vs 200s)
    'QA23 9000 PICK 6 6 pick 200000',
    'QA23 9200 STORE 6 ok',
    'QA24 9400 AUDIO 6 9350 30000',
    'QA23 10000 RESULT 6 6 pick progress 1000 30.000 0.800 cat=unblock,plat=kuwo',
    // #7 explicit timeout
    'QA23 11000 PICK 7 7 pick 200000',
    'QA23 27500 RESULT 7 7 pick timeout 16500 0 0 none',
    // Rapid-switch tail after SAMPLES must NOT affect sample #1-#7
    'QA23 28000 SAMPLES 7 0',
    'QA24 28100 AUDIO 1 28050 200000'
  ].join('\n');

  const report = verifyRegressionBatch({ fixture, logText: log, batchId: 'neg' });
  const byId = new Map(report.rows.map((r) => [r.id, r]));
  assert.equal(report.summary.total, 7);
  assert.equal(report.summary.confirmed, 0);
  assert.equal(byId.get(1).status, 'unconfirmed');
  assert.equal(byId.get(2).status, 'failed');
  assert.equal(byId.get(2).reasonDetail, 'cross_song');
  assert.equal(byId.get(3).status, 'missing');
  assert.equal(byId.get(4).status, 'unconfirmed');
  assert.equal(byId.get(4).reasonDetail, 'progress_stalled');
  assert.equal(byId.get(5).status, 'unconfirmed');
  assert.equal(byId.get(5).reasonDetail, 'no_valid_audio_playout_in_window');
  assert.equal(byId.get(6).status, 'failed');
  assert.equal(byId.get(6).reasonDetail, 'trial_or_truncated');
  assert.equal(byId.get(7).status, 'failed');
  assert.equal(byId.get(7).reasonDetail, 'timeout');
});

test('multi-batch requires explicit batch id and duplicate attempts never cherry-pick passing run', () => {
  const multiLog = [
    'QA23 100 BATCH_START run-a',
    'QA23 200 PICK 1 101 pick 200000',
    'QA23 900 RESULT 1 101 pick timeout 700 0 0 none',
    'QA23 1000 SAMPLES 1 0',
    'QA23 2000 BATCH_START run-b',
    'QA23 2100 PICK 1 101 pick 200000',
    'QA23 2300 STORE 101 ok',
    'QA24 2500 AUDIO 101 2450 200000',
    'QA23 3000 RESULT 1 101 pick progress 900 200.000 0.800 cat=official,plat=official',
    'QA23 3100 SAMPLES 1 1'
  ].join('\n');

  const noBatch = verifyRegressionBatch({ fixture: MINI_FIXTURE, logText: multiLog });
  assert.equal(noBatch.ok, false);
  assert.equal(noBatch.batchError, 'multiple_batches_require_explicit_batch_id');

  const runA = verifyRegressionBatch({ fixture: MINI_FIXTURE, logText: multiLog, batchId: 'run-a' });
  assert.equal(runA.rows[0].status, 'failed');
  const runB = verifyRegressionBatch({ fixture: MINI_FIXTURE, logText: multiLog, batchId: 'run-b' });
  assert.equal(runB.rows[0].status, 'confirmed');

  // Duplicate attempt inside the same batch must NOT pick the passing one.
  const dupLog = [
    'QA23 100 BATCH_START dup',
    'QA23 200 PICK 1 101 pick 200000',
    'QA23 500 RESULT 1 101 pick fail 300 0 0 none',
    'QA23 1000 PICK 2 101 pick 200000',
    'QA23 1200 STORE 101 ok',
    'QA24 1400 AUDIO 101 1350 200000',
    'QA23 2000 RESULT 2 101 pick progress 1000 200.000 0.800 cat=official,plat=official'
  ].join('\n');
  const dupReport = verifyRegressionBatch({ fixture: MINI_FIXTURE, logText: dupLog, batchId: 'dup' });
  assert.equal(dupReport.rows[0].status, 'unconfirmed');
  assert.equal(dupReport.rows[0].reasonDetail, 'duplicate_attempt_in_batch');
});

test('structured evidence input, secret/URL redaction, and CLI export/verify work offline', () => {
  assert.equal(
    sanitizeDesensitizedHint('cat=unblock,plat=kuwo,url=https://secret.example/a.mp3,MUSIC_U=abc123'),
    'cat=unblock,plat=kuwo'
  );

  const evidence = {
    batchId: 'ev-1',
    records: [
      {
        seq: 1, id: 101, pickTs: 1000, resultTs: 2500, storeStatus: 'ok', resultReason: 'progress',
        posSec: 0.9, durSec: 200, hint: 'cat=unblock,plat=migu,https://leak.example/x.mp3,token=xyz',
        audioEvents: [{ songId: 101, ts: 1900, playoutStartMs: 1850, durMs: 200000 }]
      }
    ]
  };
  const report = verifyRegressionBatch({ fixture: MINI_FIXTURE, evidence });
  const summary = formatSummaryText(report);
  assert.equal(report.rows[0].status, 'confirmed');
  assert.equal(report.rows[0].hint, 'cat=unblock,plat=migu');
  assert.ok(!summary.includes('https://'));
  assert.ok(!summary.includes('token='));

  const dir = mkdtempSync(join(tmpdir(), 'naiwa-r31-cli-'));
  try {
    const evFile = join(dir, 'evidence.json');
    const expFile = join(dir, 'export.json');
    const outJson = join(dir, 'report.json');
    const outSum = join(dir, 'summary.txt');
    writeFileSync(evFile, JSON.stringify(evidence), 'utf8');

    execFileSync(process.execPath, [
      join(REPO_ROOT, 'scripts', 'verify-playback-regression.mjs'),
      'export', '--fixture', FIXTURE_PATH, '--out', expFile, '--batch', 'cli-b1'
    ]);
    const expParsed = JSON.parse(readFileSync(expFile, 'utf8'));
    assert.equal(expParsed.batchId, 'cli-b1');

    execFileSync(process.execPath, [
      join(REPO_ROOT, 'scripts', 'verify-playback-regression.mjs'),
      'verify', '--fixture', FIXTURE_PATH, '--evidence', evFile,
      '--out-json', outJson, '--out-summary', outSum
    ]);
    const repParsed = JSON.parse(readFileSync(outJson, 'utf8'));
    assert.equal(repParsed.summary.total, 18);
    assert.equal(repParsed.summary.missing, 18);
    assert.ok(!readFileSync(outSum, 'utf8').includes('https://'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R46 paired 100-track fixture enforces uniqueness, durations, 18-track overlap, fixed order, pick mode, and full denominator', () => {
  const pairedPath = join(REPO_ROOT, 'tests', 'fixtures', 'paired-100-samples.json');
  const paired = JSON.parse(readFileSync(pairedPath, 'utf8'));
  const hist18 = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

  const check = validateFixture(paired);
  assert.equal(check.valid, true, check.errors.join('; '));
  assert.equal(paired.historicalResultsDoNotAutoPass, true);
  assert.equal(paired.defaultMode, 'pick');
  assert.deepEqual(paired.pairedBatches, ['r47-nogd', 'r48-default']);
  assert.equal(paired.samples.length, 100);

  const ids = new Set(paired.samples.map((s) => s.id));
  const seqs = new Set(paired.samples.map((s) => s.r23Seq));
  assert.equal(ids.size, 100);
  assert.equal(seqs.size, 100);
  for (let i = 1; i <= 100; i++) {
    assert.ok(seqs.has(i), `Missing r23Seq=${i}`);
  }
  for (const s of paired.samples) {
    assert.equal(typeof s.name, 'string');
    assert.ok(s.name.trim().length > 0);
    assert.equal(typeof s.artist, 'string');
    assert.ok(s.artist.trim().length > 0);
    assert.ok(Number.isInteger(s.expectedDurationMs) && s.expectedDurationMs > 0, `Invalid dt for ${s.id}`);
    assert.equal(s.mode, 'pick');
  }

  // Exact 18/18 overlap with unchanged historical-playback-failures.json
  assert.equal(hist18.samples.length, 18);
  for (const h of hist18.samples) {
    assert.ok(ids.has(h.id), `Missing historical track id=${h.id}`);
  }

  // Priority order: #82, #87, #89 -> remaining R42 8-track failure group -> 2 controls
  assert.deepEqual(
    paired.samples.slice(0, 10).map((s) => s.r23Seq),
    [82, 87, 89, 23, 53, 68, 91, 88, 14, 22]
  );

  // Export for r47-nogd keeps identical 100-track pick sequence
  const exported = exportApkPlaybackInput(paired, { batchId: 'r47-nogd' });
  assert.equal(exported.sampleCount, 100);
  assert.equal(exported.batchId, 'r47-nogd');
  assert.ok(exported.items.every((item) => item.mode === 'pick'));

  // Missing tracks still count toward the full 100-track denominator (never shrink denominator)
  const s1 = paired.samples[0];
  const s2 = paired.samples[1];
  const partialLog = [
    'QA46 1000 BATCH_START r47-nogd',
    `QA46 1100 PICK 1 ${s1.id} pick ${s1.expectedDurationMs}`,
    `QA46 1500 STORE ${s1.id} ok`,
    `QA46 1800 AUDIO ${s1.id} 1700 ${s1.expectedDurationMs}`,
    `QA46 4400 RESULT 1 ${s1.id} pick progress 3300 ${(s1.expectedDurationMs / 1000).toFixed(3)} 2.100 cat=unblock,plat=kuwo`,
    `QA46 5000 PICK 2 ${s2.id} pick ${s2.expectedDurationMs}`,
    `QA46 5400 STORE ${s2.id} ok`,
    `QA46 5700 AUDIO ${s2.id} 5600 ${s2.expectedDurationMs}`,
    `QA46 8300 RESULT 2 ${s2.id} pick progress 3300 ${(s2.expectedDurationMs / 1000).toFixed(3)} 2.000 cat=unblock,plat=migu`,
    'QA46 8400 SAMPLES 100 2'
  ].join('\n');
  const report = verifyRegressionBatch({ fixture: paired, logText: partialLog, batchId: 'r47-nogd' });
  assert.equal(report.ok, true);
  assert.equal(report.summary.total, 100);
  assert.equal(report.summary.confirmed, 2);
  assert.equal(report.summary.missing, 98);
});
