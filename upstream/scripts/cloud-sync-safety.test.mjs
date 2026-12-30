import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  evaluateNativeSyncHostCheck,
  isTrustedGithubGistRawUrl,
  parseRemoteSyncJsonSnapshotResponse,
  validateSyncHttpsServerUrl
} from '../src/renderer/utils/cloudSyncTransportGuards.ts';
import {
  mergeCustomPlaylists,
  smartMergeCloudSnapshots
} from '../src/renderer/utils/cloudSyncMerge.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cloudSyncSource = fs.readFileSync(
  path.join(__dirname, '../src/renderer/store/modules/cloudSync.ts'),
  'utf8'
);

test('W1: isTrustedGithubGistRawUrl strictly restricts GitHub Gist raw_url before sending Bearer token', () => {
  assert.equal(
    isTrustedGithubGistRawUrl(
      'https://gist.githubusercontent.com/user/12345/raw/abcdef/xiaopang-music-sync-v1.json'
    ),
    true
  );
  assert.equal(
    isTrustedGithubGistRawUrl('https://GIST.GITHUBUSERCONTENT.COM:443/u/1/raw/sync.json'),
    true
  );

  for (const untrusted of [
    '',
    'http://gist.githubusercontent.com/u/1/raw/sync.json',
    'https://evil.example/gist.githubusercontent.com/sync.json',
    'https://gist.githubusercontent.com.evil.example/sync.json',
    'https://user:pass@gist.githubusercontent.com/u/1/raw/sync.json',
    'https://gist.githubusercontent.com:8443/u/1/raw/sync.json',
    'javascript:alert(1)',
    null,
    undefined
  ]) {
    assert.equal(
      isTrustedGithubGistRawUrl(untrusted),
      false,
      `expected untrusted raw_url to be rejected: ${String(untrusted)}`
    );
  }

  // Every truncated raw_url fetch in cloudSync.ts must be preceded by isTrustedGithubGistRawUrl.
  const rawUrlMatches = cloudSyncSource.match(/url:\s*remoteFile\.raw_url/g) || [];
  const guardMatches = cloudSyncSource.match(/isTrustedGithubGistRawUrl\(remoteFile\.raw_url\)/g) || [];
  assert.ok(rawUrlMatches.length >= 2, 'expected syncGithubGist and fetchRemoteSnapshotReadOnly raw_url paths');
  assert.equal(
    guardMatches.length,
    rawUrlMatches.length,
    'every remoteFile.raw_url request must validate host via isTrustedGithubGistRawUrl first'
  );
});

test('W2: WebDAV HTTP 200 non-JSON / HTML response aborts sync instead of overwriting remote backup', () => {
  // Captive portal / proxy HTML returning HTTP 200 must fail closed.
  const htmlRes = parseRemoteSyncJsonSnapshotResponse({
    provider: 'webdav',
    statusCode: 200,
    body: '<!doctype html><html><body>Captive Portal Login</body></html>',
    allow404Empty: true
  });
  assert.equal(htmlRes.ok, false);

  // Empty 200, truncated JSON, JSON array, JSON primitive must all fail closed.
  for (const badBody of ['', '   ', '{"schema":"broken', '[1,2,3]', '"ok"', 123, null, ['a']]) {
    const res = parseRemoteSyncJsonSnapshotResponse({
      provider: 'webdav',
      statusCode: 200,
      body: badBody,
      allow404Empty: true
    });
    assert.equal(res.ok, false, `expected HTTP 200 bad body to abort: ${JSON.stringify(badBody)}`);
  }

  // HTTP 404 legitimately means no remote backup exists yet.
  const notFound = parseRemoteSyncJsonSnapshotResponse({
    provider: 'webdav',
    statusCode: 404,
    body: 'Not Found',
    allow404Empty: true
  });
  assert.deepEqual(notFound, { ok: true, snapshot: null });

  // HTTP 403 / 401 / 500 fail with statusCode.
  for (const code of [401, 403, 500]) {
    const errRes = parseRemoteSyncJsonSnapshotResponse({
      provider: 'webdav',
      statusCode: code,
      body: 'Denied',
      allow404Empty: true
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.statusCode, code);
  }

  // HTTP 200 valid JSON object succeeds and returns snapshot.
  const validSnapshot = { schema: 'xiaopang-music-sync-v1', revision: 3, favoriteList: [101] };
  for (const provider of ['webdav', 'github']) {
    for (const bad of [{}, { error: 'busy' }, { ...validSnapshot, error: 'login' },
      { ...validSnapshot, schema: 'future' }, { ...validSnapshot, revision: -1 },
      { ...validSnapshot, customPlaylists: [{}] }, { ...validSnapshot, favoriteList: 'broken' }]) {
      for (const body of [bad, JSON.stringify(bad)]) {
        assert.equal(parseRemoteSyncJsonSnapshotResponse({ provider, statusCode: 200, body }).ok, false);
      }
    }
  }
  const okFromString = parseRemoteSyncJsonSnapshotResponse({
    provider: 'webdav',
    statusCode: 200,
    body: JSON.stringify(validSnapshot),
    allow404Empty: true
  });
  assert.deepEqual(okFromString, { ok: true, snapshot: validSnapshot });

  const okFromObj = parseRemoteSyncJsonSnapshotResponse({
    provider: 'webdav',
    statusCode: 200,
    body: validSnapshot,
    allow404Empty: true
  });
  assert.deepEqual(okFromObj, { ok: true, snapshot: validSnapshot });
});

test('W2: non-HTTPS sync URLs and native host check errors fail closed rather than approving', () => {
  assert.equal(validateSyncHttpsServerUrl('http://nas.local/dav').ok, false);
  assert.equal(validateSyncHttpsServerUrl('https://user:pass@dav.example.com/dav').ok, false);
  assert.equal(validateSyncHttpsServerUrl('https://dav.example.com/dav').ok, true);

  // Plaintext http:// must never be silently stripped into an empty approved list.
  const httpEval = evaluateNativeSyncHostCheck({
    activeRawUrls: ['http://nas.local/dav'],
    requireNonEmptyActiveUrls: true,
    bridgeResponse: { status: 'approved', pendingHosts: [], rejectedUrls: [] }
  });
  assert.equal(httpEval.ok, false);
  assert.equal(httpEval.status, 'rejected');

  // Bridge exception must fail closed (never approve).
  const errEval = evaluateNativeSyncHostCheck({
    activeRawUrls: ['https://dav.example.com/dav'],
    requireNonEmptyActiveUrls: true,
    bridgeError: new Error('bridge timeout')
  });
  assert.equal(errEval.ok, false);
  assert.equal(errEval.status, 'rejected');

  // Native rejectedUrls must fail closed even if pendingHosts is empty.
  const nativeRejected = evaluateNativeSyncHostCheck({
    activeRawUrls: ['https://192.168.1.2/dav'],
    requireNonEmptyActiveUrls: true,
    bridgeResponse: {
      ok: true,
      status: 'approved',
      pendingHosts: [],
      rejectedUrls: ['https://192.168.1.2/dav']
    }
  });
  assert.equal(nativeRejected.ok, false);
  assert.equal(nativeRejected.status, 'rejected');

  // Valid approved HTTPS passes cleanly.
  const approved = evaluateNativeSyncHostCheck({
    activeRawUrls: ['https://dav.example.com/dav'],
    requireNonEmptyActiveUrls: true,
    bridgeResponse: { ok: true, status: 'approved', pendingHosts: [], rejectedUrls: [] }
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, 'approved');
});

test('W3: duplicate custom playlists missing updatedAt do not resurrect deleted playlist tombstones', () => {
  const nowMs = 1_750_000_000_000;
  const deletedAt = nowMs - 10_000;

  // Direct mergeCustomPlaylists: both local and remote contain legacy playlist without updatedAt,
  // while remote carries a deletion tombstone. Must remain deleted.
  const directMerged = mergeCustomPlaylists(
    [{ id: 'pl-legacy', name: 'Old Playlist', tracks: [{ id: 1, name: 'Song 1' }] }],
    [{ id: 'pl-legacy', name: 'Old Playlist', tracks: [{ id: 2, name: 'Song 2' }] }],
    {
      remoteTombstones: { customPlaylists: { 'pl-legacy': deletedAt } },
      nowMs
    }
  );
  assert.deepEqual(directMerged, []);

  // Full smartMergeCloudSnapshots: must also keep playlist deleted and preserve tombstone.
  const baseSnap = {
    schema: 'xiaopang-music-sync-v1',
    revision: 2,
    clientUpdatedAt: deletedAt - 5_000,
    updatedAt: deletedAt - 5_000,
    deviceName: 'Device A',
    favoriteList: [],
    dislikeList: [],
    customPlaylists: [{ id: 'pl-legacy', name: 'Old Playlist', tracks: [{ id: 1 }] }]
  };
  const remoteSnap = {
    ...baseSnap,
    deviceName: 'Device B',
    clientUpdatedAt: deletedAt,
    updatedAt: deletedAt,
    customPlaylists: [{ id: 'pl-legacy', name: 'Old Playlist', tracks: [{ id: 2 }] }],
    tombstones: { customPlaylists: { 'pl-legacy': deletedAt } }
  };
  const merged = smartMergeCloudSnapshots(baseSnap, remoteSnap, nowMs);
  const first = smartMergeCloudSnapshots(baseSnap, baseSnap, nowMs);
  const delayed = smartMergeCloudSnapshots(JSON.parse(JSON.stringify(first)),
    { ...remoteSnap, customPlaylists: [] }, nowMs + 1000);
  assert.deepEqual(delayed.customPlaylists, []);
  assert.equal(delayed.tombstones.customPlaylists['pl-legacy'], deletedAt);
  assert.deepEqual(merged.customPlaylists, []);
  assert.equal(merged.tombstones?.customPlaylists?.['pl-legacy'], deletedAt);

  // Re-adding the playlist with an explicit newer updatedAt > deletedAt still wins.
  const readded = mergeCustomPlaylists(
    [
      {
        id: 'pl-legacy',
        name: 'Readded Playlist',
        tracks: [{ id: 3, name: 'Song 3' }],
        updatedAt: deletedAt + 5_000
      }
    ],
    [{ id: 'pl-legacy', name: 'Old Playlist', tracks: [] }],
    {
      remoteTombstones: { customPlaylists: { 'pl-legacy': deletedAt } },
      nowMs
    }
  );
  assert.equal(readded.length, 1);
  assert.equal(readded[0].name, 'Readded Playlist');
});
