import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { isTrustedApkMirrorUrl, verifiedApkDownload } from '../src/renderer/utils/remoteRelease.ts';
import { parseQqPtuiCB } from '../src/renderer/utils/platformAuth.ts';
import { ALLOWED_CLOUD_SYNC_SECRET_KEYS } from '../src/main/modules/secureSecretVault.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

test('W5: isTrustedApkMirrorUrl rejects non-HTTPS, IP literals, private hosts, credentials, and non-APK paths', () => {
  assert.equal(
    isTrustedApkMirrorUrl('https://downloads.example.com/releases/XiaoPangNaiwaMusic-v1.1.5.apk'),
    true
  );

  for (const bad of [
    '',
    null,
    undefined,
    'http://downloads.example.com/app.apk',
    'https://user:pass@downloads.example.com/app.apk',
    'https://downloads.example.com/app.apk#frag',
    'https://downloads.example.com/app.zip',
    'https://127.0.0.1/app.apk',
    'https://192.168.1.5/app.apk',
    'https://10.0.0.2/app.apk',
    'https://169.254.169.254/app.apk',
    'https://1.2.3.4/app.apk',
    'https://localhost/app.apk',
    'https://nas.local/app.apk',
    'https://svc.internal/app.apk'
  ]) {
    assert.equal(isTrustedApkMirrorUrl(bad), false, `expected mirror URL to be rejected: ${String(bad)}`);
  }

  const updateSrc = readSrc('src/renderer/utils/update.ts');
  assert.match(updateSrc, /export function sanitizeGithubProxyNodeUrl\(/);
  assert.match(updateSrc, /PRIVATE_PROXY_HOST_RE/);
  assert.match(updateSrc, /sanitizeGithubProxyNodeUrl\(node\?\.url\)/);
});

test('APK downloads require a digest and an official asset even when a mirror is present', () => {
  const apkUrl = 'https://github.com/erryp8126-source/XiaoPangNaiwaMusic/releases/download/v1/app.apk';
  const apkMirrorUrl = 'https://cdn.example.org/app.apk';
  const sha256 = 'ab'.repeat(32);
  const release = { apkUrl, apkMirrorUrl, apkSha256: sha256 };
  assert.deepEqual(verifiedApkDownload(release), { url: apkMirrorUrl, sha256 });
  assert.deepEqual(verifiedApkDownload(release, true), { url: apkUrl, sha256 });
  assert.equal(verifiedApkDownload({ ...release, apkSha256: undefined }), null);
  assert.equal(verifiedApkDownload({ ...release, apkSha256: 'bad' }), null);
  assert.equal(verifiedApkDownload({ ...release, apkUrl: apkMirrorUrl }), null);
  assert.equal(verifiedApkDownload({ ...release, apkMirrorUrl: 'https://[::1]/bad.apk' }).url, apkUrl);
});

test('W6: custom web API validation, header-preferred cookie transport, and strict Android loopback token binding', () => {
  const requestSrc = readSrc('src/renderer/utils/request.ts');
  const networkTabSrc = readSrc('src/renderer/views/set/tabs/NetworkTab.vue');

  assert.match(requestSrc, /export function isValidCustomWebApiUrl\(/);
  assert.match(requestSrc, /isValidCustomWebApiUrl\(pwaApi\)/);
  assert.match(requestSrc, /config\.baseURL\.replace\(\/\\\/\+\$\/,\s*''\)\s*===\s*expectedLocalOrigin/);
  assert.match(requestSrc, /STRICT_LOOPBACK_ORIGIN_REGEX\.test\(expectedLocalOrigin\)/);
  assert.doesNotMatch(requestSrc, /config\.baseURL\?\.startsWith\('http:\/\/127\.0\.0\.1:'\)/);

  assert.match(networkTabSrc, /isSafePwaCustomApiUrl/);
});

test('W7: LX sandbox iframe validates event.source, blocks built-in sync/platform domains, and validates getPic URLs', () => {
  const transportSrc = readSrc('src/renderer/services/lxSandboxTransport.ts');
  const runnerSrc = readSrc('src/renderer/services/LxMusicSourceRunner.ts');

  assert.match(transportSrc, /if\s*\(\s*event\.source\s*!==\s*window\.parent\s*\)\s*return;/);
  for (const domain of ['supabase.co', 'github.com', 'gist.githubusercontent.com', 'jianguoyun.com', 'netlify.app']) {
    assert.ok(runnerSrc.includes(domain), `LxMusicSourceRunner.ts must block ${domain}`);
  }
  const getPicBlock = runnerSrc.slice(runnerSrc.indexOf('async getPic('));
  assert.match(getPicBlock, /assertSafeLxRequestUrl\(/);
  assert.match(runnerSrc, /redirect:\s*'manual'/);
});

test('W8: desktop safeStorage vault accepts platform auth cookies and renderer uses hasNativeSecretStore', () => {
  for (const key of ['netease_auth_cookie', 'bilibili_auth_cookie', 'qqmusic_auth_cookie']) {
    assert.equal(ALLOWED_CLOUD_SYNC_SECRET_KEYS.has(key), true, `vault allowlist missing ${key}`);
  }

  const platformAccountsSrc = readSrc('src/renderer/store/modules/platformAccounts.ts');
  const authSrc = readSrc('src/renderer/utils/auth.ts');

  assert.match(platformAccountsSrc, /hasNativeSecretStore\(\)/);
  assert.match(authSrc, /hasNativeSecretStore\(\)/);
});

test('platformAuth.parseQqPtuiCB handles nicknames containing closing parentheses without truncation', () => {
  const parsed = parseQqPtuiCB(
    "ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ptsig=xyz','0','登录成功！','小庞(测试版)');"
  );
  assert.equal(parsed.status, 'confirmed');
  assert.equal(parsed.code, '0');
  assert.equal(parsed.redirectUrl, 'https://ssl.ptlogin2.qq.com/check_sig?ptsig=xyz');
  assert.equal(parsed.nickname, '小庞(测试版)');

  const escaped = parseQqPtuiCB(
    "ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ptsig=abc','0','登录成功！','A\\'s (Music)');"
  );
  assert.equal(escaped.status, 'confirmed');
  assert.equal(escaped.nickname, "A's (Music)");
});
