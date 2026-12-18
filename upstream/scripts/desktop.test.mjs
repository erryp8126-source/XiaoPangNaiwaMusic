import assert from 'node:assert/strict';
import { findWindowsFeed } from '../src/main/modules/windowsRelease.ts';
import {
  SECRET_KEY_QUICK_SYNC_CODE, SECRET_KEY_GITHUB_TOKEN, SECRET_KEY_WEBDAV_PASSWORD,
  persistCloudSyncConfigSecurely, hydrateAndMigrateCloudSyncConfig, persistSwitchedSyncCodeAsync
} from '../src/renderer/utils/cloudSyncSecrets.ts';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { listenForMusicRequests } from '../src/main/desktopMusicServer.ts';
import { detectAudioExtension, serveLocalAudio } from '../src/main/modules/localAudio.ts';
import { createSecureSecretVault, MAX_SECRET_VALUE_LENGTH } from '../src/main/modules/secureSecretVault.ts';

const devOrigin = 'http://127.0.0.1:5173';
const foreignOrigin = 'https://example.org';

test('缓存和下载按文件内容识别音频，拒绝错误页与短试听，保留短作品', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'audio.tmp');
  await writeFile(file, '<html>Service unavailable</html>');
  await assert.rejects(detectAudioExtension(file));
  // 8 kHz 单声道 PCM，52 秒。
  const size = 8000 * 52;
  const wav = Buffer.alloc(44 + size);
  wav.write('RIFF');
  wav.writeUInt32LE(size + 36, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(size, 40);
  await writeFile(file, wav);
  assert.equal(await detectAudioExtension(file, 52000), '.wav');
  assert.equal(await detectAudioExtension(file, 90000), '.wav');
  await assert.rejects(detectAudioExtension(file, 270000), /时长明显不足/);
});

async function startWithOccupiedPort(t, origin) {
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  t.after(() => occupied[Symbol.asyncDispose]());
  const port = occupied.address().port;
  const api = await listenForMusicRequests(port, () => ({}), origin);
  t.after(() => api.server[Symbol.asyncDispose]());
  assert.equal(api.server.address().address, '127.0.0.1');
  assert.notEqual(api.server.address().port, port);
  return api;
}

test('端口被占用时分配可用回环地址，健康检查要求当前进程的令牌', async (t) => {
  const { baseURL, token } = await startWithOccupiedPort(t);
  const url = baseURL + '/health';
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { 'X-Alger-Token': 'wrong' } })).status, 401);
  const headers = { Origin: 'null', 'X-Alger-Token': token };
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), 'null');
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal((await fetch(url, { headers, method: 'DELETE' })).status, 405);
  for (const Origin of [devOrigin, foreignOrigin]) {
    const denied = await fetch(url, { headers: { ...headers, Origin } });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.has('access-control-allow-origin'), false);
  }
});

test('开发端允许预检，实际请求仍需鉴权且经过共享路由的请求体验证', async (t) => {
  const { baseURL, token } = await startWithOccupiedPort(t, devOrigin);
  const url = baseURL + '/cloudsearch';
  const headers = { Origin: devOrigin, 'Content-Type': 'application/json' };
  const options = await fetch(url, { method: 'OPTIONS', headers });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('access-control-allow-origin'), devOrigin);
  assert.match(options.headers.get('access-control-allow-headers'), /x-alger-token/i);
  const post = (body) => fetch(url, { method: 'POST', headers, body });
  assert.equal((await post('{}')).status, 401);
  headers['X-Alger-Token'] = token;
  const invalid = await post('{');
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 400);
  assert.equal((await post('x'.repeat(64 * 1024 + 1))).status, 413);
});

async function localFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'naiwa-audio-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const audio = join(dir, '测试 #1 % 歌曲.WAV');
  const other = join(dir, '测试.txt');
  const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 128, 255]);
  await writeFile(audio, bytes);
  await writeFile(other, 'not audio');
  const localUrl = (file) => 'local:///' + encodeURIComponent(file);
  return { audio: localUrl(audio), other: localUrl(other), bytes };
}

test('本地音乐支持中文、特殊字符、HEAD 和完整的二进制读取', async (t) => {
  const { audio, bytes } = await localFixture(t);
  const head = await serveLocalAudio(new Request(audio, { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal(head.headers.get('content-type'), 'audio/wav');
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  const full = await serveLocalAudio(new Request(audio, { headers: { Origin: 'null' } }));
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('access-control-allow-origin'), 'null');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
});

test('拖动播放进度时按字节读取指定区段，越界或不可解析的区间返回 416', async (t) => {
  const { audio, bytes } = await localFixture(t);
  const read = (Range) => serveLocalAudio(new Request(audio, { headers: { Range } }));
  for (const [range, start, end] of [
    ['bytes=1-4', 1, 4],
    ['bytes=0-0', 0, 0],
    ['bytes=5-', 5, 7],
    ['bytes=-2', 6, 7],
    ['bytes=3-99', 3, 7]
  ]) {
    const response = await read(range);
    assert.equal(response.status, 206, range);
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${end}/${bytes.length}`);
    assert.equal(response.headers.get('content-length'), String(end - start + 1));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes.subarray(start, end + 1));
  }
  for (const range of ['bytes=8-', 'bytes=3-1', 'bytes=-', 'bytes=0-2,4-5']) {
    const response = await read(range);
    assert.equal(response.status, 416, range);
    assert.equal(response.headers.get('content-range'), 'bytes */8');
    assert.equal(response.body, null);
  }
});

test('本地协议拒绝非音频、相对路径、其他来源与写请求', async (t) => {
  const { audio, other } = await localFixture(t);
  for (const url of [other, 'local:///relative.mp3']) {
    assert.equal((await serveLocalAudio(new Request(url))).status, 403);
  }
  const request = (Origin) => new Request(audio, { method: 'HEAD', headers: { Origin } });
  assert.equal((await serveLocalAudio(request(foreignOrigin))).status, 403);
  assert.equal((await serveLocalAudio(request(devOrigin))).status, 403);
  assert.equal((await serveLocalAudio(request(devOrigin), devOrigin)).status, 200);
  assert.equal((await serveLocalAudio(new Request(audio, { method: 'POST' }))).status, 405);
});

function createMockSafeStorageBackend(available = true) {
  const prefix = Buffer.from('MOCK_DPAPI_V1:');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText) => Buffer.concat([prefix, Buffer.from(plainText, 'utf8')]),
    decryptString: (encrypted) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('Invalid ciphertext header');
      }
      return encrypted.subarray(prefix.length).toString('utf8');
    }
  };
}

test('桌面端系统安全存储支持加密落盘、重启后回读与删除，绝不存明文口令', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'naiwa-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vaultFile = join(dir, 'cloud-sync-secrets.v1.json');
  const backend = createMockSafeStorageBackend(true);
  const vault1 = createSecureSecretVault({ filePath: vaultFile, cryptoBackend: backend });

  assert.equal(vault1.isAvailable(), true);
  assert.equal(vault1.setSecret('cloud_sync_quick_code', 'Naiwa-Desktop-Sync-9988'), true);
  assert.equal(vault1.setSecret('cloud_sync_webdav_password', 'dav-secret-123'), true);

  // Raw file on disk must never contain plaintext secrets
  const diskJson = await readFile(vaultFile, 'utf8');
  assert.equal(diskJson.includes('Naiwa-Desktop-Sync-9988'), false);
  assert.equal(diskJson.includes('dav-secret-123'), false);

  // Fresh vault instance (simulating app restart) decrypts accurately
  const vault2 = createSecureSecretVault({ filePath: vaultFile, cryptoBackend: backend });
  assert.equal(vault2.getSecret('cloud_sync_quick_code'), 'Naiwa-Desktop-Sync-9988');
  assert.equal(vault2.getSecret('cloud_sync_webdav_password'), 'dav-secret-123');

  // Empty value or removeSecret clears secret across reload
  assert.equal(vault2.removeSecret('cloud_sync_webdav_password'), true);
  assert.equal(vault2.setSecret('cloud_sync_quick_code', ''), true);
  const vault3 = createSecureSecretVault({ filePath: vaultFile, cryptoBackend: backend });
  assert.equal(vault3.getSecret('cloud_sync_quick_code'), '');
  assert.equal(vault3.getSecret('cloud_sync_webdav_password'), '');
});

test('桌面端系统安全存储拒绝非法 key/超长值，且在系统加密不可用或文件损坏时安全失败', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'naiwa-vault-err-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vaultFile = join(dir, 'cloud-sync-secrets.v1.json');

  // Encryption unavailable -> fail closed, refuse to write plaintext
  const unavailableVault = createSecureSecretVault({
    filePath: vaultFile,
    cryptoBackend: createMockSafeStorageBackend(false)
  });
  assert.equal(unavailableVault.isAvailable(), false);
  assert.equal(unavailableVault.setSecret('cloud_sync_quick_code', 'Secret-1'), false);
  assert.equal(unavailableVault.getSecret('cloud_sync_quick_code'), '');

  // Reject non-allowlisted key and oversized value
  const okVault = createSecureSecretVault({
    filePath: vaultFile,
    cryptoBackend: createMockSafeStorageBackend(true)
  });
  assert.equal(okVault.setSecret('arbitrary_untrusted_key', 'abc'), false);
  assert.equal(okVault.getSecret('arbitrary_untrusted_key'), '');
  assert.equal(
    okVault.setSecret('cloud_sync_quick_code', 'a'.repeat(MAX_SECRET_VALUE_LENGTH + 1)),
    false
  );

  // Corrupt JSON / undecryptable entry returns empty string safely
  await writeFile(vaultFile, '{broken-json', 'utf8');
  assert.equal(okVault.getSecret('cloud_sync_quick_code'), '');

  await writeFile(
    vaultFile,
    JSON.stringify({ version: 1, entries: { cloud_sync_quick_code: 'bm90LWEtdmFsaWQtY2lwaGVy' } }),
    'utf8'
  );
  assert.equal(okVault.getSecret('cloud_sync_quick_code'), '');
});

test('保险箱损坏或版本不兼容时先保留原文件，多次备份互不覆盖', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-backup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = 'cloud-sync-secrets.v1.json';
  const filePath = join(dir, name);
  const vault = createSecureSecretVault({ filePath, cryptoBackend: createMockSafeStorageBackend() });
  t.mock.method(Date, 'now', () => 123456);
  const broken = '{"version":1,"entries":';
  await writeFile(filePath, broken);
  assert.equal(vault.setSecret(SECRET_KEY_QUICK_SYNC_CODE, 'new-code'), true);
  assert.equal(vault.getSecret(SECRET_KEY_QUICK_SYNC_CODE), 'new-code');
  const future = JSON.stringify({ version: 2, entries: {} });
  await writeFile(filePath, future);
  assert.equal(vault.removeSecret(SECRET_KEY_QUICK_SYNC_CODE), true);
  assert.equal(await readFile(filePath + '.corrupt-123456', 'utf8'), broken);
  assert.equal(await readFile(filePath + '.corrupt-123457', 'utf8'), future);
});

test('保险箱重命名失败时保留原文件，清理临时文件，备份失败时禁止增删', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-rename-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'vault.json');
  const vault = createSecureSecretVault({ filePath, cryptoBackend: createMockSafeStorageBackend() });
  assert.equal(vault.setSecret(SECRET_KEY_QUICK_SYNC_CODE, 'original'), true);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('rename failed'); });
  assert.equal(vault.setSecret(SECRET_KEY_QUICK_SYNC_CODE, 'new'), false);
  assert.equal(vault.getSecret(SECRET_KEY_QUICK_SYNC_CODE), 'original');
  assert.deepEqual(await readdir(dir), ['vault.json']);
  await writeFile(filePath, '{broken');
  assert.equal(vault.setSecret(SECRET_KEY_GITHUB_TOKEN, 'token'), false);
  assert.equal(vault.removeSecret(SECRET_KEY_QUICK_SYNC_CODE), false);
  rename.mock.restore();
  assert.equal(await readFile(filePath, 'utf8'), '{broken');
  assert.deepEqual(await readdir(dir), ['vault.json']);
});

test('旧凭据逐项迁移，失败保留旧值，保存配置和切换口令不会泄露新值或抹掉失败项', async () => {
  const original = {
    quick: { syncCode: 'legacy-code' },
    github: { token: 'legacy-token' },
    webdav: { password: 'legacy-password' }
  };
  let stored = JSON.stringify(original);
  let warnings = 0;
  const secrets = new Map();
  let retry = false;
  const secretStore = {
    getSecret: key => secrets.get(key) || '',
    setSecret(key, value) {
      if (!retry && key === SECRET_KEY_GITHUB_TOKEN) return false;
      if (!retry && key === SECRET_KEY_WEBDAV_PASSWORD) throw new Error('locked');
      secrets.set(key, value);
      return true;
    },
    setSecretAsync: async (key, value) => secretStore.setSecret(key, value),
    getSecretAsync: async key => secretStore.getSecret(key)
  };
  const options = {
    isNativeEnv: true, secretStore,
    readStorage: () => stored,
    writeStorage: json => { stored = json; },
    onPersistenceError: () => warnings++
  };
  const load = () => hydrateAndMigrateCloudSyncConfig({
    ...options, defaultConfig: { quick: {}, webdav: {}, github: {} }, rawStoredJson: stored
  });
  const config = load();
  assert.deepEqual(config, original);
  assert.equal(warnings, 1);
  const remaining = { ...original, quick: { syncCode: '' } };
  assert.deepEqual(JSON.parse(stored), remaining);
  config.github.token = 'new-token';
  const sanitized = persistCloudSyncConfigSecurely({ ...options, config });
  assert.equal(warnings, 2);
  assert.equal(JSON.parse(sanitized).github.token, '');
  assert.deepEqual(JSON.parse(stored), remaining);
  assert.equal(await persistSwitchedSyncCodeAsync({ ...options, config, newCode: 'new-code' }), true);
  assert.deepEqual(JSON.parse(stored), remaining);
  retry = true;
  assert.deepEqual(load(), { ...original, quick: { syncCode: 'new-code' } });
  assert.equal(secrets.get(SECRET_KEY_GITHUB_TOKEN), 'legacy-token');
  assert.equal(secrets.get(SECRET_KEY_WEBDAV_PASSWORD), 'legacy-password');
  assert.deepEqual(JSON.parse(stored), {
    quick: { syncCode: '' }, github: { token: '' }, webdav: { password: '' }
  });
  assert.equal(warnings, 2);
});

test('凭据读取异常不影响其他迁移，主动清空后不再恢复旧明文', () => {
  let stored = JSON.stringify({ quick: { syncCode: 'old' }, github: { token: 'old-token' } });
  let warnings = 0;
  const options = {
    isNativeEnv: true,
    readStorage: () => stored,
    writeStorage: json => { stored = json; },
    onPersistenceError: () => warnings++,
    secretStore: {
      getSecret: () => { throw new Error('locked'); },
      setSecret: key => key === SECRET_KEY_GITHUB_TOKEN,
      removeSecret: () => false
    }
  };
  const config = hydrateAndMigrateCloudSyncConfig({
    ...options, rawStoredJson: stored, defaultConfig: { quick: {}, github: {}, webdav: {} }
  });
  assert.equal(warnings, 1);
  assert.equal(JSON.parse(stored).quick.syncCode, 'old');
  assert.equal(JSON.parse(stored).github.token, '');
  config.quick.syncCode = '';
  persistCloudSyncConfigSecurely({ ...options, config });
  assert.equal(warnings, 2);
  assert.equal(JSON.parse(stored).quick.syncCode, '');
});

test('桌面加密不可用时保留旧口令，Web 端仍清除旧明文', () => {
  const secretStore = createSecureSecretVault({
    filePath: 'unused', cryptoBackend: createMockSafeStorageBackend(false)
  });
  let stored = JSON.stringify({ quick: { syncCode: 'old' } });
  let warnings = 0;
  for (const isNativeEnv of [true, false]) {
    hydrateAndMigrateCloudSyncConfig({
      rawStoredJson: stored, defaultConfig: { quick: {}, github: {}, webdav: {} },
      isNativeEnv, secretStore, writeStorage: json => { stored = json; },
      onPersistenceError: () => warnings++
    });
    assert.equal(JSON.parse(stored).quick.syncCode, isNativeEnv ? 'old' : '');
    assert.equal(warnings, 1);
  }
});

test('云同步口令从渲染端写入桌面保险箱，旧键可读可清除，写入失败有反馈', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vault-roundtrip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'vault.json');
  const cryptoBackend = createMockSafeStorageBackend(true);
  const open = () => createSecureSecretVault({ filePath, cryptoBackend });
  const config = { quick: { syncCode: 'test-code' }, github: {}, webdav: {} };
  let stored;
  let errors = 0;
  const params = { config, isNativeEnv: true, writeStorage: value => { stored = value; },
    onPersistenceError: () => errors++ };
  persistCloudSyncConfigSecurely({ ...params, secretStore: open() });
  assert.ok(!stored.includes('test-code'));
  assert.equal(hydrateAndMigrateCloudSyncConfig({ ...params, defaultConfig: config,
    rawStoredJson: stored, secretStore: open() }).quick.syncCode, 'test-code');
  assert.equal(errors, 0);
  const legacy = cryptoBackend.encryptString('old-code').toString('base64');
  await writeFile(filePath, JSON.stringify({ version: 1, entries: { cloud_sync_quick_sync_code: legacy } }));
  assert.equal(open().getSecret(SECRET_KEY_QUICK_SYNC_CODE), 'old-code');
  assert.equal(open().removeSecret(SECRET_KEY_QUICK_SYNC_CODE), true);
  assert.equal(open().getSecret(SECRET_KEY_QUICK_SYNC_CODE), '');
  persistCloudSyncConfigSecurely({ ...params, secretStore: { ...open(), setSecret: () => false } });
  assert.equal(errors, 1);
  assert.ok(!stored.includes('test-code'));
});

test('Windows 更新跳过移动发行、预发行和缺失清单的版本，跨页选择匹配的下载目录', async () => {
  const stable = { tag_name: 'v1.2.0', assets: [{ name: 'latest.yml' }, { name: 'Setup.exe' }] };
  const mobile = { tag_name: 'v1.3.0', assets: [{ name: 'app.apk' }] };
  let pages = 0;
  const feed = await findWindowsFeed(async url => {
    pages++;
    assert.equal(new URL(url).searchParams.get('page'), String(pages));
    return Response.json(pages === 1 ? Array(50).fill(mobile) : [
      { ...stable, tag_name: '../invalid' }, { ...stable, prerelease: true },
      { ...stable, draft: true }, { ...stable, assets: [{ name: 'Setup.exe' }] }, stable
    ]);
  });
  assert.equal(pages, 2);
  assert.equal(feed, 'https://github.com/erryp8126-source/XiaoPangNaiwaMusic/releases/download/v1.2.0/');
  assert.equal(await findWindowsFeed(async () => Response.json([mobile])), null);
  await assert.rejects(findWindowsFeed(async () => new Response(null, { status: 503 })));
});
