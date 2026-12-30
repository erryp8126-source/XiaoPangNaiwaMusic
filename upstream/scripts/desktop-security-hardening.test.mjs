import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { buildDesktopCspHeader } from '../src/main/modules/desktopCsp.ts';
import {
  isAllowedStoreReadKey,
  isPathWithinDirectory,
  isSafeLocalPath,
  isUncOrDevicePath,
  resolveSafeChildPath,
  sanitizeFilename,
  sanitizeStoreWrite
} from '../src/main/modules/filePathSafety.ts';
import { isTrustedFrameUrl } from '../src/main/modules/ipcTrust.ts';
import { serveLocalAudio } from '../src/main/modules/localAudio.ts';
import {
  clampLxHttpTimeout,
  executeSafeLxHttpRequest,
  isBlockedLxDomain
} from '../src/main/modules/lxMusicHttpCore.ts';
import {
  createRemoteControlApp,
  normalizeRemoteControlConfig,
  sanitizeRemoteSongDto,
  startRemoteControlServer
} from '../src/main/modules/remoteControlApp.ts';
import { createRestrictedIpcRenderer } from '../src/shared/ipcChannels.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('E1: electron-store IPC allowlist blocks downloadedSongs/remoteControl forgery and validates schema', () => {
  assert.equal(isAllowedStoreReadKey('set'), true);
  assert.equal(isAllowedStoreReadKey('shortcuts'), true);
  assert.equal(isAllowedStoreReadKey('set.downloadPath'), true);
  for (const forbidden of [
    'downloadedSongs',
    'remoteControl',
    'allowedLocalAudioDirs',
    '__proto__',
    'constructor',
    ''
  ]) {
    assert.equal(isAllowedStoreReadKey(forbidden), false, `read should reject ${forbidden}`);
    assert.equal(
      sanitizeStoreWrite(forbidden, { evil: true }).ok,
      false,
      `write should reject ${forbidden}`
    );
  }

  // UNC path injection in downloadPath must be rejected
  assert.equal(
    sanitizeStoreWrite('set.downloadPath', '\\\\evil.example\\share\\music', undefined, 'win32').ok,
    false
  );
  assert.equal(
    sanitizeStoreWrite('set.downloadPath', 'C:\\Users\\demo\\Downloads', undefined, 'win32').ok,
    true
  );

  // Path traversal in downloadNameFormat must be rejected
  assert.equal(sanitizeStoreWrite('set.downloadNameFormat', '..\\..\\evil').ok, false);
  assert.equal(
    sanitizeStoreWrite('set.downloadNameFormat', '{songName} - {artistName}').ok,
    true
  );

  // Writing 'set' strips unknown/prototype keys and rejects invalid UNC paths while preserving valid ones
  const existingSet = {
    downloadPath: 'C:\\Music',
    diskCacheDir: 'C:\\Cache',
    proxyConfig: { enable: false, protocol: 'http', host: '127.0.0.1', port: 7890 }
  };
  const checked = sanitizeStoreWrite(
    'set',
    {
      musicQuality: 'lossless',
      downloadPath: '\\\\attacker\\smb',
      diskCacheDir: '\\\\attacker\\cache',
      downloadedSongs: { 'C:\\Windows\\win.ini': { path: 'C:\\Windows\\win.ini' } },
      remoteControl: { enabled: true },
      proxyConfig: { enable: true, protocol: 'javascript', host: '127.0.0.1\r\nEvil', port: 99999 },
      unknownInjectedKey: 'bad'
    },
    existingSet,
    'win32'
  );
  assert.equal(checked.ok, true);
  if (checked.ok) {
    const val = checked.value;
    assert.equal(val.musicQuality, 'lossless');
    assert.equal(val.downloadPath, 'C:\\Music');
    assert.equal(val.diskCacheDir, 'C:\\Cache');
    assert.equal('downloadedSongs' in val, false);
    assert.equal('remoteControl' in val, false);
    assert.equal('unknownInjectedKey' in val, false);
    assert.equal(val.proxyConfig.protocol, 'http');
    assert.equal(val.proxyConfig.host, '127.0.0.1');
    assert.equal(val.proxyConfig.port, 7890);
  }
});

test('E2: remote control binds 127.0.0.1 by default, requires pairing token, rejects cross-origin/DNS-rebinding, and trims DTO', async (t) => {
  const normalized = normalizeRemoteControlConfig({
    enabled: true,
    port: 99999,
    allowedIps: ['192.168.1.5', 'not-an-ip', '::ffff:192.168.1.6']
  });
  assert.equal(normalized.allowLan, false);
  assert.equal(normalized.port, 31888);
  assert.deepEqual(normalized.allowedIps, ['192.168.1.5', '192.168.1.6']);
  assert.ok(normalized.token.length >= 48);

  const commands = [];
  let actualPort = 0;
  const app = createRemoteControlApp({
    config: { ...normalized, port: 0 },
    getPort: () => actualPort,
    getLocalIps: () => ['192.168.1.20'],
    getIsPlaying: () => true,
    getCurrentSong: () => ({
      name: '七里香',
      ar: [{ name: '周杰伦' }],
      picUrl: 'https://p1.music.126.net/cover.jpg',
      playMusicUrl: 'local:///C:/Users/secret/song.mp3',
      path: 'C:\\Users\\secret\\song.mp3',
      selfHostedTrack: { serverId: 's1', token: 'secret-token' }
    }),
    onCommand: (shortcut) => {
      commands.push(shortcut);
      return true;
    }
  });

  const server = startRemoteControlServer(app, { port: 0, allowLan: false });
  await once(server, 'listening');
  t.after(() => server.close());

  const addr = server.address();
  assert.equal(addr.address, '127.0.0.1');
  actualPort = addr.port;
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  // Missing or wrong token -> 401
  assert.equal((await fetch(`${baseUrl}/api/status`)).status, 401);
  assert.equal(
    (await fetch(`${baseUrl}/api/status`, { headers: { 'X-Remote-Token': 'wrong-token' } })).status,
    401
  );

  // Cross-origin browser request -> 403 and NO wildcard CORS header
  const crossOrigin = await fetch(`${baseUrl}/api/status`, {
    headers: {
      Origin: 'https://evil.example',
      'X-Remote-Token': normalized.token
    }
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal(crossOrigin.headers.get('access-control-allow-origin'), null);

  // DNS rebinding Host header -> 403
  const rebindStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: actualPort,
        path: '/api/status',
        method: 'GET',
        headers: {
          Host: `evil.example:${actualPort}`,
          'X-Remote-Token': normalized.token
        }
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(rebindStatus, 403);

  // Valid token + same-origin -> 200 and strictly minimal DTO (no local path/playMusicUrl/selfHostedTrack)
  const okStatus = await fetch(`${baseUrl}/api/status`, {
    headers: {
      Origin: baseUrl,
      'X-Remote-Token': normalized.token
    }
  });
  assert.equal(okStatus.status, 200);
  const body = await okStatus.json();
  assert.equal(body.isPlaying, true);
  assert.deepEqual(body.currentSong, {
    name: '七里香',
    artists: [{ name: '周杰伦' }],
    picUrl: 'https://p1.music.126.net/cover.jpg'
  });
  assert.equal('playMusicUrl' in body.currentSong, false);
  assert.equal('path' in body.currentSong, false);
  assert.equal('selfHostedTrack' in body.currentSong, false);

  // Local/loopback cover URLs are stripped from DTO
  assert.equal(
    sanitizeRemoteSongDto({ name: 'Local', picUrl: 'http://127.0.0.1:30488/cover?token=abc' })?.picUrl,
    ''
  );

  // Valid POST control command works
  const toggleRes = await fetch(`${baseUrl}/api/toggle-play`, {
    method: 'POST',
    headers: { Origin: baseUrl, 'X-Remote-Token': normalized.token }
  });
  assert.equal(toggleRes.status, 200);
  assert.deepEqual(commands, ['togglePlay']);
});

test('E3: preload removes raw electronAPI/window.ipcRenderer, enforces allowlists, and desktop CSP blocks inline/eval scripts', async () => {
  const sent = [];
  const listeners = new Map();
  const fakeRaw = {
    send: (ch, ...args) => sent.push(['send', ch, args]),
    sendSync: (ch, ...args) => ['sync', ch, args],
    invoke: async (ch, ...args) => ['invoke', ch, args],
    on: (ch, fn) => listeners.set(ch, fn),
    once: (ch, fn) => listeners.set(ch, fn),
    removeListener: (ch) => listeners.delete(ch),
    removeAllListeners: (ch) => listeners.delete(ch)
  };
  const safeIpc = createRestrictedIpcRenderer(fakeRaw);

  // Allowed channels succeed
  safeIpc.send('minimize-window');
  assert.deepEqual(sent[0], ['send', 'minimize-window', []]);
  assert.deepEqual(safeIpc.sendSync('get-platform'), ['sync', 'get-platform', []]);
  assert.deepEqual(await safeIpc.invoke('get-downloads-path'), ['invoke', 'get-downloads-path', []]);

  // Listener receives undefined instead of raw IpcRendererEvent
  let capturedEvent = 'not-called';
  let capturedPayload = null;
  safeIpc.on('mini-mode', (evt, val) => {
    capturedEvent = evt;
    capturedPayload = val;
  });
  listeners.get('mini-mode')({ sender: { secret: true } }, true);
  assert.equal(capturedEvent, undefined);
  assert.equal(capturedPayload, true);

  // Disallowed channels are rejected
  assert.throws(() => safeIpc.send('arbitrary-unlisted-channel'), /未授权/);
  assert.throws(() => safeIpc.sendSync('arbitrary-sync-channel'), /未授权/);
  await assert.rejects(() => safeIpc.invoke('arbitrary-invoke-channel'), /未授权/);
  assert.throws(() => safeIpc.on('arbitrary-event', () => {}), /未授权/);

  // Static assertions on preload/index.ts & index.html
  const preloadSrc = readSrc('src/preload/index.ts');
  assert.doesNotMatch(preloadSrc, /@electron-toolkit\/preload/);
  assert.doesNotMatch(preloadSrc, /exposeInMainWorld\(['"]ipcRenderer['"]/);
  assert.doesNotMatch(preloadSrc, /from ['"](?:node:)?(?:path|url)['"]/);

  const indexHtml = readSrc('src/renderer/index.html');
  assert.doesNotMatch(indexHtml, /<script(?![^>]*\bsrc=)[^>]*>/i, 'index.html must not contain inline scripts');

  const prodCsp = buildDesktopCspHeader();
  assert.match(prodCsp, /script-src 'self';/);
  assert.doesNotMatch(prodCsp, /script-src[^;]*'unsafe-inline'/);
  assert.doesNotMatch(prodCsp, /script-src[^;]*'unsafe-eval'/);
  assert.match(prodCsp, /object-src 'none'/);
  assert.match(prodCsp, /base-uri 'self'/);
});

test('E4: lxMusicHttpCore enforces SSRF/domain blocking, timeout clamping, redirect checks, and response byte caps', async (t) => {
  assert.equal(clampLxHttpTimeout(999_999_999), 30_000);
  assert.equal(clampLxHttpTimeout(10), 1_000);
  assert.equal(clampLxHttpTimeout(undefined), 15_000);

  assert.equal(isBlockedLxDomain('abc.supabase.co'), true);
  assert.equal(isBlockedLxDomain('api.github.com'), true);
  assert.equal(isBlockedLxDomain('dav.jianguoyun.com'), true);
  assert.equal(isBlockedLxDomain('music.163.com'), false);

  // SSRF targets must be rejected before making any network request
  for (const blockedUrl of [
    'http://127.0.0.1:30488/health',
    'http://169.254.169.254/latest/meta-data/',
    'file:///C:/Windows/win.ini',
    'https://user:pass@example.com/api',
    'https://myproj.supabase.co/rest/v1/sync_blobs',
    'https://api.github.com/gists'
  ]) {
    await assert.rejects(
      () => executeSafeLxHttpRequest(blockedUrl, { method: 'GET' }),
      /Blocked|disallowed|credentials|private|restricted|protocol/i,
      `expected SSRF block for ${blockedUrl}`
    );
  }

  // Real local server: verify chunked response size limit and cross-origin redirect header stripping
  const receivedHeaders = [];
  const srv = http.createServer((req, res) => {
    if (req.url === '/oversized-chunked') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('A'.repeat(4096));
      res.write('B'.repeat(4096));
      res.end();
      return;
    }
    if (req.url === '/redirect-to-self-loopback') {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/secret' });
      res.end();
      return;
    }
    if (req.url === '/redirect-cross-origin') {
      res.writeHead(302, { Location: `http://localhost:${srv.address().port}/echo` });
      res.end();
      return;
    }
    if (req.url === '/echo') {
      receivedHeaders.push(req.headers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => srv.close());
  const port = srv.address().port;

  // Streaming response exceeding maxResponseBytes is aborted
  await assert.rejects(
    () =>
      executeSafeLxHttpRequest(
        `http://127.0.0.1:${port}/oversized-chunked`,
        { method: 'GET' },
        undefined,
        { allowPrivateForTest: true, maxResponseBytes: 2048 }
      ),
    /size limit/i
  );

  // Cross-origin redirect strips Authorization and Cookie headers
  const echoRes = await executeSafeLxHttpRequest(
    `http://127.0.0.1:${port}/redirect-cross-origin`,
    {
      method: 'GET',
      headers: {
        Authorization: 'Bearer top-secret',
        Cookie: 'MUSIC_U=secret',
        'X-Custom-Safe': 'keep-me'
      }
    },
    undefined,
    { allowPrivateForTest: true }
  );
  assert.equal(echoRes.statusCode, 200);
  assert.equal(echoRes.body?.ok, true);
  assert.equal(receivedHeaders[0].authorization, undefined);
  assert.equal(receivedHeaders[0].cookie, undefined);
  assert.equal(receivedHeaders[0]['x-custom-safe'], 'keep-me');
});

test('E5: local:// enforces directory allowlist, rejects UNC paths and blocks symlink escape', async (t) => {
  const allowedDir = await mkdtemp(path.join(tmpdir(), 'naiwa-allowed-'));
  const outsideDir = await mkdtemp(path.join(tmpdir(), 'naiwa-outside-'));
  t.after(() => rm(allowedDir, { recursive: true, force: true }));
  t.after(() => rm(outsideDir, { recursive: true, force: true }));

  const allowedWav = path.join(allowedDir, 'ok.wav');
  const outsideWav = path.join(outsideDir, 'outside.wav');
  const secretTxt = path.join(outsideDir, 'secret.txt');
  await writeFile(allowedWav, Buffer.from([1, 2, 3, 4]));
  await writeFile(outsideWav, Buffer.from([5, 6, 7, 8]));
  await writeFile(secretTxt, 'TOP_SECRET_KEY');

  const toLocalUrl = (p) => 'local:///' + encodeURIComponent(p);

  // Inside allowed root -> 200
  const okRes = await serveLocalAudio(new Request(toLocalUrl(allowedWav)), 'null', [allowedDir]);
  assert.equal(okRes.status, 200);

  // Outside allowed root -> 403
  const outsideRes = await serveLocalAudio(new Request(toLocalUrl(outsideWav)), 'null', [allowedDir]);
  assert.equal(outsideRes.status, 403);

  // Traversal escaping allowed root -> 403
  const traversalPath = path.join(allowedDir, '..', path.basename(outsideDir), 'outside.wav');
  const travRes = await serveLocalAudio(new Request(toLocalUrl(traversalPath)), 'null', [allowedDir]);
  assert.equal(travRes.status, 403);

  // UNC path -> 403
  const uncRes = await serveLocalAudio(
    new Request('local:///' + encodeURIComponent('\\\\attacker.example\\share\\song.mp3')),
    'null',
    [allowedDir]
  );
  assert.equal(uncRes.status, 403);

  // Symlink song.mp3 -> secret.txt (test when OS privileges permit symlink creation)
  const linkPath = path.join(allowedDir, 'evil.mp3');
  let symlinkCreated = false;
  try {
    await symlink(secretTxt, linkPath);
    symlinkCreated = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (symlinkCreated) {
    const symRes = await serveLocalAudio(new Request(toLocalUrl(linkPath)), 'null', [allowedDir]);
    assert.equal(symRes.status, 403, 'symlink pointing to non-audio secret must be blocked');
  }
});

test('E6: filename sanitization, Windows reserved names, UNC path rejection, and child path containment', () => {
  assert.equal(isUncOrDevicePath('\\\\server\\share\\file.mp3'), true);
  assert.equal(isUncOrDevicePath('//server/share/file.mp3'), true);
  assert.equal(isUncOrDevicePath('\\\\?\\C:\\Windows\\win.ini'), true);
  assert.equal(isSafeLocalPath('\\\\server\\share\\music', 'win32'), false);
  assert.equal(isSafeLocalPath('relative\\path', 'win32'), false);
  assert.equal(isSafeLocalPath('C:\\Users\\demo\\Music', 'win32'), true);

  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('nul.mp3'), '_nul.mp3');
  assert.equal(sanitizeFilename('COM1'), '_COM1');
  assert.equal(sanitizeFilename('song\u202e\x00name...  '), 'songname');
  assert.equal(sanitizeFilename('...'), 'untitled');
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'a_b_c_d_e_f_g_h_i_j');

  assert.equal(resolveSafeChildPath('C:\\Downloads', '..\\evil.mp3', 'win32'), null);
  assert.equal(resolveSafeChildPath('C:\\Downloads', 'sub/evil.mp3', 'win32'), null);
  assert.equal(
    resolveSafeChildPath('C:\\Downloads', 'normal.mp3', 'win32'),
    'C:\\Downloads\\normal.mp3'
  );
  assert.equal(isPathWithinDirectory('C:\\Downloads\\sub\\a.mp3', 'C:\\Downloads', 'win32'), true);
  assert.equal(isPathWithinDirectory('C:\\Downloads2\\a.mp3', 'C:\\Downloads', 'win32'), false);
});

test('E7: frame URL trust check rejects arbitrary file://, windows enable sandbox:true, and loginWindow restricts navigation', () => {
  const expected = path.resolve(__dirname, '../out/renderer/index.html');
  const expectedUrl = pathToFileURL(expected).href;
  assert.equal(isTrustedFrameUrl(expectedUrl, expected), true);
  assert.equal(
    isTrustedFrameUrl(pathToFileURL(path.resolve(__dirname, '../other.html')).href, expected),
    false
  );
  assert.equal(isTrustedFrameUrl('https://evil.example/', expected), false);
  assert.equal(isTrustedFrameUrl('http://127.0.0.1:2389/#/home', expected, 'http://127.0.0.1:2389'), true);
  assert.equal(isTrustedFrameUrl('http://127.0.0.1:9999/#/home', expected, 'http://127.0.0.1:2389'), false);

  const windowSrc = readSrc('src/main/modules/window.ts');
  const lyricSrc = readSrc('src/main/lyric.ts');
  const loginSrc = readSrc('src/main/modules/loginWindow.ts');
  assert.match(windowSrc, /sandbox:\s*true/);
  assert.doesNotMatch(windowSrc, /sandbox:\s*false/);
  assert.match(lyricSrc, /sandbox:\s*true/);
  assert.doesNotMatch(lyricSrc, /sandbox:\s*false/);
  assert.match(loginSrc, /will-navigate/);
  assert.match(loginSrc, /clearLoginPartition/);
});
