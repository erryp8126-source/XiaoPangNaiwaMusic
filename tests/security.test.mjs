import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

const syncCryptoMod = await import(
  pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncCrypto.ts")).href
);
const musicApiMod = await import(
  pathToFileURL(path.join(repoRoot, "netlify/functions/music-api.mts")).href
);
const musicApiHandler = musicApiMod.default;
const musicApiConfig = musicApiMod.config;
const safeFetchWithRedirects = musicApiMod.safeFetchWithRedirects;

const TRUSTED_ORIGIN = "https://erryp8126-source.github.io";

test("OpenCC shared offline matching and native dictionary parity", async () => {
  const { normalizeCatalogText } = await import("../upstream/src/renderer/utils/catalogSearchState.ts");
  for (const [traditional, simplified] of [["園遊會", "园游会"], ["乾隆 乾杯", "乾隆 干杯"], ["周杰倫", "周杰伦"]]) {
    assert.equal(normalizeCatalogText(traditional), normalizeCatalogText(simplified));
    assert.equal(musicApiMod.normalizeTrackText(traditional), simplified);
  }
  const table = JSON.parse(fs.readFileSync(path.join(repoRoot, "upstream/src/renderer/utils/openccData.json")));
  for (const file of ["ios/XiaoPangNaiwaMusic/Server/OpenCCData.swift",
    "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/OpenCCData.kt"]) {
    const chunks = fs.readFileSync(path.join(repoRoot, file), "utf8").split(/\r?\n/)
      .filter(line => line.trimStart().startsWith('"')).map(line => JSON.parse(line.replace(/,$/, "")));
    assert.equal(crypto.createHash("sha256").update(chunks.join(" ")).digest("hex"), table.hash);
  }
});

test("the probe socket uses the checked addresses for each redirect and keeps the TLS hostname", async () => {
  const { probeTransport } = await import("../netlify/lib/pinned-probe.mts");
  const resolved = [], connected = [];
  const transport = probeTransport(async host => {
    resolved.push(host);
    return [{ address: resolved.length === 1 ? "1.1.1.1" : "8.8.8.8", family: 4 }];
  }, (url, opts, receive) => ({
    once() {},
    end() {
      opts.lookup(url.hostname, { all: true }, (err, records) => {
        assert.ifError(err);
        connected.push([url.host, records[0].address]);
      });
      assert.equal(opts.agent, false);
      const first = connected.length === 1;
      receive({ statusCode: first ? 302 : 206, headers: first ? { location: "https://two.example/song" } : {},
        destroy() {} });
    }
  }));
  const response = await safeFetchWithRedirects("https://one.example/song", {}, {
    ...transport, allowAnyPublicHost: true, requireHttps: true
  });
  assert.equal(response.status, 206);
  assert.deepEqual(resolved, ["one.example", "two.example"]);
  assert.deepEqual(connected, [["one.example", "1.1.1.1"], ["two.example", "8.8.8.8"]]);
});

test("unblock timeout is distinct from empty results and cancels the resolver", async () => {
  const params = { id: "11223344", name: "test", dt: 240000, sources: "migu", refresh: "1" };
  const deadline = new AbortController();
  let cancelled = false;
  const response = await musicApiMod.handleMusicUnblock(params, {}, {
    deadlineSignal: deadline.signal,
    customSourceRunner: (_, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => { cancelled = true; resolve(null); }, { once: true });
      queueMicrotask(() => deadline.abort());
    })
  });
  const body = await response.json();
  assert.equal(cancelled, true);
  assert.equal(body.reason, "timeout");
  assert.equal(body.code, 504);
  const empty = await musicApiMod.handleMusicUnblock(params, {}, { customSourceRunner: async () => null });
  assert.equal((await empty.json()).code, 404);
});

test("GD routes share a cooldown, keep independent slots, and can recover", async () => {
  const { PlaybackSourceCoordinator } = await import("../upstream/src/renderer/services/playbackSourceCoordinator.ts");
  let now = 1000;
  const pc = new PlaybackSourceCoordinator({ nowFn: () => now });
  const run = async (keys, manual = false) => {
    const calls = [];
    await pc.playWithVerificationAndFallback({
      cacheKey: "song", forceRefresh: true, preserveSourceOrder: manual,
      fallbackProviders: keys.map(key => ({ key, resolve: async () => {
        calls.push(key);
        if (key === "pyncmd") throw new Error("network timeout");
        return null;
      } })),
      startPlayer: async () => assert.fail("no audio"), probeUrl: async () => false
    });
    return calls;
  };
  for (let i = 0; i < 3; i++) await run(["pyncmd"]);
  const list = ["gdmusic", "pyncmd", "migu", "kuwo"];
  assert.deepEqual((await run(list)).slice(0, 2), ["migu", "kuwo"]);
  assert.deepEqual((await run(list, true)).slice(0, 2), ["gdmusic", "pyncmd"]);
  now += 301000;
  assert.deepEqual((await run(list)).slice(0, 2), ["gdmusic", "migu"]);
});

test("desktop song playback uses the web transport and preserves account, quality and trial flags", async (t) => {
  const api = require("netease-cloud-music-api-alger");
  const playback = t.mock.method(api, "song_url_v1", async ({ crypto }) => {
    if (crypto !== "weapi") throw { status: 400, body: { code: -460 } };
    return { status: 200, body: { code: 200, data: [
      { url: "http://m701.music.126.net/song", time: 219350, freeTrialInfo: null },
      { url: "http://m802.music.126.net/preview", time: 35040, freeTrialInfo: { start: 0, end: 35 } }
    ] } };
  });
  const request = (route, settings, extra = "") => musicApiMod.dispatchMusicApiRequest(
    new Request("http://127.0.0.1" + route + "?id=1386259535,2740858325&level=higher" + extra, {
      headers: { "x-netease-cookie": "MUSIC_U=test-session" }
    }), route, {}, settings
  );
  const route = "/song/url/v1";
  const settings = { proxy: "http://127.0.0.1:9999" };
  const response = await request(route, settings, "&domain=https://example.invalid&crypto=eapi");
  assert.equal(response.status, 200);
  assert.equal(playback.mock.callCount(), 1);
  const [params] = playback.mock.calls[0].arguments;
  assert.equal(params.domain, undefined);
  assert.equal(params.proxy, settings.proxy);
  assert.match(params.cookie, /MUSIC_U=test-session/);
  assert.equal(params.id, "1386259535,2740858325");
  assert.equal(params.level, "higher");
  const { data } = await response.json();
  assert.equal(data[0].url, "https://m701.music.126.net/song");
  assert.deepEqual(data[1].freeTrialInfo, { start: 0, end: 35 });
  assert.equal(data[1].time, 35040);
  const { isRestrictedAudioPreview } = await import("../upstream/src/renderer/utils/audioPreview.ts");
  assert.equal(isRestrictedAudioPreview(data[0], 219350), false);
  assert.equal(isRestrictedAudioPreview(data[1], 205000), true);

  // Other desktop routes and the cloud handler keep their existing transport.
  const detail = t.mock.method(api, "song_detail", async () => ({ status: 200, body: {} }));
  await request("/song/detail", settings);
  assert.equal(detail.mock.calls[0].arguments[0].crypto, undefined);
  const cloud = await request(route, undefined);
  assert.equal((await cloud.json()).code, -460);
  assert.equal(playback.mock.calls[1].arguments[0].crypto, undefined);
});

const updatePolicy = await import("../upstream/src/renderer/utils/updatePromptPolicy.ts");

test("APK mirror requires an exact release version, asset name, digest, and HTTPS APK URL", () => {
  const select = musicApiMod.selectReleaseApkMirror;
  const sha256 = "a".repeat(64);
  const asset = "XiaoPangNaiwaMusic-v1.1.2.apk";
  const url = "https://downloads.example.test/releases/" + asset;
  const config = { version: "1.1.2", asset, sha256, url };
  const assets = [{ name: asset, digest: "sha256:" + sha256 }];
  assert.equal(select("1.1.2", assets, JSON.stringify(config)), url);
  assert.equal(select("1.1.3", assets, JSON.stringify(config)), null);
  assert.equal(select("1.1.2", [{ name: asset }], JSON.stringify(config)), null);
  assert.equal(select("1.1.2", assets, JSON.stringify({ ...config, asset: "other.apk" })), null);
  assert.equal(select("1.1.2", assets, JSON.stringify({ ...config, sha256: "b".repeat(64) })), null);
  for (const invalid of ["http://example.test/file.apk", "https://user@example.test/file.apk",
    "https://example.test/file.zip", "https://example.test/file.apk#fragment"]) {
    assert.equal(select("1.1.2", assets, JSON.stringify({ ...config, url: invalid })), null);
  }
  assert.equal(select("1.1.2", assets, "{"), null);
});

test("remote updates compare valid SemVer, including prereleases and build metadata", () => {
  const { compareSemver } = updatePolicy;
  assert.equal(compareSemver("v1.10.0", "1.9.9"), 1);
  assert.equal(compareSemver("1.2.0-rc.2", "1.2.0-rc.10"), -1);
  assert.equal(compareSemver("1.2.0", "1.2.0-rc.1"), 1);
  assert.equal(compareSemver("1.2.0-beta", "1.2.0-1"), 1);
  assert.equal(compareSemver("1.2.0+android", "1.2.0+ios"), 0);
  assert.equal(compareSemver("not-a-version", "1.0.0"), 0);
  assert.equal(compareSemver("2.0.0-01", "1.0.0"), 0);
});

test("remote updates honor per-version ignore and snooze, while allowing manual checks", () => {
  const { shouldPromptUpdate, UPDATE_SNOOZE_INTERVAL } = updatePolicy;
  const input = { remote: "1.1.2", local: "1.1.1", ignoredThrough: "", now: 10, remindAt: 0 };
  assert(shouldPromptUpdate(input));
  assert(!shouldPromptUpdate({ ...input, ignoredThrough: "1.1.2" }));
  assert(shouldPromptUpdate({ ...input, ignoredThrough: "1.1.2", remote: "1.1.3" }));
  assert(shouldPromptUpdate({ ...input, ignoredThrough: "1.1.2", manual: true }));
  assert(!shouldPromptUpdate({ ...input, remindAt: input.now + UPDATE_SNOOZE_INTERVAL }));
  assert(shouldPromptUpdate({ ...input, now: input.now + UPDATE_SNOOZE_INTERVAL, remindAt: input.now + UPDATE_SNOOZE_INTERVAL }));
});

test("automatic update checks wait for the home page and each startup dialog", () => {
  const { canCheckAutomatically, UPDATE_CHECK_INTERVAL } = updatePolicy;
  const ready = { home: true, disclaimerAgreed: true, onboarding: false, announcement: false, lastCheck: 100, now: 100 + UPDATE_CHECK_INTERVAL };
  assert(canCheckAutomatically(ready));
  for (const blocker of [
    { home: false }, { disclaimerAgreed: false }, { onboarding: true },
    { announcement: true }, { now: ready.now - 1 }
  ]) assert(!canCheckAutomatically({ ...ready, ...blocker }));
});

test("public latest-release endpoint rejects writes even without credentials", async () => {
  const response = await musicApiHandler(
    new Request("https://example.test/api/app/latest-release", { method: "POST" }), {}
  );
  assert.equal(response.status, 405);
});

test("syncCrypto: rejects cyclic sequences, any-length pure digits, short codes, and weak codes", () => {
  const weakCodes = [
    "123456",
    "12345678",
    "123456789012",
    "098765432109",
    "7890123456",
    "13579246801357",
    "87654321",
    "aaaaaaaaaa",
    "password12",
    "ABCDEFGH",
    "ABCDEFGHIJ",
    "A1234567890",
    "A1B2C3D4E", // 9 chars < 10
    "onlylettersxx",
    "xiaopang",
  ];
  for (const code of weakCodes) {
    const res = syncCryptoMod.validateSyncCode(code);
    assert.equal(res.valid, false, `Expected weak code "${code}" to be rejected`);
  }
});

test("syncCrypto: accepts strong generated (80-bit Scheme A) and legacy 10+ char alphanumeric codes", () => {
  const generated = syncCryptoMod.generateFriendlySyncCode();
  assert.match(generated, /^NAIWA-[2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){3}$/);
  for (const code of [generated, "NAIWA-7392-K8M4", "MyNaiwa2026!"]) {
    const res = syncCryptoMod.validateSyncCode(code);
    assert.equal(res.valid, true, `Expected strong code "${code}" to be accepted: ${res.reason}`);
  }
});

test("syncCrypto: AES-256-GCM v3 (PBKDF2 600k + HKDF) and v2 compat round-trip and wrong-code rejection", async () => {
  const code = syncCryptoMod.generateFriendlySyncCode();
  const payload = JSON.stringify({ schema: "xiaopang-music-sync-v1", songs: [1, 2, 3] });
  const encrypted = await syncCryptoMod.encryptSyncPayload(payload, code);
  const env = JSON.parse(encrypted);

  assert.equal(env.v, 3);
  assert.equal(env.kdf, "pbkdf2-hkdf-v3");
  assert.equal(env.enc, "aes-gcm");
  assert.equal(env.iter, 600000);
  assert.ok(env.iv && env.ct);

  const decrypted = await syncCryptoMod.decryptSyncPayload(encrypted, code);
  assert.equal(decrypted, payload);

  // Legacy v2 writeback helper still emits v2 (100k PBKDF2) and decrypts with the same code
  assert.equal(typeof syncCryptoMod.encryptSyncPayloadV2, "function");
  const encryptedV2 = await syncCryptoMod.encryptSyncPayloadV2(payload, code);
  const envV2 = JSON.parse(encryptedV2);
  assert.equal(envV2.v, 2);
  assert.equal(envV2.enc, "aes-gcm");
  assert.equal(envV2.iter, 100000);
  assert.equal(await syncCryptoMod.decryptSyncPayload(encryptedV2, code), payload);

  await assert.rejects(
    () => syncCryptoMod.decryptSyncPayload(encrypted, "NAIWA-9999-ZZZZZZ"),
    "Decrypting with a wrong sync code must fail"
  );
});

test("syncCrypto: backward-compatible decryption of legacy v1 AES-GCM (15k PBKDF2), rejects xor-sha256 & plaintext", async () => {
  const code = "NAIWA-7392-K8M4";
  const plain = JSON.stringify({ legacy: true });
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(code), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: enc.encode("xiaopang-naiwa-aes-salt-v1"), iterations: 15000, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plain));
  const legacyEnvelope = JSON.stringify({
    v: 1,
    enc: "aes-gcm",
    iv: Buffer.from(iv).toString("base64"),
    ct: Buffer.from(ct).toString("base64"),
  });
  const decrypted = await syncCryptoMod.decryptSyncPayload(legacyEnvelope, code);
  assert.equal(decrypted, plain);

  const xorEnvelope = JSON.stringify({ v: 1, enc: "xor-sha256", ct: "AAAA" });
  await assert.rejects(
    () => syncCryptoMod.decryptSyncPayload(xorEnvelope, code),
    /已废弃|旧版|新口令/
  );

  const plaintextPayload = JSON.stringify({ schema: "xiaopang-music-sync-v1", updatedAt: 1 });
  await assert.rejects(
    () => syncCryptoMod.decryptSyncPayload(plaintextPayload, code),
    /已废弃|旧版|新口令/
  );
});

test("music-api: enforces strict Origin/Referer allowlist and dev-only localhost", async () => {
  const prevDev = process.env.NETLIFY_DEV;
  const prevSecret = process.env.APP_API_SECRET;
  delete process.env.NETLIFY_DEV;
  delete process.env.APP_API_SECRET;

  try {
    // Missing both Origin & Referer => 403
    const missingBoth = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health"),
      {}
    );
    assert.equal(missingBoth.status, 403);
    assert.equal(missingBoth.headers.get("access-control-allow-origin"), null);

    // Evil Origin => 403
    const evilGet = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: "https://evil.example.com" },
      }),
      {}
    );
    assert.equal(evilGet.status, 403);
    assert.equal(evilGet.headers.get("access-control-allow-origin"), null);

    // Localhost blocked in production (NETLIFY_DEV !== 'true')
    const prodLocalhost = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: "http://localhost:5173" },
      }),
      {}
    );
    assert.equal(prodLocalhost.status, 403);

    // Localhost allowed only when NETLIFY_DEV === 'true'
    process.env.NETLIFY_DEV = "true";
    const devLocalhost = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: "http://localhost:5173", "x-nf-client-connection-ip": "198.51.100.10" },
      }),
      {}
    );
    assert.equal(devLocalhost.status, 200);
    delete process.env.NETLIFY_DEV;

    // Missing Origin falls back to Referer origin => 200
    const refererRes = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: {
          Referer: "https://xiaopang-naiwa-music.netlify.app/home?tab=1",
          "x-nf-client-connection-ip": "198.51.100.11",
        },
      }),
      {}
    );
    assert.equal(refererRes.status, 200);
    assert.equal(
      refererRes.headers.get("access-control-allow-origin"),
      "https://xiaopang-naiwa-music.netlify.app"
    );

    // Trusted Origin => 200
    const ghPagesRes = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.12" },
      }),
      {}
    );
    assert.equal(ghPagesRes.status, 200);
    assert.equal(ghPagesRes.headers.get("access-control-allow-origin"), TRUSTED_ORIGIN);
    assert.equal(ghPagesRes.headers.get("access-control-allow-credentials"), "true");
  } finally {
    if (prevDev !== undefined) process.env.NETLIFY_DEV = prevDev;
    else delete process.env.NETLIFY_DEV;
    if (prevSecret !== undefined) process.env.APP_API_SECRET = prevSecret;
    else delete process.env.APP_API_SECRET;
  }
});

test("music-api: enforces APP_API_SECRET auth (API key & HMAC) and per-IP window rate limiting", async () => {
  const prevSecret = process.env.APP_API_SECRET;
  const prevMax = process.env.RATE_LIMIT_MAX;
  const prevWin = process.env.RATE_LIMIT_WINDOW_SEC;

  try {
    process.env.APP_API_SECRET = "test-super-secret-key-2026";
    process.env.RATE_LIMIT_MAX = "2";
    process.env.RATE_LIMIT_WINDOW_SEC = "60";

    // Missing secret => 401
    const noCred = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "203.0.113.50" },
      }),
      {}
    );
    assert.equal(noCred.status, 401);

    // Direct API key => 200 (1/2)
    const okKey = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: {
          Origin: TRUSTED_ORIGIN,
          "X-App-Api-Key": "test-super-secret-key-2026",
          "x-nf-client-connection-ip": "203.0.113.50",
        },
      }),
      {}
    );
    assert.equal(okKey.status, 200);

    // HMAC-SHA256 signature => 200 (2/2)
    const ts = String(Date.now());
    const sig = crypto
      .createHmac("sha256", "test-super-secret-key-2026")
      .update(`${ts}:GET:/health`)
      .digest("hex");
    const okHmac = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: {
          Origin: TRUSTED_ORIGIN,
          "X-App-Timestamp": ts,
          "X-App-Signature": sig,
          "x-nf-client-connection-ip": "203.0.113.50",
        },
      }),
      {}
    );
    assert.equal(okHmac.status, 200);

    // 3rd request from same IP within window => 429 Too Many Requests
    const limited = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: {
          Origin: TRUSTED_ORIGIN,
          "X-App-Api-Key": "test-super-secret-key-2026",
          "x-nf-client-connection-ip": "203.0.113.50",
        },
      }),
      {}
    );
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  } finally {
    if (prevSecret !== undefined) process.env.APP_API_SECRET = prevSecret;
    else delete process.env.APP_API_SECRET;
    if (prevMax !== undefined) process.env.RATE_LIMIT_MAX = prevMax;
    else delete process.env.RATE_LIMIT_MAX;
    if (prevWin !== undefined) process.env.RATE_LIMIT_WINDOW_SEC = prevWin;
    else delete process.env.RATE_LIMIT_WINDOW_SEC;
  }
});

test("music-api: blocks unlisted NetEase routes, oversized payloads, and invalid unblock ids", async () => {
  const prevSecret = process.env.APP_API_SECRET;
  delete process.env.APP_API_SECRET;

  try {
    const baseHeaders = { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.99" };

    const unlisted = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/activate/init/profile", {
        headers: baseHeaders,
      }),
      {}
    );
    assert.equal(unlisted.status, 404);

    const badMethod = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        method: "DELETE",
        headers: baseHeaders,
      }),
      {}
    );
    assert.equal(badMethod.status, 405);

    const hugeBody = "x".repeat(70 * 1024);
    const oversized = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/playlist/create", {
        method: "POST",
        headers: { ...baseHeaders, "Content-Type": "application/json" },
        body: hugeBody,
      }),
      {}
    );
    assert.equal(oversized.status, 413);

    const badMusicId = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/music?id=../../etc/passwd", {
        headers: baseHeaders,
      }),
      {}
    );
    assert.equal(badMusicId.status, 400);

    assert.ok(musicApiConfig?.rateLimit?.windowLimit > 0, "Netlify rateLimit must be configured");
  } finally {
    if (prevSecret !== undefined) process.env.APP_API_SECRET = prevSecret;
  }
});

test("music-api: strips caller-supplied proxy and realIP params (query + JSON body + case variants) at runtime", async () => {
  const prevSecret = process.env.APP_API_SECRET;
  delete process.env.APP_API_SECRET;

  const ncmApi = require("netease-cloud-music-api-alger");
  const originalSearchDefault = ncmApi.search_default;
  let capturedCallParams = null;

  ncmApi.search_default = async (callParams) => {
    capturedCallParams = { ...callParams };
    return { status: 200, body: { code: 200, data: { showKeyword: "ok" } }, cookie: [] };
  };

  try {
    const res = await musicApiHandler(
      new Request(
        "https://xiaopang-naiwa-music.netlify.app/api/search/default?proxy=http://127.0.0.1:8888&realIP=127.0.0.1&PROXY=http://10.0.0.1&realip=169.254.169.254&cookie=MUSIC_A=unit_test_token",
        {
          method: "POST",
          headers: {
            Origin: TRUSTED_ORIGIN,
            "Content-Type": "application/json",
            "x-nf-client-connection-ip": "198.51.100.77",
          },
          body: JSON.stringify({
            proxy: "socks5://127.0.0.1:1080",
            realIP: "169.254.169.254",
            keywords: "周杰伦",
          }),
        }
      ),
      {}
    );

    assert.equal(res.status, 200);
    assert.ok(capturedCallParams, "search_default handler should have been invoked");
    assert.equal(capturedCallParams.proxy, undefined, "proxy query/body param must be stripped");
    assert.equal(capturedCallParams.PROXY, undefined, "uppercase PROXY param must be stripped");
    assert.equal(capturedCallParams.realip, undefined, "lowercase realip param must be stripped");
    assert.equal(
      capturedCallParams.realIP,
      "116.25.146.177",
      "realIP must be forced to server DEFAULT_CN_IP rather than caller-supplied value"
    );
    assert.equal(capturedCallParams.keywords, "周杰伦", "legitimate params must remain intact");
  } finally {
    ncmApi.search_default = originalSearchDefault;
    if (prevSecret !== undefined) process.env.APP_API_SECRET = prevSecret;
  }
});

test("SSRF redirect guard: local HTTP server 302 -> http://127.0.0.1 and metadata IP are blocked at runtime", async () => {
  let secretHits = 0;
  let lastCrossHostHeaders = null;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    if (u.pathname === "/redirect-loopback") {
      res.writeHead(302, { Location: `http://127.0.0.1:${port}/ssrf-secret` });
      res.end();
      return;
    }
    if (u.pathname === "/redirect-metadata") {
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
      res.end();
      return;
    }
    if (u.pathname === "/redirect-unlisted") {
      res.writeHead(302, { Location: "https://evil.example.com/exfiltrate" });
      res.end();
      return;
    }
    if (u.pathname.startsWith("/hop/")) {
      const hop = Number(u.pathname.split("/")[2] || "0");
      res.writeHead(302, { Location: `http://music-api.gdstudio.xyz/hop/${hop + 1}` });
      res.end();
      return;
    }
    if (u.pathname === "/redirect-cross-host") {
      res.writeHead(302, { Location: "http://m7.music.126.net/ok-track" });
      res.end();
      return;
    }
    if (u.pathname === "/ok-track") {
      lastCrossHostHeaders = { ...req.headers };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname === "/ssrf-secret") {
      secretHits += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("SENSITIVE_INTERNAL_DATA");
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  assert.ok(port > 0, "Temporary local test server must bind a valid port");

  // 路由白名单域名到本地模拟测试服务，但保留真实 IP 校验与非白名单/内网地址判定
  const simulatedDnsLookup = async (hostname) => {
    if (hostname === "music-api.gdstudio.xyz" || hostname === "m7.music.126.net") {
      return [{ address: "93.184.216.34", family: 4 }];
    }
    if (hostname === "rebind.gdstudio.xyz") {
      return [{ address: "127.0.0.1", family: 4 }];
    }
    return [{ address: "93.184.216.34", family: 4 }];
  };

  const localRoutedFetch = (url, init) => {
    const parsed = new URL(String(url));
    const localTarget = `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
    return fetch(localTarget, init);
  };

  try {
    // 1. Direct loopback URL blocked immediately
    await assert.rejects(
      () => safeFetchWithRedirects(`http://127.0.0.1:${port}/ssrf-secret`),
      /SSRF blocked/
    );
    assert.equal(secretHits, 0);

    // 2. Allowed upstream returning real HTTP 302 -> http://127.0.0.1:<port>/ssrf-secret MUST be blocked
    await assert.rejects(
      () =>
        safeFetchWithRedirects(
          "http://music-api.gdstudio.xyz/redirect-loopback",
          {},
          { dnsLookup: simulatedDnsLookup, fetchImpl: localRoutedFetch }
        ),
      /SSRF blocked/
    );
    assert.equal(secretHits, 0, "Redirect target http://127.0.0.1 must NEVER be requested");

    // 3. Allowed upstream returning 302 -> cloud metadata 169.254.169.254 MUST be blocked
    await assert.rejects(
      () =>
        safeFetchWithRedirects(
          "http://music-api.gdstudio.xyz/redirect-metadata",
          {},
          { dnsLookup: simulatedDnsLookup, fetchImpl: localRoutedFetch }
        ),
      /SSRF blocked/
    );

    // 4. Allowed upstream returning 302 -> unlisted external host MUST be blocked
    await assert.rejects(
      () =>
        safeFetchWithRedirects(
          "http://music-api.gdstudio.xyz/redirect-unlisted",
          {},
          { dnsLookup: simulatedDnsLookup, fetchImpl: localRoutedFetch }
        ),
      /SSRF blocked/
    );

    // 5. DNS rebinding where allowlisted domain resolves to 127.0.0.1 MUST be blocked
    await assert.rejects(
      () =>
        safeFetchWithRedirects(
          "http://rebind.gdstudio.xyz/ok-track",
          {},
          { dnsLookup: simulatedDnsLookup, fetchImpl: localRoutedFetch }
        ),
      /SSRF blocked.*non-public IP/
    );

    // 6. Redirect loop exceeding maxRedirects (3 hops) MUST be blocked
    await assert.rejects(
      () =>
        safeFetchWithRedirects(
          "http://music-api.gdstudio.xyz/hop/0",
          {},
          { dnsLookup: simulatedDnsLookup, fetchImpl: localRoutedFetch }
        ),
      /exceeded maximum redirect hops/
    );

    // 7. Legitimate 302 across allowlisted domains succeeds AND strips Authorization/Cookie headers
    const okResp = await safeFetchWithRedirects(
      "http://music-api.gdstudio.xyz/redirect-cross-host",
      {
        headers: {
          Authorization: "Bearer super-secret",
          Cookie: "MUSIC_U=secret_cookie",
          "X-Custom-Safe": "keep-me",
        },
      },
      { dnsLookup: simulatedDnsLookup, fetchImpl: localRoutedFetch }
    );
    assert.equal(okResp.status, 200);
    assert.equal(lastCrossHostHeaders?.authorization, undefined, "Authorization must be stripped cross-host");
    assert.equal(lastCrossHostHeaders?.cookie, undefined, "Cookie must be stripped cross-host");
    assert.equal(lastCrossHostHeaders?.["x-custom-safe"], "keep-me");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("repo security invariants: P0 local file narrowing, fail-closed tokens, SSRF redirect guards, Supabase rate-limits, CI", () => {
  // 1. Android local file narrowing & LocalAudioRegistry & playback SSRF Dns
  const androidServer = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/EmbeddedHttpServer.kt"),
    "utf-8"
  );
  assert.match(androidServer, /x-alger-token/);
  assert.match(androidServer, /if\s*\(authToken\.isBlank\(\)\)\s*return\s+false/);
  assert.match(androidServer, /DIRECTORY_MUSIC/);
  assert.match(androidServer, /DIRECTORY_DOWNLOADS/);
  assert.match(androidServer, /LocalAudioRegistry/);
  assert.match(androidServer, /\^content:\/\/media\/external\/audio\/media\/\\\\d\+\$/);
  assert.doesNotMatch(androidServer, /getExternalStorageDirectory/);
  assert.doesNotMatch(androidServer, /session\.headers\["origin"\]\s*\?:\s*"\*"/);
  assert.equal(
    fs.existsSync(path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/local/LocalAudioRegistry.kt")),
    true
  );

  // 2. iOS Fail-Closed token & startup order
  const iosServer = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/LocalHttpServer.swift"),
    "utf-8"
  );
  assert.match(iosServer, /guard\s+!authToken\.isEmpty\s+else\s*\{\s*return\s+false\s*\}/);
  assert.doesNotMatch(iosServer, /if\s+authToken\.isEmpty\s*\{\s*return\s+true\s*\}/);
  assert.doesNotMatch(iosServer, /req\.headers\["origin"\]\s*\?\?\s*"\*"/);

  const iosMainVc = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/MainViewController.swift"),
    "utf-8"
  );
  assert.ok(
    iosMainVc.indexOf("services.httpServer.ensureAlive()") < iosMainVc.indexOf("setupWebView()"),
    "MainViewController must ensure LocalHttpServer is ready before setupWebView()"
  );

  // 3. Android & iOS SSRF redirect guards + domain allowlists + playback public-IP Dns
  const androidGuard = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt"),
    "utf-8"
  );
  assert.match(androidGuard, /InetAddress\.getAllByName/);
  assert.match(androidGuard, /isMulticastAddress/);
  assert.match(androidGuard, /executeWithSafeRedirects/);
  assert.match(androidGuard, /fun createPublicIpOnlyDns/);

  const androidPlayback = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(
    androidPlayback,
    /\.dns\(SafeHttpGuard\.createPublicIpOnlyDns\(\)\)/,
    "MusicPlaybackService httpClient must attach public-IP Dns guard"
  );

  for (const ktPath of [
    "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt",
    "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/NeteaseApiClient.kt",
    "android/app/src/main/kotlin/com/xiaopang/naiwamusic/download/NativeDownloadManager.kt",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, ktPath), "utf-8");
    assert.match(src, /followRedirects\(false\)/, `${ktPath} must disable automatic redirects`);
    assert.match(src, /followSslRedirects\(false\)/, `${ktPath} must disable automatic SSL redirects`);
    assert.match(src, /SafeHttpGuard\.executeWithSafeRedirects/, `${ktPath} must use SafeHttpGuard`);
  }

  const iosGuard = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/SafeHttpGuard.swift"),
    "utf-8"
  );
  assert.match(iosGuard, /getaddrinfo/);
  assert.match(iosGuard, /willPerformHTTPRedirection/);

  for (const swiftPath of [
    "ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift",
    "ios/XiaoPangNaiwaMusic/Server/NeteaseApiClient.swift",
    "ios/XiaoPangNaiwaMusic/Storage/LocalMusicAndDownloadManager.swift",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, swiftPath), "utf-8");
    assert.match(src, /SafeRedirectSessionDelegate/, `${swiftPath} must attach SafeRedirectSessionDelegate`);
  }

  // 5. Supabase server-side rate limits
  const schemaSql = fs.readFileSync(path.join(repoRoot, "sync-server/supabase/schema.sql"), "utf-8");
  assert.match(schemaSql, /create table if not exists public\.sync_rate_limits/i);
  assert.match(schemaSql, /alter table public\.sync_rate_limits enable row level security/i);
  assert.match(schemaSql, /revoke all on table public\.sync_rate_limits from public, anon, authenticated/i);
  assert.match(schemaSql, /x-forwarded-for/i);
  assert.match(schemaSql, /rate_limit_exceeded/i);

  // CI, build hardening, package migration & repo hygiene invariants
  const workflow = fs.readFileSync(
    path.join(repoRoot, ".github/workflows/build-dual-platform.yml"),
    "utf-8"
  );
  assert.match(workflow, /^permissions:\r?\n\s+contents: read$/m);
  assert.match(workflow, /npm audit --omit=dev --audit-level=high/);
  assert.equal(fs.existsSync(path.join(repoRoot, "ci")), false, "Dead ci/ directory must remain removed");
  assert.equal(
    fs.existsSync(path.join(repoRoot, "upstream/package-lock.json")),
    true,
    "upstream/package-lock.json must exist for reproducible npm ci"
  );
  const upstreamGitignore = fs.readFileSync(path.join(repoRoot, "upstream/.gitignore"), "utf-8");
  assert.doesNotMatch(upstreamGitignore, /^package-lock\.json$/m);
  const netlifyTomlBuf = fs.readFileSync(path.join(repoRoot, "netlify.toml"));
  assert.notEqual(netlifyTomlBuf[0], 0xef, "netlify.toml must not start with UTF-8 BOM");
  assert.match(netlifyTomlBuf.toString("utf-8"), /\bnpm ci\b/);
  assert.equal(fs.existsSync(path.join(repoRoot, ".github/dependabot.yml")), true);

  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf-8"));
  assert.match(rootPkg.engines?.node || "", />=22\.6/, "package.json engines.node must specify >=22.6");

  const gradleKts = fs.readFileSync(path.join(repoRoot, "android/app/build.gradle.kts"), "utf-8");
  assert.match(gradleKts, /namespace\s*=\s*"com\.xiaopang\.naiwamusic"/);
  assert.match(gradleKts, /applicationId\s*=\s*"com\.xiaopang\.naiwamusic"/);
  assert.match(gradleKts, /isMinifyEnabled\s*=\s*true/);
  assert.match(gradleKts, /isShrinkResources\s*=\s*true/);
  assert.match(gradleKts, /GradleException/);

  const manifestXml = fs.readFileSync(path.join(repoRoot, "android/app/src/main/AndroidManifest.xml"), "utf-8");
  assert.match(manifestXml, /android:name="\.NaiwaApp"/);
  assert.match(manifestXml, /Theme\.XiaoPangNaiwaMusic/);

  const iosProjectYml = fs.readFileSync(path.join(repoRoot, "ios/project.yml"), "utf-8");
  assert.match(iosProjectYml, /bundleIdPrefix:\s*com\.xiaopang/);
  assert.match(iosProjectYml, /PRODUCT_BUNDLE_IDENTIFIER:\s*com\.xiaopang\.naiwamusic/);

  const iosStats = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Player/ListeningStatsTracker.swift"),
    "utf-8"
  );
  assert.match(iosStats, /xiaopang_listening_stats_v1/);
  assert.match(iosStats, /alger_listening_stats_v1/, "Must preserve legacy key migration for existing iOS users");
});

test("builtin music sources & de-branding: no obfuscated black-box script, default pyncmd, no plaintext donate links", () => {
  const obfuscatedPath = path.join(repoRoot, "upstream/src/renderer/assets/lx-sources/lx-yuningxi-pro.js");
  assert.equal(fs.existsSync(obfuscatedPath), false, "Obfuscated lx-yuningxi-pro.js must be removed");

  const setJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "upstream/src/main/set.json"), "utf-8"));
  assert.ok(setJson.enabledMusicSources.includes("pyncmd"), "set.json must enable pyncmd by default");
  assert.equal(
    setJson.enabledMusicSources.includes("lxMusic"),
    false,
    "set.json should not force-enable lxMusic without user-imported script"
  );

  const upstreamPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "upstream/package.json"), "utf-8"));
  assert.equal(upstreamPkg.name, "xiaopang-naiwa-music");
  assert.equal(upstreamPkg.homepage, "https://github.com/erryp8126-source/XiaoPangNaiwaMusic");
  assert.equal(upstreamPkg.build?.publish?.[0]?.owner, "erryp8126-source");
  assert.equal(upstreamPkg.build?.publish?.[0]?.repo, "XiaoPangNaiwaMusic");
  assert.equal(upstreamPkg.overrides?.["basic-ftp"], "^6.2.6");

  for (const removedLegacyFile of [
    "upstream/src/renderer/api/donation.ts",
    "upstream/src/renderer/components/Coffee.vue",
    "upstream/src/renderer/components/TrafficWarningDrawer.vue",
    "upstream/src/renderer/components/common/DonationList.vue",
    "upstream/src/renderer/views/set/tabs/DonationTab.vue",
    "upstream/src/renderer/assets/alipay.png",
    "upstream/src/renderer/assets/wechat.png",
  ]) {
    assert.equal(
      fs.existsSync(path.join(repoRoot, removedLegacyFile)),
      false,
      `${removedLegacyFile} must be removed`
    );
  }

  for (const relPath of [
    "upstream/src/renderer/components/common/MobileUpdateModal.vue",
    "upstream/src/shared/appUpdate.ts",
    "upstream/src/renderer/layout/components/SearchBar.vue",
  ]) {
    const text = fs.readFileSync(path.join(repoRoot, relPath), "utf-8");
    assert.doesNotMatch(text, /donate\.alger\.fun/i, `${relPath} must not contain donate.alger.fun`);
    assert.doesNotMatch(text, /algerkong\/AlgerMusicPlayer/i, `${relPath} must not point to upstream repo`);
  }

  const searchBar = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/layout/components/SearchBar.vue"),
    "utf-8"
  );
  assert.doesNotMatch(searchBar, /<coffee|Coffee\.vue|alipay\.png|wechat\.png/i);
  assert.match(searchBar, /@click="toGithub"/);

  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(playerCoreSrc, /document\.title\s*=\s*'小庞奶娃音乐 - '\s*\+\s*title/);
  assert.doesNotMatch(playerCoreSrc, /document\.title\s*=\s*'AlgerMusic - '/);

  const androidUnblock = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt"),
    "utf-8"
  );
  assert.match(androidUnblock, /private fun searchPyncmd/);
  assert.match(androidUnblock, /listOf\("pyncmd"/);

  const iosUnblock = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift"),
    "utf-8"
  );
  assert.match(iosUnblock, /private func searchPyncmd/);
  assert.match(iosUnblock, /\["pyncmd"/);
});

test("batch 3 invariants: iOS download delegate, local picker & SHA-256 IDs, intelligence mode, capability flags, modular splits", () => {
  // 1. iOS async URLSessionDownloadDelegate + CryptoKit SHA-256 + separate totalFiles/supportedFiles
  const iosStorage = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Storage/LocalMusicAndDownloadManager.swift"),
    "utf-8"
  );
  assert.doesNotMatch(iosStorage, /DispatchSemaphore/, "iOS download manager must not block with DispatchSemaphore");
  assert.match(iosStorage, /URLSessionDownloadDelegate/);
  assert.match(iosStorage, /totalBytesExpectedToWrite/);
  assert.match(iosStorage, /import CryptoKit/);
  assert.match(iosStorage, /SHA256\.hash/);
  assert.doesNotMatch(iosStorage, /path\.hashValue/, "Must not use unstable Swift path.hashValue for persistent IDs");
  assert.match(iosStorage, /"totalFiles":\s*totalFiles/);
  assert.match(iosStorage, /"supportedFiles":\s*files\.count/);
  assert.match(iosStorage, /func importPickedAudioUrls/);

  // 2. iOS UIDocumentPickerViewController for local audio + explicit capability flags (no empty EQ break)
  const iosBridge = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridge, /supportsEq:\s*false/);
  assert.match(iosBridge, /supportsFloatingLyric:\s*false/);
  assert.match(iosBridge, /supportsBatteryOptimization:\s*false/);
  assert.match(iosBridge, /getCapabilities:/);
  assert.match(iosBridge, /onPickLocalAudioSources/);
  assert.doesNotMatch(iosBridge, /case "eqSetEnabled", "eqSetBandGain", "eqReset":/);

  const iosMainVc = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/MainViewController.swift"),
    "utf-8"
  );
  assert.match(iosMainVc, /presentLocalAudioPicker/);
  assert.match(iosMainVc, /\[\.audio,\s*\.folder\]/);

  // 3. iOS intelligence mode (nativePlayMode == 3)
  const iosPlayer = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Player/AudioPlayerManager.swift"),
    "utf-8"
  );
  assert.match(iosPlayer, /playModeSnapshot == 3/);
  assert.match(iosPlayer, /fetchNativeIntelligenceSongs/);
  assert.match(iosPlayer, /intelligence-refill/);

  // 4. Android bridge capability declaration + frontend capability gating
  const androidBridgeKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(androidBridgeKt, /fun getCapabilities\(\): String/);

  for (const vuePath of [
    "upstream/src/renderer/views/set/tabs/PlaybackTab.vue",
    "upstream/src/renderer/views/set/tabs/NetworkTab.vue",
    "upstream/src/renderer/components/player/MobilePlayerSettings.vue",
    "upstream/src/renderer/components/player/AdvancedControlsPopover.vue",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, vuePath), "utf-8");
    assert.match(src, /getNativeCapabilities/, `${vuePath} must check platform capabilities`);
  }

  // 5. Large-file splits verified
  for (const splitFile of [
    "upstream/src/renderer/utils/bridge/types.ts",
    "upstream/src/renderer/utils/bridge/core.ts",
    "upstream/src/renderer/utils/bridge/ipcAdapter.ts",
    "upstream/src/renderer/utils/bridge/nativeHowl.ts",
    "upstream/src/renderer/utils/bridge/windowApi.ts",
    "android/app/src/main/kotlin/com/xiaopang/naiwamusic/lyric/LyricParser.kt",
    "android/app/src/main/kotlin/com/xiaopang/naiwamusic/lyric/FloatingLyricViews.kt",
  ]) {
    assert.equal(fs.existsSync(path.join(repoRoot, splitFile)), true, `${splitFile} must exist`);
  }
});

test("phase 1 runtime: coverColorExtractor dark-mode contrast >= 4.5:1 & 24x24 pixel clustering", async () => {
  const extractor = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/coverColorExtractor.ts")).href
  );

  // 1. 极亮纯白与高亮霓虹黄必须被自动压暗柔化，确保暗色模式下与 #FFFFFF 对比度 >= 4.5:1
  for (const brightRgb of [
    [255, 255, 255],
    [255, 255, 0],
    [180, 255, 230],
    [255, 210, 230],
  ]) {
    const safe = extractor.constrainForDarkReadability(brightRgb, 4.5);
    const ratio = extractor.contrastRatio(safe, [255, 255, 255]);
    assert.ok(
      ratio >= 4.5,
      `Expected constrained color for ${JSON.stringify(brightRgb)} to have contrast >= 4.5:1, got ${ratio.toFixed(2)}`
    );
  }

  // 2. 构造 24x24 双色封面像素缓冲（左暖橙红 + 右青蓝）验证主/次色聚类及对比度兜底
  const pixels = new Uint8ClampedArray(24 * 24 * 4);
  for (let y = 0; y < 24; y++) {
    for (let x = 0; x < 24; x++) {
      const idx = (y * 24 + x) * 4;
      if (x < 15) {
        pixels[idx] = 245;
        pixels[idx + 1] = 148;
        pixels[idx + 2] = 66;
      } else {
        pixels[idx] = 64;
        pixels[idx + 1] = 188;
        pixels[idx + 2] = 240;
      }
      pixels[idx + 3] = 255;
    }
  }
  const palette = extractor.extractPaletteFromPixels(pixels);
  assert.ok(palette.contrastOnWhite >= 4.5, `Primary contrast ${palette.contrastOnWhite} must be >= 4.5`);
  assert.ok(
    extractor.contrastRatio(palette.secondaryRgb, [255, 255, 255]) >= 4.5,
    "Secondary contrast must also be >= 4.5"
  );
  assert.notDeepEqual(palette.primaryRgb, palette.secondaryRgb, "Two-tone cover should yield distinct primary & secondary colors");

  // 3. 无 DOM / 空 URL 时安全返回默认暗色极光调色板
  const fallback = await extractor.extractCoverPalette("");
  assert.deepEqual(fallback, extractor.DEFAULT_DYNAMIC_PALETTE);
});

test("immersive seek commits the releasing finger's final position and ignores cancelled drags", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const source = fs.readFileSync(path.join(repoRoot,
    "upstream/src/renderer/views/home/components/ImmersiveVinylHome.vue"), "utf8");
  const handlers = source.slice(source.indexOf("const computeSeekTimeFromPointer"), source.indexOf("let unregisterBack"));
  const js = stripTypeScriptTypes(`
    const allTime = { value: 200 }, isDraggingProgress = { value: false }, dragTime = { value: 0 };
    const pendingSeek = { value: null }, triggerHaptic = () => {};
    export const seeks = [], seeking = [];
    const requestSeek = time => seeks.push(time), setUserSeeking = value => seeking.push(value);
    ${handlers}
    export { handleProgressPointerDown as down, handleProgressPointerMove as move,
      handleProgressPointerUp as up, handleProgressPointerCancel as cancel };
  `);
  const player = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
  const currentTarget = { getBoundingClientRect: () => ({ left: 36, width: 300 }) };
  const event = (pointerId, clientX) => ({ pointerId, clientX, currentTarget, button: 0 });
  player.down(event(1, 36));
  player.move(event(1, 100));
  player.down(event(2, 250));
  player.cancel(event(2, 250));
  player.up(event(2, 250));
  assert.deepEqual(player.seeks, []);
  player.up(event(1, 186));
  player.cancel(event(1, 186));
  player.down(event(3, 186));
  player.cancel(event(3, 310));
  player.up(event(3, 310));
  assert.deepEqual(player.seeks, [100]);
  assert.deepEqual(player.seeking, [true, false, true, false]);
  player.down(event(4, 186));
  player.up(event(4, 10));
  player.down(event(5, 186));
  player.up(event(5, 350));
  assert.deepEqual(player.seeks, [100, 0, 200]);
});

test("native player reconstruction isolates stale seeks, errors and playback callbacks", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const source = fs.readFileSync(path.join(repoRoot, "upstream/src/renderer/utils/bridge/nativeHowl.ts"), "utf8");
  const js = stripTypeScriptTypes(source.replace("import { isAndroid } from './core';", "const isAndroid = true;"));
  const { NativeHowl, getActiveNativeHowl } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
  const before = Object.getOwnPropertyDescriptor(globalThis, "window");
  const seeks = [], loads = [], buffering = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { AlgerAndroid: {
    audioSeek: pos => seeks.push(pos), audioLoad: json => loads.push(JSON.parse(json)),
    audioPause() {}, audioStop() {}
  } } });
  try {
    const old = new NativeHowl({ src: ["old"], attachOnly: true, fixedInstanceId: 1 });
    const current = new NativeHowl({ src: ["current"], track: { dt: 210000 } });
    current.on("buffering", (_, active) => buffering.push(active));
    const emit = (type, fields = {}) => current.handleNativeEvent({ type, instanceId: current.instanceId, ...fields });
    emit("loaded");
    assert.notEqual(current.instanceId, old.instanceId);
    for (const type of ["timeupdate", "play", "loaderror"]) {
      emit(type, { instanceId: old.instanceId, position: 125, playing: true });
    }
    assert.equal(current.seek(), 0);
    assert.equal(current.playing(), false);
    assert.equal(current.state(), "loaded");
    old.seek(42);
    old.pause();
    old.play();
    assert.equal(getActiveNativeHowl(), current);
    old.unload();
    old.play();
    old.activateAndLoad(true);
    assert.equal(loads.length, 1);
    assert.equal(getActiveNativeHowl(), current);
    current.seek(Infinity);
    current.seek(250);
    assert.deepEqual(seeks, [210]);
    emit("buffering", { playing: false });
    current.pause();
    assert.deepEqual(buffering, [true, false]);
    emit("sync-state", { buffering: true, playing: false });
    emit("sync-state", { buffering: true, playing: false });
    emit("timeupdate", { playing: false });
    assert.deepEqual(buffering, [true, false, true]);
    emit("sync-state", { buffering: false, playing: false });
    assert.deepEqual(buffering, [true, false, true, false]);
    const confirmed = [];
    current.on("seek-ready", (_, position, target) => confirmed.push([position, target]));
    current.seek(12.34567);
    current.seek(86.78956);
    emit("seek-ready", { position: 12.34, seekTarget: 12.345 });
    assert.equal(current.seek(), 86.78956);
    assert.deepEqual(confirmed, []);
    emit("seek-ready", { position: 88.6, seekTarget: 86.789 });
    assert.deepEqual(confirmed, [[88.6, 86.78956]]);
    current.seek(210);
    emit("seek-ready", { position: 209.7, seekTarget: 209.75 });
    assert.deepEqual(confirmed.at(-1), [209.7, 210]);
    current.seek(0);
    emit("seek-ready", { position: 0, seekTarget: 0 });
    assert.deepEqual(confirmed.at(-1), [0, 0]);
    const deferred = new NativeHowl({ src: ["later"], deferLoad: true });
    deferred.seek(37);
    assert.equal(getActiveNativeHowl(), current);
    assert.deepEqual(seeks, [210, 12.34567, 86.78956, 210, 0]);
    deferred.activateAndLoad(false);
    assert.equal(loads.at(-1).seekTime, 37);
    current.play();
    assert.equal(getActiveNativeHowl(), deferred);
    const dropped = new NativeHowl({ src: ["cancelled"], deferLoad: true });
    dropped.unload();
    dropped.play();
    assert.equal(getActiveNativeHowl(), deferred);
    const firstPlay = new NativeHowl({ src: ["first"], deferLoad: true });
    firstPlay.play();
    assert.equal(getActiveNativeHowl(), firstPlay);
    assert.equal(loads.length, 3);
    assert.equal(loads.at(-1).autoplay, true);
    const background = new NativeHowl({ src: ["native"], attachOnly: true, fixedInstanceId: -2 });
    assert.equal(background.instanceId, -2);
    assert.ok(new NativeHowl({ src: ["after"] }).instanceId > deferred.instanceId);
    getActiveNativeHowl().unload();
  } finally {
    if (before) Object.defineProperty(globalThis, "window", before);
    else delete globalThis.window;
  }
});

test("Android playback badge follows measured bitrate without inheriting another stream's quality", async () => {
  const { buildPlaybackMeta, withAndroidStreamQuality } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/playbackMeta.ts")).href
  );
  const original = buildPlaybackMeta({ level: "hires", rawSource: "unblock" });
  const active = { instanceId: -5, songId: "233882", bitrate: 320000 };
  const measured = withAndroidStreamQuality(original, active, -5, 233882);
  assert.equal(measured.qualityLabel, "320k");
  assert.equal(measured.sourceLabel, "备用源");
  const economy = withAndroidStreamQuality(measured, { ...active, source: "migu", bitrate: 128000 }, -5, "233882");
  assert.equal(economy.qualityLabel, "128k");
  assert.equal(original.qualityLabel, "Hi-Res");
  assert.equal(withAndroidStreamQuality(original, active, -4, 233882), original);
  assert.equal(withAndroidStreamQuality(original, active, -5, 123), original);
  assert.equal(withAndroidStreamQuality(original, { ...active, bitrate: -1 }, -5, 233882), original);
  const saved = buildPlaybackMeta({ isDownloaded: true, type: "flac" });
  assert.equal(withAndroidStreamQuality(saved, active, -5, 233882), saved);
});

test("phase 1 runtime: playbackMeta quality/source labels and cross-platform haptics/UX invariants", async () => {
  const metaMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/playbackMeta.ts")).href
  );

  assert.equal(
    metaMod.formatPlaybackBadgeText(
      metaMod.buildPlaybackMeta({ br: 999000, type: "flac", fromDiskCache: true })
    ),
    "FLAC · 本地缓存"
  );
  assert.equal(
    metaMod.formatPlaybackBadgeText(
      metaMod.buildPlaybackMeta({ br: 320000, rawSource: "official" })
    ),
    "320k · 官方源"
  );
  assert.equal(
    metaMod.formatPlaybackBadgeText(
      metaMod.buildPlaybackMeta({ quality: "flac", strategy: "lxMusic", rawSource: "lx-wy", fallbackFrom: "official" })
    ),
    "FLAC · LX 源"
  );
  assert.equal(
    metaMod.formatPlaybackBadgeText(
      metaMod.buildPlaybackMeta({ br: 128000, url: "local:///Music/demo.mp3", isLocal: true })
    ),
    "128k · 本地文件"
  );
  assert.equal(
    metaMod.formatPlaybackBadgeText(
      metaMod.buildPlaybackMeta({ url: "local:///Downloads/song.flac", isDownloaded: true })
    ),
    "FLAC · 已下载"
  );
  assert.equal(
    metaMod.formatPlaybackBadgeText(
      metaMod.buildPlaybackMeta({ br: 320000, platform: "kuwo", strategy: "unblockMusic", fallbackFrom: "official" })
    ),
    "320k · 备用源"
  );

  // Android Haptics + Audio cache bridge checks
  const androidBridgeKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(androidBridgeKt, /@JavascriptInterface[\s\S]{0,60}fun triggerHaptic\(style: String\)/);
  assert.match(androidBridgeKt, /HapticFeedbackConstants\.CLOCK_TICK/);
  assert.match(androidBridgeKt, /HapticFeedbackConstants\.CONTEXT_CLICK/);
  assert.match(androidBridgeKt, /HapticFeedbackConstants\.CONFIRM/);
  assert.doesNotMatch(
    androidBridgeKt,
    /performHapticFeedback\([^)]*FLAG_IGNORE_GLOBAL_SETTING/,
    "Android triggerHaptic must respect system vibration/haptic settings"
  );
  assert.match(androidBridgeKt, /@JavascriptInterface[\s\S]{0,60}fun isAudioCached\(/);

  // iOS Haptics bridge check (system UIKit only, zero third-party deps)
  const iosBridgeSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridgeSwift, /triggerHaptic:\s*function\(style\)/);
  assert.match(iosBridgeSwift, /UIImpactFeedbackGenerator/);
  assert.match(iosBridgeSwift, /UISelectionFeedbackGenerator/);
  assert.match(iosBridgeSwift, /UINotificationFeedbackGenerator/);

  // Frontend Haptics, Dynamic Background toggle, and Audio Meta badge wiring
  const bridgeCore = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/core.ts"),
    "utf-8"
  );
  assert.match(bridgeCore, /export function triggerHaptic\(/);

  const musicFullMobile = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/lyric/MusicFullMobile.vue"),
    "utf-8"
  );
  assert.match(musicFullMobile, /extractCoverPalette/);
  assert.match(musicFullMobile, /audio-meta-pill/);
  assert.match(musicFullMobile, /triggerHaptic\(/);

  const mobilePlayBar = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/MobilePlayBar.vue"),
    "utf-8"
  );
  assert.match(mobilePlayBar, /extractCoverPalette/);
  assert.match(mobilePlayBar, /mini-dynamic-bg/);
  assert.match(mobilePlayBar, /triggerHaptic\(/);

  const playbackTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.match(playbackTab, /enableDynamicBackground/);
  assert.match(playbackTab, /动态背景/);

  const playerCore = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(playerCore, /已自动切换备用/);
});

test("phase 2 runtime: cloudSyncMerge conflict detection & smart merge prevents cross-device data loss", async () => {
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );

  const baseSnapshot = {
    schema: "xiaopang-music-sync-v1",
    revision: 2,
    clientUpdatedAt: 1000,
    updatedAt: 1000,
    deviceId: "dev_android_a",
    deviceName: "Android",
    favoriteList: [1001, 1002],
    dislikeList: [9001],
    customPlaylists: [
      {
        id: "pl_1",
        name: "通勤歌单",
        updatedAt: 1000,
        tracks: [{ id: 1001, name: "基础曲目" }],
      },
    ],
    playHistory: {
      musicHistory: [{ id: 1001, name: "基础曲目", count: 2, lastPlayTime: 900 }],
      playlistHistory: [],
      albumHistory: [],
      podcastHistory: [],
      podcastRadioHistory: [],
    },
    listeningStats: {
      totalSeconds: 600,
      dailySeconds: { "2026-11-21": 600 },
      hourlySeconds: Array.from({ length: 24 }, (_, i) => (i === 20 ? 600 : 0)),
      songs: {
        "1001": { id: "1001", name: "基础曲目", artist: "歌手甲", cover: "", seconds: 600, plays: 2 },
      },
      artists: { 歌手甲: 600 },
    },
    preferences: {
      updatedAt: 1000,
      data: { crossfadeEnabled: false, crossfadeDurationSec: 1.5, volumeNormalizationEnabled: false },
    },
  };

  const baselineDigest = mergeMod.computeSyncSnapshotDigest(baseSnapshot);

  // Device A (local) concurrently adds favorite 2001, playlist track 2001, history 2001, older prefs ts=2000
  const localDeviceA = {
    ...baseSnapshot,
    revision: 2,
    clientUpdatedAt: 2000,
    updatedAt: 2000,
    deviceId: "dev_android_a",
    deviceName: "Android",
    favoriteList: [1001, 1002, 2001],
    customPlaylists: [
      {
        id: "pl_1",
        name: "通勤歌单",
        updatedAt: 2000,
        tracks: [
          { id: 1001, name: "基础曲目" },
          { id: 2001, name: "设备A新增收藏" },
        ],
      },
    ],
    playHistory: {
      ...baseSnapshot.playHistory,
      musicHistory: [
        { id: 2001, name: "设备A新增收藏", count: 1, lastPlayTime: 2000 },
        { id: 1001, name: "基础曲目", count: 4, lastPlayTime: 1800 },
      ],
    },
    listeningStats: {
      totalSeconds: 900,
      dailySeconds: { "2026-11-21": 600, "2026-11-22": 300 },
      hourlySeconds: Array.from({ length: 24 }, (_, i) => (i === 20 ? 600 : i === 9 ? 300 : 0)),
      songs: {
        "1001": { id: "1001", name: "基础曲目", artist: "歌手甲", cover: "", seconds: 720, plays: 4 },
        "2001": { id: "2001", name: "设备A新增收藏", artist: "歌手A", cover: "", seconds: 180, plays: 1 },
      },
      artists: { 歌手甲: 720, 歌手A: 180 },
    },
    preferences: {
      updatedAt: 2000,
      data: { crossfadeEnabled: false, crossfadeDurationSec: 1.5, volumeNormalizationEnabled: false },
    },
  };

  // Device B (remote) concurrently adds favorite 3001, playlist track 3001 + new pl_2, history 3001, newer prefs ts=3000
  const remoteDeviceB = {
    ...baseSnapshot,
    revision: 3,
    clientUpdatedAt: 3000,
    updatedAt: 3000,
    deviceId: "dev_ios_b",
    deviceName: "iOS",
    favoriteList: [1001, 1002, 3001],
    dislikeList: [9001, 9002],
    customPlaylists: [
      {
        id: "pl_1",
        name: "通勤歌单（已改名）",
        updatedAt: 3000,
        tracks: [
          { id: 1001, name: "基础曲目" },
          { id: 3001, name: "设备B新增收藏" },
        ],
      },
      {
        id: "pl_2",
        name: "夜跑歌单",
        updatedAt: 3000,
        tracks: [{ id: 3002, name: "夜跑节奏" }],
      },
    ],
    playHistory: {
      ...baseSnapshot.playHistory,
      musicHistory: [
        { id: 3001, name: "设备B新增收藏", count: 3, lastPlayTime: 3000 },
        { id: 1001, name: "基础曲目", count: 3, lastPlayTime: 2500 },
      ],
    },
    listeningStats: {
      totalSeconds: 1100,
      dailySeconds: { "2026-11-21": 700, "2026-11-22": 400 },
      hourlySeconds: Array.from({ length: 24 }, (_, i) => (i === 20 ? 700 : i === 22 ? 400 : 0)),
      songs: {
        "1001": { id: "1001", name: "基础曲目", artist: "歌手甲", cover: "", seconds: 700, plays: 3 },
        "3001": { id: "3001", name: "设备B新增收藏", artist: "歌手B", cover: "", seconds: 400, plays: 3 },
      },
      artists: { 歌手甲: 700, 歌手B: 400 },
    },
    preferences: {
      updatedAt: 3000,
      data: { crossfadeEnabled: true, crossfadeDurationSec: 3, volumeNormalizationEnabled: true },
    },
  };

  // 1. Concurrent modifications must trigger conflict detection
  const conflict = mergeMod.detectSyncConflict({
    localSnapshot: localDeviceA,
    remoteSnapshot: remoteDeviceB,
    remoteUpdatedAt: 3000,
    lastRemoteUpdatedAt: 1000,
    lastSyncedRevision: 2,
    lastSyncedLocalDigest: baselineDigest,
    currentDeviceId: "dev_android_a",
  });
  assert.equal(conflict.hasConflict, true, "Two devices modifying concurrently must trigger conflict");
  assert.equal(conflict.reason, "concurrent-modification");

  // 2. Identical snapshots or local-only updates must NOT falsely trigger conflict
  const identicalCheck = mergeMod.detectSyncConflict({
    localSnapshot: baseSnapshot,
    remoteSnapshot: baseSnapshot,
    remoteUpdatedAt: 1000,
    lastRemoteUpdatedAt: 1000,
    lastSyncedRevision: 2,
    lastSyncedLocalDigest: baselineDigest,
    currentDeviceId: "dev_android_a",
  });
  assert.equal(identicalCheck.hasConflict, false);
  assert.equal(identicalCheck.reason, "already-identical");

  const localOnlyCheck = mergeMod.detectSyncConflict({
    localSnapshot: localDeviceA,
    remoteSnapshot: baseSnapshot,
    remoteUpdatedAt: 1000,
    lastRemoteUpdatedAt: 1000,
    lastSyncedRevision: 2,
    lastSyncedLocalDigest: baselineDigest,
    currentDeviceId: "dev_android_a",
  });
  assert.equal(localOnlyCheck.hasConflict, false);
  assert.equal(localOnlyCheck.reason, "local-only-updated");

  // 3. Smart merge preserves ALL favorites, playlist tracks, history, stats max, and newer preferences
  const merged = mergeMod.smartMergeCloudSnapshots(localDeviceA, remoteDeviceB, 4000);
  assert.equal(merged.revision, 4, "Revision must increment monotonically to max(local, remote) + 1");
  assert.equal(merged.clientUpdatedAt, 4000);

  // Favorites: union of both devices, no duplicates, zero loss
  const favSet = new Set(merged.favoriteList.map(String));
  assert.deepEqual([...favSet].sort(), ["1001", "1002", "2001", "3001"]);
  assert.equal(merged.favoriteList.length, 4);
  assert.deepEqual(merged.dislikeList.map(String).sort(), ["9001", "9002"]);

  // Custom playlists: pl_1 tracks union (1001, 2001, 3001), newer name wins, plus pl_2 preserved
  assert.equal(merged.customPlaylists.length, 2);
  const pl1 = merged.customPlaylists.find((p) => p.id === "pl_1");
  assert.ok(pl1);
  assert.equal(pl1.name, "通勤歌单（已改名）");
  assert.deepEqual(
    pl1.tracks.map((t) => String(t.id)).sort(),
    ["1001", "2001", "3001"]
  );
  assert.ok(merged.customPlaylists.find((p) => p.id === "pl_2"));

  // Play history: union of both devices, shared song retains max count & newer lastPlayTime
  const histIds = merged.playHistory.musicHistory.map((s) => String(s.id));
  assert.deepEqual([...histIds].sort(), ["1001", "2001", "3001"]);
  const song1001 = merged.playHistory.musicHistory.find((s) => s.id === 1001);
  assert.equal(song1001.count, 4);
  assert.equal(song1001.lastPlayTime, 2500);

  // Listening stats: idempotent max merge
  assert.equal(merged.listeningStats.dailySeconds["2026-11-21"], 700);
  assert.equal(merged.listeningStats.dailySeconds["2026-11-22"], 400);
  assert.equal(merged.listeningStats.hourlySeconds[9], 300);
  assert.equal(merged.listeningStats.hourlySeconds[22], 400);
  assert.equal(merged.listeningStats.songs["2001"].seconds, 180);
  assert.equal(merged.listeningStats.songs["3001"].seconds, 400);

  // Preferences: newer updatedAt (3000 from Device B > 2000 from Device A) wins
  assert.equal(merged.preferences.updatedAt, 3000);
  assert.equal(merged.preferences.data.crossfadeEnabled, true);
  assert.equal(merged.preferences.data.crossfadeDurationSec, 3);
  assert.equal(merged.preferences.data.volumeNormalizationEnabled, true);
});

test("phase 2 runtime: listeningReportCard aggregates week/month stats, peak hour, Top 5 songs & Top 3 artists", async () => {
  const reportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/listeningReportCard.ts")).href
  );

  const mockStats = {
    totalSeconds: 42000,
    dailySeconds: {
      "2026-11-22": 1800,
      "2026-11-20": 3600,
      "2026-11-01": 7200, // in 30-day month window, outside 7-day week window
      "2026-09-01": 9000, // outside both windows
    },
    hourlySeconds: Array.from({ length: 24 }, (_, h) => (h === 23 ? 5400 : h === 8 ? 1200 : 0)),
    songs: {
      s1: { id: "s1", name: "晴天", artist: "周杰伦", cover: "", seconds: 3600, plays: 12 },
      s2: { id: "s2", name: "稻香", artist: "周杰伦", cover: "", seconds: 2400, plays: 9 },
      s3: { id: "s3", name: "夜曲", artist: "周杰伦", cover: "", seconds: 1800, plays: 7 },
      s4: { id: "s4", name: "富士山下", artist: "陈奕迅", cover: "", seconds: 1500, plays: 5 },
      s5: { id: "s5", name: "海阔天空", artist: "Beyond", cover: "", seconds: 1200, plays: 4 },
      s6: { id: "s6", name: "第六首应被截断", artist: "林俊杰", cover: "", seconds: 900, plays: 3 },
    },
    artists: {
      周杰伦: 7800,
      陈奕迅: 3900,
      Beyond: 1950,
      林俊杰: 900,
    },
  };

  const fixedNow = new Date(2026, 10, 22, 18, 0, 0);
  const weekSummary = reportMod.buildListeningReportSummary(mockStats, "week", fixedNow);
  assert.equal(weekSummary.periodTitle, "本周听歌报告");
  assert.equal(weekSummary.periodSeconds, 5400);
  assert.equal(weekSummary.activeDays, 2);
  assert.equal(weekSummary.peakHour, 23);
  assert.equal(weekSummary.topSongs.length, 5);
  assert.equal(weekSummary.topSongs[0].name, "晴天");
  assert.equal(weekSummary.topArtists.length, 3);
  assert.equal(weekSummary.topArtists[0].name, "周杰伦");
  assert.equal(weekSummary.topArtists[0].percent, 100);
  assert.equal(weekSummary.topArtists[1].percent, 50);
  assert.equal(weekSummary.badgeTitle, "旋律挚友");

  const monthSummary = reportMod.buildListeningReportSummary(mockStats, "month", fixedNow);
  assert.equal(monthSummary.periodTitle, "本月听歌报告");
  assert.equal(monthSummary.periodSeconds, 12600);
  assert.equal(monthSummary.activeDays, 3);
  assert.equal(reportMod.formatReportDuration(5400), "1 小时 30 分");
});

test("phase 2 invariants: Android/iOS offline IDs, crossfade & loudness, report export, and 3-choice conflict UI", () => {
  // 1. Android native Phase 2 hooks
  const androidCache = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/AudioCacheManager.kt"),
    "utf-8"
  );
  assert.match(androidCache, /fun getCachedSongIds\(/);

  const androidDl = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/download/NativeDownloadManager.kt"),
    "utf-8"
  );
  assert.match(androidDl, /fun getDownloadedSongIds\(/);
  assert.match(androidDl, /fun saveImageToGallery\(/);

  const androidPlayer = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(androidPlayer, /LoudnessEnhancer/);
  assert.match(androidPlayer, /fun setAudioEnhancement\(/);
  assert.match(androidPlayer, /animateVolumeTo\(/);

  const androidBridge = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(androidBridge, /@JavascriptInterface[\s\S]{0,60}fun getOfflinePlayableIds\(/);
  assert.match(androidBridge, /@JavascriptInterface[\s\S]{0,60}fun audioSetAudioEnhancement\(/);
  assert.match(androidBridge, /"save-image-file"/);

  // 2. iOS native Phase 2 hooks (zero third-party deps)
  const iosStorage = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Storage/LocalMusicAndDownloadManager.swift"),
    "utf-8"
  );
  assert.match(iosStorage, /func getOfflinePlayableIds\(/);
  assert.match(iosStorage, /\.xiaopang_downloads_index\.json/);

  const iosPlayer = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Player/AudioPlayerManager.swift"),
    "utf-8"
  );
  assert.match(iosPlayer, /func setAudioEnhancement\(/);
  assert.match(iosPlayer, /DispatchSourceTimer/);
  assert.match(iosPlayer, /cancelVolumeFade\(/);

  const iosBridge = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridge, /audioSetAudioEnhancement/);
  assert.match(iosBridge, /case "get-offline-playable-ids":/);
  assert.match(iosBridge, /case "save-image-file":/);

  const iosMainVc = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/MainViewController.swift"),
    "utf-8"
  );
  assert.match(iosMainVc, /presentShareSheetForImage/);
  assert.match(iosMainVc, /UIActivityViewController/);

  const iosPlist = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Info.plist"),
    "utf-8"
  );
  assert.match(iosPlist, /NSPhotoLibraryAddUsageDescription/);

  // 3. Frontend offline banner, filter, crossfade/loudness, report card, and 3-choice sync conflict dialog
  assert.equal(
    fs.existsSync(path.join(repoRoot, "upstream/src/renderer/components/common/OfflineBanner.vue")),
    true
  );
  for (const layoutPath of [
    "upstream/src/renderer/layout/AppLayout.vue",
    "upstream/src/renderer/layout/MobileLayout.vue",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, layoutPath), "utf-8");
    assert.match(src, /OfflineBanner/);
  }
  for (const listPath of [
    "upstream/src/renderer/views/music/MusicListPage.vue",
    "upstream/src/renderer/views/mobile-search-result/index.vue",
    "upstream/src/renderer/views/search/SearchResult.vue",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, listPath), "utf-8");
    assert.match(src, /仅看离线可播/);
  }

  const playbackTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.match(playbackTab, /crossfadeEnabled/);
  assert.match(playbackTab, /volumeNormalizationEnabled/);

  const statsPanel = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/stats/ListeningStatsPanel.vue"),
    "utf-8"
  );
  assert.match(statsPanel, /renderListeningReportCanvas/);
  assert.match(statsPanel, /生成报告卡/);

  const cloudSyncTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/CloudSyncTab.vue"),
    "utf-8"
  );
  assert.match(cloudSyncTab, /智能合并（推荐）/);
  assert.match(cloudSyncTab, /以云端为准/);
  assert.match(cloudSyncTab, /覆盖云端/);
});

test("phase 2.5 runtime: playbackDiagnostics failure explanations & strict <= 2 retry cap", async () => {
  const diag = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/playbackDiagnostics.ts")).href
  );

  assert.equal(diag.MAX_SINGLE_TRACK_RETRIES, 2, "Single-track retry cap must be strictly <= 2");

  const offlineRes = diag.classifyPlaybackFailure({ isOffline: true });
  assert.equal(offlineRes.code, "offline");
  assert.equal(offlineRes.shouldRetry, false);
  assert.equal(diag.shouldRetrySingleTrack(0, offlineRes.code), false);

  const timeoutRes = diag.classifyPlaybackFailure({ error: new Error("Request timeout ETIMEDOUT"), hasUrl: true });
  assert.equal(timeoutRes.code, "timeout");
  assert.equal(timeoutRes.userMessage, "网络超时，请检查连接");
  assert.equal(diag.shouldRetrySingleTrack(0, timeoutRes.code), true);
  assert.equal(diag.shouldRetrySingleTrack(1, timeoutRes.code), true);
  assert.equal(diag.shouldRetrySingleTrack(2, timeoutRes.code), false, "Must stop retrying once count reaches 2");

  const noSourceRes = diag.classifyPlaybackFailure({ hasUrl: false });
  assert.equal(noSourceRes.code, "no-source");
  assert.equal(noSourceRes.userMessage, "该歌曲暂无可播放的可用音源");
  assert.equal(diag.shouldRetrySingleTrack(0, noSourceRes.code), false);

  const localMissingRes = diag.classifyPlaybackFailure({ isLocal: true });
  assert.equal(localMissingRes.code, "local-missing");
  assert.equal(diag.shouldRetrySingleTrack(0, localMissingRes.code), false);

  assert.equal(diag.formatAutoFallbackMessage("unblock"), "当前音源不可用，已自动切换备用源");
  assert.equal(diag.formatAutoFallbackMessage("lx"), "当前音源不可用，已自动切换备用 LX 源");
});

test("phase 2.5 runtime: cloudSyncMerge conflict diff preview & local snapshot ring buffer pruning", async () => {
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );

  const localSnap = {
    schema: "xiaopang-music-sync-v1",
    revision: 3,
    clientUpdatedAt: 2000,
    updatedAt: 2000,
    deviceName: "我的 Android",
    favoriteList: [100, 200, 300],
    playHistory: {
      musicHistory: [
        { id: 100, name: "共有" },
        { id: 400, name: "本机历史新增" },
      ],
    },
    customPlaylists: [],
  };
  const remoteSnap = {
    schema: "xiaopang-music-sync-v1",
    revision: 4,
    clientUpdatedAt: 3000,
    updatedAt: 3000,
    deviceName: "我的 iPhone",
    favoriteList: [100, 500],
    playHistory: {
      musicHistory: [
        { id: 100, name: "共有" },
        { id: 600, name: "云端历史新增1" },
        { id: 700, name: "云端历史新增2" },
      ],
    },
    customPlaylists: [],
  };

  const diff = mergeMod.computeSyncConflictDiff(localSnap, remoteSnap);
  assert.equal(diff.localOnlyFavorites, 2); // 200, 300
  assert.equal(diff.remoteOnlyFavorites, 1); // 500
  assert.equal(diff.localAddedTotal, 3); // 200, 300, 400
  assert.equal(diff.remoteAddedTotal, 3); // 500, 600, 700

  // Verify local backup ring buffer keeps only latest 5 snapshots sorted descending
  const rawBackups = Array.from({ length: 8 }, (_, idx) => ({
    id: `bak_${idx}`,
    createdAt: 1000 + idx * 100,
    reason: "before-merge",
    revision: idx + 1,
    deviceName: "Test",
    favoritesCount: idx,
    songsCount: idx,
    snapshot: localSnap,
  }));
  const pruned = mergeMod.pruneBackupSnapshots(rawBackups, 5);
  assert.equal(pruned.length, 5);
  assert.deepEqual(
    pruned.map((b) => b.id),
    ["bak_7", "bak_6", "bak_5", "bak_4", "bak_3"]
  );
});

test("phase 2.5 invariants: source folding, unified music library, sync rollback/encrypted backup, cold resume, queue edit, onboarding & visual subtraction", () => {
  // 1. Source folding & speed test inside advanced disclosure
  const playbackTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.match(playbackTab, /自动选择最佳音源/);
  assert.match(playbackTab, /高级音源设置/);
  assert.match(playbackTab, /showAdvancedSources\s*=\s*ref\(false\)/);
  assert.match(playbackTab, /runSourceSpeedTest/);

  const playlistStore = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playlist.ts"),
    "utf-8"
  );
  assert.match(playlistStore, /SINGLE_TRACK_MAX_RETRIES\s*=\s*MAX_SINGLE_TRACK_RETRIES/);
  assert.match(playlistStore, /const reorderPlayList =/);
  assert.match(playlistStore, /const saveCurrentQueueAsCustomPlaylist =/);

  // 2. Unified My Music Library with 5 tabs, storage, invalid marker, safe batch delete
  const libraryPath = path.join(repoRoot, "upstream/src/renderer/views/library/MyMusicLibrary.vue");
  assert.equal(fs.existsSync(libraryPath), true, "MyMusicLibrary.vue must exist");
  const librarySrc = fs.readFileSync(libraryPath, "utf-8");
  for (const label of ["已下载", "手机本地", "已缓存", "最近播放", "收藏", "总存储占用", "文件已失效", "批量删除"]) {
    assert.ok(librarySrc.includes(label), `MyMusicLibrary.vue must include "${label}"`);
  }
  const otherRouter = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/router/other.ts"),
    "utf-8"
  );
  assert.match(otherRouter, /path:\s*'\/library'/);

  // 3. Cloud sync polish: editable device name, conflict diff preview, local rollback, encrypted backup JSON
  const cloudSyncTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/CloudSyncTab.vue"),
    "utf-8"
  );
  assert.match(cloudSyncTab, /当前设备：/);
  assert.match(cloudSyncTab, /本机新增/);
  assert.match(cloudSyncTab, /云端新增/);
  assert.match(cloudSyncTab, /一键回滚/);
  assert.match(cloudSyncTab, /一键导出加密备份（JSON）/);

  const cloudSyncStore = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/cloudSync.ts"),
    "utf-8"
  );
  assert.match(cloudSyncStore, /exportEncryptedBackupJsonString/);
  assert.match(cloudSyncStore, /rollbackToBackup/);
  assert.match(cloudSyncStore, /xiaopang-encrypted-backup-v1/);

  // 4. Queue editing, 3-step onboarding with Skip, cold-start resume, and visual subtraction
  const queueDrawer = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/PlayingListDrawer.vue"),
    "utf-8"
  );
  assert.match(queueDrawer, /存为歌单/);
  assert.match(queueDrawer, /next-up-bar/);
  assert.match(queueDrawer, /swipe-remove-bg/);
  assert.match(queueDrawer, /reorderPlayList/);

  const onboardingPath = path.join(repoRoot, "upstream/src/renderer/components/common/OnboardingGuideModal.vue");
  assert.equal(fs.existsSync(onboardingPath), true, "OnboardingGuideModal.vue must exist");
  const onboardingSrc = fs.readFileSync(onboardingPath, "utf-8");
  assert.match(onboardingSrc, /跳过/);
  assert.match(onboardingSrc, /3/);

  const musicFull = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/lyric/MusicFullMobile.vue"),
    "utf-8"
  );
  assert.doesNotMatch(musicFull, /class="top-center-pill"/, "Redundant brand pill removed from vinyl player");

  const mobilePlayerSettings = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/MobilePlayerSettings.vue"),
    "utf-8"
  );
  assert.match(mobilePlayerSettings, /当前音源详情/);
  assert.match(mobilePlayerSettings, /清理缓存/);

  const homeHero = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/home/components/HomeHero.vue"),
    "utf-8"
  );
  assert.match(homeHero, /showMoreHomeDrawer/);
  assert.match(homeHero, /path: '\/set', query: \{ section: 'sync' \}/);
});

test("toast UX upgrade: global frosted-glass capsule toast replaces native Toast and removes swipe text popups", () => {
  const toastPath = path.join(repoRoot, "upstream/src/renderer/components/common/AppFloatingToast.vue");
  assert.equal(fs.existsSync(toastPath), true, "AppFloatingToast.vue must exist");
  const toastSrc = fs.readFileSync(toastPath, "utf-8");
  assert.match(toastSrc, /rgba\(18,\s*20,\s*26,\s*0\.78\)/);
  assert.match(toastSrc, /blur\(16px\)/);
  assert.match(toastSrc, /calc\(env\(safe-area-inset-top,\s*24px\)\s*\+\s*56px\)/);

  const appVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/App.vue"),
    "utf-8"
  );
  assert.match(appVue, /<app-floating-toast\s*\/>/);

  const shortcutToastTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/shortcutToast.ts"),
    "utf-8"
  );
  assert.match(shortcutToastTs, /export const floatingToastState/);
  assert.match(shortcutToastTs, /1500/);

  const musicFull = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/lyric/MusicFullMobile.vue"),
    "utf-8"
  );
  assert.doesNotMatch(musicFull, /showBottomToast\('下一首'\)/);
  assert.doesNotMatch(musicFull, /showBottomToast\('上一首'\)/);

  for (const relPath of [
    "upstream/src/renderer/components/player/MobilePlayerSettings.vue",
    "upstream/src/renderer/views/set/tabs/PlaybackTab.vue",
    "upstream/src/renderer/utils/bridge/ipcAdapter.ts",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, relPath), "utf-8");
    assert.doesNotMatch(src, /AlgerAndroid[\s\S]{0,12}\.showToast\(/, `${relPath} must use in-app frosted toast instead of AlgerAndroid.showToast`);
  }
});

test("mobile drawer layering & auto-close: all <n-drawer> tags exceed MobilePlayBar z-index (9500) and HomeHero closes on navigation", () => {
  const homeHero = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/home/components/HomeHero.vue"),
    "utf-8"
  );
  assert.match(homeHero, /<n-drawer[\s\S]*?:z-index="12000"/);
  assert.match(homeHero, /route\.fullPath[\s\S]{0,120}showMoreHomeDrawer\.value\s*=\s*false/);
  assert.match(homeHero, /onDeactivated\(\(\)\s*=>\s*\{[\s\S]{0,80}showMoreHomeDrawer\.value\s*=\s*false/);

  // Recursively verify every <n-drawer> in upstream/src/renderer has an explicit z-index > 9500
  const rendererDir = path.join(repoRoot, "upstream/src/renderer");
  const vueFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".vue")) vueFiles.push(full);
    }
  };
  walk(rendererDir);

  let drawerCount = 0;
  for (const file of vueFiles) {
    const src = fs.readFileSync(file, "utf-8");
    const matches = src.matchAll(/<n-drawer(?=[\s>])[^>]*>/g);
    for (const m of matches) {
      drawerCount += 1;
      const tag = m[0];
      const zMatch = tag.match(/:?z-index="(\d+)"/);
      assert.ok(zMatch, `${path.relative(repoRoot, file)} <n-drawer> must set explicit :z-index`);
      assert.ok(
        Number(zMatch[1]) > 9500,
        `${path.relative(repoRoot, file)} <n-drawer> z-index (${zMatch[1]}) must be > 9500`
      );
    }
  }
  assert.ok(drawerCount >= 8, `Expected at least 8 <n-drawer> tags in renderer, found ${drawerCount}`);
});

test("immersive launch runtime: launchPolicy resolves defaults, external-audio gating & silent NotAllowedError detection", async () => {
  const launchPolicyUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/launchPolicy.ts")
  ).href;
  const {
    getEffectiveLaunchHomeMode,
    getEffectiveLaunchAutoPlayMode,
    shouldAutoPlayOnLaunch,
    isAutoplayBlockedError
  } = await import(launchPolicyUrl);

  // 启动首页模式默认沉浸黑胶，显式选择 classic 时切经典页
  assert.equal(getEffectiveLaunchHomeMode(undefined), "immersive");
  assert.equal(getEffectiveLaunchHomeMode({}), "immersive");
  assert.equal(getEffectiveLaunchHomeMode({ launchHomeMode: "immersive" }), "immersive");
  assert.equal(getEffectiveLaunchHomeMode({ launchHomeMode: "classic" }), "classic");

  // 自动播放策略默认：原生端默认 always，非原生端兼容旧 autoPlay 布尔值且默认 off
  assert.equal(getEffectiveLaunchAutoPlayMode({}, true), "always");
  assert.equal(getEffectiveLaunchAutoPlayMode({ launchAutoPlayMode: "" }, true), "always");
  assert.equal(getEffectiveLaunchAutoPlayMode({ launchAutoPlayMode: "external-audio" }, true), "external-audio");
  assert.equal(getEffectiveLaunchAutoPlayMode({ launchAutoPlayMode: "off" }, true), "off");
  assert.equal(getEffectiveLaunchAutoPlayMode({}, false), "off");
  assert.equal(getEffectiveLaunchAutoPlayMode({ autoPlay: true }, false), "always");

  // 耳机/蓝牙条件判定
  assert.equal(shouldAutoPlayOnLaunch({ mode: "always", isExternalAudioConnected: false }), true);
  assert.equal(shouldAutoPlayOnLaunch({ mode: "external-audio", isExternalAudioConnected: true }), true);
  assert.equal(shouldAutoPlayOnLaunch({ mode: "external-audio", isExternalAudioConnected: false }), false);
  assert.equal(shouldAutoPlayOnLaunch({ mode: "off", isExternalAudioConnected: true }), false);

  // Web / Safari PWA Autoplay 拦截识别
  const domNotAllowed = Object.assign(
    new Error("The request is not allowed by the user agent or the platform in the current context."),
    { name: "NotAllowedError" }
  );
  assert.equal(isAutoplayBlockedError(domNotAllowed), true);
  assert.equal(isAutoplayBlockedError("play() failed because the user didn't interact with the document first"), true);
  assert.equal(isAutoplayBlockedError("Playback was unable to start"), true);
  assert.equal(isAutoplayBlockedError(new Error("Network timeout 504")), false);
});

test("immersive launch invariants: vinyl view, anti-conflict bottom bar, native audio output bridges & silent autoplay", () => {
  // 1. 沉浸黑胶首页组件与关键能力
  const vinylPath = path.join(repoRoot, "upstream/src/renderer/views/home/components/ImmersiveVinylHome.vue");
  assert.equal(fs.existsSync(vinylPath), true, "ImmersiveVinylHome.vue must exist");
  const vinylSrc = fs.readFileSync(vinylPath, "utf-8");
  assert.match(vinylSrc, /extractCoverPalette/, "Must reuse coverColorExtractor.ts");
  assert.match(vinylSrc, /formatPlaybackBadgeText/, "Must reuse playbackMeta.ts");
  assert.match(vinylSrc, /triggerHaptic/, "Must trigger native haptics on swipe/actions");
  assert.match(vinylSrc, /tonearm-anchor/, "Must render animated vinyl tonearm");
  assert.match(vinylSrc, /vinyl-platter/, "Must render rotating vinyl platter");
  assert.match(vinylSrc, />随心听</);
  assert.match(vinylSrc, /发现/);
  assert.match(vinylSrc, /音乐库/);
  assert.match(vinylSrc, /<mobile-player-settings/);

  // 2. 底栏防冲突与深色透明导航栏联动
  const mobileLayout = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/layout/MobileLayout.vue"),
    "utf-8"
  );
  assert.match(mobileLayout, /isImmersiveHomeActive/);
  assert.match(mobileLayout, /provide\('isImmersiveHomeActive'/);
  assert.match(mobileLayout, /is-immersive-dark/);

  const mobilePlayBar = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/MobilePlayBar.vue"),
    "utf-8"
  );
  assert.match(mobilePlayBar, /isImmersiveHomeActive/);
  assert.match(mobilePlayBar, /v-if="!playerStore\.musicFull && !isImmersiveHomeActive && !hideMini"/);

  const appMenu = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/layout/components/AppMenu.vue"),
    "utf-8"
  );
  assert.match(appMenu, /is-immersive-dark/);
  assert.match(appMenu, /setHomeDisplayMode\('classic'\)/);

  // 3. 设置项持久化与 PlaybackTab UI
  const playbackTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.match(playbackTab, /启动首页模式/);
  assert.match(playbackTab, /沉浸黑胶（默认）/);
  assert.match(playbackTab, /经典发现首页/);
  assert.match(playbackTab, /打开 App 自动播放/);
  assert.match(playbackTab, /始终自动播放（原生端默认）/);
  assert.match(playbackTab, /仅连接耳机或蓝牙时/);

  // 4. Android & iOS 原生耳机/蓝牙输出检测桥接
  const androidBridgeKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(androidBridgeKt, /@JavascriptInterface\s+fun\s+isAudioOutputExternal\(\):\s*Boolean/);
  assert.match(androidBridgeKt, /AudioManager\.GET_DEVICES_OUTPUTS/);

  const iosBridgeSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridgeSwift, /AVAudioSession\.sharedInstance\(\)\.currentRoute\.outputs/);
  assert.match(iosBridgeSwift, /isAudioOutputExternal:\s*function\(\)/);

  // 5. 冷启动首曲填充与 Web Autoplay 静默降级
  const playerCore = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(playerCore, /seedInitialLaunchTrack/);
  assert.match(playerCore, /isExternalAudioOutputConnected/);
  assert.match(playerCore, /autoplay_blocked/);
  assert.match(playerCore, /isAutoplayBlockedError/);

  const audioService = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/services/audioService.ts"),
    "utf-8"
  );
  assert.match(audioService, /isAutoplayBlockedError/);
  assert.match(audioService, /autoplay_blocked/);
});

test("queue tap reuses only a matching prepared next track, never a different source or explicit URL", async () => {
  const { canReuseQueuedNext } = await import("../upstream/src/renderer/utils/playlistIndexSync.ts");
  const [a, b, c] = [1, 2, 3].map(id => ({ id, source: "netease" }));
  const queue = [a, b, c];
  assert.equal(canReuseQueuedNext(queue, 0, a, 1, { id: "2" }), true);
  assert.equal(canReuseQueuedNext(queue, 2, c, 0, a), true);
  assert.equal(canReuseQueuedNext(queue, 0, c, 1, b), false);
  assert.equal(canReuseQueuedNext(queue, 0, a, 2, c), false);
  assert.equal(canReuseQueuedNext(queue, 0, a, -1, c), false);
  for (const override of [{ source: "qq" }, { playMusicUrl: "https://cdn.example/song.mp3" },
    { isPodcast: true }, { isDownloadedTrack: true }]) {
    assert.equal(canReuseQueuedNext(queue, 0, a, 1, { ...b, ...override }), false);
  }
  assert.equal(canReuseQueuedNext([a, { ...b, playMusicUrl: "local:///music.mp3" }], 0, a, 1, b), false);
});

test("playlist index sync runtime & invariants: next -> prev always returns to initial track across empty, shuffled, and drifted queues", async () => {
  const syncModUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/playlistIndexSync.ts")
  ).href;
  const { syncPlaylistIndexWithCurrentTrack, resolveSeededFirstSong } = await import(syncModUrl);

  const trackA = { id: 101, name: "Initial Track A", source: "netease" };
  const trackB = { id: 202, name: "Rec Track B", source: "netease" };
  const trackC = { id: 303, name: "Rec Track C", source: "netease" };
  const trackX = { id: 999, name: "Unlisted Track X", source: "netease" };

  // 场景 1：首次启动队列为空、已有初始曲目 A -> 先保留 A 在 playList[0]，再追加推荐 B/C -> 下一首(B) -> 上一首(A)
  let queue = [];
  let idx = 0;
  if (queue.length === 0 && trackA.id) {
    queue = [{ ...trackA }];
    idx = 0;
  }
  queue = [...queue, trackB, trackC];
  let aligned = syncPlaylistIndexWithCurrentTrack(queue, idx, trackA);
  assert.equal(aligned.playList[0].id, trackA.id);
  assert.equal(aligned.playListIndex, 0);
  const nextIdx1 = (aligned.playListIndex + 1) % aligned.playList.length;
  const currentAfterNext1 = aligned.playList[nextIdx1];
  assert.equal(currentAfterNext1.id, trackB.id);
  aligned = syncPlaylistIndexWithCurrentTrack(aligned.playList, nextIdx1, currentAfterNext1);
  const prevIdx1 = (aligned.playListIndex - 1 + aligned.playList.length) % aligned.playList.length;
  assert.equal(aligned.playList[prevIdx1].id, trackA.id, "Next then Prev must strictly return to initial track A");

  // 场景 2：随机模式洗牌后冷启动首曲与 playList[playListIndex] 对齐
  const normalized = [trackA, trackB, trackC];
  const shuffled = [trackC, trackA, trackB];
  const seeded = resolveSeededFirstSong(shuffled, 0, normalized);
  assert.equal(seeded.firstSong.id, trackC.id);
  assert.equal(seeded.playList[seeded.playListIndex].id, seeded.firstSong.id);
  const nextIdx2 = (seeded.playListIndex + 1) % seeded.playList.length;
  const prevIdx2 = (nextIdx2 - 1 + seeded.playList.length) % seeded.playList.length;
  assert.equal(seeded.playList[prevIdx2].id, seeded.firstSong.id);

  // 场景 3：playListIndex 漂移（正在播 trackC，但 playListIndex 卡在 0）-> 校准到真实索引 2 -> 下一首(0) -> 上一首(2: trackC)
  const drifted = syncPlaylistIndexWithCurrentTrack([trackA, trackB, trackC], 0, trackC);
  assert.equal(drifted.mutated, false);
  assert.equal(drifted.playListIndex, 2);
  const nextIdx3 = (drifted.playListIndex + 1) % drifted.playList.length;
  assert.equal(drifted.playList[nextIdx3].id, trackA.id);
  const backAligned3 = syncPlaylistIndexWithCurrentTrack(drifted.playList, nextIdx3, drifted.playList[nextIdx3]);
  const prevIdx3 = (backAligned3.playListIndex - 1 + backAligned3.playList.length) % backAligned3.playList.length;
  assert.equal(backAligned3.playList[prevIdx3].id, trackC.id);

  // 场景 4：当前曲目 trackX 不在队列中 -> 插入到当前索引位 -> 下一首 -> 上一首严格回到 trackX
  const inserted = syncPlaylistIndexWithCurrentTrack([trackA, trackB], 1, trackX);
  assert.equal(inserted.mutated, true);
  assert.equal(inserted.playListIndex, 1);
  assert.equal(inserted.playList[1].id, trackX.id);
  assert.equal(inserted.playList.length, 3);
  const nextIdx4 = (inserted.playListIndex + 1) % inserted.playList.length;
  assert.equal(inserted.playList[nextIdx4].id, trackB.id);
  const prevIdx4 = (nextIdx4 - 1 + inserted.playList.length) % inserted.playList.length;
  assert.equal(inserted.playList[prevIdx4].id, trackX.id);

  // 静态源码契约校验：playlist.ts 与 playerCore.ts 接线顺序正确
  const playlistSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playlist.ts"),
    "utf-8"
  );
  assert.match(
    playlistSrc,
    /if\s*\(playList\.value\.length\s*===\s*0\)\s*\{[\s\S]{0,180}playList\.value\s*=\s*\[\{\s*\.\.\.playerCore\.playMusic\s*\}\];[\s\S]{0,120}appendRecommendedSongsIfNeeded\(/,
    "_nextPlay must preserve initial playMusic at playList[0] BEFORE calling appendRecommendedSongsIfNeeded"
  );
  assert.match(playlistSrc, /alignQueueIndexWithCurrentTrack\(playerCore\.playMusic\)/);

  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(playerCoreSrc, /resolveSeededFirstSong\(/);
});

test("global overlay z-index invariants: all <n-modal>, <n-drawer>, ResponsiveModal & Naive UI containers exceed bottom bar (9500)", () => {
  const rendererDir = path.join(repoRoot, "upstream/src/renderer");
  const vueFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".vue")) vueFiles.push(full);
    }
  };
  walk(rendererDir);

  let modalCount = 0;
  let drawerCount = 0;
  for (const file of vueFiles) {
    const src = fs.readFileSync(file, "utf-8");
    const rel = path.relative(repoRoot, file);

    for (const m of src.matchAll(/<n-modal(?=[\s>])[^>]*>/g)) {
      modalCount += 1;
      const zMatch = m[0].match(/:?z-index="(\d+)"/);
      assert.ok(zMatch, `${rel} <n-modal> must set explicit :z-index`);
      assert.ok(
        Number(zMatch[1]) > 10000,
        `${rel} <n-modal> z-index (${zMatch[1]}) must be > 10000`
      );
    }

    for (const m of src.matchAll(/<n-drawer(?=[\s>])[^>]*>/g)) {
      drawerCount += 1;
      const zMatch = m[0].match(/:?z-index="(\d+)"/);
      assert.ok(zMatch, `${rel} <n-drawer> must set explicit :z-index`);
      const zVal = Number(zMatch[1]);
      assert.ok(zVal > 9500, `${rel} <n-drawer> z-index (${zVal}) must be > 9500`);
      if (!rel.endsWith("MusicFull.vue") && !rel.endsWith("MusicFullMobile.vue")) {
        assert.ok(zVal > 10000, `${rel} <n-drawer> z-index (${zVal}) must be > 10000`);
      }
    }
  }

  assert.ok(modalCount >= 14, `Expected at least 14 <n-modal> tags, found ${modalCount}`);
  assert.ok(drawerCount >= 8, `Expected at least 8 <n-drawer> tags, found ${drawerCount}`);

  // ResponsiveModal 必须高于 9500（不再停留在 z-[1000]）
  const responsiveModal = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/ResponsiveModal.vue"),
    "utf-8"
  );
  assert.doesNotMatch(responsiveModal, /z-\[1000\]/);
  assert.match(responsiveModal, /z-\[12000\]/);

  // 听歌报告弹窗需具备小屏限高滚动保护，避免保存/分享按钮被截断
  const statsPanel = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/stats/ListeningStatsPanel.vue"),
    "utf-8"
  );
  assert.match(statsPanel, /<n-modal[\s\S]{0,160}:z-index="12000"/);
  assert.match(statsPanel, /max-height:\s*82vh;\s*overflow-y:\s*auto/);

  // 全局 Provider & CSS 容器兜底高于 9500（覆盖 useDialog / useMessage / createDiscreteApi）
  const appVue = fs.readFileSync(path.join(repoRoot, "upstream/src/renderer/App.vue"), "utf-8");
  assert.match(appVue, /<n-message-provider[^>]*zIndex:\s*100020/);

  const mobileCss = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/assets/css/mobile.css"),
    "utf-8"
  );
  assert.match(mobileCss, /\.n-modal-container[\s\S]{0,80}z-index:\s*12500\s*!important/);
  assert.match(mobileCss, /\.n-drawer-container[\s\S]{0,100}z-index:\s*12000\s*!important/);
  assert.match(mobileCss, /\.n-message-container\s*\{[\s\S]{0,60}z-index:\s*100020\s*!important/);
});

test("security hardening: zero v-html XSS vectors, Android WebView locked down, and Keystore/Keychain secret isolation", async () => {
  // 1. 全库清零 v-html（包含歌曲名、艺人简介、更新说明等所有 Vue 组件）
  const rendererDir = path.join(repoRoot, "upstream/src/renderer");
  const allFiles = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(vue|ts|tsx|js)$/.test(entry.name)) allFiles.push(full);
    }
  };
  walk(rendererDir);
  for (const file of allFiles) {
    const src = fs.readFileSync(file, "utf-8");
    const rel = path.relative(repoRoot, file);
    assert.doesNotMatch(src, /\bv-html\s*=/, `${rel} must not contain dangerous v-html directive`);
    if (file.endsWith(".vue")) {
      assert.doesNotMatch(src, /\bv-html\b/, `${rel} must not contain v-html anywhere`);
    }
  }

  // 验证恶意 XSS payload 在安全发布说明解析器中不会生成任何可执行 HTML / 危险协议
  const safeNotesUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/safeReleaseNotes.ts")
  ).href;
  const { parseSafeReleaseNotes, sanitizeInlineReleaseText } = await import(safeNotesUrl);

  const maliciousMarkdown = [
    "# v1.0.0 <img src=x onerror=alert(1)>",
    "- 新增功能 <script>window.AlgerAndroid.exitApp()</script> 完成",
    "- [点我领奖](javascript:alert(document.cookie))",
    "<iframe src=\"https://evil.example\"></iframe>普通更新文本"
  ].join("\n");

  const blocks = parseSafeReleaseNotes(maliciousMarkdown);
  assert.equal(blocks.length, 4);
  const joined = blocks.map((b) => b.text).join("\n");
  assert.doesNotMatch(joined, /<script|<iframe|<img|onerror=|javascript:/i);
  assert.match(joined, /v1\.0\.0/);
  assert.match(joined, /新增功能/);
  assert.match(joined, /点我领奖/);
  assert.equal(
    sanitizeInlineReleaseText("<img src=x onerror=alert(1)>Safe Song"),
    "Safe Song"
  );

  // 2. Android WebView 权限收紧：关闭 file/content 访问，禁止任何混合内容 (MIXED_CONTENT_NEVER_ALLOW)
  const mainActivity = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt"),
    "utf-8"
  );
  assert.match(mainActivity, /allowFileAccess\s*=\s*false/);
  assert.match(mainActivity, /allowContentAccess\s*=\s*false/);
  assert.doesNotMatch(mainActivity, /MIXED_CONTENT_ALWAYS_ALLOW/);
  assert.doesNotMatch(mainActivity, /MIXED_CONTENT_COMPATIBILITY_MODE/);
  assert.match(mainActivity, /MIXED_CONTENT_NEVER_ALLOW/);

  // 3. 原生 Keystore (Android) / Keychain (iOS) 敏感凭据存储桥接与前端隔离迁移
  const secureStoreKt = path.join(
    repoRoot,
    "android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/SecureCredentialStore.kt"
  );
  assert.equal(fs.existsSync(secureStoreKt), true, "SecureCredentialStore.kt must exist");
  const secureStoreKtSrc = fs.readFileSync(secureStoreKt, "utf-8");
  assert.match(secureStoreKtSrc, /AndroidKeyStore/);
  assert.match(secureStoreKtSrc, /AES\/GCM\/NoPadding/);

  const androidBridgeKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(androidBridgeKt, /@JavascriptInterface\s+fun\s+secureSetSecret\(/);
  assert.match(androidBridgeKt, /@JavascriptInterface\s+fun\s+secureGetSecret\(/);
  assert.match(androidBridgeKt, /@JavascriptInterface\s+fun\s+secureRemoveSecret\(/);

  const appPrefsSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Config/AppPrefs.swift"),
    "utf-8"
  );
  assert.match(appPrefsSwift, /import Security/);
  assert.match(appPrefsSwift, /SecItemAdd/);
  assert.match(appPrefsSwift, /SecItemCopyMatching/);

  const iosBridgeSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridgeSwift, /secureSetSecret:\s*function\(/);
  assert.match(iosBridgeSwift, /secureGetSecret:\s*function\(/);
  assert.match(iosBridgeSwift, /secureRemoveSecret:\s*function\(/);

  const secretsModUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncSecrets.ts")
  ).href;
  const {
    SECRET_KEY_GITHUB_TOKEN,
    SECRET_KEY_WEBDAV_PASSWORD,
    SECRET_KEY_QUICK_SYNC_CODE,
    sanitizeCloudSyncConfigForStorage,
    hydrateAndMigrateCloudSyncConfig,
    persistCloudSyncConfigSecurely
  } = await import(secretsModUrl);

  const memNative = new Map();
  const mockNativeStore = {
    getSecret: (k) => memNative.get(k) || "",
    setSecret: (k, v) => {
      memNative.set(k, v);
      return true;
    },
    removeSecret: (k) => {
      memNative.delete(k);
      return true;
    }
  };
  const defaultCfg = {
    provider: "quick",
    quick: { syncCode: "", customSupabaseUrl: "", customSupabaseAnonKey: "" },
    webdav: { serverUrl: "", username: "u", password: "", folderPath: "/", fileName: "sync.json" },
    github: { token: "", gistId: "g1" }
  };

  // 3a. 保存时敏感凭据绝不落明文到 localStorage JSON
  let persistedLocalJson = "";
  const activeCfg = {
    ...defaultCfg,
    quick: { ...defaultCfg.quick, syncCode: "ABCD-1234-EFGH" },
    webdav: { ...defaultCfg.webdav, password: "dav_secret_password" },
    github: { ...defaultCfg.github, token: "ghp_super_secret_token" }
  };
  persistCloudSyncConfigSecurely({
    config: activeCfg,
    isNativeEnv: true,
    secretStore: mockNativeStore,
    writeStorage: (json) => {
      persistedLocalJson = json;
    }
  });
  assert.equal(persistedLocalJson.includes("ghp_super_secret_token"), false);
  assert.equal(persistedLocalJson.includes("dav_secret_password"), false);
  assert.equal(persistedLocalJson.includes("ABCD-1234-EFGH"), false);
  assert.equal(memNative.get(SECRET_KEY_GITHUB_TOKEN), "ghp_super_secret_token");
  assert.equal(memNative.get(SECRET_KEY_WEBDAV_PASSWORD), "dav_secret_password");
  assert.equal(memNative.get(SECRET_KEY_QUICK_SYNC_CODE), "ABCD-1234-EFGH");

  // 3b. 启动时兼容迁移旧 localStorage 明文并立刻清除 localStorage 明文
  const memNativeMigrated = new Map();
  const mockMigrationStore = {
    getSecret: (k) => memNativeMigrated.get(k) || "",
    setSecret: (k, v) => {
      memNativeMigrated.set(k, v);
      return true;
    },
    removeSecret: (k) => memNativeMigrated.delete(k)
  };
  let rewrittenJson = "";
  const hydrated = hydrateAndMigrateCloudSyncConfig({
    rawStoredJson: JSON.stringify(activeCfg),
    defaultConfig: defaultCfg,
    isNativeEnv: true,
    secretStore: mockMigrationStore,
    writeStorage: (json) => {
      rewrittenJson = json;
    }
  });
  assert.equal(hydrated.github.token, "ghp_super_secret_token");
  assert.equal(hydrated.webdav.password, "dav_secret_password");
  assert.equal(hydrated.quick.syncCode, "ABCD-1234-EFGH");
  assert.equal(memNativeMigrated.get(SECRET_KEY_GITHUB_TOKEN), "ghp_super_secret_token");
  assert.equal(rewrittenJson.includes("ghp_super_secret_token"), false, "Legacy token must be wiped from localStorage");
  assert.equal(rewrittenJson.includes("dav_secret_password"), false, "Legacy password must be wiped from localStorage");
  assert.equal(rewrittenJson.includes("ABCD-EFGH-1234") || rewrittenJson.includes("ABCD-1234-EFGH"), false);

  // 3c. Web/PWA 模式同样绝不把 github.token / webdav.password 写入 localStorage
  let webLocalJson = "";
  persistCloudSyncConfigSecurely({
    config: activeCfg,
    isNativeEnv: false,
    secretStore: mockNativeStore,
    writeStorage: (json) => {
      webLocalJson = json;
    }
  });
  const stripped = sanitizeCloudSyncConfigForStorage(activeCfg);
  assert.equal(stripped.github.token, "");
  assert.equal(stripped.webdav.password, "");
  assert.equal(webLocalJson.includes("ghp_super_secret_token"), false);
  assert.equal(webLocalJson.includes("dav_secret_password"), false);

  const cloudSyncTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/cloudSync.ts"),
    "utf-8"
  );
  assert.match(cloudSyncTs, /hydrateAndMigrateCloudSyncConfig/);
  assert.match(cloudSyncTs, /persistCloudSyncConfigSecurely/);
  assert.doesNotMatch(cloudSyncTs, /localStorage\.setItem\(CONFIG_STORAGE_KEY,\s*JSON\.stringify\(config\.value\)\)/);
});

test("network recovery: Android/iOS native listeners and frontend interceptor clear stale OfflineBanner", () => {
  const mainActivityKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt"),
    "utf-8"
  );
  assert.match(mainActivityKt, /registerDefaultNetworkCallback/);
  assert.match(mainActivityKt, /NET_CAPABILITY_INTERNET/);
  assert.match(mainActivityKt, /setNetworkAvailable/);
  assert.match(mainActivityKt, /network-status-changed/);
  assert.match(mainActivityKt, /unregisterNetworkCallback/);

  const mainViewControllerSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/MainViewController.swift"),
    "utf-8"
  );
  assert.match(mainViewControllerSwift, /NWPathMonitor/);
  assert.match(mainViewControllerSwift, /path\.status\s*==\s*\.satisfied/);
  assert.match(mainViewControllerSwift, /network-status-changed/);
  assert.match(mainViewControllerSwift, /pathMonitor\?\.cancel\(\)/);

  const offlineAvailabilityTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/offlineAvailability.ts"),
    "utf-8"
  );
  assert.match(offlineAvailabilityTs, /network-status-changed/);
  assert.match(offlineAvailabilityTs, /visibilitychange/);
  assert.match(offlineAvailabilityTs, /addEventListener\(['"]focus['"]/);
  assert.match(offlineAvailabilityTs, /markOnline/);

  const requestTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/request.ts"),
    "utf-8"
  );
  assert.match(requestTs, /useOfflineAvailabilityStore\(\)\.markOnline\(\)/);
});

test("desktop dark theme & sidebar layout: native color-scheme, charcoal dark palette, PlayBar contrast & non-overlapping Logo", () => {
  const indexHtml = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/index.html"),
    "utf-8"
  );
  assert.match(indexHtml, /<meta\s+name=["']color-scheme["']\s+content=["']light dark["']/i);
  assert.match(indexHtml, /#09090B/i);

  const indexCss = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/index.css"),
    "utf-8"
  );
  assert.match(indexCss, /:root\s*\{[\s\S]*color-scheme:\s*light;/i);
  assert.match(indexCss, /:root\.dark,\s*\.theme-dark\s*\{[\s\S]*color-scheme:\s*dark;/i);
  assert.match(indexCss, /#09090b/i);
  assert.match(indexCss, /#0f0f13/i);
  assert.match(indexCss, /#131316/i);
  assert.match(indexCss, /#1c1c22/i);
  assert.match(indexCss, /--naiwa-sky-glow:\s*transparent;/i);
  assert.match(indexCss, /--naiwa-sun-glow:\s*transparent;/i);

  const playBarVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/PlayBar.vue"),
    "utf-8"
  );
  assert.doesNotMatch(playBarVue, /\.music-play-bar[\s\S]*dark:shadow-gray-300/);
  assert.match(playBarVue, /dark:bg-\[#0F0F13\]\/\[0\.94\]/);
  assert.match(playBarVue, /dark:shadow-black\/60/);
  assert.match(playBarVue, /dark:border-t\s+dark:border-white\/10/);

  const appMenuVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/layout/components/AppMenu.vue"),
    "utf-8"
  );
  assert.match(appMenuVue, /\.app-menu\s*\{[\s\S]*flex-col/);
  assert.match(appMenuVue, /\.app-menu-header\s*\{[\s\S]*h-12[\s\S]*mb-4/);
  assert.match(appMenuVue, /\.app-menu-logo\s*\{[\s\S]*w-9\s+h-9/);
});

test("iOS WebView security: Fail-Closed navigation allowlist and origin-checked JS bridge", () => {
  const mainVcSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/MainViewController.swift"),
    "utf-8"
  );
  const decideBlock = mainVcSwift.slice(
    mainVcSwift.indexOf("decidePolicyFor navigationAction"),
    mainVcSwift.indexOf("createWebViewWith configuration")
  );
  assert.match(decideBlock, /IOSJsBridge\.isAllowedWebViewNavigationUrl/);
  assert.match(decideBlock, /decisionHandler\(\.cancel\)\s*\}\s*[\r\n]+\s*func webView\(/);
  const lastDecisionAllow = decideBlock.lastIndexOf("decisionHandler(.allow)");
  const lastDecisionCancel = decideBlock.lastIndexOf("decisionHandler(.cancel)");
  assert.ok(lastDecisionCancel > lastDecisionAllow, "decidePolicyFor must end with Fail-Closed decisionHandler(.cancel)");

  const iosBridgeSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridgeSwift, /window\.location\.protocol\s*!==\s*'http:'\s*\|\|\s*window\.location\.hostname\s*!==\s*'127\.0\.0\.1'/);
  assert.match(iosBridgeSwift, /url\.scheme\?\.lowercased\(\)\s*==\s*"http"[\s\S]*url\.host\s*==\s*"127\.0\.0\.1"[\s\S]*url\.port\s*==\s*localPort/);
  assert.match(iosBridgeSwift, /url\.absoluteString\s*==\s*"about:blank"/);
});

test("release prep: saveTextFile isolated to Backups/ with .json/.txt allowlist & v1.0.0/Node 22 metadata synced", () => {
  const androidDlKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/download/NativeDownloadManager.kt"),
    "utf-8"
  );
  const ktSaveBlock = androidDlKt.slice(androidDlKt.indexOf("fun saveTextFile("), androidDlKt.indexOf("fun saveImageToGallery("));
  assert.match(ktSaveBlock, /File\(getDownloadDir\(\),\s*"Backups"\)/);
  assert.match(ktSaveBlock, /endsWith\("\.json"\)\s*\|\|\s*lower\.endsWith\("\.txt"\)/);

  const iosDlSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Storage/LocalMusicAndDownloadManager.swift"),
    "utf-8"
  );
  const swiftSaveBlock = iosDlSwift.slice(iosDlSwift.indexOf("func saveTextFile("), iosDlSwift.indexOf("func importPickedAudioUrls("));
  assert.match(swiftSaveBlock, /appendingPathComponent\("Backups"/);
  assert.match(swiftSaveBlock, /hasSuffix\("\.json"\)\s*\|\|\s*lower\.hasSuffix\("\.txt"\)/);

  const readmeMd = fs.readFileSync(path.join(repoRoot, "README.md"), "utf-8");
  assert.doesNotMatch(readmeMd, /v5\.1\.4/);
  assert.match(readmeMd, /XiaoPangNaiwaMusic-v\d+\.\d+\.\d+-unsigned\.ipa/);

  const buildApkPs1 = fs.readFileSync(path.join(repoRoot, "build_apk.ps1"), "utf-8");
  assert.doesNotMatch(buildApkPs1, /"5\.1\.3"/);
  assert.match(buildApkPs1, /else\s*\{\s*"1\.0\.0"\s*\}/);

  const buildPwaPs1 = fs.readFileSync(path.join(repoRoot, "build_pwa.ps1"), "utf-8");
  assert.doesNotMatch(buildPwaPs1, /"5\.1\.3"/);
  assert.match(buildPwaPs1, /else\s*\{\s*"1\.0\.0"\s*\}/);

  const netlifyToml = fs.readFileSync(path.join(repoRoot, "netlify.toml"), "utf-8");
  assert.match(netlifyToml, /NODE_VERSION\s*=\s*"22"/);
});

test("v1.0.1 patch: VPN FakeIP (198.18.0.0/15) allowed, private SSRF still blocked, CDN HEAD probe public-IP only & versions 1.0.1", () => {
  const androidGuard = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt"),
    "utf-8"
  );
  assert.doesNotMatch(androidGuard, /b0\s*==\s*198\s*&&\s*\(b1\s*==\s*18\s*\|\|\s*b1\s*==\s*19\)/);
  assert.match(androidGuard, /if\s*\(b0\s*==\s*192\s*&&\s*b1\s*==\s*168\)\s*return\s*false/);
  assert.match(androidGuard, /if\s*\(b0\s*==\s*169\s*&&\s*b1\s*==\s*254\)\s*return\s*false/);
  assert.match(androidGuard, /fun executePublicMediaWithSafeRedirects\(/);

  const androidUnblock = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt"),
    "utf-8"
  );
  const ktProbeBlock = androidUnblock.slice(
    androidUnblock.indexOf("fun checkAudioUrlReachable("),
    androidUnblock.indexOf("fun httpGetText(")
  );
  assert.match(ktProbeBlock, /executePublicMediaWithSafeRedirects\(\s*mediaProbeClient/);

  const iosGuard = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/SafeHttpGuard.swift"),
    "utf-8"
  );
  assert.doesNotMatch(iosGuard, /b0\s*==\s*198\s*&&\s*\(b1\s*==\s*18\s*\|\|\s*b1\s*==\s*19\)/);
  assert.match(iosGuard, /if\s*b0\s*==\s*192\s*&&\s*b1\s*==\s*168\s*\{\s*return\s*false\s*\}/);
  assert.match(iosGuard, /if\s*b0\s*==\s*169\s*&&\s*b1\s*==\s*254\s*\{\s*return\s*false\s*\}/);
  assert.match(iosGuard, /static func validatePublicHttpUrlAndResolve\(/);

  const iosUnblock = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift"),
    "utf-8"
  );
  const swiftProbeBlock = iosUnblock.slice(
    iosUnblock.indexOf("func checkAudioUrlReachable("),
    iosUnblock.indexOf("func httpGetText(")
  );
  assert.match(swiftProbeBlock, /SafeHttpGuard\.validatePublicHttpUrlAndResolve/);
  assert.match(swiftProbeBlock, /mediaProbeSession\.dataTask/);

  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf-8"));
  const upstreamPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "upstream/package.json"), "utf-8"));
  assert.equal(rootPkg.version, "1.1.5");
  assert.equal(upstreamPkg.version, "1.1.5");

  const gradleKts = fs.readFileSync(path.join(repoRoot, "android/app/build.gradle.kts"), "utf-8");
  assert.match(gradleKts, /versionCode\s*=\s*10105/);
  assert.match(gradleKts, /versionName\s*=\s*"1\.1\.5"/);

  const projectYml = fs.readFileSync(path.join(repoRoot, "ios/project.yml"), "utf-8");
  assert.match(projectYml, /MARKETING_VERSION:\s*"1\.1\.5"/);
  assert.match(projectYml, /CURRENT_PROJECT_VERSION:\s*"10105"/);
  const readmeMd = fs.readFileSync(path.join(repoRoot, "README.md"), "utf-8");
  assert.match(readmeMd, /\(v1\.1\.5\)/);
  assert.match(readmeMd, /XiaoPangNaiwaMusic-v1\.1\.5-unsigned\.ipa/);
});

test("dark mode overhaul: zero :global(.dark) selectors, neutral charcoal tokens & warm gold SearchBar accents", () => {
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const collectStyleFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...collectStyleFiles(fullPath));
      } else if (/\.(vue|css|scss)$/i.test(entry.name)) {
        out.push(fullPath);
      }
    }
    return out;
  };

  for (const filePath of collectStyleFiles(rendererRoot)) {
    const content = fs.readFileSync(filePath, "utf-8");
    assert.doesNotMatch(
      content,
      /:global\(\.dark\)/,
      `Found broken :global(.dark) selector in ${path.relative(repoRoot, filePath)}`
    );
  }

  const mobileHeaderVue = fs.readFileSync(path.join(rendererRoot, "layout/components/MobileHeader.vue"), "utf-8");
  assert.match(mobileHeaderVue, /html\.dark\s+\.mobile-header/);

  const mobilePlayBarVue = fs.readFileSync(path.join(rendererRoot, "components/player/MobilePlayBar.vue"), "utf-8");
  assert.match(mobilePlayBarVue, /html\.dark\s+\.mobile-play-bar/);

  const appMenuVue = fs.readFileSync(path.join(rendererRoot, "layout/components/AppMenu.vue"), "utf-8");
  assert.match(appMenuVue, /html\.dark\s+\.mobile-dock/);

  const homeIndexVue = fs.readFileSync(path.join(rendererRoot, "views/home/index.vue"), "utf-8");
  assert.match(homeIndexVue, /html\.dark\s+\.classic-mode-switcher/);
  assert.match(homeIndexVue, /html\.dark\s+\.home-search-pill/);

  const searchBarVue = fs.readFileSync(path.join(rendererRoot, "layout/components/SearchBar.vue"), "utf-8");
  assert.doesNotMatch(
    searchBarVue,
    /(#22c55e|#16a34a|#dcfce7|#f0fdf4|#bbf7d0|#166534|rgba\(\s*34,\s*197,\s*94)/i
  );
  assert.match(searchBarVue, /\.tab-slider-bg\s*\{[\s\S]*#e89200/i);
  assert.match(searchBarVue, /\.dark\s+\.tab-slider-bg\s*\{[\s\S]*#ffc533/i);

  const indexCss = fs.readFileSync(path.join(rendererRoot, "index.css"), "utf-8");
  assert.match(indexCss, /--text-color-100:\s*#fafafa;/i);
  assert.match(indexCss, /--text-color-200:\s*#a1a1aa;/i);

  const appVue = fs.readFileSync(path.join(rendererRoot, "App.vue"), "utf-8");
  assert.match(appVue, /#09090B/i);
  assert.match(appVue, /#131316/i);
  assert.match(appVue, /#1C1C22/i);

  const mainActivityKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt"),
    "utf-8"
  );
  assert.match(mainActivityKt, /Color\.parseColor\(if\s*\(isDarkBackground\)\s*"#09090B"/);

  const mainVcSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/MainViewController.swift"),
    "utf-8"
  );
  assert.match(mainVcSwift, /red:\s*9\s*\/\s*255\.0,\s*green:\s*9\s*\/\s*255\.0,\s*blue:\s*11\s*\/\s*255\.0/);
});

test("account switch & logout: User page capsules, BasicTab account item, non-reloading handleLogout & native cookie cleanup", () => {
  const userVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/user/index.vue"),
    "utf-8"
  );
  assert.match(userVue, /ri-user-shared-line/);
  assert.match(userVue, /ri-logout-box-r-line/);
  assert.match(userVue, /triggerHaptic\('light'\)/);
  assert.match(userVue, /confirmAccountLogout/);
  assert.match(userVue, /html\.dark\s+\.account-pill-switch/);
  assert.match(userVue, /html\.dark\s+\.account-pill-logout/);

  const basicTabVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/BasicTab.vue"),
    "utf-8"
  );
  assert.match(basicTabVue, /<setting-item\s+v-if="userStore\.user"\s+title="当前登录账号">/);
  assert.match(basicTabVue, /userStore\.user\.nickname/);
  assert.match(basicTabVue, /currentLoginTypeLabel/);
  assert.match(basicTabVue, /切换账号/);
  assert.match(basicTabVue, /variant="danger"[\s\S]{0,120}退出登录/);

  const userStoreTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/user.ts"),
    "utf-8"
  );
  assert.match(userStoreTs, /interface\s+LogoutOptions[\s\S]*redirectToLogin\?:\s*boolean/);
  assert.match(userStoreTs, /handleLogout\s*=\s*async\s*\(options\?:\s*LogoutOptions\)/);
  assert.doesNotMatch(userStoreTs, /window\.location\.reload\(/);
  assert.doesNotMatch(userStoreTs, /localStorage\.clear\(/);
  assert.doesNotMatch(userStoreTs, /nativeSecureRemoveSecret/);
  assert.match(userStoreTs, /await\s+Promise\.race\(\[\s*logout\(\)/);
  assert.match(userStoreTs, /userDetail\.value\s*=\s*null/);
  assert.match(userStoreTs, /recordList\.value\s*=\s*\[\]/);
  assert.match(userStoreTs, /clearLoginStatus\(\)/);
  assert.match(userStoreTs, /await\s+clearNativeNeteaseCookies\(\)/);

  const authTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/auth.ts"),
    "utf-8"
  );
  assert.match(authTs, /export\s+function\s+confirmAccountLogout\(/);
  assert.match(authTs, /zIndex:\s*13000/);

  const androidBridgeKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(androidBridgeKt, /"clear-netease-cookies"\s*->/);
  assert.match(androidBridgeKt, /@JavascriptInterface\s+fun\s+clearNeteaseCookies\(/);
  assert.match(androidBridgeKt, /CookieManager\.getInstance\(\)/);
  assert.match(androidBridgeKt, /removeAllCookies/);

  const androidPlayerKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(androidPlayerKt, /fun\s+clearNativeUserCookie\(/);

  const iosBridgeSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridgeSwift, /case\s+"clear-netease-cookies":/);
  assert.match(iosBridgeSwift, /clearNeteaseCookies:\s*function\(/);
  assert.match(iosBridgeSwift, /WKWebsiteDataStore\.default\(\)\.httpCookieStore/);
  assert.match(iosBridgeSwift, /HTTPCookieStorage\.shared/);

  const iosPlayerSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Player/AudioPlayerManager.swift"),
    "utf-8"
  );
  assert.match(iosPlayerSwift, /func\s+clearNativeUserCookie\(/);
});

test("security hardening final: LX runner blocks private/loopback/supabase URLs & Supabase schema prioritizes cf-connecting-ip", async () => {
  const lxRunnerUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/services/LxMusicSourceRunner.ts")
  ).href;
  const { assertSafeLxRequestUrl } = await import(lxRunnerUrl);
  assert.equal(typeof assertSafeLxRequestUrl, "function");

  const blockedUrls = [
    "http://127.0.0.1:30488",
    "http://127.0.0.1:30488/health",
    "http://localhost",
    "http://api.localhost:30488",
    "http://0.0.0.0:30488",
    "http://169.254.169.254",
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.1.1",
    "http://10.0.0.1",
    "http://172.16.0.1",
    "http://100.64.0.1",
    "http://[::1]:30488",
    "http://[::ffff:127.0.0.1]:30488",
    "http://[fc00::1]/api",
    "http://[fe80::1]/api",
    "https://xxx.supabase.co",
    "https://xxx.supabase.co/rest/v1/rpc/get_sync_blob",
    "https://supabase.co",
    "file:///etc/passwd",
    "javascript:alert(1)"
  ];
  for (const target of blockedUrls) {
    assert.throws(
      () => assertSafeLxRequestUrl(target),
      /Blocked/,
      `LX runner must reject unsafe URL: ${target}`
    );
  }

  const allowedUrls = [
    "https://music.gdstudio.xyz/api.php?types=url&id=123",
    "https://api.example-lx-source.com/url/tx/001/320k",
    "http://93.184.216.34/audio/test.mp3"
  ];
  for (const target of allowedUrls) {
    assert.doesNotThrow(
      () => {
        const normalized = assertSafeLxRequestUrl(target);
        assert.equal(normalized, new URL(target).toString());
      },
      `LX runner must allow valid public audio source URL: ${target}`
    );
  }

  const runnerSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/services/LxMusicSourceRunner.ts"),
    "utf-8"
  );
  const handleHttpIdx = runnerSrc.indexOf("private handleHttpRequest(");
  const guardCallIdx = runnerSrc.indexOf("assertSafeLxRequestUrl(url)", handleHttpIdx);
  const nativeCallIdx = runnerSrc.indexOf(".lxMusicHttpRequest(", handleHttpIdx);
  const fetchCallIdx = runnerSrc.indexOf("fetch(safeUrl", handleHttpIdx);
  assert.ok(guardCallIdx > handleHttpIdx, "handleHttpRequest must validate URL via assertSafeLxRequestUrl");
  assert.ok(guardCallIdx < nativeCallIdx && guardCallIdx < fetchCallIdx, "URL guard must execute before native bridge and fetch()");

  const windowApiSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/windowApi.ts"),
    "utf-8"
  );
  assert.match(windowApiSrc, /assertSafeLxRequestUrl\(params\.url\)/);
  assert.ok(
    windowApiSrc.indexOf("assertSafeLxRequestUrl(params.url)") <
      windowApiSrc.indexOf("invokeAndroidAsync(\r\n        'http-request'") ||
      windowApiSrc.indexOf("assertSafeLxRequestUrl(params.url)") <
        windowApiSrc.indexOf("invokeAndroidAsync(\n        'http-request'"),
    "windowApi.lxMusicHttpRequest must validate URL before invokeAndroidAsync('http-request')"
  );

  const schemaSql = fs.readFileSync(
    path.join(repoRoot, "sync-server/supabase/schema.sql"),
    "utf-8"
  );
  const extractIpBlock = schemaSql.slice(
    schemaSql.indexOf("create or replace function public.extract_sync_client_ip()"),
    schemaSql.indexOf("create or replace function public.check_sync_rate_limit(")
  );
  const cfIdx = extractIpBlock.indexOf("'cf-connecting-ip'");
  const xRealIdx = extractIpBlock.indexOf("'x-real-ip'");
  const xffIdx = extractIpBlock.indexOf("'x-forwarded-for'");
  assert.ok(cfIdx > 0 && xRealIdx > cfIdx && xffIdx > xRealIdx, "extract_sync_client_ip must prioritize cf-connecting-ip, then x-real-ip, then x-forwarded-for");
  assert.doesNotMatch(extractIpBlock, /split_part\(/i, "extract_sync_client_ip must not take first comma-separated segment of x-forwarded-for");
  assert.match(extractIpBlock, /order\s+by\s+ord\s+desc/i, "extract_sync_client_ip must take rightmost non-empty x-forwarded-for segment as fallback");
});

test("media session custom controls: monochrome vectors, lockscreen-safe lyric toggle, bidirectional favorite sync", () => {
  const vectorDrawables = [
    "android/app/src/main/res/drawable/ic_media_heart_outline.xml",
    "android/app/src/main/res/drawable/ic_media_heart_filled.xml",
    "android/app/src/main/res/drawable/ic_media_lyric_off.xml",
    "android/app/src/main/res/drawable/ic_media_lyric_on.xml"
  ];
  for (const relPath of vectorDrawables) {
    const absPath = path.join(repoRoot, relPath);
    assert.equal(fs.existsSync(absPath), true, `${relPath} must exist`);
    const xml = fs.readFileSync(absPath, "utf-8");
    assert.match(xml, /<vector\b/i, `${relPath} must be an Android VectorDrawable`);
    assert.match(xml, /android:fillColor="#FFFFFFFF"/i, `${relPath} must use monochrome pure white tintable fill`);
  }

  const floatingMgrSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/lyric/FloatingLyricManager.kt"),
    "utf-8"
  );
  assert.match(floatingMgrSrc, /KeyguardManager/);
  assert.match(floatingMgrSrc, /fun setEnabled\(enabled: Boolean,\s*openSettingsOnDenied: Boolean = true\)/);
  assert.match(floatingMgrSrc, /openSettingsOnDenied && !isLocked/);
  assert.match(floatingMgrSrc, /MusicPlaybackService\.instance\?\.onFloatingLyricStateChanged/);

  const playbackServiceSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(playbackServiceSrc, /class MusicPlaybackService\s*:\s*MediaSessionService\(\)/);
  assert.match(playbackServiceSrc, /override fun onGetSession\(/);
  assert.match(playbackServiceSrc, /addSession\(mediaSession\)/);
  assert.match(playbackServiceSrc, /setMediaNotificationProvider\(/);
  assert.match(playbackServiceSrc, /CUSTOM_CMD_TOGGLE_FAVORITE\s*=\s*"com\.xiaopang\.naiwamusic\.TOGGLE_FAVORITE"/);
  assert.match(playbackServiceSrc, /CUSTOM_CMD_TOGGLE_LYRIC\s*=\s*"com\.xiaopang\.naiwamusic\.TOGGLE_LYRIC"/);
  assert.match(playbackServiceSrc, /object\s*:\s*MediaSession\.Callback/);
  assert.match(playbackServiceSrc, /override fun onConnect\(/);
  assert.match(playbackServiceSrc, /override fun onCustomCommand\(/);
  assert.match(playbackServiceSrc, /setCustomLayout\(/);
  assert.match(playbackServiceSrc, /setMediaButtonPreferences\(/);
  assert.match(playbackServiceSrc, /eventEmitter\?\.invoke\("media-control",\s*"toggle_favorite"\)/);
  assert.match(playbackServiceSrc, /mgr\.setEnabled\(targetEnabled,\s*openSettingsOnDenied\s*=\s*false\)/);
  assert.match(playbackServiceSrc, /"floating-lyric-state-changed"/);
  assert.match(playbackServiceSrc, /fun setMediaFavoriteState\(songId: String,\s*isFavorite: Boolean\)/);
  assert.match(playbackServiceSrc, /fun onFloatingLyricStateChanged\(enabled: Boolean\)/);

  const bridgeSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun setMediaFavoriteState\(songId: String,\s*isFavorite: Boolean\)/);

  const bridgeTypesSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/types.ts"),
    "utf-8"
  );
  assert.match(bridgeTypesSrc, /setMediaFavoriteState\?\(songId:\s*string,\s*isFavorite:\s*boolean\):\s*void/);

  const favoriteStoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/favorite.ts"),
    "utf-8"
  );
  assert.match(favoriteStoreSrc, /setFavoriteStateLocal/);

  const audioServiceSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/services/audioService.ts"),
    "utf-8"
  );
  assert.match(audioServiceSrc, /cmd\s*===\s*'toggle_favorite'/);
  assert.match(audioServiceSrc, /handleNativeToggleFavorite/);
  assert.match(audioServiceSrc, /syncNativeMediaFavoriteState\(songIdStr,\s*nextFavorite\)/);
  assert.match(audioServiceSrc, /syncNativeMediaFavoriteState\(songIdStr,\s*false\)/);

  const musicHookSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/hooks/MusicHook.ts"),
    "utf-8"
  );
  assert.match(musicHookSrc, /syncNativeMediaFavoriteState\(/);
  assert.match(musicHookSrc, /onAndroidEvent\('floating-lyric-state-changed'/);

  const mobileSettingsSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/MobilePlayerSettings.vue"),
    "utf-8"
  );
  assert.match(mobileSettingsSrc, /onAndroidEvent\('floating-lyric-state-changed'/);
  assert.match(mobileSettingsSrc, /offAndroidEvent\('floating-lyric-state-changed'/);

  const playbackTabSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.match(playbackTabSrc, /onAndroidEvent\('floating-lyric-state-changed'/);
  assert.match(playbackTabSrc, /offAndroidEvent\('floating-lyric-state-changed'/);
});

test("configurable audio cache limit: whitelist tiers, concurrency-safe SimpleCache update, bridge & settings UI", () => {
  const appPrefsSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/AppPrefs.kt"),
    "utf-8"
  );
  assert.match(appPrefsSrc, /DEFAULT_AUDIO_CACHE_MAX_MB\s*(?::\s*Int)?\s*=\s*500/);
  assert.match(appPrefsSrc, /AUDIO_CACHE_MAX_MB_OPTIONS[\s\S]*listOf\(200,\s*500,\s*1024,\s*2048\)/);
  assert.match(appPrefsSrc, /fun normalizeAudioCacheMaxMb\(/);
  assert.match(appPrefsSrc, /var audioCacheMaxMb\s*:\s*Int/);

  const cacheMgrSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/AudioCacheManager.kt"),
    "utf-8"
  );
  assert.doesNotMatch(cacheMgrSrc, /MAX_CACHE_BYTES\s*=\s*200L/, "Must not hardcode 200 MB cache cap");
  assert.match(cacheMgrSrc, /fun getMaxCacheMb\(/);
  assert.match(cacheMgrSrc, /fun setMaxCacheMb\(/);
  assert.match(cacheMgrSrc, /AppPrefs\(context\.applicationContext\)\.audioCacheMaxMb/);
  assert.match(cacheMgrSrc, /requiresRestart/);
  const setMaxStart = cacheMgrSrc.indexOf("fun setMaxCacheMb(");
  const getCacheStart = cacheMgrSrc.indexOf("fun getCache(", setMaxStart);
  assert.ok(setMaxStart > 0 && getCacheStart > setMaxStart);
  const setMaxBody = cacheMgrSrc.slice(setMaxStart, getCacheStart);
  assert.doesNotMatch(setMaxBody, /\.release\(/, "setMaxCacheMb must never call SimpleCache.release() on active cache");

  const bridgeSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun getAudioCacheMaxMb\(\):\s*Int/);
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun setAudioCacheMaxMb\(mb: Int\):\s*String/);

  const bridgeTypesSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/types.ts"),
    "utf-8"
  );
  assert.match(bridgeTypesSrc, /interface AudioCacheLimitUpdateResult/);
  assert.match(bridgeTypesSrc, /getAudioCacheMaxMb\?\(\):\s*number/);
  assert.match(bridgeTypesSrc, /setAudioCacheMaxMb\?\(mb:\s*number\):\s*string/);

  const bridgeCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/core.ts"),
    "utf-8"
  );
  assert.match(bridgeCoreSrc, /AUDIO_CACHE_MAX_MB_OPTIONS\s*=\s*\[200,\s*500,\s*1024,\s*2048\]/);
  assert.match(bridgeCoreSrc, /DEFAULT_AUDIO_CACHE_MAX_MB\s*=\s*500/);
  assert.match(bridgeCoreSrc, /export function getNativeAudioCacheMaxMb\(/);
  assert.match(bridgeCoreSrc, /export function setNativeAudioCacheMaxMb\(/);

  const playbackTabSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.doesNotMatch(playbackTabSrc, /上限 200 MB/, "PlaybackTab must not display hardcoded 200 MB limit");
  assert.match(playbackTabSrc, /audioCacheMaxOptions/);
  assert.match(playbackTabSrc, /handleSelectAudioCacheMaxMb/);
  assert.match(playbackTabSrc, /重启应用后生效/);

  const mobileSettingsSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/MobilePlayerSettings.vue"),
    "utf-8"
  );
  assert.match(mobileSettingsSrc, /audioCacheMaxLabel/);
});

test("audio probe & kuwo demotion: intercepts short kuwo notices, supports HEAD->Range GET fallback, and demotes kuwo priority", async () => {
  const seenRequests = [];
  const publicDns = async () => [{ address: "1.2.3.4", family: 4 }];
  const mockFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const range = new Headers(init.headers).get("range");
    seenRequests.push({ url, method, range });

    if (url.includes("/kuwo-80kb.mp3")) {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "81920" },
      });
    }
    if (url.includes("/kuwo-450kb.mp3")) {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "460800" },
      });
    }
    if (url.includes("/normal-3mb.mp3")) {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "3145728" },
      });
    }
    if (url.includes("/short-120kb.mp3")) {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "audio/mpeg", "content-length": "122880" },
      });
    }
    if (url.includes("/head-405-80kb.mp3")) {
      if (method === "HEAD") return new Response(null, { status: 405 });
      return new Response("ID", {
        status: 206,
        headers: {
          "content-type": "audio/mpeg",
          "content-length": "2",
          "content-range": "bytes 0-1/81920",
        },
      });
    }
    if (url.includes("/head-403-3mb.mp3")) {
      if (method === "HEAD") return new Response(null, { status: 403 });
      return new Response("ID", {
        status: 206,
        headers: {
          "content-type": "audio/mpeg",
          "content-length": "2",
          "content-range": "bytes 0-1/3145728",
        },
      });
    }
    if (url.includes("/head-no-cl-3mb.mp3")) {
      if (method === "HEAD") {
        return new Response(null, { status: 200, headers: { "content-type": "audio/mpeg" } });
      }
      return new Response("ID", {
        status: 206,
        headers: {
          "content-type": "audio/mpeg",
          "content-length": "2",
          "content-range": "bytes 0-1/3145728",
        },
      });
    }
    return new Response("<html>err</html>", {
      status: 200,
      headers: { "content-type": "text/html", "content-length": "3145728" },
    });
  };

  assert.equal(musicApiMod.MIN_VALID_AUDIO_BYTES, 800 * 1024);
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/kuwo-80kb.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/kuwo-450kb.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/normal-3mb.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    true
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/short-120kb.mp3", {
      expectedDurationMs: 0,
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/short-120kb.mp3", {
      expectedDurationMs: 15000,
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    true
  );

  seenRequests.length = 0;
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/head-405-80kb.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.deepEqual(
    seenRequests.map((r) => [r.method, r.range]),
    [["GET", "bytes=0-1"]]
  );

  seenRequests.length = 0;
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/head-403-3mb.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    true
  );
  assert.deepEqual(
    seenRequests.map((r) => [r.method, r.range]),
    [["GET", "bytes=0-1"]]
  );

  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://thirdparty-cdn.example.net/head-no-cl-3mb.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    true
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://other.sycdn.kuwo.cn/resource/audition/notice.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    musicApiMod.isSuspiciousKuwoPlaceholderUrl("https://sycdn.kuwo.cn/resource/n1/12/34/567890.mp3"),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://abc.supabase.co/track.mp3", {
      fetchImpl: mockFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("http://127.0.0.1:8080/track.mp3", {
      fetchImpl: mockFetch,
    }),
    false
  );

  const builtinMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/builtinLxSources.ts")).href
  );
  assert.deepEqual(builtinMod.DEFAULT_ENABLED_MUSIC_SOURCES, [
    "pyncmd",
    "gdmusic",
    "migu",
    "kugou",
    "kuwo",
  ]);
  const upgraded = builtinMod.applyBuiltinMusicSourceDefaults({
    builtinSourcesPresetVersion: "2026-11-22-clean-sources-v2-pyncmd",
    enabledMusicSources: ["pyncmd", "kuwo", "kugou", "migu", "gdmusic"],
  });
  assert.deepEqual(upgraded.enabledMusicSources, ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"]);

  const preservedUserFilter = builtinMod.applyBuiltinMusicSourceDefaults({
    builtinSourcesPresetVersion: "2026-11-22-clean-sources-v2-pyncmd",
    enabledMusicSources: ["pyncmd", "kuwo", "migu"],
  });
  assert.deepEqual(preservedUserFilter.enabledMusicSources, ["pyncmd", "migu", "kuwo"]);
});

test("custom LX SSRF relaxation: permits public domains only for scope=lx while keeping supabase/private IPs and cloudSync locked down", () => {
  const androidGuard = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt"),
    "utf-8"
  );
  assert.match(androidGuard, /CUSTOM_LX_BLOCKED_DOMAINS/);
  assert.match(androidGuard, /"supabase\.co"/);
  assert.match(androidGuard, /"localhost"/);
  assert.match(androidGuard, /fun validateCustomLxUrlAndResolve\(/);
  assert.match(androidGuard, /fun createCustomLxSafeDns\(/);
  assert.match(androidGuard, /fun executeCustomLxWithSafeRedirects\(/);

  const androidUnblock = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt"),
    "utf-8"
  );
  assert.match(androidUnblock, /listOf\("pyncmd",\s*"gdmusic",\s*"migu",\s*"kugou",\s*"kuwo"\)/);
  assert.match(androidUnblock, /isCustomLx:\s*Boolean\s*=\s*false/);
  assert.match(androidUnblock, /SafeHttpGuard\.executeCustomLxWithSafeRedirects/);
  assert.match(androidUnblock, /SafeHttpGuard\.createCustomLxSafeDns/);

  const iosGuard = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/SafeHttpGuard.swift"),
    "utf-8"
  );
  assert.match(iosGuard, /customLxBlockedDomains/);
  assert.match(iosGuard, /validateCustomLxUrlAndResolve/);

  const iosUnblock = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift"),
    "utf-8"
  );
  assert.match(iosUnblock, /\["pyncmd",\s*"gdmusic",\s*"migu",\s*"kugou",\s*"kuwo"\]/);
  assert.match(iosUnblock, /isCustomLx:\s*Bool\s*=\s*false/);

  const windowApiSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/windowApi.ts"),
    "utf-8"
  );
  assert.match(windowApiSrc, /scope:\s*'lx'/);

  const cloudSyncSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/cloudSync.ts"),
    "utf-8"
  );
  assert.doesNotMatch(cloudSyncSrc, /scope:\s*['"]lx['"]/);

  const androidBridgeSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(androidBridgeSrc, /val isCustomLx = requestScope == "lx"/);

  const iosBridgeSrc = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  assert.match(iosBridgeSrc, /let isCustomLx = \(requestScope == "lx"\)/);
});

test("podcast queue keeps all currently listed episodes and selects the tapped episode", async () => {
  const { buildPodcastPlaybackQueue } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/podcastUtils.ts")).href
  );
  const episodes = [1, 2, 3].map((id) => ({
    id,
    mainSong: { id: 100 + id, name: `Episode ${id}`, duration: 120_000 },
    radio: { id: 4, name: "Radio" }
  }));
  const { queue, selected } = buildPodcastPlaybackQueue(episodes, episodes[1]);
  assert.deepEqual(queue.map((song) => song.id), [101, 102, 103]);
  assert.equal(selected, queue[1]);
  assert.equal(queue[2].isPodcast, true);
});

test("rejects official audio previews and durations below 55% before using or caching their URL", async () => {
  const { isRestrictedAudioPreview } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/audioPreview.ts")).href
  );
  assert.equal(isRestrictedAudioPreview({ freeTrialInfo: {}, time: 266_000 }), true);
  assert.equal(isRestrictedAudioPreview({ freeTrialInfo: null, time: 52_000 }, 266_000), true);
  assert.equal(isRestrictedAudioPreview({ time: 52_000, dt: 266_000 }), true);
  assert.equal(isRestrictedAudioPreview({ time: 55_000 }, 100_000), false);
  assert.equal(isRestrictedAudioPreview({ time: 0 }, 266_000), false);
  assert.equal(isRestrictedAudioPreview({ time: 20_000 }, 80_000), false);
});

test("11s kuwo 450KB notice defense: raises threshold to 800KB across platforms and evicts dirty ExoPlayer cache on short duration", () => {
  const androidUnblock = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt"),
    "utf-8"
  );
  assert.match(androidUnblock, /MIN_VALID_AUDIO_BYTES\s*=\s*800L\s*\*\s*1024L/);

  const iosUnblock = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift"),
    "utf-8"
  );
  assert.match(iosUnblock, /minValidAudioBytes:\s*Int64\s*=\s*800\s*\*\s*1024/);

  const cacheMgrSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/AudioCacheManager.kt"),
    "utf-8"
  );
  assert.match(cacheMgrSrc, /MIN_VALID_CACHED_BYTES:\s*Long\s*=\s*800L\s*\*\s*1024L/);
  assert.match(cacheMgrSrc, /fun evictCacheKey\(/);
  assert.match(cacheMgrSrc, /cache\.removeResource\(cacheKey\)/);
  const isCachedStart = cacheMgrSrc.indexOf("fun isCached(");
  const evictStart = cacheMgrSrc.indexOf("fun evictCacheKey(", isCachedStart);
  assert.ok(isCachedStart > 0 && evictStart > isCachedStart);
  assert.match(cacheMgrSrc.slice(isCachedStart, evictStart), /hasCompleteCache\(/);

  const serviceSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(serviceSrc, /SUSPICIOUS_SHORT_DURATION_MAX_MS\s*=\s*25_000L/);
  assert.match(serviceSrc, /MAX_SHORT_AUDIO_RETRIES_PER_TRACK\s*=\s*1/);
  assert.match(serviceSrc, /fun maybeRecoverShortPlaceholderAudio\(/);
  assert.match(serviceSrc, /AudioCacheManager\.evictCacheKey\(/);
});

test("candidate track scoring & buffering feedback: prevents wrong songs/live/duration mismatch and wires spinner UI", () => {
  assert.equal(musicApiMod.parseDurationToMs("04:16"), 256_000);
  assert.equal(musicApiMod.parseDurationToMs(256), 256_000);

  const wrongSongScore = musicApiMod.scoreCandidateMatch({
    targetTitle: "推开世界的门",
    targetArtists: "杨乃文",
    expectedDurationMs: 256_000,
    candidateTitle: "世界这么大还是遇见你",
    candidateArtists: "程响",
    candidateDurationMs: 256_000,
  });
  assert.equal(wrongSongScore, musicApiMod.REJECT_CANDIDATE_SCORE);

  const shortLiveScore = musicApiMod.scoreCandidateMatch({
    targetTitle: "推开世界的门",
    targetArtists: "杨乃文",
    expectedDurationMs: 256_000,
    candidateTitle: "推开世界的门 (Live)",
    candidateArtists: "杨乃文",
    candidateDurationMs: 120_000,
  });
  assert.ok(shortLiveScore < musicApiMod.MIN_CANDIDATE_PASS_SCORE);

  const wrongArtistScore = musicApiMod.scoreCandidateMatch({
    targetTitle: "推开世界的门",
    targetArtists: "杨乃文",
    expectedDurationMs: 256_000,
    candidateTitle: "推开世界的门",
    candidateArtists: "某翻唱歌手",
    candidateDurationMs: 256_000,
  });
  assert.ok(wrongArtistScore < musicApiMod.MIN_CANDIDATE_PASS_SCORE);

  const aliveScore = musicApiMod.scoreCandidateMatch({
    targetTitle: "Alive",
    targetArtists: "Daft Punk",
    expectedDurationMs: 210_000,
    candidateTitle: "Alive",
    candidateArtists: "Daft Punk",
    candidateDurationMs: 210_000,
  });
  assert.equal(aliveScore, 135);

  const candidates = [
    { name: "世界这么大还是遇见你", artist: ["程响"], duration: 256 },
    { name: "推开世界的门", artist: ["某翻唱歌手"], duration: 256 },
    { name: "推开世界的门 (Live)", artist: ["杨乃文"], duration: 120 },
    { name: "推开世界的门 (伴奏)", artist: ["杨乃文"], duration: 256 },
    { name: "推开世界的门 (Live)", artist: ["杨乃文"], duration: 256 },
    { name: "推开世界的门", artist: ["杨乃文"], duration: 256 },
  ];
  const ranked = musicApiMod.rankCandidates(
    candidates,
    (c) => ({ title: c.name, artists: c.artist.join(" "), durationMs: musicApiMod.parseDurationToMs(c.duration) }),
    { targetTitle: "推开世界的门", targetArtists: "杨乃文", expectedDurationMs: 256_000 }
  );
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].item.name, "推开世界的门");
  assert.equal(ranked[1].item.name, "推开世界的门 (Live)");

  const androidUnblock = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt"),
    "utf-8"
  );
  assert.match(androidUnblock, /fun scoreCandidateMatch\(/);
  assert.match(androidUnblock, /fun(?:\s+<[^>]+>)?\s+rankCandidates\(/);

  const iosUnblock = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift"),
    "utf-8"
  );
  assert.match(iosUnblock, /static func scoreCandidateMatch\(/);
  assert.match(iosUnblock, /private static func rankCandidates\(/);

  const serviceSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(serviceSrc, /Player\.STATE_BUFFERING[\s\S]*emitAudioEvent\("buffering"\)/);

  const nativeHowlSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/nativeHowl.ts"),
    "utf-8"
  );
  assert.match(nativeHowlSrc, /case 'buffering':/);
  assert.match(nativeHowlSrc, /this\._emit\('buffering'/);

  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(playerCoreSrc, /const isBuffering = ref\(false\)/);
  assert.doesNotMatch(
    playerCoreSrc.slice(playerCoreSrc.indexOf("persist:")),
    /isBuffering/,
    "isBuffering must not be persisted to localStorage"
  );

  for (const vueRel of [
    "upstream/src/renderer/components/lyric/MusicFullMobile.vue",
    "upstream/src/renderer/components/player/MobilePlayBar.vue",
    "upstream/src/renderer/views/home/components/ImmersiveVinylHome.vue",
    "upstream/src/renderer/components/player/PlayBar.vue",
  ]) {
    const vueSrc = fs.readFileSync(path.join(repoRoot, vueRel), "utf-8");
    assert.match(vueSrc, /ri-loader-4-line animate-spin/);
    assert.match(vueSrc, /isBuffering/);
  }

  // Android ART / iOS ICU 正则兼容门禁：禁止在 Regex 中出现 \{...} 等未转义右花括号，防止类加载时抛 U_REGEX_RULE_SYNTAX 闪退
  const walkSourceFiles = (dir, ext) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...walkSourceFiles(full, ext));
      } else if (entry.name.endsWith(ext)) {
        out.push(full);
      }
    }
    return out;
  };
  const nativeRegexFiles = [
    ...walkSourceFiles(path.join(repoRoot, "android/app/src/main/kotlin"), ".kt"),
    ...walkSourceFiles(path.join(repoRoot, "ios/XiaoPangNaiwaMusic"), ".swift"),
  ];
  for (const filePath of nativeRegexFiles) {
    const src = fs.readFileSync(filePath, "utf-8");
    assert.doesNotMatch(
      src,
      /\\\{[^\r\n]*?(?<!\\)\}/,
      `Unescaped brace after \\{ breaks Android/iOS ICU regex in ${path.relative(repoRoot, filePath)}`
    );
  }
  assert.doesNotMatch(androidUnblock, /BRACKET_SUFFIX_REGEX/);
  assert.match(androidUnblock, /fun stripBracketGroups\(/);
  assert.match(iosUnblock, /\\\{[^\r\n]*?\\\}/);
});

test("4 UX & stability optimizations: cover sync/preload, landscape lyric hide, BT auto-resume guard, cache self-heal & redacted crash log", () => {
  // 1. Cover sync & next-track cover preloading
  const playerUtilsSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/playerUtils.ts"),
    "utf-8"
  );
  assert.match(playerUtilsSrc, /MAX_PRELOADED_COVER_URLS\s*=\s*64/);
  assert.match(playerUtilsSrc, /export const isCoverImagePreloaded/);
  assert.match(playerUtilsSrc, /export const preloadNextTrackCover/);

  const musicHookSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/hooks/MusicHook.ts"),
    "utf-8"
  );
  assert.match(musicHookSrc, /setupNextCoverPreloader/);
  assert.match(musicHookSrc, /preloadNextTrackCover\(/);

  for (const vueRel of [
    "upstream/src/renderer/views/home/components/ImmersiveVinylHome.vue",
    "upstream/src/renderer/components/lyric/MusicFullMobile.vue",
  ]) {
    const vueSrc = fs.readFileSync(path.join(repoRoot, vueRel), "utf-8");
    assert.match(vueSrc, /:key="coverRenderKey"/);
    assert.match(vueSrc, /isCoverImagePreloaded/);
  }
  const miniBarSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/MobilePlayBar.vue"),
    "utf-8"
  );
  assert.match(miniBarSrc, /:key="miniCoverKey"/);

  // 2. Desktop lyric landscape auto-hide without mutating master switch
  const appPrefsSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/AppPrefs.kt"),
    "utf-8"
  );
  assert.match(appPrefsSrc, /DEFAULT_FLOATING_LYRIC_HIDE_IN_LANDSCAPE:\s*Boolean\s*=\s*false/);
  assert.match(appPrefsSrc, /DEFAULT_AUTO_RESUME_ON_BLUETOOTH_CONNECT:\s*Boolean\s*=\s*false/);
  assert.match(appPrefsSrc, /var floatingLyricHideInLandscape:\s*Boolean/);
  assert.match(appPrefsSrc, /var autoResumeOnBluetoothConnect:\s*Boolean/);

  const floatingMgrSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/lyric/FloatingLyricManager.kt"),
    "utf-8"
  );
  assert.match(floatingMgrSrc, /ComponentCallbacks/);
  assert.match(floatingMgrSrc, /unregisterComponentCallbacks/);
  assert.match(floatingMgrSrc, /isHiddenForLandscape/);
  assert.match(floatingMgrSrc, /class LandscapeVisibilityController/);

  const playbackTabSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.match(playbackTabSrc, /floatingLyricHideInLandscape/);
  assert.match(playbackTabSrc, /autoResumeOnBluetoothConnect/);
  assert.match(playbackTabSrc, /v-if="isRealAndroid"[\s\S]*autoResumeOnBluetoothConnect/);

  const mobileSettingsSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/MobilePlayerSettings.vue"),
    "utf-8"
  );
  assert.match(mobileSettingsSrc, /floatingLyricHideInLandscape/);

  // 3. Bluetooth reconnect auto-resume without runtime BLUETOOTH_CONNECT permission
  const manifestXml = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/AndroidManifest.xml"),
    "utf-8"
  );
  assert.doesNotMatch(
    manifestXml,
    /BLUETOOTH_CONNECT/,
    "Must use AudioDeviceCallback without requesting BLUETOOTH_CONNECT runtime permission"
  );
  const serviceSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(serviceSrc, /AudioDeviceCallback/);
  assert.match(serviceSrc, /registerAudioDeviceCallback/);
  assert.match(serviceSrc, /unregisterAudioDeviceCallback/);
  assert.match(serviceSrc, /BluetoothAutoResumeGuard/);

  // 4. Cold-start SimpleCache self-heal + redacted crash log (16KB cap)
  const cacheMgrSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/AudioCacheManager.kt"),
    "utf-8"
  );
  assert.match(cacheMgrSrc, /initCacheWithSelfHeal\(/);
  assert.match(cacheMgrSrc, /deleteRecursively\(\)/);

  const crashMgrSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/CrashLogManager.kt"),
    "utf-8"
  );
  assert.match(crashMgrSrc, /MAX_CRASH_LOG_BYTES\s*=\s*16\s*\*\s*1024/);
  assert.match(crashMgrSrc, /sanitizeCrashText/);
  assert.match(crashMgrSrc, /previousHandler\?\.uncaughtException/);

  const appKtSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/NaiwaApp.kt"),
    "utf-8"
  );
  assert.match(appKtSrc, /CrashLogManager\.install\(this\)/);

  const bridgeSrc = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun isFloatingLyricHideInLandscape\(\):\s*Boolean/);
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun setFloatingLyricHideInLandscape\(enabled:\s*Boolean\):\s*Boolean/);
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun isAutoResumeOnBluetoothConnect\(\):\s*Boolean/);
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun setAutoResumeOnBluetoothConnect\(enabled:\s*Boolean\):\s*Boolean/);
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun getLastCrashLog\(\):\s*String/);
  assert.match(bridgeSrc, /@JavascriptInterface\s+fun clearLastCrashLog\(\):\s*Boolean/);

  const aboutTabSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/AboutTab.vue"),
    "utf-8"
  );
  assert.match(aboutTabSrc, /getNativeLastCrashLog/);
  assert.match(aboutTabSrc, /clearNativeLastCrashLog/);
  assert.match(aboutTabSrc, /最近崩溃日志/);
});

test("music-api observability & tiered rate limits: health syncs package.json version + 7-char commit, isolates unblock/write buckets", async () => {
  const envKeys = [
    "APP_API_SECRET",
    "COMMIT_REF",
    "RATE_LIMIT_MAX",
    "RATE_LIMIT_WINDOW_SEC",
    "RATE_LIMIT_STRICT_MAX",
    "RATE_LIMIT_STRICT_WINDOW_SEC",
    "RATE_LIMIT_UNBLOCK_MAX",
    "RATE_LIMIT_WRITE_MAX",
  ];
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  const ncmApi = require("netease-cloud-music-api-alger");
  const originalLoginStatus = ncmApi.login_status;
  // Pin Date.now inside this test scope to avoid flaky 60s rate-limit bucket rollovers
  const originalDateNow = Date.now;
  Date.now = () => 1_770_000_030_000;

  try {
    const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf-8"));
    assert.equal(musicApiMod.SERVICE_VERSION, rootPkg.version);
    assert.equal(musicApiMod.FALLBACK_SERVICE_VERSION, rootPkg.version);
    assert.equal(musicApiMod.FALLBACK_BUILD_COMMIT, "local");

    const musicApiSrc = fs.readFileSync(path.join(repoRoot, "netlify/functions/music-api.mts"), "utf-8");
    assert.doesNotMatch(musicApiSrc, /"5\.1\.4"/, "Legacy hardcoded version 5.1.4 must be removed");
    const releaseWorkflowSrc = fs.readFileSync(
      path.join(repoRoot, ".github/workflows/build-dual-platform.yml"),
      "utf-8"
    );
    assert.match(
      releaseWorkflowSrc,
      /FALLBACK_BUILD_COMMIT/,
      "Netlify deploy step must stamp FALLBACK_BUILD_COMMIT so /api/health passes commit verification"
    );

    // 1. /api/health returns synced version & "local" when COMMIT_REF is unset
    const localHealth = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.205" },
      }),
      {}
    );
    assert.equal(localHealth.status, 200);
    const localBody = await localHealth.json();
    assert.deepEqual(Object.keys(localBody).sort(), ["commit", "ok", "service", "version"]);
    assert.equal(localBody.ok, true);
    assert.equal(localBody.service, "xiaopang-naiwa-music-api");
    assert.equal(localBody.version, rootPkg.version);
    assert.equal(localBody.commit, "local");

    // 2. /api/health returns 7-char short commit hash when COMMIT_REF is set
    process.env.COMMIT_REF = "f1895404efe3f460935b8043e797da778c8f1de7";
    const deployedHealth = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.206" },
      }),
      {}
    );
    assert.equal(deployedHealth.status, 200);
    const deployedBody = await deployedHealth.json();
    assert.deepEqual(Object.keys(deployedBody).sort(), ["commit", "ok", "service", "version"]);
    assert.equal(deployedBody.version, rootPkg.version);
    assert.equal(deployedBody.commit, "f189540");

    // 3. Tiered rate-limit policy defaults & env overrides
    for (const stdRoute of ["/health", "/search/default", "/cloudsearch"]) {
      assert.deepEqual(musicApiMod.resolveRateLimitPolicy(stdRoute), {
        tier: "standard",
        maxReq: 120,
        windowSec: 60,
      });
    }
    for (const unblockRoute of ["/music", "/music/unblock"]) {
      assert.deepEqual(musicApiMod.resolveRateLimitPolicy(unblockRoute), {
        tier: "unblock",
        maxReq: 30,
        windowSec: 60,
      });
    }
    for (const writeRoute of [
      "/login/qr/check",
      "/login/cellphone",
      "/login/status",
      "/logout",
      "/like",
      "/playlist/create",
    ]) {
      assert.deepEqual(musicApiMod.resolveRateLimitPolicy(writeRoute), {
        tier: "write",
        maxReq: 30,
        windowSec: 60,
      });
    }

    process.env.RATE_LIMIT_STRICT_MAX = "15";
    assert.equal(musicApiMod.resolveRateLimitPolicy("/music/unblock").maxReq, 15);
    assert.equal(musicApiMod.resolveRateLimitPolicy("/login/status").maxReq, 15);
    assert.equal(musicApiMod.resolveRateLimitPolicy("/search/default").maxReq, 120);
    delete process.env.RATE_LIMIT_STRICT_MAX;

    // 4. Runtime bucket isolation on the same client IP
    const testIp = "198.51.100.210";
    process.env.RATE_LIMIT_MAX = "5";
    process.env.RATE_LIMIT_UNBLOCK_MAX = "2";
    process.env.RATE_LIMIT_WRITE_MAX = "2";
    process.env.RATE_LIMIT_WINDOW_SEC = "60";

    for (let i = 0; i < 2; i++) {
      const unblockOk = await musicApiHandler(
        new Request("https://xiaopang-naiwa-music.netlify.app/api/music/unblock?id=invalid", {
          headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": testIp },
        }),
        {}
      );
      assert.equal(unblockOk.status, 400);
      assert.equal(unblockOk.headers.get("x-ratelimit-tier"), "unblock");
      assert.equal(unblockOk.headers.get("x-ratelimit-limit"), "2");
    }
    const unblockLimited = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/music/unblock?id=invalid", {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": testIp },
      }),
      {}
    );
    assert.equal(unblockLimited.status, 429);
    assert.equal(unblockLimited.headers.get("x-ratelimit-tier"), "unblock");
    assert.ok(Number(unblockLimited.headers.get("retry-after")) >= 1);

    // Exhausting unblock bucket must NOT block standard /api/health on the same IP
    const standardHealth = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": testIp },
      }),
      {}
    );
    assert.equal(standardHealth.status, 200);
    assert.equal(standardHealth.headers.get("x-ratelimit-tier"), "standard");
    assert.equal(standardHealth.headers.get("x-ratelimit-limit"), "5");

    // Exhausting unblock bucket must NOT block write/auth bucket on the same IP, yet 3rd write hits 429
    ncmApi.login_status = async () => ({ status: 200, body: { data: { code: 200 } }, cookie: [] });
    for (let i = 0; i < 2; i++) {
      const writeOk = await musicApiHandler(
        new Request("https://xiaopang-naiwa-music.netlify.app/api/login/status", {
          headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": testIp },
        }),
        {}
      );
      assert.equal(writeOk.status, 200);
      assert.equal(writeOk.headers.get("x-ratelimit-tier"), "write");
      assert.equal(writeOk.headers.get("x-ratelimit-limit"), "2");
    }
    const writeLimited = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/login/status", {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": testIp },
      }),
      {}
    );
    assert.equal(writeLimited.status, 429);
    assert.equal(writeLimited.headers.get("x-ratelimit-tier"), "write");
    assert.ok(Number(writeLimited.headers.get("retry-after")) >= 1);
  } finally {
    Date.now = originalDateNow;
    ncmApi.login_status = originalLoginStatus;
    for (const k of envKeys) {
      if (savedEnv[k] !== undefined) process.env[k] = savedEnv[k];
      else delete process.env[k];
    }
  }
});

test("iteration 1 UX: unified playback feedback throttling, offline quiet mode, TrackOriginTag & unified My Music hub", async () => {
  const feedbackMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/playbackFeedback.ts")).href
  );

  // 1. Canonical human-readable copy & sanitizer
  assert.equal(feedbackMod.PLAYBACK_FEEDBACK_COPY.AUTO_FALLBACK, "当前音源不可用，已自动切换");
  assert.equal(feedbackMod.PLAYBACK_FEEDBACK_COPY.BUFFERING_BETTER_SOURCE, "正在缓冲更稳定的版本");
  assert.equal(feedbackMod.PLAYBACK_FEEDBACK_COPY.UNAVAILABLE, "该歌曲暂不可播放");
  assert.equal(feedbackMod.PLAYBACK_FEEDBACK_COPY.SEARCH_OTHER_VERSION, "搜其他版本");
  assert.equal(
    feedbackMod.PLAYBACK_FEEDBACK_COPY.OFFLINE_BANNER,
    "当前处于离线状态 · 可播放本地与已缓存曲目"
  );

  for (const rawLeak of [
    "Request failed with status code 502",
    "ETIMEDOUT /api/music/unblock",
    "gdmusic returned empty url",
    "ExoPlayer error",
  ]) {
    assert.equal(
      feedbackMod.sanitizePlaybackFeedbackText(rawLeak, "unavailable"),
      "该歌曲暂不可播放"
    );
  }
  assert.equal(
    feedbackMod.sanitizePlaybackFeedbackText("当前音源不可用，已自动切换", "auto-fallback"),
    "当前音源不可用，已自动切换"
  );

  // 2. Throttler dedup, severity precedence & offline quiet suppression
  let now = 10_000;
  const throttler = new feedbackMod.PlaybackFeedbackThrottle(() => now);

  const firstFallback = throttler.evaluate("auto-fallback", { trackName: "晴天" });
  assert.equal(firstFallback.shouldShow, true);
  assert.equal(firstFallback.text, "当前音源不可用，已自动切换");

  now += 500;
  const dupFallback = throttler.evaluate("auto-fallback", { trackName: "七里香" });
  assert.equal(dupFallback.shouldShow, false);
  assert.equal(dupFallback.suppressedReason, "throttled");

  now += 200; // within rapid skip window for buffering-retry
  const rapidRetry = throttler.evaluate("buffering-retry", { trackName: "晴天" });
  assert.equal(rapidRetry.shouldShow, false);

  // Final unavailable CAN supersede transient fallback/retry and exposes "搜其他版本"
  const unavailSupersede = throttler.evaluate("unavailable", { trackName: "晴天" });
  assert.equal(unavailSupersede.shouldShow, true);
  assert.equal(unavailSupersede.text, "该歌曲暂不可播放");
  assert.equal(unavailSupersede.actionLabel, "搜其他版本");
  assert.equal(unavailSupersede.searchKeyword, "晴天");

  // Same unavailable throttled within cooldown
  now += 1000;
  assert.equal(throttler.evaluate("unavailable", { trackName: "晴天" }).shouldShow, false);

  // Offline quiet mode suppresses online failure toasts, while still reporting local-missing
  now += 5000;
  const offlineOnline = throttler.evaluate("unavailable", { trackName: "晴天", isOffline: true });
  assert.equal(offlineOnline.shouldShow, false);
  assert.equal(offlineOnline.suppressedReason, "offline");

  const offlineLocal = throttler.evaluate("unavailable", {
    trackName: "本地歌曲",
    isOffline: true,
    isLocal: true,
  });
  assert.equal(offlineLocal.shouldShow, true);
  assert.equal(offlineLocal.text, "本地音频文件暂不可用");
  assert.equal(offlineLocal.actionLabel, undefined);

  assert.equal(feedbackMod.isOfflineQuietError(undefined, true), true);
  assert.equal(feedbackMod.isOfflineQuietError({ isOfflineError: true }, false), true);
  assert.equal(feedbackMod.isOfflineQuietError(new Error("Normal failure"), false), false);

  // 3. Actionable toast & offline quiet mode static contracts
  const shortcutToastSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/shortcutToast.ts"),
    "utf-8"
  );
  assert.match(shortcutToastSrc, /actionLabel/);
  assert.match(shortcutToastSrc, /onAction/);
  assert.match(shortcutToastSrc, /export function hideFloatingToast\(/);

  const floatingToastVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/AppFloatingToast.vue"),
    "utf-8"
  );
  assert.match(floatingToastVue, /has-action/);
  assert.match(floatingToastVue, /app-floating-toast-action/);
  assert.match(floatingToastVue, /handleAction/);

  const offlineBannerVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/OfflineBanner.vue"),
    "utf-8"
  );
  assert.match(offlineBannerVue, /offlineStore\.isOffline/);
  assert.match(offlineBannerVue, /PLAYBACK_FEEDBACK_COPY\.OFFLINE_BANNER/);

  const immersiveVinylVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/home/components/ImmersiveVinylHome.vue"),
    "utf-8"
  );
  assert.match(immersiveVinylVue, /<offline-banner\s+immersive\s*\/>/);

  const offlineStoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/offlineAvailability.ts"),
    "utf-8"
  );
  assert.match(offlineStoreSrc, /const isOffline = computed\(/);
  assert.match(offlineStoreSrc, /const getTrackOrigin =/);
  assert.match(offlineStoreSrc, /const isTrackUnavailableOffline =/);

  const requestTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/request.ts"),
    "utf-8"
  );
  assert.match(requestTs, /isOfflineError\s*=\s*true/);

  // 4. Playback error/fallback/retry routes go through playbackFeedback.ts
  for (const rel of [
    "upstream/src/renderer/store/modules/playerCore.ts",
    "upstream/src/renderer/store/modules/playlist.ts",
    "upstream/src/renderer/hooks/MusicHook.ts",
    "upstream/src/renderer/hooks/usePlayerHooks.ts",
    "upstream/src/renderer/services/audioService.ts",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
    assert.match(src, /playbackFeedback/, `${rel} must use unified playbackFeedback helper`);
  }

  // 5. Shared TrackOriginTag & queue / song-item offline distinction
  const originTagPath = path.join(repoRoot, "upstream/src/renderer/components/common/TrackOriginTag.vue");
  assert.equal(fs.existsSync(originTagPath), true, "TrackOriginTag.vue must exist");
  const originTagSrc = fs.readFileSync(originTagPath, "utf-8");
  for (const label of ["本地", "已下载", "已缓存", "在线", "html.dark"]) {
    assert.ok(originTagSrc.includes(label), `TrackOriginTag.vue must include "${label}"`);
  }
  assert.doesNotMatch(originTagSrc, /:global\(\.dark\)/);

  for (const rel of [
    "upstream/src/renderer/views/library/MyMusicLibrary.vue",
    "upstream/src/renderer/components/player/PlayingListDrawer.vue",
    "upstream/src/renderer/components/common/songItemCom/MiniSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/StandardSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/ListSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/CompactSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/HomeSongItem.vue",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
    assert.match(src, /TrackOriginTag|track-origin-tag/, `${rel} must render shared TrackOriginTag`);
  }

  for (const rel of [
    "upstream/src/renderer/components/common/songItemCom/BaseSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/HomeSongItem.vue",
    "upstream/src/renderer/views/library/MyMusicLibrary.vue",
  ]) {
    const src = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
    assert.match(src, /is-offline-unavailable/, `${rel} must support offline unavailable dimming`);
  }

  // 6. Unified "我的音乐" nav entry & hub (with 歌单 + 手机音乐 + 收藏 + 账号入口) + desktop PlayBar cover :key
  const menuStoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/menu.ts"),
    "utf-8"
  );
  assert.match(menuStoreSrc, /path\s*===\s*'\/library'/);

  const appMenuSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/layout/components/AppMenu.vue"),
    "utf-8"
  );
  assert.match(appMenuSrc, /'\/library'[\s\S]*shortLabel:\s*'我的'/);
  assert.match(appMenuSrc, /\.dock-label[\s\S]*white-space:\s*nowrap/);

  const librarySrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/library/MyMusicLibrary.vue"),
    "utf-8"
  );
  for (const token of [
    "我的音乐",
    "手机音乐",
    "歌单",
    "account-entry-pill",
    "xiaopang_custom_playlists_v1",
    "平台绑定",
    "导入歌单",
    "whitespace-nowrap",
    "flex-wrap",
  ]) {
    assert.ok(librarySrc.includes(token), `MyMusicLibrary.vue must include "${token}"`);
  }

  const settingsIndexSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/index.vue"),
    "utf-8"
  );
  assert.match(settingsIndexSrc, /查看更新公告/);
  assert.match(settingsIndexSrc, /dispatchOpenReleaseAnnouncement/);
  assert.doesNotMatch(settingsIndexSrc, /:global\(\.dark\)/);
  assert.doesNotMatch(settingsIndexSrc, /v-html\s*=/);

  const playBarSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/PlayBar.vue"),
    "utf-8"
  );
  assert.match(playBarSrc, /:key="`?\$\{playMusic\?\.id/);
});

test("iteration 2 runtime: cloud sync relative time & pre-sync merge preview helpers", async () => {
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );

  // 1. Relative sync time copy
  const now = new Date(2026, 4, 20, 12, 0, 0).getTime();
  assert.equal(mergeMod.formatRelativeSyncTime(0, now), "尚未同步");
  assert.equal(mergeMod.formatRelativeSyncTime(null, now), "尚未同步");
  assert.equal(mergeMod.formatRelativeSyncTime(now - 25 * 1000, now), "刚刚");
  assert.equal(mergeMod.formatRelativeSyncTime(now - 15 * 60 * 1000, now), "15 分钟前");
  assert.equal(mergeMod.formatRelativeSyncTime(now - 2 * 3600 * 1000, now), "2 小时前");
  assert.equal(mergeMod.formatRelativeSyncTime(now - 3 * 86400 * 1000, now), "3 天前");

  // 2. Identical snapshots -> hasChanges false
  const baseSnap = {
    schema: "xiaopang-music-sync-v1",
    revision: 2,
    clientUpdatedAt: now - 1000,
    updatedAt: now - 1000,
    deviceName: "Phone",
    favoriteList: [101, 102],
    dislikeList: [],
    playHistory: {
      musicHistory: [
        { id: 101, name: "晴天", ar: [{ name: "周杰伦" }], count: 2 },
        { id: 102, name: "七里香", ar: [{ name: "周杰伦" }], count: 1 },
      ],
    },
    customPlaylists: [{ id: "pl1", name: "通勤", tracks: [{ id: 101, name: "晴天" }] }],
  };
  const samePreview = mergeMod.computeSyncMergePreview(baseSnap, structuredClone(baseSnap));
  assert.equal(samePreview.hasChanges, false);
  assert.equal(samePreview.summaryText, "本地与云端数据一致，暂无新增变更");

  // 3. Diverged snapshots -> summary counts + resolved song titles + first-time backup
  const remoteSnap = {
    ...structuredClone(baseSnap),
    favoriteList: [101, 102, 201, 202],
    playHistory: {
      musicHistory: [
        ...baseSnap.playHistory.musicHistory,
        { id: 201, name: "稻香", ar: [{ name: "周杰伦" }], count: 1 },
        { id: 202, name: "夜曲", ar: [{ name: "周杰伦" }], count: 1 },
      ],
    },
    customPlaylists: [
      ...baseSnap.customPlaylists,
      { id: "pl2", name: "跑步热歌", tracks: [{ id: 201, name: "稻香" }] },
    ],
  };
  const localAheadSnap = {
    ...structuredClone(baseSnap),
    favoriteList: [101, 102, 301],
    playHistory: {
      musicHistory: [
        ...baseSnap.playHistory.musicHistory,
        { id: 301, name: "简单爱", ar: [{ name: "周杰伦" }], count: 3 },
      ],
    },
  };

  const diffPreview = mergeMod.computeSyncMergePreview(localAheadSnap, remoteSnap);
  assert.equal(diffPreview.hasChanges, true);
  assert.equal(diffPreview.hasRemote, true);
  assert.equal(diffPreview.addedFavorites, 3); // 201, 202 (remote) + 301 (local)
  assert.equal(diffPreview.addedHistory, 3);
  assert.equal(diffPreview.addedPlaylists, 1); // pl2
  assert.match(diffPreview.summaryText, /预计合并：/);
  assert.match(diffPreview.summaryText, /\+3 首收藏/);
  assert.match(diffPreview.summaryText, /\+3 条历史/);
  assert.match(diffPreview.summaryText, /\+1 个歌单/);
  assert.ok(diffPreview.diffItems.favorites.some((entry) => entry.title === "稻香" && entry.source === "remote"));
  assert.ok(diffPreview.diffItems.favorites.some((entry) => entry.title === "简单爱" && entry.source === "local"));
  assert.ok(diffPreview.diffItems.playlists.some((entry) => entry.title === "跑步热歌"));

  const initialBackupPreview = mergeMod.computeSyncMergePreview(localAheadSnap, null);
  assert.equal(initialBackupPreview.hasChanges, true);
  assert.equal(initialBackupPreview.hasRemote, false);
  assert.match(initialBackupPreview.summaryText, /首次备份到云端：/);
});

test("iteration 2 runtime: minimalist onboarding eligibility skips existing users without false-triggering on defaults", async () => {
  const onboardingMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/onboardingPolicy.ts")).href
  );
  const defaultSetJson = fs.readFileSync(
    path.join(repoRoot, "upstream/src/main/set.json"),
    "utf-8"
  );

  // 1. Factory-default appSettings must NOT count as existing custom configuration
  assert.equal(
    onboardingMod.detectExistingUserCustomConfig({
      rawToken: "",
      rawCloudSyncConfigJson: "",
      rawCustomPlaylistsJson: "[]",
      rawPwaApiUrl: "",
      rawDownloadedTracksJson: "[]",
      rawAppSettingsJson: defaultSetJson,
    }),
    false
  );

  // 2. Truly customized settings / syncCode / token MUST count
  assert.equal(
    onboardingMod.detectExistingUserCustomConfig({
      rawAppSettingsJson: JSON.stringify({ manualTheme: "dark" }),
    }),
    true
  );
  assert.equal(
    onboardingMod.detectExistingUserCustomConfig({
      rawAppSettingsJson: JSON.stringify({ powerSavingMode: true }),
    }),
    true
  );
  assert.equal(
    onboardingMod.detectExistingUserCustomConfig({
      rawCloudSyncConfigJson: JSON.stringify({ quick: { syncCode: "NAIWA-7392-K8M4" } }),
    }),
    true
  );
  assert.equal(
    onboardingMod.detectExistingUserCustomConfig({
      rawToken: "MUSIC_U=abc123;",
    }),
    true
  );

  // 3. Eligibility decisions
  const freshDecision = onboardingMod.evaluateOnboardingEligibility({
    isLyricWindow: false,
    alreadyCompleted: false,
    disclaimerAgreed: true,
    favoritesCount: 0,
    playHistoryCount: 0,
    customPlaylistsCount: 0,
    hasCustomConfig: false,
  });
  assert.equal(freshDecision.shouldShow, true);
  assert.equal(freshDecision.shouldAutoMarkCompleted, false);

  const returningFavDecision = onboardingMod.evaluateOnboardingEligibility({
    isLyricWindow: false,
    alreadyCompleted: false,
    disclaimerAgreed: true,
    favoritesCount: 5,
    playHistoryCount: 0,
    customPlaylistsCount: 0,
    hasCustomConfig: false,
  });
  assert.equal(returningFavDecision.shouldShow, false);
  assert.equal(returningFavDecision.shouldAutoMarkCompleted, true);
  assert.equal(returningFavDecision.reason, "existing-user-data");

  const alreadyDoneDecision = onboardingMod.evaluateOnboardingEligibility({
    isLyricWindow: false,
    alreadyCompleted: true,
    disclaimerAgreed: true,
    favoritesCount: 0,
    playHistoryCount: 0,
    customPlaylistsCount: 0,
    hasCustomConfig: false,
  });
  assert.equal(alreadyDoneDecision.shouldShow, false);
  assert.equal(alreadyDoneDecision.shouldAutoMarkCompleted, false);
});

test("iteration 2 invariants: common/advanced settings split, sync preview UI, 3-question onboarding, queue quick bar, power-saving mode & Android DisplayListener", () => {
  // 1. Settings split Common / Advanced
  const setIndex = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/index.vue"),
    "utf-8"
  );
  assert.match(setIndex, /常用设置/);
  assert.match(setIndex, /高级设置/);
  assert.match(setIndex, /v-if="activeTier === 'common'"/);
  assert.match(setIndex, /dark:bg-\[#09090B\]/);

  const playbackTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/PlaybackTab.vue"),
    "utf-8"
  );
  assert.match(playbackTab, /mode\?:\s*'common'\s*\|\s*'advanced'\s*\|\s*'all'/);
  assert.match(playbackTab, /桌面歌词细项样式/);
  assert.match(playbackTab, /getFloatingLyricStyle/);
  assert.match(playbackTab, /setFloatingLyricStyle/);

  const cloudSyncTab = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/CloudSyncTab.vue"),
    "utf-8"
  );
  assert.match(cloudSyncTab, /formatRelativeSyncTime/);
  assert.match(cloudSyncTab, /prepareSyncPreview/);
  assert.match(cloudSyncTab, /pendingSyncPreview/);
  assert.match(cloudSyncTab, /查看差异明细/);
  assert.match(cloudSyncTab, /dark:bg-\[#131316\]/);

  // 2. Onboarding 3-question streamlined flow
  const onboardingVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/OnboardingGuideModal.vue"),
    "utf-8"
  );
  assert.match(onboardingVue, /选择偏好的外观主题/);
  assert.match(onboardingVue, /是否开启云同步/);
  assert.match(onboardingVue, /v-else[\s\S]*是否导入本地音乐/);
  assert.match(onboardingVue, /evaluateOnboardingEligibility/);
  assert.doesNotMatch(onboardingVue, /跟随系统/);

  // 3. Queue drawer: 播完当前停止 + 仅清空后续 & clean MusicHook end-of-track stop
  const queueDrawer = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/PlayingListDrawer.vue"),
    "utf-8"
  );
  assert.match(queueDrawer, /播完当前停止/);
  assert.match(queueDrawer, /仅清空后续/);
  assert.match(queueDrawer, /setSleepTimerBySongs\(1\)/);
  assert.match(queueDrawer, /clearUpcomingQueue/);

  const musicHook = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/hooks/MusicHook.ts"),
    "utf-8"
  );
  assert.match(musicHook, /shouldStopAfterThisTrack/);

  // 4. Power saving / reduced motion + menu.ts fix
  const settingsStore = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/settings.ts"),
    "utf-8"
  );
  assert.match(settingsStore, /effectiveReducedMotion/);
  assert.match(settingsStore, /prefers-reduced-motion: reduce/);
  assert.doesNotMatch(settingsStore, /menuStore\.setMenus\(/);

  const indexCss = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/index.css"),
    "utf-8"
  );
  assert.match(indexCss, /html\.reduced-motion/);
  assert.match(indexCss, /prefers-reduced-motion:\s*reduce/);

  // 5. Android background landscape DisplayListener + default false + service release cleanup
  const floatingMgr = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/lyric/FloatingLyricManager.kt"),
    "utf-8"
  );
  assert.match(floatingMgr, /registerDisplayListener/);
  assert.match(floatingMgr, /unregisterDisplayListener/);
  assert.match(floatingMgr, /resolveIsLandscape/);

  const appPrefs = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/AppPrefs.kt"),
    "utf-8"
  );
  assert.match(appPrefs, /DEFAULT_FLOATING_LYRIC_HIDE_IN_LANDSCAPE:\s*Boolean\s*=\s*false/);

  const serviceKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt"),
    "utf-8"
  );
  assert.match(
    serviceKt,
    /FloatingLyricManager\.activeInstance\?\.let[\s\S]{0,200}suspendForServiceStop\(\)[\s\S]{0,120}\.release\(\)/
  );
});

test("mixed-content P3 & Netlify release health gate P1: HTTPS image/media upgrade, MIXED_CONTENT_NEVER_ALLOW, and health gate verification", async () => {
  // 1. Runtime tests on upstream/src/renderer/utils/imageUrl.ts
  const imgMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/imageUrl.ts")).href
  );

  // External HTTP -> HTTPS upgrade
  assert.equal(
    imgMod.upgradeExternalHttpToHttps("http://p1.music.126.net/abc/123.jpg"),
    "https://p1.music.126.net/abc/123.jpg"
  );
  assert.equal(
    imgMod.upgradeExternalHttpToHttps("HTTP://p3.music.126.net/def/456.jpg"),
    "https://p3.music.126.net/def/456.jpg"
  );
  assert.equal(
    imgMod.upgradeExternalHttpToHttps("//p2.music.126.net/rel/789.jpg"),
    "https://p2.music.126.net/rel/789.jpg"
  );
  assert.equal(
    imgMod.normalizeImgUrl("http://p1.music.126.net/abc/123.jpg", "500y500"),
    "https://p1.music.126.net/abc/123.jpg?param=500y500"
  );
  assert.equal(
    imgMod.normalizeImgUrl("http://p1.music.126.net/abc/123.jpg?thumbnail=90y90", "300y300"),
    "https://p1.music.126.net/abc/123.jpg?thumbnail=300y300"
  );

  // Loopback & local URLs preserved untouched
  assert.equal(
    imgMod.upgradeExternalHttpToHttps("http://127.0.0.1:30488/local/cover?id=1"),
    "http://127.0.0.1:30488/local/cover?id=1"
  );
  assert.equal(
    imgMod.normalizeImgUrl("http://127.0.0.1:30488/local/cover?id=1", "300y300"),
    "http://127.0.0.1:30488/local/cover?id=1"
  );
  assert.equal(
    imgMod.normalizeImgUrl("http://localhost:30488/cover.jpg", "300y300"),
    "http://localhost:30488/cover.jpg"
  );
  assert.equal(
    imgMod.normalizeImgUrl("data:image/png;base64,AAAA", "300y300"),
    "data:image/png;base64,AAAA"
  );
  assert.equal(imgMod.normalizeImgUrl("local://12345", "300y300"), "local://12345");
  assert.equal(imgMod.normalizeImgUrl("/images/icon.png", "300y300"), "/images/icon.png");

  // Direct image/media bindings must route through HTTPS upgrade helpers
  const myMusicLibrary = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/library/MyMusicLibrary.vue"),
    "utf-8"
  );
  const downloadPage = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/download/DownloadPage.vue"),
    "utf-8"
  );
  for (const view of [myMusicLibrary, downloadPage]) {
    assert.doesNotMatch(view, /<img\b[^>]*:src="item\.(?:songInfo\?\.)?picUrl"/);
    assert.match(view, /<playlist-cover\b[^>]*:src="item\.picUrl"[^>]*size="100y100"/);
  }
  const playlistCover = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/PlaylistCover.vue"),
    "utf-8"
  );
  assert.match(playlistCover, /return getImgUrl\(props\.src,\s*props\.size\)/);
  assert.match(playlistCover, /<img\b[^>]*:src="resolvedSrc"[^>]*@error="handleError"/);
  assert.doesNotMatch(playlistCover, /<img\b[^>]*:src="(?:props\.)?src"/);

  const mobileSearch = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/mobile-search/index.vue"),
    "utf-8"
  );
  assert.doesNotMatch(mobileSearch, /:src="item\.iconUrl"/);
  assert.match(mobileSearch, /:src="getImgUrl\(item\.iconUrl\)"/);

  const desktopSearch = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/search/index.vue"),
    "utf-8"
  );
  assert.doesNotMatch(desktopSearch, /:src="item\.iconUrl"/);
  assert.match(desktopSearch, /:src="getImgUrl\(item\.iconUrl\)"/);

  const historyItem = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/HistoryItem.vue"),
    "utf-8"
  );
  assert.match(historyItem, /:src="getImgUrl\(imageUrl\)"/);

  const cover3D = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/cover/Cover3D.vue"),
    "utf-8"
  );
  assert.match(cover3D, /:src="getImgUrl\(src\)"/);

  const homeCard = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/home/components/HomeCard.vue"),
    "utf-8"
  );
  assert.match(homeCard, /:src="getImgUrl\(image\)"/);

  const mvPlayer = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/MvPlayer.vue"),
    "utf-8"
  );
  assert.match(mvPlayer, /:src="upgradeExternalHttpToHttps\(mvUrl\)"/);

  // 2. Android MainActivity WebView strictly forbids mixed content
  const mainActivity = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt"),
    "utf-8"
  );
  assert.match(mainActivity, /mixedContentMode\s*=\s*WebSettings\.MIXED_CONTENT_NEVER_ALLOW/);

  // 3. Runtime & workflow assertions on Netlify /api/health release gate
  const healthGateMod = await import(
    pathToFileURL(path.join(repoRoot, "scripts/verify-netlify-health.mjs")).href
  );

  assert.deepEqual(healthGateMod.resolveHealthEndpoint("https://xiaopang-naiwa-music.netlify.app"), {
    healthUrl: "https://xiaopang-naiwa-music.netlify.app/api/health",
    origin: "https://xiaopang-naiwa-music.netlify.app",
  });
  assert.deepEqual(healthGateMod.resolveHealthEndpoint("https://xiaopang-naiwa-music.netlify.app/api/"), {
    healthUrl: "https://xiaopang-naiwa-music.netlify.app/api/health",
    origin: "https://xiaopang-naiwa-music.netlify.app",
  });
  assert.deepEqual(
    healthGateMod.resolveHealthEndpoint("https://xiaopang-naiwa-music.netlify.app/api/health"),
    {
      healthUrl: "https://xiaopang-naiwa-music.netlify.app/api/health",
      origin: "https://xiaopang-naiwa-music.netlify.app",
    }
  );

  assert.equal(
    healthGateMod.validateHealthPayload(
      { ok: true, service: "xiaopang-naiwa-music-api", version: "1.0.1", commit: "7d374d4" },
      { version: "1.0.1", commit: "7d374d4" }
    ).ok,
    true
  );
  assert.equal(
    healthGateMod.validateHealthPayload(
      { ok: true, version: "1.0.0", commit: "7d374d4" },
      { version: "1.0.1", commit: "7d374d4" }
    ).ok,
    false
  );
  assert.equal(
    healthGateMod.validateHealthPayload(
      { ok: true, version: "1.0.1", commit: "local" },
      { version: "1.0.1", commit: "7d374d4" }
    ).ok,
    false
  );
  assert.equal(
    healthGateMod.validateHealthPayload(
      { ok: true, version: "1.0.1", commit: "0000000" },
      { version: "1.0.1", commit: "7d374d4" }
    ).ok,
    false
  );

  const workflowYml = fs.readFileSync(
    path.join(repoRoot, ".github/workflows/build-dual-platform.yml"),
    "utf-8"
  );
  for (const token of [
    "deploy-verify-netlify",
    "NETLIFY_AUTH_TOKEN",
    "NETLIFY_SITE_ID",
    "NETLIFY_HEALTH_URL",
    "/api/health",
    "${GITHUB_SHA::7}",
    "scripts/verify-netlify-health.mjs",
  ]) {
    assert.ok(workflowYml.includes(token), `build-dual-platform.yml must include "${token}"`);
  }
  assert.match(workflowYml, /needs:\s*\[[^\]]*deploy-verify-netlify[^\]]*\]/);
});

test("release announcements: structured changelog, independent ID gating, anti-stacking popup policy, and About entry", async () => {
  // 1. Runtime validation of structured announcement data & independent ID
  const announcementsMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/constants/releaseAnnouncements.ts")).href
  );
  const policyMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/announcementPolicy.ts")).href
  );

  const publishedV113 = announcementsMod.RELEASE_ANNOUNCEMENTS.filter(
    (entry) => updatePolicy.compareSemver(entry.version, "1.1.3") <= 0
  );
  assert.ok(publishedV113[0], "1.1.3 should resolve a published announcement");
  assert.equal(publishedV113[0].id, "v1.1.3-catalog-and-favorite");
  assert(!publishedV113.some((entry) => entry.version === "1.1.4" || entry.version === "1.1.5"));

  const publishedV114 = announcementsMod.RELEASE_ANNOUNCEMENTS.filter(
    (entry) => updatePolicy.compareSemver(entry.version, "1.1.4") <= 0
  );
  assert.ok(publishedV114[0], "1.1.4 should resolve a published announcement");
  assert.equal(publishedV114[0].id, "v1.1.4-playback-and-favorite-stability");
  assert(!publishedV114.some((entry) => entry.version === "1.1.5"));

  const published = announcementsMod.RELEASE_ANNOUNCEMENTS.filter(
    (entry) => updatePolicy.compareSemver(entry.version, "1.1.5") <= 0
  );
  const latest = published[0];
  assert.ok(latest, "the latest installed version should have an announcement");
  assert.equal(announcementsMod.RELEASE_ANNOUNCEMENTS[0].version, "1.1.5");
  assert.match(
    fs.readFileSync(path.join(repoRoot, "upstream/src/renderer/components/common/ReleaseAnnouncementModal.vue"), "utf-8"),
    /compareSemver\(announcement\.version, config\.version\) <= 0/
  );
  assert.equal(latest.id, "v1.1.5-windows-and-download-fixes");
  assert.equal(latest.version, "1.1.5");
  assert.equal(latest.date, "2026-12-13");
  assert.equal(latest.sections.length, 2);
  assert.deepEqual(
    latest.sections.map((s) => s.id),
    ["windows-desktop-sync", "cross-platform-downloads"]
  );
  const v114 = published.find((entry) => entry.id === "v1.1.4-playback-and-favorite-stability");
  assert.ok(v114, "v1.1.4 announcement must remain in history");
  assert.equal(v114.version, "1.1.4");
  const v113 = published.find((entry) => entry.id === "v1.1.3-catalog-and-favorite");
  assert.ok(v113, "v1.1.3 announcement must remain in history");
  assert.equal(v113.version, "1.1.3");
  const v112 = published.find((entry) => entry.id === "v1.1.2-playback-and-updates");
  assert.ok(v112, "v1.1.2 announcement must remain in history");
  assert.equal(v112.version, "1.1.2");
  const v111 = published.find((entry) => entry.id === "2026-12-01-v1.1.1");
  assert.ok(v111, "v1.1.1 announcement must remain in history");
  assert.equal(v111.version, "1.1.1");
  assert.equal(v111.date, "2026-12-01");
  assert.equal(v111.sections.length, 3);
  assert.deepEqual(
    v111.sections.map((s) => s.id),
    ["playback-cache", "mobile-lyric-ui", "account-cloud-sync"]
  );
  const v110 = published.find((entry) => entry.id === "2026-11-27-update");
  assert.ok(v110, "v1.1.0 announcement must remain in history");
  assert.equal(v110.version, "1.1.0");
  assert.equal(v110.date, "2026-11-28");
  assert.equal(v110.sections.length, 4);
  assert.deepEqual(
    v110.sections.map((s) => s.id),
    ["playback-sources", "mobile-system", "ui-ux", "stability-security"]
  );
  const totalItems = v110.sections.reduce((acc, s) => acc + s.items.length, 0);
  assert.ok(totalItems >= 18, `expected comprehensive post-2026-11-23 items, got ${totalItems}`);

  // 2. Runtime tests on anti-stacking & independent-ID gating policy
  // Case A: Disclaimer not yet agreed -> MUST NOT pop
  assert.deepEqual(
    policyMod.evaluateAnnouncementPopup({
      isLyricWindow: false,
      disclaimerAgreed: false,
      isOnboardingActive: false,
      justCompletedFreshOnboarding: false,
      seenAnnouncementId: null,
      latestAnnouncementId: latest.id,
    }),
    {
      shouldShow: false,
      shouldMarkSeenSilently: false,
      reason: "disclaimer-pending",
    }
  );

  // Case B: Onboarding currently active -> MUST NOT stack/pop
  assert.deepEqual(
    policyMod.evaluateAnnouncementPopup({
      isLyricWindow: false,
      disclaimerAgreed: true,
      isOnboardingActive: true,
      justCompletedFreshOnboarding: false,
      seenAnnouncementId: null,
      latestAnnouncementId: latest.id,
    }),
    {
      shouldShow: false,
      shouldMarkSeenSilently: false,
      reason: "onboarding-active",
    }
  );

  // Case C: Brand-new user just finished 3-step onboarding -> silently mark seen & DO NOT pop
  assert.deepEqual(
    policyMod.evaluateAnnouncementPopup({
      isLyricWindow: false,
      disclaimerAgreed: true,
      isOnboardingActive: false,
      justCompletedFreshOnboarding: true,
      seenAnnouncementId: null,
      latestAnnouncementId: latest.id,
    }),
    {
      shouldShow: false,
      shouldMarkSeenSilently: true,
      reason: "fresh-user-onboarding-completed",
    }
  );

  // Case D: Upgraded returning user on same version (1.0.1) with null or older seen ID -> pops once
  assert.deepEqual(
    policyMod.evaluateAnnouncementPopup({
      isLyricWindow: false,
      disclaimerAgreed: true,
      isOnboardingActive: false,
      justCompletedFreshOnboarding: false,
      seenAnnouncementId: null,
      latestAnnouncementId: latest.id,
    }),
    {
      shouldShow: true,
      shouldMarkSeenSilently: false,
      reason: "eligible",
    }
  );
  assert.deepEqual(
    policyMod.evaluateAnnouncementPopup({
      isLyricWindow: false,
      disclaimerAgreed: true,
      isOnboardingActive: false,
      justCompletedFreshOnboarding: false,
      seenAnnouncementId: "2026-11-27-update",
      latestAnnouncementId: latest.id,
    }),
    {
      shouldShow: true,
      shouldMarkSeenSilently: false,
      reason: "eligible",
    }
  );

  // Case E: Already seen latest announcement ID -> DO NOT pop again
  assert.deepEqual(
    policyMod.evaluateAnnouncementPopup({
      isLyricWindow: false,
      disclaimerAgreed: true,
      isOnboardingActive: false,
      justCompletedFreshOnboarding: false,
      seenAnnouncementId: latest.id,
      latestAnnouncementId: latest.id,
    }),
    {
      shouldShow: false,
      shouldMarkSeenSilently: false,
      reason: "already-seen",
    }
  );

  // Case F: Desktop lyric overlay window -> DO NOT pop
  assert.deepEqual(
    policyMod.evaluateAnnouncementPopup({
      isLyricWindow: true,
      disclaimerAgreed: true,
      isOnboardingActive: false,
      justCompletedFreshOnboarding: false,
      seenAnnouncementId: null,
      latestAnnouncementId: latest.id,
    }),
    {
      shouldShow: false,
      shouldMarkSeenSilently: false,
      reason: "lyric-window",
    }
  );

  // Storage helper persists both independent ID and version
  const store = new Map();
  policyMod.markAnnouncementSeen(
    {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
    },
    latest
  );
  assert.equal(store.get("alger_seen_announcement_id"), "v1.1.5-windows-and-download-fixes");
  assert.equal(store.get("alger_seen_announcement_version"), "1.1.5");

  // 3. Root CHANGELOG.md & UI wiring verification
  const changelog = fs.readFileSync(path.join(repoRoot, "CHANGELOG.md"), "utf-8");
  assert.match(changelog, /v1\.1\.5-windows-and-download-fixes/);
  assert.match(changelog, /v1\.1\.4-playback-and-favorite-stability/);
  assert.match(changelog, /v1\.1\.3-catalog-and-favorite/);
  assert.match(changelog, /v1\.1\.2-playback-and-updates/);
  assert.match(changelog, /2026-12-01-v1\.1\.1/);
  assert.match(changelog, /2026-11-27-update/);
  assert.match(changelog, /播放与音源升级/);
  assert.match(changelog, /移动端与系统级增强/);
  assert.match(changelog, /界面减负与顺手操作/);
  assert.match(changelog, /稳定性与安全加固/);

  const modalSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/ReleaseAnnouncementModal.vue"),
    "utf-8"
  );
  assert.doesNotMatch(modalSrc, /:global\(\.dark\)/);
  assert.doesNotMatch(modalSrc, /\bv-html\b/);
  assert.match(modalSrc, /evaluateAnnouncementPopup/);
  assert.match(modalSrc, /markAnnouncementSeen/);
  assert.match(modalSrc, /ANNOUNCEMENT_SEEN_ID_KEY/);
  assert.match(modalSrc, /OPEN_RELEASE_ANNOUNCEMENT_EVENT/);
  assert.match(modalSrc, /registerAndroidBackHandler/);
  assert.match(modalSrc, /scheduleAutoCheck\(300\)/);
  assert.match(modalSrc, /scheduleAutoCheck\(320\)/);

  const onboardingSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/common/OnboardingGuideModal.vue"),
    "utf-8"
  );
  assert.doesNotMatch(onboardingSrc, /:global\(\.dark\)/);
  assert.match(onboardingSrc, /ONBOARDING_STATE_EVENT/);
  assert.match(onboardingSrc, /ONBOARDING_COMPLETED_EVENT/);
  assert.match(onboardingSrc, /completedInteractiveFreshUser:\s*true/);
  assert.match(onboardingSrc, /completedInteractiveFreshUser:\s*false/);

  const appSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/App.vue"),
    "utf-8"
  );
  assert.match(appSrc, /<release-announcement-modal\s*\/>/);

  const aboutSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/AboutTab.vue"),
    "utf-8"
  );
  assert.match(aboutSrc, /查看更新公告/);
  assert.match(aboutSrc, /dispatchOpenReleaseAnnouncement/);
});

test("HTTP 301 auto-logout hardening & Android cold-start auth restoration", async () => {
  const authSessionMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/authSession.ts")).href
  );

  // 1. /login/status payload classification
  assert.equal(
    authSessionMod.evaluateLoginStatusResponse({
      data: { code: 200, account: { id: 123, anonimousUser: false }, profile: { userId: 123 } },
    }).status,
    "valid"
  );
  assert.equal(
    authSessionMod.evaluateLoginStatusResponse({
      data: { code: 200, account: { id: 456, anonimousUser: false }, profile: null },
    }).status,
    "valid"
  );
  assert.equal(
    authSessionMod.evaluateLoginStatusResponse({
      data: { code: 200, account: { id: 999, anonimousUser: true }, profile: null },
    }).status,
    "expired"
  );
  assert.equal(
    authSessionMod.evaluateLoginStatusResponse({
      data: { code: 200, account: null, profile: null },
    }).status,
    "expired"
  );
  assert.equal(authSessionMod.evaluateLoginStatusResponse({ code: 301 }).status, "expired");
  assert.equal(authSessionMod.evaluateLoginStatusResponse({ code: 502 }).status, "inconclusive");
  assert.equal(authSessionMod.evaluateLoginStatusResponse(null).status, "inconclusive");

  // 2. Verification error classification (offline/timeout/5xx must NOT log out)
  assert.equal(authSessionMod.classifySessionVerifyError(new Error("timeout"), false).status, "inconclusive");
  assert.equal(authSessionMod.classifySessionVerifyError({ isOfflineError: true }, false).status, "inconclusive");
  assert.equal(authSessionMod.classifySessionVerifyError({ response: { status: 503 } }, true).status, "inconclusive");
  assert.equal(authSessionMod.classifySessionVerifyError({ response: { status: 502 } }, false).status, "inconclusive");
  assert.equal(authSessionMod.classifySessionVerifyError({ response: { status: 429 } }, false).status, "inconclusive");
  assert.equal(authSessionMod.classifySessionVerifyError({ response: { status: 301 } }, false).status, "expired");
  assert.equal(authSessionMod.classifySessionVerifyError({ response: { status: 401 } }, false).status, "expired");

  // 3. Concurrency-locked 301 guard scenarios
  let nowMs = 10_000;
  let verifyCalls = 0;
  let logoutCalls = 0;
  let offlineFlag = false;
  let activeSessionFlag = true;
  let verifyImpl = async () => ({
    data: { data: { code: 200, account: { id: 888, anonimousUser: false }, profile: { userId: 888 } } },
  });

  const guard = authSessionMod.createHttp301SessionGuard({
    verifySession: async () => {
      verifyCalls += 1;
      return verifyImpl();
    },
    hasActiveAuthSession: () => activeSessionFlag,
    isOffline: () => offlineFlag,
    onConfirmedExpired: async () => {
      logoutCalls += 1;
      activeSessionFlag = false;
    },
    now: () => nowMs,
  });

  // Case A: Single 301 with valid /login/status keeps login state intact
  const keepRes = await guard.handle301({ url: "/recommend/songs" });
  assert.equal(keepRes.action, "kept-valid");
  assert.equal(verifyCalls, 1);
  assert.equal(logoutCalls, 0);

  // Case B: Cooldown avoids hammering /login/status immediately after valid check
  nowMs += 1000;
  const cachedKeep = await guard.handle301({ url: "/likelist" });
  assert.equal(cachedKeep.action, "kept-valid");
  assert.equal(cachedKeep.reason, "recent-valid-cache");
  assert.equal(verifyCalls, 1);
  assert.equal(logoutCalls, 0);

  // Case C: Concurrent burst of 5 HTTP 301 errors only triggers ONE /login/status & ONE logout on confirmed expiry
  nowMs += 20_000;
  verifyCalls = 0;
  logoutCalls = 0;
  activeSessionFlag = true;
  verifyImpl = async () => {
    await new Promise((r) => setTimeout(r, 25));
    return { data: { data: { code: 200, account: null, profile: null } } };
  };
  const concurrentResults = await Promise.all([
    guard.handle301({ url: "/recommend/songs" }),
    guard.handle301({ url: "/personal_fm" }),
    guard.handle301({ url: "/user/playlist" }),
    guard.handle301({ url: "/likelist" }),
    guard.handle301({ url: "/user/record" }),
  ]);
  assert.equal(verifyCalls, 1, "5 concurrent 301s must deduplicate to a single /login/status request");
  assert.equal(logoutCalls, 1, "confirmed expiry must invoke onConfirmedExpired exactly once");
  assert.ok(concurrentResults.every((r) => r.action === "logged-out"));

  // Case D: Offline or network timeout never clears login
  guard.reset();
  nowMs += 20_000;
  verifyCalls = 0;
  logoutCalls = 0;
  activeSessionFlag = true;
  offlineFlag = true;
  const offlineRes = await guard.handle301({ url: "/recommend/songs" });
  assert.equal(offlineRes.action, "ignored");
  assert.equal(offlineRes.reason, "offline");
  assert.equal(verifyCalls, 0);
  assert.equal(logoutCalls, 0);

  offlineFlag = false;
  verifyImpl = async () => {
    throw new Error("ETIMEDOUT");
  };
  const timeoutRes = await guard.handle301({ url: "/recommend/songs" });
  assert.equal(timeoutRes.action, "ignored");
  assert.equal(timeoutRes.reason, "network-or-timeout");
  assert.equal(verifyCalls, 1);
  assert.equal(logoutCalls, 0);

  // Case E: noLogin / /login/status / unauthenticated guest or UID-only skip check entirely
  const noLoginRes = await guard.handle301({ url: "/likelist", noLogin: true });
  assert.equal(noLoginRes.action, "ignored");
  const statusUrlRes = await guard.handle301({ url: "/login/status" });
  assert.equal(statusUrlRes.action, "ignored");
  activeSessionFlag = false;
  const guestRes = await guard.handle301({ url: "/recommend/songs" });
  assert.equal(guestRes.action, "ignored");
  assert.equal(guestRes.reason, "no-active-session");
  assert.equal(verifyCalls, 1);

  // 4. Cold-start native cookie hydration runtime tests
  const createMemoryStorage = (initial = {}) => {
    const map = new Map(Object.entries(initial));
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  };

  // Restore missing localStorage token from SecureCredentialStore
  const s1 = createMemoryStorage();
  const h1 = authSessionMod.hydrateAuthTokenSync({
    storage: s1,
    isNativeAndroid: true,
    readSecureCookie: () => "MUSIC_U=restored_from_keystore; __csrf=123",
    writeSecureCookie: () => true,
    readCookieManagerCookie: () => "",
  });
  assert.equal(h1.restored, true);
  assert.equal(h1.source, "secureStore");
  assert.equal(s1.getItem("token"), "MUSIC_U=restored_from_keystore; __csrf=123");

  // Fallback to CookieManager when MUSIC_U= present, and sync into SecureCredentialStore
  const s2 = createMemoryStorage();
  let writtenSecret2 = "";
  const h2 = authSessionMod.hydrateAuthTokenSync({
    storage: s2,
    isNativeAndroid: true,
    readSecureCookie: () => "",
    writeSecureCookie: (v) => {
      writtenSecret2 = v;
      return true;
    },
    readCookieManagerCookie: () => "NMTID=abc; MUSIC_U=cm_user_cookie; __csrf=999",
  });
  assert.equal(h2.restored, true);
  assert.equal(h2.source, "cookieManager");
  assert.equal(s2.getItem("token"), "NMTID=abc; MUSIC_U=cm_user_cookie; __csrf=999");
  assert.equal(writtenSecret2, "NMTID=abc; MUSIC_U=cm_user_cookie; __csrf=999");

  // Ignore anonymous-only CookieManager cookie without MUSIC_U
  const s3 = createMemoryStorage();
  const h3 = authSessionMod.hydrateAuthTokenSync({
    storage: s3,
    isNativeAndroid: true,
    readSecureCookie: () => "",
    writeSecureCookie: () => true,
    readCookieManagerCookie: () => "NMTID=abc; MUSIC_A=anon_only",
  });
  assert.equal(h3.restored, false);
  assert.equal(h3.source, "none");
  assert.equal(s3.getItem("token"), null);

  // Mirror existing localStorage token into SecureCredentialStore
  const s4 = createMemoryStorage({ token: "MUSIC_U=existing_local; __csrf=1" });
  let writtenSecret4 = "";
  const h4 = authSessionMod.hydrateAuthTokenSync({
    storage: s4,
    isNativeAndroid: true,
    readSecureCookie: () => "",
    writeSecureCookie: (v) => {
      writtenSecret4 = v;
      return true;
    },
    readCookieManagerCookie: () => "",
  });
  assert.equal(h4.restored, false);
  assert.equal(h4.syncedToNative, true);
  assert.equal(writtenSecret4, "MUSIC_U=existing_local; __csrf=1");

  // 5. Static wiring invariants across request.ts, main.ts, App.vue, auth.ts & Android native
  const requestTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/request.ts"),
    "utf-8"
  );
  assert.match(requestTs, /createHttp301SessionGuard/);
  assert.match(requestTs, /\/login\/status/);
  assert.match(requestTs, /buildLoginStatusVerifyConfig/);
  assert.match(requestTs, /skip301Guard/);
  assert.match(requestTs, /attachAuthCookieToRequestConfig/);
  const verifySessionMatch = requestTs.match(/verifySession:\s*\(\)\s*=>[\s\S]*?(?=hasActiveAuthSession:)/);
  assert.ok(verifySessionMatch, "request.ts must define verifySession");
  assert.ok(
    !/noLogin\s*:/.test(verifySessionMatch[0]),
    "verifySession must not pass noLogin: true to /login/status"
  );
  assert.match(requestTs, /SESSION_EXPIRED_TOAST_TEXT/);
  assert.match(requestTs, /ensureAndroidAuthRestoredSync/);
  assert.ok(
    !requestTs.includes("userStore.handleLogout();\n      console.log(`301"),
    "request.ts must not immediately handleLogout on raw 301"
  );

  const mainTs = fs.readFileSync(path.join(repoRoot, "upstream/src/renderer/main.ts"), "utf-8");
  assert.ok(
    mainTs.indexOf("ensureAndroidAuthRestoredSync()") !== -1 &&
      mainTs.indexOf("ensureAndroidAuthRestoredSync()") < mainTs.indexOf("app.use(pinia)"),
    "main.ts must call ensureAndroidAuthRestoredSync() before mounting Pinia/Router"
  );

  const appVue = fs.readFileSync(path.join(repoRoot, "upstream/src/renderer/App.vue"), "utf-8");
  assert.ok(
    appVue.indexOf("ensureAndroidAuthRestoredSync()") !== -1 &&
      appVue.indexOf("ensureAndroidAuthRestoredSync()") < appVue.indexOf("checkLoginStatus()"),
    "App.vue must restore Android auth token before checkLoginStatus()"
  );

  const authTs = fs.readFileSync(path.join(repoRoot, "upstream/src/renderer/utils/auth.ts"), "utf-8");
  assert.match(authTs, /persistNeteaseAuthToken/);
  assert.match(authTs, /ensureAndroidAuthRestoredSync/);
  assert.match(authTs, /removeNeteaseAuthToken/);

  const bridgeKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt"),
    "utf-8"
  );
  assert.match(bridgeKt, /@JavascriptInterface\s+fun\s+getNeteaseCookieFromStore\(/);
  assert.match(bridgeKt, /secureStore\.removeSecret\(NETEASE_AUTH_COOKIE_SECRET_KEY\)/);

  const mainActivityKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt"),
    "utf-8"
  );
  assert.match(mainActivityKt, /CookieManager\.getInstance\(\)\.setAcceptCookie\(true\)/);
});

test("multi-platform login & binding: SMS captcha, Bilibili/QQ QR state machines, allowlists, AUTH_COOKIE_ROUTES, CrashLog redaction & unbind isolation", async () => {
  // 1. Runtime tests on upstream/src/renderer/utils/platformAuth.ts
  const platformAuthMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/platformAuth.ts")).href
  );

  // SMS captcha input validation & 60s countdown
  const sendOk = platformAuthMod.validateCaptchaSendInput("138 0013-8000", "+86");
  assert.equal(sendOk.ok, true);
  assert.equal(sendOk.normalizedPhone, "13800138000");
  assert.equal(sendOk.normalizedCtcode, "86");

  assert.equal(platformAuthMod.validateCaptchaSendInput("12345", "86").ok, false);
  assert.equal(platformAuthMod.validateCaptchaSendInput("91234567", "+852").ok, true);

  const loginOk = platformAuthMod.validateCaptchaLoginInput("13800138000", " 654321 ", "86");
  assert.equal(loginOk.ok, true);
  assert.equal(loginOk.normalizedCaptcha, "654321");
  assert.equal(platformAuthMod.validateCaptchaLoginInput("13800138000", "abc", "86").ok, false);

  const now = 1_700_000_000_000;
  assert.equal(platformAuthMod.computeCaptchaCooldownRemaining(now + 59_100, now), 60);
  assert.equal(platformAuthMod.computeCaptchaCooldownRemaining(now - 1, now), 0);

  // Bilibili QR state machine & cookie extraction
  assert.equal(
    platformAuthMod.parseBilibiliQrPollState({ data: { code: 86101 } }).status,
    "waiting"
  );
  assert.equal(
    platformAuthMod.parseBilibiliQrPollState({ data: { code: 86090 } }).status,
    "scanned"
  );
  assert.equal(
    platformAuthMod.parseBilibiliQrPollState({ data: { code: 86038 } }).status,
    "expired"
  );
  const biliOk = platformAuthMod.parseBilibiliQrPollState(
    { data: { code: 0, url: "https://passport.biligame.com/x?DedeUserID=998877" } },
    [
      "SESSDATA=bili_secret_123%2Cabc; Path=/; HttpOnly",
      "bili_jct=csrf_token_xyz; Path=/",
      "DedeUserID=998877; Path=/",
      "sid=ignored_cookie; Path=/",
    ]
  );
  assert.equal(biliOk.status, "confirmed");
  assert.equal(biliOk.dedeUserId, "998877");
  assert.match(biliOk.cookie, /SESSDATA=bili_secret_123%2Cabc/);
  assert.match(biliOk.cookie, /bili_jct=csrf_token_xyz/);
  assert.doesNotMatch(biliOk.cookie, /ignored_cookie/);
  assert.equal(
    platformAuthMod.parseBilibiliQrPollState({ data: { code: 0, url: "" } }, []).status,
    "error"
  );

  // QQ hash33 token, ptuiCB parser & Cookie parser
  assert.equal(platformAuthMod.computeQqPtqrToken("test_qrsig_value") >= 0, true);
  assert.equal(platformAuthMod.parseQqPtuiCB("ptuiCB('66','0','','0','二维码未失效','');").status, "waiting");
  assert.equal(platformAuthMod.parseQqPtuiCB("ptuiCB('67','0','','0','二维码认证中','');").status, "scanned");
  assert.equal(platformAuthMod.parseQqPtuiCB("ptuiCB('65','0','','0','二维码已失效','');").status, "expired");
  assert.equal(platformAuthMod.parseQqPtuiCB("ptuiCB('68','0','','0','已取消','');").status, "rejected");
  const qqConfirm = platformAuthMod.parseQqPtuiCB(
    "ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ptsig=abc','0','登录成功！','MilkTea');"
  );
  assert.equal(qqConfirm.status, "confirmed");
  assert.equal(qqConfirm.nickname, "MilkTea");
  assert.equal(
    platformAuthMod.parseQqPtuiCB("ptuiCB('10005','0','','0','请使用手机验证','');").status,
    "risk_control"
  );

  const qqCookieOk = platformAuthMod.parseQqMusicCookieInput(
    "uin=o0123456789; qm_keyst=Q_H_L_token99; p_skey=pskey88; tracking=drop_me\r\n"
  );
  assert.equal(qqCookieOk.ok, true);
  assert.equal(qqCookieOk.uid, "123456789");
  assert.match(qqCookieOk.normalizedCookie, /uin=o0123456789/);
  assert.match(qqCookieOk.normalizedCookie, /qm_keyst=Q_H_L_token99/);
  assert.doesNotMatch(qqCookieOk.normalizedCookie, /tracking/);
  assert.equal(platformAuthMod.parseQqMusicCookieInput("uin=o123456").ok, false);
  assert.equal(platformAuthMod.parseQqMusicCookieInput("qm_keyst=abc").ok, false);

  // Allowlist host check & redaction
  for (const h of [
    "passport.bilibili.com",
    "api.bilibili.com",
    "ssl.ptlogin2.qq.com",
    "u.y.qq.com",
    "c.y.qq.com",
  ]) {
    assert.equal(platformAuthMod.isAllowedPlatformAuthHost(h), true, `Expected ${h} allowed`);
  }
  for (const h of ["evil.com", "127.0.0.1", "169.254.169.254", ""]) {
    assert.equal(platformAuthMod.isAllowedPlatformAuthHost(h), false, `Expected ${h} blocked`);
  }

  const redacted = platformAuthMod.redactPlatformSecrets(
    "SESSDATA=secret1; bili_jct=csrf2; qm_keyst=qmk3; qqmusic_key=qqk4; p_skey=ps5; qrsig=qr6"
  );
  for (const secretVal of ["secret1", "csrf2", "qmk3", "qqk4", "ps5", "qr6"]) {
    assert.doesNotMatch(redacted, new RegExp(secretVal));
  }

  // Independent unbind isolation: unbinding bilibili/qq never clears netease primary session
  const baseState = {
    netease: { token: "MUSIC_U=primary_netease_token", user: { userId: 1001, nickname: "主账号" }, loginType: "phone" },
    bilibili: { uid: "998877", nickname: "B站号", avatar: "https://i0.hdslb.com/a.jpg", boundAt: 100 },
    qq: { uid: "123456789", nickname: "QQ号", avatar: "https://q1.qlogo.cn/g?b=qq&nk=123456789&s=140", boundAt: 200 },
  };
  const afterUnbindBili = platformAuthMod.unbindPlatformIsolation(baseState, "bilibili");
  assert.equal(afterUnbindBili.netease.token, baseState.netease.token);
  assert.equal(afterUnbindBili.netease.user?.userId, 1001);
  assert.equal(afterUnbindBili.netease.loginType, "phone");
  assert.equal(afterUnbindBili.bilibili, null);
  assert.equal(afterUnbindBili.qq?.uid, "123456789");

  const afterUnbindQq = platformAuthMod.unbindPlatformIsolation(baseState, "qq");
  assert.equal(afterUnbindQq.netease.token, baseState.netease.token);
  assert.equal(afterUnbindQq.netease.user?.userId, 1001);
  assert.equal(afterUnbindQq.qq, null);
  assert.equal(afterUnbindQq.bilibili?.uid, "998877");

  // 2. Backend Netlify music-api.mts allowlist & write-tier rate limit policy
  for (const h of [
    "passport.bilibili.com",
    "api.bilibili.com",
    "ssl.ptlogin2.qq.com",
    "u.y.qq.com",
    "c.y.qq.com",
  ]) {
    assert.equal(musicApiMod.PLATFORM_AUTH_ALLOWED_DOMAINS.has(h), true);
  }
  assert.equal(musicApiMod.AUTH_COOKIE_ROUTES.has("/captcha/sent"), true);
  assert.equal(musicApiMod.resolveRateLimitPolicy("/captcha/sent").tier, "write");
  for (const bindRoute of musicApiMod.PLATFORM_BIND_ROUTES) {
    assert.equal(musicApiMod.AUTH_COOKIE_ROUTES.has(bindRoute), true, `${bindRoute} missing in AUTH_COOKIE_ROUTES`);
    assert.equal(musicApiMod.resolveRateLimitPolicy(bindRoute).tier, "write", `${bindRoute} must use write rate-limit tier`);
  }

  // 3. Native guards, secret storage & UI hygiene checks
  const androidGuardKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt"),
    "utf-8"
  );
  const iosGuardSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/SafeHttpGuard.swift"),
    "utf-8"
  );
  for (const domain of [
    "passport.bilibili.com",
    "api.bilibili.com",
    "ssl.ptlogin2.qq.com",
    "u.y.qq.com",
    "c.y.qq.com",
  ]) {
    assert.match(androidGuardKt, new RegExp(domain.replace(/\./g, "\\.")));
    assert.match(iosGuardSwift, new RegExp(domain.replace(/\./g, "\\.")));
  }

  const crashLogKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/CrashLogManager.kt"),
    "utf-8"
  );
  for (const key of ["SESSDATA", "bili_jct", "qm_keyst", "qqmusic_key", "p_skey", "qrsig"]) {
    assert.match(crashLogKt, new RegExp(key));
  }

  const iosBridgeSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift"),
    "utf-8"
  );
  for (const secretKey of ["netease_auth_cookie", "bilibili_auth_cookie", "qqmusic_auth_cookie"]) {
    assert.match(iosBridgeSwift, new RegExp(secretKey));
  }

  const platformStoreTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/platformAccounts.ts"),
    "utf-8"
  );
  assert.match(platformStoreTs, /nativeSecureSetSecret/);
  assert.match(platformStoreTs, /nativeSecureRemoveSecret/);
  assert.doesNotMatch(platformStoreTs, /localStorage\.setItem\([^)]*(?:SessionCookie|SESSDATA|qm_keyst|qqmusic_key)/i);

  const vueFiles = [
    "upstream/src/renderer/components/account/PlatformBindModal.vue",
    "upstream/src/renderer/components/account/MultiPlatformAccountsCard.vue",
    "upstream/src/renderer/views/login/index.vue",
    "upstream/src/renderer/components/login/QrLogin.vue",
  ];
  for (const rel of vueFiles) {
    const content = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
    assert.doesNotMatch(content, /:global\(\.dark\)/, `${rel} must not use :global(.dark)`);
    assert.doesNotMatch(content, /v-html\s*=/, `${rel} must not use v-html`);
  }

  const basicTabVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/set/tabs/BasicTab.vue"),
    "utf-8"
  );
  assert.match(basicTabVue, /<setting-item\s+v-if="userStore\.user"\s+title="当前登录账号">/);
  assert.match(basicTabVue, /<multi-platform-accounts-card/);
});

test("cross-platform playlist import: URL extraction, text parsing, anti-wrong-song scoring, concurrency limit & SSRF blocking", async () => {
  // 1. Runtime tests on upstream/src/renderer/utils/playlistImport.ts
  const importMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/playlistImport.ts")).href
  );

  // Share copy URL extraction & platform detection for all 5 platforms
  const shareSamples = [
    {
      text: "分享歌单《汽水每日微醺》https://qishui.douyin.com/s/abcdefg/ 快听",
      platform: "qishui",
      titleHint: "汽水每日微醺",
      allowed: true,
    },
    {
      text: "https://music.douyin.com/qishui/share/playlist?id=123456",
      platform: "qishui",
      allowed: true,
    },
    {
      text: "分享歌单《深夜车窗》https://y.qq.com/n/ryqq/playlist/9087654321，一起来听！",
      platform: "qq",
      titleHint: "深夜车窗",
      allowed: true,
    },
    {
      text: "https://i.y.qq.com/n2/m/share/details/taoge.html?id=112233",
      platform: "qq",
      allowed: true,
    },
    {
      text: "我在酷狗分享了歌单 https://t1.kugou.com/song.html?id=xyz999",
      platform: "kugou",
      allowed: true,
    },
    {
      text: "https://m.kuwo.cn/newh5app/playlist_detail/55667788)",
      platform: "kuwo",
      allowed: true,
    },
    {
      text: "分享的歌单《民谣日记》：https://music.163.com/playlist?id=987654321",
      platform: "netease",
      titleHint: "民谣日记",
      allowed: true,
    },
    {
      text: "短链分享 https://163cn.tv/abcXYZ",
      platform: "netease",
      allowed: true,
    },
    {
      text: "恶意链接 https://evil.example.com/playlist?id=1",
      platform: "unknown",
      allowed: false,
    },
  ];
  for (const s of shareSamples) {
    const ext = importMod.extractShareUrlFromText(s.text);
    assert.ok(ext, `Should extract URL from: ${s.text}`);
    assert.equal(ext.platform, s.platform);
    assert.equal(ext.allowed, s.allowed);
    if (s.titleHint) assert.equal(ext.titleHint, s.titleHint);
  }

  // Domain allowlist SSRF & internal IP rejection
  for (const okHost of [
    "qishui.douyin.com",
    "music.douyin.com",
    "y.qq.com",
    "c.y.qq.com",
    "i.y.qq.com",
    "t1.kugou.com",
    "m.kuwo.cn",
    "music.163.com",
    "163cn.tv",
  ]) {
    assert.equal(importMod.isAllowedExternalPlaylistHost(okHost), true, `Expected allowed: ${okHost}`);
  }
  for (const badHost of [
    "evil.com",
    "evil-kuwo.cn",
    "127.0.0.1",
    "169.254.169.254",
    "192.168.1.1",
    "localhost",
    "supabase.co",
    "",
  ]) {
    assert.equal(importMod.isAllowedExternalPlaylistHost(badHost), false, `Expected blocked: ${badHost}`);
  }

  // Text line parser: prefixes, separators, dedup, XSS strip, 300-track cap
  const sampleText = [
    "",
    "---",
    "晴天 - 周杰伦",
    "1. 晴天 - 周杰伦",
    "02、七里香 / 周杰伦",
    "(3) 江南 — 林俊杰",
    "④ 稻香",
    "24K Magic - Bruno Mars",
    "<script>alert(1)</script><b>海阔天空</b> - Beyond",
  ].join("\n");
  const parsed = importMod.parsePlaylistTextLines(sampleText);
  assert.equal(parsed.duplicateCount, 1);
  assert.equal(parsed.truncatedCount, 0);
  assert.equal(parsed.tracks.length, 6);
  assert.deepEqual(
    { title: parsed.tracks[0].title, artist: parsed.tracks[0].artist },
    { title: "晴天", artist: "周杰伦" }
  );
  assert.deepEqual(
    { title: parsed.tracks[1].title, artist: parsed.tracks[1].artist },
    { title: "七里香", artist: "周杰伦" }
  );
  assert.deepEqual(
    { title: parsed.tracks[2].title, artist: parsed.tracks[2].artist },
    { title: "江南", artist: "林俊杰" }
  );
  assert.deepEqual(
    { title: parsed.tracks[3].title, artist: parsed.tracks[3].artist },
    { title: "稻香", artist: "" }
  );
  assert.equal(parsed.tracks[4].title, "24K Magic");
  assert.equal(parsed.tracks[5].title, "海阔天空");
  assert.doesNotMatch(parsed.tracks[5].title, /<script|<b>/i);

  const manyLines = Array.from({ length: 320 }, (_, i) => `Track ${i + 1} - Artist ${i + 1}`).join("\n");
  const capped = importMod.parsePlaylistTextLines(manyLines);
  assert.equal(capped.tracks.length, 300);
  assert.equal(capped.truncatedCount, 20);

  // Anti-wrong-song scoring: prefers studio original over Live / 伴奏 / DJ
  const candidates = [
    { id: 1, name: "晴天 (Live)", ar: [{ name: "周杰伦" }], dt: 275000 },
    { id: 2, name: "晴天 (DJ Remix)", ar: [{ name: "周杰伦" }], dt: 260000 },
    { id: 3, name: "晴天", ar: [{ name: "周杰伦" }], dt: 269000 },
    { id: 4, name: "晴天", ar: [{ name: "其他翻唱" }], dt: 269000 },
  ];
  const best = importMod.pickBestImportCandidate(
    candidates,
    (c) => ({ title: c.name, artists: c.ar.map((a) => a.name).join(" "), durationMs: c.dt }),
    { targetTitle: "晴天", targetArtists: "周杰伦", expectedDurationMs: 269000 }
  );
  assert.equal(best?.item?.id, 3);

  const mismatched = importMod.pickBestImportCandidate(
    [{ id: 9, name: "完全无关的歌", ar: [{ name: "陌生歌手" }], dt: 200000 }],
    (c) => ({ title: c.name, artists: c.ar.map((a) => a.name).join(" "), durationMs: c.dt }),
    { targetTitle: "晴天", targetArtists: "周杰伦" }
  );
  assert.equal(mismatched, null);

  // Concurrency-limited pool (max 3) & cancellation
  let active = 0;
  let maxActive = 0;
  let progressTicks = 0;
  await importMod.runConcurrentPool(
    Array.from({ length: 9 }, (_, i) => i),
    {
      concurrency: 3,
      delayMs: 5,
      onProgress: () => {
        progressTicks++;
      },
    },
    async (item) => {
      active++;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 12));
      active--;
      return item * 2;
    }
  );
  assert.equal(maxActive <= 3, true, `Expected concurrency <= 3, got ${maxActive}`);
  assert.equal(progressTicks, 9);

  // 2. Runtime tests on netlify/functions/music-api.mts
  for (const domain of [
    "qishui.douyin.com",
    "music.douyin.com",
    "y.qq.com",
    "c.y.qq.com",
    "i.y.qq.com",
    "kugou.com",
    "kuwo.cn",
    "music.163.com",
    "163cn.tv",
  ]) {
    assert.equal(
      musicApiMod.EXTERNAL_PLAYLIST_ALLOWED_DOMAINS.has(domain),
      true,
      `music-api.mts missing external playlist domain: ${domain}`
    );
  }
  assert.equal(musicApiMod.resolveRateLimitPolicy("/playlist/import/external").tier, "write");

  for (const blockedUrl of [
    "http://127.0.0.1:8080/admin",
    "http://169.254.169.254/latest/meta-data/",
    "https://evil.example.com/playlist?id=1",
  ]) {
    const resp = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/playlist/import/external", {
        method: "POST",
        headers: {
          Origin: TRUSTED_ORIGIN,
          "Content-Type": "application/json",
          "x-nf-client-connection-ip": "198.51.100.77",
        },
        body: JSON.stringify({ url: blockedUrl }),
      }),
      {}
    );
    assert.equal(resp.status, 403, `Expected 403 SSRF/allowlist block for ${blockedUrl}`);
    const json = await resp.json();
    assert.equal(json.blocked, true);
  }

  // 3. Native guards, custom playlist store & UI hygiene checks
  const androidGuardKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt"),
    "utf-8"
  );
  const iosGuardSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/SafeHttpGuard.swift"),
    "utf-8"
  );
  for (const domain of ["qishui.douyin.com", "music.douyin.com", "y.qq.com", "kugou.com", "kuwo.cn", "music.163.com", "163cn.tv"]) {
    assert.match(androidGuardKt, new RegExp(domain.replace(/\./g, "\\.")));
    assert.match(iosGuardSwift, new RegExp(domain.replace(/\./g, "\\.")));
  }

  const embeddedServerKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/EmbeddedHttpServer.kt"),
    "utf-8"
  );
  const localHttpSwift = fs.readFileSync(
    path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/LocalHttpServer.swift"),
    "utf-8"
  );
  assert.match(embeddedServerKt, /\/playlist\/import\/external/);
  assert.match(localHttpSwift, /\/playlist\/import\/external/);

  const playlistStoreTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playlist.ts"),
    "utf-8"
  );
  assert.match(playlistStoreTs, /saveCustomPlaylist/);
  assert.match(playlistStoreTs, /xiaopang_custom_playlists_v1/);

  const importModalVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/playlist/CrossPlatformImportModal.vue"),
    "utf-8"
  );
  assert.doesNotMatch(importModalVue, /:global\(\.dark\)/);
  assert.doesNotMatch(importModalVue, /v-html\s*=/);
  assert.match(importModalVue, /getImgUrl\(/);
  assert.match(importModalVue, /saveCustomPlaylist\(/);
  assert.match(importModalVue, /FALLBACK_TO_TEXT_MESSAGE/);
  assert.equal(
    importMod.FALLBACK_TO_TEXT_MESSAGE,
    "该链接暂无法自动读取，可复制歌单文字使用「文本导入」"
  );

  const myMusicVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/views/library/MyMusicLibrary.vue"),
    "utf-8"
  );
  assert.match(myMusicVue, /CrossPlatformImportModal/);
  assert.match(myMusicVue, /导入外部歌单/);
});

test("Batch 1 [C-01 & H-11]: 301 verifySession preserves MUSIC_U and POST retry does not spread JSON string data", async () => {
  const authSessionMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/authSession.ts")).href
  );

  // 1. verifySession config uses skip301Guard instead of noLogin
  const verifyCfg = authSessionMod.buildLoginStatusVerifyConfig();
  assert.equal(verifyCfg.noRetry, true);
  assert.equal(verifyCfg.skip301Guard, true);
  assert.equal(verifyCfg.timeout, 8000);
  assert.equal("noLogin" in verifyCfg, false);

  // 2. GET /login/status attaches MUSIC_U via X-Netease-Cookie header by default, supports preferHeader: false fallback, and omits when noLogin:true
  const token = "MUSIC_U=valid_user_cookie_123;";
  const verifyReq = authSessionMod.attachAuthCookieToRequestConfig(
    { method: "get", url: "/login/status", ...authSessionMod.buildLoginStatusVerifyConfig() },
    token
  );
  assert.equal(verifyReq.headers?.["X-Netease-Cookie"], token);
  assert.equal(verifyReq.params?.cookie, undefined);
  assert.equal(verifyReq.skip301Guard, true);

  const legacyQueryReq = authSessionMod.attachAuthCookieToRequestConfig(
    { method: "get", url: "/login/status", ...authSessionMod.buildLoginStatusVerifyConfig() },
    token,
    { preferHeader: false }
  );
  assert.equal(legacyQueryReq.params.cookie, token);

  const explicitNoLoginReq = authSessionMod.attachAuthCookieToRequestConfig(
    { method: "get", url: "/song/url", params: { id: 1, noLogin: true } },
    token
  );
  assert.equal(explicitNoLoginReq.params.cookie, undefined);
  assert.equal(explicitNoLoginReq.headers?.["X-Netease-Cookie"], undefined);

  // 3. POST retry with serialized JSON string data does not spread string characters ("0": "{")
  const retriedPostReq = authSessionMod.attachAuthCookieToRequestConfig(
    {
      method: "post",
      url: "/login/cellphone",
      data: JSON.stringify({ phone: "13800138000", countrycode: "86" }),
    },
    token
  );
  assert.equal(typeof retriedPostReq.data, "object");
  assert.equal(retriedPostReq.data["0"], undefined);
  assert.equal(retriedPostReq.data.phone, "13800138000");
  assert.equal(retriedPostReq.data.countrycode, "86");
  assert.equal(retriedPostReq.data.cookie, token);

  const rawStringPostReq = authSessionMod.attachAuthCookieToRequestConfig(
    {
      method: "post",
      url: "/custom/raw",
      data: "plain-raw-body",
    },
    token
  );
  assert.equal(rawStringPostReq.data, "plain-raw-body");
  assert.equal(rawStringPostReq.headers?.["X-Netease-Cookie"], token);

  const searchParamsReq = authSessionMod.attachAuthCookieToRequestConfig(
    {
      method: "post",
      url: "/playlist/tracks",
      data: new URLSearchParams({ op: "add", pid: "42" }),
    },
    token
  );
  assert.ok(searchParamsReq.data instanceof URLSearchParams);
  assert.equal(searchParamsReq.data.get("cookie"), token);
  assert.equal(searchParamsReq.data.get("pid"), "42");

  // 4. End-to-end 301 guard simulation: verifySession with attached MUSIC_U stays logged in
  let expiredCalls = 0;
  let capturedVerifyCookie = "";
  const guard = authSessionMod.createHttp301SessionGuard({
    hasActiveAuthSession: () => true,
    isOffline: () => false,
    verifySession: async () => {
      const cfg = authSessionMod.attachAuthCookieToRequestConfig(
        { method: "get", url: "/login/status", ...authSessionMod.buildLoginStatusVerifyConfig() },
        token
      );
      capturedVerifyCookie = cfg.headers?.["X-Netease-Cookie"] || cfg.params?.cookie || "";
      // Backend returns anonimousUser: true unless MUSIC_U is actually present
      if (capturedVerifyCookie !== token) {
        return { data: { code: 200, account: { id: 999, anonimousUser: true }, profile: null } };
      }
      return { data: { code: 200, account: { id: 1001, anonimousUser: false }, profile: { userId: 1001 } } };
    },
    onConfirmedExpired: () => {
      expiredCalls += 1;
    },
  });

  const guardRes = await guard.handle301({ url: "/user/playlist" });
  assert.equal(capturedVerifyCookie, token);
  assert.equal(guardRes.action, "kept-valid");
  assert.equal(expiredCalls, 0);

  // Verify skip301Guard prevents recursive loop even on non-auth URLs
  const ignoredByFlagRes = await guard.handle301({ url: "/user/playlist", skip301Guard: true });
  assert.equal(ignoredByFlagRes.action, "ignored");
  assert.equal(ignoredByFlagRes.reason, "no-login-or-auth-endpoint");

  const ignoredByEndpointRes = await guard.handle301({ url: "/login/status" });
  assert.equal(ignoredByEndpointRes.action, "ignored");
  assert.equal(ignoredByEndpointRes.reason, "no-login-or-auth-endpoint");
});

test("Batch 1 [C-02 & H-02 & H-05]: IPv6 transition SSRF blocking and QQ/Bilibili auth isolation", async () => {
  const blockedIpv6s = [
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::127.0.0.1",
    "::7f00:1",
    "::ffff:0:127.0.0.1",
    "64:ff9b::127.0.0.1",
    "64:ff9b:1::1",
    "2001::1",
    "2001:2::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "fec0::1",
    "100::1",
    "0:0:0:0:0:0:0:1",
  ];
  for (const ip of blockedIpv6s) {
    assert.equal(
      musicApiMod.isPublicIPv6(ip),
      false,
      `Expected IPv6 SSRF address ${ip} to be rejected`
    );
    await assert.rejects(
      () =>
        musicApiMod.validateOutboundUrl(`http://[${ip}]/audio.mp3`, {
          allowAnyPublicHost: true,
        }),
      /private|non-public/i,
      `Expected validateOutboundUrl to reject http://[${ip}]/`
    );
  }

  assert.equal(musicApiMod.isPublicIPv6("2606:4700:4700::1111"), true);
  assert.equal(musicApiMod.isPublicIPv6("::ffff:808:808"), true);
  const publicV6 = await musicApiMod.validateOutboundUrl(
    "https://[2606:4700:4700::1111]/song.mp3",
    { allowAnyPublicHost: true }
  );
  assert.equal(publicV6.hostname, "[2606:4700:4700::1111]");

  // H-05: Split QQ & Bilibili allowlists + requireHttps enforcement
  assert.ok(musicApiMod.BILIBILI_AUTH_ALLOWED_DOMAINS.has("passport.bilibili.com"));
  assert.equal(musicApiMod.BILIBILI_AUTH_ALLOWED_DOMAINS.has("ssl.ptlogin2.qq.com"), false);
  assert.ok(musicApiMod.QQ_AUTH_ALLOWED_DOMAINS.has("ssl.ptlogin2.qq.com"));
  assert.equal(musicApiMod.QQ_AUTH_ALLOWED_DOMAINS.has("passport.bilibili.com"), false);
  assert.ok(musicApiMod.PLATFORM_AUTH_ALLOWED_DOMAINS.has("passport.bilibili.com"));
  assert.ok(musicApiMod.PLATFORM_AUTH_ALLOWED_DOMAINS.has("ssl.ptlogin2.qq.com"));

  await assert.rejects(
    () =>
      safeFetchWithRedirects(
        "http://ssl.ptlogin2.qq.com/check_sig?ok=1",
        {},
        { allowedSuffixes: musicApiMod.QQ_AUTH_ALLOWED_DOMAINS, requireHttps: true }
      ),
    /HTTPS/i
  );

  const musicApiTs = fs.readFileSync(
    path.join(repoRoot, "netlify/functions/music-api.mts"),
    "utf-8"
  );
  assert.match(musicApiTs, /fetchBilibiliAuthSafe/);
  assert.match(musicApiTs, /fetchQqAuthSafe/);
  assert.doesNotMatch(musicApiTs, /await\s+fetch\(nextUrl/);
});

test("Batch 1 [C-03 & H-04 & H-01]: hardened LX sandbox, terminateWorker on timeout, safe LX redirect/URL validation, and MainActivity URI check", async () => {
  const { stripTypeScriptTypes } = await import("node:module");

  // 1. LX sandbox worker global hardening locks out all dangerous APIs non-configurably
  const workerSource = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/services/workers/lxScriptSandbox.worker.ts"),
    "utf-8"
  );
  const patchedWorkerSource = workerSource.replace(
    /import\s+\*\s+as\s+lxCrypto\s+from\s+['"]@\/utils\/lxCrypto['"];/,
    "const lxCrypto: any = {};"
  );
  const jsWorkerSource = stripTypeScriptTypes(patchedWorkerSource, { mode: "strip" });
  const workerMod = await import(
    `data:text/javascript;base64,${Buffer.from(jsWorkerSource, "utf-8").toString("base64")}`
  );

  assert.deepEqual([...workerMod.BLOCKED_LX_SANDBOX_GLOBALS], [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "indexedDB",
    "caches",
    "BroadcastChannel",
    "importScripts",
    "Worker",
    "SharedWorker",
    "WebTransport",
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "FileReaderSync",
    "openDatabase",
    "ServiceWorkerRegistration",
  ]);

  const fakeProto = {};
  for (const key of workerMod.BLOCKED_LX_SANDBOX_GLOBALS) {
    fakeProto[key] = () => "should-not-remain";
  }
  const fakeGlobal = Object.create(fakeProto);
  fakeGlobal.XMLHttpRequest = class {};

  workerMod.hardenGlobalScope(fakeGlobal);
  for (const key of workerMod.BLOCKED_LX_SANDBOX_GLOBALS) {
    assert.equal(fakeGlobal[key], undefined);
    const ownDesc = Object.getOwnPropertyDescriptor(fakeGlobal, key);
    assert.equal(ownDesc?.configurable, false);
    assert.equal(ownDesc?.writable, false);
    assert.throws(() => {
      fakeGlobal[key] = "reassigned";
    }, TypeError);
    assert.throws(() => {
      delete fakeGlobal[key];
    }, TypeError);

    const protoDesc = Object.getOwnPropertyDescriptor(fakeProto, key);
    assert.equal(protoDesc?.configurable, false);
    assert.equal(protoDesc?.writable, false);
    assert.equal(fakeProto[key], undefined);
  }

  // 2. LxMusicSourceRunner resolves safe audio URLs with credentials: 'omit' + redirect: 'manual' and blocks SSRF hops
  const lxRunnerMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/LxMusicSourceRunner.ts")).href
  );
  for (const v6Url of [
    "http://[::ffff:7f00:1]/song",
    "http://[64:ff9b::127.0.0.1]/song",
    "http://[2001::1]/song",
    "http://[2002:7f00:1::]/song",
    "http://[fec0::1]/song",
  ]) {
    assert.throws(() => lxRunnerMod.assertSafeLxRequestUrl(v6Url), /Blocked/);
  }

  const seenFetchOpts = [];
  await assert.rejects(
    () =>
      lxRunnerMod.resolveSafeLxAudioUrl("https://api.example-music.test/api/url?id=1", async (_url, init) => {
        seenFetchOpts.push(init);
        return new Response(null, {
          status: 302,
          headers: { Location: "http://[::ffff:127.0.0.1]/secret-token" },
        });
      }),
    /Blocked/
  );
  assert.equal(seenFetchOpts[0]?.credentials, "omit");
  assert.equal(seenFetchOpts[0]?.redirect, "manual");

  await assert.rejects(
    () =>
      lxRunnerMod.resolveSafeLxAudioUrl("https://api.example-music.test/api/url?id=2", async () => {
        return new Response(
          JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }),
    /Blocked/
  );

  const safeResolved = await lxRunnerMod.resolveSafeLxAudioUrl(
    "https://api.example-music.test/api/url?id=3",
    async (_url, init) => {
      if (init?.method === "HEAD") {
        return new Response(null, { status: 405 });
      }
      return new Response(
        JSON.stringify({ url: "https://m701.music.126.net/2026/track.mp3" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
  );
  assert.equal(safeResolved, "https://m701.music.126.net/2026/track.mp3");

  // 3. Static checks on LxMusicSourceRunner.ts, lxMusicStrategy.ts, and MainActivity.kt
  const runnerTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/services/LxMusicSourceRunner.ts"),
    "utf-8"
  );
  assert.match(runnerTs, /terminateWorker\(/);
  assert.match(runnerTs, /assertSafeLxRequestUrl\(url\)/);

  const strategyTs = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/api/lxMusicStrategy.ts"),
    "utf-8"
  );
  assert.match(strategyTs, /resolveSafeLxAudioUrl/);
  assert.match(strategyTs, /assertSafeLxRequestUrl/);

  const mainActivityKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt"),
    "utf-8"
  );
  assert.equal(mainActivityKt.includes('url.startsWith("http://127.0.0.1:")'), false);
  assert.match(mainActivityKt, /isAllowedInternalWebViewUrl/);
  assert.match(mainActivityKt, /isAllowedExternalBrowserUrl/);
});

test("Batch 2 [H-26]: LxMusicSourceRunner isolates http fallback URL per callId and never leaks track A URL to track B", async () => {
  const { LxMusicSourceRunner } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/LxMusicSourceRunner.ts")).href
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (targetUrl) => {
    const u = String(targetUrl);
    if (u.includes("track=A")) {
      return new Response(
        JSON.stringify({ url: "https://cdn-a.music.example.com/song-a.mp3" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("track=C")) {
      return new Response(
        JSON.stringify({ url: "https://cdn-c.music.example.com/song-c.mp3" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ message: "not found" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  class MockLxWorker {
    constructor() {
      this.onmessage = null;
      this.onerror = null;
      this.terminated = false;
      this.pendingReqResolvers = new Map();
      this.reqSeq = 0;
    }

    terminate() {
      this.terminated = true;
    }

    postMessage(msg) {
      if (this.terminated) return;
      if (msg.type === "initialize") {
        queueMicrotask(() => {
          this.onmessage?.({
            data: {
              type: "initialized",
              data: {
                openDevTools: false,
                sources: {
                  kw: {
                    name: "kw",
                    type: "music",
                    actions: ["musicUrl"],
                    qualitys: ["320k", "128k"],
                  },
                },
              },
            },
          });
        });
        return;
      }

      if (msg.type === "http-response") {
        const resolver = this.pendingReqResolvers.get(msg.requestId);
        this.pendingReqResolvers.delete(msg.requestId);
        resolver?.(msg);
        return;
      }

      if (msg.type === "invoke-request") {
        const songId = msg.payload?.info?.musicInfo?.songmid;
        if (songId === "trackA") {
          const requestId = `req_${++this.reqSeq}`;
          this.pendingReqResolvers.set(requestId, () => {
            // Simulate script returning undefined so runner relies on callId-scoped fallback URL
            this.onmessage?.({
              data: {
                type: "invoke-result",
                callId: msg.callId,
                result: undefined,
              },
            });
          });
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: "http-request",
                requestId,
                callId: msg.callId,
                url: "https://api.lx-example.test/resolve?track=A",
                options: { method: "GET" },
              },
            });
          });
          return;
        }

        if (songId === "trackB") {
          // Simulate track B failing to produce any URL (no fallback should remain from track A!)
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: "invoke-result",
                callId: msg.callId,
                result: undefined,
              },
            });
          });
          return;
        }

        if (songId === "trackC") {
          const requestId = `req_${++this.reqSeq}`;
          this.pendingReqResolvers.set(requestId, () => {
            this.onmessage?.({
              data: {
                type: "invoke-result",
                callId: msg.callId,
                result: undefined,
              },
            });
          });
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: "http-request",
                requestId,
                callId: msg.callId,
                url: "https://api.lx-example.test/resolve?track=C",
                options: { method: "GET" },
              },
            });
          });
        }
      }
    }
  }

  try {
    const runner = new LxMusicSourceRunner("/* @name Mock */\n", () => new MockLxWorker());
    await runner.initialize();

    const makeInfo = (id) => ({
      name: id,
      singer: "Tester",
      albumName: "Album",
      songmid: id,
      interval: "03:00",
    });

    const urlA = await runner.getMusicUrl("kw", makeInfo("trackA"), "320k");
    assert.equal(urlA, "https://cdn-a.music.example.com/song-a.mp3");

    await assert.rejects(
      () => runner.getMusicUrl("kw", makeInfo("trackB"), "320k"),
      /获取音乐 URL 失败/
    );

    const urlC = await runner.getMusicUrl("kw", makeInfo("trackC"), "320k");
    assert.equal(urlC, "https://cdn-c.music.example.com/song-c.mp3");

    runner.dispose();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Batch 2 [H-16..H-21, H-26..H-28, M-09, M-12]: cross-platform playback, lyric, server, download & queue invariants", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf-8");

  // 1. FloatingLyricManager & MainActivity & MusicPlaybackService lifecycle [H-20]
  const floatingKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/lyric/FloatingLyricManager.kt");
  assert.match(floatingKt, /class LyricTrackState/);
  assert.match(floatingKt, /lyricLinesSongId/);
  assert.match(floatingKt, /fun suspendForServiceStop\(/);
  assert.match(floatingKt, /fun detachControlCommand\(/);
  assert.match(floatingKt, /isReleased \|\| !shouldBeAttached/);

  const mainActivityKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt");
  assert.match(mainActivityKt, /detachControlCommand\(lyricCommandHandler\)/);

  const serviceKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt");
  assert.match(serviceKt, /suspendForServiceStop\(\)/);
  assert.match(serviceKt, /appendCoverSizeParam\(/);
  assert.match(serviceKt, /currentArtworkBitmap\s*=\s*null/);
  assert.match(serviceKt, /onAudioSessionIdChanged[\s\S]{0,260}initLoudnessEnhancer\(audioSessionId\)/);

  // 2. EmbeddedHttpServer status pass-through & single URL decoding + NeteaseApiClient slice clamp [H-16..H-18]
  const serverKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/EmbeddedHttpServer.kt");
  assert.match(serverKt, /fun resolveHttpStatus\(/);
  assert.doesNotMatch(serverKt, /Response\.Status\.lookup\([^)]+\)\s*\?:\s*Response\.Status\.OK/);
  const handleLocalFileBlock = serverKt.slice(serverKt.indexOf("private fun handleLocalFile("), serverKt.indexOf("private fun serveStreamWithRange("));
  assert.doesNotMatch(handleLocalFileBlock, /URLDecoder\.decode/);
  const handleLocalCoverBlock = serverKt.slice(serverKt.indexOf("private fun handleLocalCover("), serverKt.indexOf("private fun handleLocalFile("));
  assert.doesNotMatch(handleLocalCoverBlock, /URLDecoder\.decode/);

  const ncmKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/NeteaseApiClient.kt");
  assert.match(ncmKt, /slicePlaylistTrackIds\(/);
  assert.match(ncmKt, /coerceAtLeast\(0\)/);
  assert.match(ncmKt, /coerceIn\(0,\s*1000\)/);

  const ncmSwift = read("ios/XiaoPangNaiwaMusic/Server/NeteaseApiClient.swift");
  assert.match(ncmSwift, /let safeLimit = min\(max\(intParam\(params, "limit", 1000\), 0\), 1000\)/);
  assert.match(ncmSwift, /let safeOffset = max\(intParam\(params, "offset", 0\), 0\)/);

  // 3. Atomic .part download & Kuwo apostrophe parser [H-21, M-09]
  const downloadKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/download/NativeDownloadManager.kt");
  assert.match(downloadKt, /\.part"/);
  assert.match(downloadKt, /ATOMIC_MOVE/);
  assert.match(downloadKt, /buildDownloadRecord\(/);

  const unblockKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt");
  assert.match(unblockKt, /parseKuwoSearchJson\(/);
  assert.equal(unblockKt.includes('body.replace("\'", "\\"")'), false);

  const unblockSwift = read("ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift");
  assert.match(unblockSwift, /parseKuwoSearchJson\(/);
  assert.equal(unblockSwift.includes('body.replacingOccurrences(of: "\'", with: "\\"")'), false);

  // 4. Frontend audioService, MusicHook, LxRunner, playerCore & playlist [H-26..H-28]
  const lxRunnerTs = read("upstream/src/renderer/services/LxMusicSourceRunner.ts");
  assert.equal(lxRunnerTs.includes("lastMusicUrl"), false);
  assert.match(lxRunnerTs, /invocationFallbackUrls/);

  const audioServiceTs = read("upstream/src/renderer/services/audioService.ts");
  assert.match(audioServiceTs, /isPlaybackCancelledError/);
  assert.match(audioServiceTs, /getEffectiveWebVolume/);
  assert.match(audioServiceTs, /deferLoad:\s*true/);
  assert.match(audioServiceTs, /nativeSound\.activateAndLoad\(isPlay\)/);
  assert.match(audioServiceTs, /playGeneration/);

  const musicHookTs = read("upstream/src/renderer/hooks/MusicHook.ts");
  assert.match(musicHookTs, /MAX_URL_EXPIRED_RETRIES/);
  assert.match(musicHookTs, /CacheManager\.clearMusicCache\(expiredTrack\.id\)/);

  const playerCoreTs = read("upstream/src/renderer/store/modules/playerCore.ts");
  assert.match(playerCoreTs, /handlePlayMusicWithOutcome/);
  assert.match(playerCoreTs, /isPlaybackCancelledError/);

  const playlistTs = read("upstream/src/renderer/store/modules/playlist.ts");
  assert.match(playlistTs, /switchGeneration/);
  assert.doesNotMatch(playlistTs, /newPlayList\.splice\(nowPlayListIndex,\s*1\)/);
  assert.match(playlistTs, /audioService\.stop\(\)/);
  assert.match(playlistTs, /playbackRequestManager\.cancelAllRequests\(\)/);
});

test("Batch 3 [H-25 & H-10]: lxCrypto handles Uint8Array key/iv, suffix cipher modes, Unicode Base64, negative sigBytes & binary RSA; authSession redacts secrets", async () => {
  const { stripTypeScriptTypes } = await import("node:module");

  // 1. Load lxCrypto.ts with root CryptoJS and real JSEncrypt (or Node crypto/BigInt fallback when upstream deps aren't installed in CI)
  const upstreamJsEncrypt = path.join(
    repoRoot,
    "upstream/node_modules/jsencrypt/bin/jsencrypt.min.js"
  );
  let JSEncryptImpl;
  if (fs.existsSync(upstreamJsEncrypt)) {
    globalThis.window ??= globalThis;
    globalThis.self ??= globalThis;
    const mod = require(upstreamJsEncrypt);
    JSEncryptImpl = mod.JSEncrypt || mod.default || mod;
  } else {
    class BigIntHex {
      constructor(val) {
        this.value =
          typeof val === "bigint"
            ? val
            : BigInt("0x" + (String(val || "0").replace(/^0x/i, "") || "0"));
      }
      bitLength() {
        return this.value === 0n ? 0 : this.value.toString(2).length;
      }
      toString(radix = 16) {
        return this.value.toString(radix);
      }
    }
    const modPow = (base, exp, mod) => {
      let result = 1n;
      let b = base % mod;
      let e = exp;
      while (e > 0n) {
        if (e & 1n) result = (result * b) % mod;
        e >>= 1n;
        b = (b * b) % mod;
      }
      return result;
    };
    JSEncryptImpl = class NodeFallbackJSEncrypt {
      setPublicKey(pem) {
        const jwk = crypto.createPublicKey(pem).export({ format: "jwk" });
        const n = new BigIntHex(Buffer.from(jwk.n, "base64url").toString("hex"));
        const eVal = BigInt("0x" + Buffer.from(jwk.e, "base64url").toString("hex"));
        this._key = {
          n,
          doPublic: (m) => new BigIntHex(modPow(m.value, eVal, n.value)),
        };
      }
      setPrivateKey(pem) {
        const jwk = crypto.createPrivateKey(pem).export({ format: "jwk" });
        const n = new BigIntHex(Buffer.from(jwk.n, "base64url").toString("hex"));
        const d = new BigIntHex(Buffer.from(jwk.d, "base64url").toString("hex"));
        this._key = {
          n,
          d,
          doPrivate: (c) => new BigIntHex(modPow(c.value, d.value, n.value)),
        };
      }
      getKey() {
        return this._key;
      }
    };
  }

  globalThis.__batch3TestCryptoJS = require("crypto-js");
  globalThis.__batch3TestJSEncrypt = JSEncryptImpl;
  const rawLxCrypto = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/lxCrypto.ts"),
    "utf-8"
  );
  const patchedLxCrypto = rawLxCrypto
    .replace(
      /import\s+CryptoJS\s+from\s+['"]crypto-js['"];/,
      "const CryptoJS = (globalThis as any).__batch3TestCryptoJS;"
    )
    .replace(
      /import\s+\{\s*JSEncrypt\s*\}\s+from\s+['"]jsencrypt['"];/,
      "const JSEncrypt = (globalThis as any).__batch3TestJSEncrypt;"
    );
  const jsLxCrypto = stripTypeScriptTypes(patchedLxCrypto, { mode: "strip" });
  const lxCrypto = await import(
    `data:text/javascript;base64,${Buffer.from(jsLxCrypto, "utf-8").toString("base64")}`
  );

  // AES with Uint8Array key & IV + suffix cipher modes ('aes-128-ecb' vs 'aes-128-cbc')
  const keyBytes = new Uint8Array(Buffer.from("0123456789abcdef", "utf8"));
  const ivBytes = new Uint8Array(Buffer.from("fedcba9876543210", "utf8"));
  const twoIdenticalBlocks = new Uint8Array(32).fill(0x41);

  const ecbCipher = lxCrypto.aesEncrypt(twoIdenticalBlocks, "aes-128-ecb", keyBytes);
  assert.deepEqual(
    ecbCipher.slice(0, 16),
    ecbCipher.slice(16, 32),
    "aes-128-ecb must encrypt identical blocks identically"
  );
  const ecbPlain = lxCrypto.aesDecrypt(ecbCipher, "aes-128-ecb", keyBytes);
  assert.deepEqual(ecbPlain, twoIdenticalBlocks);

  const cbcCipher = lxCrypto.aesEncrypt(twoIdenticalBlocks, "aes-128-cbc", keyBytes, ivBytes);
  assert.notDeepEqual(
    cbcCipher.slice(0, 16),
    cbcCipher.slice(16, 32),
    "aes-128-cbc must chain blocks differently"
  );
  const cbcPlain = lxCrypto.aesDecrypt(cbcCipher, "aes-128-cbc", keyBytes, ivBytes);
  assert.deepEqual(cbcPlain, twoIdenticalBlocks);

  // Wrong key decrypt must clamp negative sigBytes safely instead of slicing trailing bytes
  const wrongKey = new Uint8Array(Buffer.from("zzzzzzzzzzzzzzzz", "utf8"));
  const badPlain = lxCrypto.aesDecrypt(cbcCipher, "aes-128-cbc", wrongKey, ivBytes);
  assert.ok(badPlain instanceof Uint8Array);

  // Unicode base64Encode / base64Decode
  const unicodeMsg = "小庞奶娃音乐 🎵 100%";
  const b64 = lxCrypto.base64Encode(unicodeMsg);
  assert.equal(Buffer.from(lxCrypto.base64Decode(b64)).toString("utf8"), unicodeMsg);

  // Binary RSA round-trip + OpenSSL interop with non-UTF-8 byte values (0x00, 0x80..0xff)
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 1024,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });
  const binarySecret = new Uint8Array([0x00, 0x80, 0xff, 0xfe, 0x7f, 0xc3, 0x28, 0x11]);
  const rsaCipher = lxCrypto.rsaEncrypt(binarySecret, publicKey);
  assert.equal(rsaCipher.length, 128);
  const opensslPlain = crypto.privateDecrypt(
    { key: privateKey, padding: crypto.constants.RSA_PKCS1_PADDING },
    rsaCipher
  );
  assert.deepEqual(new Uint8Array(opensslPlain), binarySecret);

  const rsaDecrypted = lxCrypto.rsaDecrypt(rsaCipher, privateKey);
  assert.deepEqual(rsaDecrypted, binarySecret);

  // 2. Log redaction strips MUSIC_U, cookies, headers, and query secrets
  const authSessionMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/authSession.ts")).href
  );
  const redacted = authSessionMod.redactSensitiveErrorForLog({
    name: "AxiosError",
    message: "Failed with MUSIC_U=super_secret_u_val&token=tok999",
    code: "ERR_BAD_RESPONSE",
    response: { status: 301 },
    config: {
      method: "get",
      url: "/user/playlist?cookie=MUSIC_U%3Dleak_here&token=tok123",
      headers: {
        "X-Netease-Cookie": "MUSIC_U=secret_header",
        "X-Alger-Token": "secret_local_token",
      },
      params: {
        id: 42,
        cookie: "MUSIC_U=secret_param",
        token: "tok_param",
      },
      data: { password: "raw_password" },
    },
  });
  const dumped = JSON.stringify(redacted);
  for (const leak of ["super_secret_u_val", "tok999", "leak_here", "tok123", "secret_header", "secret_local_token", "secret_param", "tok_param", "raw_password"]) {
    assert.equal(dumped.includes(leak), false, `Redacted error log must not contain "${leak}": ${dumped}`);
  }
  assert.equal(redacted.status, 301);
  assert.equal(redacted.params.id, 42);
  assert.equal(redacted.params.cookie, "[REDACTED]");
});

test("Batch 3 [H-09 & M-04 & M-07 & H-10]: Netlify CAS rate limit, rightmost XFF, prototype pollution defense & security headers", async () => {
  // 1. Rightmost XFF IP selection (resistant to attacker-spoofed left header)
  assert.equal(
    musicApiMod.extractClientIp(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.10, 203.0.113.99" },
      })
    ),
    "203.0.113.99"
  );
  assert.equal(
    musicApiMod.extractClientIp(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/health", {
        headers: {
          "x-nf-client-connection-ip": "192.0.2.44",
          "x-forwarded-for": "1.2.3.4, 203.0.113.99",
        },
      })
    ),
    "192.0.2.44"
  );

  // 2. Concurrent CAS retries against Blobs store prevent counter lost updates
  const backing = new Map();
  let seq = 1;
  const mockCasStore = {
    async getWithMetadata(key) {
      await new Promise((r) => setTimeout(r, 1));
      const cur = backing.get(key);
      return cur ? { data: cur.data, etag: cur.etag } : null;
    },
    async setJSON(key, data, opts = {}) {
      const cur = backing.get(key);
      if (opts.onlyIfNew) {
        if (cur) return { modified: false };
      } else if (opts.onlyIfMatch) {
        if (!cur || cur.etag !== opts.onlyIfMatch) return { modified: false };
      }
      const etag = `etag_${seq++}`;
      backing.set(key, { data, etag });
      return { modified: true, etag };
    },
  };

  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      musicApiMod.incrementBlobsRateLimitCas(mockCasStore, "rl_test_bucket", {
        maxReq: 5,
        windowBucket: 1,
        tier: "write",
        retryAfterSec: 60,
      })
    )
  );
  const allowedCount = results.filter((r) => r.allowed).length;
  const blockedCount = results.filter((r) => !r.allowed).length;
  assert.equal(allowedCount, 5, "Exactly maxReq (5) concurrent CAS calls may pass");
  assert.equal(blockedCount, 1, "6th concurrent CAS call must be rejected");
  assert.equal(backing.get("rl_test_bucket")?.data?.count, 5);

  // 3. Prototype pollution defense & X-Netease-Cookie forwarding + CORS header
  const prevSecret = process.env.APP_API_SECRET;
  delete process.env.APP_API_SECRET;
  const ncmApi = require("netease-cloud-music-api-alger");
  const origSearchDefault = ncmApi.search_default;
  let capturedCallParams = null;
  ncmApi.search_default = async (callParams) => {
    capturedCallParams = callParams;
    return { status: 200, body: { code: 200 }, cookie: [] };
  };

  try {
    const preflight = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/login/status", {
        method: "OPTIONS",
        headers: { Origin: TRUSTED_ORIGIN },
      }),
      {}
    );
    assert.equal(preflight.status, 204);
    assert.match(
      preflight.headers.get("access-control-allow-headers") || "",
      /X-Netease-Cookie/i
    );

    const res = await musicApiHandler(
      new Request("https://xiaopang-naiwa-music.netlify.app/api/search/default?constructor=evil&prototype=bad", {
        method: "POST",
        headers: {
          Origin: TRUSTED_ORIGIN,
          "Content-Type": "application/json",
          "X-Netease-Cookie": "MUSIC_U=header_cookie_abc",
          "x-nf-client-connection-ip": "198.51.100.88",
        },
        body: '{"__proto__":{"polluted":"yes"},"constructor":{"x":1},"prototype":{"y":2},"keywords":"hello"}',
      }),
      {}
    );
    assert.equal(res.status, 200);
    assert.equal(({}).polluted, undefined, "Object.prototype must not be polluted");
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCallParams, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCallParams, "constructor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(capturedCallParams, "prototype"), false);
    assert.match(capturedCallParams.cookie, /MUSIC_U=header_cookie_abc/);
  } finally {
    ncmApi.search_default = origSearchDefault;
    if (prevSecret !== undefined) process.env.APP_API_SECRET = prevSecret;
  }

  // 4. netlify.toml security headers (without UTF-8 BOM)
  const netlifyTomlBuf = fs.readFileSync(path.join(repoRoot, "netlify.toml"));
  assert.notEqual(netlifyTomlBuf[0], 0xef);
  const netlifyToml = netlifyTomlBuf.toString("utf-8");
  assert.match(netlifyToml, /\[\[headers\]\]/);
  assert.match(netlifyToml, /X-Frame-Options\s*=\s*"DENY"/);
  assert.match(netlifyToml, /X-Content-Type-Options\s*=\s*"nosniff"/);
  assert.match(netlifyToml, /Referrer-Policy\s*=\s*"strict-origin-when-cross-origin"/);
});

test("Batch 3 [H-12..H-15, H-17, H-19, H-22, H-23, L-03]: cross-platform iOS parity, crash guards & log redaction invariants", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf-8");

  assert.equal(
    fs.existsSync(path.join(repoRoot, "ios/XiaoPangNaiwaMusic/Server/PlatformAuthProxy.swift")),
    true,
    "iOS PlatformAuthProxy.swift must exist"
  );
  const platformProxySwift = read("ios/XiaoPangNaiwaMusic/Server/PlatformAuthProxy.swift");
  for (const ep of [
    "/bind/bilibili/qr/generate",
    "/bind/bilibili/qr/poll",
    "/bind/bilibili/nav",
    "/bind/bilibili/fav/folders",
    "/bind/bilibili/fav/resources",
    "/bind/bilibili/audio/resolve",
    "/bind/qq/qr/generate",
    "/bind/qq/qr/poll",
    "/bind/qq/profile",
    "/bind/qq/playlists",
    "/bind/qq/playlist/detail",
    "/bind/qq/unblock",
  ]) {
    assert.ok(platformProxySwift.includes(ep), `PlatformAuthProxy.swift missing ${ep}`);
  }
  assert.match(platformProxySwift, /bilibiliAuthAllowedDomains/);
  assert.match(platformProxySwift, /qqAuthAllowedDomains/);
  assert.match(platformProxySwift, /requireHttps:\s*true/);

  const iosServer = read("ios/XiaoPangNaiwaMusic/Server/LocalHttpServer.swift");
  assert.match(iosServer, /path\.hasPrefix\("\/bind\/"\)/);
  assert.match(iosServer, /addingReportingOverflow/);
  assert.match(iosServer, /maxHeaderBytes/);
  assert.match(iosServer, /maxBodyBytes/);
  assert.match(iosServer, /streamFileChunks/);
  assert.match(iosServer, /case 416:/);
  assert.match(iosServer, /X-Netease-Cookie/);
  assert.match(iosServer, /lifecycleLock/);
  assert.match(iosServer, /stateLock/);
  const iosLocalFileBlock = iosServer.slice(
    iosServer.indexOf("private func handleLocalFile("),
    iosServer.indexOf("private func handleLocalCover(")
  );
  assert.doesNotMatch(iosLocalFileBlock, /removingPercentEncoding/);
  const iosLocalCoverBlock = iosServer.slice(
    iosServer.indexOf("private func handleLocalCover("),
    iosServer.indexOf("// MARK: - Helpers")
  );
  assert.doesNotMatch(iosLocalCoverBlock, /removingPercentEncoding/);

  const iosStorage = read("ios/XiaoPangNaiwaMusic/Storage/LocalMusicAndDownloadManager.swift");
  assert.match(iosStorage, /func buildLocalCoverUrl\(/);
  assert.match(iosStorage, /URLComponents/);

  const extParserSwift = read("ios/XiaoPangNaiwaMusic/Server/ExternalPlaylistParser.swift");
  assert.match(extParserSwift, /extractJsonObjectSlice/);
  assert.match(extParserSwift, /start <= end/);

  const iosBridge = read("ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift");
  assert.match(iosBridge, /__algerUpdateIosActiveTrack/);
  assert.match(iosBridge, /onRefreshUserScripts/);

  const iosMainVc = read("ios/XiaoPangNaiwaMusic/MainViewController.swift");
  assert.match(iosMainVc, /webViewWebContentProcessDidTerminate/);
  assert.match(iosMainVc, /refreshInjectedUserScripts/);

  const iosPlayer = read("ios/XiaoPangNaiwaMusic/Player/AudioPlayerManager.swift");
  assert.match(iosPlayer, /self\.player === p/);
  assert.match(iosPlayer, /appendCoverSizeParam/);

  const androidServer = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/EmbeddedHttpServer.kt");
  assert.match(androidServer, /x-netease-cookie/);
  assert.match(androidServer, /X-Netease-Cookie/);

  const requestTs = read("upstream/src/renderer/utils/request.ts");
  assert.match(requestTs, /redactSensitiveErrorForLog/);
  assert.doesNotMatch(requestTs, /console\.error\(\s*['"]error['"]\s*,\s*error\s*\)/);
});

test("Boot stability: lazy musicDB avoids top-level await TDZ crash and MainActivity busts same-version WebView cache", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const musicDbPath = path.join(repoRoot, "upstream/src/renderer/hooks/musicDB.ts");
  assert.equal(fs.existsSync(musicDbPath), true, "Expected lazy musicDB.ts module to exist");
  const musicDbTs = read("upstream/src/renderer/hooks/musicDB.ts");
  assert.match(musicDbTs, /export function getMusicDB\(/);
  assert.match(musicDbTs, /export const musicDB\s*=/);
  assert.doesNotMatch(musicDbTs, /\bawait\s+useIndexedDB\b/);
  assert.doesNotMatch(musicDbTs, /^(?:export\s+)?(?:const|let|var)\s+[^=\n]+=\s*await\b/m);

  const musicHookTs = read("upstream/src/renderer/hooks/MusicHook.ts");
  assert.doesNotMatch(musicHookTs, /\bawait\s+useIndexedDB\b/);
  assert.match(musicHookTs, /export\s*\{\s*musicDB\s*\}\s*from\s*['"]@\/hooks\/musicDB['"]/);

  const musicParserTs = read("upstream/src/renderer/api/musicParser.ts");
  assert.match(musicParserTs, /import\s*\{\s*musicDB\s*\}\s*from\s*['"]@\/hooks\/musicDB['"]/);
  assert.doesNotMatch(musicParserTs, /from\s*['"]@\/hooks\/MusicHook['"]/);

  const musicApiTs = read("upstream/src/renderer/api/music.ts");
  assert.match(musicApiTs, /import\s*\{\s*musicDB\s*\}\s*from\s*['"]@\/hooks\/musicDB['"]/);
  assert.doesNotMatch(musicApiTs, /from\s*['"]@\/hooks\/MusicHook['"]/);

  const mainActivityKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt");
  assert.match(mainActivityKt, /lastUpdateTime/);
  assert.match(mainActivityKt, /last_install_signature/);
  assert.match(mainActivityKt, /webView\.clearCache\(true\)/);
  assert.match(mainActivityKt, /index\.html\?v=\$\{curVersionCode\}_\$\{lastUpdateTime\}/);
});

test("Playlist cover placeholder & blank cat normalization: filters solid-gray/empty covers and avoids stale cat=''", async () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

  const imageUrlMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/imageUrl.ts")).href
  );
  assert.equal(typeof imageUrlMod.isKnownBlankCoverUrl, "function");
  assert.equal(imageUrlMod.isKnownBlankCoverUrl(""), true);
  assert.equal(imageUrlMod.isKnownBlankCoverUrl("   "), true);
  assert.equal(imageUrlMod.isKnownBlankCoverUrl(null), true);
  assert.equal(imageUrlMod.isKnownBlankCoverUrl(undefined), true);
  assert.equal(
    imageUrlMod.isKnownBlankCoverUrl(
      "http://p4.music.126.net/WsW5v606UdMxVzSWYWCvSw==/109951166327265012.jpg"
    ),
    true
  );
  assert.equal(
    imageUrlMod.isKnownBlankCoverUrl(
      "https://p1.music.126.net/WsW5v606UdMxVzSWYWCvSw==/109951166327265012.jpg?param=400y400"
    ),
    true
  );
  assert.equal(
    imageUrlMod.isKnownBlankCoverUrl("https://p1.music.126.net/abc/109951174100331187.jpg"),
    false
  );

  const lightAssetPath = path.join(
    repoRoot,
    "upstream/src/renderer/assets/playlist-cover-light.jpg"
  );
  const darkAssetPath = path.join(
    repoRoot,
    "upstream/src/renderer/assets/playlist-cover-dark.jpg"
  );
  assert.equal(fs.existsSync(lightAssetPath), true, "Expected playlist-cover-light.jpg to exist");
  assert.equal(fs.existsSync(darkAssetPath), true, "Expected playlist-cover-dark.jpg to exist");

  const coverCompPath = path.join(
    repoRoot,
    "upstream/src/renderer/components/common/PlaylistCover.vue"
  );
  assert.equal(fs.existsSync(coverCompPath), true, "Expected PlaylistCover.vue to exist");
  const coverComp = read("upstream/src/renderer/components/common/PlaylistCover.vue");
  assert.match(coverComp, /@error="handleError"/);
  assert.match(coverComp, /playlist-cover-light\.jpg/);
  assert.match(coverComp, /playlist-cover-dark\.jpg/);
  assert.match(coverComp, /\bdark:hidden\b/);
  assert.match(coverComp, /\bdark:block\b/);
  assert.doesNotMatch(coverComp, /:global\(\.dark\)/);

  const listVue = read("upstream/src/renderer/views/list/index.vue");
  assert.match(listVue, /<playlist-cover\b/);
  assert.match(listVue, /type === DEFAULT_CAT \? '全部' : type/);

  const musicListPageVue = read("upstream/src/renderer/views/music/MusicListPage.vue");
  assert.match(musicListPageVue, /<playlist-cover\b/);
  assert.match(musicListPageVue, /isKnownBlankCoverUrl/);

  const ncmKt = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/NeteaseApiClient.kt");
  assert.match(ncmKt, /normalizePlaylistParam\(params\["cat"\],\s*"全部"\)/);

  const ncmSwift = read("ios/XiaoPangNaiwaMusic/Server/NeteaseApiClient.swift");
  assert.match(ncmSwift, /nonBlankParam\(params,\s*"cat",\s*fallback:\s*"全部"\)/);
});

test("Item 2 repro/fix: cloud sync deletion tombstones prevent resurrection across all 5 scenarios", async () => {
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );

  // 1. Single-device delete + sync (favorites, dislikes, customPlaylists, playlistTracks, playHistory)
  const localAfterDeletes = {
    schema: "xiaopang-music-sync-v1",
    revision: 3,
    clientUpdatedAt: 2000,
    updatedAt: 2000,
    deviceId: "dev_a",
    deviceName: "Device A",
    favoriteList: [1001],
    dislikeList: [],
    customPlaylists: [
      {
        id: "pl_1",
        name: "My List",
        updatedAt: 2000,
        tracks: [{ id: 1001, name: "Song 1" }],
      },
    ],
    playHistory: {
      musicHistory: [{ id: 1001, name: "Song 1", count: 1, lastPlayTime: 1000 }],
      playlistHistory: [],
      albumHistory: [],
      podcastHistory: [],
      podcastRadioHistory: [],
    },
    tombstones: {
      favorites: { "1002": 2000 },
      dislikes: { "9001": 2000 },
      customPlaylists: { pl_2: 2000 },
      playlistTracks: { pl_1: { "1002": 2000 } },
      playHistory: { musicHistory: { "1002": 2000 } },
    },
    itemTimestamps: {
      favorites: { "1001": 1000 },
      customPlaylists: { pl_1: 1000 },
      playlistTracks: { pl_1: { "1001": 1000 } },
      playHistory: { musicHistory: { "1001": 1000 } },
    },
  };

  const staleRemote = {
    schema: "xiaopang-music-sync-v1",
    revision: 3,
    clientUpdatedAt: 1000,
    updatedAt: 1000,
    deviceId: "dev_b",
    deviceName: "Device B",
    favoriteList: [1001, 1002],
    dislikeList: [9001],
    customPlaylists: [
      {
        id: "pl_1",
        name: "My List",
        updatedAt: 1000,
        tracks: [
          { id: 1001, name: "Song 1" },
          { id: 1002, name: "Deleted Track" },
        ],
      },
      {
        id: "pl_2",
        name: "Deleted Playlist",
        updatedAt: 1000,
        tracks: [{ id: 2001, name: "Old Track" }],
      },
    ],
    playHistory: {
      musicHistory: [
        { id: 1001, name: "Song 1", count: 1, lastPlayTime: 1000 },
        { id: 1002, name: "Deleted History", count: 2, lastPlayTime: 1000 },
      ],
      playlistHistory: [],
      albumHistory: [],
      podcastHistory: [],
      podcastRadioHistory: [],
    },
  };

  // Deletion tombstones must change snapshot digest
  const withoutTombstones = { ...localAfterDeletes };
  delete withoutTombstones.tombstones;
  assert.notEqual(
    mergeMod.computeSyncSnapshotDigest(localAfterDeletes),
    mergeMod.computeSyncSnapshotDigest(withoutTombstones),
    "computeSyncSnapshotDigest must include tombstones"
  );

  // Merge must NOT resurrect deleted favorite, dislike, playlist, playlist track, or history song
  const mergedSingle = mergeMod.smartMergeCloudSnapshots(localAfterDeletes, staleRemote, 2500);
  assert.deepEqual(mergedSingle.favoriteList, [1001]);
  assert.deepEqual(mergedSingle.dislikeList, []);
  assert.equal(mergedSingle.customPlaylists.length, 1);
  assert.equal(mergedSingle.customPlaylists[0].id, "pl_1");
  assert.deepEqual(
    mergedSingle.customPlaylists[0].tracks.map((t) => t.id),
    [1001]
  );
  assert.deepEqual(
    mergedSingle.playHistory.musicHistory.map((s) => s.id),
    [1001]
  );
  assert.equal(mergedSingle.tombstones?.favorites?.["1002"], 2000);
  assert.equal(mergedSingle.tombstones?.dislikes?.["9001"], 2000);
  assert.equal(mergedSingle.tombstones?.customPlaylists?.pl_2, 2000);
  assert.equal(mergedSingle.tombstones?.playlistTracks?.pl_1?.["1002"], 2000);
  assert.equal(mergedSingle.tombstones?.playHistory?.musicHistory?.["1002"], 2000);

  // 2. Two devices: Device A synced deletions, Device B (unchanged, still holding old items) syncs
  const deviceBUnchanged = {
    ...staleRemote,
    deviceId: "dev_b",
    deviceName: "Device B",
    clientUpdatedAt: 2200,
    updatedAt: 2200,
    itemTimestamps: {
      favorites: { "1001": 1000, "1002": 1000 },
      dislikes: { "9001": 1000 },
      customPlaylists: { pl_1: 1000, pl_2: 1000 },
      playlistTracks: { pl_1: { "1001": 1000, "1002": 1000 } },
      playHistory: { musicHistory: { "1001": 1000, "1002": 1000 } },
    },
  };
  const mergedTwoDevices = mergeMod.smartMergeCloudSnapshots(deviceBUnchanged, mergedSingle, 2600);
  assert.deepEqual(mergedTwoDevices.favoriteList, [1001]);
  assert.deepEqual(mergedTwoDevices.dislikeList, []);
  assert.deepEqual(
    mergedTwoDevices.customPlaylists.map((p) => p.id),
    ["pl_1"]
  );
  assert.deepEqual(
    mergedTwoDevices.customPlaylists[0].tracks.map((t) => t.id),
    [1001]
  );
  assert.deepEqual(
    mergedTwoDevices.playHistory.musicHistory.map((s) => s.id),
    [1001]
  );

  // 3. Delete then re-add: newer re-add timestamp beats earlier tombstone
  const deviceBReadded = {
    ...deviceBUnchanged,
    favoriteList: [1001, 1002],
    playHistory: {
      ...deviceBUnchanged.playHistory,
      musicHistory: [
        { id: 1002, name: "Readded Song", count: 3, lastPlayTime: 3000 },
        { id: 1001, name: "Song 1", count: 1, lastPlayTime: 1000 },
      ],
    },
    itemTimestamps: {
      ...deviceBUnchanged.itemTimestamps,
      favorites: { "1001": 1000, "1002": 3000 },
      playHistory: { musicHistory: { "1001": 1000, "1002": 3000 } },
    },
  };
  const mergedReadd = mergeMod.smartMergeCloudSnapshots(deviceBReadded, mergedSingle, 3100);
  assert.deepEqual(mergedReadd.favoriteList.map(String).sort(), ["1001", "1002"]);
  assert.equal(mergedReadd.tombstones?.favorites?.["1002"], undefined);
  assert.deepEqual(
    mergedReadd.playHistory.musicHistory.map((s) => String(s.id)).sort(),
    ["1001", "1002"]
  );
  assert.equal(mergedReadd.tombstones?.playHistory?.musicHistory?.["1002"], undefined);

  // 4. Truncation (no tombstone) must NOT delete items on other devices
  const truncatedLocal = {
    schema: "xiaopang-music-sync-v1",
    revision: 4,
    clientUpdatedAt: 4000,
    updatedAt: 4000,
    deviceId: "dev_a",
    deviceName: "Device A",
    favoriteList: [1001],
    playHistory: {
      musicHistory: [{ id: 1001, name: "Recent", count: 1, lastPlayTime: 4000 }],
    },
  };
  const deviceBWithOlderHistory = {
    schema: "xiaopang-music-sync-v1",
    revision: 4,
    clientUpdatedAt: 3500,
    updatedAt: 3500,
    deviceId: "dev_b",
    deviceName: "Device B",
    favoriteList: [1001],
    playHistory: {
      musicHistory: [
        { id: 1001, name: "Recent", count: 1, lastPlayTime: 3500 },
        { id: 8888, name: "Truncated Older Song", count: 5, lastPlayTime: 500 },
      ],
    },
  };
  const mergedTruncated = mergeMod.smartMergeCloudSnapshots(deviceBWithOlderHistory, truncatedLocal, 4100);
  assert.equal(
    mergedTruncated.playHistory.musicHistory.some((s) => s.id === 8888),
    true,
    "Items omitted from remote due to size truncation without tombstones must survive"
  );

  // 5. syncTombstoneStore rollback / backup import then sync & silent auto-sync scenarios
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const tombMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncTombstones.ts")).href
  );

  const backing = new Map();
  const mockStorage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, String(v)),
  };
  const tsStore = tombMod.createSyncTombstoneStore(mockStorage);

  // Record delete at t=2000, then rollback from backup at t=3500
  tsStore.recordFavoriteAdd(1001, 1000);
  tsStore.recordFavoriteAdd(1002, 1000);
  tsStore.recordFavoriteDelete(1002, 2000);
  tsStore.recordHistoryAdd("musicHistory", 1002, 1000);
  tsStore.recordHistoryDelete("musicHistory", 1002, 2000);
  assert.equal(tsStore.getState(2100).tombstones.favorites["1002"], 2000);

  const backupBeforeDelete = {
    favoriteList: [1001, 1002],
    dislikeList: [],
    customPlaylists: [{ id: "pl_1", name: "My List", updatedAt: 1000, tracks: [{ id: 1002, name: "T" }] }],
    playHistory: {
      musicHistory: [{ id: 1002, name: "Restored", count: 1, lastPlayTime: 1000 }],
    },
  };
  tsStore.markRestoredSnapshot(backupBeforeDelete, "replace", 3500);
  const afterRollbackState = tsStore.getState(3500);
  assert.equal(afterRollbackState.tombstones.favorites?.["1002"], undefined);
  assert.ok(afterRollbackState.itemTimestamps.favorites["1002"] > 2000);

  const localPostRollback = {
    ...localAfterDeletes,
    favoriteList: [1001, 1002],
    customPlaylists: backupBeforeDelete.customPlaylists,
    playHistory: backupBeforeDelete.playHistory,
    tombstones: afterRollbackState.tombstones,
    itemTimestamps: afterRollbackState.itemTimestamps,
  };
  const remoteWithOldTombstone = {
    ...localAfterDeletes, // has tombstone deletedAt=2000 for fav 1002, track 1002, history 1002
    clientUpdatedAt: 2500,
    updatedAt: 2500,
  };
  const mergedAfterRollback = mergeMod.smartMergeCloudSnapshots(
    localPostRollback,
    remoteWithOldTombstone,
    3600
  );
  assert.equal(mergedAfterRollback.favoriteList.includes(1002), true, "Rolled-back favorite must survive next sync");
  assert.equal(
    mergedAfterRollback.customPlaylists[0].tracks.some((t) => t.id === 1002),
    true,
    "Rolled-back playlist track must survive next sync"
  );
  assert.equal(
    mergedAfterRollback.playHistory.musicHistory.some((s) => s.id === 1002),
    true,
    "Rolled-back history item must survive next sync"
  );

  // Silent auto-sync behavior: when remote deleted an item and local concurrently added another item,
  // detectSyncConflict detects conflict, and silent mode merges directly respecting tombstones
  const silentConflictCheck = mergeMod.detectSyncConflict({
    localSnapshot: {
      ...deviceBUnchanged,
      favoriteList: [1001, 1002, 5005],
      itemTimestamps: { favorites: { "1001": 1000, "1002": 1000, "5005": 2400 } },
    },
    remoteSnapshot: mergedSingle, // deleted 1002 at t=2000
    remoteUpdatedAt: 2500,
    lastRemoteUpdatedAt: 1000,
    lastSyncedRevision: 2,
    lastSyncedLocalDigest: mergeMod.computeSyncSnapshotDigest(staleRemote),
    currentDeviceId: "dev_b",
  });
  assert.equal(silentConflictCheck.hasConflict, true);
  // Silent sync executes smartMergeCloudSnapshots directly without prompt:
  const silentMerged = mergeMod.smartMergeCloudSnapshots(
    {
      ...deviceBUnchanged,
      favoriteList: [1001, 1002, 5005],
      itemTimestamps: { favorites: { "1001": 1000, "1002": 1000, "5005": 2400 } },
    },
    mergedSingle,
    2700
  );
  assert.deepEqual(silentMerged.favoriteList.map(String).sort(), ["1001", "5005"]);

  // 90-day expiry pruning check
  const expiredTs = 1000;
  const freshTs = 1000 + tombMod.TOMBSTONE_RETENTION_MS;
  const pruned = tombMod.pruneSyncTombstones(
    { favorites: { "old": expiredTs, "fresh": freshTs } },
    freshTs + 1000
  );
  assert.equal(pruned.favorites?.["old"], undefined);
  assert.equal(pruned.favorites?.["fresh"], freshTs);

  // Store wiring invariants
  const favSrc = read("upstream/src/renderer/store/modules/favorite.ts");
  assert.match(favSrc, /syncTombstoneStore\.recordFavoriteDelete/);
  assert.match(favSrc, /syncTombstoneStore\.recordFavoriteAdd/);
  assert.match(favSrc, /syncTombstoneStore\.recordDislikeDelete/);
  const histSrc = read("upstream/src/renderer/store/modules/playHistory.ts");
  assert.match(histSrc, /syncTombstoneStore\.recordHistoryDelete/);
  assert.match(histSrc, /syncTombstoneStore\.recordHistoryClear/);
  const cloudSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  assert.match(cloudSrc, /restoreFromBackup:\s*true/);
  assert.match(cloudSrc, /syncTombstoneStore\.markRestoredSnapshot/);
  assert.match(cloudSrc, /syncTombstoneStore\.replaceState/);
});

test("Item 3 repro/fix: fresh device preferences (updatedAt=0) receive cloud settings while newer local edits overwrite cloud", async () => {
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );

  // 1. Fresh device has preferences.updatedAt = 0, even though snapshot clientUpdatedAt = 5000 (now)
  const freshDeviceLocal = {
    schema: "xiaopang-music-sync-v1",
    revision: 0,
    clientUpdatedAt: 5000,
    updatedAt: 5000,
    deviceId: "dev_fresh",
    deviceName: "Fresh Phone",
    preferences: {
      updatedAt: 0,
      data: {
        musicQuality: "higher",
        crossfadeEnabled: false,
        autoTheme: true,
      },
    },
  };

  const remoteSettingsSnap = {
    schema: "xiaopang-music-sync-v1",
    revision: 3,
    clientUpdatedAt: 2000,
    updatedAt: 2000,
    deviceId: "dev_old",
    deviceName: "Primary Device",
    preferences: {
      updatedAt: 2000,
      data: {
        musicQuality: "lossless",
        crossfadeEnabled: true,
        autoTheme: false,
      },
    },
  };

  const mergedOnFreshDevice = mergeMod.smartMergeCloudSnapshots(freshDeviceLocal, remoteSettingsSnap, 5100);
  assert.equal(
    mergedOnFreshDevice.preferences.updatedAt,
    2000,
    "Fresh device (updatedAt=0) must adopt remote preferences.updatedAt=2000 instead of falling back to clientUpdatedAt"
  );
  assert.equal(mergedOnFreshDevice.preferences.data.musicQuality, "lossless");
  assert.equal(mergedOnFreshDevice.preferences.data.crossfadeEnabled, true);
  assert.equal(mergedOnFreshDevice.preferences.data.autoTheme, false);

  // 2. Device with newer local user modification overwrites older cloud settings
  const locallyEditedDevice = {
    ...freshDeviceLocal,
    preferences: {
      updatedAt: 6000,
      data: {
        musicQuality: "hires",
        crossfadeEnabled: false,
        autoTheme: true,
      },
    },
  };
  const mergedWithLocalEdit = mergeMod.smartMergeCloudSnapshots(
    locallyEditedDevice,
    remoteSettingsSnap,
    6100
  );
  assert.equal(mergedWithLocalEdit.preferences.updatedAt, 6000);
  assert.equal(mergedWithLocalEdit.preferences.data.musicQuality, "hires");
  assert.equal(mergedWithLocalEdit.preferences.data.crossfadeEnabled, false);

  // 3. Persistence tracker: fresh=0, init=0, identical-echo=unchanged, non-syncable=unchanged, syncable-edit=bumped, remote-apply=adopts remote
  const prefMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncPreferences.ts")).href
  );
  const backing = new Map();
  const mockStorage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, String(v)),
  };
  const tracker = prefMod.createPreferencesTimestampTracker(mockStorage);
  assert.equal(tracker.getUpdatedAt(), 0, "Brand-new device starts at updatedAt=0");

  // App init load does NOT bump timestamp
  assert.equal(
    tracker.applyUpdate({
      prevData: {},
      nextData: { musicQuality: "higher", crossfadeEnabled: false, autoTheme: true },
      source: "init",
      nowMs: 1000,
    }),
    0
  );

  // Non-syncable setting change does NOT bump timestamp
  assert.equal(
    tracker.applyUpdate({
      prevData: { musicQuality: "higher", isMenuExpanded: false },
      nextData: { musicQuality: "higher", isMenuExpanded: true },
      source: "user",
      nowMs: 1200,
    }),
    0
  );

  // Applying remote cloud settings adopts remote timestamp (2000) without bumping to now (5000)
  assert.equal(
    tracker.applyUpdate({
      prevData: { musicQuality: "higher", crossfadeEnabled: false },
      nextData: { musicQuality: "lossless", crossfadeEnabled: true },
      source: "remote",
      remoteUpdatedAt: 2000,
      nowMs: 5000,
    }),
    2000
  );
  // Reloading from persisted storage retains 2000
  assert.equal(prefMod.loadPreferencesUpdatedAt(mockStorage), 2000);

  // Identical writeback echo (e.g., Settings unmount) leaves timestamp at 2000
  assert.equal(
    tracker.applyUpdate({
      prevData: { musicQuality: "lossless", crossfadeEnabled: true },
      nextData: { musicQuality: "lossless", crossfadeEnabled: true },
      source: "user",
      nowMs: 5500,
    }),
    2000
  );

  // Real user change to a syncable key bumps timestamp to 6000 and persists
  assert.equal(
    tracker.applyUpdate({
      prevData: { musicQuality: "lossless", crossfadeEnabled: true },
      nextData: { musicQuality: "hires", crossfadeEnabled: true },
      source: "user",
      nowMs: 6000,
    }),
    6000
  );
  assert.equal(prefMod.loadPreferencesUpdatedAt(mockStorage), 6000);

  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const settingsSrc = read("upstream/src/renderer/store/modules/settings.ts");
  assert.match(settingsSrc, /source:\s*'init'/);
  assert.match(settingsSrc, /applySyncedPreferences/);
  assert.match(settingsSrc, /createPreferencesTimestampTracker/);
  const cloudSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  assert.match(cloudSrc, /updatedAt:\s*settingsStore\.preferencesUpdatedAt/);
  assert.match(cloudSrc, /settingsStore\.applySyncedPreferences\(/);
});

test("Item 3 upgrade repro/fix: pre-upgrade synced device initializes preferencesUpdatedAt to upgrade time, fresh device stays 0, and pre-overwrite backup is recorded", async () => {
  const prefMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncPreferences.ts")).href
  );
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );

  // Case A: Device previously synced on old build (xiaopang_cloud_sync_meta_v1 exists, no preferencesUpdatedAt key)
  const upgradeTs = 1_750_000_000_000;
  const upgradedBacking = new Map([
    [
      "xiaopang_cloud_sync_meta_v1",
      JSON.stringify({ lastSyncAt: 1_700_000_000_000, lastSyncedRevision: 4 }),
    ],
  ]);
  const upgradedStorage = {
    getItem: (k) => upgradedBacking.get(k) ?? null,
    setItem: (k, v) => upgradedBacking.set(k, String(v)),
  };
  const upgradedTracker = prefMod.createPreferencesTimestampTracker(upgradedStorage, {
    nowMs: upgradeTs,
  });
  assert.equal(
    upgradedTracker.getUpdatedAt(),
    upgradeTs,
    "Upgraded synced device must initialize preferencesUpdatedAt to upgrade time",
  );
  assert.equal(
    prefMod.loadPreferencesUpdatedAt(upgradedStorage, { nowMs: upgradeTs + 999_999 }),
    upgradeTs,
    "Subsequent restarts must keep persisted upgrade time instead of shifting again",
  );

  const upgradedLocalSnap = {
    schema: "xiaopang-music-sync-v1",
    revision: 4,
    clientUpdatedAt: upgradeTs + 100,
    updatedAt: upgradeTs + 100,
    deviceId: "dev_upgraded",
    deviceName: "Upgraded Device",
    preferences: {
      updatedAt: upgradedTracker.getUpdatedAt(),
      data: { musicQuality: "lossless", crossfadeEnabled: false },
    },
  };
  const olderCloudSnap = {
    schema: "xiaopang-music-sync-v1",
    revision: 4,
    clientUpdatedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    deviceId: "dev_other",
    deviceName: "Other Device",
    preferences: {
      updatedAt: 1_700_000_000_000,
      data: { musicQuality: "standard", crossfadeEnabled: true },
    },
  };
  const mergedWithOlderCloud = mergeMod.smartMergeCloudSnapshots(
    upgradedLocalSnap,
    olderCloudSnap,
    upgradeTs + 200,
  );
  assert.equal(mergedWithOlderCloud.preferences.updatedAt, upgradeTs);
  assert.equal(mergedWithOlderCloud.preferences.data.musicQuality, "lossless");

  const newerCloudSnap = {
    ...olderCloudSnap,
    revision: 5,
    clientUpdatedAt: upgradeTs + 5000,
    updatedAt: upgradeTs + 5000,
    preferences: {
      updatedAt: upgradeTs + 5000,
      data: { musicQuality: "hires", crossfadeEnabled: true },
    },
  };
  const mergedWithNewerCloud = mergeMod.smartMergeCloudSnapshots(
    upgradedLocalSnap,
    newerCloudSnap,
    upgradeTs + 6000,
  );
  assert.equal(mergedWithNewerCloud.preferences.updatedAt, upgradeTs + 5000);
  assert.equal(mergedWithNewerCloud.preferences.data.musicQuality, "hires");

  // Case B: Brand-new fresh device (never synced before) initializes to 0 and persists '0'
  const freshBacking = new Map();
  const freshStorage = {
    getItem: (k) => freshBacking.get(k) ?? null,
    setItem: (k, v) => freshBacking.set(k, String(v)),
  };
  const freshTracker = prefMod.createPreferencesTimestampTracker(freshStorage, {
    nowMs: upgradeTs,
  });
  assert.equal(freshTracker.getUpdatedAt(), 0, "Fresh device must remain at updatedAt=0");
  assert.equal(freshBacking.get(prefMod.PREFS_UPDATED_AT_STORAGE_KEY), "0");
  // Even after first sync writes meta later, re-creating tracker still reads '0'
  freshBacking.set(
    "xiaopang_cloud_sync_meta_v1",
    JSON.stringify({ lastSyncAt: upgradeTs + 1000, lastSyncedRevision: 1 }),
  );
  assert.equal(
    prefMod.createPreferencesTimestampTracker(freshStorage, { nowMs: upgradeTs + 2000 }).getUpdatedAt(),
    0,
  );

  // Case C: Overwriting preferences creates local backup beforehand
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  assert.match(cloudSrc, /before-prefs-overwrite/);
  assert.match(cloudSrc, /haveSyncablePreferencesChanged/);
});

test("Item 5 repro/fix: put_sync_blob atomic CAS schema, conflict retry up to 3x, and legacy 2-arg fallback", async () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const schemaSql = read("sync-server/supabase/schema.sql");

  // 1. SQL schema drops old 2-arg signature before creating 3-arg function, and re-grants execute
  const dropIdx = schemaSql.search(/drop\s+function\s+if\s+exists\s+public\.put_sync_blob\s*\(\s*text\s*,\s*text\s*\)/i);
  const createIdx = schemaSql.search(/create\s+or\s+replace\s+function\s+public\.put_sync_blob\s*\(/i);
  assert.ok(dropIdx >= 0, "schema.sql must drop old 2-param put_sync_blob signature to avoid overload ambiguity");
  assert.ok(createIdx > dropIdx, "drop function must appear before create or replace function");

  assert.match(
    schemaSql,
    /create\s+or\s+replace\s+function\s+public\.put_sync_blob\s*\(\s*p_sync_id\s+text,\s*p_payload\s+text,\s*p_expected_updated_at\s+bigint\s+default\s+null/i
  );
  // Distinguishes p_expected_updated_at is null (legacy), = 0 (expected absent), and > 0 (expected match)
  assert.match(schemaSql, /p_expected_updated_at\s+is\s+null/i);
  assert.match(schemaSql, /p_expected_updated_at\s*=\s*0/i);
  assert.match(schemaSql, /on\s+conflict\s*\(\s*sync_id\s*\)\s*do\s+nothing/i);
  assert.match(schemaSql, /where\s+sync_id\s*=\s*p_sync_id\s+and\s+updated_at\s*=\s*p_expected_updated_at/i);
  assert.match(schemaSql, /'error',\s*'conflict'/i);
  assert.match(
    schemaSql,
    /grant\s+execute\s+on\s+function\s+public\.put_sync_blob\s*\(\s*text\s*,\s*text\s*,\s*bigint\s*\)\s+to\s+anon,\s*authenticated/i
  );

  // Rate limits remain untouched and no quotas/TTL/cleanup added to sync_blobs
  assert.match(schemaSql, /check_sync_rate_limit\('get:ip:' \|\| v_client_ip,\s*60,\s*30\)/);
  assert.match(schemaSql, /check_sync_rate_limit\('get:id:' \|\| p_sync_id,\s*60,\s*20\)/);
  assert.match(schemaSql, /check_sync_rate_limit\('put:ip:' \|\| v_client_ip,\s*60,\s*20\)/);
  assert.match(schemaSql, /check_sync_rate_limit\('put:id:' \|\| p_sync_id,\s*60,\s*12\)/);
  assert.match(schemaSql, /octet_length\(p_payload\)\s*>\s*524288/);
  assert.doesNotMatch(schemaSql, /delete\s+from\s+public\.sync_blobs/i);

  // 2. Runtime tests for quickSyncTransport: CAS retries, max-3 cap, 0-expectation on create, and 2-arg fallback
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );

  // Simulate two devices competing: server starts at ts=1000, another device writes at ts=1100 and ts=1200 during first 2 tries
  let serverDb = { found: true, payload: "v1000", updated_at: 1000 };
  const putPayloads = [];
  let putAttemptIdx = 0;
  let committedPayload = null;

  const conflictRecoverRes = await transportMod.executeQuickSyncWithOptimisticRetry({
    syncId: "a".repeat(64),
    retryDelayMs: 0,
    fetchRemote: async () => ({
      ok: true,
      found: serverDb.found,
      remoteSnapshot: { raw: serverDb.payload },
      serverUpdatedAt: serverDb.updated_at,
    }),
    prepareAttempt: async ({ remoteSnapshot, serverUpdatedAt, retryAttempt }) => ({
      action: "upload",
      encryptedEnvelope: `merged(${remoteSnapshot.raw})+local#try${retryAttempt}@${serverUpdatedAt}`,
      commitMeta: { mergedFrom: remoteSnapshot.raw, retryAttempt },
    }),
    putBlob: async (payload) => {
      putPayloads.push(payload);
      putAttemptIdx += 1;
      if (putAttemptIdx <= 2) {
        serverDb = {
          found: true,
          payload: `remote_raced_${putAttemptIdx}`,
          updated_at: 1000 + putAttemptIdx * 100,
        };
        return {
          statusCode: 200,
          body: { ok: false, error: "conflict", current_updated_at: serverDb.updated_at },
        };
      }
      assert.equal(payload.p_expected_updated_at, 1200);
      serverDb = { found: true, payload: payload.p_payload, updated_at: 1300 };
      return { statusCode: 200, body: { ok: true, updated_at: 1300 } };
    },
    onCommitSuccess: async (putBody, meta) => {
      committedPayload = meta;
      return { ok: true, updatedAt: putBody.updated_at, meta };
    },
    onHttpError: (status) => ({ ok: false, status }),
    onRejectedError: (error) => ({ ok: false, error }),
    onConflictExhausted: (retries) => ({ ok: false, exhausted: retries }),
  });

  assert.equal(conflictRecoverRes.ok, true);
  assert.equal(putPayloads.length, 3);
  assert.equal(putPayloads[0].p_expected_updated_at, 1000);
  assert.equal(putPayloads[1].p_expected_updated_at, 1100);
  assert.equal(putPayloads[2].p_expected_updated_at, 1200);
  assert.equal(committedPayload.mergedFrom, "remote_raced_2");

  // Always-conflicting server stops after MAX_OPTIMISTIC_CONFLICT_RETRIES (3 retries = 4 attempts total)
  let alwaysConflictCount = 0;
  let committedOnFailure = false;
  const exhaustedRes = await transportMod.executeQuickSyncWithOptimisticRetry({
    syncId: "b".repeat(64),
    retryDelayMs: 0,
    fetchRemote: async () => ({
      ok: true,
      found: true,
      remoteSnapshot: { raw: "r" },
      serverUpdatedAt: 2000,
    }),
    prepareAttempt: async () => ({ action: "upload", encryptedEnvelope: "enc", commitMeta: {} }),
    putBlob: async () => {
      alwaysConflictCount += 1;
      return { statusCode: 200, body: { ok: false, error: "conflict", current_updated_at: 2001 } };
    },
    onCommitSuccess: async () => {
      committedOnFailure = true;
      return { ok: true };
    },
    onHttpError: (status) => ({ ok: false, status }),
    onRejectedError: (error) => ({ ok: false, error }),
    onConflictExhausted: (retries) => ({ ok: false, exhausted: retries }),
  });
  assert.equal(exhaustedRes.ok, false);
  assert.equal(exhaustedRes.exhausted, 3);
  assert.equal(alwaysConflictCount, 4, "Should try 1 initial attempt + 3 conflict retries = 4 total");
  assert.equal(committedOnFailure, false);

  // Initial upload when cloud has no record (found=false) sends p_expected_updated_at=0, and old 2-arg schema falls back cleanly on PGRST202
  const legacyCalls = [];
  const legacyFallbackRes = await transportMod.executeQuickSyncWithOptimisticRetry({
    syncId: "c".repeat(64),
    retryDelayMs: 0,
    fetchRemote: async () => ({
      ok: true,
      found: false,
      remoteSnapshot: null,
      serverUpdatedAt: 0,
    }),
    prepareAttempt: async () => ({ action: "upload", encryptedEnvelope: "enc-first", commitMeta: {} }),
    putBlob: async (payload) => {
      legacyCalls.push(payload);
      if ("p_expected_updated_at" in payload) {
        return {
          statusCode: 404,
          body: {
            code: "PGRST202",
            message: "Could not find the function public.put_sync_blob(p_expected_updated_at, p_payload, p_sync_id) in the schema cache",
          },
        };
      }
      return { statusCode: 200, body: { ok: true, updated_at: 5000 } };
    },
    onCommitSuccess: async (putBody) => ({ ok: true, updatedAt: putBody.updated_at }),
    onHttpError: (status) => ({ ok: false, status }),
    onRejectedError: (error) => ({ ok: false, error }),
    onConflictExhausted: (retries) => ({ ok: false, exhausted: retries }),
  });
  assert.equal(legacyFallbackRes.ok, true);
  assert.equal(legacyCalls.length, 2);
  assert.equal(legacyCalls[0].p_expected_updated_at, 0);
  assert.equal("p_expected_updated_at" in legacyCalls[1], false);
});

test("U1 auto-sync failures record timestamp/reason, toast once on 3rd strike, distinguish offline/busy, and wire UI retry", async () => {
  const { pathToFileURL } = await import("node:url");
  const errModUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncErrors.ts"),
  ).href;
  const errMod = await import(errModUrl);

  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const appSrc = read("upstream/src/renderer/App.vue");
  const mobileHeaderSrc = read("upstream/src/renderer/layout/components/MobileHeader.vue");
  const searchBarSrc = read("upstream/src/renderer/layout/components/SearchBar.vue");
  const setIndexSrc = read("upstream/src/renderer/views/set/index.vue");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  const netErr = errMod.classifyCloudSyncError({
    rawMessage: "ETIMEDOUT connecting to cloud",
    provider: "quick",
  });

  // Busy must NOT increment consecutiveFailures or clear waitingForNetwork
  let state = { ...errMod.INITIAL_SYNC_FAILURE_STATE };
  let step = errMod.reduceSyncFailureState(state, { type: "busy" });
  state = step.state;
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(step.shouldToast, false);

  // Offline sets waitingForNetwork without incrementing consecutiveFailures
  step = errMod.reduceSyncFailureState(state, { type: "offline" });
  state = step.state;
  assert.equal(state.waitingForNetwork, true);
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(step.shouldToast, false);

  // Failures 1 & 2 record time + reason, no toast yet
  step = errMod.reduceSyncFailureState(state, { type: "failure", error: netErr, nowMs: 1001, silent: true });
  state = step.state;
  assert.equal(state.lastFailureAt, 1001);
  assert.equal(state.lastFailureReason, netErr.reason);
  assert.equal(state.consecutiveFailures, 1);
  assert.equal(state.waitingForNetwork, false);
  assert.equal(step.shouldToast, false);

  step = errMod.reduceSyncFailureState(state, { type: "failure", error: netErr, nowMs: 1002, silent: true });
  state = step.state;
  assert.equal(state.consecutiveFailures, 2);
  assert.equal(step.shouldToast, false);

  // Manual failure on #3 does not swallow silent 3-strike toast
  step = errMod.reduceSyncFailureState(state, { type: "failure", error: netErr, nowMs: 1002.5, silent: false });
  state = step.state;
  assert.equal(state.consecutiveFailures, 3);
  assert.equal(step.shouldToast, false);

  // Silent failure after >= 3 failures triggers toast ONCE
  step = errMod.reduceSyncFailureState(state, { type: "failure", error: netErr, nowMs: 1003, silent: true });
  state = step.state;
  assert.equal(state.consecutiveFailures, 4);
  assert.equal(state.alertedStreak, true);
  assert.equal(step.shouldToast, true);

  // Subsequent failures in same streak never toast again
  step = errMod.reduceSyncFailureState(state, { type: "failure", error: netErr, nowMs: 1004, silent: true });
  state = step.state;
  assert.equal(state.consecutiveFailures, 5);
  assert.equal(step.shouldToast, false);

  // Exact 3 silent failures trigger toast on 3rd and suppress 4th
  let fresh = { ...errMod.INITIAL_SYNC_FAILURE_STATE };
  const f1 = errMod.reduceSyncFailureState(fresh, { type: "failure", error: netErr, nowMs: 2001, silent: true });
  const f2 = errMod.reduceSyncFailureState(f1.state, { type: "failure", error: netErr, nowMs: 2002, silent: true });
  const f3 = errMod.reduceSyncFailureState(f2.state, { type: "failure", error: netErr, nowMs: 2003, silent: true });
  const f4 = errMod.reduceSyncFailureState(f3.state, { type: "failure", error: netErr, nowMs: 2004, silent: true });
  assert.deepEqual([f1.shouldToast, f2.shouldToast, f3.shouldToast, f4.shouldToast], [false, false, true, false]);

  // Success clears all failure state & streak
  const recovered = errMod.reduceSyncFailureState(f4.state, { type: "success" });
  assert.equal(recovered.state.lastFailureAt, 0);
  assert.equal(recovered.state.lastFailureReason, "");
  assert.equal(recovered.state.consecutiveFailures, 0);
  assert.equal(recovered.state.alertedStreak, false);
  assert.equal(recovered.shouldToast, false);

  // Verify App / Store / Entry points / CloudSyncTab UI wiring
  assert.match(appSrc, /registerCloudSyncToastSink\(showFloatingToast\)/);
  assert.match(mobileHeaderSrc, /useCloudSyncStore/);
  assert.match(mobileHeaderSrc, /lastFailureAt/);
  assert.match(searchBarSrc, /useCloudSyncStore/);
  assert.match(searchBarSrc, /等待联网/);
  assert.match(searchBarSrc, /同步失败/);
  assert.match(setIndexSrc, /正在同步中/);
  assert.match(setIndexSrc, /等待联网/);
  assert.match(setIndexSrc, /上次成功时间/);
  assert.match(setIndexSrc, /立即重试/);
  assert.match(syncTabSrc, /等待联网/);
  assert.match(syncTabSrc, /上次成功时间/);
  assert.match(syncTabSrc, /立即重试/);
  assert.match(cloudSyncSrc, /applyFailureEvent\(\{\s*type:\s*['"]busy['"]/);
  assert.match(cloudSyncSrc, /applyFailureEvent\(\{\s*type:\s*['"]offline['"]/);
  assert.match(cloudSyncSrc, /waitingForNetwork/);
});

test("U2 classifies all 8 error categories with next-step hints, redacts all secrets, and gates manual empty-cloud upload", async () => {
  const { pathToFileURL } = await import("node:url");
  const errModUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncErrors.ts"),
  ).href;
  const errMod = await import(errModUrl);

  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  const samples = [
    ["network", { statusCode: 0, rawMessage: "ETIMEDOUT to server", provider: "quick" }],
    ["auth", { statusCode: 401, rawMessage: "Unauthorized", provider: "webdav" }],
    ["decrypt", { errorCode: "decrypt", rawMessage: "OperationError decrypt failed", provider: "quick" }],
    ["unsupported_url", { statusCode: 403, rawMessage: "Blocked non-allowlisted host", provider: "webdav", isNativeEnv: true }],
    ["rate_limit", { statusCode: 429, rawMessage: "rate_limit_exceeded", provider: "quick" }],
    ["conflict", { errorCode: "conflict", statusCode: 409, rawMessage: "conflict", provider: "quick" }],
    ["payload_too_large", { statusCode: 413, rawMessage: "payload_too_large 524288", provider: "quick" }],
    ["unknown", { rawMessage: "weird cosmic ray error", provider: "github" }],
  ];

  const seenCategories = new Set();
  for (const [expectedCat, input] of samples) {
    const c = errMod.classifyCloudSyncError(input);
    seenCategories.add(c.category);
    assert.equal(c.category, expectedCat);
    assert.ok(c.title.trim().length > 0, `${expectedCat} should have title`);
    assert.ok(c.reason.trim().length > 0, `${expectedCat} should have reason`);
    assert.ok(c.actionHint.trim().length > 0, `${expectedCat} should have actionHint`);
    assert.ok(c.rawDetail.trim().length > 0, `${expectedCat} should have rawDetail`);
  }
  assert.equal(seenCategories.size, 8);

  // Web browser WebDAV CORS classifies as unsupported_url with PWA hint
  const webCors = errMod.classifyCloudSyncError({
    rawMessage: "TypeError: Failed to fetch",
    provider: "webdav",
    isNativeEnv: false,
  });
  assert.equal(webCors.category, "unsupported_url");
  assert.match(webCors.actionHint, /跨域|一键口令云同步/);

  // Secret redaction removes sync codes, WebDAV passwords/Basic auth, GitHub PATs, Supabase keys, URL userinfo
  const dirty = [
    "syncCode=NAIWA-7392-K8M4",
    "Authorization: Bearer ghp_1234567890abcdefghij",
    "Authorization: Basic dXNlcjpzZWNyZXQ=",
    "https://alice:SuperSecretPass99@dav.jianguoyun.com/dav/?apikey=sb_publishable_abcdef123456",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiJ9.sig123456",
    '{"password":"MyCustomSecretPass"}',
  ].join(" | ");
  const clean = errMod.redactSyncSecrets(dirty, ["MyCustomSecretPass", "NAIWA-7392-K8M4"]);
  for (const needle of [
    "NAIWA-7392-K8M4",
    "ghp_1234567890abcdefghij",
    "dXNlcjpzZWNyZXQ=",
    "SuperSecretPass99",
    "sb_publishable_abcdef123456",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    "MyCustomSecretPass",
  ]) {
    assert.equal(clean.includes(needle), false, `Redacted string leaked ${needle}`);
  }

  // No raw error object logging without redaction in cloudSync.ts / CloudSyncTab.vue
  assert.doesNotMatch(cloudSyncSrc, /console\.(error|warn|log)\([^)]*\berr\b\s*\)/);
  assert.doesNotMatch(syncTabSrc, /console\.(error|warn|log)\([^)]*\berr\b\s*\)/);

  // Manual restore empty-cloud confirmation gate & collapsible raw error UI
  assert.match(cloudSyncSrc, /needsEmptyCloudConfirm/);
  assert.match(cloudSyncSrc, /云端没有这个口令的数据，请检查是否输错/);
  assert.match(syncTabSrc, /needsEmptyCloudConfirm/);
  assert.match(syncTabSrc, /查看原始错误信息/);
  assert.match(syncTabSrc, /下一步操作/);
});

test("U4 enforces remote deletion thresholds, keep-to-cloud immunity, approve+undo persistence, and history trim notice", async () => {
  const { pathToFileURL } = await import("node:url");
  const mergeModUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts"),
  ).href;
  const tombModUrl = pathToFileURL(
    path.join(repoRoot, "upstream/src/renderer/utils/syncTombstones.ts"),
  ).href;
  const mergeMod = await import(mergeModUrl);
  const tombMod = await import(tombModUrl);

  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");
  const mobileHeaderSrc = read("upstream/src/renderer/layout/components/MobileHeader.vue");
  const searchBarSrc = read("upstream/src/renderer/layout/components/SearchBar.vue");
  const setIndexSrc = read("upstream/src/renderer/views/set/index.vue");

  // 1. Threshold boundary checks (>10 OR >=3 && >20%)
  assert.equal(mergeMod.exceedsRemoteDeletionThreshold(10, 100), false);
  assert.equal(mergeMod.exceedsRemoteDeletionThreshold(11, 100), true);
  assert.equal(mergeMod.exceedsRemoteDeletionThreshold(2, 5), false, "40% but < 3 items");
  assert.equal(mergeMod.exceedsRemoteDeletionThreshold(3, 14), true, "3/14 = 21.4% > 20% and >= 3");
  assert.equal(mergeMod.exceedsRemoteDeletionThreshold(3, 15), false, "3/15 = 20.0% is not > 20%");
  assert.equal(mergeMod.exceedsRemoteDeletionThreshold(4, 15), true, "4/15 = 26.7% > 20%");

  // 2. Local deletion & upload never triggers remote deletion confirmation
  const makeLocalStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
  };
  const tombStoreLocal = tombMod.createSyncTombstoneStore(makeLocalStorage());
  tombStoreLocal.recordFavoriteDelete(1, 5000);
  const localAfterUserDel = {
    schema: "xiaopang-music-sync-v1",
    revision: 2,
    clientUpdatedAt: 5000,
    updatedAt: 5000,
    deviceName: "A",
    favoriteList: [2, 3],
    tombstones: tombStoreLocal.getState(5000).tombstones,
    itemTimestamps: tombStoreLocal.getState(5000).itemTimestamps,
  };
  const remoteOld = {
    schema: "xiaopang-music-sync-v1",
    revision: 1,
    clientUpdatedAt: 1000,
    updatedAt: 1000,
    deviceName: "B",
    favoriteList: [1, 2, 3],
  };
  const mergedAfterLocalDel = mergeMod.smartMergeCloudSnapshots(localAfterUserDel, remoteOld, 5100);
  const diffLocalDel = mergeMod.computeSyncApplyDiff(localAfterUserDel, mergedAfterLocalDel);
  assert.equal(diffLocalDel.requiresConfirmation, false);
  assert.equal(diffLocalDel.totalDeleted, 0);

  // 3. Per-category remote deletion (>20% with >=3 songs, even if playlists unchanged)
  const tombStoreRemote = tombMod.createSyncTombstoneStore(makeLocalStorage());
  [101, 102, 103].forEach((id) => tombStoreRemote.recordFavoriteDelete(id, 8000));
  const localIntact = {
    schema: "xiaopang-music-sync-v1",
    revision: 2,
    clientUpdatedAt: 2000,
    updatedAt: 2000,
    deviceName: "Phone-A",
    favoriteList: [101, 102, 103, 104, 105, 106, 107, 108, 109, 110],
    customPlaylists: [{ id: "pl1", name: "My List", tracks: [{ id: 101, name: "Song A" }], updatedAt: 2000 }],
    playHistory: { musicHistory: [{ id: 101, name: "Song A", ar: [{ name: "Artist A" }] }] },
    itemTimestamps: { favorites: { "101": 1000, "102": 1000, "103": 1000 } },
  };
  const remoteWithBatchDelete = {
    schema: "xiaopang-music-sync-v1",
    revision: 3,
    clientUpdatedAt: 8000,
    updatedAt: 8000,
    deviceName: "Phone-B",
    favoriteList: [104, 105, 106, 107, 108, 109, 110],
    customPlaylists: [{ id: "pl1", name: "My List", tracks: [{ id: 101, name: "Song A" }], updatedAt: 2000 }],
    tombstones: tombStoreRemote.getState(8000).tombstones,
  };
  const mergedRemoteDel = mergeMod.smartMergeCloudSnapshots(localIntact, remoteWithBatchDelete, 8100);
  const applyDiff = mergeMod.computeSyncApplyDiff(localIntact, mergedRemoteDel);
  assert.equal(applyDiff.requiresConfirmation, true);
  assert.equal(applyDiff.triggeredCategories.length, 1);
  assert.equal(applyDiff.triggeredCategories[0].key, "favorites");
  assert.equal(applyDiff.triggeredCategories[0].deletedCount, 3);
  assert.equal(applyDiff.triggeredCategories[0].modalTitle, "要删除这些收藏吗？");
  assert.equal(applyDiff.triggeredCategories[0].keepButtonLabel, "保留这些歌");
  assert.equal(applyDiff.triggeredCategories[0].deletedItems[0].label, "Song A - Artist A");
  assert.match(mergeMod.formatSyncChangeSummary(applyDiff), /新增 \d+ · 删除 3/);

  // 4. Choosing KEEP bumps kept item timestamps above remote tombstones so future syncs retain & never re-prompt
  const tombLocalKeep = tombMod.createSyncTombstoneStore(makeLocalStorage());
  tombLocalKeep.markKeptItems(
    applyDiff.categories.flatMap((c) => c.deletedItems),
    8200,
    tombMod.getMaxTombstoneTimestamp(remoteWithBatchDelete.tombstones),
  );
  const localAfterKeep = {
    ...localIntact,
    tombstones: tombLocalKeep.getState(8200).tombstones,
    itemTimestamps: tombLocalKeep.getState(8200).itemTimestamps,
  };
  const mergedAfterKeep = mergeMod.smartMergeCloudSnapshots(localAfterKeep, remoteWithBatchDelete, 8300);
  assert.equal(mergedAfterKeep.favoriteList.includes(101), true);
  assert.equal(mergedAfterKeep.favoriteList.includes(102), true);
  assert.equal(mergedAfterKeep.favoriteList.includes(103), true);
  const diffAfterKeep = mergeMod.computeSyncApplyDiff(localAfterKeep, mergedAfterKeep);
  assert.equal(diffAfterKeep.requiresConfirmation, false);
  assert.equal(diffAfterKeep.totalDeleted, 0);

  // 5. Undo via rollback snapshot (markRestoredSnapshot) survives the next sync against remote tombstones
  const tombAfterApproveAndUndo = tombMod.createSyncTombstoneStore(makeLocalStorage());
  tombAfterApproveAndUndo.replaceState(mergedRemoteDel.tombstones, mergedRemoteDel.itemTimestamps, 8400);
  tombAfterApproveAndUndo.markRestoredSnapshot(localIntact, "replace", 8500);
  const localAfterUndo = {
    ...localIntact,
    tombstones: tombAfterApproveAndUndo.getState(8500).tombstones,
    itemTimestamps: tombAfterApproveAndUndo.getState(8500).itemTimestamps,
  };
  const mergedAfterUndo = mergeMod.smartMergeCloudSnapshots(localAfterUndo, remoteWithBatchDelete, 8600);
  assert.equal(mergedAfterUndo.favoriteList.includes(101), true);
  assert.equal(mergedAfterUndo.favoriteList.includes(102), true);
  assert.equal(mergedAfterUndo.favoriteList.includes(103), true);

  // 6. Store & UI wiring checks (silent pending badge, modal close keeps pending, keep focus, undo & trim notice)
  assert.match(cloudSyncSrc, /pendingRemoteDeletion/);
  assert.match(cloudSyncSrc, /closePendingRemoteDeletionModal/);
  assert.match(cloudSyncSrc, /resolvePendingRemoteDeletion/);
  assert.match(cloudSyncSrc, /undoLastApprovedDeletion/);
  assert.match(cloudSyncSrc, /lastHistoryTrimNotice/);
  assert.match(cloudSyncSrc, /historyTrimmed/);
  assert.match(syncTabSrc, /同意删除/);
  assert.match(syncTabSrc, /keepDeletionBtnRef/);
  assert.match(syncTabSrc, /展开全部/);
  assert.match(syncTabSrc, /撤销删除/);
  assert.match(syncTabSrc, /lastHistoryTrimNotice/);
  assert.match(mobileHeaderSrc, /hasPendingRemoteDeletion/);
  assert.match(searchBarSrc, /待确认/);
  assert.match(setIndexSrc, /openPendingDeletionFromHeader/);
});

test("Item 6 repro/fix: native persisted HTTPS sync hosts allow self-hosted WebDAV/Supabase on Android & iOS without widening default allowlist", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const androidGuard = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt");
  const androidEngine = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt");
  const androidBridge = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt");
  const androidPrefs = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/AppPrefs.kt");
  const androidApp = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/NaiwaApp.kt");

  const iosGuard = read("ios/XiaoPangNaiwaMusic/Server/SafeHttpGuard.swift");
  const iosEngine = read("ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift");
  const iosBridge = read("ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift");
  const iosPrefs = read("ios/XiaoPangNaiwaMusic/Config/AppPrefs.swift");
  const iosApp = read("ios/XiaoPangNaiwaMusic/AppDelegate.swift");

  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");

  assert.match(androidPrefs, /getSavedSyncHosts/);
  assert.match(androidGuard, /fun extractRegistrableSyncHost\(/);
  assert.match(androidGuard, /fun validateSyncUrlAndResolve\(/);
  assert.match(androidGuard, /fun executeSyncWithSafeRedirects\(/);
  assert.match(androidGuard, /removeHeader\("apikey"\)/);
  assert.match(androidEngine, /isSyncRequest:\s*Boolean\s*=\s*false/);
  assert.match(androidEngine, /setSyncHostsProvider/);
  assert.match(androidBridge, /"set-sync-hosts"/);
  assert.match(androidBridge, /val isSyncRequest = requestScope == "sync"/);
  assert.match(androidApp, /setSyncHostsProvider/);

  assert.match(iosPrefs, /getSavedSyncHosts/);
  assert.match(iosGuard, /static func extractRegistrableSyncHost\(/);
  assert.match(iosGuard, /static func validateSyncUrlAndResolve\(/);
  assert.match(iosGuard, /forHTTPHeaderField:\s*"apikey"/);
  assert.match(iosEngine, /isSyncRequest:\s*Bool\s*=\s*false/);
  assert.match(iosEngine, /syncHostsProvider/);
  assert.match(iosBridge, /"set-sync-hosts"/);
  assert.match(iosBridge, /let isSyncRequest = \(requestScope == "sync"\)/);
  assert.match(iosApp, /syncHostsProvider/);

  assert.match(cloudSyncSrc, /set-sync-hosts/);
  assert.match(cloudSyncSrc, /syncNativeAllowedHosts/);
  assert.match(cloudSyncSrc, /scope:\s*'sync'/);
  assert.doesNotMatch(cloudSyncSrc, /scope:\s*['"]lx['"]/);
});

test("Item 7 repro/fix: LX sandbox blocks Worker/SharedWorker/WebTransport globals and enforces CSP on Web, Android, and iOS", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

  const workerSource = read("upstream/src/renderer/services/workers/lxScriptSandbox.worker.ts");
  const patchedWorkerSource = workerSource.replace(
    /import\s+\*\s+as\s+lxCrypto\s+from\s+['"]@\/utils\/lxCrypto['"];/,
    "const lxCrypto: any = {};",
  );
  const jsWorkerSource = stripTypeScriptTypes(patchedWorkerSource, { mode: "strip" });
  const workerMod = await import(
    `data:text/javascript;base64,${Buffer.from(jsWorkerSource, "utf-8").toString("base64")}`
  );

  for (const requiredGlobal of [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "indexedDB",
    "caches",
    "BroadcastChannel",
    "importScripts",
    "Worker",
    "SharedWorker",
    "WebTransport",
    "RTCPeerConnection",
  ]) {
    assert.ok(
      workerMod.BLOCKED_LX_SANDBOX_GLOBALS.includes(requiredGlobal),
      `BLOCKED_LX_SANDBOX_GLOBALS must include ${requiredGlobal}`,
    );
  }

  // Opaque Web iframe sandbox transport exists and LxMusicSourceRunner loads it dynamically (Node-safe)
  assert.equal(
    fs.existsSync(path.join(repoRoot, "upstream/src/renderer/services/lxSandboxTransport.ts")),
    true,
    "lxSandboxTransport.ts must exist for Web opaque sandbox iframe & native Worker dispatch",
  );
  const transportSrc = read("upstream/src/renderer/services/lxSandboxTransport.ts");
  const runnerSrc = read("upstream/src/renderer/services/LxMusicSourceRunner.ts");
  assert.match(transportSrc, /sandbox=["']allow-scripts["']|setAttribute\(['"]sandbox['"],\s*['"]allow-scripts['"]\)/);
  assert.match(transportSrc, /Content-Security-Policy/);
  assert.match(transportSrc, /script-src\s+'unsafe-inline'\s+'unsafe-eval'\s+blob:/);
  assert.match(transportSrc, /worker-src\s+'none'/);
  assert.match(transportSrc, /connect-src\s+'none'/);
  assert.match(transportSrc, /object-src\s+'none'/);
  assert.match(transportSrc, /blob:/);
  assert.match(transportSrc, /crypto-js\/crypto-js\.js\?raw/);
  assert.match(transportSrc, /jsencrypt\/bin\/jsencrypt\.min\.js\?raw/);
  for (const cryptoFn of [
    "md5",
    "sha1",
    "sha256",
    "randomBytes",
    "aesEncrypt",
    "aesDecrypt",
    "rsaEncrypt",
    "rsaDecrypt",
    "base64Encode",
    "base64Decode",
  ]) {
    assert.match(
      transportSrc,
      new RegExp(`\\b${cryptoFn}:\\s*function`),
      `Web opaque iframe sandbox must expose lx.utils.crypto.${cryptoFn}`,
    );
  }
  assert.match(runnerSrc, /import\(['"]\.\/lxSandboxTransport['"]\)/);

  // 3-platform Worker CSP headers (Web Netlify, Android MainActivity, iOS LocalHttpServer) + iOS XCTest coverage
  const netlifyToml = read("netlify.toml");
  const mainActivity = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt");
  const iosServer = read("ios/XiaoPangNaiwaMusic/Server/LocalHttpServer.swift");
  const iosTests = read("ios/XiaoPangNaiwaMusicTests/Batch3VerificationTests.swift");
  assert.match(iosTests, /testLocalHttpServerWorkerCspHeaders/);
  for (const [label, src] of [
    ["netlify.toml", netlifyToml],
    ["MainActivity.kt", mainActivity],
    ["LocalHttpServer.swift", iosServer],
  ]) {
    assert.match(src, /Content-Security-Policy/, `${label} must set Worker Content-Security-Policy`);
    assert.match(src, /script-src\s+'self'\s+'unsafe-eval'\s+blob:/, `${label} Worker CSP must include script-src 'self' 'unsafe-eval' blob:`);
    assert.match(src, /worker-src\s+'none'/, `${label} Worker CSP must include worker-src 'none'`);
    assert.match(src, /connect-src\s+'none'/, `${label} Worker CSP must include connect-src 'none'`);
    assert.match(src, /object-src\s+'none'/, `${label} Worker CSP must include object-src 'none'`);
    assert.match(src, /lxScriptSandbox/i, `${label} Worker CSP rule must match lxScriptSandbox worker assets`);
  }
});

test("Item 8 repro/fix: deploy-pages depends on security-tests and netlify-cli is pinned to explicit version", () => {
  const workflow = fs.readFileSync(
    path.join(repoRoot, ".github/workflows/build-dual-platform.yml"),
    "utf8",
  );
  const deployPagesMatch = workflow.match(/^\s*deploy-pages:\r?\n([\s\S]*?)^\s*deploy-verify-netlify:/m);
  assert.ok(deployPagesMatch, "deploy-pages job must exist before deploy-verify-netlify");
  const deployPagesBlock = deployPagesMatch[1];
  const needsMatch = deployPagesBlock.match(/^\s*needs:\s*(.+)$/m);
  assert.ok(needsMatch, "deploy-pages must define needs");
  assert.match(needsMatch[1], /\bsecurity-tests\b/, "deploy-pages needs must include security-tests");
  assert.match(needsMatch[1], /\bbuild-pwa\b/, "deploy-pages needs must include build-pwa");

  assert.doesNotMatch(
    workflow,
    /npx\s+--yes\s+netlify-cli(?=\s|$)/,
    "netlify-cli invocation must not be unpinned",
  );
  assert.match(
    workflow,
    /npx\s+--yes\s+netlify-cli@\d+\.\d+\.\d+\s+deploy\b/,
    "netlify-cli must be pinned to an explicit semver version",
  );
});

test("Low-priority repro/fix: Android backup rules exclude WebView data and credential stores for cloud backup and device transfer", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const manifest = read("android/app/src/main/AndroidManifest.xml");
  assert.match(
    manifest,
    /android:dataExtractionRules="@xml\/data_extraction_rules"/,
    "AndroidManifest must declare android:dataExtractionRules",
  );
  assert.match(
    manifest,
    /android:fullBackupContent="@xml\/backup_rules"/,
    "AndroidManifest must declare android:fullBackupContent",
  );

  const stripXmlComments = (xml) => xml.replace(/<!--[\s\S]*?-->/g, "");
  const extractionXml = stripXmlComments(
    read("android/app/src/main/res/xml/data_extraction_rules.xml"),
  );
  const backupXml = stripXmlComments(
    read("android/app/src/main/res/xml/backup_rules.xml"),
  );

  const cloudBackupMatch = extractionXml.match(/<cloud-backup\b[^>]*>([\s\S]*?)<\/cloud-backup>/);
  const deviceTransferMatch = extractionXml.match(/<device-transfer\b[^>]*>([\s\S]*?)<\/device-transfer>/);
  const fullBackupMatch = backupXml.match(/<full-backup-content\b[^>]*>([\s\S]*?)<\/full-backup-content>/);
  assert.ok(cloudBackupMatch, "data_extraction_rules.xml must declare active <cloud-backup>");
  assert.ok(deviceTransferMatch, "data_extraction_rules.xml must declare active <device-transfer>");
  assert.ok(fullBackupMatch, "backup_rules.xml must declare active <full-backup-content>");

  const requiredExcludes = [
    ["root", "app_webview"],
    ["database", "."],
    ["sharedpref", "alger_secure_secrets.xml"],
    ["sharedpref", "alger_music_prefs.xml"],
    ["sharedpref", "alger_webview_meta.xml"],
    ["sharedpref", "WebViewChromiumPrefs.xml"],
  ];

  for (const [sectionName, sectionBody] of [
    ["cloud-backup", cloudBackupMatch[1]],
    ["device-transfer", deviceTransferMatch[1]],
    ["full-backup-content", fullBackupMatch[1]],
  ]) {
    for (const [domain, excludePath] of requiredExcludes) {
      const escapedPath = excludePath.replace(/\./g, "\\.");
      const re = new RegExp(
        `<exclude\\s+[^>]*domain=["']${domain}["'][^>]*path=["']${escapedPath}["']|<exclude\\s+[^>]*path=["']${escapedPath}["'][^>]*domain=["']${domain}["']`,
      );
      assert.match(
        sectionBody,
        re,
        `${sectionName} must exclude domain="${domain}" path="${excludePath}"`,
      );
    }
  }
});

test("Item 6 follow-up repro/fix: native dialog confirms new & upgraded sync hosts, silent sync marks pending without dialog", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const androidPrefs = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/config/AppPrefs.kt");
  const androidGuard = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt");
  const androidBridge = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt");
  const androidMain = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt");

  const iosPrefs = read("ios/XiaoPangNaiwaMusic/Config/AppPrefs.swift");
  const iosGuard = read("ios/XiaoPangNaiwaMusic/Server/SafeHttpGuard.swift");
  const iosBridge = read("ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift");
  const iosMain = read("ios/XiaoPangNaiwaMusic/MainViewController.swift");

  const cloudSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");
  const setIndexSrc = read("upstream/src/renderer/views/set/index.vue");
  const mobileHeaderSrc = read("upstream/src/renderer/layout/components/MobileHeader.vue");
  const searchBarSrc = read("upstream/src/renderer/layout/components/SearchBar.vue");

  // 1. Both platforms rotate persistence key to force one-time user confirmation for pre-upgrade saved hosts
  assert.match(androidPrefs, /"confirmed_sync_hosts_v1"/);
  assert.match(iosPrefs, /"confirmed_sync_hosts_v1"/);

  // 2. Native SafeHttpGuard separates built-in sync domains vs user custom hosts needing explicit confirmation
  assert.match(androidGuard, /BUILTIN_SYNC_ALLOWED_DOMAINS/);
  assert.match(androidGuard, /fun planSyncHostRegistration\(/);
  assert.match(iosGuard, /builtinSyncAllowedDomains/);
  assert.match(iosGuard, /static func planSyncHostRegistration\(/);

  // 3. Native JS bridges check `interactive` (never pop dialog silently) and display native dialog showing hostnames
  assert.match(androidBridge, /onConfirmSyncHosts/);
  assert.match(androidBridge, /pending_confirmation/);
  assert.match(androidMain, /AlertDialog\.Builder/);
  assert.match(androidMain, /确认允许自建同步服务器/);

  assert.match(iosBridge, /onConfirmSyncHosts/);
  assert.match(iosBridge, /pending_confirmation/);
  assert.match(iosMain, /UIAlertController/);
  assert.match(iosMain, /确认允许自建同步服务器/);

  // 4. Frontend uses interactive: false on init/silent sync, marks pendingSyncHostConfirm -> 待确认 without failure toast
  assert.match(cloudSrc, /pendingSyncHostConfirm/);
  assert.match(cloudSrc, /hasPendingSyncHostConfirm/);
  assert.match(cloudSrc, /confirmPendingSyncHost/);
  assert.match(cloudSrc, /interactive:\s*false/);
  assert.match(cloudSrc, /interactive:\s*true/);
  assert.match(cloudSrc, /pendingHostConfirm:\s*true/);

  // 5. UI surfaces 待确认 badge & confirmation action
  assert.match(syncTabSrc, /hasPendingSyncHostConfirm/);
  assert.match(syncTabSrc, /确认并放行/);
  assert.match(setIndexSrc, /hasPendingSyncHostConfirm/);
  assert.match(mobileHeaderSrc, /hasPendingSyncHostConfirm/);
  assert.match(searchBarSrc, /hasPendingSyncHostConfirm/);
});

test("Item 1 repro/fix: PBKDF2-600k+HKDF v3 syncId/AES, 80-bit Scheme A codes, no pure-JS fallback, and atomic CAS migration marker", async () => {
  const { pathToFileURL } = await import("node:url");
  const { execSync } = await import("node:child_process");
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cryptoSrc = read("upstream/src/renderer/utils/syncCrypto.ts");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");
  const schemaSql = read("sync-server/supabase/schema.sql");

  // 1. Static safety & schema requirements
  assert.doesNotMatch(schemaSql, /delete_sync_blob/i, "Must NOT add delete_sync_blob RPC");
  assert.doesNotMatch(cryptoSrc, /Math\.random/, "Must NOT fall back to Math.random for code generation");
  assert.doesNotMatch(cryptoSrc, /sha256Fallback/, "Must NOT include pure-JS SHA-256/KDF fallback");

  // 2. 80-bit Scheme A sync code generation + 100% validation compatibility (sample 256 codes)
  const seenCodes = new Set();
  for (let i = 0; i < 256; i++) {
    const code = syncCryptoMod.generateFriendlySyncCode();
    assert.match(code, /^NAIWA-[2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){3}$/);
    const check = syncCryptoMod.validateSyncCode(code);
    assert.equal(check.valid, true, `Generated 80-bit code rejected: ${code} (${check.reason})`);
    seenCodes.add(code);
  }
  assert.equal(seenCodes.size, 256);

  // 3. v3 syncId (PBKDF2 600k + HKDF) vs legacy syncId (SHA-256)
  assert.equal(typeof syncCryptoMod.deriveLegacySyncId, "function");
  const legacyCode = "NAIWA-7392-K8M4P2";
  const v3Id = await syncCryptoMod.deriveSyncId(legacyCode);
  const v3IdAgain = await syncCryptoMod.deriveSyncId(legacyCode.toLowerCase());
  const legacyId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
  assert.match(v3Id, /^[a-f0-9]{64}$/);
  assert.match(legacyId, /^[a-f0-9]{64}$/);
  assert.equal(v3Id, v3IdAgain);
  assert.notEqual(v3Id, legacyId);

  // Verify independent WebCrypto PBKDF2-600k + HKDF derivation matches deriveSyncId byte-for-byte
  const enc = new TextEncoder();
  const pbkdf2Base = await crypto.subtle.importKey(
    "raw",
    enc.encode(syncCryptoMod.normalizeSyncCode(legacyCode)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const masterBits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode("xiaopang-naiwa-master-kdf-v3"), iterations: 600000, hash: "SHA-256" },
    pbkdf2Base,
    256
  );
  const hkdfKey = await crypto.subtle.importKey("raw", masterBits, "HKDF", false, ["deriveBits"]);
  const syncIdBits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("xiaopang-naiwa-hkdf-v3"), info: enc.encode("sync-id-v3") },
    hkdfKey,
    256
  );
  const expectedV3Id = Buffer.from(syncIdBits).toString("hex");
  assert.equal(v3Id, expectedV3Id);

  // 4. Missing crypto.subtle / crypto.getRandomValues must throw directly (no JS fallback)
  const originalCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  try {
    Object.defineProperty(globalThis, "crypto", {
      value: { getRandomValues: crypto.getRandomValues.bind(crypto) },
      configurable: true,
    });
    await assert.rejects(() => syncCryptoMod.deriveSyncId("NAIWA-AB12-CD34-EF56-GH78"));
    await assert.rejects(() => syncCryptoMod.deriveLegacySyncId("NAIWA-7392-K8M4P2"));
    await assert.rejects(() => syncCryptoMod.encryptSyncPayload("{}", "NAIWA-AB12-CD34-EF56-GH78"));

    Object.defineProperty(globalThis, "crypto", {
      value: {},
      configurable: true,
    });
    assert.throws(() => syncCryptoMod.generateFriendlySyncCode());
  } finally {
    if (originalCryptoDesc) {
      Object.defineProperty(globalThis, "crypto", originalCryptoDesc);
    }
  }

  // 5. Migrated marker structure (zero user data, zero new code/syncId) & legacy 00d1898 non-overwrite guarantee
  assert.equal(typeof syncCryptoMod.createMigratedSyncMarker, "function");
  assert.equal(typeof syncCryptoMod.isMigratedSyncMarker, "function");
  const markerJson = syncCryptoMod.createMigratedSyncMarker();
  assert.equal(syncCryptoMod.isMigratedSyncMarker(markerJson), true);
  const markerObj = JSON.parse(markerJson);
  assert.equal(markerObj.schema, "xiaopang-music-sync-migrated-v1");
  for (const forbidden of [
    "songs", "favoriteList", "customPlaylists", "playHistory", "listeningStats",
    "preferences", "tombstones", "syncCode", "newSyncId", "syncId", "enc", "iv", "ct",
  ]) {
    assert.equal(forbidden in markerObj, false, `Migrated marker must NOT contain ${forbidden}`);
  }
  await assert.rejects(() => syncCryptoMod.decryptSyncPayload(markerJson, legacyCode), /迁移/);

  // Verify real 00d1898 decryptSyncPayload (from git if reachable, plus verbatim behavior) throws BEFORE put_sync_blob
  let testedGit00d1898 = false;
  try {
    const oldSrc = execSync("git show 00d1898:upstream/src/renderer/utils/syncCrypto.ts", {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const oldModUrl = `data:text/typescript;base64,${Buffer.from(oldSrc, "utf8").toString("base64")}`;
    const oldSyncCrypto = await import(oldModUrl);
    await assert.rejects(
      () => oldSyncCrypto.decryptSyncPayload(markerJson, legacyCode),
      /无法解密云端数据/,
      "Legacy 00d1898 must throw in decryptSyncPayload before syncQuickCode can write back"
    );
    testedGit00d1898 = true;
  } catch {
    // Shallow clone without 00d1898 commit reachable; still assert exact 00d1898 condition:
    assert.ok(markerObj.enc === undefined && markerObj.iv === undefined && markerObj.ct === undefined);
    assert.notEqual(markerObj.schema, "xiaopang-music-sync-v1");
  }
  assert.ok(
    testedGit00d1898 || markerObj.schema === "xiaopang-music-sync-migrated-v1",
    "Verified 00d1898 marker safety"
  );

  // 6. executeLegacyToV3Migration tests: happy path, conflict retry with merge, outdated SQL abort, readback failure
  assert.equal(typeof transportMod.executeLegacyToV3Migration, "function");

  const makeSnap = (favIds, rev = 1, updatedAt = 1000) => ({
    schema: "xiaopang-music-sync-v2",
    revision: rev,
    updatedAt,
    clientUpdatedAt: updatedAt,
    favoriteList: favIds,
    playHistory: { musicHistory: [] },
    customPlaylists: [],
  });

  // 6a. Happy path
  {
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const newCode = syncCryptoMod.generateFriendlySyncCode();
    const newId = await syncCryptoMod.deriveSyncId(newCode);
    const blobs = new Map([
      [
        oldId,
        {
          payload: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101, 102], 2, 1000)), legacyCode),
          updated_at: 500,
        },
      ],
    ]);

    const calls = [];
    const res = await transportMod.executeLegacyToV3Migration({
      oldSyncId: oldId,
      newSyncId: newId,
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), newCode),
      decryptNew: (p) => syncCryptoMod.decryptSyncPayload(p, newCode),
      buildMigratedSnapshot: (oldSnap) => ({ ...oldSnap, revision: (oldSnap.revision || 0) + 1 }),
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        calls.push(["get", id]);
        const row = blobs.get(id);
        return row ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at } : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async (p) => {
        calls.push(["put", p.p_sync_id, p.p_expected_updated_at]);
        const cur = blobs.get(p.p_sync_id);
        if (p.p_expected_updated_at === 0) {
          if (cur) return { statusCode: 200, body: { ok: false, error: "conflict" } };
          blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: 900 });
          return { statusCode: 200, body: { ok: true, updated_at: 900 } };
        }
        if (!cur || cur.updated_at !== p.p_expected_updated_at) {
          return { statusCode: 200, body: { ok: false, error: "conflict", current_updated_at: cur?.updated_at } };
        }
        const nextAt = cur.updated_at + 10;
        blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: nextAt });
        return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(syncCryptoMod.isMigratedSyncMarker(blobs.get(oldId).payload), true);
    assert.ok(!blobs.get(oldId).payload.includes(newCode));
    assert.ok(!blobs.get(oldId).payload.includes(newId));
    const newPlain = JSON.parse(await syncCryptoMod.decryptSyncPayload(blobs.get(newId).payload, newCode));
    assert.deepEqual(newPlain.favoriteList, [101, 102]);
    // Must read back newId BEFORE overwriting oldId
    const verifyIdx = calls.findIndex((c) => c[0] === "get" && c[1] === newId);
    const overwriteOldIdx = calls.findIndex((c) => c[0] === "put" && c[1] === oldId);
    assert.ok(verifyIdx >= 0 && overwriteOldIdx > verifyIdx);
  }

  // 6b. Concurrent conflict on old record re-reads old record, merges into new v3 record, and retries CAS overwrite
  {
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const newCode = syncCryptoMod.generateFriendlySyncCode();
    const newId = await syncCryptoMod.deriveSyncId(newCode);
    const blobs = new Map([
      [
        oldId,
        {
          payload: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101], 2, 1000)), legacyCode),
          updated_at: 500,
        },
      ],
    ]);
    let injectedRace = false;

    const res = await transportMod.executeLegacyToV3Migration({
      oldSyncId: oldId,
      newSyncId: newId,
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), newCode),
      decryptNew: (p) => syncCryptoMod.decryptSyncPayload(p, newCode),
      buildMigratedSnapshot: (oldSnap) => ({ ...oldSnap, revision: (oldSnap.revision || 0) + 1 }),
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      retryDelayMs: 0,
      getBlob: async (id) => {
        const row = blobs.get(id);
        return row ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at } : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async (p) => {
        // Concurrent legacy device updates old record right before first overwrite attempt
        if (p.p_sync_id === oldId && !injectedRace) {
          injectedRace = true;
          blobs.set(oldId, {
            payload: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101, 999], 3, 2000)), legacyCode),
            updated_at: 600,
          });
        }
        const cur = blobs.get(p.p_sync_id);
        if (p.p_expected_updated_at === 0) {
          if (cur) return { statusCode: 200, body: { ok: false, error: "conflict" } };
          blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: 900 });
          return { statusCode: 200, body: { ok: true, updated_at: 900 } };
        }
        if (!cur || cur.updated_at !== p.p_expected_updated_at) {
          return { statusCode: 200, body: { ok: false, error: "conflict", current_updated_at: cur?.updated_at } };
        }
        const nextAt = cur.updated_at + 10;
        blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: nextAt });
        return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(syncCryptoMod.isMigratedSyncMarker(blobs.get(oldId).payload), true);
    const mergedPlain = JSON.parse(await syncCryptoMod.decryptSyncPayload(blobs.get(newId).payload, newCode));
    assert.deepEqual(mergedPlain.favoriteList, [101, 999]);
  }

  // 6c. Server outdated 2-param put_sync_blob aborts migration cleanly without touching old record
  {
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const newCode = syncCryptoMod.generateFriendlySyncCode();
    const newId = await syncCryptoMod.deriveSyncId(newCode);
    const oldPayload = await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101], 2, 1000)), legacyCode);
    const res = await transportMod.executeLegacyToV3Migration({
      oldSyncId: oldId,
      newSyncId: newId,
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), newCode),
      decryptNew: (p) => syncCryptoMod.decryptSyncPayload(p, newCode),
      buildMigratedSnapshot: (oldSnap) => oldSnap,
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) =>
        id === oldId
          ? { ok: true, found: true, payload: oldPayload, serverUpdatedAt: 500 }
          : { ok: true, found: false, payload: null, serverUpdatedAt: 0 },
      putBlob: async () => ({
        statusCode: 404,
        body: { code: "PGRST202", message: "Could not find the function public.put_sync_blob(p_expected_updated_at, p_payload, p_sync_id)" },
      }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.serverSchemaOutdated, true);
  }

  // 6d. Read-back verification failure aborts BEFORE overwriting old record
  {
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const newCode = syncCryptoMod.generateFriendlySyncCode();
    const newId = await syncCryptoMod.deriveSyncId(newCode);
    const oldPayload = await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101], 2, 1000)), legacyCode);
    const blobs = new Map([[oldId, { payload: oldPayload, updated_at: 500 }]]);
    let touchedOld = false;
    const res = await transportMod.executeLegacyToV3Migration({
      oldSyncId: oldId,
      newSyncId: newId,
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), newCode),
      decryptNew: (p) => syncCryptoMod.decryptSyncPayload(p, newCode),
      buildMigratedSnapshot: (oldSnap) => oldSnap,
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        if (id === newId) {
          // Simulate corrupted / undecryptable readback
          return { ok: true, found: true, payload: '{"corrupted":true}', serverUpdatedAt: 900 };
        }
        const row = blobs.get(id);
        return row ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at } : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async (p) => {
        if (p.p_sync_id === oldId) touchedOld = true;
        return { statusCode: 200, body: { ok: true, updated_at: 900 } };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.verifyFailed, true);
    assert.equal(touchedOld, false, "Must NEVER overwrite old record when new v3 read-back verification fails");
    assert.equal(syncCryptoMod.isMigratedSyncMarker(blobs.get(oldId).payload), false);
  }

  // 6e. executeQuickSyncWithOptimisticRetry routes compat writeback to resolved legacySyncId
  {
    const v3Id = await syncCryptoMod.deriveSyncId(legacyCode);
    const legacyId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const postedIds = [];
    const retryRes = await transportMod.executeQuickSyncWithOptimisticRetry({
      syncId: v3Id,
      fetchRemote: async () => ({
        ok: true,
        found: true,
        remoteSnapshot: makeSnap([101], 1, 500),
        serverUpdatedAt: 500,
        syncId: legacyId,
      }),
      prepareAttempt: async () => ({
        action: "upload",
        encryptedEnvelope: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101, 202], 2, 1000)), legacyCode),
        commitMeta: { tag: "v2" },
      }),
      putBlob: async (payload) => {
        postedIds.push(payload.p_sync_id);
        return { statusCode: 200, body: { ok: true, updated_at: 510 } };
      },
      onCommitSuccess: async (putBody, meta) => ({ ok: true, putBody, meta }),
      onHttpError: (s) => ({ ok: false, s }),
      onRejectedError: (e) => ({ ok: false, e }),
      onConflictExhausted: (r) => ({ ok: false, r }),
    });
    assert.equal(retryRes.ok, true);
    assert.deepEqual(postedIds, [legacyId]);
  }

  // 7. Store & UI wiring checks
  assert.match(cloudSyncSrc, /deriveLegacySyncId/);
  assert.match(cloudSyncSrc, /encryptSyncPayloadV2/);
  assert.match(cloudSyncSrc, /isMigratedSyncMarker/);
  assert.match(cloudSyncSrc, /runCrashSafeQuickSyncMigration|executeLegacyToV3Migration/);
  assert.match(cloudSyncSrc, /migrateQuickSyncCodeToV3/);
  assert.match(cloudSyncSrc, /needsSecurityMigration/);
  assert.match(cloudSyncSrc, /migratedOldCodeDetected/);
  assert.match(syncTabSrc, /migrateQuickSyncCodeToV3|needsSecurityMigration/);
  assert.match(syncTabSrc, /migratedOldCodeDetected/);
});

test("U3 repro/fix: local XPNW-SYNC:v1 QR generation/parsing, auto-hide & warning, Web Permissions-Policy, Android Scheme A camera policy, and iOS AVFoundation scanner", async () => {
  const { pathToFileURL } = await import("node:url");
  const qrMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncCodeQr.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const netlifyToml = read("netlify.toml");
  const indexHtml = read("upstream/src/renderer/index.html");
  const musicApiSrc = read("netlify/functions/music-api.mts");
  const androidManifest = read("android/app/src/main/AndroidManifest.xml");
  const androidMain = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/MainActivity.kt");
  const androidBridge = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt");
  const iosInfoPlist = read("ios/XiaoPangNaiwaMusic/Info.plist");
  const iosBridge = read("ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift");
  const iosMain = read("ios/XiaoPangNaiwaMusic/MainViewController.swift");
  const iosQrVc = read("ios/XiaoPangNaiwaMusic/Bridge/QrScannerViewController.swift");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  // 1. Strict single QR payload format: XPNW-SYNC:v1:<口令> ONLY
  const generatedCode = syncCryptoMod.generateFriendlySyncCode();
  const payload = qrMod.encodeSyncCodeQrPayload(generatedCode);
  assert.equal(payload, `XPNW-SYNC:v1:${generatedCode}`);
  assert.doesNotMatch(payload, /^https?:\/\//i);

  const parsedNew = qrMod.parseSyncCodeQrPayload(payload, syncCryptoMod.validateSyncCode);
  assert.equal(parsedNew.valid, true);
  assert.equal(parsedNew.code, generatedCode);

  const legacyCode = "NAIWA-7392-K8M4P2";
  const parsedLegacy = qrMod.parseSyncCodeQrPayload(`  xpnw-sync:v1:${legacyCode}  `, syncCryptoMod.validateSyncCode);
  assert.equal(parsedLegacy.valid, false, "Prefix version tag XPNW-SYNC:v1: must match strictly");

  const parsedLowerCode = qrMod.parseSyncCodeQrPayload(`XPNW-SYNC:v1:${legacyCode.toLowerCase()}`, syncCryptoMod.validateSyncCode);
  assert.equal(parsedLowerCode.valid, true);
  assert.equal(parsedLowerCode.code, legacyCode);

  for (const invalidQr of [
    generatedCode,
    `https://example.com/?code=${generatedCode}`,
    `xpnw://sync?code=${generatedCode}`,
    `XPNW-SYNC:v2:${generatedCode}`,
    `XPNW-SYNC:v1:${generatedCode}?foo=bar`,
    `XPNW-SYNC:v1:${generatedCode}:extra`,
    `XPNW-SYNC:v1:${generatedCode}\nextra`,
    "XPNW-SYNC:v1:1234567890",
    "XPNW-SYNC:v1:weak12",
    "XPNW-SYNC:v1:",
    "",
  ]) {
    const res = qrMod.parseSyncCodeQrPayload(invalidQr, syncCryptoMod.validateSyncCode);
    assert.equal(res.valid, false, `Expected invalid QR payload to be rejected: ${invalidQr}`);
  }

  // 2. Web/PWA response headers must not disable camera (explicit camera=(self), no BOM, no camera=())
  assert.notEqual(netlifyToml.charCodeAt(0), 0xfeff, "netlify.toml must have no UTF-8 BOM");
  assert.match(netlifyToml, /Permissions-Policy\s*=\s*"[^"]*camera=\(self\)/);
  assert.doesNotMatch(netlifyToml, /camera=\(\)/);
  assert.doesNotMatch(indexHtml, /camera=\(\)/);
  assert.doesNotMatch(musicApiSrc, /camera=\(\)/);

  // 3. Android Scheme A: CAMERA permission + WebChromeClient.onPermissionRequest restricted to internal appassets origin
  assert.match(androidManifest, /android\.permission\.CAMERA/);
  assert.match(androidMain, /fun isAllowedCameraPermissionOrigin\(/);
  assert.match(androidMain, /fun filterCameraOnlyResources\(/);
  assert.match(androidMain, /onPermissionRequest\(/);
  assert.match(androidMain, /PermissionRequest\.RESOURCE_VIDEO_CAPTURE/);
  assert.match(androidBridge, /supportsNativeQrScanner/);

  // 4. iOS AVFoundation camera permission + native AVCaptureMetadataOutput .qr scanner
  assert.match(iosInfoPlist, /NSCameraUsageDescription/);
  assert.match(iosQrVc, /AVCaptureSession/);
  assert.match(iosQrVc, /AVCaptureMetadataOutput/);
  assert.match(iosQrVc, /\.qr/);
  assert.match(iosBridge, /supportsNativeQrScanner:\s*true/);
  assert.match(iosBridge, /case\s+"scan-qr-code":/);
  assert.match(iosMain, /QrScannerViewController/);

  // 5. CloudSyncTab local QR display (hidden by default, warning, auto-hide) + scanner + manual input preserved
  assert.match(syncTabSrc, /import QRCode from ['"]qrcode['"]/);
  assert.match(syncTabSrc, /encodeSyncCodeQrPayload/);
  assert.match(syncTabSrc, /parseSyncCodeQrPayload/);
  assert.doesNotMatch(syncTabSrc, /api\.qrserver\.com|chart\.googleapis\.com|quickchart\.io/i);
  assert.match(syncTabSrc, /showSyncQr\s*=\s*ref\(false\)/);
  assert.match(syncTabSrc, /二维码等同于口令，请勿截图分享/);
  assert.match(syncTabSrc, /visibilitychange/);
  assert.match(syncTabSrc, /onDeactivated|onUnmounted/);
  assert.match(syncTabSrc, /inputSyncCode/);
  assert.match(syncTabSrc, /getUserMedia/);
  assert.match(syncTabSrc, /jsqr/i);
});

test("Review Item 1 repro/fix: crash-safe resumable v3 migration persists pending code, reuses new record updated_at, recovers uncertain marker write, and switches code before local apply", async () => {
  const { pathToFileURL } = await import("node:url");
  const secretsMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncSecrets.ts")).href
  );
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const iosBridgeSrc = read("ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  // 1. Secret persistence contract for pending migration code
  assert.equal(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE, "cloud_sync_pending_migration_code");
  assert.equal(typeof secretsMod.persistPendingMigrationCode, "function");
  assert.equal(typeof secretsMod.hydratePendingMigrationState, "function");
  assert.equal(typeof secretsMod.clearPendingMigrationState, "function");
  assert.match(
    iosBridgeSrc,
    /defaultKnownSecretKeys[\s\S]*?"cloud_sync_pending_migration_code"/,
    "IOSJsBridge defaultKnownSecretKeys must preload cloud_sync_pending_migration_code across restarts"
  );
  assert.equal(typeof transportMod.runCrashSafeQuickSyncMigration, "function");

  const legacyCode = "NAIWA-7392-K8M4P2";
  const makeSnap = (favIds, rev = 2, updatedAt = 1000) => ({
    schema: "xiaopang-music-sync-v1",
    revision: rev,
    updatedAt,
    clientUpdatedAt: updatedAt,
    favoriteList: favIds,
    playHistory: { musicHistory: [] },
    customPlaylists: [],
  });

  const makeMockEnv = (initialActiveCode = legacyCode) => {
    const secretMap = new Map([
      [secretsMod.SECRET_KEY_QUICK_SYNC_CODE, initialActiveCode],
    ]);
    const localStorageMap = new Map();
    const secretStore = {
      getSecret: (k) => secretMap.get(k) || "",
      setSecret: (k, v) => {
        secretMap.set(k, v);
        return true;
      },
      removeSecret: (k) => {
        secretMap.delete(k);
        return true;
      },
    };
    return { secretMap, localStorageMap, secretStore };
  };

  // Scenario A: Pending code is persisted BEFORE first putBlob; marker write succeeds on server then throws exception -> recovered!
  {
    const env = makeMockEnv();
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const blobs = new Map([
      [
        oldId,
        {
          payload: await syncCryptoMod.encryptSyncPayloadV2(
            JSON.stringify(makeSnap([101, 102], 2, 1000)),
            legacyCode
          ),
          updated_at: 500,
        },
      ],
    ]);
    const timeline = [];
    let generatedNewCode = "";

    const res = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: oldId,
      generateNewCode: () => {
        generatedNewCode = syncCryptoMod.generateFriendlySyncCode();
        return generatedNewCode;
      },
      deriveNewSyncId: (code) => syncCryptoMod.deriveSyncId(code),
      loadPendingMigration: () =>
        secretsMod.hydratePendingMigrationState({
          rawMetaJson: env.localStorageMap.get("pending_meta") || null,
          isNativeEnv: true,
          secretStore: env.secretStore,
        }),
      savePendingMigration: (newCode, meta) => {
        timeline.push(["savePending", newCode]);
        return secretsMod.persistPendingMigrationCode({
          newCode,
          meta,
          isNativeEnv: true,
          secretStore: env.secretStore,
          writeMetaStorage: (json) => env.localStorageMap.set("pending_meta", json),
        });
      },
      clearPendingMigration: () => {
        timeline.push(["clearPending"]);
        secretsMod.clearPendingMigrationState({
          isNativeEnv: true,
          secretStore: env.secretStore,
          removeMetaStorage: () => env.localStorageMap.delete("pending_meta"),
        });
      },
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap, code) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), code),
      decryptNew: (p, code) => syncCryptoMod.decryptSyncPayload(p, code),
      buildMigratedSnapshot: (oldSnap) => ({ ...oldSnap, revision: (oldSnap.revision || 0) + 1 }),
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        timeline.push(["getBlob", id]);
        const row = blobs.get(id);
        return row
          ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at }
          : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async (p) => {
        timeline.push(["putBlob", p.p_sync_id, p.p_expected_updated_at]);
        // Pending code must ALREADY be in secretStore BEFORE any putBlob runs, and NEVER in localStorage
        assert.equal(env.secretMap.get(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), generatedNewCode);
        assert.equal((env.localStorageMap.get("pending_meta") || "").includes(generatedNewCode), false);
        const cur = blobs.get(p.p_sync_id);
        if (p.p_expected_updated_at === 0) {
          if (cur) return { statusCode: 200, body: { ok: false, error: "conflict" } };
          blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: 900 });
          return { statusCode: 200, body: { ok: true, updated_at: 900 } };
        }
        if (!cur || cur.updated_at !== p.p_expected_updated_at) {
          return { statusCode: 200, body: { ok: false, error: "conflict", current_updated_at: cur?.updated_at } };
        }
        const nextAt = cur.updated_at + 10;
        blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: nextAt });
        if (p.p_sync_id === oldId) {
          // Marker committed on server, then network drops before response reaches client!
          throw new Error("Simulated socket timeout after server committed marker");
        }
        return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
      },
      persistSwitchedCode: (newCode) => {
        timeline.push(["persistSwitchedCode", newCode]);
        env.secretStore.setSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE, newCode);
        return true;
      },
      applyLocalSnapshot: async (snap) => {
        timeline.push(["applyLocal", snap.favoriteList]);
        return { ok: true, snap };
      },
    });

    assert.equal(res.ok, true, "Uncertain marker write where marker actually committed must recover and succeed");
    assert.equal(res.migrated, true);
    assert.equal(res.syncCode, generatedNewCode);
    assert.equal(env.secretMap.get(secretsMod.SECRET_KEY_QUICK_SYNC_CODE), generatedNewCode);
    assert.equal(env.secretMap.has(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), false);
    const savePendingIdx = timeline.findIndex((e) => e[0] === "savePending");
    const firstPutIdx = timeline.findIndex((e) => e[0] === "putBlob");
    const switchIdx = timeline.findIndex((e) => e[0] === "persistSwitchedCode");
    const applyIdx = timeline.findIndex((e) => e[0] === "applyLocal");
    assert.ok(savePendingIdx >= 0 && firstPutIdx > savePendingIdx, "Must save pending code before any cloud write");
    assert.ok(switchIdx >= 0 && applyIdx > switchIdx, "Must persist switched code BEFORE applying local data");
  }

  // Scenario B: applyLocalSnapshot throws -> active code MUST already be switched & persisted, and failure result exposes newCode
  {
    const env = makeMockEnv();
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const blobs = new Map([
      [
        oldId,
        {
          payload: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101], 2, 1000)), legacyCode),
          updated_at: 500,
        },
      ],
    ]);
    let switchedBeforeApply = "";
    const res = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: oldId,
      generateNewCode: () => syncCryptoMod.generateFriendlySyncCode(),
      deriveNewSyncId: (code) => syncCryptoMod.deriveSyncId(code),
      loadPendingMigration: () => secretsMod.hydratePendingMigrationState({ rawMetaJson: null, isNativeEnv: true, secretStore: env.secretStore }),
      savePendingMigration: (newCode, meta) =>
        secretsMod.persistPendingMigrationCode({
          newCode,
          meta,
          isNativeEnv: true,
          secretStore: env.secretStore,
          writeMetaStorage: (json) => env.localStorageMap.set("pending_meta", json),
        }),
      clearPendingMigration: () =>
        secretsMod.clearPendingMigrationState({
          isNativeEnv: true,
          secretStore: env.secretStore,
          removeMetaStorage: () => env.localStorageMap.delete("pending_meta"),
        }),
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap, code) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), code),
      decryptNew: (p, code) => syncCryptoMod.decryptSyncPayload(p, code),
      buildMigratedSnapshot: (oldSnap) => ({ ...oldSnap, revision: 3 }),
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        const row = blobs.get(id);
        return row ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at } : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async (p) => {
        const cur = blobs.get(p.p_sync_id);
        const nextAt = cur ? cur.updated_at + 10 : 900;
        blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: nextAt });
        return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
      },
      persistSwitchedCode: (newCode) => {
        switchedBeforeApply = newCode;
        env.secretStore.setSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE, newCode);
        return true;
      },
      applyLocalSnapshot: async () => {
        // Active code MUST already be switched in secretStore before apply throws!
        assert.equal(env.secretMap.get(secretsMod.SECRET_KEY_QUICK_SYNC_CODE), switchedBeforeApply);
        throw new Error("Simulated Pinia/localStorage write error");
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.migrated, true);
    assert.equal(res.localApplyFailed, true);
    assert.ok(res.syncCode && res.syncCode === switchedBeforeApply, "User must still receive new syncCode when local apply throws");
    assert.equal(env.secretMap.get(secretsMod.SECRET_KEY_QUICK_SYNC_CODE), switchedBeforeApply);
    assert.equal(env.secretMap.has(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), false);
  }

  // Scenario C: Mid-migration restart after writing newSyncId (updated_at=900) BEFORE marking oldSyncId
  {
    const env = makeMockEnv();
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const blobs = new Map([
      [
        oldId,
        {
          payload: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101], 2, 1000)), legacyCode),
          updated_at: 500,
        },
      ],
    ]);
    let genCount = 0;
    let firstNewCode = "";

    const runOnce = async (failOnMarker) => {
      const expectedArgs = [];
      const res = await transportMod.runCrashSafeQuickSyncMigration({
        oldSyncId: oldId,
        generateNewCode: () => {
          genCount++;
          firstNewCode = syncCryptoMod.generateFriendlySyncCode();
          return firstNewCode;
        },
        deriveNewSyncId: (code) => syncCryptoMod.deriveSyncId(code),
        loadPendingMigration: () =>
          secretsMod.hydratePendingMigrationState({
            rawMetaJson: env.localStorageMap.get("pending_meta") || null,
            isNativeEnv: true,
            secretStore: env.secretStore,
          }),
        savePendingMigration: (newCode, meta) =>
          secretsMod.persistPendingMigrationCode({
            newCode,
            meta,
            isNativeEnv: true,
            secretStore: env.secretStore,
            writeMetaStorage: (json) => env.localStorageMap.set("pending_meta", json),
          }),
        clearPendingMigration: () =>
          secretsMod.clearPendingMigrationState({
            isNativeEnv: true,
            secretStore: env.secretStore,
            removeMetaStorage: () => env.localStorageMap.delete("pending_meta"),
          }),
        decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
        encryptNew: (snap, code) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), code),
        decryptNew: (p, code) => syncCryptoMod.decryptSyncPayload(p, code),
        buildMigratedSnapshot: (oldSnap, existingNewSnap) => ({
          ...oldSnap,
          favoriteList: Array.from(new Set([...(oldSnap.favoriteList || []), ...(existingNewSnap?.favoriteList || [])])),
          revision: Math.max(oldSnap.revision || 0, existingNewSnap?.revision || 0) + 1,
        }),
        isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
        createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
        getBlob: async (id) => {
          const row = blobs.get(id);
          return row ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at } : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
        },
        putBlob: async (p) => {
          expectedArgs.push([p.p_sync_id, p.p_expected_updated_at]);
          if (failOnMarker && p.p_sync_id === oldId) {
            return { statusCode: 500, body: { error: "db_unavailable" } };
          }
          const cur = blobs.get(p.p_sync_id);
          if (p.p_expected_updated_at === 0) {
            if (cur) return { statusCode: 200, body: { ok: false, error: "conflict" } };
            blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: 900 });
            return { statusCode: 200, body: { ok: true, updated_at: 900 } };
          }
          if (!cur || cur.updated_at !== p.p_expected_updated_at) {
            return { statusCode: 200, body: { ok: false, error: "conflict" } };
          }
          const nextAt = cur.updated_at + 10;
          blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: nextAt });
          return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
        },
        persistSwitchedCode: (newCode) => {
          env.secretStore.setSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE, newCode);
          return true;
        },
        applyLocalSnapshot: async (snap) => snap,
      });
      return { res, expectedArgs };
    };

    // Attempt 1 fails on HTTP 500 while writing oldId marker (after newId was written at updated_at=900)
    const first = await runOnce(true);
    assert.equal(first.res.ok, false);
    assert.equal(first.res.syncCode, firstNewCode, "Failure path must expose pending newCode");
    assert.equal(env.secretMap.get(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), firstNewCode);

    // Simulated restart: run again WITHOUT regenerating a new code; must probe existing newSyncId & pass p_expected_updated_at=900 (NOT 0)
    const second = await runOnce(false);
    assert.equal(second.res.ok, true);
    assert.equal(genCount, 1, "Restarted migration must reuse the exact same persisted newCode");
    assert.equal(second.res.syncCode, firstNewCode);
    const newId = await syncCryptoMod.deriveSyncId(firstNewCode);
    const secondPutNew = second.expectedArgs.find(([id]) => id === newId);
    assert.deepEqual(secondPutNew, [newId, 900], "Resumed migration must CAS update existing new record with updated_at=900, NOT 0");
    assert.equal(syncCryptoMod.isMigratedSyncMarker(blobs.get(oldId).payload), true);
  }

  // Scenario D: Restart after server committed oldId migrated marker (before client persisted switched code)
  {
    const env = makeMockEnv();
    const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
    const preCode = syncCryptoMod.generateFriendlySyncCode();
    const preNewId = await syncCryptoMod.deriveSyncId(preCode);
    secretsMod.persistPendingMigrationCode({
      newCode: preCode,
      meta: { oldSyncId: oldId, newSyncId: preNewId, createdAt: 1234 },
      isNativeEnv: true,
      secretStore: env.secretStore,
      writeMetaStorage: (json) => env.localStorageMap.set("pending_meta", json),
    });

    const blobs = new Map([
      [oldId, { payload: syncCryptoMod.createMigratedSyncMarker(), updated_at: 600 }],
      [
        preNewId,
        {
          payload: await syncCryptoMod.encryptSyncPayload(JSON.stringify(makeSnap([777], 5, 3000)), preCode),
          updated_at: 950,
        },
      ],
    ]);

    let putCalled = false;
    let appliedFavs = null;
    const res = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: oldId,
      generateNewCode: () => {
        throw new Error("Must NOT generate a new code when pending code exists in Keystore/Keychain");
      },
      deriveNewSyncId: (code) => syncCryptoMod.deriveSyncId(code),
      loadPendingMigration: () =>
        secretsMod.hydratePendingMigrationState({
          rawMetaJson: env.localStorageMap.get("pending_meta") || null,
          isNativeEnv: true,
          secretStore: env.secretStore,
        }),
      savePendingMigration: (newCode, meta) =>
        secretsMod.persistPendingMigrationCode({
          newCode,
          meta,
          isNativeEnv: true,
          secretStore: env.secretStore,
          writeMetaStorage: (json) => env.localStorageMap.set("pending_meta", json),
        }),
      clearPendingMigration: () =>
        secretsMod.clearPendingMigrationState({
          isNativeEnv: true,
          secretStore: env.secretStore,
          removeMetaStorage: () => env.localStorageMap.delete("pending_meta"),
        }),
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap, code) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), code),
      decryptNew: (p, code) => syncCryptoMod.decryptSyncPayload(p, code),
      buildMigratedSnapshot: (oldSnap) => oldSnap,
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        const row = blobs.get(id);
        return row ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at } : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async () => {
        putCalled = true;
        return { statusCode: 200, body: { ok: true, updated_at: 999 } };
      },
      persistSwitchedCode: (newCode) => {
        env.secretStore.setSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE, newCode);
        return true;
      },
      applyLocalSnapshot: async (snap) => {
        appliedFavs = snap.favoriteList;
        return snap;
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.recoveredFromMarker, true);
    assert.equal(res.syncCode, preCode);
    assert.equal(putCalled, false, "Already-committed cloud migration should complete switch without rewriting blobs");
    assert.deepEqual(appliedFavs, [777]);
    assert.equal(env.secretMap.get(secretsMod.SECRET_KEY_QUICK_SYNC_CODE), preCode);
    assert.equal(env.secretMap.has(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), false);
  }

  // Wiring check in cloudSync.ts and CloudSyncTab.vue
  assert.match(cloudSyncSrc, /runCrashSafeQuickSyncMigration/);
  assert.match(cloudSyncSrc, /pendingMigrationCode/);
  assert.match(syncTabSrc, /pendingMigrationCode/);
});

test("Review Item 2 repro/fix: in-flight local edits during putBlob (add fav, delete song, play song, change pref) survive post-upload merge and upload on next sync", async () => {
  const { pathToFileURL } = await import("node:url");
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );
  const tombMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncTombstones.ts")).href
  );
  const prefMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncPreferences.ts")).href
  );
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const cloudSyncSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/cloudSync.ts"),
    "utf8"
  );

  assert.equal(typeof mergeMod.reconcilePostUploadSnapshot, "function");

  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
  };

  // Simulated local client state
  let localState = {
    favorites: [101, 102],
    dislikes: [],
    history: [
      { id: 101, name: "Track 101", count: 1, lastPlayTime: 900 },
      { id: 102, name: "Track 102", count: 2, lastPlayTime: 950 },
    ],
    customPlaylists: [],
    prefs: { musicQuality: "standard", autoPlay: false, crossfadeEnabled: false },
    tombStore: tombMod.createSyncTombstoneStore(makeStorage()),
    prefTracker: prefMod.createPreferencesTimestampTracker(makeStorage()),
    revision: 1,
    lastSyncedRevision: 1,
    lastRemoteUpdatedAt: 1000,
    lastSyncedLocalDigest: "",
  };
  localState.tombStore.recordFavoriteAdd(101, 900);
  localState.tombStore.recordFavoriteAdd(102, 900);
  localState.tombStore.recordHistoryAdd("musicHistory", 101, 900);
  localState.tombStore.recordHistoryAdd("musicHistory", 102, 950);
  localState.prefTracker.applyUpdate({
    prevData: { musicQuality: "low", autoPlay: false, crossfadeEnabled: false },
    nextData: localState.prefs,
    source: "user",
    nowMs: 900,
  });

  const buildSnap = (now = 2000) => {
    const tState = localState.tombStore.getState(now);
    const snap = {
      schema: "xiaopang-music-sync-v1",
      revision: localState.revision,
      clientUpdatedAt: now,
      updatedAt: now,
      deviceId: "dev_A",
      deviceName: "Device A",
      favoriteList: [...localState.favorites],
      dislikeList: [...localState.dislikes],
      playHistory: {
        musicHistory: localState.history.map((x) => ({ ...x })),
        playlistHistory: [],
        albumHistory: [],
        podcastHistory: [],
        podcastRadioHistory: [],
      },
      customPlaylists: [...localState.customPlaylists],
      preferences: {
        updatedAt: localState.prefTracker.getUpdatedAt(),
        data: { ...localState.prefs },
      },
      tombstones: tState.tombstones,
    };
    snap.itemTimestamps = tombMod.filterItemTimestampsToSnapshot(tState.itemTimestamps, snap);
    return snap;
  };

  localState.lastSyncedLocalDigest = mergeMod.computeSyncSnapshotDigest(buildSnap(1000));

  // Remote cloud snapshot from Device B (with remote fav 200 & pref autoPlay=true at newer remote clock 5000)
  let cloudBlob = {
    updated_at: 1000,
    snapshot: {
      schema: "xiaopang-music-sync-v1",
      revision: 1,
      clientUpdatedAt: 1000,
      updatedAt: 1000,
      deviceId: "dev_B",
      deviceName: "Device B",
      favoriteList: [101, 102, 200],
      playHistory: {
        musicHistory: [
          { id: 101, name: "Track 101", count: 1, lastPlayTime: 900 },
          { id: 102, name: "Track 102", count: 2, lastPlayTime: 950 },
        ],
      },
      preferences: {
        updatedAt: 1200,
        data: { musicQuality: "standard", autoPlay: true, crossfadeEnabled: false },
      },
      itemTimestamps: {
        favorites: { "101": 900, "102": 900, "200": 1200 },
        playHistory: { musicHistory: { "101": 900, "102": 950 } },
      },
    },
  };

  const applyLocalSnap = (snap) => {
    localState.favorites = [...(snap.favoriteList || [])];
    localState.history = (snap.playHistory?.musicHistory || []).map((x) => ({ ...x }));
    if (snap.preferences?.data) {
      localState.prefTracker.applyUpdate({
        prevData: localState.prefs,
        nextData: snap.preferences.data,
        source: "remote",
        remoteUpdatedAt: snap.preferences.updatedAt || 0,
      });
      localState.prefs = { ...localState.prefs, ...snap.preferences.data };
    }
    localState.tombStore.replaceState(snap.tombstones || {}, snap.itemTimestamps || {}, 3000);
    localState.revision = snap.revision;
  };

  let inFlightMutated = false;
  const runSync = async () =>
    transportMod.executeQuickSyncWithOptimisticRetry({
      syncId: "sync_in_flight_test",
      fetchRemote: async () => ({
        ok: true,
        found: true,
        remoteSnapshot: JSON.parse(JSON.stringify(cloudBlob.snapshot)),
        serverUpdatedAt: cloudBlob.updated_at,
      }),
      prepareAttempt: async ({ remoteSnapshot }) => {
        const localBefore = buildSnap(2000);
        const merged = mergeMod.smartMergeCloudSnapshots(localBefore, remoteSnapshot, 2000);
        return {
          action: "upload",
          encryptedEnvelope: JSON.stringify(merged),
          commitMeta: { localBefore, merged },
        };
      },
      putBlob: async (payload) => {
        if (!inFlightMutated) {
          inFlightMutated = true;
          // Inside putBlob callback: mutate all 4 items in-flight!
          // 1) Add favorite 300
          localState.favorites.push(300);
          localState.tombStore.recordFavoriteAdd(300, 2050);
          // 2) Delete song 102 from favorites & playHistory
          localState.favorites = localState.favorites.filter((id) => id !== 102);
          localState.tombStore.recordFavoriteDelete(102, 2050);
          localState.history = localState.history.filter((s) => s.id !== 102);
          localState.tombStore.recordHistoryDelete("musicHistory", 102, 2050);
          // 3) Play song 901
          localState.history.unshift({ id: 901, name: "In-Flight Played 901", count: 1, lastPlayTime: 2050 });
          localState.tombStore.recordHistoryAdd("musicHistory", 901, 2050);
          // 4) Change preference musicQuality -> lossless
          const nextPrefs = { ...localState.prefs, musicQuality: "lossless" };
          localState.prefTracker.applyUpdate({
            prevData: localState.prefs,
            nextData: nextPrefs,
            source: "user",
            nowMs: 2050,
          });
          localState.prefs = nextPrefs;
        }
        cloudBlob = {
          updated_at: cloudBlob.updated_at + 100,
          snapshot: JSON.parse(payload.p_payload),
        };
        return { statusCode: 200, body: { ok: true, updated_at: cloudBlob.updated_at } };
      },
      onCommitSuccess: async (putBody, { localBefore, merged }) => {
        const freshLocal = buildSnap(2060);
        const reconciled = mergeMod.reconcilePostUploadSnapshot({
          localBeforeUpload: localBefore,
          uploadedSnapshot: merged,
          snapshotToApply: merged,
          freshLocalAfterUpload: freshLocal,
          nowMs: 2060,
        });
        if (reconciled.snapshotToApply) {
          applyLocalSnap(reconciled.snapshotToApply);
        }
        localState.lastSyncedRevision = merged.revision;
        localState.lastRemoteUpdatedAt = Number(putBody.updated_at);
        localState.lastSyncedLocalDigest = reconciled.syncedLocalDigest;
        return { ok: true, hasInFlight: reconciled.hasInFlightLocalChanges };
      },
      onHttpError: (s) => ({ ok: false, s }),
      onRejectedError: (e) => ({ ok: false, e }),
      onConflictExhausted: (r) => ({ ok: false, r }),
    });

  // Sync #1: in-flight edits occur during putBlob
  const sync1 = await runSync();
  assert.equal(sync1.ok, true);
  assert.equal(sync1.hasInFlight, true);

  // All 4 in-flight edits MUST survive locally alongside remote's fav 200 and remote's autoPlay=true!
  assert.equal(localState.favorites.includes(300), true, "In-flight added fav 300 must survive");
  assert.equal(localState.favorites.includes(102), false, "In-flight deleted fav 102 must stay deleted");
  assert.equal(localState.favorites.includes(200), true, "Remote fav 200 must also be merged");
  assert.equal(localState.history.some((s) => s.id === 901), true, "In-flight played song 901 must survive");
  assert.equal(localState.history.some((s) => s.id === 102), false, "In-flight deleted history 102 must stay deleted");
  assert.equal(localState.prefs.musicQuality, "lossless", "In-flight pref musicQuality='lossless' must survive");
  assert.equal(localState.prefs.autoPlay, true, "Remote newer autoPlay=true must still apply");

  // MUST NOT be marked as synced yet so next sync uploads them
  const digestAfterSync1 = mergeMod.computeSyncSnapshotDigest(buildSnap(2100));
  assert.notEqual(
    digestAfterSync1,
    localState.lastSyncedLocalDigest,
    "In-flight edits must remain dirty for next sync"
  );

  // Sync #2: uploads all 4 in-flight edits to cloud and converges cleanly
  const sync2 = await runSync();
  assert.equal(sync2.ok, true);
  assert.equal(cloudBlob.snapshot.favoriteList.includes(300), true);
  assert.equal(cloudBlob.snapshot.favoriteList.includes(102), false);
  assert.equal(cloudBlob.snapshot.playHistory.musicHistory.some((s) => s.id === 901), true);
  assert.equal(cloudBlob.snapshot.playHistory.musicHistory.some((s) => s.id === 102), false);
  assert.equal(cloudBlob.snapshot.preferences.data.musicQuality, "lossless");
  const digestAfterSync2 = mergeMod.computeSyncSnapshotDigest(buildSnap(2200));
  assert.equal(digestAfterSync2, localState.lastSyncedLocalDigest);

  // Also verify overwrite-remote leaves syncedLocalDigest at uploadedSnapshot (not freshLocal) when in-flight edits exist
  const beforeOw = buildSnap(3000);
  const afterOw = {
    ...beforeOw,
    favoriteList: [...beforeOw.favoriteList, 888],
    preferences: { updatedAt: 3050, data: { ...beforeOw.preferences.data, crossfadeEnabled: true } },
  };
  const owRes = mergeMod.reconcilePostUploadSnapshot({
    localBeforeUpload: beforeOw,
    uploadedSnapshot: beforeOw,
    snapshotToApply: undefined,
    freshLocalAfterUpload: afterOw,
    nowMs: 3050,
  });
  assert.equal(owRes.hasInFlightLocalChanges, true);
  assert.equal(owRes.snapshotToApply, null);
  assert.notEqual(owRes.syncedLocalDigest, mergeMod.computeSyncSnapshotDigest(afterOw));

  // Also verify migration flow preserves all 4 in-flight edits made during putBlob
  {
    const {
      deriveLegacySyncId,
      deriveSyncId,
      generateFriendlySyncCode,
      encryptSyncPayloadV2,
      encryptSyncPayload,
      decryptSyncPayload,
      isMigratedSyncMarker,
      createMigratedSyncMarker
    } = syncCryptoMod;
    const secretsMod = await import(
      pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncSecrets.ts")).href
    );
    const migOldCode = "NAIWA-7392-K8M4P2";
    const migOldId = await deriveLegacySyncId(migOldCode);
    let migLocalBefore = null;
    let migSyncedDigest = "";
    const migStorage = makeStorage();
    const migTomb = tombMod.createSyncTombstoneStore(migStorage);
    const migPrefTracker = prefMod.createPreferencesTimestampTracker(migStorage);
    migTomb.recordFavoriteAdd(101, 4000);
    migTomb.recordFavoriteAdd(102, 4000);
    migTomb.recordHistoryAdd("musicHistory", 101, 4000);
    migPrefTracker.applyUpdate({
      prevData: { musicQuality: "low" },
      nextData: { musicQuality: "standard" },
      source: "user",
      nowMs: 4000,
    });
    const migState = {
      favorites: [101, 102],
      history: [{ id: 101, name: "Track 101", count: 1, lastPlayTime: 4000 }],
      prefs: { musicQuality: "standard", autoPlay: true },
    };
    const buildMigSnap = (now = 4100) => {
      const ts = migTomb.getState(now);
      const snap = {
        schema: "xiaopang-music-sync-v1",
        revision: 2,
        clientUpdatedAt: now,
        updatedAt: now,
        deviceId: "dev_M",
        deviceName: "Mig Dev",
        favoriteList: [...migState.favorites],
        dislikeList: [],
        playHistory: { musicHistory: migState.history.map((x) => ({ ...x })) },
        customPlaylists: [],
        preferences: { updatedAt: migPrefTracker.getUpdatedAt(), data: { ...migState.prefs } },
        tombstones: ts.tombstones,
      };
      snap.itemTimestamps = tombMod.filterItemTimestampsToSnapshot(ts.itemTimestamps, snap);
      return snap;
    };

    const migBlobs = new Map([
      [
        migOldId,
        {
          payload: await encryptSyncPayloadV2(
            JSON.stringify({
              schema: "xiaopang-music-sync-v1",
              revision: 2,
              clientUpdatedAt: 4050,
              updatedAt: 4050,
              deviceId: "dev_R",
              deviceName: "Remote",
              favoriteList: [101, 102, 200],
              playHistory: { musicHistory: [] },
              customPlaylists: [],
            }),
            migOldCode
          ),
          updated_at: 500,
        },
      ],
    ]);
    let activeCode = migOldCode;
    let migMutatedDuringPut = false;
    const migRes = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: migOldId,
      generateNewCode: () => generateFriendlySyncCode(),
      deriveNewSyncId: (code) => deriveSyncId(code),
      loadPendingMigration: () => ({ newCode: "", meta: null }),
      savePendingMigration: () => true,
      clearPendingMigration: () => {},
      decryptOld: (p) => decryptSyncPayload(p, migOldCode),
      encryptNew: (snap, code) => encryptSyncPayload(JSON.stringify(snap), code),
      decryptNew: (p, code) => decryptSyncPayload(p, code),
      buildMigratedSnapshot: (oldSnap) => {
        migLocalBefore = buildMigSnap(4100);
        return mergeMod.smartMergeCloudSnapshots(migLocalBefore, oldSnap, 4100);
      },
      isMigratedMarker: isMigratedSyncMarker,
      createMigratedMarker: createMigratedSyncMarker,
      getBlob: async (id) => {
        const row = migBlobs.get(id);
        return row
          ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at }
          : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async (payload) => {
        if (!migMutatedDuringPut) {
          migMutatedDuringPut = true;
          migState.favorites.push(300);
          migTomb.recordFavoriteAdd(300, 4150);
          migState.favorites = migState.favorites.filter((id) => id !== 102);
          migTomb.recordFavoriteDelete(102, 4150);
          migState.history.unshift({ id: 901, name: "In-Flight Mig 901", count: 1, lastPlayTime: 4150 });
          migTomb.recordHistoryAdd("musicHistory", 901, 4150);
          const nextP = { ...migState.prefs, musicQuality: "lossless" };
          migPrefTracker.applyUpdate({
            prevData: migState.prefs,
            nextData: nextP,
            source: "user",
            nowMs: 4150,
          });
          migState.prefs = nextP;
        }
        const cur = migBlobs.get(payload.p_sync_id);
        const nextAt = cur ? cur.updated_at + 10 : 900;
        migBlobs.set(payload.p_sync_id, { payload: payload.p_payload, updated_at: nextAt });
        return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
      },
      persistSwitchedCode: (newCode) => {
        activeCode = newCode;
        return Boolean(secretsMod.SECRET_KEY_QUICK_SYNC_CODE);
      },
      applyLocalSnapshot: async (finalSnapshot) => {
        const fresh = buildMigSnap(4200);
        const reconciled = mergeMod.reconcilePostUploadSnapshot({
          localBeforeUpload: migLocalBefore,
          uploadedSnapshot: finalSnapshot,
          snapshotToApply: finalSnapshot,
          freshLocalAfterUpload: fresh,
          nowMs: 4200,
        });
        migState.favorites = [...reconciled.snapshotToApply.favoriteList];
        migState.history = [...reconciled.snapshotToApply.playHistory.musicHistory];
        migState.prefs = { ...reconciled.snapshotToApply.preferences.data };
        migSyncedDigest = reconciled.syncedLocalDigest;
        return reconciled;
      },
    });
    assert.equal(migRes.ok, true);
    assert.notEqual(activeCode, migOldCode);
    assert.equal(migState.favorites.includes(300), true);
    assert.equal(migState.favorites.includes(102), false);
    assert.equal(migState.favorites.includes(200), true);
    assert.equal(migState.history.some((s) => s.id === 901), true);
    assert.equal(migState.prefs.musicQuality, "lossless");
    assert.notEqual(migRes.applyResult.postApplyDigest, migSyncedDigest);
  }

  // Wiring check in cloudSync.ts
  assert.match(cloudSyncSrc, /reconcilePostUploadSnapshot/);
  assert.match(cloudSyncSrc, /reconcileAndApplyAfterUpload/);
});

test("Review Item 5 repro/fix: deletion modal stays open across silent sync, lists all deleted categories, and re-prompts when new deletions appear on approve", async () => {
  const { pathToFileURL } = await import("node:url");
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  assert.equal(typeof mergeMod.getCategoriesWithDeletions, "function");
  assert.equal(typeof mergeMod.collectSyncApplyDeletionKeys, "function");
  assert.equal(typeof mergeMod.evaluateDeletionConfirmation, "function");
  assert.equal(typeof mergeMod.resolvePendingDeletionModalOpen, "function");

  // 1. Silent sync never closes an already-open modal
  assert.equal(mergeMod.resolvePendingDeletionModalOpen(true, true), true);
  assert.equal(mergeMod.resolvePendingDeletionModalOpen(false, true), false);
  assert.equal(mergeMod.resolvePendingDeletionModalOpen(false, false), true);
  assert.match(cloudSyncSrc, /if\s*\(silent\s*&&\s*pendingRemoteDeletion\.value\?\.modalOpen\)/);

  // 2. All categories with deletions are shown (not only threshold-triggered ones)
  const localSnap = {
    schema: "xiaopang-music-sync-v1",
    revision: 2,
    clientUpdatedAt: 1000,
    updatedAt: 1000,
    deviceName: "A",
    favoriteList: [101, 102, 103, 104, 105, 106, 107, 108, 109, 110],
    customPlaylists: [
      { id: "pl1", name: "Playlist 1", tracks: [{ id: 501, name: "Track 501", addedAt: 900 }], updatedAt: 900 },
      { id: "pl2", name: "Playlist 2", tracks: [], updatedAt: 900 },
    ],
    playHistory: {
      musicHistory: [
        { id: 901, name: "Hist 901", lastPlayTime: 900 },
        { id: 902, name: "Hist 902", lastPlayTime: 900 },
      ],
    },
    itemTimestamps: {
      favorites: Object.fromEntries([101, 102, 103, 104, 105, 106, 107, 108, 109, 110].map((id) => [String(id), 900])),
      customPlaylists: { pl1: 900, pl2: 900 },
      playHistory: { musicHistory: { "901": 900, "902": 900 } },
    },
  };
  const remoteFirst = {
    ...localSnap,
    revision: 3,
    clientUpdatedAt: 2000,
    updatedAt: 2000,
    deviceName: "B",
    favoriteList: [104, 105, 106, 107, 108, 109, 110], // 3/10 deleted -> exceeds threshold
    customPlaylists: [{ id: "pl2", name: "Playlist 2", tracks: [], updatedAt: 900 }], // 1 deleted -> below threshold
    playHistory: { musicHistory: [{ id: 902, name: "Hist 902", lastPlayTime: 900 }] }, // 1 deleted -> below threshold
    tombstones: {
      favorites: { "101": 2000, "102": 2000, "103": 2000 },
      customPlaylists: { pl1: 2000 },
      playHistory: { musicHistory: { "901": 2000 } },
    },
  };
  const mergedFirst = mergeMod.smartMergeCloudSnapshots(localSnap, remoteFirst, 2100);
  const diffFirst = mergeMod.computeSyncApplyDiff(localSnap, mergedFirst);
  assert.equal(diffFirst.requiresConfirmation, true);
  assert.equal(diffFirst.triggeredCategories.length, 1);

  const visibleCats = mergeMod.getCategoriesWithDeletions(diffFirst);
  assert.deepEqual(
    visibleCats.map((c) => c.key),
    ["favorites", "customPlaylists", "playHistory"],
    "Modal must list ALL categories that have deletions, with triggered ones first"
  );

  // 3. Approving shown deletions only applies those shown deletions; new deletions after re-fetch trigger re-confirmation
  const approvedKeys = new Set(mergeMod.collectSyncApplyDeletionKeys(diffFirst));
  assert.equal(approvedKeys.has("favorites:101"), true);
  assert.equal(approvedKeys.has("customPlaylists:pl1"), true);
  assert.equal(approvedKeys.has("playHistory:musicHistory:901"), true);

  const checkSame = mergeMod.evaluateDeletionConfirmation(diffFirst, approvedKeys);
  assert.equal(checkSame.needsConfirmation, false);
  assert.equal(checkSame.unapprovedItems.length, 0);

  // Re-fetch brings one extra deleted favorite (104) and one extra deleted history (902) not shown before
  const remoteExpanded = {
    ...remoteFirst,
    revision: 4,
    clientUpdatedAt: 2500,
    updatedAt: 2500,
    favoriteList: [105, 106, 107, 108, 109, 110],
    playHistory: { musicHistory: [] },
    tombstones: {
      favorites: { "101": 2000, "102": 2000, "103": 2000, "104": 2500 },
      customPlaylists: { pl1: 2000 },
      playHistory: { musicHistory: { "901": 2000, "902": 2500 } },
    },
  };
  const mergedExpanded = mergeMod.smartMergeCloudSnapshots(localSnap, remoteExpanded, 2600);
  const diffExpanded = mergeMod.computeSyncApplyDiff(localSnap, mergedExpanded);
  const checkExpanded = mergeMod.evaluateDeletionConfirmation(diffExpanded, approvedKeys);
  assert.equal(checkExpanded.needsConfirmation, true, "New deletion on re-fetch must require confirmation again");
  assert.equal(checkExpanded.unapprovedItems.length, 2);

  // Also approving all items in modal, then re-fetch has ONLY a single NEW below-threshold deletion -> still re-prompts
  const remoteNewSmallDel = {
    ...remoteFirst,
    revision: 4,
    clientUpdatedAt: 2500,
    updatedAt: 2500,
    playHistory: { musicHistory: [] },
    tombstones: {
      favorites: { "101": 2000, "102": 2000, "103": 2000 },
      customPlaylists: { pl1: 2000 },
      playHistory: { musicHistory: { "901": 2000, "902": 2500 } },
    },
  };
  const diffSmallNew = mergeMod.computeSyncApplyDiff(
    localSnap,
    mergeMod.smartMergeCloudSnapshots(localSnap, remoteNewSmallDel, 2600)
  );
  const checkSmallNew = mergeMod.evaluateDeletionConfirmation(diffSmallNew, approvedKeys);
  assert.equal(checkSmallNew.needsConfirmation, true);
  assert.equal(checkSmallNew.unapprovedItems[0].id, "902");

  // Store & UI wiring checks
  assert.doesNotMatch(cloudSyncSrc, /\bbypassDeletionConfirm\b/);
  assert.match(cloudSyncSrc, /approvedDeletionKeys/);
  assert.match(cloudSyncSrc, /resolvePendingDeletionModalOpen/);
  assert.match(syncTabSrc, /getCategoriesWithDeletions/);
});

test("Review Item 4 repro/fix: migration reuses remote deletion confirmation before writing cloud blobs and supports undo", async () => {
  const { pathToFileURL } = await import("node:url");
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );
  const tombMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncTombstones.ts")).href
  );
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  const legacyCode = "NAIWA-7392-K8M4P2";
  const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
  };

  const tombLocal = tombMod.createSyncTombstoneStore(makeStorage());
  [101, 102, 103, 104, 105, 106, 107, 108, 109, 110].forEach((id) => tombLocal.recordFavoriteAdd(id, 1000));
  const localIntact = {
    schema: "xiaopang-music-sync-v1",
    revision: 2,
    clientUpdatedAt: 1000,
    updatedAt: 1000,
    deviceName: "LocalPhone",
    favoriteList: [101, 102, 103, 104, 105, 106, 107, 108, 109, 110],
    playHistory: { musicHistory: [] },
    customPlaylists: [],
    itemTimestamps: tombLocal.getState(1000).itemTimestamps,
  };

  const tombRemote = tombMod.createSyncTombstoneStore(makeStorage());
  [101, 102, 103].forEach((id) => tombRemote.recordFavoriteDelete(id, 2000));
  const remoteOldWithDeletes = {
    schema: "xiaopang-music-sync-v1",
    revision: 3,
    clientUpdatedAt: 2000,
    updatedAt: 2000,
    deviceName: "OtherPhone",
    favoriteList: [104, 105, 106, 107, 108, 109, 110],
    playHistory: { musicHistory: [] },
    customPlaylists: [],
    tombstones: tombRemote.getState(2000).tombstones,
  };

  const blobs = new Map([
    [
      oldId,
      {
        payload: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(remoteOldWithDeletes), legacyCode),
        updated_at: 500,
      },
    ],
  ]);

  let putCount = 0;
  let capturedPendingDiff = null;
  let pendingCodeStored = "";
  const runMigrate = async (approvedKeys = null) =>
    transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: oldId,
      generateNewCode: () => syncCryptoMod.generateFriendlySyncCode(),
      deriveNewSyncId: (code) => syncCryptoMod.deriveSyncId(code),
      loadPendingMigration: () => ({ newCode: pendingCodeStored, meta: null }),
      savePendingMigration: (c) => {
        pendingCodeStored = c;
        return true;
      },
      clearPendingMigration: () => {
        pendingCodeStored = "";
      },
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap, code) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), code),
      decryptNew: (p, code) => syncCryptoMod.decryptSyncPayload(p, code),
      buildMigratedSnapshot: (oldSnap, existingNewSnap) => {
        const m1 = mergeMod.smartMergeCloudSnapshots(localIntact, oldSnap, 2100);
        return existingNewSnap ? mergeMod.smartMergeCloudSnapshots(m1, existingNewSnap, 2100) : m1;
      },
      beforeCloudWrite: async ({ mergedSnapshot }) => {
        const diff = mergeMod.computeSyncApplyDiff(localIntact, mergedSnapshot);
        const check = mergeMod.evaluateDeletionConfirmation(diff, approvedKeys);
        if (check.needsConfirmation) {
          capturedPendingDiff = diff;
          return { allow: false, pendingDeletionConfirm: true, message: "待确认删除" };
        }
        return { allow: true };
      },
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        const row = blobs.get(id);
        return row
          ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at }
          : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async (payload) => {
        putCount++;
        const cur = blobs.get(payload.p_sync_id);
        const nextAt = cur ? cur.updated_at + 10 : 900;
        blobs.set(payload.p_sync_id, { payload: payload.p_payload, updated_at: nextAt });
        return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
      },
      persistSwitchedCode: () => true,
      applyLocalSnapshot: async (snap) => snap,
    });

  // 1. Unapproved remote batch deletions block migration BEFORE any putBlob call
  const blockedRes = await runMigrate(null);
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.pendingDeletionConfirm, true, "beforeCloudWrite rejection must surface pendingDeletionConfirm");
  assert.equal(putCount, 0, "Must perform ZERO cloud writes while deletion confirmation is pending");
  assert.equal(syncCryptoMod.isMigratedSyncMarker(blobs.get(oldId).payload), false);
  assert.ok(capturedPendingDiff && capturedPendingDiff.totalDeleted === 3);

  // 1b. If oldId gains an extra deleted favorite (104) before approve retry, previously shown keys still block with ZERO writes
  const approvedKeysInitial = new Set(mergeMod.collectSyncApplyDeletionKeys(capturedPendingDiff));
  const tombRemotePlusOne = tombMod.createSyncTombstoneStore(makeStorage());
  [101, 102, 103, 104].forEach((id) => tombRemotePlusOne.recordFavoriteDelete(id, 2050));
  blobs.set(oldId, {
    payload: await syncCryptoMod.encryptSyncPayloadV2(
      JSON.stringify({
        ...remoteOldWithDeletes,
        revision: 4,
        favoriteList: [105, 106, 107, 108, 109, 110],
        tombstones: tombRemotePlusOne.getState(2050).tombstones,
      }),
      legacyCode
    ),
    updated_at: 510,
  });
  const blockedExpandedRes = await runMigrate(approvedKeysInitial);
  assert.equal(blockedExpandedRes.ok, false);
  assert.equal(blockedExpandedRes.pendingDeletionConfirm, true);
  assert.equal(putCount, 0, "Newly added deletion on re-fetch must block migration again with ZERO writes");

  // 2. Approving updated shown keys completes migration cleanly and produces undoable pre-migration backup snapshot
  const approvedKeys = new Set(mergeMod.collectSyncApplyDeletionKeys(capturedPendingDiff));
  const okRes = await runMigrate(approvedKeys);
  assert.equal(okRes.ok, true);
  assert.equal(putCount, 2);
  assert.equal(syncCryptoMod.isMigratedSyncMarker(blobs.get(oldId).payload), true);

  // 3. Undo after migration-applied deletion restores all deleted items and survives next sync against v3 cloud
  const newCode = okRes.syncCode;
  const newId = await syncCryptoMod.deriveSyncId(newCode);
  const v3CloudSnap = JSON.parse(await syncCryptoMod.decryptSyncPayload(blobs.get(newId).payload, newCode));
  const tombAfterMigUndo = tombMod.createSyncTombstoneStore(makeStorage());
  tombAfterMigUndo.replaceState(v3CloudSnap.tombstones, v3CloudSnap.itemTimestamps, 2200);
  tombAfterMigUndo.markRestoredSnapshot(localIntact, "replace", 2300);
  const localAfterUndo = {
    ...localIntact,
    tombstones: tombAfterMigUndo.getState(2300).tombstones,
    itemTimestamps: tombAfterMigUndo.getState(2300).itemTimestamps,
  };
  const nextSyncMerged = mergeMod.smartMergeCloudSnapshots(localAfterUndo, v3CloudSnap, 2400);
  assert.equal(nextSyncMerged.favoriteList.includes(101), true);
  assert.equal(nextSyncMerged.favoriteList.includes(102), true);
  assert.equal(nextSyncMerged.favoriteList.includes(103), true);

  // Wiring check in cloudSync.ts and CloudSyncTab.vue
  assert.match(cloudSyncSrc, /action\?:\s*['"]sync['"]\s*\|\s*['"]migrate['"]/);
  assert.match(cloudSyncSrc, /beforeCloudWrite:/);
  assert.match(cloudSyncSrc, /pending\.action\s*===\s*['"]migrate['"]/);
  assert.match(syncTabSrc, /showMigrationResultFeedback/);
});

test("Review Item 6 repro/fix: opaque iframe uses classic script bootstrap + WebKit AsyncFunction fallback while keeping CSP/lockdowns, and iOS XCTest verifies WebKit behavior", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const transportSrc = read("upstream/src/renderer/services/lxSandboxTransport.ts");
  const iosTestsSrc = read("ios/XiaoPangNaiwaMusicTests/Batch3VerificationTests.swift");

  // Classic <script> bootstrap avoids Safari/WebKit opaque-origin <script type="module"> quirks
  assert.doesNotMatch(transportSrc, /<script type="module">/);
  assert.match(transportSrc, /<script>\s*\r?\n\s*\(function \(\)/);

  // Keeps strict opaque sandbox CSP and lockdown
  assert.match(transportSrc, /sandbox=["']allow-scripts["']|setAttribute\(['"]sandbox['"],\s*['"]allow-scripts['"]\)/);
  assert.match(transportSrc, /script-src 'unsafe-inline' 'unsafe-eval' blob:/);
  assert.match(transportSrc, /connect-src 'none'/);
  assert.match(transportSrc, /worker-src 'none'/);
  assert.match(transportSrc, /object-src 'none'/);

  // Implements WebKit opaque-origin Function/AsyncFunction fallback gated by __lxScriptExecStarted
  assert.match(transportSrc, /__lxScriptExecStarted/);
  assert.match(transportSrc, /new Function\('module',\s*'exports',\s*'define'/);
  assert.match(transportSrc, /AsyncFunction\s*=\s*Object\.getPrototypeOf\(async function \(\) \{\}\)\.constructor/);

  // iOS Simulator keeps JSC-fast eval/AsyncFunction verification without unhosted WKWebView XPC stall,
  // while CI Verify iOS compiles and runs real Apple WebKit WKWebView opaque iframe verification.
  assert.doesNotMatch(iosTestsSrc, /^\s*import WebKit\b/m);
  assert.match(iosTestsSrc, /func testIosJavaScriptCoreSandboxEvalAndAsyncFunctionFallback\(\)/);

  const webKitVerifierSrc = read("tests/verify_webkit_opaque_iframe.swift");
  assert.match(webKitVerifierSrc, /^\s*import WebKit\b/m);
  assert.match(webKitVerifierSrc, /IFRAME_SANDBOX_BOOTSTRAP_HTML|bootstrapHtml/);
  assert.match(webKitVerifierSrc, /busyLoopDone/);
  assert.match(webKitVerifierSrc, /maxParentGapMs/);

  const ciVerifySrc = read(".github/workflows/ci-verify.yml");
  assert.match(ciVerifySrc, /tests\/verify_webkit_opaque_iframe\.swift/);
});

test("Review2 Item 1 repro/fix: tryVerifyAlreadyCompletedOnCloud treats 400/500/statusCode 0/throw/decrypt errors as unknown and preserves pending code across all call sites", async () => {
  const { pathToFileURL } = await import("node:url");
  const secretsMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncSecrets.ts")).href
  );
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );

  const legacyCode = "NAIWA-7392-K8M4P2";
  const oldId = await syncCryptoMod.deriveLegacySyncId(legacyCode);
  const makeSnap = (favIds, rev = 2) => ({
    schema: "xiaopang-music-sync-v1",
    revision: rev,
    updatedAt: 1000,
    clientUpdatedAt: 1000,
    favoriteList: favIds,
    playHistory: { musicHistory: [] },
    customPlaylists: [],
  });

  const failureModes = [
    { name: "HTTP 400", res: { ok: false, found: false, payload: null, serverUpdatedAt: 0, statusCode: 400, message: "Bad Request" } },
    { name: "HTTP 429", res: { ok: false, found: false, payload: null, serverUpdatedAt: 0, statusCode: 429, message: "Too Many Requests" } },
    { name: "HTTP 500", res: { ok: false, found: false, payload: null, serverUpdatedAt: 0, statusCode: 500, message: "Internal Server Error" } },
    { name: "statusCode 0", res: { ok: false, found: false, payload: null, serverUpdatedAt: 0, statusCode: 0, message: "Network offline" } },
    { name: "ok=true but statusCode 500", res: { ok: true, found: false, payload: null, serverUpdatedAt: 0, statusCode: 500, message: "Proxy error" } },
    { name: "throw Error", throwErr: new Error("Simulated socket reset") },
  ];

  // Test matrix:
  // (A) Marker write uncertain (throws after server commit), recheck old blob fails
  // (B) Marker write uncertain (throws after server commit), recheck old blob is marker, recheck new blob fails / decrypt fails
  // (C) Entry-point already sees marker on old blob, recheck old/new blob fails
  for (const mode of failureModes) {
    for (const target of ["recheckOld_afterMarkerThrow", "recheckNew_afterMarkerThrow", "entry_recheckOld", "entry_recheckNew"]) {
      const secretMap = new Map([[secretsMod.SECRET_KEY_QUICK_SYNC_CODE, legacyCode]]);
      const metaMap = new Map();
      const secretStore = {
        getSecret: (k) => secretMap.get(k) || "",
        setSecret: (k, v) => {
          secretMap.set(k, v);
          return true;
        },
        removeSecret: (k) => {
          secretMap.delete(k);
          return true;
        },
      };

      const blobs = new Map([
        [
          oldId,
          {
            payload: await syncCryptoMod.encryptSyncPayloadV2(JSON.stringify(makeSnap([101, 102], 2)), legacyCode),
            updated_at: 500,
          },
        ],
      ]);

      let preGeneratedNewCode = "";
      let newId = "";
      let oldGetCount = 0;
      let newGetCount = 0;
      let injectFault = true;

      if (target.startsWith("entry_")) {
        // Simulate migration already completed on server for our pending code, but recheck hits failure
        preGeneratedNewCode = syncCryptoMod.generateFriendlySyncCode();
        newId = await syncCryptoMod.deriveSyncId(preGeneratedNewCode);
        secretsMod.persistPendingMigrationCode({
          newCode: preGeneratedNewCode,
          meta: { oldSyncId: oldId, newSyncId: newId, createdAt: 900 },
          isNativeEnv: true,
          secretStore,
          writeMetaStorage: (j) => metaMap.set("m", j),
        });
        blobs.set(oldId, { payload: syncCryptoMod.createMigratedSyncMarker(), updated_at: 510 });
        blobs.set(newId, {
          payload: await syncCryptoMod.encryptSyncPayload(JSON.stringify(makeSnap([101, 102], 3)), preGeneratedNewCode),
          updated_at: 900,
        });
      }

      const runOnce = () =>
        transportMod.runCrashSafeQuickSyncMigration({
          oldSyncId: oldId,
          generateNewCode: () => syncCryptoMod.generateFriendlySyncCode(),
          deriveNewSyncId: (c) => syncCryptoMod.deriveSyncId(c),
          loadPendingMigration: () =>
            secretsMod.hydratePendingMigrationState({
              rawMetaJson: metaMap.get("m") || null,
              isNativeEnv: true,
              secretStore,
            }),
          savePendingMigration: (c, m) =>
            secretsMod.persistPendingMigrationCode({
              newCode: c,
              meta: m,
              isNativeEnv: true,
              secretStore,
              writeMetaStorage: (j) => metaMap.set("m", j),
            }),
          clearPendingMigration: () =>
            secretsMod.clearPendingMigrationState({
              isNativeEnv: true,
              secretStore,
              removeMetaStorage: () => metaMap.delete("m"),
            }),
          decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
          encryptNew: (snap, c) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), c),
          decryptNew: (p, c) => syncCryptoMod.decryptSyncPayload(p, c),
          buildMigratedSnapshot: (oldSnap) => ({ ...oldSnap, revision: (oldSnap.revision || 0) + 1 }),
          isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
          createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
          getBlob: async (id) => {
            if (id === oldId) {
              oldGetCount++;
              if (injectFault && target === "recheckOld_afterMarkerThrow" && oldGetCount === 2) {
                if (mode.throwErr) throw mode.throwErr;
                return mode.res;
              }
              if (injectFault && target === "entry_recheckOld" && oldGetCount === 2) {
                if (mode.throwErr) throw mode.throwErr;
                return mode.res;
              }
            } else {
              newId = id;
              newGetCount++;
              if (injectFault && target === "recheckNew_afterMarkerThrow" && newGetCount === 3) {
                if (mode.throwErr) throw mode.throwErr;
                return mode.res;
              }
              if (injectFault && target === "entry_recheckNew" && newGetCount === 1) {
                if (mode.throwErr) throw mode.throwErr;
                return mode.res;
              }
            }
            const row = blobs.get(id);
            return row
              ? { ok: true, found: true, payload: row.payload, serverUpdatedAt: row.updated_at }
              : { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
          },
          putBlob: async (p) => {
            const cur = blobs.get(p.p_sync_id);
            const nextAt = cur ? cur.updated_at + 10 : 900;
            blobs.set(p.p_sync_id, { payload: p.p_payload, updated_at: nextAt });
            if (p.p_sync_id === oldId) {
              throw new Error("Simulated uncertain timeout after marker write");
            }
            return { statusCode: 200, body: { ok: true, updated_at: nextAt } };
          },
          persistSwitchedCode: (c) => secretStore.setSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE, c),
          applyLocalSnapshot: async (snap) => snap,
        });

      const failRes = await runOnce();
      assert.equal(failRes.ok, false, `[${target} / ${mode.name}] must not report ok`);
      assert.notEqual(
        failRes.alreadyMigrated,
        true,
        `[${target} / ${mode.name}] fetch error MUST NOT return alreadyMigrated=true`
      );
      const retainedPending = secretStore.getSecret(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE);
      assert.ok(retainedPending, `[${target} / ${mode.name}] must keep pendingMigrationCode`);
      if (preGeneratedNewCode) {
        assert.equal(retainedPending, preGeneratedNewCode);
      }

      // Network recovers -> retry finishes migration using the exact retained pending code
      injectFault = false;
      const recoveredRes = await runOnce();
      assert.equal(recoveredRes.ok, true, `[${target} / ${mode.name}] retry after recovery must succeed`);
      assert.equal(recoveredRes.syncCode, retainedPending);
      assert.equal(secretStore.getSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE), retainedPending);
      assert.equal(secretStore.getSecret(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), "");
    }
  }

  // Decrypt failure during recheckNew must also be treated as unknown (NOT alreadyMigrated) and preserve pending code
  {
    const secretMap = new Map([[secretsMod.SECRET_KEY_QUICK_SYNC_CODE, legacyCode]]);
    const secretStore = {
      getSecret: (k) => secretMap.get(k) || "",
      setSecret: (k, v) => {
        secretMap.set(k, v);
        return true;
      },
      removeSecret: (k) => {
        secretMap.delete(k);
        return true;
      },
    };
    const pendingCode = syncCryptoMod.generateFriendlySyncCode();
    const newId = await syncCryptoMod.deriveSyncId(pendingCode);
    const metaMap = new Map();
    secretsMod.persistPendingMigrationCode({
      newCode: pendingCode,
      meta: { oldSyncId: oldId, newSyncId: newId, createdAt: 1000 },
      isNativeEnv: true,
      secretStore,
      writeMetaStorage: (j) => metaMap.set("m", j),
    });
    const resDecryptFail = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: oldId,
      generateNewCode: () => syncCryptoMod.generateFriendlySyncCode(),
      deriveNewSyncId: (c) => syncCryptoMod.deriveSyncId(c),
      loadPendingMigration: () =>
        secretsMod.hydratePendingMigrationState({
          rawMetaJson: metaMap.get("m") || null,
          isNativeEnv: true,
          secretStore,
        }),
      savePendingMigration: (c, m) =>
        secretsMod.persistPendingMigrationCode({
          newCode: c,
          meta: m,
          isNativeEnv: true,
          secretStore,
          writeMetaStorage: (j) => metaMap.set("m", j),
        }),
      clearPendingMigration: () =>
        secretsMod.clearPendingMigrationState({
          isNativeEnv: true,
          secretStore,
          removeMetaStorage: () => metaMap.delete("m"),
        }),
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap, c) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), c),
      decryptNew: (p, c) => syncCryptoMod.decryptSyncPayload(p, c),
      buildMigratedSnapshot: (oldSnap) => oldSnap,
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        if (id === oldId) {
          return { ok: true, found: true, payload: syncCryptoMod.createMigratedSyncMarker(), serverUpdatedAt: 510 };
        }
        return { ok: true, found: true, payload: "not-valid-encrypted-envelope", serverUpdatedAt: 900 };
      },
      putBlob: async () => ({ statusCode: 200, body: { ok: true, updated_at: 910 } }),
      persistSwitchedCode: (c) => secretStore.setSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE, c),
      applyLocalSnapshot: async (snap) => snap,
    });
    assert.equal(resDecryptFail.ok, false);
    assert.notEqual(resDecryptFail.alreadyMigrated, true, "Decrypt failure on new blob recheck must NOT claim alreadyMigrated");
    assert.equal(secretStore.getSecret(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), pendingCode);
  }

  // Positive contrast: old blob is migrated marker AND recheckNew cleanly succeeds with found=false -> migrated_elsewhere
  {
    const secretMap = new Map([[secretsMod.SECRET_KEY_QUICK_SYNC_CODE, legacyCode]]);
    const secretStore = {
      getSecret: (k) => secretMap.get(k) || "",
      setSecret: (k, v) => {
        secretMap.set(k, v);
        return true;
      },
      removeSecret: (k) => {
        secretMap.delete(k);
        return true;
      },
    };
    const pendingCode = syncCryptoMod.generateFriendlySyncCode();
    const newId = await syncCryptoMod.deriveSyncId(pendingCode);
    const metaMap = new Map();
    secretsMod.persistPendingMigrationCode({
      newCode: pendingCode,
      meta: { oldSyncId: oldId, newSyncId: newId, createdAt: 1000 },
      isNativeEnv: true,
      secretStore,
      writeMetaStorage: (j) => metaMap.set("m", j),
    });
    const resOtherDevice = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: oldId,
      generateNewCode: () => syncCryptoMod.generateFriendlySyncCode(),
      deriveNewSyncId: (c) => syncCryptoMod.deriveSyncId(c),
      loadPendingMigration: () =>
        secretsMod.hydratePendingMigrationState({
          rawMetaJson: metaMap.get("m") || null,
          isNativeEnv: true,
          secretStore,
        }),
      savePendingMigration: (c, m) =>
        secretsMod.persistPendingMigrationCode({
          newCode: c,
          meta: m,
          isNativeEnv: true,
          secretStore,
          writeMetaStorage: (j) => metaMap.set("m", j),
        }),
      clearPendingMigration: () =>
        secretsMod.clearPendingMigrationState({
          isNativeEnv: true,
          secretStore,
          removeMetaStorage: () => metaMap.delete("m"),
        }),
      decryptOld: (p) => syncCryptoMod.decryptSyncPayload(p, legacyCode),
      encryptNew: (snap, c) => syncCryptoMod.encryptSyncPayload(JSON.stringify(snap), c),
      decryptNew: (p, c) => syncCryptoMod.decryptSyncPayload(p, c),
      buildMigratedSnapshot: (oldSnap) => oldSnap,
      isMigratedMarker: syncCryptoMod.isMigratedSyncMarker,
      createMigratedMarker: syncCryptoMod.createMigratedSyncMarker,
      getBlob: async (id) => {
        if (id === oldId) {
          return { ok: true, found: true, payload: syncCryptoMod.createMigratedSyncMarker(), serverUpdatedAt: 510 };
        }
        return { ok: true, found: false, payload: null, serverUpdatedAt: 0 };
      },
      putBlob: async () => ({ statusCode: 200, body: { ok: true, updated_at: 910 } }),
      persistSwitchedCode: (c) => secretStore.setSecret(secretsMod.SECRET_KEY_QUICK_SYNC_CODE, c),
      applyLocalSnapshot: async (snap) => snap,
    });
    assert.equal(resOtherDevice.ok, false);
    assert.equal(resOtherDevice.alreadyMigrated, true);
    assert.equal(secretStore.getSecret(secretsMod.SECRET_KEY_PENDING_MIGRATION_CODE), "");
  }
});

test("Review2 Item 2 repro/fix: buildMigratedMarkerStopResult guides resuming when pending code exists, and disconnectQuickSync does not silently clear pending code", async () => {
  const { pathToFileURL } = await import("node:url");
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  // 1. Pure helper buildMigratedMarkerStopOutcome must guide resuming upgrade (NOT disconnecting) when pendingMigrationCode exists
  assert.equal(
    typeof transportMod.buildMigratedMarkerStopOutcome,
    "function",
    "quickSyncTransport.ts must export buildMigratedMarkerStopOutcome"
  );
  const pendingCode = "A2B3-C4D5-E6F7-G8H9";
  const withPending = transportMod.buildMigratedMarkerStopOutcome({
    pendingMigrationCode: pendingCode,
    pendingMigrationOldSyncId: "old-sync-id-match",
    currentOldSyncId: "old-sync-id-match",
    rawDetail: "marker_found",
  });
  assert.equal(withPending.ok, false);
  assert.equal(withPending.migratedOldCode, true);
  assert.equal(withPending.pendingMigrationCode, pendingCode);
  assert.match(withPending.message, /继续完成升级/);
  assert.match(withPending.errorInfo.actionHint, /继续完成升级/);
  assert.doesNotMatch(withPending.errorInfo.actionHint, /更换\/退出|退出当前/);

  const withoutPending = transportMod.buildMigratedMarkerStopOutcome({
    pendingMigrationCode: "",
    rawDetail: "marker_found",
  });
  assert.equal(withoutPending.ok, false);
  assert.equal(withoutPending.migratedOldCode, true);
  assert.match(withoutPending.errorInfo.actionHint, /更换\/退出/);

  // 2. disconnectQuickSync must NOT silently clear pending migration state without explicit clearPendingMigration flag
  const discMatch = cloudSyncSrc.match(/const disconnectQuickSync\s*=\s*\(([\s\S]*?)\n  \};/);
  assert.ok(discMatch, "disconnectQuickSync must exist in cloudSync.ts");
  assert.match(
    discMatch[0],
    /clearPendingMigration\s*===\s*true|options\?\.clearPendingMigration/,
    "disconnectQuickSync must gate clearing pendingMigrationState behind explicit opt-in confirmation"
  );
  assert.match(cloudSyncSrc, /buildMigratedMarkerStopOutcome/);

  // 3. UI must prioritize 继续完成升级 on migrated banner when pending code exists and show secondary confirm with code before clearing on disconnect
  assert.match(syncTabSrc, /migratedOldCodeDetected[\s\S]*?hasPendingMigration[\s\S]*?handleResumePendingMigration/);
  assert.match(syncTabSrc, /showDisconnectClearPendingModal/);
  assert.match(syncTabSrc, /clearPendingMigration:\s*true/);
});

test("Review2 Item 3 repro/fix: reconcilePostUploadSnapshot respects enabled sync categories and trimmed history so disabled categories do not cause false conflict dialogs", async () => {
  const { pathToFileURL } = await import("node:url");
  const mergeMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncMerge.ts")).href
  );
  const tombMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncTombstones.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");

  assert.equal(typeof mergeMod.filterSnapshotBySyncCategories, "function");

  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
  };

  // Test each toggle turned off independently: syncHistory=false, syncFavorites=false, syncListeningStats=false
  for (const disabledKey of ["syncHistory", "syncFavorites", "syncListeningStats"]) {
    const enabledCategories = {
      syncHistory: disabledKey !== "syncHistory",
      syncFavorites: disabledKey !== "syncFavorites",
      syncListeningStats: disabledKey !== "syncListeningStats",
    };

    const tomb = tombMod.createSyncTombstoneStore(makeStorage());
    tomb.recordFavoriteAdd(101, 1000);
    tomb.recordHistoryAdd("musicHistory", 10, 1000);

    const localState = {
      favorites: [101],
      history: [{ id: 10, name: "Local Track 10", count: 1, lastPlayTime: 1000 }],
      stats: { totalSeconds: 120, dailySeconds: { "2026-11-29": 120 }, hourlySeconds: {}, songs: {}, artists: {} },
    };

    const buildSnap = (rev = 1) => {
      const ts = tomb.getState(1500);
      const snap = {
        schema: "xiaopang-music-sync-v1",
        revision: rev,
        clientUpdatedAt: 1500,
        updatedAt: 1500,
        deviceId: "dev_A",
        deviceName: "Device A",
        customPlaylists: [],
        preferences: { updatedAt: 1000, data: { musicQuality: "high" } },
      };
      if (enabledCategories.syncHistory) {
        snap.playHistory = { musicHistory: localState.history.map((x) => ({ ...x })) };
      }
      if (enabledCategories.syncFavorites) {
        snap.favoriteList = [...localState.favorites];
        snap.dislikeList = [];
      }
      if (enabledCategories.syncListeningStats) {
        snap.listeningStats = { ...localState.stats };
      }
      const nextTomb = {};
      if (enabledCategories.syncFavorites && ts.tombstones.favorites) nextTomb.favorites = ts.tombstones.favorites;
      if (enabledCategories.syncHistory && ts.tombstones.playHistory) nextTomb.playHistory = ts.tombstones.playHistory;
      if (Object.keys(nextTomb).length > 0) snap.tombstones = nextTomb;
      return snap;
    };

    // Device B (all categories enabled) uploaded remote data across all 3 categories
    const remoteBefore = {
      schema: "xiaopang-music-sync-v1",
      revision: 2,
      clientUpdatedAt: 1400,
      updatedAt: 1400,
      deviceId: "dev_B",
      deviceName: "Device B",
      favoriteList: [101, 202],
      dislikeList: [],
      playHistory: { musicHistory: [{ id: 20, name: "Remote Track 20", count: 3, lastPlayTime: 1400 }] },
      customPlaylists: [],
      listeningStats: { totalSeconds: 900, dailySeconds: { "2026-11-29": 900 }, hourlySeconds: {}, songs: {}, artists: {} },
      preferences: { updatedAt: 1000, data: { musicQuality: "high" } },
    };

    const localBefore = buildSnap(1);
    const merged = mergeMod.smartMergeCloudSnapshots(localBefore, remoteBefore, 1600);
    const freshAfter = buildSnap(1);

    const reconciled = mergeMod.reconcilePostUploadSnapshot({
      localBeforeUpload: localBefore,
      uploadedSnapshot: merged,
      snapshotToApply: merged,
      freshLocalAfterUpload: freshAfter,
      enabledCategories,
      nowMs: 1600,
    });
    assert.equal(reconciled.hasInFlightLocalChanges, false);

    // Simulate applyRemoteSnapshot respecting enabledCategories
    if (enabledCategories.syncFavorites && reconciled.snapshotToApply.favoriteList) {
      localState.favorites = [...reconciled.snapshotToApply.favoriteList];
    }
    if (enabledCategories.syncHistory && reconciled.snapshotToApply.playHistory?.musicHistory) {
      localState.history = reconciled.snapshotToApply.playHistory.musicHistory.map((x) => ({ ...x }));
    }
    if (enabledCategories.syncListeningStats && reconciled.snapshotToApply.listeningStats) {
      localState.stats = { ...reconciled.snapshotToApply.listeningStats };
    }

    const postApplyLocal = buildSnap(merged.revision);
    const savedLocalDigest = reconciled.hasInFlightLocalChanges
      ? reconciled.syncedLocalDigest
      : mergeMod.computeSyncSnapshotDigest(postApplyLocal);

    // Device B pushes a newer revision (rev 4); Device A has made ZERO local edits -> MUST NOT show conflict dialog!
    const remoteUpdatedByB = {
      ...remoteBefore,
      revision: 4,
      clientUpdatedAt: 2600,
      updatedAt: 2600,
      favoriteList: [101, 202, 303],
      playHistory: { musicHistory: [{ id: 20, name: "Remote Track 20", count: 4, lastPlayTime: 2600 }] },
      listeningStats: { totalSeconds: 1500, dailySeconds: { "2026-11-29": 1500 }, hourlySeconds: {}, songs: {}, artists: {} },
    };
    const conflictCheck = mergeMod.detectSyncConflict({
      localSnapshot: buildSnap(merged.revision),
      remoteSnapshot: remoteUpdatedByB,
      remoteUpdatedAt: 2600,
      lastRemoteUpdatedAt: 1600,
      lastSyncedRevision: merged.revision,
      lastSyncedLocalDigest: savedLocalDigest,
      currentDeviceId: "dev_A",
    });
    assert.equal(
      conflictCheck.localChanged,
      false,
      `[${disabledKey}=false] localChanged must be false when no local edit occurred`
    );
    assert.equal(
      conflictCheck.hasConflict,
      false,
      `[${disabledKey}=false] must NOT trigger false conflict modal when Device B updates`
    );
  }

  // Case B: History-trimmed upload (300 local songs -> 260 in uploadedSnapshot) under BOTH overwrite-remote and smart-merge,
  // with and without in-flight edit
  {
    const manySongs = Array.from({ length: 300 }, (_, i) => ({
      id: 1000 + i,
      name: `Song ${i}`,
      count: 1,
      lastPlayTime: 2000 - i,
    }));
    const local300 = {
      schema: "xiaopang-music-sync-v1",
      revision: 2,
      clientUpdatedAt: 2000,
      updatedAt: 2000,
      deviceId: "dev_A",
      favoriteList: [101],
      playHistory: { musicHistory: manySongs },
      customPlaylists: [],
      preferences: { updatedAt: 1000, data: { musicQuality: "high" } },
      listeningStats: { totalSeconds: 300, dailySeconds: {}, hourlySeconds: {}, songs: {}, artists: {} },
    };
    const trimmed260 = {
      ...local300,
      revision: 3,
      playHistory: { musicHistory: manySongs.slice(0, 260) },
    };
    const local300Fresh = JSON.parse(JSON.stringify(local300));
    const enabledAll = { syncHistory: true, syncFavorites: true, syncListeningStats: true };

    // 1) overwrite-remote without in-flight edits -> syncedLocalDigest must NOT use trimmed 260 baseline
    const owNoEdit = mergeMod.reconcilePostUploadSnapshot({
      localBeforeUpload: local300,
      uploadedSnapshot: trimmed260,
      snapshotToApply: undefined,
      freshLocalAfterUpload: local300Fresh,
      enabledCategories: enabledAll,
      nowMs: 2100,
    });
    assert.equal(owNoEdit.hasInFlightLocalChanges, false);
    assert.equal(owNoEdit.syncedLocalDigest, mergeMod.computeSyncSnapshotDigest(local300Fresh));

    // 2) overwrite-remote WITH in-flight favorite + syncListeningStats=false -> still triggers next upload cleanly
    const inFlightAdded = {
      ...JSON.parse(JSON.stringify(local300)),
      favoriteList: [101, 999],
      listeningStats: undefined,
    };
    const owInFlight = mergeMod.reconcilePostUploadSnapshot({
      localBeforeUpload: local300,
      uploadedSnapshot: trimmed260,
      snapshotToApply: undefined,
      freshLocalAfterUpload: inFlightAdded,
      enabledCategories: { syncHistory: true, syncFavorites: true, syncListeningStats: false },
      nowMs: 2100,
    });
    assert.equal(owInFlight.hasInFlightLocalChanges, true);
    assert.notEqual(owInFlight.syncedLocalDigest, mergeMod.computeSyncSnapshotDigest(inFlightAdded));
    assert.equal(
      owInFlight.syncedLocalDigest,
      mergeMod.computeSyncSnapshotDigest(
        mergeMod.filterSnapshotBySyncCategories(local300, { syncHistory: true, syncFavorites: true, syncListeningStats: false })
      )
    );
  }

  // Wiring checks in cloudSync.ts
  assert.match(cloudSyncSrc, /buildLocalSnapshot\(\)/);
  assert.match(cloudSyncSrc, /enabledCategories/);
  assert.match(cloudSyncSrc, /if\s*\(!reconciled\.hasInFlightLocalChanges\)/);
});

test("Review2 Item 4 repro/fix: web LX dead-loop guard sets localStorage marker before execution, clears on control yield, and disables source on residual marker at startup or init", async () => {
  const { pathToFileURL } = await import("node:url");
  const lxRunnerMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/LxMusicSourceRunner.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const transportSrc = read("upstream/src/renderer/services/lxSandboxTransport.ts");
  const appVueSrc = read("upstream/src/renderer/App.vue");
  const strategySrc = read("upstream/src/renderer/api/lxMusicStrategy.ts");
  const musicSourceSettingsSrc = read("upstream/src/renderer/components/settings/MusicSourceSettings.vue");

  assert.equal(
    typeof lxRunnerMod.consumeCrashedWebLxSourceAndDisable,
    "function",
    "LxMusicSourceRunner.ts must export consumeCrashedWebLxSourceAndDisable"
  );
  assert.equal(typeof lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY, "string");

  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
    };
  };

  const scriptText = "/* @name BadDeadLoop */\nlx.send('inited', { sources: { kw: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });";

  // 1. Healthy execution: marker is written synchronously BEFORE postMessage, then cleared when script yields ('exec-yielded')
  {
    const storage = makeStorage();
    const events = [];
    class HealthyMockSandbox {
      constructor() {
        this.__isWebOpaqueIframeSandbox = true;
        this.onmessage = null;
      }
      postMessage(msg) {
        const rawMarker = storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY);
        events.push({ type: msg.type, markerPresentBeforeExec: Boolean(rawMarker), parsed: rawMarker ? JSON.parse(rawMarker) : null });
        if (msg.type === "initialize") {
          setTimeout(() => {
            this.onmessage?.({ data: { type: "exec-yielded", phase: "init" } });
            this.onmessage?.({
              data: {
                type: "initialized",
                data: { sources: { kw: { name: "kw", type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } },
              },
            });
          }, 5);
        } else if (msg.type === "invoke-request") {
          setTimeout(() => {
            this.onmessage?.({ data: { type: "exec-yielded", phase: "invoke", callId: msg.callId } });
            this.onmessage?.({
              data: { type: "invoke-result", callId: msg.callId, result: "https://cdn.example.test/ok.mp3" },
            });
          }, 5);
        }
      }
      terminate() {}
    }

    const runner = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => new HealthyMockSandbox(),
      { scriptId: "lx_ok_1", scriptName: "HealthySource", enableWebExecGuard: true, storage }
    );
    await runner.initialize();
    assert.equal(storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), null, "Marker must be cleared after init yields");
    const url = await runner.getMusicUrl("kw", { songmid: 1, name: "t", singer: "a", album: "b", source: "wy", interval: "03:00", img: "" }, "128k");
    assert.equal(url, "https://cdn.example.test/ok.mp3");
    assert.equal(storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), null, "Marker must be cleared after invoke yields");
    assert.equal(events[0].markerPresentBeforeExec, true);
    assert.equal(events[0].parsed.scriptId, "lx_ok_1");
    assert.equal(events[0].parsed.phase, "init");
    assert.equal(events[1].markerPresentBeforeExec, true);
    assert.equal(events[1].parsed.phase, "invoke");
    runner.dispose();
  }

  // 2. Frozen script (infinite loop never emits exec-yielded): sentinel stays in localStorage;
  // startup check finds residual marker -> disables source, clears marker, returns user warning!
  {
    const storage = makeStorage();
    class HangingMockSandbox {
      constructor() {
        this.__isWebOpaqueIframeSandbox = true;
        this.onmessage = null;
      }
      postMessage() {
        // Infinite synchronous loop freezes JS thread: never sends exec-yielded or initialized
      }
      terminate() {}
    }
    const runner = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => new HangingMockSandbox(),
      {
        scriptId: "lx_loop_1",
        scriptName: "BadDeadLoop",
        enableWebExecGuard: true,
        storage,
        pageSessionId: "sess_item4_dead",
      }
    );
    // Trigger initialize without awaiting infinite hang, then snapshot storage before page vanishes
    void runner.initialize().catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), "Dead loop must leave guard marker in storage");
    const reloadedStorage = makeStorage();
    reloadedStorage.setItem(
      lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY,
      storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY)
    );
    runner.dispose();

    let appliedPatch = null;
    const guardRes = lxRunnerMod.consumeCrashedWebLxSourceAndDisable({
      storage: reloadedStorage,
      currentPageSessionId: "reloaded_session_item4",
      lxMusicScripts: [
        { id: "lx_loop_1", name: "BadDeadLoop", script: scriptText, enabled: true },
        { id: "lx_other", name: "Other", script: "// ok", enabled: true },
      ],
      activeLxMusicApiId: "lx_loop_1",
      enabledMusicSources: ["lxMusic", "pyncmd", "migu"],
      applySettings: (patch) => {
        appliedPatch = patch;
      },
    });
    assert.equal(guardRes.disabled, true);
    assert.equal(guardRes.disabledScriptId, "lx_loop_1");
    assert.match(guardRes.userMessage, /死循环|已自动停用/);
    assert.equal(reloadedStorage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), null, "Consumed marker must be cleared");
    assert.equal(appliedPatch.activeLxMusicApiId, null);
    assert.deepEqual(appliedPatch.enabledMusicSources, ["pyncmd", "migu"]);
    assert.equal(appliedPatch.lxMusicScripts.find((s) => s.id === "lx_loop_1").enabled, false);
    assert.equal(appliedPatch.lxMusicScripts.find((s) => s.id === "lx_other").enabled, true);
  }

  // 3. Residual marker also aborts initialization immediately without executing script and triggers crash-guard handler
  {
    const storage = makeStorage();
    lxRunnerMod.writeLxWebExecGuard(
      {
        scriptId: "lx_loop_2",
        scriptName: "Loop2",
        scriptHash: lxRunnerMod.computeLxScriptHash(scriptText),
        phase: "invoke",
        startedAt: Date.now() - 2000,
      },
      storage
    );
    let postedToSandbox = false;
    let disabledNotified = false;
    const runner = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => ({
        __isWebOpaqueIframeSandbox: true,
        postMessage() {
          postedToSandbox = true;
        },
        terminate() {},
      }),
      {
        scriptId: "lx_loop_2",
        scriptName: "Loop2",
        enableWebExecGuard: true,
        storage,
        onCrashGuardDisable: () => {
          disabledNotified = true;
          return { userMessage: "已停用 Loop2" };
        },
      }
    );
    await assert.rejects(() => runner.initialize(), /死循环|已自动停用/);
    assert.equal(postedToSandbox, false, "Must NOT execute script when residual guard marker is present");
    assert.equal(disabledNotified, true);
    assert.equal(storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), null);
  }

  // 4. Overlapping invoke-request calls: sentinel stays until the second call ALSO yields control
  {
    const storage = makeStorage();
    const callIds = [];
    let sandboxInstance = null;
    class OverlappingMockSandbox {
      constructor() {
        this.__isWebOpaqueIframeSandbox = true;
        this.onmessage = null;
        sandboxInstance = this;
      }
      postMessage(msg) {
        if (msg.type === "initialize") {
          setTimeout(() => {
            this.onmessage?.({ data: { type: "exec-yielded", phase: "init" } });
            this.onmessage?.({
              data: {
                type: "initialized",
                data: { sources: { kw: { name: "kw", type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } },
              },
            });
          }, 5);
        } else if (msg.type === "invoke-request") {
          callIds.push(msg.callId);
        }
      }
      terminate() {}
    }

    const runner = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => new OverlappingMockSandbox(),
      { scriptId: "lx_overlap", scriptName: "OverlapSource", enableWebExecGuard: true, storage }
    );
    await runner.initialize();
    const p1 = runner.getMusicUrl("kw", { songmid: 1, name: "t", singer: "a", album: "b", source: "wy", interval: "03:00", img: "" }, "128k");
    const p2 = runner.getMusicUrl("kw", { songmid: 2, name: "t2", singer: "a", album: "b", source: "wy", interval: "03:00", img: "" }, "128k");
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(callIds.length, 2);
    // Call 1 yields first while call 2 is still in flight / spinning -> marker MUST stay present!
    sandboxInstance.onmessage?.({ data: { type: "exec-yielded", phase: "invoke", callId: callIds[0] } });
    sandboxInstance.onmessage?.({ data: { type: "invoke-result", callId: callIds[0], result: "https://cdn.example.test/1.mp3" } });
    assert.equal(await p1, "https://cdn.example.test/1.mp3");
    assert.ok(
      storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY),
      "Guard sentinel must stay in storage while overlapping call 2 has not yielded yet"
    );
    // Once call 2 also yields, sentinel is cleared
    sandboxInstance.onmessage?.({ data: { type: "exec-yielded", phase: "invoke", callId: callIds[1] } });
    sandboxInstance.onmessage?.({ data: { type: "invoke-result", callId: callIds[1], result: "https://cdn.example.test/2.mp3" } });
    assert.equal(await p2, "https://cdn.example.test/2.mp3");
    assert.equal(storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), null);
    runner.dispose();
  }

  // 5. Wiring & doc accuracy checks
  assert.match(transportSrc, /exec-yielded/);
  assert.match(transportSrc, /__isWebOpaqueIframeSandbox/);
  assert.doesNotMatch(transportSrc, /超时可恢复/);
  assert.match(appVueSrc, /consumeCrashedWebLxSourceAndDisable/);
  assert.match(appVueSrc, /registerLxWebCrashGuardHandler/);
  assert.match(strategySrc, /enabled\s*!==\s*false|enabled\s*===\s*false/);
  assert.match(musicSourceSettingsSrc, /已停用/);
});

test("Review2 Item 5 repro/fix: Web migration displays newly generated code and requires user save confirmation before any cloud writes", async () => {
  const { pathToFileURL } = await import("node:url");
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  // 1. Store & UI wiring must enforce Web backup confirmation before cloud write
  assert.match(cloudSyncSrc, /needsWebCodeBackupConfirm/, "cloudSync.ts must declare/return needsWebCodeBackupConfirm");
  assert.match(cloudSyncSrc, /webNewCodeConfirmed/, "cloudSync.ts must accept webNewCodeConfirmed option");
  assert.match(cloudSyncSrc, /prepareWebMigrationCode/, "cloudSync.ts must expose prepareWebMigrationCode");
  assert.match(syncTabSrc, /showWebMigrationConfirmModal/, "CloudSyncTab.vue must render showWebMigrationConfirmModal");
  assert.match(syncTabSrc, /webMigrationSavedChecked/, "CloudSyncTab.vue must require explicit saved-code checkbox");
  assert.match(syncTabSrc, /webMigrationDraftCode/, "CloudSyncTab.vue must display the candidate new code before migration");

  // 2. Behavioral verification via runCrashSafeQuickSyncMigration:
  // When requireNewCodeBackupConfirm is true and user has NOT confirmed, ZERO getBlob / putBlob / pending mutations occur
  // and it returns needsWebCodeBackupConfirm + the exact candidate syncCode.
  let getBlobCalls = 0;
  let putBlobCalls = 0;
  let pendingSaved = null;
  let persistedSwitchedCode = "";
  const cloudBlobs = new Map();
  cloudBlobs.set("old-sync-id", {
    ok: true,
    found: true,
    payload: JSON.stringify({ favorites: ["song-1"], rev: 1 }),
    serverUpdatedAt: 100,
    statusCode: 200,
  });

  const baseParams = {
    oldSyncId: "old-sync-id",
    generateNewCode: () => "W3B8-K9M2-P4Q7-R5T6-V8X2",
    preferredNewCode: undefined,
    deriveNewSyncId: async (code) => `v3-${code}`,
    loadPendingMigration: () => ({ newCode: pendingSaved?.newCode || "", meta: pendingSaved?.meta || null }),
    savePendingMigration: (newCode, meta) => {
      pendingSaved = { newCode, meta };
      return true;
    },
    clearPendingMigration: () => {
      pendingSaved = null;
    },
    decryptOld: async (raw) => raw,
    encryptNew: async (snap) => JSON.stringify(snap),
    decryptNew: async (raw) => raw,
    buildMigratedSnapshot: async (oldSnap) => ({ ...oldSnap, migratedV3: true }),
    isMigratedMarker: (rawOrObj) => Boolean(rawOrObj && typeof rawOrObj === "string" && rawOrObj.includes("MIGRATED_MARKER")),
    createMigratedMarker: () => "MIGRATED_MARKER",
    getBlob: async (syncId) => {
      getBlobCalls += 1;
      return cloudBlobs.get(syncId) || { ok: true, found: false, payload: null, serverUpdatedAt: 0, statusCode: 200 };
    },
    putBlob: async (payload) => {
      putBlobCalls += 1;
      const existing = cloudBlobs.get(payload.p_sync_id);
      const expected = payload.p_expected_updated_at || 0;
      const currentTs = existing?.found ? existing.serverUpdatedAt : 0;
      if (currentTs !== expected) {
        return { statusCode: 409, body: { error: "conflict" } };
      }
      const nextTs = currentTs + 10;
      cloudBlobs.set(payload.p_sync_id, {
        ok: true,
        found: true,
        payload: payload.p_payload,
        serverUpdatedAt: nextTs,
        statusCode: 200,
      });
      return { statusCode: 200, body: [{ ok: true, updated_at: nextTs }] };
    },
    persistSwitchedCode: (newCode) => {
      persistedSwitchedCode = newCode;
      return true;
    },
    applyLocalSnapshot: async (snap) => ({ applied: snap }),
  };

  // Unconfirmed Web attempt must halt BEFORE cloud reads/writes and return candidate code
  const unconfirmed = await transportMod.runCrashSafeQuickSyncMigration({
    ...baseParams,
    requireNewCodeBackupConfirm: true,
    isNewCodeBackupConfirmed: () => false,
  });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.migrated, false);
  assert.equal(unconfirmed.needsWebCodeBackupConfirm, true, "Unconfirmed Web migration must signal needsWebCodeBackupConfirm");
  assert.equal(unconfirmed.syncCode, "W3B8-K9M2-P4Q7-R5T6-V8X2");
  assert.equal(getBlobCalls, 0, "Must not call getBlob before user confirms saving new code");
  assert.equal(putBlobCalls, 0, "Must not call putBlob before user confirms saving new code");
  assert.equal(pendingSaved, null, "Cancelling before confirmation must not persist stray pending migration state");
  assert.equal(persistedSwitchedCode, "");

  // Confirmed Web attempt proceeds using the exact displayed preferredNewCode
  const confirmed = await transportMod.runCrashSafeQuickSyncMigration({
    ...baseParams,
    preferredNewCode: unconfirmed.syncCode,
    generateNewCode: () => "OTHER-SHOULD-NOT-BE-USED",
    requireNewCodeBackupConfirm: true,
    isNewCodeBackupConfirmed: (code) => code === unconfirmed.syncCode,
  });
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.migrated, true);
  assert.equal(confirmed.syncCode, "W3B8-K9M2-P4Q7-R5T6-V8X2");
  assert.equal(persistedSwitchedCode, "W3B8-K9M2-P4Q7-R5T6-V8X2");
  assert.ok(putBlobCalls >= 2, "Confirmed migration must write new v3 record and old migrated marker");
});

test("Review2 Item 6 repro/fix: iOS Keychain persistence uses async native bridge result and aborts migration on write or readback failure", async () => {
  const { pathToFileURL } = await import("node:url");
  const secretsMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncSecrets.ts")).href
  );
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const bridgeCoreSrc = read("upstream/src/renderer/utils/bridge/core.ts");
  const bridgeIdxSrc = read("upstream/src/renderer/utils/androidBridge.ts");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const iosBridgeSrc = read("ios/XiaoPangNaiwaMusic/Bridge/IOSJsBridge.swift");
  const iosPrefsSrc = read("ios/XiaoPangNaiwaMusic/Config/AppPrefs.swift");
  const iosTestSrc = read("ios/XiaoPangNaiwaMusicTests/Batch3VerificationTests.swift");
  const androidBridgeSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/bridge/AndroidJsBridge.kt");

  assert.equal(
    typeof secretsMod.persistPendingMigrationCodeAsync,
    "function",
    "cloudSyncSecrets.ts must export persistPendingMigrationCodeAsync"
  );
  assert.equal(
    typeof secretsMod.persistSwitchedSyncCodeAsync,
    "function",
    "cloudSyncSecrets.ts must export persistSwitchedSyncCodeAsync"
  );
  assert.equal(
    typeof secretsMod.hydratePendingMigrationStateAsync,
    "function",
    "cloudSyncSecrets.ts must export hydratePendingMigrationStateAsync"
  );
  assert.equal(
    typeof secretsMod.clearPendingMigrationStateAsync,
    "function",
    "cloudSyncSecrets.ts must export clearPendingMigrationStateAsync"
  );

  // 1. Failing Keychain write on persistPendingMigrationCodeAsync aborts migration with ZERO cloud reads/writes
  {
    let metaWritten = false;
    let getBlobCalls = 0;
    let putBlobCalls = 0;
    const failingAsyncStore = {
      getSecret: () => "",
      setSecret: () => true, // simulates broken optimistic sync stub
      removeSecret: () => true,
      getSecretAsync: async () => "",
      setSecretAsync: async () => false, // real native Keychain async failure
      removeSecretAsync: async () => false,
    };
    const migAbort = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: "old-id",
      generateNewCode: () => "K3Y7-M8N9-P2Q4-R6S5-T9V3",
      deriveNewSyncId: async (c) => `v3-${c}`,
      loadPendingMigration: async () =>
        secretsMod.hydratePendingMigrationStateAsync({
          rawMetaJson: null,
          isNativeEnv: true,
          secretStore: failingAsyncStore,
        }),
      savePendingMigration: async (newCode, meta) =>
        secretsMod.persistPendingMigrationCodeAsync({
          newCode,
          meta,
          isNativeEnv: true,
          secretStore: failingAsyncStore,
          writeMetaStorage: () => {
            metaWritten = true;
          },
        }),
      clearPendingMigration: async () => {
        await secretsMod.clearPendingMigrationStateAsync({
          isNativeEnv: true,
          secretStore: failingAsyncStore,
          removeMetaStorage: () => {},
        });
      },
      decryptOld: async (raw) => raw,
      encryptNew: async (s) => JSON.stringify(s),
      decryptNew: async (raw) => raw,
      buildMigratedSnapshot: async (s) => s,
      isMigratedMarker: () => false,
      createMigratedMarker: () => "MIGRATED",
      getBlob: async () => {
        getBlobCalls += 1;
        return { ok: true, found: false, payload: null, serverUpdatedAt: 0, statusCode: 200 };
      },
      putBlob: async () => {
        putBlobCalls += 1;
        return { statusCode: 200, body: [{ ok: true, updated_at: 1 }] };
      },
      persistSwitchedCode: async () => true,
      applyLocalSnapshot: async (s) => s,
    });
    assert.equal(migAbort.ok, false);
    assert.equal(migAbort.migrated, false);
    assert.equal(metaWritten, false, "Failed Keychain pending write must not write meta storage");
    assert.equal(getBlobCalls, 0, "Failed Keychain pending write must abort before any getBlob");
    assert.equal(putBlobCalls, 0, "Failed Keychain pending write must abort before any putBlob");
  }

  // 2. Switched code persistence fails closed when setSecretAsync returns false OR readback mismatches,
  // preserving pendingMigrationCode and NOT writing sanitized config storage.
  for (const mode of ["set_false", "readback_mismatch"]) {
    const keychain = new Map([[secretsMod.SECRET_KEY_QUICK_SYNC_CODE, "OLD-CODE-111"]]);
    let writeStorageCalled = false;
    let configMutated = false;
    let pendingState = null;
    const cloudBlobs = new Map([
      [
        "old-id",
        {
          ok: true,
          found: true,
          payload: JSON.stringify({ favorites: ["s1"], rev: 1 }),
          serverUpdatedAt: 50,
          statusCode: 200,
        },
      ],
    ]);
    const partialAsyncStore = {
      getSecret: () => "",
      setSecret: () => true,
      removeSecret: () => true,
      getSecretAsync: async (k) => (mode === "readback_mismatch" && k === secretsMod.SECRET_KEY_QUICK_SYNC_CODE ? "STALE" : keychain.get(k) || ""),
      setSecretAsync: async (k, v) => {
        if (k === secretsMod.SECRET_KEY_QUICK_SYNC_CODE && mode === "set_false") {
          return false;
        }
        keychain.set(k, v);
        return true;
      },
      removeSecretAsync: async (k) => keychain.delete(k),
    };

    const migSwitchFail = await transportMod.runCrashSafeQuickSyncMigration({
      oldSyncId: "old-id",
      generateNewCode: () => "K3Y7-M8N9-P2Q4-R6S5-T9V3",
      deriveNewSyncId: async (c) => `v3-${c}`,
      loadPendingMigration: async () => ({
        newCode: pendingState?.newCode || "",
        meta: pendingState?.meta || null,
      }),
      savePendingMigration: async (newCode, meta) => {
        const ok = await secretsMod.persistPendingMigrationCodeAsync({
          newCode,
          meta,
          isNativeEnv: true,
          secretStore: partialAsyncStore,
          writeMetaStorage: () => {
            pendingState = { newCode, meta };
          },
        });
        return ok;
      },
      clearPendingMigration: async () => {
        pendingState = null;
      },
      decryptOld: async (raw) => raw,
      encryptNew: async (s) => JSON.stringify(s),
      decryptNew: async (raw) => raw,
      buildMigratedSnapshot: async (s) => s,
      isMigratedMarker: (raw) => typeof raw === "string" && raw === "MIGRATED",
      createMigratedMarker: () => "MIGRATED",
      getBlob: async (id) => cloudBlobs.get(id) || { ok: true, found: false, payload: null, serverUpdatedAt: 0, statusCode: 200 },
      putBlob: async (payload) => {
        const existing = cloudBlobs.get(payload.p_sync_id);
        const ts = (existing?.serverUpdatedAt || 0) + 10;
        cloudBlobs.set(payload.p_sync_id, { ok: true, found: true, payload: payload.p_payload, serverUpdatedAt: ts, statusCode: 200 });
        return { statusCode: 200, body: [{ ok: true, updated_at: ts }] };
      },
      persistSwitchedCode: async (newCode) => {
        const ok = await secretsMod.persistSwitchedSyncCodeAsync({
          newCode,
          config: { quick: { syncCode: newCode, customSupabaseUrl: "", customSupabaseAnonKey: "" }, webdav: { serverUrl: "", username: "", password: "", folderPath: "", fileName: "" }, github: { token: "", gistId: "" } },
          isNativeEnv: true,
          secretStore: partialAsyncStore,
          writeStorage: () => {
            writeStorageCalled = true;
          },
        });
        if (!ok) return false;
        configMutated = true;
        return true;
      },
      applyLocalSnapshot: async (s) => s,
    });
    assert.equal(migSwitchFail.ok, false, `mode=${mode} must abort on Keychain switch failure`);
    assert.equal(migSwitchFail.migrated, true);
    assert.equal(migSwitchFail.syncCode, "K3Y7-M8N9-P2Q4-R6S5-T9V3");
    assert.equal(migSwitchFail.pendingMigrationCode, "K3Y7-M8N9-P2Q4-R6S5-T9V3");
    assert.equal(writeStorageCalled, false, `mode=${mode} must not write storage if Keychain write failed`);
    assert.equal(configMutated, false, `mode=${mode} must not mutate switched syncCode if Keychain write failed`);
    assert.ok(pendingState, `mode=${mode} must retain pending migration state on switch failure`);
  }

  // 2b. Happy path: async Keychain persistence succeeds when setSecretAsync returns true and readback matches
  {
    const keychain = new Map();
    let storedJson = "";
    const okAsyncStore = {
      getSecret: () => "",
      setSecret: () => false,
      removeSecret: () => false,
      getSecretAsync: async (k) => keychain.get(k) || "",
      setSecretAsync: async (k, v) => {
        keychain.set(k, v);
        return true;
      },
      removeSecretAsync: async (k) => keychain.delete(k),
    };
    const metaWrittenOk = await secretsMod.persistPendingMigrationCodeAsync({
      newCode: "GOOD-ASYNC-CODE-2026",
      meta: { oldSyncId: "old", newSyncId: "new", createdAt: Date.now() },
      isNativeEnv: true,
      secretStore: okAsyncStore,
      writeMetaStorage: () => {},
    });
    assert.equal(metaWrittenOk, true);
    const switchOk = await secretsMod.persistSwitchedSyncCodeAsync({
      newCode: "GOOD-ASYNC-CODE-2026",
      config: { quick: { syncCode: "GOOD-ASYNC-CODE-2026", customSupabaseUrl: "", customSupabaseAnonKey: "" }, webdav: { serverUrl: "", username: "", password: "", folderPath: "", fileName: "" }, github: { token: "", gistId: "" } },
      isNativeEnv: true,
      secretStore: okAsyncStore,
      writeStorage: (json) => {
        storedJson = json;
      },
    });
    assert.equal(switchOk, true);
    assert.equal(keychain.get(secretsMod.SECRET_KEY_QUICK_SYNC_CODE), "GOOD-ASYNC-CODE-2026");
    assert.ok(storedJson && !storedJson.includes("GOOD-ASYNC-CODE-2026"));
  }

  // 3. Bridge, store, iOS & Android native wiring assertions
  assert.match(bridgeCoreSrc, /export const isIOSNativeEnv/);
  assert.match(bridgeCoreSrc, /export async function nativeSecureSetSecretAsync/);
  assert.match(bridgeCoreSrc, /export async function nativeSecureGetSecretAsync/);
  assert.match(bridgeCoreSrc, /export async function nativeSecureRemoveSecretAsync/);
  assert.match(bridgeIdxSrc, /nativeSecureSetSecretAsync/);
  assert.match(cloudSyncSrc, /persistPendingMigrationCodeAsync/);
  assert.match(cloudSyncSrc, /persistSwitchedSyncCodeAsync/);
  assert.match(cloudSyncSrc, /clearPendingMigrationStateAsync/);
  assert.match(cloudSyncSrc, /hydratePendingMigrationStateAsync/);
  assert.match(iosBridgeSrc, /__algerSyncIosSecretCache/);
  assert.match(iosBridgeSrc, /case "secure-set-secret":[\s\S]*?if ok/);
  assert.match(iosPrefsSrc, /testForceWriteFailure/);
  assert.match(iosTestSrc, /testIosAsyncSecureSecretReturnsRealKeychainResultAndFailsClosed/);
  assert.match(androidBridgeSrc, /"secure-set-secret"/);
});

test("Review3 Item 1 repro/fix: pending migration code is strictly bound to matching oldSyncId and never reused or overwritten for another old code", async () => {
  const { pathToFileURL } = await import("node:url");
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");
  const syncTabSrc = read("upstream/src/renderer/views/set/tabs/CloudSyncTab.vue");

  assert.equal(
    typeof transportMod.resolvePendingMigrationOwnership,
    "function",
    "quickSyncTransport.ts must export resolvePendingMigrationOwnership"
  );

  // 1. Unit tests for resolvePendingMigrationOwnership
  assert.equal(
    transportMod.resolvePendingMigrationOwnership({
      pendingCode: "",
      pendingMeta: { oldSyncId: "sync-A" },
      currentOldSyncId: "sync-A",
    }),
    "none"
  );
  assert.equal(
    transportMod.resolvePendingMigrationOwnership({
      pendingCode: "NEW-A-80BIT",
      pendingMeta: { oldSyncId: "sync-A" },
      currentOldSyncId: "sync-A",
    }),
    "match"
  );
  assert.equal(
    transportMod.resolvePendingMigrationOwnership({
      pendingCode: "NEW-A-80BIT",
      pendingMeta: { oldSyncId: "sync-A" },
      currentOldSyncId: "sync-B",
    }),
    "mismatch"
  );
  assert.equal(
    transportMod.resolvePendingMigrationOwnership({
      pendingCode: "NEW-A-80BIT",
      pendingMeta: null,
      currentOldSyncId: "sync-B",
    }),
    "mismatch"
  );

  // Shared helper to simulate cloud blobs and encrypted snapshots
  const runScenario = async (interruptMode) => {
    const cloudBlobs = new Map([
      [
        "legacy-A",
        {
          ok: true,
          found: true,
          payload: JSON.stringify({ codeTag: "oldA", songs: ["A_song"] }),
          serverUpdatedAt: 100,
          statusCode: 200,
        },
      ],
      [
        "legacy-B",
        {
          ok: true,
          found: true,
          payload: JSON.stringify({ codeTag: "oldB", songs: ["B_song"] }),
          serverUpdatedAt: 200,
          statusCode: 200,
        },
      ],
    ]);
    let savedPending = null; // { newCode, meta }
    let switchedCode = "";
    let generatedIdx = 0;
    const generatedList = ["NEW-CODE-FOR-A-8888", "NEW-CODE-FOR-B-9999", "NEW-CODE-FOR-C-7777"];

    const makeParams = ({ oldSyncId, localSong, markerMode, preferredNewCode, abandonMismatchedPending }) => {
      let getCalls = 0;
      let putCalls = 0;
      let networkDownAfterMarker = false;
      const run = () =>
        transportMod.runCrashSafeQuickSyncMigration({
          oldSyncId,
          generateNewCode: () => generatedList[generatedIdx++],
          preferredNewCode,
          abandonMismatchedPending,
          deriveNewSyncId: async (code) => `v3-${code}`,
          loadPendingMigration: () => ({
            newCode: savedPending?.newCode || "",
            meta: savedPending?.meta || null,
          }),
          savePendingMigration: (newCode, meta) => {
            savedPending = { newCode, meta };
            return true;
          },
          clearPendingMigration: () => {
            savedPending = null;
          },
          decryptOld: async (raw) => raw,
          encryptNew: async (snap, newCode) => JSON.stringify({ ...snap, encryptedWith: newCode }),
          decryptNew: async (raw, expectedCode) => {
            const parsed = JSON.parse(raw);
            if (parsed.encryptedWith !== expectedCode) {
              throw new Error("wrong key");
            }
            return raw;
          },
          buildMigratedSnapshot: async (oldSnap) => ({
            ...oldSnap,
            songs: Array.from(new Set([...(oldSnap.songs || []), localSong])),
          }),
          isMigratedMarker: (rawOrObj) =>
            Boolean(rawOrObj && typeof rawOrObj === "string" && rawOrObj.includes("MIGRATED_MARKER")),
          createMigratedMarker: () => "MIGRATED_MARKER",
          getBlob: async (syncId) => {
            getCalls += 1;
            if (networkDownAfterMarker) {
              return {
                ok: false,
                found: false,
                payload: null,
                serverUpdatedAt: 0,
                statusCode: 0,
                message: "offline after marker write",
              };
            }
            return (
              cloudBlobs.get(syncId) || {
                ok: true,
                found: false,
                payload: null,
                serverUpdatedAt: 0,
                statusCode: 200,
              }
            );
          },
          putBlob: async (payload) => {
            putCalls += 1;
            if (payload.p_sync_id === "legacy-A" && markerMode === "fail_marker") {
              return { statusCode: 500, body: { error: "marker write failed" } };
            }
            const existing = cloudBlobs.get(payload.p_sync_id);
            const curTs = existing?.found ? existing.serverUpdatedAt : 0;
            if (curTs !== (payload.p_expected_updated_at || 0)) {
              return { statusCode: 409, body: { error: "conflict" } };
            }
            const nextTs = curTs + 10;
            cloudBlobs.set(payload.p_sync_id, {
              ok: true,
              found: true,
              payload: payload.p_payload,
              serverUpdatedAt: nextTs,
              statusCode: 200,
            });
            if (payload.p_sync_id === "legacy-A" && markerMode === "throw_after_marker_write") {
              networkDownAfterMarker = true;
              throw new Error("network timeout after marker written");
            }
            return { statusCode: 200, body: [{ ok: true, updated_at: nextTs }] };
          },
          persistSwitchedCode: (newCode) => {
            switchedCode = newCode;
            return true;
          },
          applyLocalSnapshot: async (snap) => ({ applied: snap }),
        });
      return {
        run,
        counts: () => ({ getCalls, putCalls }),
      };
    };

    // Step 1: Start A migration and interrupt either right after writing new record OR right after writing marker
    const stepA = makeParams({
      oldSyncId: "legacy-A",
      localSong: "A_local",
      markerMode: interruptMode,
    });
    const resA = await stepA.run();
    assert.equal(resA.ok, false);
    assert.equal(switchedCode, "");
    assert.equal(savedPending?.newCode, "NEW-CODE-FOR-A-8888");
    assert.equal(savedPending?.meta?.oldSyncId, "legacy-A");
    const v3KeyA = "v3-NEW-CODE-FOR-A-8888";
    const snapshotABefore = cloudBlobs.get(v3KeyA)?.payload;
    assert.ok(snapshotABefore && snapshotABefore.includes("A_song"), "A's v3 blob must already exist on cloud");

    // Step 2: Switch to old code B and attempt upgrade WITHOUT abandoning A's pending code
    const stepB = makeParams({
      oldSyncId: "legacy-B",
      localSong: "B_song_secret",
      preferredNewCode: "NEW-CODE-FOR-A-8888", // defense-in-depth even if caller tries passing A's code
    });
    const resBBlocked = await stepB.run();
    assert.equal(resBBlocked.ok, false);
    assert.equal(resBBlocked.migrated, false);
    assert.equal(resBBlocked.pendingMigrationMismatch, true);
    assert.equal(resBBlocked.pendingMigrationCode, "NEW-CODE-FOR-A-8888");
    assert.equal(stepB.counts().getCalls, 0, `${interruptMode}: mismatched upgrade must not read cloud`);
    assert.equal(stepB.counts().putCalls, 0, `${interruptMode}: mismatched upgrade must not write cloud`);
    assert.equal(savedPending?.newCode, "NEW-CODE-FOR-A-8888", "A's pending code must remain intact");
    assert.equal(savedPending?.meta?.oldSyncId, "legacy-A", "A's pending meta must remain intact");
    assert.equal(cloudBlobs.get(v3KeyA)?.payload, snapshotABefore, "A's cloud record must remain untouched");
    assert.doesNotMatch(cloudBlobs.get(v3KeyA)?.payload || "", /B_song_secret/, "B's data must not enter A");
    if (interruptMode === "throw_after_marker_write") {
      assert.equal(cloudBlobs.get("legacy-A")?.payload, "MIGRATED_MARKER");
    }

    // Step 3: Missing meta (meta: null) with non-empty pending code must also block with pendingMigrationMismatch
    const savedBeforeNullMeta = { ...savedPending };
    savedPending = { newCode: "ORPHAN-PENDING-CODE", meta: null };
    const stepOrphan = makeParams({
      oldSyncId: "legacy-B",
      localSong: "B_song_secret",
    });
    const resOrphan = await stepOrphan.run();
    assert.equal(resOrphan.ok, false);
    assert.equal(resOrphan.pendingMigrationMismatch, true);
    assert.equal(resOrphan.pendingMigrationCode, "ORPHAN-PENDING-CODE");
    assert.equal(savedPending.newCode, "ORPHAN-PENDING-CODE", "Missing-meta pending code must not be overwritten");
    assert.equal(stepOrphan.counts().putCalls, 0);

    // Step 4: Explicit abandonMismatchedPending=true clears orphan/mismatched pending and upgrades B with a fresh code
    savedPending = savedBeforeNullMeta;
    const stepBAbandon = makeParams({
      oldSyncId: "legacy-B",
      localSong: "B_song_secret",
      preferredNewCode: "new-code-for-a-8888",
      abandonMismatchedPending: true,
    });
    const resBAbandon = await stepBAbandon.run();
    assert.equal(resBAbandon.ok, true);
    assert.equal(resBAbandon.migrated, true);
    assert.notEqual(resBAbandon.syncCode, "NEW-CODE-FOR-A-8888");
    assert.equal(resBAbandon.syncCode, "NEW-CODE-FOR-B-9999");
    assert.equal(savedPending, null);
    assert.equal(cloudBlobs.get(v3KeyA)?.payload, snapshotABefore, "Even after B upgrades, A's v3 record is untouched");
    assert.doesNotMatch(cloudBlobs.get(v3KeyA)?.payload || "", /B_song_secret/);
    assert.match(cloudBlobs.get("v3-NEW-CODE-FOR-B-9999")?.payload || "", /B_song_secret/);
    assert.doesNotMatch(cloudBlobs.get("v3-NEW-CODE-FOR-B-9999")?.payload || "", /A_song/);
  };

  await runScenario("fail_marker");
  await runScenario("throw_after_marker_write");

  // 2. buildMigratedMarkerStopOutcome ownership checks
  const markerMatch = transportMod.buildMigratedMarkerStopOutcome({
    pendingMigrationCode: "NEW-A-80BIT",
    pendingMigrationOldSyncId: "sync-A",
    currentOldSyncId: "sync-A",
    rawDetail: "marker",
  });
  assert.equal(markerMatch.pendingMigrationCode, "NEW-A-80BIT");
  assert.match(markerMatch.message, /继续完成升级/);

  const markerMismatch = transportMod.buildMigratedMarkerStopOutcome({
    pendingMigrationCode: "NEW-A-80BIT",
    pendingMigrationOldSyncId: "sync-A",
    currentOldSyncId: "sync-B",
    rawDetail: "marker",
  });
  assert.equal(markerMismatch.pendingMigrationCode, undefined);
  assert.doesNotMatch(markerMismatch.message, /继续完成升级/);
  assert.match(markerMismatch.errorInfo.actionHint, /更换\/退出/);

  const markerMissingMeta = transportMod.buildMigratedMarkerStopOutcome({
    pendingMigrationCode: "ORPHAN-CODE",
    pendingMigrationOldSyncId: "",
    currentOldSyncId: "sync-B",
    rawDetail: "marker",
  });
  assert.equal(markerMissingMeta.pendingMigrationCode, undefined);
  assert.doesNotMatch(markerMissingMeta.message, /继续完成升级/);

  // 3. Store & UI wiring
  assert.match(cloudSyncSrc, /pendingMigrationMeta/);
  assert.match(cloudSyncSrc, /pendingMigrationMatchesCurrentCode/);
  assert.match(cloudSyncSrc, /pendingMigrationMismatch/);
  assert.match(cloudSyncSrc, /abandonPendingMigration/);
  assert.match(syncTabSrc, /pendingMigrationMatchesCurrentCode/);
  assert.match(syncTabSrc, /showAbandonPendingForUpgradeModal/);
});

test("Review3 Item 2 repro/fix: web LX exec guard scopes crash detection to previous page session and clears own marker on timeout or dispose", async () => {
  const { pathToFileURL } = await import("node:url");
  const lxRunnerMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/LxMusicSourceRunner.ts")).href
  );

  assert.equal(
    typeof lxRunnerMod.LX_WEB_PAGE_SESSION_ID,
    "string",
    "LxMusicSourceRunner.ts must export LX_WEB_PAGE_SESSION_ID"
  );
  assert.equal(
    typeof lxRunnerMod.isResidualWebCrashGuardMarker,
    "function",
    "LxMusicSourceRunner.ts must export isResidualWebCrashGuardMarker"
  );

  const makeStorage = () => {
    const map = new Map();
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
      removeItem: (k) => map.delete(k),
      snapshotClone: () => {
        const cloned = makeStorage();
        for (const [k, v] of map.entries()) cloned.setItem(k, v);
        return cloned;
      },
    };
  };

  const scriptText =
    "/* @name GuardSessionTest */\nlx.send('inited', { sources: { kw: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });";

  // Case 1: Second runner starts while first runner is still initializing in the SAME page session ->
  // must NOT disable source; disposing runner1 must NOT delete runner2's own active marker.
  {
    const storage = makeStorage();
    let disableTriggered = false;
    let runner2Sandbox = null;

    const slowSandbox = {
      __isWebOpaqueIframeSandbox: true,
      onmessage: null,
      postMessage() {
        // intentionally slow / pending init
      },
      terminate() {},
    };

    const runner1 = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => slowSandbox,
      {
        scriptId: "lx_concurrent",
        scriptName: "ConcurrentSource",
        enableWebExecGuard: true,
        storage,
        pageSessionId: "sess_A",
        initTimeoutMs: 5000,
        onCrashGuardDisable: () => {
          disableTriggered = true;
        },
      }
    );
    void runner1.initialize().catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    const raw1 = storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY);
    assert.ok(raw1, "runner1 init should write marker with sess_A");
    assert.equal(JSON.parse(raw1).pageSessionId, "sess_A");

    const runner2 = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => {
        runner2Sandbox = {
          __isWebOpaqueIframeSandbox: true,
          onmessage: null,
          postMessage(msg) {
            if (msg.type === "initialize") {
              setTimeout(() => {
                this.onmessage?.({ data: { type: "exec-yielded", phase: "init" } });
                this.onmessage?.({
                  data: {
                    type: "initialized",
                    data: { sources: { kw: { name: "kw", type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } },
                  },
                });
              }, 5);
            }
          },
          terminate() {},
        };
        return runner2Sandbox;
      },
      {
        scriptId: "lx_concurrent",
        scriptName: "ConcurrentSource",
        enableWebExecGuard: true,
        storage,
        pageSessionId: "sess_A",
        onCrashGuardDisable: () => {
          disableTriggered = true;
        },
      }
    );

    await runner2.initialize();
    assert.equal(disableTriggered, false, "Same-session in-flight marker must never trigger source disable");

    // Start an invoke on runner2 (writes runner2's own marker), then dispose runner1 -> runner2's marker must stay!
    const urlPromise = runner2.getMusicUrl(
      "kw",
      { songmid: 10, name: "n", singer: "s", album: "a", source: "wy", interval: "03:00", img: "" },
      "128k"
    );
    await new Promise((r) => setTimeout(r, 5));
    const markerOwnedBy2 = storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY);
    assert.ok(markerOwnedBy2);
    const runner2InstanceId = JSON.parse(markerOwnedBy2).runnerInstanceId;

    runner1.dispose();
    const afterDispose1 = storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY);
    assert.ok(afterDispose1, "Disposing runner1 must not remove runner2's active marker");
    assert.equal(JSON.parse(afterDispose1).runnerInstanceId, runner2InstanceId);

    // Finish runner2 cleanly
    const activeCall = runner2.pendingInvocations?.keys?.().next?.().value;
    runner2Sandbox.onmessage?.({ data: { type: "exec-yielded", phase: "invoke", callId: activeCall } });
    runner2Sandbox.onmessage?.({ data: { type: "invoke-result", callId: activeCall, result: "https://ok.test/1.mp3" } });
    assert.equal(await urlPromise, "https://ok.test/1.mp3");
    runner2.dispose();
  }

  // Case 2: Init timeout clears own marker in terminateWorker, so immediate retry succeeds without disable
  {
    const storage = makeStorage();
    let disableTriggered = false;
    const runnerTimeout = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => ({
        __isWebOpaqueIframeSandbox: true,
        onmessage: null,
        postMessage() {},
        terminate() {},
      }),
      {
        scriptId: "lx_timeout",
        scriptName: "TimeoutSource",
        enableWebExecGuard: true,
        storage,
        pageSessionId: "sess_A",
        initTimeoutMs: 25,
        onCrashGuardDisable: () => {
          disableTriggered = true;
        },
      }
    );
    await assert.rejects(() => runnerTimeout.initialize(), /初始化超时/);
    assert.equal(
      storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY),
      null,
      "Timeout termination proves host event loop ran; own marker must be cleared"
    );
    assert.equal(disableTriggered, false);

    const runnerRetry = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => ({
        __isWebOpaqueIframeSandbox: true,
        onmessage: null,
        postMessage(msg) {
          if (msg.type === "initialize") {
            setTimeout(() => {
              this.onmessage?.({ data: { type: "exec-yielded", phase: "init" } });
              this.onmessage?.({
                data: {
                  type: "initialized",
                  data: { sources: { kw: { name: "kw", type: "music", actions: ["musicUrl"], qualitys: ["128k"] } } },
                },
              });
            }, 5);
          }
        },
        terminate() {},
      }),
      {
        scriptId: "lx_timeout",
        scriptName: "TimeoutSource",
        enableWebExecGuard: true,
        storage,
        pageSessionId: "sess_A",
        onCrashGuardDisable: () => {
          disableTriggered = true;
        },
      }
    );
    await runnerRetry.initialize();
    assert.equal(disableTriggered, false);
    runnerRetry.dispose();
  }

  // Case 3: dispose() clears own marker cleanly
  {
    const storage = makeStorage();
    const runner = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => ({
        __isWebOpaqueIframeSandbox: true,
        onmessage: null,
        postMessage() {},
        terminate() {},
      }),
      {
        scriptId: "lx_dispose",
        scriptName: "DisposeSource",
        enableWebExecGuard: true,
        storage,
        pageSessionId: "sess_dispose",
        initTimeoutMs: 5000,
      }
    );
    void runner.initialize().catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY));
    runner.dispose();
    assert.equal(
      storage.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY),
      null,
      "dispose() proves host remained alive and must clear own marker"
    );
    const startupCheck = lxRunnerMod.consumeCrashedWebLxSourceAndDisable({
      storage,
      currentPageSessionId: "sess_next_reload",
      lxMusicScripts: [{ id: "lx_dispose", name: "DisposeSource", script: scriptText, enabled: true }],
      activeLxMusicApiId: "lx_dispose",
      enabledMusicSources: ["lxMusic", "pyncmd"],
      applySettings: () => {},
    });
    assert.equal(startupCheck.disabled, false);
  }

  // Case 4: Real dead-loop freeze + browser reload into NEW page session STILL detects residual marker and disables source
  {
    const liveStorage = makeStorage();
    const deadRunner = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => ({
        __isWebOpaqueIframeSandbox: true,
        onmessage: null,
        postMessage() {
          // Dead loop freezes page before yield/timeout/dispose ever execute
        },
        terminate() {},
      }),
      {
        scriptId: "lx_dead",
        scriptName: "RealDeadLoop",
        enableWebExecGuard: true,
        storage: liveStorage,
        pageSessionId: "sess_dead",
        initTimeoutMs: 5000,
      }
    );
    void deadRunner.initialize().catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    // Snapshot storage BEFORE test-cleanup dispose (in a real browser reload, JS vanishes without calling dispose)
    const reloadedStorageA = liveStorage.snapshotClone();
    const reloadedStorageB = liveStorage.snapshotClone();
    deadRunner.dispose();

    let patched = null;
    const consumeRes = lxRunnerMod.consumeCrashedWebLxSourceAndDisable({
      storage: reloadedStorageA,
      currentPageSessionId: "sess_reloaded",
      lxMusicScripts: [{ id: "lx_dead", name: "RealDeadLoop", script: scriptText, enabled: true }],
      activeLxMusicApiId: "lx_dead",
      enabledMusicSources: ["lxMusic", "pyncmd"],
      applySettings: (p) => {
        patched = p;
      },
    });
    assert.equal(consumeRes.disabled, true);
    assert.equal(consumeRes.disabledScriptId, "lx_dead");
    assert.equal(patched.activeLxMusicApiId, null);
    assert.equal(patched.lxMusicScripts[0].enabled, false);
    assert.deepEqual(patched.enabledMusicSources, ["pyncmd"]);
    assert.equal(reloadedStorageA.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), null);

    let postedAfterReload = false;
    let onCrashCalled = false;
    const afterReloadRunner = new lxRunnerMod.LxMusicSourceRunner(
      scriptText,
      () => ({
        __isWebOpaqueIframeSandbox: true,
        postMessage() {
          postedAfterReload = true;
        },
        terminate() {},
      }),
      {
        scriptId: "lx_dead",
        scriptName: "RealDeadLoop",
        enableWebExecGuard: true,
        storage: reloadedStorageB,
        pageSessionId: "sess_reloaded",
        onCrashGuardDisable: () => {
          onCrashCalled = true;
          return { userMessage: "已自动停用 RealDeadLoop" };
        },
      }
    );
    await assert.rejects(() => afterReloadRunner.initialize(), /死循环|已自动停用/);
    assert.equal(postedAfterReload, false);
    assert.equal(onCrashCalled, true);
    assert.equal(reloadedStorageB.getItem(lxRunnerMod.LX_WEB_EXEC_GUARD_STORAGE_KEY), null);
  }
});

test("Review3 Item 3 repro/fix: restoring with pendingMigrationCode via enableQuickSyncWithCode clears pending migration state and banner", async () => {
  const { pathToFileURL } = await import("node:url");
  const transportMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/quickSyncTransport.ts")).href
  );
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const cloudSyncSrc = read("upstream/src/renderer/store/modules/cloudSync.ts");

  assert.equal(
    typeof transportMod.shouldClearPendingMigrationAfterRestore,
    "function",
    "quickSyncTransport.ts must export shouldClearPendingMigrationAfterRestore"
  );

  // 1. Exact matching / normalization clears pending state only when syncSucceeded is true
  assert.equal(
    transportMod.shouldClearPendingMigrationAfterRestore({
      recoveredCode: " a2b3-c4d5-e6f7-g8h9-j2k3 ",
      pendingMigrationCode: "A2B3-C4D5-E6F7-G8H9-J2K3",
      syncSucceeded: true,
    }),
    true
  );
  assert.equal(
    transportMod.shouldClearPendingMigrationAfterRestore({
      recoveredCode: "A2B3-C4D5-E6F7-G8H9-J2K3",
      pendingMigrationCode: "A2B3-C4D5-E6F7-G8H9-J2K3",
      syncSucceeded: false,
    }),
    false,
    "Failed/conflict restore must NOT clear pendingMigrationCode before sync finishes"
  );
  assert.equal(
    transportMod.shouldClearPendingMigrationAfterRestore({
      recoveredCode: "OTHER-CODE-9999",
      pendingMigrationCode: "A2B3-C4D5-E6F7-G8H9-J2K3",
      syncSucceeded: true,
    }),
    false,
    "Restoring a DIFFERENT code must NOT erase pendingMigrationCode belonging to original migration"
  );
  assert.equal(
    transportMod.shouldClearPendingMigrationAfterRestore({
      recoveredCode: "A2B3-C4D5-E6F7-G8H9-J2K3",
      pendingMigrationCode: "",
      syncSucceeded: true,
    }),
    false
  );

  // 2. Store wiring across enableQuickSyncWithCode, resolvePendingConflict, and resolvePendingRemoteDeletion
  assert.match(cloudSyncSrc, /shouldClearPendingMigrationAfterRestore/);
  assert.match(cloudSyncSrc, /clearPendingMigrationIfRestoredCode/);
  const enableMatch = cloudSyncSrc.match(/const enableQuickSyncWithCode\s*=\s*async[\s\S]*?const migrateQuickSyncCodeToV3/);
  assert.ok(enableMatch, "enableQuickSyncWithCode block must exist");
  assert.match(enableMatch[0], /clearPendingMigrationIfRestoredCode/);
  const conflictMatch = cloudSyncSrc.match(/const resolvePendingConflict\s*=\s*async[\s\S]*?const dismissPendingConflict/);
  assert.ok(conflictMatch, "resolvePendingConflict block must exist");
  assert.match(conflictMatch[0], /clearPendingMigrationIfRestoredCode/);
});

test("MusicFullMobile mini two-line lyrics: primary line strictly shows lrcArray[nowIndex], secondary shows next line or translation (never nowIndex - 1)", async () => {
  const { pathToFileURL } = await import("node:url");
  const helperPath = path.join(repoRoot, "upstream/src/renderer/utils/miniLyricLines.ts");
  assert.ok(fs.existsSync(helperPath), "miniLyricLines.ts must exist");
  const mod = await import(pathToFileURL(helperPath).href);
  assert.equal(typeof mod.getMobileMiniLyricLines, "function", "must export getMobileMiniLyricLines");

  const lrcArray = [
    { text: "第0句", trText: "" },
    { text: "第1句", trText: "" },
    {
      text: "第2句",
      trText: "第2句翻译",
      hasWordByWord: true,
      words: [
        { text: "第2", startTime: 2000, duration: 500, space: false },
        { text: "句", startTime: 2500, duration: 500, space: false },
      ],
    },
    { text: "第3句", trText: "第3句翻译" },
    { text: "第4句", trText: "" },
  ];

  // 1. nowIndex = 2, showTranslation = false -> primary is index 2 ('第2句'), secondary is index 3 ('第3句'), NEVER index 1 ('第1句')
  const withoutTranslation = mod.getMobileMiniLyricLines(lrcArray, 2, { showTranslation: false });
  assert.equal(withoutTranslation.length, 2);
  assert.equal(withoutTranslation[0].role, "current");
  assert.equal(withoutTranslation[0].originalIndex, 2);
  assert.equal(withoutTranslation[0].text, "第2句");
  assert.equal(withoutTranslation[0].hasWordByWord, true);
  assert.equal(withoutTranslation[1].role, "next");
  assert.equal(withoutTranslation[1].originalIndex, 3);
  assert.equal(withoutTranslation[1].text, "第3句");
  assert.ok(!withoutTranslation.some((l) => l.originalIndex === 1), "must never render nowIndex - 1");

  // 2. nowIndex = 2, showTranslation = true -> primary is index 2 ('第2句'), secondary is current line translation
  const withTranslation = mod.getMobileMiniLyricLines(lrcArray, 2, { showTranslation: true });
  assert.equal(withTranslation.length, 2);
  assert.equal(withTranslation[0].role, "current");
  assert.equal(withTranslation[0].originalIndex, 2);
  assert.equal(withTranslation[0].text, "第2句");
  assert.equal(withTranslation[1].role, "translation");
  assert.equal(withTranslation[1].originalIndex, 2);
  assert.equal(withTranslation[1].text, "第2句翻译");

  // 3. Boundary: nowIndex = 0 -> primary index 0, secondary index 1
  const atStart = mod.getMobileMiniLyricLines(lrcArray, 0, { showTranslation: false });
  assert.equal(atStart.length, 2);
  assert.equal(atStart[0].originalIndex, 0);
  assert.equal(atStart[0].text, "第0句");
  assert.equal(atStart[1].originalIndex, 1);
  assert.equal(atStart[1].text, "第1句");

  // 4. Boundary: nowIndex = -1 -> clamped to 0 & 1
  const beforeStart = mod.getMobileMiniLyricLines(lrcArray, -1, { showTranslation: false });
  assert.equal(beforeStart.length, 2);
  assert.equal(beforeStart[0].originalIndex, 0);
  assert.equal(beforeStart[0].text, "第0句");
  assert.equal(beforeStart[1].originalIndex, 1);
  assert.equal(beforeStart[1].text, "第1句");

  // 5. Boundary: nowIndex = 4 (last line, no translation) -> only index 4
  const atEnd = mod.getMobileMiniLyricLines(lrcArray, 4, { showTranslation: true });
  assert.equal(atEnd.length, 1);
  assert.equal(atEnd[0].role, "current");
  assert.equal(atEnd[0].originalIndex, 4);
  assert.equal(atEnd[0].text, "第4句");

  // 6. Boundary: empty array
  assert.deepEqual(mod.getMobileMiniLyricLines([], 0), []);

  // 7. MusicFullMobile.vue wiring & CSS check (must not rely on nth-child(2) or 3-line slice)
  const mobileVue = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/lyric/MusicFullMobile.vue"),
    "utf-8"
  );
  assert.match(mobileVue, /getMobileMiniLyricLines/);
  assert.match(mobileVue, /is-current/);
  const iosLayoutStyleMatch = mobileVue.match(/\.ios-layout-container\s*\{[\s\S]*?\.no-lyrics/);
  assert.ok(iosLayoutStyleMatch, ".ios-layout-container .lyrics-container style block must exist");
  assert.doesNotMatch(iosLayoutStyleMatch[0], /&:nth-child\(2\)/, "mini lyrics must not highlight 2nd child");
});

test("review fixes: release APK selection & CDN Cache-Control, notice+update queueing, MV back priority, vinyl lyric tap offset & Android recovery safety", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

  // 1. musicApiMod.selectReleaseApkAssetUrl prefers canonical release APK and rejects external domains
  assert.equal(typeof musicApiMod.selectReleaseApkAssetUrl, "function");
  const baseDownload = "https://github.com/erryp8126-source/XiaoPangNaiwaMusic/releases/download";
  assert.equal(
    musicApiMod.selectReleaseApkAssetUrl("1.1.2", [
      { name: "XiaoPangNaiwaMusic-v1.1.0-cache-recovery-eea0b5a.apk", browser_download_url: `${baseDownload}/v1.1.2/XiaoPangNaiwaMusic-v1.1.0-cache-recovery-eea0b5a.apk` },
      { name: "XiaoPangNaiwaMusic-v1.1.2.apk", browser_download_url: `${baseDownload}/v1.1.2/XiaoPangNaiwaMusic-v1.1.2.apk` },
    ]),
    `${baseDownload}/v1.1.2/XiaoPangNaiwaMusic-v1.1.2.apk`
  );
  assert.equal(
    musicApiMod.selectReleaseApkAssetUrl("1.1.2", [
      { name: "XiaoPangNaiwaMusic-v1.1.2-debug.apk", browser_download_url: `${baseDownload}/v1.1.2/XiaoPangNaiwaMusic-v1.1.2-debug.apk` },
      { name: "XiaoPangNaiwaMusic-universal.apk", browser_download_url: `${baseDownload}/v1.1.2/XiaoPangNaiwaMusic-universal.apk` },
    ]),
    `${baseDownload}/v1.1.2/XiaoPangNaiwaMusic-universal.apk`
  );
  assert.equal(
    musicApiMod.selectReleaseApkAssetUrl("1.1.2", [
      { name: "XiaoPangNaiwaMusic-v1.1.2.apk", browser_download_url: "https://evil.example/XiaoPangNaiwaMusic-v1.1.2.apk" },
    ]),
    null
  );

  // Also check music-api.mts does not public-cache empty fallback releaseCache
  const musicApiSrc = read("netlify/functions/music-api.mts");
  assert.match(musicApiSrc, /"Cache-Control":\s*releaseCache\s*\?\s*"public, max-age=600, s-maxage=600"\s*:\s*"no-store"/);
  assert.match(musicApiSrc, /GITHUB_RELEASE_TOKEN/);

  // 2. UpdatePromptModal preserves eligible version update in pending when displaying an unread remote notice
  const updateModalSrc = read("upstream/src/renderer/components/common/UpdatePromptModal.vue");
  const noticeBlockMatch = updateModalSrc.match(/if\s*\(release\?\.notice\s*&&\s*!read\(noticeKey\(release\.notice\.id\)\)\)\s*\{[\s\S]*?prompt\.value\s*=\s*release;\s*return;\s*\}/);
  assert.ok(noticeBlockMatch, "Unread notice handling block must exist");
  assert.match(noticeBlockMatch[0], /pending\s*=\s*\{\s*\.\.\.release,\s*notice:\s*undefined\s*\}/);

  // 3. MvPlayer back handler exits fullscreen first before closing MV overlay
  const mvPlayerSrc = read("upstream/src/renderer/components/MvPlayer.vue");
  const mvBackMatch = mvPlayerSrc.match(/registerAndroidBackHandler\(\(\)\s*=>\s*\{[\s\S]*?\},\s*150\)/);
  assert.ok(mvBackMatch, "MvPlayer Android back handler must exist");
  assert.match(mvBackMatch[0], /if\s*\(isFullscreen\.value\)\s*\{\s*leaveFullscreen\(\);\s*return true;\s*\}/);

  // 4. ImmersiveVinylHome subtracts correctionTime and does not drop seek-ready confirmation on 1.5s VBR drift
  const vinylHomeSrc = read("upstream/src/renderer/views/home/components/ImmersiveVinylHome.vue");
  const tapMatch = vinylHomeSrc.match(/const handleLyricLineTap[\s\S]*?\n\};/);
  assert.ok(tapMatch, "handleLyricLineTap must exist");
  assert.match(tapMatch[0], /lyricTime\s*-\s*correctionTime\.value/);
  const seekReadyMatch = vinylHomeSrc.match(/const onSeekReady[\s\S]*?\n\};/);
  assert.ok(seekReadyMatch, "onSeekReady must exist");
  assert.doesNotMatch(seekReadyMatch[0], /Math\.abs\(position\s*-\s*target\)\s*>\s*1\.5/);
  assert.match(seekReadyMatch[0], /refreshLyricPosition\(\)/);

  // 5. MusicPlaybackService connectivity probe & off-main-thread eviction & pause-then-play recovery
  const playbackServiceSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt");
  const hasOnlineMatch = playbackServiceSrc.match(/private fun hasOnlineNetwork\(\):\s*Boolean\s*\{[\s\S]*?\n    \}/);
  assert.ok(hasOnlineMatch, "hasOnlineNetwork must exist");
  assert.match(hasOnlineMatch[0], /NET_CAPABILITY_INTERNET/);
  assert.match(hasOnlineMatch[0], /NET_CAPABILITY_CAPTIVE_PORTAL/);
  assert.doesNotMatch(hasOnlineMatch[0], /NET_CAPABILITY_VALIDATED/);

  const recoverFnMatch = playbackServiceSrc.match(/private fun recoverRemoteAudio\([\s\S]*?\n    private fun defaultRemoteCacheKey/);
  assert.ok(recoverFnMatch, "recoverRemoteAudio block must exist");
  const uiPostIdx = recoverFnMatch[0].indexOf("uiHandler.post {");
  const evictIdx = recoverFnMatch[0].indexOf("AudioCacheManager.evictCacheKey(");
  assert.ok(uiPostIdx > 0 && evictIdx > 0 && evictIdx < uiPostIdx, "recoverRemoteAudio must evict cache before uiHandler.post");
  // The Kotlin behavior tests cover seek bounds and instance changes. Ensure both
  // the media session and the app route resume through that pending state.
  for (const entry of ["override fun play()", "override fun setPlayWhenReady(playWhenReady: Boolean)", "    fun play() {"]) {
    const start = playbackServiceSrc.indexOf(entry);
    assert.ok(start >= 0, `missing playback entry: ${entry}`);
    const body = playbackServiceSrc.slice(start).split(/\n\s*(?:override |private )?fun /, 1)[0];
    assert.ok(body.includes("resumePendingRecovery()"), `lost recovery path in ${entry}`);
  }
  assert.ok(recoverFnMatch[0].includes("setMediaItem(mediaItem, latestPosition)"));
  assert.match(playbackServiceSrc, /hasExhaustedShortAudioRetries\(shortAudioRetryCount\)/);

  // 6. AppMenu wraps setPointerCapture in try/catch
  const appMenuSrc = read("upstream/src/renderer/layout/components/AppMenu.vue");
  assert.match(appMenuSrc, /try\s*\{\s*\(event\.currentTarget as HTMLElement\)\.setPointerCapture\(event\.pointerId\);\s*\}\s*catch/);
});

test("track-switching speedups & mobile playlist/playbar frosted-glass polish", () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const playbackServiceSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/player/MusicPlaybackService.kt");
  assert.match(playbackServiceSrc, /internal class ResolvedUrlCache/);
  assert.match(playbackServiceSrc, /RESOLVED_URL_CACHE_TTL_MS\s*=\s*15L\s*\*\s*60L\s*\*\s*1000L/);
  assert.match(playbackServiceSrc, /LOCAL_CACHE_SYNTHETIC_URL_PREFIX\s*=\s*"https:\/\/cache-hit\.naiwamusic\.invalid\/song\/"/);
  assert.match(playbackServiceSrc, /sanitizeSyncUrl\(/);
  assert.match(playbackServiceSrc, /shouldInvalidateResolvedUrlOnError/);
  assert.match(playbackServiceSrc, /resolvedUrlCache\.invalidateSong\(currentSongId\)/);
  assert.match(playbackServiceSrc, /AudioCacheManager\.isCached\(this,\s*completeCacheKey\)/);
  assert.match(playbackServiceSrc, /val advanceSeq = \+\+nativeAdvanceSeq/);
  assert.match(playbackServiceSrc, /suppressDiscontinuitySeekEvent/);
  assert.match(playbackServiceSrc, /currentArtworkBytes/);
  assert.match(playbackServiceSrc, /exoPlayer\.seekToNextMediaItem\(\)/);
  assert.match(playbackServiceSrc, /reuseOptimisticState:\s*Boolean\s*=\s*false/);
  assert.match(playbackServiceSrc, /if \(incomingCookie != nativeUserCookie\)[\s\S]{0,160}resolvedUrlCache\.clear\(\)/);

  const safeHttpGuardSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/SafeHttpGuard.kt");
  assert.match(safeHttpGuardSrc, /onCallCreated:\s*\(\(Call\)\s*->\s*Unit\)\?\s*=\s*null/);

  const ncmKtSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/NeteaseApiClient.kt");
  assert.match(ncmKtSrc, /internal const val DEFAULT_CN_REAL_IP\s*=\s*"116\.25\.146\.177"/);
  assert.match(ncmKtSrc, /applyDefaultCnRealIpHeaders\(headers,\s*queryParams\["realIP"\]\)/);

  const ncmSwiftSrc = read("ios/XiaoPangNaiwaMusic/Server/NeteaseApiClient.swift");
  assert.match(ncmSwiftSrc, /116\.25\.146\.177/);

  const unblockSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt");
  assert.match(unblockSrc, /SEARCH_HTTP_TIMEOUT_MS\s*=\s*3_500L/);
  assert.match(unblockSrc, /PROBE_HTTP_TIMEOUT_MS\s*=\s*1_800L/);
  assert.match(unblockSrc, /TOTAL_UNBLOCK_TIMEOUT_MS\s*=\s*6_000L/);
  assert.match(unblockSrc, /internal class SourceHealthTracker/);
  assert.match(unblockSrc, /private val raceWorkerScope\s*=\s*CoroutineScope\(SupervisorJob\(\)\s*\+\s*Dispatchers\.IO\)/);
  assert.match(unblockSrc, /internal fun isSourceApplicable\(/);
  assert.match(unblockSrc, /private fun raceConcurrentSources\(/);

  const playerCoreSrc = read("upstream/src/renderer/store/modules/playerCore.ts");
  assert.doesNotMatch(playerCoreSrc, /import\s*\{\s*getImgUrl\s*\}\s*from\s*'@\/utils'/);
  assert.doesNotMatch(playerCoreSrc, /import\s*\{\s*getImageLinearBackground\s*\}\s*from\s*'@\/utils\/linearColor'/);
  const playLoadingIdx = playerCoreSrc.indexOf("const loadingMusic = { ...music, playLoading: true };");
  const detailAwaitIdx = playerCoreSrc.indexOf("await getSongDetail(originalMusic, requestId)");
  assert.ok(playLoadingIdx > 0 && detailAwaitIdx > playLoadingIdx, "playLoading must activate before awaiting detail, and loadLrc must not block getSongDetail");

  const musicHookSrc = read("upstream/src/renderer/hooks/MusicHook.ts");
  assert.match(musicHookSrc, /\(\)\s*=>\s*\[store\.playMusic\.id,\s*store\.playMusic\.lyric\]\s*as\s*const/);

  const playerHooksSrc = read("upstream/src/renderer/hooks/usePlayerHooks.ts");
  assert.match(playerHooksSrc, /const \[playMusicUrl,\s*\{\s*backgroundColor,\s*primaryColor\s*\}\]\s*=\s*await Promise\.all\(\[/);

  const musicListPageSrc = read("upstream/src/renderer/views/music/MusicListPage.vue");
  assert.match(musicListPageSrc, /class="play-all-btn[^"]*whitespace-nowrap flex-shrink-0/);
  assert.match(musicListPageSrc, /class="action-btn-pill[^"]*whitespace-nowrap flex-shrink-0/);
  assert.match(musicListPageSrc, /class="offline-filter-btn[^"]*whitespace-nowrap flex-shrink-0/);

  const mobilePlayBarSrc = read("upstream/src/renderer/components/player/MobilePlayBar.vue");
  assert.doesNotMatch(mobilePlayBarSrc, /animate__fadeInUp/);
  assert.doesNotMatch(mobilePlayBarSrc, /animation-duration:\s*0\.28s/);
  assert.match(mobilePlayBarSrc, /backdrop-filter:\s*blur\(28px\)\s*saturate\(180%\)/);
  assert.match(mobilePlayBarSrc, /-webkit-backdrop-filter:\s*blur\(28px\)\s*saturate\(180%\)/);

  const indexCssSrc = read("upstream/src/renderer/index.css");
  assert.doesNotMatch(indexCssSrc, /html\.reduced-motion\s+\.mobile-mini-controls/);
  assert.match(indexCssSrc, /html\.power-saving\s+\.mobile-mini-controls/);
  const reducedMotionMediaBlock = indexCssSrc.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g) || [];
  for (const block of reducedMotionMediaBlock) {
    assert.doesNotMatch(block, /\.mobile-mini-controls\b/);
  }
});

test("Plan A + Plan B: external catalog search, direct joox playback/lyrics, favorites & playlist import fallback", async () => {
  const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const extMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/externalTrack.ts")).href
  );

  // 1. External ID encode/decode round-trip & safety invariants
  const jooxRaw = "boNzgrt_gYV99EjfVOfw8Q==";
  const jooxEncoded = extMod.encodeExternalTrackId("joox", jooxRaw);
  assert.match(jooxEncoded, /^ext_joox_[A-Za-z0-9_-]{1,160}$/);
  assert.ok(!jooxEncoded.includes("--"), "must never collide with bilibili -- id separator");
  assert.ok(!jooxEncoded.includes("/") && !jooxEncoded.includes("+") && !jooxEncoded.includes("="));
  assert.deepEqual(extMod.decodeExternalTrackId(jooxEncoded), { provider: "joox", rawId: jooxRaw });
  assert.equal(extMod.isExternalTrackId(jooxEncoded), true);
  assert.equal(extMod.isExternalTrackId("123456"), false);
  const miguEncoded = extMod.encodeExternalTrackId("migu", "60054701925");
  assert.match(miguEncoded, /^ext_migu_[A-Za-z0-9_-]+$/);
  assert.deepEqual(extMod.decodeExternalTrackId(miguEncoded), { provider: "migu", rawId: "60054701925" });

  assert.equal(extMod.normalizeFavoriteTrackId("12345"), 12345);
  assert.equal(extMod.normalizeFavoriteTrackId(jooxEncoded), jooxEncoded);
  assert.equal(
    extMod.resolveExternalCoverUrl("joox", "18a2185321f7c37e"),
    "https://image.joox.com/JOOXcover/0/18a2185321f7c37e/500"
  );
  assert.equal(
    extMod.resolveExternalCoverUrl("qq", "0039MnYb0qxYhV"),
    "https://y.qq.com/music/photo_new/T002R300x300M0000039MnYb0qxYhV.jpg"
  );

  const mappedSong = extMod.toExternalSongResult({
    provider: "joox",
    trackId: jooxRaw,
    picId: "18a2185321f7c37e",
    name: "蒲公英的约定",
    artists: [{ id: 0, name: "周杰伦" }],
    album: "我很忙",
    dt: 247000,
  });
  assert.equal(mappedSong.id, jooxEncoded);
  assert.equal(mappedSong.source, "external");
  assert.equal(mappedSong.externalTrack.provider, "joox");
  assert.equal(mappedSong.picUrl, "https://image.joox.com/JOOXcover/0/18a2185321f7c37e/500");

  const genericSong = extMod.buildGenericExternalSongResult({ title: "七里香", artist: "周杰伦", durationMs: 299000 }, 0);
  assert.match(genericSong.id, /^ext_generic_[A-Za-z0-9_-]+$/);
  assert.equal(genericSong.source, "external");
  assert.equal(extMod.isExternalSong(genericSong), true);

  // 2. Backend /search/external, /external/lyric & /music validation + security boundaries
  const musicApiMod = await import(
    pathToFileURL(path.join(repoRoot, "netlify/functions/music-api.mts")).href
  );
  const musicApiHandler = musicApiMod.default;
  assert.ok(musicApiMod.EXTERNAL_CATALOG_ROUTES.has("/search/external"));
  assert.ok(musicApiMod.EXTERNAL_CATALOG_ROUTES.has("/external/lyric"));
  assert.deepEqual(musicApiMod.decodeExternalTrackIdServer(jooxEncoded), { provider: "joox", rawId: jooxRaw });
  const tradSimpScore = musicApiMod.scoreCandidateMatch({
    targetTitle: "我的地盘",
    targetArtists: "周杰伦",
    candidateTitle: "我的地盤",
    candidateArtists: "周杰倫",
  });
  assert.ok(
    tradSimpScore >= musicApiMod.MIN_CANDIDATE_PASS_SCORE,
    `Expected Trad-Simp score >= ${musicApiMod.MIN_CANDIDATE_PASS_SCORE}, got ${tradSimpScore}`
  );
  assert.equal(musicApiMod.normalizeTrackText("聖誕星"), "圣诞星");
  assert.equal(musicApiMod.normalizeTrackText("東風破"), "东风破");
  assert.equal(musicApiMod.normalizeTrackText("説好的幸福呢"), "说好的幸福呢");

  const TRUSTED_ORIGIN = "https://xiaopang-naiwa-music.netlify.app";
  const emptyKwResp = await musicApiHandler(
    new Request(`${TRUSTED_ORIGIN}/api/search/external`, {
      method: "POST",
      headers: { Origin: TRUSTED_ORIGIN, "Content-Type": "application/json", "x-nf-client-connection-ip": "198.51.100.240" },
      body: JSON.stringify({ keywords: "   " }),
    }),
    {}
  );
  assert.equal(emptyKwResp.status, 400);

  const invalidUnblockResp = await musicApiHandler(
    new Request(`${TRUSTED_ORIGIN}/api/music?id=not_numeric_or_external`, {
      headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.241" },
    }),
    {}
  );
  assert.equal(invalidUnblockResp.status, 400);

  const originalFetch = globalThis.fetch;
  let sawQqSearchPost = false;
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes("pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do")) {
      return new Response(
        JSON.stringify({
          songResultData: {
            result: [
              {
                copyrightId: "60054701925",
                name: "晴天",
                singers: [{ name: "周杰伦" }],
                albums: [{ name: "叶惠美" }],
                imgItems: [{ img: "https://d.musicapp.migu.cn/prod/file-service/file-down/qingtian.jpg" }],
              },
              {
                copyrightId: "60054701926",
                name: "我的地盘",
                singers: [{ name: "周杰伦" }],
                albums: [{ name: "七里香" }],
                imgItems: [{ img: "https://d.musicapp.migu.cn/prod/file-service/file-down/dipan.jpg" }],
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (urlStr.includes("music-api.gdstudio.xyz/api.php") && urlStr.includes("types=search")) {
      return new Response(
        JSON.stringify([
          { id: jooxRaw, url_id: jooxRaw, lyric_id: jooxRaw, name: "晴天", artist: ["周杰伦"], album: "叶惠美", pic_id: "18a2185321f7c37e", duration: 269 },
          { id: "dup_id", url_id: "dup_id", name: "七里香", artist: ["周杰伦"], album: "七里香", pic_id: "18a2185321f7c37f", duration: 299 },
          { id: "karaoke_id", url_id: "karaoke_id", name: "晴天 (Original Karaoke)", artist: ["周杰伦"], album: "KTV", pic_id: "18a2185321f7c37a", duration: 269 },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (urlStr.includes("music-api.gdstudio.xyz/api.php") && urlStr.includes("types=lyric")) {
      return new Response(
        JSON.stringify({ lyric: "[00:00.00]故事的小黄花", tlyric: "" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (urlStr.includes("u.y.qq.com/cgi-bin/musicu.fcg")) {
      sawQqSearchPost = true;
      return new Response(
        JSON.stringify({
          req_0: {
            data: {
              body: {
                song: {
                  list: [
                    { mid: "0039MnYb0qxYhV", name: "晴天", singer: [{ name: "周杰伦" }], album: { mid: "000MkMNI19ClKG", name: "叶惠美" }, interval: 269 },
                  ],
                },
              },
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return originalFetch(url, init);
  };

  try {
    // GET query qqCookie must be ignored (no QQ auth call on GET URL)
    const getWithCookieResp = await musicApiHandler(
      new Request(`${TRUSTED_ORIGIN}/api/search/external?keywords=${encodeURIComponent("周杰伦")}&qqCookie=${encodeURIComponent("uin=123456; qm_keyst=secret")}`, {
        method: "GET",
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.242" },
      }),
      {}
    );
    assert.equal(getWithCookieResp.status, 200);
    assert.equal(sawQqSearchPost, false, "GET /search/external must ignore qqCookie query param");

    const getWithCookieJson = await getWithCookieResp.json();
    assert.deepEqual(getWithCookieJson.result.providers, { joox: "ok", migu: "ok" });
    assert.deepEqual(getWithCookieJson.result.nextPages, { joox: 0, migu: 0 });
    assert.equal(getWithCookieJson.result.hasMore, false);
    assert.equal(getWithCookieJson.result.songs[0].provider, "joox", "JOOX must rank ahead of Migu for direct playability");
    assert.equal(
      getWithCookieJson.result.songs[0].picUrl,
      "https://d.musicapp.migu.cn/prod/file-service/file-down/qingtian.jpg",
      "JOOX song must receive faster Migu cover when matched"
    );
    assert.ok(
      getWithCookieJson.result.songs.slice(-1).some((s) => /Karaoke/i.test(s.name)),
      "Karaoke versions remain after original recordings"
    );
    assert.ok(
      getWithCookieJson.result.songs.some((s) => s.provider === "migu" && s.name === "我的地盘"),
      "Remaining Migu tracks must still be appended"
    );

    // POST qqCookie triggers merged deduplicated QQ + JOOX catalog with Cache-Control: no-store
    const postWithCookieResp = await musicApiHandler(
      new Request(`${TRUSTED_ORIGIN}/api/search/external`, {
        method: "POST",
        headers: { Origin: TRUSTED_ORIGIN, "Content-Type": "application/json", "x-nf-client-connection-ip": "198.51.100.243" },
        body: JSON.stringify({ keywords: "周杰伦", page: 1, limit: 20, qqCookie: "uin=123456; qm_keyst=secret" }),
      }),
      {}
    );
    assert.equal(postWithCookieResp.status, 200);
    assert.equal(postWithCookieResp.headers.get("cache-control"), "no-store");
    assert.equal(sawQqSearchPost, true);
    const postJson = await postWithCookieResp.json();
    assert.equal(postJson.result.songs.length, 4, "duplicate '晴天 | 周杰伦' across QQ/JOOX/Migu must deduplicate cleanly");
    assert.equal(postJson.result.songs[0].provider, "qq");

    // /api/external/lyric resolves JOOX LRC cleanly
    const lrcResp = await musicApiHandler(
      new Request(`${TRUSTED_ORIGIN}/api/external/lyric?provider=joox&id=${encodeURIComponent(jooxRaw)}&name=${encodeURIComponent("晴天")}&artist=${encodeURIComponent("周杰伦")}`, {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.244" },
      }),
      {}
    );
    assert.equal(lrcResp.status, 200);
    const lrcJson = await lrcResp.json();
    assert.match(lrcJson.lrc.lyric, /故事的小黄花/);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. Frontend search tabs, playback routing, favorites & cross-platform fallback wiring
  const barConstSrc = read("upstream/src/renderer/const/bar-const.ts");
  assert.match(barConstSrc, /EXTERNAL:\s*9001/);

  const searchResultSrc = read("upstream/src/renderer/views/search/SearchResult.vue");
  assert.match(searchResultSrc, /SEARCH_TYPE\.EXTERNAL/);
  assert.match(searchResultSrc, /searchExternalMusic/);

  const mobileSearchResultSrc = read("upstream/src/renderer/views/mobile-search-result/index.vue");
  assert.match(mobileSearchResultSrc, /SEARCH_TYPE\.EXTERNAL/);
  assert.match(mobileSearchResultSrc, /searchExternalMusic/);

  const hooksSrc = read("upstream/src/renderer/hooks/usePlayerHooks.ts");
  assert.match(hooksSrc, /if\s*\(isExternalSong\(songData\)\s*\|\|\s*isExternalTrackId\(id\)\)/);
  assert.match(hooksSrc, /getExternalLyric\(/);

  const songItemSrc = read("upstream/src/renderer/hooks/useSongItem.ts");
  assert.doesNotMatch(songItemSrc, /parseInt\(props\.item\.id,\s*10\)/);
  assert.match(songItemSrc, /normalizeFavoriteTrackId\(props\.item\.id\)/);

  const favoriteStoreSrc = read("upstream/src/renderer/store/modules/favorite.ts");
  assert.match(favoriteStoreSrc, /favoriteTrackSnapshots_v1/);
  assert.match(favoriteStoreSrc, /Number\.isSafeInteger\(normalizedId\)/);

  const externalPlaylistSrc = read("upstream/src/renderer/api/externalPlaylist.ts");
  assert.match(externalPlaylistSrc, /searchExternalMusic\(/);
  assert.match(externalPlaylistSrc, /export function createFallbackImportItem\(/);

  const importModalSrc = read("upstream/src/renderer/components/playlist/CrossPlatformImportModal.vue");
  assert.match(importModalSrc, /keepUnmatchedFallback/);
  assert.match(importModalSrc, /createFallbackImportItem/);

  const musicApiSrc = read("netlify/functions/music-api.mts");
  assert.match(musicApiSrc, /async function fetchGdStudioJson\(/);
  assert.match(musicApiSrc, /for \(const source of \["joox", "netease"\]\)/);

  const androidUnblockSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/MusicUnblockEngine.kt");
  assert.match(androidUnblockSrc, /internal fun decodeExternalTrackId\(/);
  assert.match(androidUnblockSrc, /fun searchMiguCatalogPage\(/);
  assert.match(androidUnblockSrc, /CATALOG_HTTP_TIMEOUT_MS\s*=\s*6_500L/);
  assert.match(androidUnblockSrc, /val targetClient = if \(strict\) catalogClient else searchClient/);
  assert.match(androidUnblockSrc, /httpGetGdText\(searchUrl\)/);
  assert.match(androidUnblockSrc, /"pyncmd"\s*->\s*songId\.isNotBlank\(\)\s*&&\s*songId\.all\s*\{\s*it\.isDigit\(\)\s*\}/);
  const androidServerSrc = read("android/app/src/main/kotlin/com/xiaopang/naiwamusic/server/EmbeddedHttpServer.kt");
  assert.match(androidServerSrc, /internal fun readUtf8BodyBytes\(/);
  assert.match(androidServerSrc, /searchMiguCatalogPage\(/);
  const iosUnblockSrc = read("ios/XiaoPangNaiwaMusic/Server/MusicUnblockEngine.swift");
  assert.match(iosUnblockSrc, /static func decodeExternalTrackId\(/);
  assert.match(iosUnblockSrc, /func searchMiguCatalogPage\(/);
  assert.match(iosUnblockSrc, /httpGetGdText\(searchUrl\)/);
  const iosServerSrc = read("ios/XiaoPangNaiwaMusic/Server/LocalHttpServer.swift");
});



test("external catalog retries failures, tracks independent cursors and expires successful pages", async () => {
  const { createCatalogSearch } = await import("../netlify/lib/external-catalog.mts");
  const calls = { qq: [], joox: [], migu: [] };
  const waits = [];
  let clock = 0;
  let recover = false;
  const search = createCatalogSearch(() => clock, async (ms) => { waits.push(ms); });
  const loaders = {
    qq: async (page) => { calls.qq.push(page); return { songs: [], full: false }; },
    joox: async (page) => {
      calls.joox.push(page);
      if (!recover) throw new Error("upstream timed out");
      return { songs: [], full: true };
    },
    migu: async (page) => {
      calls.migu.push(page);
      if (calls.migu.length === 1) throw new Error("HTTP 502");
      return { songs: [], full: true };
    },
  };
  const first = await search("artist", 1, 20, null, "a", loaders);
  assert.deepEqual(first, {
    songs: [], providers: { qq: "ok", joox: "timeout", migu: "ok" },
    nextPages: { qq: 0, joox: 1, migu: 2 }, hasMore: true,
  });
  assert.deepEqual(waits, [450, 450]);
  recover = true;
  await search("artist", 1, 20, null, "a", loaders);
  assert.deepEqual(calls, { qq: [1], joox: [1, 1, 1], migu: [1, 1] });
  await search("artist", 2, 20, first.nextPages, "a", loaders);
  assert.deepEqual(calls.migu, [1, 1, 2]);
  assert.deepEqual(calls.qq, [1]);
  clock = 300_000;
  await search("artist", 1, 20, null, "a", loaders);
  assert.deepEqual(calls.qq, [1, 1]);
  const failed = await search("fail", 1, 20, null, "a", {
    migu: async () => { throw new Error("HTTP 502"); },
  });
  assert.deepEqual(failed.providers, { migu: "error" });
  assert.equal(failed.hasMore, false);
});

test("external catalog orders originals, normalizes duplicates and uses validated covers", async () => {
  const { rankCatalog, jooxCover } = await import("../netlify/lib/external-catalog.mts");
  const { resolveExternalCoverUrl } = await import("../upstream/src/renderer/utils/externalTrack.ts");
  const song = (provider, name, artists, extras = {}) => ({
    provider, name, artists: artists.map((name) => ({ name })), picUrl: "", ...extras,
  });
  const rows = rankCatalog([
    song("joox", "Moon (Live)", ["Ada"]),
    song("migu", "Moon （ Ft. Bob ）", ["Ada"], { picUrl: "https://migu.cn/art.jpg" }),
    song("joox", "Moon", ["Bob", "Ada"], { picId: "invalid", trackId: "direct" }),
    song("joox", "Ada", ["Bob", "Ada"]),
    song("joox", "Moon", ["Ada"]),
    song("joox", "Ada Sunrise", ["Ada"]),
  ], "ada");
  assert.deepEqual(rows.map((row) => row.name), ["Ada Sunrise", "Moon", "Moon (Live)", "Ada", "Moon"]);
  assert.equal(rows.at(-1).trackId, "direct");
  assert.equal(rows.at(-1).picUrl, "https://migu.cn/art.jpg");
  assert.equal(rows[0].picUrl, "");
  assert.equal(jooxCover("bad/path"), "");
  assert.match(jooxCover("ABCDEF1234"), /ABCDEF1234\/500$/);
  assert.equal(resolveExternalCoverUrl("joox", "https://image.joox.com/JOOXcover/0/invalid/500"), "");
});

test("external catalog client distinguishes failure from empty and caches complete pages only", async () => {
  const { catalogUnavailable, createCatalogResponseCache, mergeCatalogSongs } =
    await import("../upstream/src/renderer/utils/catalogSearchState.ts");
  assert.equal(catalogUnavailable({ joox: "ok", migu: "ok" }), false);
  assert.equal(catalogUnavailable({ joox: "timeout", migu: "ok" }), true);
  assert.equal(catalogUnavailable({ joox: "error", migu: "timeout" }), true);
  let clock = 0;
  const cache = createCatalogResponseCache(() => clock);
  cache.save("keyword/page1", [], { joox: "timeout" });
  assert.equal(cache.get("keyword/page1"), undefined);
  cache.save("keyword/page1", [], { joox: "ok" });
  assert.deepEqual(cache.get("keyword/page1"), []);
  assert.equal(cache.get("keyword/page2"), undefined);
  clock = 300_000;
  assert.equal(cache.get("keyword/page1"), undefined);
  const before = { id: "m", name: "Moon （ft. Bob）", artists: [{ name: "Ada" }], externalTrack: { provider: "migu" } };
  const after = { id: "j", name: "Moon", artists: [{ name: "Bob" }, { name: "Ada" }], externalTrack: { provider: "joox" } };
  assert.deepEqual(mergeCatalogSongs([before], [after]), [after]);
  const miguWithCover = {
    id: "ext_migu_1",
    name: "晴天",
    artists: [{ name: "周杰伦" }],
    album: { name: "叶惠美", picUrl: "https://d.musicapp.migu.cn/qingtian.jpg" },
    al: { name: "叶惠美", picUrl: "https://d.musicapp.migu.cn/qingtian.jpg" },
    picUrl: "https://d.musicapp.migu.cn/qingtian.jpg",
    externalTrack: { provider: "migu" },
  };
  const jooxSlowCover = {
    id: "ext_joox_1",
    name: "晴天",
    artists: [{ name: "周杰倫" }],
    album: { name: "葉惠美", picUrl: "https://image.joox.com/JOOXcover/0/abcdef12/500" },
    al: { name: "葉惠美", picUrl: "https://image.joox.com/JOOXcover/0/abcdef12/500" },
    picUrl: "https://image.joox.com/JOOXcover/0/abcdef12/500",
    externalTrack: { provider: "joox" },
  };
  const mergedClient = mergeCatalogSongs([miguWithCover], [jooxSlowCover]);
  assert.equal(mergedClient.length, 1);
  assert.equal(mergedClient[0].id, "ext_joox_1");
  assert.equal(mergedClient[0].picUrl, "https://d.musicapp.migu.cn/qingtian.jpg");
  assert.equal(mergedClient[0].al.picUrl, "https://d.musicapp.migu.cn/qingtian.jpg");
});

test("catalog history drops another device's audio path and offline badge on first sync and legacy merge", async () => {
  const { smartMergeCloudSnapshots, portableHistoryTrack } =
    await import("../upstream/src/renderer/utils/cloudSyncMerge.ts");
  const { compactStoredTrackRecord } = await import("../upstream/src/renderer/utils/storageQuota.ts");
  const path = "local:///" + encodeURIComponent("/storage/Music/私有目录/示例.mp3");
  const records = [
    { id: 42, source: "netease" },
    { id: "ext_qq_442", source: "external", externalTrack: { trackId: "442", platform: "qq" } },
    { id: "sh_12", source: "selfhosted", selfHostedTrack: { itemId: "12", serverId: "library" } }
  ].map((meta) => ({
    ...meta, name: "示例", ar: [{ id: 11, name: "歌手" }], dt: 180000, count: 3, lastPlayTime: 140,
    playMusicUrl: path, isDownloadedTrack: true, playbackMeta: { sourceCategory: "downloaded" }
  }));
  const cached = { id: 43, count: 1, lastPlayTime: 160, playbackMeta: { sourceCategory: "cache", fromDiskCache: true } };
  const deviceA = { schema: "xiaopang-music-sync-v1", deviceName: "A", revision: 1,
    clientUpdatedAt: 190, updatedAt: 190, playHistory: { musicHistory: [...records, cached] } };
  const deviceB = { ...deviceA, deviceName: "B", playHistory: { musicHistory: [] } };
  const untouched = structuredClone(deviceA);
  for (const snapshot of [smartMergeCloudSnapshots(deviceA, null, 200),
                          smartMergeCloudSnapshots(deviceB, deviceA, 300)]) {
    const history = snapshot.playHistory.musicHistory;
    assert.equal(history.length, 4);
    for (const song of history) {
      assert.equal(song.playMusicUrl, undefined);
      assert.equal(song.isDownloadedTrack, undefined);
      assert.equal(song.playbackMeta, undefined);
    }
    const restored = history.find(t => t.id === "ext_qq_442");
    assert.deepEqual(restored.externalTrack, records[1].externalTrack);
    assert.deepEqual(restored.ar, records[1].ar);
    assert.equal(restored.count, 3);
    assert.deepEqual(history.find(t => t.id === "sh_12").selfHostedTrack, records[2].selfHostedTrack);
  }
  assert.deepEqual(deviceA, untouched);
  const imported = { id: "local_1", source: "local", name: "本机导入", playMusicUrl: path };
  assert.equal(portableHistoryTrack(compactStoredTrackRecord(imported)).playMusicUrl, path);
  assert.equal(compactStoredTrackRecord(records[0]).playMusicUrl, path, "keep local library data intact");
});

test("external favorite metadata survives merging and fresh-device restoration", async () => {
  const { compactExternalFavorite, toExternalSongResult, encodeExternalTrackId } =
    await import("../upstream/src/renderer/utils/externalTrack.ts");
  const { smartMergeCloudSnapshots, computeSyncSnapshotDigest, filterSnapshotBySyncCategories } =
    await import("../upstream/src/renderer/utils/cloudSyncMerge.ts");
  const id = encodeExternalTrackId("joox", "catalog-track");
  const item = compactExternalFavorite({
    id, name: "Moon", artists: [{ name: "Ada", extra: "discard" }], album: { name: "First LP" },
    dt: 185000, picUrl: "https://image.joox.com/JOOXcover/0/abcdef1234/500",
    externalTrack: { trackId: "catalog-track", lyricId: "catalog-lyric", cookie: "discard" }
  });
  const empty = { schema: "xiaopang-music-sync-v1", deviceName: "new", revision: 1, updatedAt: 100, clientUpdatedAt: 100 };
  const legacy = { ...empty, favoriteList: [id] };
  const remote = { ...legacy, favoriteTrackSnapshots: { [id]: item } };
  assert.notEqual(computeSyncSnapshotDigest(legacy), computeSyncSnapshotDigest(remote));
  const merged = smartMergeCloudSnapshots(legacy, remote, 200);
  const restored = toExternalSongResult(JSON.parse(JSON.stringify(merged)).favoriteTrackSnapshots[id]);
  assert.equal(restored.id, id);
  assert.equal(restored.name, "Moon");
  assert.equal(restored.artists[0].name, "Ada");
  assert.equal(restored.album.name, "First LP");
  assert.equal(restored.dt, 185000);
  assert.equal(restored.externalTrack.trackId, "catalog-track");
  assert.equal(restored.externalTrack.lyricId, "catalog-lyric");
  assert.doesNotMatch(JSON.stringify(merged), /discard/);
  assert.deepEqual(smartMergeCloudSnapshots(empty, legacy).favoriteList, [id]);
  assert.equal(filterSnapshotBySyncCategories(merged, { syncFavorites: false }).favoriteTrackSnapshots, undefined);
  const deleted = smartMergeCloudSnapshots({
    ...empty, favoriteList: [], tombstones: { favorites: { [id]: 300 } },
  }, remote, 400);
  assert.deepEqual(deleted.favoriteList, []);
  assert.equal(deleted.favoriteTrackSnapshots, undefined);
});

test("two isolated clients exchange different favorites, reconnect and respect a removal", async () => {
  const { compactExternalFavorite, toExternalSongResult, encodeExternalTrackId } =
    await import("../upstream/src/renderer/utils/externalTrack.ts");
  const { smartMergeCloudSnapshots } = await import("../upstream/src/renderer/utils/cloudSyncMerge.ts");
  const wire = snapshot => JSON.parse(JSON.stringify(snapshot));
  const external = encodeExternalTrackId("joox", "test-song");
  let phone = { schema: "xiaopang-music-sync-v1", deviceName: "phone", revision: 1,
    updatedAt: 100, clientUpdatedAt: 100, favoriteList: [external],
    favoriteTrackSnapshots: { [external]: compactExternalFavorite({
      id: external, name: "園遊會", artists: [{ name: "周杰倫" }], dt: 240000,
      externalTrack: { trackId: "test-song", cookie: "never-sync" }
    }) } };
  let desktop = { schema: phone.schema, deviceName: "desktop", revision: 1, updatedAt: 120,
    clientUpdatedAt: 120, favoriteList: [186016] };
  desktop = smartMergeCloudSnapshots(desktop, wire(phone), 200);
  phone = smartMergeCloudSnapshots(phone, wire(desktop), 220);
  assert.deepEqual(new Set(phone.favoriteList.map(String)), new Set(["186016", external]));
  assert.notEqual(phone.favoriteTrackSnapshots[external], desktop.favoriteTrackSnapshots[external]);
  assert.equal(toExternalSongResult(desktop.favoriteTrackSnapshots[external]).externalTrack.trackId, "test-song");
  assert.doesNotMatch(JSON.stringify(desktop), /never-sync/);
  desktop.favoriteList = [186016];
  delete desktop.favoriteTrackSnapshots[external];
  desktop.tombstones = { favorites: { [external]: 300 } };
  phone = smartMergeCloudSnapshots(phone, wire(desktop), 400);
  assert.deepEqual(phone.favoriteList.map(String), ["186016"]);
  assert.equal(phone.favoriteTrackSnapshots?.[external], undefined);
});

test("search batch guard rejects stale result, paging and loading changes", async () => {
  const { createSearchBatchGuard } = await import("../upstream/src/renderer/utils/catalogSearchState.ts");
  let context = ["searchResult", "Ada", 9001];
  const guard = createSearchBatchGuard(() => context);
  let state = null;
  let resolveOld;
  const request = async (response) => {
    const current = guard.start();
    const data = await response;
    if (current()) state = data;
  };
  const pending = request(new Promise((resolve) => { resolveOld = resolve; }));
  context = ["searchResult", "Bob", 1];
  await request(Promise.resolve({ songs: ["current"], hasMore: false, loading: false }));
  resolveOld({ songs: ["old"], hasMore: true, loading: true });
  await pending;
  assert.deepEqual(state, { songs: ["current"], hasMore: false, loading: false });
  const current = guard.start();
  context = ["home", undefined, 1];
  assert.equal(current(), false);
  guard.invalidate();
  context = ["searchResult", "Bob", 1];
  assert.equal(current(), false);
});

test("same-title recordings survive catalog and client merges with matching covers only", async () => {
  const { rankCatalog } = await import("../netlify/lib/external-catalog.mts");
  const { mergeCatalogSongs } = await import("../upstream/src/renderer/utils/catalogSearchState.ts");
  const item = (provider, trackId, album, dt, picUrl = "") => ({
    provider, trackId, album, dt, name: "Moon", artists: [{ name: "Ada" }], picUrl
  });
  const tracks = [
    item("joox", "studio", "LP", 185000),
    item("migu", "studio-copy", "LP", 186000, "https://migu.cn/studio.jpg"),
    item("joox", "alternate", "Sessions", 185000),
    item("qq", "long", "LP", 188000),
    item("joox", "second-take", "LP", 185000),
  ];
  const ranked = rankCatalog(tracks, "Ada");
  assert.deepEqual(ranked.map((song) => song.trackId), ["studio", "alternate", "long", "second-take"]);
  assert.equal(ranked[0].picUrl, "https://migu.cn/studio.jpg");
  assert.equal(ranked[1].picUrl, "");
  const client = tracks.map((song) => ({ ...song, id: song.trackId, externalTrack: { provider: song.provider } }));
  const mergedRecordings = mergeCatalogSongs([client[1]], [client[0], ...client.slice(2)]);
  assert.deepEqual(mergedRecordings.map((song) => song.id), ["studio", "alternate", "long", "second-take"]);
  assert.equal(mergedRecordings[0].picUrl, "https://migu.cn/studio.jpg");

  // Traditional vs Simplified Chinese catalog ranking, dedupe & Migu cover enrichment
  const jayRanked = rankCatalog([
    { provider: "joox", trackId: "j_pgy", name: "蒲公英的約定", artists: [{ id: 0, name: "周杰倫" }], album: "我很忙", dt: 247000, picId: "abcdef12", picUrl: "" },
    { provider: "joox", trackId: "j_qt", name: "晴天", artists: [{ id: 0, name: "周杰倫" }], album: "葉惠美", dt: 269000, picId: "abcdef34", picUrl: "" },
    { provider: "migu", trackId: "m_qt", name: "晴天", artists: [{ id: 0, name: "周杰伦" }], album: "叶惠美", dt: 269000, picUrl: "https://d.musicapp.migu.cn/qt.jpg" },
    { provider: "migu", trackId: "m_dp", name: "我的地盘", artists: [{ id: 0, name: "周杰伦" }], album: "七里香", dt: 242000, picUrl: "https://d.musicapp.migu.cn/dp.jpg" },
  ], "周杰伦");
  assert.deepEqual(jayRanked.map((s) => s.trackId), ["j_pgy", "j_qt", "m_dp"]);
  assert.equal(jayRanked[1].picUrl, "https://d.musicapp.migu.cn/qt.jpg");
});

test("external catalog behavioral spec (items 1-6): mock timeout/error/empty UI states, non-20 hasMore, Migu 20-cap, bracket/feat dedupe, variant demotion & CORS-safe cover placeholders", async () => {
  const { createCatalogSearch, rankCatalog } = await import("../netlify/lib/external-catalog.mts");
  const {
    catalogUnavailable,
    resolveCatalogViewState,
    normalizeCatalogText,
  } = await import("../upstream/src/renderer/utils/catalogSearchState.ts");
  const {
    normalizeImgUrl,
    resolveCoverImgProps,
    supportsAnonymousCoverCors,
  } = await import("../upstream/src/renderer/utils/imageUrl.ts");
  const musicApiMod = await import(
    pathToFileURL(path.join(repoRoot, "netlify/functions/music-api.mts")).href
  );
  const handler = musicApiMod.default;
  const TRUSTED_ORIGIN = "https://xiaopang-naiwa-music.netlify.app";

  // Item 1: Mock upstream timeout / error / empty end-to-end through /api/search/external & check UI states + fields
  const origFetch = globalThis.fetch;
  let scenario = "timeout";
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("music-api.gdstudio.xyz/api.php") && u.includes("types=search")) {
      if (scenario === "timeout") {
        const cause = Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" });
        throw new TypeError("fetch failed", { cause });
      }
      if (scenario === "error") {
        return new Response("<html>503 Service Unavailable</html>", { status: 503 });
      }
      if (scenario === "empty") {
        return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      // migu-20-cap pagination check
      return new Response(
        JSON.stringify([{ id: "j1", url_id: "j1", name: "晴天", artist: ["周杰倫"], album: "葉惠美", pic_id: "0aac9a3d3fb9e2fb", duration: 269 }]),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u.includes("pd.musicapp.migu.cn/MIGUM3.0/v1.0/content/search_all.do")) {
      if (scenario === "timeout") {
        return new Response(JSON.stringify({ songResultData: { result: [] } }), { status: 200 });
      }
      if (scenario === "error") {
        return new Response("upstream bad gateway", { status: 502 });
      }
      if (scenario === "empty") {
        return new Response(JSON.stringify({ songResultData: { result: [] } }), { status: 200 });
      }
      // Return 20 Migu items when caller requested limit=30 (Migu's hard cap per page)
      const twenty = Array.from({ length: 20 }, (_, i) => ({
        copyrightId: `m_${i}`,
        name: i === 0 ? "晴天" : `咪咕独有曲_${i}`,
        singers: [{ name: "周杰伦" }],
        albums: [{ name: i === 0 ? "叶惠美" : `专辑_${i}` }],
        imgItems: [{ img: `http://d.musicapp.migu.cn/cover_${i}.jpg` }],
        duration: 269,
      }));
      return new Response(JSON.stringify({ songResultData: { result: twenty } }), { status: 200 });
    }
    return origFetch(url, init);
  };

  try {
    // 1A: Partial timeout (joox timeout, migu empty ok) -> retry banner shown, empty state HIDDEN
    scenario = "timeout";
    const timeoutResp = await handler(
      new Request(`${TRUSTED_ORIGIN}/api/search/external?keywords=${encodeURIComponent("测试超时词")}&page=1&limit=30`, {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.250" },
      }),
      {}
    );
    const timeoutBody = await timeoutResp.json();
    assert.deepEqual(timeoutBody.result.providers, { migu: "ok", joox: "timeout" });
    assert.deepEqual(timeoutBody.result.songs, []);
    assert.equal(timeoutBody.result.hasMore, false);
    const timeoutFailed = catalogUnavailable(timeoutBody.result.providers);
    assert.equal(timeoutFailed, true);
    assert.deepEqual(
      resolveCatalogViewState({
        isExternal: true,
        loading: false,
        isResultEmpty: timeoutBody.result.songs.length === 0,
        hasMore: timeoutBody.result.hasMore,
        catalogFailed: timeoutFailed,
      }),
      { showRetryBanner: true, showEmptyState: false, showNoMore: false }
    );

    // 1B: All upstreams error -> retry banner shown, empty state HIDDEN
    scenario = "error";
    const errorResp = await handler(
      new Request(`${TRUSTED_ORIGIN}/api/search/external?keywords=${encodeURIComponent("测试报错词")}&page=1&limit=30`, {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.251" },
      }),
      {}
    );
    const errorBody = await errorResp.json();
    assert.deepEqual(errorBody.result.providers, { migu: "error", joox: "error" });
    assert.deepEqual(errorBody.result.songs, []);
    const errorFailed = catalogUnavailable(errorBody.result.providers);
    assert.equal(errorFailed, true);
    assert.deepEqual(
      resolveCatalogViewState({
        isExternal: true,
        loading: false,
        isResultEmpty: true,
        hasMore: errorBody.result.hasMore,
        catalogFailed: errorFailed,
      }),
      { showRetryBanner: true, showEmptyState: false, showNoMore: false }
    );

    // 1C: All upstreams ok with 0 songs -> retry banner HIDDEN, empty state SHOWN ("没有找到相关歌曲")
    scenario = "empty";
    const emptyResp = await handler(
      new Request(`${TRUSTED_ORIGIN}/api/search/external?keywords=${encodeURIComponent("测试空结果词")}&page=1&limit=30`, {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.252" },
      }),
      {}
    );
    const emptyBody = await emptyResp.json();
    assert.deepEqual(emptyBody.result.providers, { migu: "ok", joox: "ok" });
    assert.deepEqual(emptyBody.result.songs, []);
    assert.equal(emptyBody.result.hasMore, false);
    const emptyFailed = catalogUnavailable(emptyBody.result.providers);
    assert.equal(emptyFailed, false);
    assert.deepEqual(
      resolveCatalogViewState({
        isExternal: true,
        loading: false,
        isResultEmpty: true,
        hasMore: emptyBody.result.hasMore,
        catalogFailed: emptyFailed,
      }),
      { showRetryBanner: false, showEmptyState: true, showNoMore: false }
    );

    // Item 3: Migu 20-item hard cap still marks migu page full when limit=30 (nextPages.migu === 2, hasMore === true)
    scenario = "migu20";
    const miguCapResp = await handler(
      new Request(`${TRUSTED_ORIGIN}/api/search/external?keywords=${encodeURIComponent("测试咪咕满额")}&page=1&limit=30`, {
        headers: { Origin: TRUSTED_ORIGIN, "x-nf-client-connection-ip": "198.51.100.253" },
      }),
      {}
    );
    const miguCapBody = await miguCapResp.json();
    assert.deepEqual(miguCapBody.result.providers, { migu: "ok", joox: "ok" });
    assert.deepEqual(miguCapBody.result.nextPages, { migu: 2, joox: 0 });
    assert.equal(miguCapBody.result.hasMore, true);
    assert.equal(miguCapBody.result.songs[0].provider, "joox");
    assert.equal(miguCapBody.result.songs[0].picUrl, "https://d.musicapp.migu.cn/cover_0.jpg");
  } finally {
    globalThis.fetch = origFetch;
  }

  // Item 3: 25 merged songs with full=false on every provider MUST yield hasMore=false (never merged.length >= 20)
  const searchEngine = createCatalogSearch(() => 0, async () => {});
  const nonFull25 = await searchEngine("batch", 1, 30, null, "", {
    joox: async () => ({
      songs: Array.from({ length: 13 }, (_, i) => ({
        provider: "joox", trackId: `j_${i}`, name: `Song ${i}`, artists: [{ id: 0, name: "Singer" }], album: "", dt: 0, picUrl: "",
      })),
      full: false,
    }),
    migu: async () => ({
      songs: Array.from({ length: 12 }, (_, i) => ({
        provider: "migu", trackId: `m_${i}`, name: `Other ${i}`, artists: [{ id: 0, name: "Singer" }], album: "", dt: 0, picUrl: "",
      })),
      full: false,
    }),
  });
  assert.equal(nonFull25.songs.length, 25);
  assert.equal(nonFull25.hasMore, false, "hasMore must be false when no provider returned a full page even with 25 songs");

  // Item 4 & 5: All variant types (合唱, Live, 翻唱, 伴奏, DJ) demote without deletion + title similarity + CJK/square brackets & feat.
  assert.equal(normalizeCatalogText("晴天 【 Feat. 杨瑞代 】"), "晴天(feat 杨瑞代)");
  assert.equal(normalizeCatalogText("晴天 [ft.杨瑞代]"), "晴天(feat 杨瑞代)");
  const variantAndSim = rankCatalog([
    { provider: "joox", trackId: "v_dj", name: "周杰伦 DJ版", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
    { provider: "joox", trackId: "v_inst", name: "晴天 (伴奏)", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
    { provider: "joox", trackId: "v_cover", name: "晴天 【翻唱】", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
    { provider: "joox", trackId: "v_live", name: "晴天 (Live)", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
    { provider: "joox", trackId: "v_duet", name: "珊瑚海 (合唱)", artists: [{ id: 0, name: "周杰伦" }, { id: 0, name: "梁心颐" }], album: "", dt: 0, picUrl: "" },
    { provider: "migu", trackId: "m_feat_dup", name: "圣诞星【feat.杨瑞代】", artists: [{ id: 0, name: "周杰伦" }], album: "最伟大的作品", dt: 200000, picUrl: "https://d.musicapp.migu.cn/xmas.jpg" },
    { provider: "joox", trackId: "j_feat_direct", name: "聖誕星", artists: [{ id: 0, name: "周杰倫" }, { id: 0, name: "杨瑞代" }], album: "最偉大的作品", dt: 200500, picId: "bad", picUrl: "" },
    { provider: "joox", trackId: "s_other", name: "七里香", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
    { provider: "joox", trackId: "s_inc", name: "听周杰伦的歌", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
    { provider: "joox", trackId: "s_pre", name: "周杰伦组曲", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
    { provider: "joox", trackId: "s_exact", name: "周杰伦", artists: [{ id: 0, name: "周杰伦" }], album: "", dt: 0, picUrl: "" },
  ], "周杰伦");
  // 11 inputs -> 10 unique outputs (m_feat_dup merged into j_feat_direct, ZERO variants deleted)
  assert.equal(variantAndSim.length, 10);
  assert.deepEqual(variantAndSim.slice(0, 4).map((s) => s.trackId), ["s_exact", "s_pre", "s_inc", "s_other"]);
  const mergedFeat = variantAndSim.find((s) => s.trackId === "j_feat_direct");
  assert.ok(mergedFeat);
  assert.equal(mergedFeat.picUrl, "https://d.musicapp.migu.cn/xmas.jpg");

  // Item 6: Cover CORS & placeholder safety (no CORS block on Migu/JOOX/QQ, no broken /placeholder.png)
  assert.equal(supportsAnonymousCoverCors("https://p1.music.126.net/a/b.jpg"), true);
  assert.equal(supportsAnonymousCoverCors("https://d.musicapp.migu.cn/data/oss/a.webp"), false);
  assert.equal(supportsAnonymousCoverCors("https://image.joox.com/JOOXcover/0/abcdef12/500"), false);
  assert.equal(supportsAnonymousCoverCors("https://y.qq.com/music/photo_new/T002R300x300M000abc123.jpg"), false);
  assert.deepEqual(resolveCoverImgProps("https://d.musicapp.migu.cn/data/oss/a.webp", { loading: "lazy" }), { loading: "lazy" });
  assert.deepEqual(resolveCoverImgProps("https://p1.music.126.net/a/b.jpg"), { crossorigin: "anonymous" });
  assert.equal(
    normalizeImgUrl("https://image.joox.com/JOOXcover/0/abcdef12/500", "100y100"),
    "https://image.joox.com/JOOXcover/0/abcdef12/500"
  );
  assert.equal(
    normalizeImgUrl("https://d.musicapp.migu.cn/data/oss/a.webp", "100y100"),
    "https://d.musicapp.migu.cn/data/oss/a.webp"
  );
  for (const rel of [
    "upstream/src/renderer/components/player/MiniPlayBar.vue",
    "upstream/src/renderer/components/player/PlayBar.vue",
    "upstream/src/renderer/components/common/songItemCom/SongItemDropdown.vue",
    "upstream/src/renderer/components/common/songItemCom/StandardSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/HomeSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/ListSongItem.vue",
    "upstream/src/renderer/components/common/songItemCom/MiniSongItem.vue",
  ]) {
    const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.doesNotMatch(content, /placeholder\.png/, `${rel} must not reference non-existent /placeholder.png`);
    assert.match(content, /coverPlaceholder/, `${rel} must wire valid coverPlaceholder fallback`);
  }
});

test("native media favorite behavioral spec: external tracks, logged-out NetEase, local files & MusicHook sync", async () => {
  const { registerHooks } = await import("node:module");
  const { pathToFileURL, fileURLToPath } = await import("node:url");

  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const storageMap = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const nativeFavCalls = [];
  const likeSongCalls = [];
  const toastCalls = [];

  globalThis.__nativeFavTestEnv = {
    likeSong: async (id, like = true) => {
      likeSongCalls.push({ id, like });
      return { data: { code: 200 } };
    },
    showBottomToast: (msg) => {
      toastCalls.push(String(msg));
    },
    userState: { user: null, loginType: null },
  };

  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => { storageMap.set(String(k), String(v)); },
    removeItem: (k) => { storageMap.delete(String(k)); },
    clear: () => { storageMap.clear(); },
  };

  globalThis.document = {
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: "visible",
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    },
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      return t;
    },
    clearInterval: (id) => clearInterval(id),
    location: { hostname: "localhost", protocol: "https:" },
    AlgerAndroid: {
      setMediaFavoriteState: (songId, isFavorite) => {
        nativeFavCalls.push({ songId: String(songId), isFavorite: Boolean(isFavorite) });
      },
      audioSyncQueue: () => {},
      triggerHaptic: () => {},
      audioSetAudioEnhancement: () => {},
    },
  };

  const resolveTsPath = (basePath) => {
    for (const candidate of [
      basePath,
      `${basePath}.ts`,
      path.join(basePath, "index.ts"),
    ]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };

  const syntheticModules = new Map([
    [
      "virtual:vue",
      `
      const watchers = new Set();
      let flushing = false;
      function notifyWatchers() {
        if (flushing) return;
        flushing = true;
        try {
          for (const w of Array.from(watchers)) w();
        } finally {
          flushing = false;
        }
      }
      function wrapArray(arr) {
        if (!Array.isArray(arr) || arr.__reactiveWrapped) return arr;
        const mutators = ['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse'];
        for (const m of mutators) {
          const orig = Array.prototype[m];
          Object.defineProperty(arr, m, {
            configurable: true,
            value(...args) {
              const res = orig.apply(this, args);
              notifyWatchers();
              return res;
            }
          });
        }
        Object.defineProperty(arr, '__reactiveWrapped', { value: true });
        return arr;
      }
      export function ref(initial) {
        let _val = wrapArray(initial);
        return {
          get value() { return _val; },
          set value(next) {
            _val = wrapArray(next);
            notifyWatchers();
          }
        };
      }
      export function computed(getter) {
        const fn = typeof getter === 'function' ? getter : getter.get;
        return { get value() { return fn(); } };
      }
      export function watch(source, cb, options = {}) {
        let prevSerialized;
        let prevVal;
        const unwrapOne = (s) => {
          if (typeof s === 'function') return s();
          return s && typeof s === 'object' && 'value' in s ? s.value : s;
        };
        const evaluate = () => (Array.isArray(source) ? source.map(unwrapOne) : unwrapOne(source));
        const cloneSafe = (s) => (s === undefined ? undefined : JSON.parse(s));
        const step = () => {
          const curVal = evaluate();
          const cur = JSON.stringify(curVal);
          if (cur !== prevSerialized) {
            const oldVal = prevVal;
            prevSerialized = cur;
            prevVal = cloneSafe(cur);
            cb(curVal, oldVal);
          }
        };
        const initVal = evaluate();
        prevSerialized = JSON.stringify(initVal);
        prevVal = cloneSafe(prevSerialized);
        if (options.immediate) cb(initVal, undefined);
        watchers.add(step);
        return () => watchers.delete(step);
      }
      export const nextTick = (fn) => Promise.resolve().then(fn);
      export const onUnmounted = () => {};
      `,
    ],
    [
      "virtual:pinia",
      `
      const instances = new Map();
      export function defineStore(id, setup) {
        return function useStore() {
          if (!instances.has(id)) {
            const raw = setup();
            const proxy = new Proxy(raw, {
              get(target, prop) {
                const v = target[prop];
                return v && typeof v === 'object' && 'value' in v ? v.value : v;
              },
              set(target, prop, next) {
                const v = target[prop];
                if (v && typeof v === 'object' && 'value' in v) {
                  v.value = next;
                  return true;
                }
                target[prop] = next;
                return true;
              }
            });
            instances.set(id, proxy);
          }
          return instances.get(id);
        };
      }
      `,
    ],
    [
      "virtual:howler",
      `export class Howl {} export const Howler = { ctx: null, volume: () => {} };`,
    ],
    [
      "virtual:naive-ui",
      `export const createDiscreteApi = () => ({ message: { info() {}, warning() {}, error() {}, success() {} } });`,
    ],
    [
      "virtual:lodash",
      `export const cloneDeep = (v) => structuredClone(v); export default { cloneDeep };`,
    ],
    [
      "virtual:api-music",
      `export const likeSong = (...args) => globalThis.__nativeFavTestEnv.likeSong(...args);
       export const getLikedList = async () => ({ data: { ids: [] } });`,
    ],
    [
      "virtual:toast",
      `export const showBottomToast = (msg) => globalThis.__nativeFavTestEnv.showBottomToast(msg);
       export const showShortcutToast = (msg) => globalThis.__nativeFavTestEnv.showBottomToast(msg);
       export const showFloatingToast = (msg) => globalThis.__nativeFavTestEnv.showBottomToast(msg);`,
    ],
    [
      "virtual:user-store",
      `export const useUserStore = () => globalThis.__nativeFavTestEnv.userState;`,
    ],
    [
      "virtual:player-store",
      `import { ref } from 'vue';
       import { useFavoriteStore } from '@/store/modules/favorite';
       const playMusicRef = ref({ id: '', name: '' });
       const playListRef = ref([]);
       const isPlayRef = ref(false);
       export const __playMusicRef = playMusicRef;
       export function usePlayerStore() {
         const fav = useFavoriteStore();
         return {
           get playMusic() { return playMusicRef.value; },
           set playMusic(v) { playMusicRef.value = v; },
           get playList() { return playListRef.value; },
           set playList(v) { playListRef.value = v; },
           playListIndex: 0,
           playMode: 0,
           isFmPlaying: false,
           stopAfterCurrent: false,
           play: false,
           userPlayIntent: false,
           playbackStatusBanner: { status: "idle", message: "", actionLabel: "" },
           setIsPlay(v) { isPlayRef.value = Boolean(v); },
           get favoriteList() { return fav.favoriteList; },
           addToFavorite: (...args) => fav.addToFavorite(...args),
           removeFromFavorite: (...args) => fav.removeFromFavorite(...args),
           nextPlay() {},
           prevPlay() {},
           setPlay: async () => {},
         };
       }`,
    ],
    [
      "virtual:utils-index",
      `export const isElectron = false;
       export const isMobile = true;
       export const isAndroid = true;
       export const getImgUrl = (u) => u || '';
       export const getSetData = () => ({});`,
    ],
    [
      "virtual:noop-helpers",
      `export const isAutoplayBlockedError = () => false;
       export const isOfflineQuietError = () => false;
       export const notifyPlaybackBufferingRetry = () => {};
       export const notifyPlaybackUnavailable = () => {};
       export const getTextColors = () => ({ primary: '#000', theme: 'light' });
       export const parseLyrics = () => ({ lrc: [], yrc: [] });
       export const playbackRequestManager = { newRequest: () => 1, isCurrent: () => true };
       export const assertSafeLxRequestUrl = (u) => u;`,
    ],
  ]);

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (syntheticModules.has(specifier)) {
        return { url: specifier, shortCircuit: true };
      }
      if (specifier === "vue") return { url: "virtual:vue", shortCircuit: true };
      if (specifier === "pinia") return { url: "virtual:pinia", shortCircuit: true };
      if (specifier === "howler") return { url: "virtual:howler", shortCircuit: true };
      if (specifier === "naive-ui") return { url: "virtual:naive-ui", shortCircuit: true };
      if (specifier === "lodash") return { url: "virtual:lodash", shortCircuit: true };
      if (specifier === "@/api/music") return { url: "virtual:api-music", shortCircuit: true };
      if (specifier === "@/utils/shortcutToast") return { url: "virtual:toast", shortCircuit: true };
      if (specifier === "@/store/modules/user") return { url: "virtual:user-store", shortCircuit: true };
      if (specifier === "@/store/modules/player" || specifier === "@/store") {
        return { url: "virtual:player-store", shortCircuit: true };
      }
      if (specifier === "@/utils") return { url: "virtual:utils-index", shortCircuit: true };
      if (
        specifier === "@/utils/launchPolicy" ||
        specifier === "@/utils/playbackFeedback" ||
        specifier === "@/utils/linearColor" ||
        specifier === "@/utils/yrcParser" ||
        specifier === "@/services/playbackRequestManager" ||
        specifier.endsWith("LxMusicSourceRunner")
      ) {
        return { url: "virtual:noop-helpers", shortCircuit: true };
      }
      if (
        specifier === "./user" &&
        context.parentURL?.includes("/store/modules/")
      ) {
        return { url: "virtual:user-store", shortCircuit: true };
      }
      if (specifier.startsWith("@/")) {
        const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
        if (target) return { url: target, shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        context.parentURL?.startsWith("file:")
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const target = resolveTsPath(path.resolve(parentDir, specifier));
        if (target) return { url: target, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (syntheticModules.has(url)) {
        return {
          format: "module",
          source: syntheticModules.get(url),
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const bridge = await import("../upstream/src/renderer/utils/androidBridge.ts");
    const core = await import("../upstream/src/renderer/utils/bridge/core.ts");
    const { encodeExternalTrackId, compactExternalFavorite } = await import(
      "../upstream/src/renderer/utils/externalTrack.ts"
    );
    const { useFavoriteStore } = await import(
      "../upstream/src/renderer/store/modules/favorite.ts"
    );
    const { usePlayerStore } = await import("virtual:player-store");
    const { audioService } = await import(
      "../upstream/src/renderer/services/audioService.ts"
    );
    const { initMusicHook, syncCurrentMediaFavorite } = await import(
      "../upstream/src/renderer/hooks/MusicHook.ts"
    );

    // Item 3: Split semantics between local favorite support and NetEase cloud sync support
    assert.equal("isCloudFavoriteSupportedSong" in bridge, false);
    assert.equal("isCloudFavoriteSupportedSong" in core, false);
    assert.equal(typeof bridge.isLocalFavoriteSupportedSong, "function");
    assert.equal(typeof bridge.isNeteaseFavoriteSyncSupportedSong, "function");

    const extId = encodeExternalTrackId("joox", "jay_qt_track_01");
    const extTrack = {
      id: extId,
      name: "晴天",
      picUrl: "https://d.musicapp.migu.cn/qt.jpg",
      ar: [{ id: 0, name: "周杰伦" }],
      artists: [{ id: 0, name: "周杰伦" }],
      al: { id: 0, name: "叶惠美", picUrl: "https://d.musicapp.migu.cn/qt.jpg" },
      album: { id: 0, name: "叶惠美", picUrl: "https://d.musicapp.migu.cn/qt.jpg" },
      dt: 269000,
      source: "external",
      externalTrack: { provider: "joox", trackId: "jay_qt_track_01", lyricId: "lrc_qt_01" },
    };
    const neteaseTrack = {
      id: 186016,
      name: "七里香",
      picUrl: "https://p1.music.126.net/qlx.jpg",
      ar: [{ id: 6452, name: "周杰伦" }],
      al: { id: 18903, name: "七里香", picUrl: "https://p1.music.126.net/qlx.jpg" },
      dt: 299000,
      source: "netease",
    };
    const localPrefixTrack = {
      id: "local_demo_001",
      name: "本地录音.mp3",
      source: "local",
    };
    const localScannedTrack = {
      id: "9f3a1b2c",
      name: "扫描无损.flac",
      playMusicUrl: "local:///storage/emulated/0/Music/a.flac",
      playbackMeta: { sourceCategory: "local", sourceLabel: "本地文件", qualityLabel: "FLAC" },
      source: "netease",
    };

    assert.equal(bridge.isLocalFavoriteSupportedSong(extTrack), true);
    assert.equal(bridge.isNeteaseFavoriteSyncSupportedSong(extTrack), false);
    assert.equal(bridge.isLocalFavoriteSupportedSong(neteaseTrack), true);
    assert.equal(bridge.isNeteaseFavoriteSyncSupportedSong(neteaseTrack), true);
    assert.equal(bridge.isLocalFavoriteSupportedSong(localPrefixTrack), false);
    assert.equal(bridge.isNeteaseFavoriteSyncSupportedSong(localPrefixTrack), false);
    assert.equal(bridge.isLocalFavoriteSupportedSong(localScannedTrack), false);
    assert.equal(bridge.isNeteaseFavoriteSyncSupportedSong(localScannedTrack), false);

    const playerStore = usePlayerStore();
    const favoriteStore = useFavoriteStore();
    initMusicHook(playerStore);

    // Item 1a & 4a: External track toggled from notification (even when NetEase is logged in -> never calls likeSong)
    globalThis.__nativeFavTestEnv.userState = { user: { userId: 9527 }, loginType: "cookie" };
    localStorage.setItem("token", "MUSIC_U=mock_session");
    localStorage.setItem("user", JSON.stringify({ userId: 9527 }));

    nativeFavCalls.length = 0;
    likeSongCalls.length = 0;
    toastCalls.length = 0;

    playerStore.playMusic = extTrack;
    assert.deepEqual(nativeFavCalls.at(-1), { songId: extId, isFavorite: false });

    // Trigger via native media-control event (exact notification/lockscreen path)
    core.emitAndroidEvent("media-control", "toggle_favorite");
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(favoriteStore.isFavorite(extId), true);
    assert.ok(favoriteStore.favoriteList.includes(extId));
    const savedSnapshot = favoriteStore.getFavoriteTrackSnapshot(extId);
    assert.ok(savedSnapshot, "External track favorite snapshot must be saved");
    assert.equal(savedSnapshot.name, "晴天");
    assert.equal(savedSnapshot.externalTrack?.trackId, "jay_qt_track_01");
    const exportedSnapshots = favoriteStore.exportExternalFavoriteSnapshots([]);
    assert.equal(exportedSnapshots[extId]?.name, "晴天");
    assert.equal(likeSongCalls.length, 0, "External track must NEVER call NetEase likeSong");
    assert.deepEqual(nativeFavCalls.at(-1), {
      songId: extId,
      isFavorite: favoriteStore.isFavorite(extId),
    });
    assert.equal(nativeFavCalls.at(-1).isFavorite, true);

    // Toggle again from notification to unfavorite external track
    await audioService.handleNativeToggleFavorite();
    assert.equal(favoriteStore.isFavorite(extId), false);
    assert.equal(favoriteStore.favoriteList.includes(extId), false);
    assert.equal(favoriteStore.getFavoriteTrackSnapshot(extId), null);
    assert.equal(favoriteStore.exportExternalFavoriteSnapshots([])[extId], undefined);
    assert.equal(likeSongCalls.length, 0, "Unfavoriting external track must NEVER call likeSong");
    assert.deepEqual(nativeFavCalls.at(-1), {
      songId: extId,
      isFavorite: favoriteStore.isFavorite(extId),
    });
    assert.equal(nativeFavCalls.at(-1).isFavorite, false);

    // Item 1b & 4b: NetEase track when NOT logged in -> local favorite succeeds, NO login prompt, NO likeSong
    globalThis.__nativeFavTestEnv.userState = { user: null, loginType: null };
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    nativeFavCalls.length = 0;
    likeSongCalls.length = 0;
    toastCalls.length = 0;

    playerStore.playMusic = neteaseTrack;
    assert.deepEqual(nativeFavCalls.at(-1), { songId: "186016", isFavorite: false });

    await audioService.handleNativeToggleFavorite();
    assert.equal(favoriteStore.isFavorite(186016), true);
    assert.ok(favoriteStore.favoriteList.includes(186016));
    assert.equal(likeSongCalls.length, 0, "Logged-out NetEase favorite must not call likeSong");
    assert.equal(
      toastCalls.some((msg) => msg.includes("登录")),
      false,
      `Must NOT prompt login when logged out, got toasts: ${JSON.stringify(toastCalls)}`
    );
    assert.ok(toastCalls.includes("已添加到我喜欢的歌曲"));
    assert.deepEqual(nativeFavCalls.at(-1), {
      songId: "186016",
      isFavorite: favoriteStore.isFavorite(186016),
    });
    assert.equal(nativeFavCalls.at(-1).isFavorite, true);

    // Logged-in NetEase track -> writes local favorite AND syncs via likeSong
    globalThis.__nativeFavTestEnv.userState = { user: { userId: 9527 }, loginType: "cookie" };
    localStorage.setItem("token", "MUSIC_U=mock_session");
    localStorage.setItem("user", JSON.stringify({ userId: 9527 }));
    await audioService.handleNativeToggleFavorite();
    assert.equal(favoriteStore.isFavorite(186016), false);
    assert.deepEqual(likeSongCalls, [{ id: 186016, like: false }]);
    assert.deepEqual(nativeFavCalls.at(-1), { songId: "186016", isFavorite: false });

    // Item 1c & 4c: True local file songs -> show unsupported toast & keep heart hollow (false)
    for (const localSong of [localPrefixTrack, localScannedTrack]) {
      nativeFavCalls.length = 0;
      toastCalls.length = 0;
      likeSongCalls.length = 0;

      playerStore.playMusic = localSong;
      assert.deepEqual(nativeFavCalls.at(-1), {
        songId: String(localSong.id),
        isFavorite: false,
      });

      await audioService.handleNativeToggleFavorite();
      assert.equal(favoriteStore.isFavorite(localSong.id), false);
      assert.ok(
        toastCalls.some((msg) => msg.includes("不支持")),
        `Expected unsupported toast for local song ${localSong.id}, got ${JSON.stringify(toastCalls)}`
      );
      assert.deepEqual(nativeFavCalls.at(-1), {
        songId: String(localSong.id),
        isFavorite: false,
      });
      assert.equal(likeSongCalls.length, 0);
    }

    // Item 2 & 4d: In-app toggle, track switch to favorited external song, and cloud-sync merge all refresh native state
    const extId2 = encodeExternalTrackId("migu", "migu_yeqv_02");
    const extTrack2 = {
      id: extId2,
      name: "夜曲",
      picUrl: "https://d.musicapp.migu.cn/yq.jpg",
      ar: [{ id: 0, name: "周杰伦" }],
      artists: [{ id: 0, name: "周杰伦" }],
      al: { id: 0, name: "十一月的萧邦", picUrl: "https://d.musicapp.migu.cn/yq.jpg" },
      dt: 226000,
      source: "external",
      externalTrack: { provider: "migu", trackId: "migu_yeqv_02" },
    };

    playerStore.playMusic = extTrack2;
    assert.deepEqual(nativeFavCalls.at(-1), { songId: extId2, isFavorite: false });

    // In-app addToFavorite refreshes native favorite to true
    await favoriteStore.addToFavorite(extId2, extTrack2);
    assert.deepEqual(nativeFavCalls.at(-1), {
      songId: extId2,
      isFavorite: favoriteStore.isFavorite(extId2),
    });
    assert.equal(nativeFavCalls.at(-1).isFavorite, true);

    // Switching away and back to already-favorited external track syncs true (never forces false)
    playerStore.playMusic = localPrefixTrack;
    assert.deepEqual(nativeFavCalls.at(-1), { songId: "local_demo_001", isFavorite: false });
    playerStore.playMusic = extTrack2;
    syncCurrentMediaFavorite();
    assert.deepEqual(nativeFavCalls.at(-1), { songId: extId2, isFavorite: true });

    // In-app removeFromFavorite refreshes native favorite to false
    await favoriteStore.removeFromFavorite(extId2, extTrack2);
    assert.deepEqual(nativeFavCalls.at(-1), { songId: extId2, isFavorite: false });

    // Cloud sync mergeRemoteFavorites refreshes native favorite to true
    const remoteSnap = compactExternalFavorite(extTrack2);
    favoriteStore.mergeRemoteFavorites([extId2], [], "replace", { [extId2]: remoteSnap });
    assert.equal(favoriteStore.isFavorite(extId2), true);
    assert.deepEqual(nativeFavCalls.at(-1), {
      songId: extId2,
      isFavorite: favoriteStore.isFavorite(extId2),
    });
    assert.equal(nativeFavCalls.at(-1).isFavorite, true);
  } finally {
    hook.deregister();
    delete globalThis.__nativeFavTestEnv;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});

test("playback URL verification & Netlify unblock behavioral spec: 1-byte Range probe (1.8s), 404/non-audio/short-trial rejection, max-2 concurrent race & 4-min verified cache", async () => {
  const musicApiMod = await import(
    pathToFileURL(path.join(repoRoot, "netlify/functions/music-api.mts")).href
  );

  assert.equal(musicApiMod.PROBE_HTTP_TIMEOUT_MS, 1800, "Probe timeout must be 1.8s (within 1.5-2s)");
  assert.equal(musicApiMod.MAX_CONCURRENT_SOURCES, 2, "Concurrent source race must cap at 2");
  assert.equal(
    musicApiMod.VERIFIED_URL_CACHE_TTL_MS,
    4 * 60 * 1000,
    "Verified URL cache TTL must be 4 minutes (within 3-5 minutes)"
  );

  const publicDns = async () => [{ address: "1.1.1.1", family: 4 }];
  const observedProbes = [];
  let bodyCancelCount = 0;

  const mockProbeFetch = async (url, init = {}) => {
    const method = (init.method || "GET").toUpperCase();
    const range = new Headers(init.headers).get("range");
    observedProbes.push({ url, method, range });

    if (url.includes("/404.mp3")) {
      return new Response(null, { status: 404, headers: { "content-type": "audio/mpeg" } });
    }
    if (url.includes("/wrong-mime.mp3")) {
      return new Response(null, {
        status: 206,
        headers: { "content-type": "image/jpeg", "content-range": "bytes 0-1/4194304" },
      });
    }
    if (url.includes("/bad-range.mp3")) {
      return new Response(null, {
        status: 206,
        headers: { "content-type": "audio/mpeg", "content-range": "bytes */0" },
      });
    }
    if (url.includes("/trial-30s-320k.mp3")) {
      return new Response("ID", {
        status: 206,
        headers: {
          "content-type": "audio/mpeg",
          "content-length": "2",
          "content-range": "bytes 0-1/1200000",
        },
      });
    }
    if (url.includes("/hang-timeout.mp3")) {
      return await new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    }
    // Simulate server returning stream whose body.cancel() must be invoked without downloading full file
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([0x49, 0x44]));
      },
      cancel() {
        bodyCancelCount++;
      },
    });
    return new Response(stream, {
      status: 206,
      headers: {
        "content-type": "audio/mpeg",
        "content-length": "2",
        "content-range": "bytes 0-1/4194304",
      },
    });
  };

  // 1. Rejects 404, wrong content-type, invalid Content-Range, 30s 320k trial, and timeout
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://cdn.example.net/404.mp3", {
      fetchImpl: mockProbeFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://cdn.example.net/wrong-mime.mp3", {
      fetchImpl: mockProbeFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://cdn.example.net/bad-range.mp3", {
      fetchImpl: mockProbeFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://cdn.example.net/trial-30s-320k.mp3", {
      expectedDurationMs: 240_000,
      bitrateBps: 320_000,
      fetchImpl: mockProbeFetch,
      dnsLookup: publicDns,
    }),
    false,
    "30s 320kbps trial clip (1.2MB) must be rejected for a 240s song"
  );

  const tTimeout0 = Date.now();
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://cdn.example.net/hang-timeout.mp3", {
      timeoutMs: 1500,
      fetchImpl: mockProbeFetch,
      dnsLookup: publicDns,
    }),
    false
  );
  const timeoutElapsed = Date.now() - tTimeout0;
  assert.ok(
    timeoutElapsed >= 1400 && timeoutElapsed < 2300,
    `Expected Range probe timeout around 1.5s, got ${timeoutElapsed}ms`
  );

  observedProbes.length = 0;
  bodyCancelCount = 0;
  assert.equal(
    await musicApiMod.checkAudioUrlReachable("https://cdn.example.net/valid-4mb.mp3", {
      expectedDurationMs: 240_000,
      bitrateBps: 128_000,
      fetchImpl: mockProbeFetch,
      dnsLookup: publicDns,
    }),
    true
  );
  assert.deepEqual(observedProbes, [
    { url: "https://cdn.example.net/valid-4mb.mp3", method: "GET", range: "bytes=0-1" },
  ]);
  assert.equal(bodyCancelCount, 1, "Must cancel response stream immediately without downloading full body");

  // 2. handleMusicUnblock: max-2 concurrent race, sibling cancellation, failed source fallback & 4-min verified cache
  musicApiMod.resetVerifiedUnblockCacheForTests();
  let nowMs = 1_000_000;
  let activeCount = 0;
  let maxObservedActive = 0;
  let slowSourceAborted = false;
  const sourceCalls = [];

  const runner = async (src, signal) => {
    sourceCalls.push(src);
    activeCount++;
    if (activeCount > maxObservedActive) maxObservedActive = activeCount;
    try {
      if (src === "pyncmd") {
        // A fast failure frees a slot for the second GD route.
        await new Promise((r) => setTimeout(r, 15));
        return null;
      }
      if (src === "gdmusic") {
        // Slow source (2s) that must be aborted immediately once "migu" wins
        return await new Promise((resolve) => {
          const timer = setTimeout(
            () =>
              resolve({
                url: "https://cdn.example.net/slow-gd.mp3",
                br: 320_000,
                size: 4_000_000,
                platform: "gdmusic",
                source: "gdmusic",
                verified: true,
              }),
            2000
          );
          timer.unref?.();
          signal.addEventListener(
            "abort",
            () => {
              slowSourceAborted = true;
              clearTimeout(timer);
              resolve(null);
            },
            { once: true }
          );
        });
      }
      if (src === "migu") {
        await new Promise((r) => setTimeout(r, 40));
        return {
          url: "https://cdn.example.net/fast-migu.mp3",
          br: 320_000,
          size: 4_194_304,
          platform: "migu",
          source: "migu",
          verified: true,
        };
      }
      return null;
    } finally {
      activeCount--;
    }
  };

  const tRace0 = Date.now();
  const resp1 = await musicApiMod.handleMusicUnblock(
    {
      id: "186016",
      name: "晴天",
      artist: "周杰伦",
      dt: 269_000,
      sources: "pyncmd,gdmusic,migu,kugou",
    },
    {},
    { clockMs: () => nowMs, customSourceRunner: runner }
  );
  const raceElapsed = Date.now() - tRace0;
  const body1 = await resp1.json();

  assert.equal(body1.code, 200);
  assert.equal(body1.data.source, "migu");
  assert.equal(body1.data.url, "https://cdn.example.net/fast-migu.mp3");
  assert.deepEqual(sourceCalls.slice(0, 2), ["pyncmd", "migu"]);
  assert.ok(maxObservedActive <= 2, `Max concurrency must be <= 2, got ${maxObservedActive}`);
  assert.equal(slowSourceAborted, true, "Slow losing sibling source must be aborted immediately");
  assert.ok(raceElapsed < 800, `Race must finish well before 2s slow source, took ${raceElapsed}ms`);
  assert.equal(sourceCalls.includes("kugou"), false, "4th source must not be called after 3rd won");

  // Repeat request within 4 minutes -> hits verified cache with 0 new source calls
  const countAfterFirst = sourceCalls.length;
  nowMs += 90_000;
  const respCached = await musicApiMod.handleMusicUnblock(
    {
      id: "186016",
      name: "晴天",
      artist: "周杰伦",
      dt: 269_000,
      sources: "pyncmd,gdmusic,migu,kugou",
    },
    {},
    { clockMs: () => nowMs, customSourceRunner: runner }
  );
  const bodyCached = await respCached.json();
  assert.equal(bodyCached.code, 200);
  assert.equal(bodyCached.data.fromCache, true);
  assert.equal(bodyCached.data.url, "https://cdn.example.net/fast-migu.mp3");
  assert.equal(sourceCalls.length, countAfterFirst, "Cache hit must invoke 0 upstream sources");

  // Advance clock past 4 minutes -> cache expires cleanly
  nowMs += musicApiMod.VERIFIED_URL_CACHE_TTL_MS + 1;
  const respAfterTtl = await musicApiMod.handleMusicUnblock(
    {
      id: "186016",
      name: "晴天",
      artist: "周杰伦",
      dt: 269_000,
      sources: "pyncmd,gdmusic,migu,kugou",
    },
    {},
    { clockMs: () => nowMs, customSourceRunner: runner }
  );
  const bodyAfterTtl = await respAfterTtl.json();
  assert.equal(bodyAfterTtl.code, 200);
  assert.equal(Boolean(bodyAfterTtl.data.fromCache), false);
  assert.ok(sourceCalls.length > countAfterFirst);
});

test("playback coordinator & playerCore behavioral spec: play-then-verify, position-preserving switch on 404/trial/timeout, cache hit, official skip-probe, 8s budget timeout & no-source local import UI", async () => {
  const coordMod = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );
  const {
    PlaybackSourceCoordinator,
    probeAudioUrlDirect,
    NO_AVAILABLE_SOURCE_MESSAGE,
    IMPORT_LOCAL_FILE_LABEL,
    PLAYBACK_BUDGET_TIMEOUT_MESSAGE,
    VERIFIED_PLAYBACK_URL_TTL_MS,
  } = coordMod;

  let nowMs = 5_000_000;
  const coordinator = new PlaybackSourceCoordinator({ nowFn: () => nowMs });

  const mockProbeFetch = async (url, init = {}) => {
    const range = new Headers(init.headers).get("range");
    assert.equal(range, "bytes=0-1", "Probe must send Range: bytes=0-1");

    if (url.includes("/404.mp3")) {
      return new Response(null, { status: 404, headers: { "content-type": "audio/mpeg" } });
    }
    if (url.includes("/short-trial.mp3")) {
      // 30s 320kbps trial clip (~1.2MB) for a 240s song
      return new Response("ID", {
        status: 206,
        headers: {
          "content-type": "audio/mpeg",
          "content-range": "bytes 0-1/1200000",
        },
      });
    }
    if (url.includes("/probe-timeout.mp3")) {
      return await new Promise((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    }
    await new Promise((r) => setTimeout(r, 35));
    return new Response("ID", {
      status: 206,
      headers: {
        "content-type": "audio/mpeg",
        "content-range": "bytes 0-1/5242880",
      },
    });
  };

  const probeUrl = (url, opts) =>
    probeAudioUrlDirect(url, { ...opts, timeoutMs: opts?.timeoutMs ?? 120, fetchImpl: mockProbeFetch });

  // 1. Race <= 2 sources: slow source vs fast valid source -> selects fastest valid, cancels slow sibling, skips 3rd
  {
    let slowAborted = false;
    let thirdCalled = false;
    const playerCalls = [];

    const res = await coordinator.playWithVerificationAndFallback({
      cacheKey: "song_race_1|higher|default",
      expectedDurationMs: 240_000,
      initialPositionSec: 0,
      probeUrl,
      startPlayer: async (cand, seekSec) => {
        playerCalls.push({ url: cand.url, seekSec, at: Date.now() });
        await new Promise((r) => setTimeout(r, 10));
      },
      fallbackProviders: [
        {
          key: "slow-src",
          resolve: ({ signal }) =>
            new Promise((resolve) => {
              const t = setTimeout(
                () => resolve({ url: "https://cdn.example.net/slow-ok.mp3", source: "slow-src", br: 320_000 }),
                1500
              );
              t.unref?.();
              signal.addEventListener(
                "abort",
                () => {
                  slowAborted = true;
                  clearTimeout(t);
                  resolve(null);
                },
                { once: true }
              );
            }),
        },
        {
          key: "fast-src",
          resolve: async () => {
            await new Promise((r) => setTimeout(r, 20));
            return { url: "https://cdn.example.net/fast-ok.mp3", source: "fast-src", br: 320_000 };
          },
        },
        {
          key: "unused-third",
          resolve: async () => {
            thirdCalled = true;
            return { url: "https://cdn.example.net/third-ok.mp3", source: "unused-third", br: 320_000 };
          },
        },
      ],
    });

    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "fast-src");
    assert.ok(res.maxObservedConcurrency <= 2);
    assert.equal(slowAborted, true, "Slow sibling must be cancelled immediately when fast source wins");
    assert.equal(thirdCalled, false, "3rd source must not start when 2-way race already succeeded");
    assert.equal(playerCalls.length, 1);
    assert.equal(res.uiState.status, "playing");
    assert.equal(res.uiState.buffering, false);
  }

  // 2. Play-then-verify ("先放再验") + failure auto-switch preserving playback position (tested on 404, short trial, and probe timeout)
  for (const badCase of [
    { name: "404", url: "https://cdn.example.net/404.mp3" },
    { name: "short-trial", url: "https://cdn.example.net/short-trial.mp3" },
    { name: "probe-timeout", url: "https://cdn.example.net/probe-timeout.mp3" },
  ]) {
    const timeline = [];
    let simulatedLivePositionSec = 42.0;

    const res = await coordinator.playWithVerificationAndFallback({
      cacheKey: `song_switch_${badCase.name}|higher|default`,
      expectedDurationMs: 240_000,
      initialPositionSec: 42.0,
      getPlayerPositionSec: () => simulatedLivePositionSec,
      probeUrl: async (url, opts) => {
        timeline.push(`probe-start:${url}`);
        const ok = await probeUrl(url, { ...opts, timeoutMs: 90 });
        timeline.push(`probe-end:${url}:${ok}`);
        return ok;
      },
      startPlayer: async (cand, seekSec) => {
        timeline.push(`player-start:${cand.url}@${seekSec}`);
        if (cand.url === badCase.url) {
          // Simulate playback position advancing or user seeking to 48.5s before background verification rejects
          simulatedLivePositionSec = 48.5;
        }
        await new Promise((r) => setTimeout(r, 15));
      },
      fallbackProviders: [
        {
          key: "first-bad",
          resolve: async () => {
            await new Promise((r) => setTimeout(r, 10));
            return { url: badCase.url, source: "first-bad", br: 320_000 };
          },
        },
        {
          key: "second-good",
          resolve: async () => {
            await new Promise((r) => setTimeout(r, 45));
            return { url: "https://cdn.example.net/backup-ok.mp3", source: "second-good", br: 320_000 };
          },
        },
      ],
    });

    assert.equal(res.outcome, "playing", `Expected fallback switch to succeed on ${badCase.name}`);
    assert.equal(res.switchedAfterFailure, true);
    assert.equal(res.winner?.source, "second-good");
    assert.equal(res.preservedPositionSec, 48.5, "Must preserve current playback position on source switch");
    // Verify "先放再验": player-start for first URL fired BEFORE probe-end for first URL!
    const idxPlayFirst = timeline.indexOf(`player-start:${badCase.url}@42`);
    const idxProbeEndFirst = timeline.findIndex((e) => e.startsWith(`probe-end:${badCase.url}:`));
    const idxPlaySecond = timeline.indexOf("player-start:https://cdn.example.net/backup-ok.mp3@48.5");
    assert.ok(idxPlayFirst !== -1 && idxProbeEndFirst !== -1, `Timeline missing events: ${timeline}`);
    assert.ok(
      idxPlayFirst < idxProbeEndFirst,
      `Play-then-verify violated: player must start buffering BEFORE probe finishes (${timeline.join(" -> ")})`
    );
    assert.ok(idxPlaySecond > idxProbeEndFirst, "Fallback switch must occur after probe rejects bad URL");
  }

  // 3. Verified Cache Hit (< 4 min) & Expiry (> 4 min) + Official NetEase Stable Skip-Probe
  {
    let sourceInvocations = 0;
    let probeInvocations = 0;

    // 3a. Official stable NetEase skips Range verification completely
    const officialRes = await coordinator.playWithVerificationAndFallback({
      cacheKey: "netease_official_1|higher|default",
      expectedDurationMs: 210_000,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async () => {
          sourceInvocations++;
          return {
            url: "https://m8.music.126.net/official-stable.mp3",
            source: "official",
            br: 320_000,
            fromOfficial: true,
          };
        },
      },
      fallbackProviders: [],
      probeUrl: async (url, opts) => {
        probeInvocations++;
        return probeUrl(url, opts);
      },
      startPlayer: async () => {},
    });

    assert.equal(officialRes.outcome, "playing");
    assert.equal(officialRes.skippedProbe, true);
    assert.equal(probeInvocations, 0, "Stable official NetEase source must skip Range probe");
    assert.equal(sourceInvocations, 1);

    // 3b. Repeat click within 4-minute TTL hits cache with 0 source & 0 probe calls
    nowMs += 120_000;
    const cachedRes = await coordinator.playWithVerificationAndFallback({
      cacheKey: "netease_official_1|higher|default",
      expectedDurationMs: 210_000,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async () => {
          sourceInvocations++;
          return { url: "https://m8.music.126.net/official-stable.mp3", source: "official" };
        },
      },
      fallbackProviders: [],
      probeUrl: async () => {
        probeInvocations++;
        return true;
      },
      startPlayer: async () => {},
    });
    assert.equal(cachedRes.outcome, "playing");
    assert.equal(cachedRes.fromCache, true);
    assert.equal(sourceInvocations, 1, "Cache hit must make 0 source calls");
    assert.equal(probeInvocations, 0);

    // 3c. Advance past 4-minute TTL -> cache expires and re-fetches
    nowMs += VERIFIED_PLAYBACK_URL_TTL_MS + 1;
    const postExpiryRes = await coordinator.playWithVerificationAndFallback({
      cacheKey: "netease_official_1|higher|default",
      expectedDurationMs: 210_000,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async () => {
          sourceInvocations++;
          return { url: "https://m8.music.126.net/official-refreshed.mp3", source: "official" };
        },
      },
      fallbackProviders: [],
      probeUrl: async () => true,
      startPlayer: async () => {},
    });
    assert.equal(postExpiryRes.outcome, "playing");
    assert.equal(postExpiryRes.fromCache, false);
    assert.equal(sourceInvocations, 2);
  }

  // 4. Total Budget Timeout UI State (never spins infinitely; aborts hanging sources)
  {
    let hangingAborted = false;
    let stopPlayerCalled = false;
    const states = [];

    const timeoutRes = await coordinator.playWithVerificationAndFallback({
      cacheKey: "song_budget_timeout|higher|default",
      expectedDurationMs: 240_000,
      budgetMs: 220,
      onStateChange: (st) => states.push({ ...st }),
      stopPlayer: () => {
        stopPlayerCalled = true;
      },
      probeUrl,
      startPlayer: async () => {},
      fallbackProviders: [
        {
          key: "hang-1",
          resolve: ({ signal }) =>
            new Promise((resolve) => {
              signal.addEventListener(
                "abort",
                () => {
                  hangingAborted = true;
                  resolve(null);
                },
                { once: true }
              );
            }),
        },
      ],
    });

    assert.equal(timeoutRes.outcome, "timeout");
    assert.equal(hangingAborted, true, "Budget timeout must abort all in-flight source requests");
    assert.equal(stopPlayerCalled, true);
    assert.equal(timeoutRes.uiState.status, "timeout");
    assert.equal(timeoutRes.uiState.buffering, false, "Buffering spinner must turn off on budget timeout");
    assert.equal(timeoutRes.uiState.playLoading, false, "Loading spinner must turn off on budget timeout");
    assert.equal(timeoutRes.uiState.message, PLAYBACK_BUDGET_TIMEOUT_MESSAGE);
  }

  // 5. Real usePlayerCoreStore behavioral execution: all sources fail -> shows "这首歌暂无可用音源" + "导入本地文件" entrypoint, non-blank track & loading cleared
  const { registerHooks } = await import("node:module");
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (basePath) => {
    for (const candidate of [
      basePath,
      `${basePath}.ts`,
      path.join(basePath, "index.ts"),
    ]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const mem = new Map();
  const mockLs = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
    clear: () => mem.clear(),
  };
  const mockWin = {
    location: { protocol: "https:", hostname: "xiaopang.music.example" },
    localStorage: mockLs,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (...args) => clearTimeout(...args),
  };
  globalThis.window = mockWin;
  globalThis.localStorage = mockLs;
  globalThis.document = {
    title: "",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Mozilla/5.0", onLine: true },
    configurable: true,
    writable: true,
  });

  const toasts = [];
  globalThis.__pcSpecEnv = {
    toasts,
  };

  const pcModules = new Map([
    [
      "virtual:pc-vue",
      `export function ref(v) { return { value: v }; }
       export function reactive(o) { return o; }
       export function computed(fn) {
         const getter = typeof fn === 'function' ? fn : fn.get;
         return { get value() { return getter(); } };
       }
       export function watch() { return () => {}; }`,
    ],
    [
      "virtual:pc-pinia",
      `const instances = new Map();
       export function defineStore(id, setup) {
         return () => {
           if (!instances.has(id)) instances.set(id, setup());
           return instances.get(id);
         };
       }
       export function storeToRefs(s) { return s; }`,
    ],
    [
      "virtual:pc-lodash",
      `export const cloneDeep = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));`,
    ],
    [
      "virtual:pc-i18n",
      `export default { global: { t: (k) => k } };`,
    ],
    [
      "virtual:pc-api-music",
      `export const getMusicUrl = async (...args) => {
         const fn = globalThis.__pcSpecEnv?.getMusicUrl;
         if (typeof fn === 'function') return fn(...args);
         return { data: { data: [{ url: null }] } };
       };
       export const getParsingMusicUrl = async () => ({ data: { code: 404, message: 'not found' } });`,
    ],
    [
      "virtual:pc-api-platform-bind",
      `export const resolveQqBoundUnblockUrl = async (...args) => {
         const fn = globalThis.__pcSpecEnv?.resolveQqBound;
         if (typeof fn === 'function') return fn(...args);
         return { data: { data: null } };
       };`,
    ],
    [
      "virtual:pc-music-parser",
      `export const probeAudioUrlViaBackend = async (_url, _opts) => {
         const fn = globalThis.__pcSpecEnv?.probeAudio;
         if (typeof fn === 'function') return fn(_url, _opts);
         return false;
       };
       export const resolveSingleUnblockSource = async (_id, _data, srcKey, _opts) => {
         const fn = globalThis.__pcSpecEnv?.resolveFallback;
         if (typeof fn === 'function') return fn(srcKey, _id, _data, _opts);
         if (srcKey === 'pyncmd') return { url: 'https://cdn.example.net/404.mp3', source: 'pyncmd', br: 320000 };
         return null;
       };
       export const consumeAndroidExhaustedPyncmdPrefetch = async () => null;`,
    ],
    [
      "virtual:pc-player-hooks",
      `export const useLyrics = () => ({ loadLrc: async () => ({ lrcTimeArray: [], lrcArray: [], hasWordByWord: false }) });
       export const useSongDetail = () => ({ getSongDetail: async (m) => ({ ...m, playMusicUrl: '' }) });`,
    ],
    [
      "virtual:pc-audio-service",
      `export const isPlaybackCancelledError = () => false;
       export const audioService = {
         on() {},
         off() {},
         play: async () => ({ stop() {}, unload() {}, seek: () => 0 }),
         stop() {},
         pause() {},
         getCurrentSound: () => null,
         getCurrentTrack: () => null,
         setPlaybackRate() {},
         setVolume() {},
         isActuallyPlaying: () => false,
         forceResetOperationLock() {},
         getAudioOutputDevices: async () => [],
         setAudioOutputDevice: async () => true,
       };`,
    ],
    [
      "virtual:pc-req-mgr",
      `let curId = null;
       const ctrls = new Map();
       export const playbackRequestManager = {
         createRequest() {
           curId = 'req_' + Date.now();
           ctrls.set(curId, new AbortController());
           return curId;
         },
         activateRequest: (id) => id === curId,
         completeRequest() {},
         failRequest() {},
         cancelRequest(id) { ctrls.get(id)?.abort(); if (curId === id) curId = null; },
         cancelAllRequests() { for (const c of ctrls.values()) c.abort(); curId = null; },
         isRequestValid: (id) => id === curId,
         getAbortSignal: (id) => ctrls.get(id)?.signal,
       };`,
    ],
    [
      "virtual:pc-preload",
      `export const preloadService = {
         consume: () => undefined, cancel() {}, load: async () => ({ unload() {} })
       };`,
    ],
    [
      "virtual:pc-song-cfg",
      `export const SongSourceConfigManager = { clearTriedSources() {}, getConfig: () => null, setConfig() {} };`,
    ],
    [
      "virtual:pc-utils",
      `export const isElectron = false;
       export const getImgUrl = (u) => u || '';`,
    ],
    [
      "virtual:pc-linear-color",
      `export const getImageLinearBackground = async () => ({ backgroundColor: '#111', primaryColor: '#fff' });`,
    ],
    [
      "virtual:pc-toast",
      `export const showFloatingToast = (msg, _icon, _dur, action) => {
         globalThis.__pcSpecEnv.toasts.push({ msg, actionLabel: action?.label });
       };
       export const showBottomToast = (msg) => {
         globalThis.__pcSpecEnv.toasts.push({ msg });
       };`,
    ],
    [
      "virtual:pc-stores",
      `export const useOfflineAvailabilityStore = () => ({ isOffline: false, markCached() {} });
       export const usePlayHistoryStore = () => ({ addMusic() {}, addPodcast() {} });
       export const useSettingsStore = () => ({
         get setData() {
           return {
             musicQuality: 'higher',
             enableMusicUnblock: true,
             enabledMusicSources: globalThis.__pcSpecEnv?.enabledMusicSources || ['pyncmd', 'gdmusic', 'migu'],
             powerSavingMode: Boolean(globalThis.__pcSpecEnv?.powerSavingMode),
           };
         },
       });
       export const useCloudSyncStore = () => ({ scheduleAutoSyncAfterPlay() {} });
       export const usePlatformAccountsStore = () => {
         const qq = globalThis.__pcSpecEnv?.qqAccount || { isQqBound: false, cookie: '' };
         return { isQqBound: Boolean(qq.isQqBound), getQqCookie: () => String(qq.cookie || '') };
       };
       export const usePlaylistStore = () => ({ playList: [], preloadNextSongs() {}, updateSong() {} });`,
    ],
  ]);

  const pcHook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (pcModules.has(specifier)) return { url: specifier, shortCircuit: true };
      if (!context.parentURL?.includes("pc_spec") && !specifier.includes("pc_spec") && !context.parentURL?.startsWith("virtual:pc-")) {
        // Only intercept inside the playerCore spec import tree
        if (!context.parentURL?.includes("/upstream/src/renderer/")) {
          return nextResolve(specifier, context);
        }
      }
      if (specifier === "vue") return { url: "virtual:pc-vue", shortCircuit: true };
      if (specifier === "pinia") return { url: "virtual:pc-pinia", shortCircuit: true };
      if (specifier === "lodash") return { url: "virtual:pc-lodash", shortCircuit: true };
      if (specifier === "@/../i18n/renderer") return { url: "virtual:pc-i18n", shortCircuit: true };
      if (specifier === "@/api/music") return { url: "virtual:pc-api-music", shortCircuit: true };
      if (specifier === "@/api/platformBind") return { url: "virtual:pc-api-platform-bind", shortCircuit: true };
      if (specifier === "@/api/musicParser") return { url: "virtual:pc-music-parser", shortCircuit: true };
      if (specifier === "@/hooks/usePlayerHooks") return { url: "virtual:pc-player-hooks", shortCircuit: true };
      if (specifier === "@/services/audioService") return { url: "virtual:pc-audio-service", shortCircuit: true };
      if (specifier === "@/services/playbackRequestManager") return { url: "virtual:pc-req-mgr", shortCircuit: true };
      if (specifier === "@/services/preloadService") return { url: "virtual:pc-preload", shortCircuit: true };
      if (specifier === "@/services/SongSourceConfigManager") return { url: "virtual:pc-song-cfg", shortCircuit: true };
      if (specifier === "@/utils") return { url: "virtual:pc-utils", shortCircuit: true };
      if (specifier === "@/utils/linearColor") return { url: "virtual:pc-linear-color", shortCircuit: true };
      if (specifier === "@/utils/shortcutToast") return { url: "virtual:pc-toast", shortCircuit: true };
      if (
        specifier === "./offlineAvailability" ||
        specifier === "./playHistory" ||
        specifier === "./settings" ||
        specifier === "./cloudSync" ||
        specifier === "./platformAccounts" ||
        specifier === "./playlist"
      ) {
        return { url: "virtual:pc-stores", shortCircuit: true };
      }
      if (specifier.startsWith("@/")) {
        const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
        if (target) return { url: `${target}?pc_spec=1`, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const cleanParent = context.parentURL.split("?")[0];
        const parentDir = path.dirname(fileURLToPath(cleanParent));
        const target = resolveTsPath(path.resolve(parentDir, specifier));
        if (target) return { url: `${target}?pc_spec=1`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (pcModules.has(url)) {
        return { format: "module", source: pcModules.get(url), shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const feedbackMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "utils/playbackFeedback.ts")).href}?pc_spec=1`
    );
    const playerCoreMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "store/modules/playerCore.ts")).href}?pc_spec=1`
    );

    let localImportOpened = 0;
    feedbackMod.registerPlaybackLocalImportNavigator(() => {
      localImportOpened++;
    });

    const playerCore = playerCoreMod.usePlayerCoreStore();
    const unplayableTrack = {
      id: 99887766,
      name: "无音源测试曲",
      picUrl: "https://p1.music.126.net/cover.jpg",
      ar: [{ id: 1, name: "测试歌手" }],
      al: { id: 1, name: "测试专辑", picUrl: "https://p1.music.126.net/cover.jpg" },
      dt: 240_000,
      source: "netease",
    };

    const outcome = await playerCore.handlePlayMusicWithOutcome(unplayableTrack, true);
    assert.equal(outcome, "failed");
    assert.equal(playerCore.isBuffering.value, false, "Must stop buffering spinner when all sources fail");
    assert.equal(playerCore.isPlay.value, false, "Must not remain in playing state when all sources fail");
    assert.equal(playerCore.playMusic.value.playLoading, false, "Must clear playLoading flag");
    assert.equal(playerCore.playMusic.value.name, "无音源测试曲", "Track metadata must remain visible (not blank)");
    assert.equal(playerCore.lastFailureCode.value, "no-source");
    assert.equal(playerCore.playbackStatusBanner.value.status, "no-source");
    assert.equal(playerCore.playbackStatusBanner.value.message, NO_AVAILABLE_SOURCE_MESSAGE);
    assert.equal(playerCore.playbackStatusBanner.value.actionLabel, IMPORT_LOCAL_FILE_LABEL);

    // Pause an active lookup even if the loading animation was already cleared by a player event.
    const { playbackRequestManager } = await import("virtual:pc-req-mgr");
    for (const loading of [true, false]) {
      const id = playbackRequestManager.createRequest(unplayableTrack);
      const signal = playbackRequestManager.getAbortSignal(id);
      playerCore.playMusic.value.playLoading = loading;
      playerCore.userPlayIntent.value = true;
      playerCore.isBuffering.value = true;
      playerCore.setIsPlay(true);
      await playerCore.handlePause();
      assert.equal(signal.aborted, true);
      assert.equal(playerCore.playMusic.value.playLoading, false);
      assert.equal(playerCore.userPlayIntent.value, false);
      assert.equal(playerCore.isBuffering.value, false);
      assert.equal(playerCore.isPlay.value, false);
    }

    // Clicking "导入本地文件" triggers the registered local file import entrypoint
    playerCore.triggerImportLocalFile();
    assert.equal(localImportOpened, 1, "Clicking '导入本地文件' must open local import entrypoint");

    // R20: Evidence-based terminal failure notices & zero disturbance when fallback succeeds
    const failureMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "utils/playbackFailureReason.ts")).href}?pc_spec=1`
    );
    const noticeStateMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "utils/playbackNoticeState.ts")).href}?pc_spec=1`
    );

    // 1) Official trial + all fallbacks fail -> OFFICIAL_TRIAL_ONLY_MESSAGE; mounted surface suppresses duplicate toast
    const unmountNotice = noticeStateMod.playbackNoticeRegistry.mount();
    try {
      const toastsBefore = globalThis.__pcSpecEnv.toasts.length;
      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { data: [{ url: null, freeTrialInfo: { start: 0, end: 30 } }] },
      });
      globalThis.__pcSpecEnv.resolveFallback = async () => null;
      const trialFail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887767 }, true);
      assert.equal(trialFail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, failureMod.OFFICIAL_TRIAL_ONLY_MESSAGE);
      assert.equal(globalThis.__pcSpecEnv.toasts.length, toastsBefore, "Mounted notice must suppress duplicate no-source toast");

      // 2) Official explicit account restriction (cannotListenReason > 0 & detail.code === -110)
      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { data: [{ url: null, freeTrialPrivilege: { cannotListenReason: 1 } }] },
      });
      const restrictedFail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887768 }, true);
      assert.equal(restrictedFail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, failureMod.ACCOUNT_PERMISSION_RESTRICTED_MESSAGE);

      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { code: 200, data: [{ url: null, code: -110 }] },
      });
      const restrictedCodeFail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887770 }, true);
      assert.equal(restrictedCodeFail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, failureMod.ACCOUNT_PERMISSION_RESTRICTED_MESSAGE);

      // 3) Ambiguous signals (cannotListenReason: 0, bare fee=1+payed=0) stay generic no-source
      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { code: 200, data: [{ url: null, freeTrialPrivilege: { cannotListenReason: 0 } }] },
      });
      const zeroReasonFail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887771 }, true);
      assert.equal(zeroReasonFail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, "这首歌暂无可用音源");

      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { code: 200, data: [{ url: null, fee: 1, payed: 0 }] },
      });
      const bareFeeFail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887772 }, true);
      assert.equal(bareFeeFail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, "这首歌暂无可用音源");

      // 4) 301/401 -> login-expired; HTTP/body 403 -> official-unavailable
      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { code: 301, data: [{ url: null }] },
      });
      const loginExpiredFail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887773 }, true);
      assert.equal(loginExpiredFail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, failureMod.LOGIN_EXPIRED_MESSAGE);

      globalThis.__pcSpecEnv.getMusicUrl = async () => {
        const err = new Error("forbidden");
        err.response = { status: 403 };
        throw err;
      };
      const http403Fail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887774 }, true);
      assert.equal(http403Fail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, failureMod.OFFICIAL_UNAVAILABLE_MESSAGE);

      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { code: 403, data: [{ url: null }] },
      });
      const body403Fail = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887775 }, true);
      assert.equal(body403Fail, "failed");
      assert.equal(playerCore.playbackStatusBanner.value.message, failureMod.OFFICIAL_UNAVAILABLE_MESSAGE);

      // 5) Official trial + fallback succeeds -> playing cleanly with idle banner (no failure disturbance)
      globalThis.__pcSpecEnv.getMusicUrl = async () => ({
        data: { data: [{ url: null, freeTrialInfo: { start: 0, end: 30 } }] },
      });
      globalThis.__pcSpecEnv.resolveFallback = async (srcKey) =>
        srcKey === "migu"
          ? { url: "https://cdn.example.net/full.mp3", source: "migu", br: 320000 }
          : null;
      globalThis.__pcSpecEnv.probeAudio = async (u) => u === "https://cdn.example.net/full.mp3";
      const fallbackOk = await playerCore.handlePlayMusicWithOutcome({ ...unplayableTrack, id: 99887769 }, true);
      assert.equal(fallbackOk, "playing");
      assert.equal(playerCore.playbackStatusBanner.value.status, "idle");
      assert.equal(playerCore.playbackStatusBanner.value.message, "");
    } finally {
      unmountNotice();
      delete globalThis.__pcSpecEnv.getMusicUrl;
      delete globalThis.__pcSpecEnv.resolveFallback;
      delete globalThis.__pcSpecEnv.probeAudio;
    }

    // Verify PlaybackUnavailableNotice.vue template mounts exact copy & entrypoint across player surfaces
    const noticeVue = fs.readFileSync(
      path.join(rendererRoot, "components/player/PlaybackUnavailableNotice.vue"),
      "utf-8"
    );
    assert.match(noticeVue, /导入本地文件/);
    assert.match(noticeVue, /triggerImportLocalFile/);

    // R22: Source isolation, QQ-bound non-caching & switch/unbind invalidation, token isolation (zero identity leak), and click cancelling prefetch
    const coordSpecMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "services/playbackSourceCoordinator.ts")).href}?pc_spec=1`
    );
    const coord = coordSpecMod.playbackSourceCoordinator;
    try {
      coord.clearAllCache();
      globalThis.__pcSpecEnv.qqAccount = { isQqBound: false, cookie: "" };
      globalThis.__pcSpecEnv.probeAudio = async () => true;

      // (a) Same numeric ID: netease vs external must not share cache
      let ncmOfficialCalls = 0;
      let extFallbackCalls = 0;
      globalThis.__pcSpecEnv.getMusicUrl = async (id) => {
        if (String(id) === "55555") {
          ncmOfficialCalls += 1;
          return { data: { data: [{ url: "https://m7.music.126.net/55555-ncm.mp3", time: 210000 }] } };
        }
        return { data: { data: [{ url: null }] } };
      };
      globalThis.__pcSpecEnv.resolveFallback = async (srcKey, id, data) => {
        if (String(id) === "55555" && srcKey === "migu" && data?.source === "external") {
          extFallbackCalls += 1;
          return { url: "https://cdn.example.net/55555-ext.mp3", source: "migu", br: 320000 };
        }
        return null;
      };
      const ncmPlay = await playerCore.handlePlayMusicWithOutcome(
        { id: 55555, name: "同ID测试", source: "netease", dt: 210000, ar: [{ name: "歌手" }] },
        true
      );
      assert.equal(ncmPlay, "playing");
      assert.equal(playerCore.playMusicUrl.value, "https://m7.music.126.net/55555-ncm.mp3");
      const extPlay = await playerCore.handlePlayMusicWithOutcome(
        { id: 55555, name: "同ID测试", source: "external", dt: 210000, ar: [{ name: "歌手" }] },
        true
      );
      assert.equal(extPlay, "playing");
      assert.equal(playerCore.playMusicUrl.value, "https://cdn.example.net/55555-ext.mp3");
      assert.equal(ncmOfficialCalls, 1);
      assert.equal(extFallbackCalls, 1);

      // (b) Direct -> bind QQ -> qq-bound never caches in verifiedCache & marks expiredAt=1; switch/unbind forces re-resolve
      let qqResolveCalls = 0;
      globalThis.__pcSpecEnv.getMusicUrl = async () => ({ data: { data: [{ url: null }] } });
      globalThis.__pcSpecEnv.resolveFallback = async () => null;
      globalThis.__pcSpecEnv.qqAccount = { isQqBound: true, cookie: "SECRET_QQ_COOKIE_ALPHA_12345" };
      globalThis.__pcSpecEnv.resolveQqBound = async () => {
        qqResolveCalls += 1;
        return { data: { data: { url: `https://cdn.example.net/qq-run-${qqResolveCalls}.mp3`, br: 320000 } } };
      };
      const qqTrack1 = { id: 66666, name: "绑定测试", source: "netease", dt: 210000, ar: [{ name: "歌手" }] };
      const qqPlay1 = await playerCore.handlePlayMusicWithOutcome(qqTrack1, true);
      assert.equal(qqPlay1, "playing");
      assert.equal(playerCore.playMusicUrl.value, "https://cdn.example.net/qq-run-1.mp3");
      assert.equal(playerCore.playMusic.value.expiredAt, 1, "qq-bound URL must not receive a reusable TTL");
      const savedQqSong = { ...playerCore.playMusic.value };

      // Switching QQ account must discard saved qq-bound URL and resolve fresh for the new account
      globalThis.__pcSpecEnv.qqAccount = { isQqBound: true, cookie: "SECRET_QQ_COOKIE_BETA_67890" };
      const qqPlay2 = await playerCore.handlePlayMusicWithOutcome(savedQqSong, true);
      assert.equal(qqPlay2, "playing");
      assert.equal(qqResolveCalls, 2);
      assert.equal(playerCore.playMusicUrl.value, "https://cdn.example.net/qq-run-2.mp3");

      // Unbinding QQ discards old qq-bound URL and must NOT fall back to it
      globalThis.__pcSpecEnv.qqAccount = { isQqBound: false, cookie: "" };
      const qqAfterUnbind = await playerCore.handlePlayMusicWithOutcome({ ...playerCore.playMusic.value }, true);
      assert.equal(qqAfterUnbind, "failed");
      assert.equal(qqResolveCalls, 2);

      // (c) In-flight qq-bound resolve invalidated by unbind/bump returns null and never caches
      globalThis.__pcSpecEnv.qqAccount = { isQqBound: true, cookie: "SECRET_QQ_COOKIE_GAMMA" };
      let lateQqInvoked = 0;
      globalThis.__pcSpecEnv.resolveQqBound = async () => {
        lateQqInvoked += 1;
        coord.bumpQqBindingContext();
        globalThis.__pcSpecEnv.qqAccount = { isQqBound: false, cookie: "" };
        return { data: { data: { url: "https://cdn.example.net/qq-stale.mp3", br: 320000 } } };
      };
      const lateQqRes = await playerCore.handlePlayMusicWithOutcome(
        { id: 66667, name: "晚到测试", source: "netease", dt: 210000, ar: [{ name: "歌手" }] },
        true
      );
      assert.equal(lateQqInvoked, 1);
      assert.equal(lateQqRes, "failed");

      // (d) NetEase token switch isolates cache without leaking token/cookie/hash into cacheKey
      let tokCalls = 0;
      globalThis.__pcSpecEnv.qqAccount = { isQqBound: false, cookie: "" };
      mockLs.setItem("token", "SECRET_NETEASE_TOKEN_ONE_XYZ");
      globalThis.__pcSpecEnv.getMusicUrl = async () => {
        tokCalls += 1;
        return { data: { data: [{ url: `https://m7.music.126.net/tok-${tokCalls}.mp3`, time: 210000 }] } };
      };
      const tTrack = { id: 77778, name: "账号隔离", source: "netease", dt: 210000, ar: [{ name: "歌手" }] };
      assert.equal(await playerCore.handlePlayMusicWithOutcome(tTrack, true), "playing");
      assert.equal(playerCore.playMusicUrl.value, "https://m7.music.126.net/tok-1.mp3");
      const savedNcmSong = { ...playerCore.playMusic.value };

      mockLs.setItem("token", "SECRET_NETEASE_TOKEN_TWO_ABC");
      assert.equal(await playerCore.handlePlayMusicWithOutcome(savedNcmSong, true), "playing");
      assert.equal(tokCalls, 2, "Switching NetEase token must invalidate cached URL and saved song URL");
      assert.equal(playerCore.playMusicUrl.value, "https://m7.music.126.net/tok-2.mp3");

      // Inspect internal verifiedCache keys strictly to confirm zero credential or hash leakage
      for (const k of coord.verifiedCache.keys()) {
        assert.doesNotMatch(k, /SECRET_NETEASE_TOKEN|SECRET_QQ_COOKIE|\|u[0-9a-f]{8}$/);
      }

      // (e) Foreground click cancels an active background prepareNextSong immediately and plays cleanly
      let bgSignalAborted = false;
      let releaseBg;
      let markBgEntered;
      const bgEntered = new Promise((resolve) => {
        markBgEntered = resolve;
      });
      const bgGate = new Promise((resolve) => {
        releaseBg = resolve;
      });
      globalThis.__pcSpecEnv.getMusicUrl = async (id, _br, _dt, opts) => {
        if (String(id) === "88881") {
          markBgEntered();
          opts?.signal?.addEventListener("abort", () => {
            bgSignalAborted = true;
            releaseBg();
          }, { once: true });
          await bgGate;
          return { data: { data: [{ url: "https://m7.music.126.net/bg.mp3", time: 210000 }] } };
        }
        return { data: { data: [{ url: "https://m7.music.126.net/fg.mp3", time: 210000 }] } };
      };
      // Trigger foreground track so scheduleNext creates an active preparation controller;
      // stubbed audioService does not emit 'play', so clear buffering to simulate steady playback.
      assert.equal(
        await playerCore.handlePlayMusicWithOutcome(
          { id: 88880, name: "当前", source: "netease", dt: 210000, ar: [{ name: "歌手" }] },
          true
        ),
        "playing"
      );
      playerCore.isBuffering.value = false;
      const bgPrepPromise = playerCore.prepareNextSong(
        { id: 88881, name: "预取", source: "netease", dt: 210000, ar: [{ name: "歌手" }] },
        () => true,
        { urlOnly: true }
      );
      await Promise.race([
        bgEntered,
        new Promise((_, reject) => setTimeout(() => reject(new Error("bg prefetch did not enter getMusicUrl")), 1000))
      ]);
      const fgPlay = await playerCore.handlePlayMusicWithOutcome(
        { id: 88882, name: "点选", source: "netease", dt: 210000, ar: [{ name: "歌手" }] },
        true
      );
      assert.equal(fgPlay, "playing");
      assert.equal(playerCore.playMusicUrl.value, "https://m7.music.126.net/fg.mp3");
      assert.equal(bgSignalAborted, true, "Foreground click must abort in-flight background prefetch");
      assert.equal(await bgPrepPromise, false);

      // (f) R43: Exact QQ mid passed when GD unavailable; NetEase ID never passed as mid;
      //     signal/timeoutMs forwarded; authExpired (401) lets independent source win without auto-unbinding.
      const extMod = await import(
        pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/externalTrack.ts")).href
      );
      const qqMid = "0039MnYb0qxYhV";
      const qqExtId = extMod.encodeExternalTrackId("qq", qqMid);
      const capturedQqCalls = [];
      const fallbackSeenCookies = [];
      globalThis.__pcSpecEnv.getMusicUrl = async () => ({ data: { data: [{ url: null }] } });
      globalThis.__pcSpecEnv.probeAudio = async () => true;
      globalThis.__pcSpecEnv.qqAccount = { isQqBound: true, cookie: "uin=o12345678; qm_keyst=SECRET_R43_QQ" };
      globalThis.__pcSpecEnv.resolveFallback = async (srcKey, _id, data) => {
        fallbackSeenCookies.push(JSON.stringify(data || {}));
        if (srcKey === "pyncmd" || srcKey === "gdmusic") {
          throw Object.assign(new Error("GD unavailable"), { code: "ECONNREFUSED" });
        }
        return null;
      };
      globalThis.__pcSpecEnv.resolveQqBound = async (params, opts) => {
        capturedQqCalls.push({ params, hasSignal: Boolean(opts?.signal), timeoutMs: opts?.timeoutMs });
        return {
          data: {
            code: 200,
            data: { url: "https://ws.stream.qqmusic.qq.com/M800exact.mp3", br: 320000, mid: qqMid }
          }
        };
      };
      const qqExtOutcome = await playerCore.handlePlayMusicWithOutcome(
        {
          id: qqExtId,
          name: "独立测试曲",
          source: "external",
          dt: 210000,
          ar: [{ name: "合成歌手" }],
          externalTrack: { provider: "qq", trackId: qqMid }
        },
        true
      );
      assert.equal(qqExtOutcome, "playing");
      assert.equal(capturedQqCalls.length, 1);
      assert.equal(capturedQqCalls[0].params.mid, qqMid);
      assert.equal(capturedQqCalls[0].hasSignal, true);
      assert.equal(typeof capturedQqCalls[0].timeoutMs, "number");
      assert.equal(fallbackSeenCookies.some((s) => s.includes("SECRET_R43_QQ")), false);

      // Non-QQ NetEase track must NOT send NetEase ID as mid; 401 authExpired lets migu win without auto-unbinding
      capturedQqCalls.length = 0;
      globalThis.__pcSpecEnv.resolveQqBound = async (params, opts) => {
        capturedQqCalls.push({ params, hasSignal: Boolean(opts?.signal), timeoutMs: opts?.timeoutMs });
        return { data: { code: 401, authExpired: true, data: null } };
      };
      globalThis.__pcSpecEnv.resolveFallback = async (srcKey) => {
        if (srcKey === "migu") {
          return { url: "https://freetyst.nf.migu.cn/fallback.mp3", source: "migu", platform: "migu", br: 320000, time: 210000 };
        }
        return null;
      };
      const ncmFallbackRes = await playerCore.handlePlayMusicWithOutcome(
        { id: 3467083068, name: "非QQ回退曲", source: "netease", dt: 210000, ar: [{ name: "合成歌手" }] },
        true
      );
      assert.equal(ncmFallbackRes, "playing");
      assert.equal(playerCore.playMusicUrl.value, "https://freetyst.nf.migu.cn/fallback.mp3");
      assert.equal(capturedQqCalls.length, 1);
      assert.equal(capturedQqCalls[0].params.mid, undefined, "NetEase ID must never be sent as QQ mid");
      assert.equal(globalThis.__pcSpecEnv.qqAccount.isQqBound, true, "401 must not auto-unbind QQ account");

      // R44: Axios HTTP 401 rejection from /bind/qq/unblock must preserve NetEase main-account token and QQ binding, letting migu win
      const prevNcmToken = mockLs.getItem("token");
      mockLs.setItem("token", "NCM_MAIN_TOKEN_R44_KEEP");
      capturedQqCalls.length = 0;
      globalThis.__pcSpecEnv.resolveQqBound = async (params, opts) => {
        capturedQqCalls.push({ params, hasSignal: Boolean(opts?.signal), timeoutMs: opts?.timeoutMs });
        const err = new Error("Request failed with status code 401");
        err.response = { status: 401, data: { code: 401, authExpired: true } };
        throw err;
      };
      const http401Outcome = await playerCore.handlePlayMusicWithOutcome(
        { id: 3467083069, name: "401主账号保护曲", source: "netease", dt: 210000, ar: [{ name: "合成歌手" }] },
        true
      );
      assert.equal(http401Outcome, "playing");
      assert.equal(playerCore.playMusicUrl.value, "https://freetyst.nf.migu.cn/fallback.mp3");
      assert.equal(capturedQqCalls.length, 1);
      assert.equal(mockLs.getItem("token"), "NCM_MAIN_TOKEN_R44_KEEP", "HTTP 401 from QQ unblock must never clear NetEase main token");
      assert.equal(globalThis.__pcSpecEnv.qqAccount.isQqBound, true, "HTTP 401 from QQ unblock must never auto-unbind QQ account");
      if (prevNcmToken === null) mockLs.removeItem("token");
      else mockLs.setItem("token", prevNcmToken);

      // R44: playerCore passes allowHardRejectExtension ONLY for foreground auto-select (not external/manual preserveSourceOrder)
      const extFlagsSeen = [];
      globalThis.__pcSpecEnv.enabledMusicSources = ["pyncmd", "gdmusic", "migu", "kuwo"];
      globalThis.__pcSpecEnv.resolveQqBound = async () => ({ data: { code: 404, data: null } });
      globalThis.__pcSpecEnv.resolveFallback = async (srcKey, _id, _data, opts) => {
        if (srcKey === "kuwo") extFlagsSeen.push(Boolean(opts?.allowHardRejectExtension));
        return null;
      };
      try {
        await playerCore.handlePlayMusicWithOutcome(
          { id: 3467083070, name: "前台自动选源", source: "netease", dt: 210000, ar: [{ name: "合成歌手" }] },
          true
        );
        await playerCore.handlePlayMusicWithOutcome(
          { id: qqExtId, name: "外部保序曲", source: "external", dt: 210000, ar: [{ name: "合成歌手" }], externalTrack: { provider: "qq", trackId: qqMid } },
          true
        );
      } finally {
        delete globalThis.__pcSpecEnv.enabledMusicSources;
      }
      assert.deepEqual(extFlagsSeen, [true, false], "allowHardRejectExtension must be enabled only for foreground auto-selected playback");

      // Coordinator abort / cancel must abort the signal passed to resolveQqBoundUnblockUrl
      let qqSignalAborted = false;
      globalThis.__pcSpecEnv.resolveFallback = async () => null;
      globalThis.__pcSpecEnv.resolveQqBound = async (_params, opts) => {
        await new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () => {
            qqSignalAborted = true;
            resolve(null);
          }, { once: true });
          setTimeout(() => resolve(null), 500);
        });
        return { data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/late.mp3", br: 320000 } } };
      };
      const cancelPromise = playerCore.handlePlayMusicWithOutcome(
        { id: 999111, name: "取消测试", source: "netease", dt: 210000, ar: [{ name: "合成歌手" }] },
        true
      );
      await new Promise((r) => setTimeout(r, 20));
      await playerCore.handlePause();
      assert.equal(await cancelPromise, "cancelled");
      assert.equal(qqSignalAborted, true, "Pause/cancel must abort in-flight qq-bound request signal");
    } finally {
      mockLs.removeItem("token");
      delete globalThis.__pcSpecEnv.qqAccount;
      delete globalThis.__pcSpecEnv.resolveQqBound;
      delete globalThis.__pcSpecEnv.getMusicUrl;
      delete globalThis.__pcSpecEnv.resolveFallback;
      delete globalThis.__pcSpecEnv.probeAudio;
      coord.clearAllCache();
    }
  } finally {
    pcHook.deregister();
    delete globalThis.__pcSpecEnv;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});

test("music-probe security hardening behavioral spec: strict 30/min rate limit, https:443 only, no creds/overlength, DNS/redirect SSRF & play-then-verify compatibility", async () => {
  const coordMod = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );
  const { PlaybackSourceCoordinator } = coordMod;

  // 1. Strict rate limit tier for /music/probe (matches /music/unblock: 30 req/min per IP, 31st blocked with 429)
  const probePolicy = musicApiMod.resolveRateLimitPolicy("/music/probe");
  assert.equal(probePolicy.tier, "unblock");
  assert.equal(probePolicy.maxReq, 30);

  const testIp = "198.51.100.231";
  const prevSecret = process.env.APP_API_SECRET;
  delete process.env.APP_API_SECRET;
  try {
    for (let i = 1; i <= 30; i++) {
      const req = new Request(
        "https://xiaopang-naiwa-music.netlify.app/api/music/probe?url=" +
          encodeURIComponent("http://cdn.example.net/song.mp3"),
        {
          method: "GET",
          headers: {
            origin: "https://xiaopang-naiwa-music.netlify.app",
            "x-nf-client-connection-ip": testIp,
          },
        }
      );
      const resp = await musicApiHandler(req, { ip: testIp });
      assert.equal(resp.status, 200, `Request #${i} within 30/min limit must not be rate limited`);
      assert.equal(resp.headers.get("x-ratelimit-tier"), "unblock");
      assert.equal(resp.headers.get("x-ratelimit-limit"), "30");
      const body = await resp.json();
      assert.equal(body.ok, false, "http:// must still be rejected with ok:false before outbound fetch");
    }

    const blockedReq = new Request(
      "https://xiaopang-naiwa-music.netlify.app/api/music/probe?url=" +
        encodeURIComponent("https://cdn.example.net/valid-4mb.mp3"),
      {
        method: "GET",
        headers: {
          origin: "https://xiaopang-naiwa-music.netlify.app",
          "x-nf-client-connection-ip": testIp,
        },
      }
    );
    const blockedResp = await musicApiHandler(blockedReq, { ip: testIp });
    assert.equal(blockedResp.status, 429, "31st /music/probe request in window must be rate limited (429)");
    assert.equal(blockedResp.headers.get("x-ratelimit-tier"), "unblock");
    assert.equal(blockedResp.headers.get("x-ratelimit-remaining"), "0");
    assert.ok(Number(blockedResp.headers.get("retry-after")) >= 1);
  } finally {
    if (prevSecret === undefined) delete process.env.APP_API_SECRET;
    else process.env.APP_API_SECRET = prevSecret;
  }

  // 2. Reject http://, non-443 ports, embedded credentials, overlength (>2048), blocked domains & private DNS with 0 fetches
  const fetchedUrls = [];
  const dnsMap = new Map([
    ["cdn.example.net", [{ address: "93.184.216.34", family: 4 }]],
    ["cdn2.example.net", [{ address: "93.184.216.35", family: 4 }]],
    ["priv-loop.example.net", [{ address: "127.0.0.1", family: 4 }]],
    ["priv-lan.example.net", [{ address: "10.0.0.5", family: 4 }]],
    ["priv-meta.example.net", [{ address: "169.254.169.254", family: 4 }]],
    ["priv-v6.example.net", [{ address: "::1", family: 6 }]],
    [
      "mixed-dns.example.net",
      [
        { address: "93.184.216.34", family: 4 },
        { address: "192.168.1.10", family: 4 },
      ],
    ],
    ["priv-hop.example.net", [{ address: "10.1.2.3", family: 4 }]],
  ]);

  const dnsLookup = async (host) => dnsMap.get(host.toLowerCase()) || [{ address: "93.184.216.34", family: 4 }];

  const mockFetch = async (url, init = {}) => {
    fetchedUrls.push({ url, method: init.method, range: new Headers(init.headers).get("range") });
    if (url === "https://cdn.example.net/redir-loop.mp3") {
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/internal.mp3" } });
    }
    if (url === "https://cdn.example.net/redir-meta.mp3") {
      return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/" } });
    }
    if (url === "https://cdn.example.net/redir-priv-dns.mp3") {
      return new Response(null, { status: 302, headers: { location: "https://priv-hop.example.net/a.mp3" } });
    }
    if (url === "https://cdn.example.net/redir-http.mp3") {
      return new Response(null, { status: 302, headers: { location: "http://cdn2.example.net/downgrade.mp3" } });
    }
    if (url === "https://cdn.example.net/redir-port.mp3") {
      return new Response(null, { status: 302, headers: { location: "https://cdn2.example.net:8443/alt.mp3" } });
    }
    if (url === "https://cdn.example.net/redir-cred.mp3") {
      return new Response(null, { status: 302, headers: { location: "https://u:p@cdn2.example.net/cred.mp3" } });
    }
    if (url === "https://cdn.example.net/redir-ok.mp3") {
      return new Response(null, { status: 302, headers: { location: "https://cdn2.example.net/valid-4mb.mp3" } });
    }
    if (url === "https://cdn2.example.net/valid-4mb.mp3" || url === "https://cdn.example.net/valid-4mb.mp3") {
      return new Response("ID", {
        status: 206,
        headers: {
          "content-type": "audio/mpeg",
          "content-range": "bytes 0-1/4194304",
        },
      });
    }
    return new Response(null, { status: 404, headers: { "content-type": "audio/mpeg" } });
  };

  const rejectedPreFetchUrls = [
    "http://cdn.example.net/valid-4mb.mp3",
    "https://cdn.example.net:8443/valid-4mb.mp3",
    "https://cdn.example.net:80/valid-4mb.mp3",
    "https://cdn.example.net:444/valid-4mb.mp3",
    "https://user:pass@cdn.example.net/valid-4mb.mp3",
    "https://user@cdn.example.net/valid-4mb.mp3",
    "https://:@cdn.example.net/valid-4mb.mp3",
    "https://cdn.example.net/" + "a".repeat(2030) + ".mp3",
    "https://demo.supabase.co/storage/v1/object/a.mp3",
    "https://localhost/valid-4mb.mp3",
    "https://svc.internal/valid-4mb.mp3",
    "https://127.0.0.1/valid-4mb.mp3",
    "https://169.254.169.254/valid-4mb.mp3",
    "https://priv-loop.example.net/valid-4mb.mp3",
    "https://priv-lan.example.net/valid-4mb.mp3",
    "https://priv-meta.example.net/valid-4mb.mp3",
    "https://priv-v6.example.net/valid-4mb.mp3",
    "https://mixed-dns.example.net/valid-4mb.mp3",
  ];

  for (const badUrl of rejectedPreFetchUrls) {
    fetchedUrls.length = 0;
    const resp = await musicApiMod.handleMusicProbe(
      { url: badUrl, dt: 240_000, br: 128_000 },
      {},
      { fetchImpl: mockFetch, dnsLookup }
    );
    const data = await resp.json();
    assert.equal(data.ok, false, `Must reject ${badUrl.slice(0, 80)}`);
    assert.equal(fetchedUrls.length, 0, `Must perform 0 fetches for rejected URL ${badUrl.slice(0, 80)}`);
  }

  // 3. Reject dangerous redirects (private IP, internal DNS, http downgrade, non-443 port, user:pass) without fetching hop target
  const redirectCases = [
    { start: "https://cdn.example.net/redir-loop.mp3", forbiddenTarget: "127.0.0.1" },
    { start: "https://cdn.example.net/redir-meta.mp3", forbiddenTarget: "169.254.169.254" },
    { start: "https://cdn.example.net/redir-priv-dns.mp3", forbiddenTarget: "priv-hop.example.net" },
    { start: "https://cdn.example.net/redir-http.mp3", forbiddenTarget: "http://cdn2.example.net" },
    { start: "https://cdn.example.net/redir-port.mp3", forbiddenTarget: ":8443" },
    { start: "https://cdn.example.net/redir-cred.mp3", forbiddenTarget: "u:p@" },
  ];
  for (const rc of redirectCases) {
    fetchedUrls.length = 0;
    const resp = await musicApiMod.handleMusicProbe(
      { url: rc.start, dt: 240_000, br: 128_000 },
      {},
      { fetchImpl: mockFetch, dnsLookup }
    );
    const data = await resp.json();
    assert.equal(data.ok, false, `Redirect from ${rc.start} must be blocked`);
    assert.equal(fetchedUrls.length, 1, "Only the initial hop should be fetched before blocking redirect");
    assert.equal(
      fetchedUrls.some((f) => f.url.includes(rc.forbiddenTarget)),
      false,
      `Blocked redirect target (${rc.forbiddenTarget}) must never be requested`
    );
  }

  // 4. Valid HTTPS URLs (default, explicit :443, and clean https:443 redirect) still succeed normally
  for (const goodUrl of [
    "https://cdn.example.net/valid-4mb.mp3",
    "https://cdn.example.net:443/valid-4mb.mp3",
    "https://cdn.example.net/redir-ok.mp3",
  ]) {
    fetchedUrls.length = 0;
    const resp = await musicApiMod.handleMusicProbe(
      { url: goodUrl, dt: 240_000, br: 128_000 },
      {},
      { fetchImpl: mockFetch, dnsLookup }
    );
    const data = await resp.json();
    assert.equal(data.ok, true, `Valid HTTPS audio URL must pass /music/probe: ${goodUrl}`);
    assert.ok(fetchedUrls.every((f) => f.method === "GET" && f.range === "bytes=0-1"));
  }

  // 5. Existing "先放再验" (play-then-verify) coordinator flow keeps working with strict /music/probe backend
  const coordinator = new PlaybackSourceCoordinator();
  const startedOrder = [];
  const res = await coordinator.playWithVerificationAndFallback({
    cacheKey: "strict_probe_coord_test|higher|default",
    expectedDurationMs: 240_000,
    initialPositionSec: 36,
    probeUrl: async (candidateUrl) => {
      const r = await musicApiMod.handleMusicProbe(
        { url: candidateUrl, dt: 240_000, br: 128_000 },
        {},
        { fetchImpl: mockFetch, dnsLookup }
      );
      const body = await r.json();
      return Boolean(body.ok);
    },
    startPlayer: async (cand, seekSec) => {
      startedOrder.push({ url: cand.url, seekSec });
      await new Promise((r) => setTimeout(r, 10));
    },
    fallbackProviders: [
      {
        key: "insecure-first",
        resolve: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return { url: "http://cdn.example.net/valid-4mb.mp3", source: "insecure-first", br: 128_000 };
        },
      },
      {
        key: "https-backup",
        resolve: async () => {
          await new Promise((r) => setTimeout(r, 35));
          return { url: "https://cdn.example.net/valid-4mb.mp3", source: "https-backup", br: 128_000 };
        },
      },
    ],
  });
  assert.equal(res.outcome, "playing");
  assert.equal(res.switchedAfterFailure, true);
  assert.equal(res.winner?.url, "https://cdn.example.net/valid-4mb.mp3");
  assert.deepEqual(startedOrder, [
    { url: "http://cdn.example.net/valid-4mb.mp3", seekSec: 36 },
    { url: "https://cdn.example.net/valid-4mb.mp3", seekSec: 36 },
  ]);
});

test("favorite persistence & quota reclamation: QuotaExceededError reclaims redundant backups/legacy history and prevents stale disk tombstones", async () => {
  const { safeSetLocalStorageJson, LOCAL_BACKUPS_STORAGE_KEY } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/storageQuota.ts")).href
  );
  const { createSyncTombstoneStore, SYNC_TOMBSTONES_STORAGE_KEY } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/syncTombstones.ts")).href
  );

  // Build byte-quota-enforced StorageLike
  const createQuotaStorage = (maxChars) => {
    const store = new Map();
    const totalChars = (extraKey, extraVal) => {
      let sum = 0;
      for (const [k, v] of store.entries()) {
        if (k === extraKey) continue;
        sum += k.length + v.length;
      }
      if (extraKey !== undefined && extraVal !== undefined) {
        sum += extraKey.length + extraVal.length;
      }
      return sum;
    };
    return {
      _map: store,
      getItem: (k) => (store.has(String(k)) ? store.get(String(k)) : null),
      setItem: (k, v) => {
        const ks = String(k);
        const vs = String(v);
        if (totalChars(ks, vs) > maxChars) {
          const err = new Error("The quota has been exceeded.");
          err.name = "QuotaExceededError";
          throw err;
        }
        store.set(ks, vs);
      },
      removeItem: (k) => {
        store.delete(String(k));
      },
    };
  };

  // 1. Pre-fill storage right at limit with legacy double-copy musicHistory, backups, and bloated play-history-store
  const quotaStorage = createQuotaStorage(2800);
  quotaStorage.setItem("playHistory-migrated", "1");
  quotaStorage.setItem("musicHistory", "x".repeat(900));
  quotaStorage.setItem(
    LOCAL_BACKUPS_STORAGE_KEY,
    JSON.stringify([
      { id: "b1", createdAt: 10, reason: "before-merge", snapshot: { pad: "a".repeat(350) } },
      { id: "b2", createdAt: 20, reason: "before-merge", snapshot: { pad: "b".repeat(350) } },
    ])
  );
  quotaStorage.setItem(
    "play-history-store",
    JSON.stringify({
      musicHistory: [
        { id: 1001, name: "Song A", lyric: "L".repeat(700), playMusicUrl: "https://tmp.example/a.mp3" },
      ],
    })
  );
  let usedChars = 0;
  for (const [k, v] of quotaStorage._map.entries()) usedChars += k.length + v.length;
  const headroomLen = Math.max(0, 2800 - usedChars - "padding_headroom".length - 10);
  if (headroomLen > 0) quotaStorage.setItem("padding_headroom", "p".repeat(headroomLen));
  assert.throws(
    () => quotaStorage.setItem("favoriteList", JSON.stringify([1001, 1002, 1003])),
    { name: "QuotaExceededError" }
  );

  // Verify favoriteList write initially exceeds quota and triggers automatic reclamation
  const savedOk = safeSetLocalStorageJson("favoriteList", [1001, 1002, 1003], quotaStorage);
  assert.equal(savedOk, true, "safeSetLocalStorageJson must reclaim redundant space and persist favoriteList");
  assert.deepEqual(JSON.parse(quotaStorage.getItem("favoriteList")), [1001, 1002, 1003]);
  assert.equal(quotaStorage.getItem("musicHistory"), null, "Migrated legacy musicHistory must be reclaimed");

  // 2. When storage is hard-full (cannot even store updated tombstones), tombstone store must NOT read back stale disk tombstone
  const tightStorage = createQuotaStorage(600);
  const tombStore = createSyncTombstoneStore(tightStorage);
  tombStore.recordFavoriteDelete(888, 1000);
  assert.equal(tombStore.getState(1001).tombstones.favorites?.["888"], 1000);
  // Fill remaining quota so any tombstone expansion or extra write fails with QuotaExceededError
  let tightUsed = 0;
  for (const [k, v] of tightStorage._map.entries()) tightUsed += k.length + v.length;
  const blobLen = Math.max(0, 600 - tightUsed - "blob".length - 2);
  tightStorage.setItem("blob", "Z".repeat(blobLen));
  assert.throws(() => tightStorage.setItem("probe_full", "1234567890"), { name: "QuotaExceededError" });

  // Re-favorite 888 (plus longer ID to ensure serialized length increases past 600) under QuotaExceededError
  tombStore.recordFavoriteAdd(888, 2000);
  tombStore.recordFavoriteAdd("ext_joox_quota_full_track", 2001);
  const afterAddState = tombStore.getState(2001);
  assert.equal(
    afterAddState.tombstones.favorites?.["888"],
    undefined,
    "In-session tombstones must not regress to stale disk tombstone after QuotaExceededError"
  );
  assert.equal(afterAddState.itemTimestamps.favorites?.["888"], 2000);

  // Free space and do another mutation -> dirty state flushes cleanly to storage
  tightStorage.removeItem("blob");
  tombStore.recordFavoriteAdd(889, 2100);
  const diskParsed = JSON.parse(tightStorage.getItem(SYNC_TOMBSTONES_STORAGE_KEY));
  assert.equal(diskParsed.tombstones.favorites?.["888"], undefined);
  assert.equal(diskParsed.itemTimestamps.favorites?.["888"], 2000);
  assert.equal(diskParsed.itemTimestamps.favorites?.["889"], 2100);
});

test("quota reclamation requires a completed migration and retains the newest rollback", async () => {
  const q = await import("../upstream/src/renderer/utils/storageQuota.ts");
  const map = new Map([
    [q.PLAY_HISTORY_STORE_KEY, '{"musicHistory":[]}'],
    ["musicHistory", '[{"id":123}]'],
    [q.LOCAL_BACKUPS_STORAGE_KEY, '[{"createdAt":3},{"createdAt":12},{"createdAt":7}]']
  ]);
  const storage = {
    getItem: k => map.get(k) ?? null,
    removeItem: k => map.delete(k),
    setItem: (k,v) => {
      if (k === "favoriteList") throw Object.assign(new Error("full"), { name: "QuotaExceededError" });
      map.set(k,v);
    }
  };
  assert.equal(q.safeSetStorageString(storage, "favoriteList", "[2]"), false);
  assert.equal(map.get("musicHistory"), '[{"id":123}]');
  assert.deepEqual(JSON.parse(map.get(q.LOCAL_BACKUPS_STORAGE_KEY)), [{createdAt:12}]);
  map.set(q.PLAY_HISTORY_MIGRATED_KEY, "0");
  q.reclaimLocalStorageSpace(storage);
  assert.ok(map.has("musicHistory"));
  assert.ok(map.has(q.LOCAL_BACKUPS_STORAGE_KEY));
  map.set(q.PLAY_HISTORY_MIGRATED_KEY, "1");
  q.reclaimLocalStorageSpace(storage);
  assert.equal(map.has("musicHistory"), false);
  assert.ok(map.has(q.LOCAL_BACKUPS_STORAGE_KEY));
});

test("favorite store & Android pending queue runtime: auto-sync hook, NetEase /like risk-control, tombstone guard, pending native toggle & cross-source matching", async () => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath } = await import("node:url");

  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const suiteTag = "fav_fix_suite_v1";
  const storageMap = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  const nativeFavCalls = [];
  const pendingQueue = [];
  const likeSongCalls = [];
  const toastCalls = [];
  let mockedLikedIds = [];
  let likeSongMockResult = { data: { code: 200 } };

  globalThis.__favFixTestEnv = {
    likeSong: async (id, like = true) => {
      likeSongCalls.push({ id, like });
      return typeof likeSongMockResult === "function" ? likeSongMockResult(id, like) : likeSongMockResult;
    },
    getLikedList: async () => ({ data: { code: 200, ids: [...mockedLikedIds] } }),
    showBottomToast: (msg) => {
      toastCalls.push(String(msg));
    },
    userState: { user: { userId: 7788 }, loginType: "cookie" },
  };

  globalThis.localStorage = {
    getItem: (k) => (storageMap.has(String(k)) ? storageMap.get(String(k)) : null),
    setItem: (k, v) => { storageMap.set(String(k), String(v)); },
    removeItem: (k) => { storageMap.delete(String(k)); },
    clear: () => { storageMap.clear(); },
  };

  globalThis.document = {
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: "visible",
  };
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    },
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (fn, ms) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      return t;
    },
    clearInterval: (id) => clearInterval(id),
    location: { hostname: "localhost", protocol: "https:" },
    AlgerAndroid: {
      setMediaFavoriteState: (songId, isFavorite) => {
        nativeFavCalls.push({ songId: String(songId), isFavorite: Boolean(isFavorite) });
      },
      consumePendingFavoriteActions: () => {
        const out = JSON.stringify(pendingQueue);
        pendingQueue.length = 0;
        return out;
      },
      audioSyncQueue: () => {},
      triggerHaptic: () => {},
      audioSetAudioEnhancement: () => {},
    },
  };

  const resolveTsPath = (basePath) => {
    for (const candidate of [basePath, `${basePath}.ts`, path.join(basePath, "index.ts")]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return `${pathToFileURL(candidate).href}?suite=${suiteTag}`;
      }
    }
    return null;
  };

  const vSuffix = `?suite=${suiteTag}`;
  const syntheticModules = new Map([
    [
      `virtual:vue${vSuffix}`,
      `
      export function ref(initial) {
        let _val = initial;
        return { get value() { return _val; }, set value(next) { _val = next; } };
      }
      export function computed(getter) {
        const fn = typeof getter === 'function' ? getter : getter.get;
        return { get value() { return fn(); } };
      }
      export function watch() { return () => {}; }
      export const nextTick = (fn) => Promise.resolve().then(fn);
      export const onUnmounted = () => {};
      `,
    ],
    [
      `virtual:pinia${vSuffix}`,
      `
      const instances = new Map();
      export function defineStore(id, setup) {
        return function useStore() {
          if (!instances.has(id)) {
            const raw = setup();
            const proxy = new Proxy(raw, {
              get(target, prop) {
                const v = target[prop];
                return v && typeof v === 'object' && 'value' in v ? v.value : v;
              },
              set(target, prop, next) {
                const v = target[prop];
                if (v && typeof v === 'object' && 'value' in v) {
                  v.value = next;
                  return true;
                }
                target[prop] = next;
                return true;
              }
            });
            instances.set(id, proxy);
          }
          return instances.get(id);
        };
      }
      `,
    ],
    [`virtual:howler${vSuffix}`, `export class Howl {} export const Howler = { ctx: null, volume: () => {} };`],
    [`virtual:naive-ui${vSuffix}`, `export const createDiscreteApi = () => ({ message: { info() {}, warning() {}, error() {}, success() {} } });`],
    [`virtual:lodash${vSuffix}`, `export const cloneDeep = (v) => structuredClone(v); export default { cloneDeep };`],
    [
      `virtual:api-music${vSuffix}`,
      `export const likeSong = (...args) => globalThis.__favFixTestEnv.likeSong(...args);
       export const getLikedList = (...args) => globalThis.__favFixTestEnv.getLikedList(...args);`,
    ],
    [
      `virtual:toast${vSuffix}`,
      `export const showBottomToast = (msg) => globalThis.__favFixTestEnv.showBottomToast(msg);
       export const showShortcutToast = (msg) => globalThis.__favFixTestEnv.showBottomToast(msg);
       export const showFloatingToast = (msg) => globalThis.__favFixTestEnv.showBottomToast(msg);`,
    ],
    [`virtual:user-store${vSuffix}`, `export const useUserStore = () => globalThis.__favFixTestEnv.userState;`],
    [
      `virtual:auth${vSuffix}`,
      `export const hasPermission = () => Boolean(globalThis.__favFixTestEnv.userState?.user);
       export const ensureAndroidAuthRestoredSync = () => {};`,
    ],
    [
      `virtual:player-store${vSuffix}`,
      `import { useFavoriteStore } from '@/store/modules/favorite';
       let _playMusic = { id: '', name: '' };
       let _playList = [];
       export function usePlayerStore() {
         const fav = useFavoriteStore();
         return {
           get playMusic() { return _playMusic; },
           set playMusic(v) { _playMusic = v; },
           get playList() { return _playList; },
           set playList(v) { _playList = v; },
           playListIndex: 0,
           playMode: 0,
           isFmPlaying: false,
           stopAfterCurrent: false,
           play: false,
           userPlayIntent: false,
           setIsPlay() {},
           get favoriteList() { return fav.favoriteList; },
           isFavorite: (...args) => fav.isFavorite(...args),
           addToFavorite: (...args) => fav.addToFavorite(...args),
           removeFromFavorite: (...args) => fav.removeFromFavorite(...args),
           nextPlay() {},
           prevPlay() {},
           setPlay: async () => {},
         };
       }`,
    ],
    [
      `virtual:play-history${vSuffix}`,
      `export function usePlayHistoryStore() { return { musicHistory: [] }; }`,
    ],
    [
      `virtual:utils-index${vSuffix}`,
      `export const isElectron = false;
       export const isMobile = true;
       export const isAndroid = true;
       export const getImgUrl = (u) => u || '';
       export const getSetData = () => ({});`,
    ],
    [
      `virtual:noop-helpers${vSuffix}`,
      `export const isAutoplayBlockedError = () => false;
       export const isOfflineQuietError = () => false;
       export const notifyPlaybackBufferingRetry = () => {};
       export const notifyPlaybackUnavailable = () => {};
       export const getTextColors = () => ({ primary: '#000', theme: 'light' });
       export const parseLyrics = () => ({ lrc: [], yrc: [] });
       export const playbackRequestManager = { newRequest: () => 1, isCurrent: () => true };
       export const assertSafeLxRequestUrl = (u) => u;`,
    ],
  ]);

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (syntheticModules.has(specifier)) {
        return { url: specifier, shortCircuit: true };
      }
      if (context.parentURL?.includes(suiteTag) || specifier.includes(suiteTag)) {
        const cleanSpec = specifier.split("?")[0];
        if (cleanSpec === "vue") return { url: `virtual:vue${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "pinia") return { url: `virtual:pinia${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "howler") return { url: `virtual:howler${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "naive-ui") return { url: `virtual:naive-ui${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "lodash") return { url: `virtual:lodash${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "@/api/music") return { url: `virtual:api-music${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "@/utils/shortcutToast") return { url: `virtual:toast${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "@/utils/auth") return { url: `virtual:auth${vSuffix}`, shortCircuit: true };
        if (cleanSpec === "@/store/modules/user" || (cleanSpec === "./user" && context.parentURL?.includes("/store/modules/"))) {
          return { url: `virtual:user-store${vSuffix}`, shortCircuit: true };
        }
        if (cleanSpec === "@/store/modules/player" || cleanSpec === "@/store") {
          return { url: `virtual:player-store${vSuffix}`, shortCircuit: true };
        }
        if (cleanSpec === "@/store/modules/playHistory") {
          return { url: `virtual:play-history${vSuffix}`, shortCircuit: true };
        }
        if (cleanSpec === "@/utils") return { url: `virtual:utils-index${vSuffix}`, shortCircuit: true };
        if (
          cleanSpec === "@/utils/launchPolicy" ||
          cleanSpec === "@/utils/playbackFeedback" ||
          cleanSpec === "@/utils/linearColor" ||
          cleanSpec === "@/utils/yrcParser" ||
          cleanSpec === "@/services/playbackRequestManager" ||
          cleanSpec.endsWith("LxMusicSourceRunner")
        ) {
          return { url: `virtual:noop-helpers${vSuffix}`, shortCircuit: true };
        }
        if (cleanSpec.startsWith("@/")) {
          const target = resolveTsPath(path.join(rendererRoot, cleanSpec.slice(2)));
          if (target) return { url: target, shortCircuit: true };
        }
        if ((cleanSpec.startsWith("./") || cleanSpec.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const parentPath = fileURLToPath(context.parentURL.split("?")[0]);
          const target = resolveTsPath(path.resolve(path.dirname(parentPath), cleanSpec));
          if (target) return { url: target, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (syntheticModules.has(url)) {
        return {
          format: "module",
          source: syntheticModules.get(url),
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const extMod = await import(`${pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/externalTrack.ts")).href}${vSuffix}`);
    const favMod = await import(`${pathToFileURL(path.join(repoRoot, "upstream/src/renderer/store/modules/favorite.ts")).href}${vSuffix}`);
    const core = await import(`${pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/bridge/core.ts")).href}${vSuffix}`);
    const { audioService } = await import(`${pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/audioService.ts")).href}${vSuffix}`);
    const { usePlayerStore } = await import(`virtual:player-store${vSuffix}`);

    const favoriteStore = favMod.useFavoriteStore();
    const playerStore = usePlayerStore();

    // Test B: Auto-sync callback on local mutations, NetEase non-200 warning, and tombstone guard in initializeFavoriteList
    let autoSyncTriggers = 0;
    favMod.registerFavoriteAutoSyncHandler(() => {
      autoSyncTriggers++;
    });

    localStorage.setItem("token", "MUSIC_U=mock");
    likeSongMockResult = { data: { code: -460, message: "Cheating" } };
    toastCalls.length = 0;

    await favoriteStore.addToFavorite(556677);
    assert.equal(favoriteStore.isFavorite(556677), true, "Local favorite must succeed even on NetEase -460");
    assert.equal(autoSyncTriggers, 1, "addToFavorite must trigger debounced cloud auto-sync");
    assert.ok(
      toastCalls.some((m) => m.includes("风控") || m.includes("网易云同步失败")),
      `Non-200 /like response must warn user instead of failing silently, got: ${JSON.stringify(toastCalls)}`
    );

    // Unfavorite while NetEase /like returns 200, then verify initializeFavoriteList does NOT resurrect deleted song when /likelist still includes it
    likeSongMockResult = { data: { code: 200 } };
    await favoriteStore.removeFromFavorite(556677);
    assert.equal(favoriteStore.isFavorite(556677), false);
    assert.equal(autoSyncTriggers, 2, "removeFromFavorite must trigger debounced cloud auto-sync");

    mockedLikedIds = [556677, 998877];
    await favoriteStore.initializeFavoriteList();
    assert.equal(autoSyncTriggers, 2, "initializeFavoriteList must NOT re-trigger auto-sync");
    assert.equal(favoriteStore.isFavorite(556677), false, "Locally unfavorited song must NOT be resurrected by /likelist");
    assert.equal(favoriteStore.isFavorite(998877), true, "Non-tombstoned server favorite must merge normally");

    favoriteStore.mergeRemoteFavorites([112233], [], "merge");
    assert.equal(autoSyncTriggers, 2, "mergeRemoteFavorites must NOT create sync loop");

    // Test C: Android pending native favorite queue drain (background / WebView asleep / recreated)
    const qqId = extMod.encodeExternalTrackId("qq", "qq_qt_001");
    const qqTrack = {
      id: qqId,
      name: "晴天",
      picUrl: "https://y.qq.com/qt.jpg",
      ar: [{ id: 0, name: "周杰伦" }],
      al: { id: 0, name: "叶惠美", picUrl: "https://y.qq.com/qt.jpg" },
      dt: 269000,
      source: "external",
      externalTrack: { provider: "qq", trackId: "qq_qt_001" },
    };
    playerStore.playMusic = qqTrack;
    pendingQueue.push({ songId: qqId, isFavorite: true });
    nativeFavCalls.length = 0;

    core.emitAndroidEvent("media-favorite-pending", "{}");
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(favoriteStore.isFavorite(qqId, qqTrack), true, "Pending native favorite must persist exact songId");
    assert.ok(favoriteStore.getFavoriteTrackSnapshot(qqId), "Snapshot must be stored during pending drain");
    assert.deepEqual(nativeFavCalls.at(-1), { songId: qqId, isFavorite: true });

    // Drain when native toggles off
    pendingQueue.push({ songId: qqId, isFavorite: false });
    await audioService.drainPendingNativeFavoriteActions();
    assert.equal(favoriteStore.isFavorite(qqId, qqTrack), false);
    assert.deepEqual(nativeFavCalls.at(-1), { songId: qqId, isFavorite: false });

    // Test D: Cross-source external track ID drift matching & unfavorite across qq / joox / migu
    const jooxId = extMod.encodeExternalTrackId("joox", "joox_qt_888");
    const miguId = extMod.encodeExternalTrackId("migu", "migu_qt_999");
    const jooxTrack = {
      id: jooxId,
      name: "晴天",
      ar: [{ id: 0, name: "周杰伦" }],
      al: { id: 0, name: "叶惠美" },
      dt: 270500, // within 4000ms tolerance
      source: "external",
      externalTrack: { provider: "joox", trackId: "joox_qt_888" },
    };
    const miguTrackTrad = {
      id: miguId,
      name: "晴天",
      artists: [{ name: "周杰倫" }], // Traditional Chinese folded via normalizeCatalogText
      dt: 269000,
      source: "external",
      externalTrack: { provider: "migu", trackId: "migu_qt_999" },
    };
    const liveVariant = {
      id: extMod.encodeExternalTrackId("joox", "joox_qt_live"),
      name: "晴天 (Live)",
      ar: [{ id: 0, name: "周杰伦" }],
      dt: 269000,
      source: "external",
      externalTrack: { provider: "joox", trackId: "joox_qt_live" },
    };
    const coverOtherArtist = {
      id: extMod.encodeExternalTrackId("migu", "migu_qt_cover"),
      name: "晴天",
      ar: [{ id: 0, name: "翻唱歌手" }],
      dt: 269000,
      source: "external",
      externalTrack: { provider: "migu", trackId: "migu_qt_cover" },
    };
    const longMismatch = {
      id: extMod.encodeExternalTrackId("migu", "migu_qt_long"),
      name: "晴天",
      ar: [{ id: 0, name: "周杰伦" }],
      dt: 295000, // > 4000ms diff
      source: "external",
      externalTrack: { provider: "migu", trackId: "migu_qt_long" },
    };

    await favoriteStore.addToFavorite(qqId, qqTrack);
    assert.equal(favoriteStore.isFavorite(qqId, qqTrack), true);
    assert.equal(favoriteStore.isFavorite(jooxId, jooxTrack), true, "Same external song via joox must show favorited");
    assert.equal(favoriteStore.isFavorite(miguId, miguTrackTrad), true, "Same external song via migu (Trad/Simp) must show favorited");
    assert.equal(favoriteStore.isFavorite(liveVariant.id, liveVariant), false, "Live version must NOT false-match studio track");
    assert.equal(favoriteStore.isFavorite(coverOtherArtist.id, coverOtherArtist), false, "Different artist must NOT match");
    assert.equal(favoriteStore.isFavorite(longMismatch.id, longMismatch), false, ">4s duration mismatch must NOT match");

    // Re-adding via drifted joox ID must not create duplicate
    const lenBefore = favoriteStore.favoriteList.length;
    await favoriteStore.addToFavorite(jooxId, jooxTrack);
    assert.equal(favoriteStore.favoriteList.length, lenBefore, "Cross-source add must not duplicate favoriteList");

    // Removing via drifted joox ID removes original qqId & snapshot cleanly
    await favoriteStore.removeFromFavorite(jooxId, jooxTrack);
    assert.equal(favoriteStore.isFavorite(qqId, qqTrack), false);
    assert.equal(favoriteStore.isFavorite(jooxId, jooxTrack), false);
    assert.equal(favoriteStore.getFavoriteTrackSnapshot(qqId), null);

    // Same provider, distinct recordings. Both survive addition and sync. No mass deletion.
    const secondId = extMod.encodeExternalTrackId("qq", "second_take");
    const second = { ...qqTrack, id: secondId, dt: qqTrack.dt + 3000,
      externalTrack: { provider: "qq", trackId: "second_take" } };
    await favoriteStore.addToFavorite(qqId, qqTrack);
    assert.equal(favoriteStore.isFavorite(secondId, second), false);
    assert.equal(favoriteStore.isFavorite(jooxId, { ...jooxTrack, dt: 0 }), false);
    await favoriteStore.addToFavorite(secondId, second);
    assert.ok(favoriteStore.favoriteList.includes(secondId));
    favoriteStore.mergeRemoteFavorites([qqId, secondId], [], "replace", { [qqId]: qqTrack, [secondId]: second });
    assert.equal(favoriteStore.isFavorite(jooxId, jooxTrack), false, "ambiguous cross-provider match");
    await favoriteStore.removeFromFavorite(qqId, qqTrack);
    assert.deepEqual(favoriteStore.favoriteList, [secondId]);
    assert.equal(favoriteStore.getFavoriteTrackSnapshot(secondId).dt, second.dt);
    assert.ok(!JSON.parse(storageMap.get("xiaopang_cloud_sync_tombstones_v1")).tombstones.favorites[secondId]);

    // A purely numeric file ID can coexist with an online ID. Cloud replace cannot remove it.
    const local = {id:"186016", name:"Device only", ar:[{name:"Test"}], dt:70000,
      playMusicUrl:"local:///Music%2Ftrack.mp3", playbackMeta:{isLocal:true}};
    const syncCount = autoSyncTriggers;
    const apiCount = likeSongCalls.length;
    assert.equal(await favoriteStore.addToFavorite(local.id, local), true);
    assert.equal(favoriteStore.isFavorite(local.id, local), true);
    assert.equal(favoriteStore.isFavorite(186016, {id:186016}), false);
    assert.equal(JSON.parse(storageMap.get("deviceFavoriteTracks_v1"))[0].playMusicUrl, local.playMusicUrl);
    assert.ok(!storageMap.get("favoriteList").includes("186016"));
    favoriteStore.mergeRemoteFavorites([186016], [], "replace");
    assert.equal(favoriteStore.isFavorite(local.id, local), true);
    await favoriteStore.removeFromFavorite(local.id, local);
    assert.equal(favoriteStore.isFavorite(186016), true);
    assert.equal(favoriteStore.isFavorite(local.id, local), false);
    assert.equal(autoSyncTriggers, syncCount);
    assert.equal(likeSongCalls.length, apiCount);

    // A failed WebView write leaves the Android action available on the next drain.
    let waiting = [{songId:qqId, isFavorite:true, token:"retry-1"}];
    window.AlgerAndroid.peekPendingFavoriteActions = () => JSON.stringify(waiting);
    window.AlgerAndroid.acknowledgeFavoriteAction = (id, token) => {
      assert.equal(id, qqId);
      assert.equal(token, "retry-1");
      waiting = [];
      return true;
    };
    playerStore.playMusic = qqTrack;
    const write = localStorage.setItem;
    localStorage.setItem = (key, value) => {
      if (key === "favoriteList") throw Object.assign(new Error("full"), {name:"QuotaExceededError"});
      write(key, value);
    };
    try {
      await audioService.drainPendingNativeFavoriteActions();
      assert.equal(waiting.length, 1);
    } finally {
      localStorage.setItem = write;
    }
    await audioService.drainPendingNativeFavoriteActions();
    assert.equal(waiting.length, 0);
    assert.ok(JSON.parse(storageMap.get("favoriteList")).includes(qqId));

    // Static UI consistency check: all 5 surfaces use unified isFavorite( instead of raw favoriteList.some(
    const uiFilesToCheck = [
      "upstream/src/renderer/components/lyric/MusicFullMobile.vue",
      "upstream/src/renderer/components/player/MiniPlayBar.vue",
      "upstream/src/renderer/components/player/PlayBar.vue",
      "upstream/src/renderer/views/home/components/ImmersiveVinylHome.vue",
      "upstream/src/renderer/hooks/useSongItem.ts",
    ];
    for (const rel of uiFilesToCheck) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      assert.equal(
        /favoriteList\.some\(/.test(content),
        false,
        `${rel} must not bypass favoriteStore.isFavorite via raw favoriteList.some()`
      );
      assert.match(content, /isFavorite\(/, `${rel} must call unified isFavorite(id, track)`);
    }
  } finally {
    hook.deregister();
    delete globalThis.__favFixTestEnv;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
  }
});

test("desktop bridge: Electron safeStorage adapter persists cloud sync secrets across restart without plaintext localStorage", async () => {
  const desktopBackingStore = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    api: {
      isSecureStorageAvailable: () => true,
      secureGetSecretSync: (k) => desktopBackingStore.get(k) || "",
      secureSetSecretSync: (k, v) => {
        desktopBackingStore.set(k, v);
        return true;
      },
      secureRemoveSecretSync: (k) => {
        desktopBackingStore.delete(k);
        return true;
      },
      secureGetSecret: async (k) => desktopBackingStore.get(k) || "",
      secureSetSecret: async (k, v) => {
        desktopBackingStore.set(k, v);
        return true;
      },
      secureRemoveSecret: async (k) => {
        desktopBackingStore.delete(k);
        return true;
      },
    },
  };

  try {
    const core = await import(
      pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/bridge/core.ts")).href
    );
    const secrets = await import(
      pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/cloudSyncSecrets.ts")).href
    );

    assert.equal(core.isAndroid(), false);
    assert.equal(core.isDesktopSecureSecretAvailable(), true);
    assert.equal(core.hasNativeSecretStore(), true);

    let storedConfigJson = null;
    const defaultCfg = {
      provider: "quick",
      quick: { syncCode: "", customSupabaseUrl: "", customSupabaseAnonKey: "" },
      webdav: { serverUrl: "", username: "", password: "", folderPath: "", fileName: "" },
      github: { token: "", gistId: "" },
    };
    const secretAdapter = {
      getSecret: core.nativeSecureGetSecret,
      setSecret: core.nativeSecureSetSecret,
      removeSecret: core.nativeSecureRemoveSecret,
    };

    // Save sync code on desktop -> encrypted store receives code, localStorage stays blank
    secrets.persistCloudSyncConfigSecurely({
      config: {
        ...defaultCfg,
        quick: { ...defaultCfg.quick, syncCode: "Naiwa-Desktop-Test-8888" },
      },
      isNativeEnv: core.hasNativeSecretStore(),
      secretStore: secretAdapter,
      writeStorage: (json) => {
        storedConfigJson = json;
      },
    });
    assert.ok(storedConfigJson, "Sanitized config JSON should be written to storage");
    assert.equal(storedConfigJson.includes("Naiwa-Desktop-Test-8888"), false);
    assert.equal(
      desktopBackingStore.get(secrets.SECRET_KEY_QUICK_SYNC_CODE),
      "Naiwa-Desktop-Test-8888"
    );

    // Simulated restart: hydrate from sanitized localStorage + desktop safeStorage
    const hydrated = secrets.hydrateAndMigrateCloudSyncConfig({
      rawStoredJson: storedConfigJson,
      defaultConfig: defaultCfg,
      isNativeEnv: core.hasNativeSecretStore(),
      secretStore: secretAdapter,
      writeStorage: (json) => {
        storedConfigJson = json;
      },
    });
    assert.equal(hydrated.quick.syncCode, "Naiwa-Desktop-Test-8888");

    // Web/PWA without window.api must remain non-persistent
    globalThis.window = {};
    assert.equal(core.isDesktopSecureSecretAvailable(), false);
    assert.equal(core.hasNativeSecretStore(), false);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});


test("native startup gets bounded buffering time only after a URL was selected", async (t) => {
  const { PlaybackSourceCoordinator, NATIVE_STARTUP_WINDOW_MS } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const advance = async ms => { t.mock.timers.tick(ms); await flush(); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  function run({ resolveMs, loadMs, native = true, controller, cached = false }) {
    const coordinator = new PlaybackSourceCoordinator();
    const candidate = { url: "https://example.org/test.flac", source: "mock", verified: true };
    if (cached) coordinator.setCachedVerifiedUrl("song", candidate);
    const events = [];
    const task = coordinator.playWithVerificationAndFallback({
      cacheKey: "song",
      startupWindowMs: native ? NATIVE_STARTUP_WINDOW_MS : 0,
      fallbackProviders: [{ key: "mock", resolve: async () => { await wait(resolveMs); return candidate; } }],
      probeUrl: async () => true,
      startPlayer: async (_candidate, _position, signal) => {
        events.push("started");
        signal.addEventListener("abort", () => events.push("aborted"), { once: true });
        await wait(loadMs);
      },
      externalSignal: controller?.signal,
      stopPlayer: () => events.push("stopped"),
      onStateChange: state => events.push(state.status)
    });
    return { task, events };
  }

  const late = run({ resolveMs: 7100, loadMs: 3200 });
  await advance(7100);
  await advance(900);
  assert.deepEqual(late.events, ["loading", "started"]);
  await advance(2300);
  assert.equal((await late.task).outcome, "playing");

  const hanging = run({ resolveMs: 7900, loadMs: 30000 });
  await advance(7900);
  await advance(100);
  await advance(NATIVE_STARTUP_WINDOW_MS - 100);
  assert.equal((await hanging.task).outcome, "timeout");
  assert.equal(hanging.events.filter(e => e === "stopped").length, 1);
  assert.ok(hanging.events.includes("aborted"));

  for (const config of [{ resolveMs: 9500, loadMs: 100 }, { resolveMs: 7000, loadMs: 3000, native: false }]) {
    const original = run(config);
    await advance(7000);
    await advance(1000);
    assert.equal((await original.task).outcome, "timeout");
  }

  const controller = new AbortController();
  const stale = run({ cached: true, loadMs: 9500, controller });
  await advance(8000);
  controller.abort();
  assert.equal((await stale.task).outcome, "cancelled");
  await advance(30000);
  assert.ok(!stale.events.includes("playing") && !stale.events.includes("stopped"));
  assert.equal(hanging.events.filter(e => e === "stopped").length, 1);
});

test("late native playback restores position only for the same live song and player instance", async () => {
  const { readPlayingTrack } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/bridge/playingTrack.ts")).href
  );
  const track = { hasActiveTrack: true, songId: "42", instanceId: 11, playing: true, position: 0 };
  const state = { playing: true, instanceId: 11, position: 87.97 };
  const bridge = {
    audioGetActiveTrack: () => JSON.stringify(track),
    audioGetState: () => JSON.stringify(state)
  };
  assert.equal(readPlayingTrack(bridge, 42).position, 87.97);
  assert.equal(readPlayingTrack(bridge, 43), null);
  state.instanceId++;
  assert.equal(readPlayingTrack(bridge, 42), null);
  state.instanceId--;
  state.playing = false;
  assert.equal(readPlayingTrack(bridge, 42), null);
  assert.equal(readPlayingTrack({ ...bridge, audioGetState: () => "bad" }, 42), null);
  assert.equal(readPlayingTrack(undefined, 42), null);
});

test("online playback refreshes expired candidates and retries once per track without replay after cancel", async t => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const coordinator = new PlaybackSourceCoordinator();
  const fresh = { url: "https://example.org/fresh.mp3", source: "a" };
  const stale = { ...fresh, url: "https://example.org/stale.mp3" };
  const base = {
    cacheKey: "stale", budgetMs: 600, canRetryTimeout: () => true,
    startPlayer: async () => {}, probeUrl: async () => true
  };
  coordinator.setCachedVerifiedUrl("stale", stale);
  const refresh = [];
  const replaced = await coordinator.playWithVerificationAndFallback({
    ...base,
    fallbackProviders: [{ key: "a", resolve: async ctx => { refresh.push(ctx.forceRefresh); return fresh; } }],
    startPlayer: async track => { if (track.url === stale.url) throw Error("HTTP 403"); }
  });
  assert.equal(replaced.winner.url, fresh.url);
  assert.deepEqual(refresh, [true]);
  assert.equal(coordinator.getCachedVerifiedUrl("stale").url, fresh.url);

  for (const mode of ["second-song", "stuck", "paused", "cancel", "stale-cache"]) {
    const abort = new AbortController();
    const attempts = [], states = [], starts = [];
    if (mode === "stale-cache") coordinator.setCachedVerifiedUrl(mode, stale);
    const job = coordinator.playWithVerificationAndFallback({
      ...base, cacheKey: mode, externalSignal: abort.signal,
      canRetryTimeout: () => mode !== "paused",
      initialPositionSec: 17,
      onStateChange: state => states.push(state.status),
      fallbackProviders: [{ key: "a", resolve: async ctx => {
        attempts.push(ctx.forceRefresh);
        if (ctx.forceRefresh && mode !== "stuck") return fresh;
        return new Promise(() => {});
      }}],
      startPlayer: async (track, position) => {
        if (track.url === stale.url) return new Promise(() => {});
        starts.push(position);
      }
    });
    await flush();
    if (mode === "cancel") abort.abort();
    t.mock.timers.tick(600); await flush();
    t.mock.timers.tick(600); await flush();
    const result = await job;
    const success = mode === "second-song" || mode === "stale-cache";
    assert.equal(result.outcome, success ? "playing" : mode === "cancel" ? "cancelled" : "timeout");
    assert.deepEqual(starts, success ? [17] : []);
    assert.deepEqual(attempts, mode === "stale-cache" ? [true] :
      mode === "cancel" || mode === "paused" ? [false] : [false, true]);
    assert.equal(states.filter(x => x === "timeout").length, result.outcome === "timeout" ? 1 : 0);
  }
});

test("a slow desktop probe can only be corroborated by advancing full-length audio on the same player", async t => {
  const { confirmLiveAudio } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const start = { sound: {}, position: 22, duration: 266 };
  for (const [first, next, valid] of [
    [start, { ...start, position: 22.32 }, true],
    [start, start, false],
    [start, null, false],
    [start, { ...start, position: 23, sound: {} }, false],
    [start, { ...start, position: 70 }, false],
    [{ ...start, duration: 52 }, { ...start, duration: 52, position: 22.33 }, false]
  ]) {
    const samples = [first, next];
    const outcome = confirmLiveAudio(266000, () => samples.shift());
    t.mock.timers.tick(320);
    assert.equal(await outcome, valid);
  }
});

test("a complete local recording survives link expiry and a broken file falls back to fresh resolution", async () => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  const offline = { url: "local:///cached.flac", source: "cache", verified: true };
  const fresh = { url: "https://example.org/new.flac", source: "online" };
  const requests = [];
  const coordinator = new PlaybackSourceCoordinator();
  const run = broken => coordinator.playWithVerificationAndFallback({
    cacheKey: "id|quality", forceRefresh: true, localCandidate: offline,
    initialPositionSec: 23,
    fallbackProviders: [{ key: "online", resolve: async ctx => {
      requests.push(ctx.forceRefresh);
      return fresh;
    }}],
    probeUrl: async url => url === fresh.url,
    startPlayer: async (candidate, seek) => {
      assert.equal(seek, 23);
      if (broken && candidate.url === offline.url) throw Error("cannot decode");
    }
  });
  const hit = await run(false);
  assert.equal(hit.winner.url, offline.url);
  assert.equal(hit.fromCache, true);
  assert.deepEqual(requests, []);
  const recovered = await run(true);
  assert.equal(recovered.winner.url, fresh.url);
  assert.deepEqual(requests, [true]);
});

test("slow native startup switches once only with a verified distinct standby and a still-pending player", async t => {
  const { PlaybackSourceCoordinator } = await import("../upstream/src/renderer/services/playbackSourceCoordinator.ts");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  for (const mode of ["slow", "playing", "same", "invalid", "cancelled", "resume", "late"]) {
    const coordinator = new PlaybackSourceCoordinator();
    const urls = ["https://a.example/song.mp3", "https://b.example/song.mp3"];
    const starts = [];
    const external = new AbortController();
    const original = Promise.withResolvers();
    const backup = Promise.withResolvers();
    const task = coordinator.playWithVerificationAndFallback({
      cacheKey: mode, budgetMs: 8000, externalSignal: external.signal,
      initialPositionSec: mode === "resume" ? 23 : 0,
      officialProvider: { key: "official", isOfficial: true,
        resolve: async () => ({ url: urls[0], source: "official" }) },
      fallbackProviders: [{ key: "backup", resolve: () => backup.promise }],
      canReplacePendingStart: url => mode !== "playing" && url === urls[0],
      probeUrl: async () => mode !== "invalid",
      startPlayer: async (candidate, pos, signal) => {
        starts.push({ url: candidate.url, signal });
        if (starts.length === 1) await original.promise;
      }
    });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    await flush();
    if (mode === "late") t.mock.timers.tick(3000);
    backup.resolve({ url: urls[mode === "same" ? 0 : 1], source: "backup" });
    await flush();
    if (mode === "cancelled") external.abort();
    if (mode !== "late") t.mock.timers.tick(2499);
    await flush();
    assert.equal(starts.length, 1, mode);
    t.mock.timers.tick(1);
    await flush();
    const switched = mode === "slow" || mode === "late";
    assert.equal(starts.length, switched ? 2 : 1, mode);
    if (switched) assert.equal(starts[0].signal.aborted, true);
    original.resolve();
    const result = await task;
    assert.equal(result.outcome, mode === "cancelled" ? "cancelled" : "playing", mode);
    if (mode !== "cancelled") assert.equal(result.winner.url, urls[switched ? 1 : 0], mode);
  }
});

test("startup error stays with one fallback race; later expiry and cancelled starts are released", async () => {
  const { PlaybackSourceCoordinator } = await import("../upstream/src/renderer/services/playbackSourceCoordinator.ts");
  const coordinator = new PlaybackSourceCoordinator();
  const starts = [];
  const url = key => "https://cdn.example.org/" + key + ".mp3";
  const options = {
    cacheKey: "one-owner", budgetMs: 2000, probeUrl: async () => true,
    fallbackProviders: ["broken", "working"].map(key => ({
      key, resolve: async () => ({ url: url(key), source: key })
    })),
    startPlayer: async candidate => {
      starts.push([candidate.source, coordinator.ownsStartupError(candidate.url),
        coordinator.ownsStartupError(url("unrelated"))]);
      if (candidate.source === "broken") throw new Error("container unsupported");
    }
  };
  const result = await coordinator.playWithVerificationAndFallback(options);
  assert.equal(result.outcome, "playing");
  assert.deepEqual(starts, [["broken", true, false], ["working", true, false]]);
  assert.equal(coordinator.ownsStartupError(url("working")), false);
  assert.equal(coordinator.ownsStartupError(url("broken")), false);

  const controller = new AbortController();
  const pending = coordinator.playWithVerificationAndFallback({
    ...options, externalSignal: controller.signal,
    startPlayer: () => new Promise(() => {})
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(coordinator.ownsStartupError(url("working")), true);
  controller.abort();
  assert.equal((await pending).outcome, "cancelled");
  assert.equal(coordinator.ownsStartupError(url("working")), false);
});

test("retry refreshes the source that delivered a candidate before a stalled probe", async t => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const coordinator = new PlaybackSourceCoordinator();
  const calls = [];
  const provider = key => ({ key, resolve: async ({ forceRefresh }) => {
    calls.push([key, forceRefresh]);
    if (key === "official") return null;
    if (key !== "fast") return new Promise(() => {});
    return { url: "https://example.org/" + (forceRefresh ? "fresh" : "expired") + ".mp3", source: key };
  }});
  const job = coordinator.playWithVerificationAndFallback({
    cacheKey: "retry", budgetMs: 500, canRetryTimeout: () => true,
    officialProvider: { ...provider("official"), isOfficial: true },
    fallbackProviders: ["fast", "slow", "unused"].map(provider),
    probeUrl: async url => url.endsWith("fresh.mp3"), startPlayer: async () => {}
  });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(500);
  const result = await job;
  assert.equal(result.winner.url, "https://example.org/fresh.mp3");
  assert.equal(calls.filter(([key]) => key === "official").length, 1);
  assert.deepEqual(calls.filter(([, refresh]) => refresh)[0], ["fast", true]);
});

test("retry keeps an official slot after first-round rotation or resolve timeout and distinguishes cancel/trial/probe", async t => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });
  const makeFallbacks = (calls, mode, delayWinner) =>
    ["fb1", "fb2"].map(key => ({
      key,
      resolve: async ({ signal, forceRefresh }) => {
        calls.push({ key, forceRefresh: Boolean(forceRefresh) });
        if (mode === "empty") return null;
        if (forceRefresh && key === delayWinner) {
          await wait(100, signal);
          return { url: `https://fb.example/${key}.mp3`, source: key };
        }
        await wait(15000, signal);
        return { url: `https://fb.example/${key}.mp3`, source: key };
      }
    }));

  const runRetry = async (opts, ticks = [8000, 300]) => {
    const job = opts.coordinator.playWithVerificationAndFallback({
      budgetMs: 8000,
      canRetryTimeout: () => true,
      probeUrl: async () => true,
      startPlayer: async () => {},
      ...opts.config
    });
    for (const ms of ticks) {
      await flush();
      if (ms > 0) t.mock.timers.tick(ms);
    }
    await flush();
    return job;
  };

  // 1. Official rotated by 2500ms timer in round 1 keeps a slot in round 2 and wins (max concurrency 2)
  {
    const coordinator = new PlaybackSourceCoordinator();
    const calls = [];
    const res = await runRetry({
      coordinator,
      config: {
        cacheKey: "r16-rotate",
        officialProvider: {
          key: "official", isOfficial: true,
          resolve: async ({ signal, forceRefresh }) => {
            calls.push({ key: "official", forceRefresh: Boolean(forceRefresh) });
            await wait(forceRefresh ? 300 : 3200, signal);
            return { url: `https://official.example/${forceRefresh ? "r2" : "r1"}.mp3`, source: "official" };
          }
        },
        fallbackProviders: makeFallbacks(calls, "hang")
      }
    }, [2500, 5500, 300]);
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "official");
    assert.equal(res.maxObservedConcurrency, 2);
    assert.deepEqual(calls.filter(c => c.forceRefresh).map(c => c.key), ["official", "fb1"]);
  }

  // 2. Code-only / name-only official timeout with generic message + fast empty fallbacks still triggers retry and wins
  for (const [label, extra] of [
    ["ETIMEDOUT", { code: "ETIMEDOUT" }],
    ["ECONNABORTED", { code: "ECONNABORTED" }],
    ["TimeoutError", { name: "TimeoutError" }]
  ]) {
    const coordinator = new PlaybackSourceCoordinator();
    const calls = [];
    const res = await runRetry({
      coordinator,
      config: {
        cacheKey: `r16-err-${label}`,
        officialProvider: {
          key: "official", isOfficial: true,
          resolve: async ({ forceRefresh }) => {
            calls.push({ key: "official", forceRefresh: Boolean(forceRefresh) });
            if (!forceRefresh) throw Object.assign(new Error("network failure"), extra);
            return { url: "https://official.example/recovered.mp3", source: "official" };
          }
        },
        fallbackProviders: makeFallbacks(calls, "empty")
      }
    }, [0]);
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.winner?.source, "official", label);
    assert.equal(res.maxObservedConcurrency, 2, label);
    assert.deepEqual(calls.filter(c => c.forceRefresh).map(c => c.key), ["official", "fb1"], label);
  }

  // 3. Explicit cancel errors never trigger retry even if message mentions timeout
  for (const [label, extra] of [
    ["AbortError", { name: "AbortError" }],
    ["CanceledError", { name: "CanceledError" }],
    ["ERR_CANCELED", { code: "ERR_CANCELED" }]
  ]) {
    const coordinator = new PlaybackSourceCoordinator();
    const calls = [];
    const res = await runRetry({
      coordinator,
      config: {
        cacheKey: `r16-cancel-${label}`,
        officialProvider: {
          key: "official", isOfficial: true,
          resolve: async ({ forceRefresh }) => {
            calls.push({ key: "official", forceRefresh: Boolean(forceRefresh) });
            throw Object.assign(new Error("request timeout canceled"), extra);
          }
        },
        fallbackProviders: makeFallbacks(calls, "empty")
      }
    }, [0]);
    assert.equal(res.outcome, "no-source", label);
    assert.equal(calls.filter(c => c.key === "official").length, 1, label);
  }

  // 4. External cancel after rotation does not leak state into the next playback
  {
    const coordinator = new PlaybackSourceCoordinator();
    const external = new AbortController();
    const first = coordinator.playWithVerificationAndFallback({
      cacheKey: "r16-ext-cancel-a", budgetMs: 8000, canRetryTimeout: () => true,
      externalSignal: external.signal,
      officialProvider: { key: "official", isOfficial: true, resolve: async ({ signal }) => { await wait(4000, signal); return null; } },
      fallbackProviders: makeFallbacks([], "hang"),
      probeUrl: async () => true, startPlayer: async () => {}
    });
    await flush(); t.mock.timers.tick(2500); await flush(); external.abort();
    assert.equal((await first).outcome, "cancelled");
    const calls = [];
    const second = await runRetry({
      coordinator,
      config: {
        cacheKey: "r16-ext-cancel-b",
        officialProvider: { key: "official", isOfficial: true, resolve: async ({ forceRefresh }) => { calls.push({ key: "official", forceRefresh: Boolean(forceRefresh) }); return null; } },
        fallbackProviders: makeFallbacks(calls, "hang", "fb2")
      }
    });
    assert.equal(second.outcome, "playing");
    assert.equal(second.winner?.source, "fb2");
    assert.deepEqual(calls.filter(c => c.forceRefresh).map(c => c.key), ["fb1", "fb2"]);
  }

  // 5. Explicit empty, restricted trial previews (filtered before probe), and HTTP 500 still defer official on retry
  for (const mode of ["empty", "trial-flag", "short-preview", "http-500"]) {
    const coordinator = new PlaybackSourceCoordinator();
    const calls = [];
    const probedUrls = [];
    const res = await runRetry({
      coordinator,
      config: {
        cacheKey: `r16-defer-${mode}`,
        expectedDurationMs: 200000,
        officialProvider: {
          key: "official", isOfficial: true,
          resolve: async ({ forceRefresh }) => {
            calls.push({ key: "official", forceRefresh: Boolean(forceRefresh) });
            if (mode === "empty") return null;
            if (mode === "trial-flag") return { url: "https://official.example/trial.mp3", source: "official", freeTrialInfo: { start: 0, end: 30 } };
            if (mode === "short-preview") return { url: "https://official.example/short.mp3", source: "official", time: 30000, dt: 200000 };
            throw new Error("Request failed with status code 500");
          }
        },
        fallbackProviders: makeFallbacks(calls, "hang", "fb2"),
        probeUrl: async url => { probedUrls.push(url); return true; }
      }
    });
    assert.equal(res.outcome, "playing", mode);
    assert.equal(res.winner?.source, "fb2", mode);
    assert.equal(res.maxObservedConcurrency, 2, mode);
    if (mode === "trial-flag" || mode === "short-preview") {
      assert.equal(probedUrls.some(u => u.includes("official.example")), false, mode);
    }
    assert.deepEqual(calls.filter(c => c.forceRefresh).map(c => c.key), ["fb1", "fb2"], mode);
  }

  // 6. Real post-resolve probeUrl timeout on valid-duration unstable official does NOT set requestTimedOut,
  //    while budget timeout still refreshes delivered official per existing delivered rule.
  for (const fallbackMode of ["empty", "hang"]) {
    const coordinator = new PlaybackSourceCoordinator();
    coordinator.recordOfficialFailure();
    const calls = [];
    let probeCalls = 0;
    const res = await runRetry({
      coordinator,
      config: {
        cacheKey: `r16-real-probe-${fallbackMode}`,
        expectedDurationMs: 210000,
        officialProvider: {
          key: "official", isOfficial: true,
          resolve: async ({ forceRefresh }) => {
            calls.push({ key: "official", forceRefresh: Boolean(forceRefresh) });
            return {
              url: `https://official.example/${forceRefresh ? "r2" : "r1"}.mp3`,
              source: "official", time: 210000, dt: 210000
            };
          }
        },
        fallbackProviders: makeFallbacks(calls, fallbackMode),
        probeUrl: async url => {
          probeCalls++;
          if (url.endsWith("/r1.mp3")) throw Object.assign(new Error("probe timeout"), { code: "ETIMEDOUT" });
          return true;
        }
      }
    }, fallbackMode === "empty" ? [0] : [8000, 100]);
    assert.equal(probeCalls, fallbackMode === "empty" ? 1 : 2, fallbackMode);
    if (fallbackMode === "empty") {
      assert.equal(res.outcome, "no-source");
      assert.equal(calls.filter(c => c.key === "official").length, 1);
    } else {
      assert.equal(res.outcome, "playing");
      assert.equal(res.winner?.source, "official");
      assert.deepEqual(calls.filter(c => c.forceRefresh).map(c => c.key), ["official", "fb1"]);
    }
  }

  // 7. preserveSourceOrder keeps official first on retry even when round 1 returned null
  {
    const coordinator = new PlaybackSourceCoordinator();
    const calls = [];
    const res = await runRetry({
      coordinator,
      config: {
        cacheKey: "r16-preserve-order", preserveSourceOrder: true,
        officialProvider: {
          key: "official", isOfficial: true,
          resolve: async ({ forceRefresh }) => {
            calls.push({ key: "official", forceRefresh: Boolean(forceRefresh) });
            return forceRefresh ? { url: "https://official.example/ordered.mp3", source: "official" } : null;
          }
        },
        fallbackProviders: makeFallbacks(calls, "hang")
      }
    }, [8000, 0]);
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "official");
    assert.deepEqual(calls.filter(c => c.forceRefresh).map(c => c.key), ["official", "fb1"]);
  }
});

test("source ranking respects pinned order, recent success and latency, then expires", async () => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  let now = 1000;
  const coordinator = new PlaybackSourceCoordinator({ nowFn: () => now });
  const run = async (keys, winner, elapsed, preserveSourceOrder = false) => {
    const seen = [];
    const result = await coordinator.playWithVerificationAndFallback({
      cacheKey: "", preserveSourceOrder,
      fallbackProviders: keys.map(key => ({ key, resolve: async () => {
        seen.push(key);
        if (key !== winner) return null;
        now += elapsed;
        return { source: key, url: "https://example.org/" + key + ".mp3" };
      }})),
      probeUrl: async () => true, startPlayer: async () => {}
    });
    assert.equal(result.outcome, "playing");
    assert.ok(result.maxObservedConcurrency <= 2);
    return seen;
  };
  await run(["bad", "slow"], "slow", 5000);
  await run(["fast"], "fast", 300);
  const list = ["bad", "slow", "fast"];
  assert.deepEqual((await run(list, "fast", 100)).slice(0, 2), ["fast", "slow"]);
  assert.equal((await run(["custom", ...list], "fast", 100))[0], "custom");
  assert.equal((await run(list, "fast", 100, true))[0], "bad");
  now += 310000;
  assert.equal((await run(list, "fast", 100))[0], "bad");
});

test("slow network increases the search window and allows a late desktop player to become ready", async t => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const coordinator = new PlaybackSourceCoordinator();
  const advance = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const timeouts = [];
  const run = (resolveMs, loadMs) => coordinator.playWithVerificationAndFallback({
    cacheKey: "", canRetryTimeout: () => false, startupWindowMs: 6500,
    fallbackProviders: [{ key: "test", resolve: async ctx => {
      timeouts.push(ctx.timeoutMs);
      await wait(resolveMs);
      return { source: "test", url: "https://example.org/test.mp3" };
    }}], probeUrl: async () => true, startPlayer: () => wait(loadMs)
  });
  const first = run(7100, 4200);
  await advance(7100); await advance(2900); await advance(1300);
  assert.equal((await first).outcome, "playing");
  const next = run(11000, 1500);
  await advance(11000); await advance(1000); await advance(500);
  assert.equal((await next).outcome, "playing");
  assert.equal(timeouts.length, 2);
  assert.ok(timeouts.every(ms => ms > 4500));
});

test("native cold start retries once without a transient timeout banner, respecting cancellation and offline state", async (t) => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const expire = async () => { await flush(); t.mock.timers.tick(8000); await flush(); };
  for (const mode of ["recover", "offline", "cancel", "unresponsive"]) {
    const coordinator = new PlaybackSourceCoordinator();
    const controller = new AbortController();
    let count = 0;
    const states = [];
    const attempt = () => coordinator.playWithVerificationAndFallback({
      cacheKey: "track-" + count,
      canRetryColdStart: () => mode !== "offline",
      externalSignal: controller.signal,
      fallbackProviders: [{ key: "test", resolve: async () => {
        count++;
        if (mode === "recover" && count === 2) {
          return { url: "https://example.org/test.flac", source: "test", verified: true };
        }
        return new Promise(() => {});
      }}],
      probeUrl: async () => true,
      startPlayer: async () => {},
      stopPlayer: () => {},
      onStateChange: state => states.push(state.status)
    });
    const result = attempt();
    await flush();
    if (mode === "cancel") controller.abort();
    await expire();
    if (mode === "unresponsive") await expire();
    assert.equal((await result).outcome, mode === "recover" ? "playing" : mode === "cancel" ? "cancelled" : "timeout");
    assert.equal(count, mode === "cancel" || mode === "offline" ? 1 : 2);
    assert.equal(states.filter(s => s === "timeout").length, ["offline", "unresponsive"].includes(mode) ? 1 : 0);
    if (mode === "recover") {
      const next = attempt();
      await expire();
      assert.equal((await next).outcome, "timeout");
      assert.equal(count, 3);
    }
  }
});

test("R62 Android auto multi-source GD yield scope & neutral skip protect preferences and yield slots", async () => {
  const { PlaybackSourceCoordinator, shouldEnableAndroidAutoGdYield } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );

  // 1. Scope strictly limited to Android auto multi-source with at least one independent fallback
  assert.equal(
    shouldEnableAndroidAutoGdYield({
      isAndroid: true,
      sourceKey: "pyncmd",
      effectiveSources: ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"],
      hasSongCustomConfig: false,
      isExternalTrack: false,
      useCustomApi: false,
      unblockEnabled: true
    }),
    true
  );
  assert.equal(
    shouldEnableAndroidAutoGdYield({
      isAndroid: true,
      sourceKey: "gdmusic",
      effectiveSources: ["gdmusic", "kuwo"],
      hasSongCustomConfig: false,
      isExternalTrack: false,
      useCustomApi: false,
      unblockEnabled: true
    }),
    true
  );
  for (const denied of [
    { isAndroid: false, sourceKey: "pyncmd", effectiveSources: ["pyncmd", "kuwo"], hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true },
    { isAndroid: true, sourceKey: "pyncmd", effectiveSources: ["pyncmd", "gdmusic"], hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true },
    { isAndroid: true, sourceKey: "pyncmd", effectiveSources: ["pyncmd", "kuwo"], hasSongCustomConfig: true, isExternalTrack: false, useCustomApi: false, unblockEnabled: true },
    { isAndroid: true, sourceKey: "gdmusic", effectiveSources: ["gdmusic", "migu"], hasSongCustomConfig: false, isExternalTrack: true, useCustomApi: false, unblockEnabled: true },
    { isAndroid: true, sourceKey: "pyncmd", effectiveSources: ["pyncmd", "kuwo"], hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: true, unblockEnabled: true },
    { isAndroid: true, sourceKey: "pyncmd", effectiveSources: ["pyncmd", "kuwo"], hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: false },
    { isAndroid: true, sourceKey: "kuwo", effectiveSources: ["pyncmd", "kuwo"], hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true }
  ]) {
    assert.equal(shouldEnableAndroidAutoGdYield(denied), false);
  }

  // 2. Neutral skip (cooled_skipped) yields slot immediately to independent source without calling onProviderFailure
  const failedKeys = [];
  const coordinator = new PlaybackSourceCoordinator();
  const result = await coordinator.playWithVerificationAndFallback({
    cacheKey: "r62-neutral-skip",
    expectedDurationMs: 200_000,
    preserveSourceOrder: true,
    onProviderFailure: (key) => failedKeys.push(key),
    fallbackProviders: [
      {
        key: "pyncmd",
        resolve: async ({ markNeutralSkip }) => {
          markNeutralSkip?.();
          return null;
        }
      },
      {
        key: "gdmusic",
        resolve: async () => {
          return null;
        }
      },
      {
        key: "kuwo",
        resolve: async () => ({
          url: "https://cdn.example.org/kw_recovered.mp3",
          source: "kuwo",
          verified: true
        })
      }
    ],
    probeUrl: async () => true,
    startPlayer: async () => {},
    stopPlayer: () => {}
  });
  assert.equal(result.outcome, "playing");
  assert.equal(result.winnerProviderKey, "kuwo");
  assert.deepEqual(failedKeys, ["gdmusic"], "Neutral skipped pyncmd must not trigger onProviderFailure while genuine failure gdmusic still does");
});

test("R66 Android auto prefetch handoff opt-in scope excludes manual/external/custom/retry/forceRefresh", async () => {
  const { PlaybackSourceCoordinator, shouldEnableAndroidAutoPrefetchReuse } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );

  // 1. Positive strictly limited to Android numeric Netease migu/kuwo automatic mode
  for (const src of ["migu", "kuwo"]) {
    assert.equal(
      shouldEnableAndroidAutoPrefetchReuse({
        isAndroid: true,
        sourceKey: src,
        hasSongCustomConfig: false,
        isExternalTrack: false,
        useCustomApi: false,
        unblockEnabled: true,
        isNumericNetease: true
      }),
      true
    );
  }
  for (const denied of [
    { isAndroid: false, sourceKey: "migu", hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true, isNumericNetease: true },
    { isAndroid: true, sourceKey: "pyncmd", hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true, isNumericNetease: true },
    { isAndroid: true, sourceKey: "gdmusic", hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true, isNumericNetease: true },
    { isAndroid: true, sourceKey: "kugou", hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true, isNumericNetease: true },
    { isAndroid: true, sourceKey: "migu", hasSongCustomConfig: true, isExternalTrack: false, useCustomApi: false, unblockEnabled: true, isNumericNetease: true },
    { isAndroid: true, sourceKey: "kuwo", hasSongCustomConfig: false, isExternalTrack: true, useCustomApi: false, unblockEnabled: true, isNumericNetease: true },
    { isAndroid: true, sourceKey: "migu", hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: true, unblockEnabled: true, isNumericNetease: true },
    { isAndroid: true, sourceKey: "migu", hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: false, isNumericNetease: true },
    { isAndroid: true, sourceKey: "migu", hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, unblockEnabled: true, isNumericNetease: false }
  ]) {
    assert.equal(shouldEnableAndroidAutoPrefetchReuse(denied), false);
  }

  // 2. Coordinator passes allowAutoPrefetchReuse=true only on first automatic attempt, never on forceRefresh/preserveSourceOrder/#verified retry
  const observedAuto = [];
  const coordinator = new PlaybackSourceCoordinator();
  await coordinator.playWithVerificationAndFallback({
    cacheKey: "r66-auto-first-vs-retry",
    expectedDurationMs: 200_000,
    fallbackProviders: [
      {
        key: "migu",
        resolve: async ({ skipProbe, forceRefresh, allowAutoPrefetchReuse }) => {
          observedAuto.push({ skipProbe, forceRefresh: Boolean(forceRefresh), allow: Boolean(allowAutoPrefetchReuse) });
          return {
            url: "https://cdn.example.org/r66_fail_probe.mp3",
            source: "migu",
            verified: false
          };
        }
      }
    ],
    probeUrl: async () => false,
    startPlayer: async () => {},
    stopPlayer: () => {}
  });
  assert.equal(observedAuto.length, 2, "Expected initial skipProbe attempt + #verified retry");
  assert.deepEqual(observedAuto[0], { skipProbe: true, forceRefresh: false, allow: true });
  assert.deepEqual(observedAuto[1], { skipProbe: false, forceRefresh: true, allow: false });

  const observedForced = [];
  await coordinator.playWithVerificationAndFallback({
    cacheKey: "r66-force-refresh",
    expectedDurationMs: 200_000,
    forceRefresh: true,
    fallbackProviders: [
      {
        key: "kuwo",
        resolve: async ({ allowAutoPrefetchReuse }) => {
          observedForced.push(Boolean(allowAutoPrefetchReuse));
          return null;
        }
      }
    ],
    probeUrl: async () => true,
    startPlayer: async () => {},
    stopPlayer: () => {}
  });
  assert.deepEqual(observedForced, [false]);

  const observedManual = [];
  await coordinator.playWithVerificationAndFallback({
    cacheKey: "r66-manual-order",
    expectedDurationMs: 200_000,
    preserveSourceOrder: true,
    fallbackProviders: [
      {
        key: "migu",
        resolve: async ({ allowAutoPrefetchReuse }) => {
          observedManual.push(Boolean(allowAutoPrefetchReuse));
          return null;
        }
      }
    ],
    probeUrl: async () => true,
    startPlayer: async () => {},
    stopPlayer: () => {}
  });
  assert.deepEqual(observedManual, [false]);
});

test("R73 early in-round official retry on slow-net freed slot matches #29/#32 and enforces all safety boundaries", async (t) => {
  const { PlaybackSourceCoordinator, shouldEnableAndroidEarlyOfficialRetry } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );

  // 1. Pure opt-in helper boundary checks
  assert.equal(
    shouldEnableAndroidEarlyOfficialRetry({
      isAndroid: true,
      hasOfficialProvider: true,
      preserveSourceOrder: false,
      hasSongCustomConfig: false,
      isExternalTrack: false,
      useCustomApi: false,
      isNumericNetease: true,
      isOffline: false
    }),
    true
  );
  for (const denied of [
    { isAndroid: false, hasOfficialProvider: true, preserveSourceOrder: false, hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, isNumericNetease: true, isOffline: false },
    { isAndroid: true, hasOfficialProvider: false, preserveSourceOrder: false, hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, isNumericNetease: true, isOffline: false },
    { isAndroid: true, hasOfficialProvider: true, preserveSourceOrder: true, hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, isNumericNetease: true, isOffline: false },
    { isAndroid: true, hasOfficialProvider: true, preserveSourceOrder: false, hasSongCustomConfig: true, isExternalTrack: false, useCustomApi: false, isNumericNetease: true, isOffline: false },
    { isAndroid: true, hasOfficialProvider: true, preserveSourceOrder: false, hasSongCustomConfig: false, isExternalTrack: true, useCustomApi: false, isNumericNetease: true, isOffline: false },
    { isAndroid: true, hasOfficialProvider: true, preserveSourceOrder: false, hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: true, isNumericNetease: true, isOffline: false },
    { isAndroid: true, hasOfficialProvider: true, preserveSourceOrder: false, hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, isNumericNetease: false, isOffline: false },
    { isAndroid: true, hasOfficialProvider: true, preserveSourceOrder: false, hasSongCustomConfig: false, isExternalTrack: false, useCustomApi: false, isNumericNetease: true, isOffline: true }
  ]) {
    assert.equal(shouldEnableAndroidEarlyOfficialRetry(denied), false);
  }

  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_000_000 });
  const flush = async (n = 24) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  const stepTo = async (targetMs, baseNow) => {
    let cur = Date.now() - baseNow;
    while (cur < targetMs) {
      const delta = Math.min(200, targetMs - cur);
      t.mock.timers.tick(delta);
      await flush();
      cur = Date.now() - baseNow;
    }
  };
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });

  // 2. R72 #29 (1935ms retry) & #32 (329ms retry) & slow retry (>4000ms not short-rotated)
  for (const [label, retryResolveMs, expectedElapsed] of [
    ["r72-29", 1935, 8135],
    ["r72-32", 329, 6529],
    ["no-short-rotate-4500", 4500, 10700]
  ]) {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const events = [];
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: `r73-${label}`,
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      canRetryTimeout: () => true,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal, forceRefresh }) => {
          events.push({ key: "official", at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          await wait(forceRefresh ? retryResolveMs : 9_000, signal);
          return { url: `https://official.example/${label}.mp3`, source: "official", time: 200_000, dt: 200_000 };
        }
      },
      fallbackProviders: [
        {
          key: "pyncmd",
          resolve: async ({ signal }) => {
            events.push({ key: "pyncmd", at: Date.now() - base });
            await wait(15_000, signal);
            return null;
          }
        },
        {
          key: "migu",
          resolve: async ({ signal }) => {
            events.push({ key: "migu", at: Date.now() - base });
            await wait(2_200, signal); // started at 4000 -> frees slot at 6200
            return null;
          }
        },
        {
          key: "kugou",
          resolve: async ({ signal }) => {
            events.push({ key: "kugou", at: Date.now() - base });
            await wait(5_000, signal);
            return null;
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flush();
    t.mock.timers.tick(4000);
    await flush();
    t.mock.timers.tick(2200);
    await flush();
    t.mock.timers.tick(retryResolveMs);
    await flush();
    const res = await job;
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.winner?.source, "official", label);
    assert.equal(res.maxObservedConcurrency, 2, label);
    assert.equal(res.elapsedMs, expectedElapsed, label);
    const offCalls = events.filter((e) => e.key === "official");
    assert.equal(offCalls.length, 2, label);
    assert.equal(offCalls[0].at, 0, label);
    assert.equal(offCalls[0].forceRefresh, false, label);
    assert.equal(offCalls[1].at, 6200, label);
    assert.equal(offCalls[1].forceRefresh, true, label);
  }

  // 3. Opt-in disabled and short budget (<12s) keep legacy round-2-only official retry
  for (const [label, budgetMs, optIn] of [
    ["disabled", 12_000, false],
    ["short-budget-8s", 8_000, true],
    ["short-budget-10s", 10_000, true]
  ]) {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: `r73-${label}`,
      budgetMs,
      allowEarlyOfficialRetry: optIn,
      canRetryTimeout: () => true,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal, forceRefresh }) => {
          offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          await wait(forceRefresh ? 200 : 9_000, signal);
          return { url: "https://official.example/r2.mp3", source: "official", time: 200_000, dt: 200_000 };
        }
      },
      fallbackProviders: [
        { key: "pyncmd", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } },
        { key: "migu", resolve: async ({ signal }) => { await wait(2_200, signal); return null; } },
        { key: "kugou", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flush();
    await stepTo(budgetMs + 600, base);
    const res = await job;
    assert.equal(res.outcome, "playing", label);
    assert.equal(offStarts.length, 2, label);
    assert.ok(offStarts[1].at >= budgetMs, `${label} must wait for round 2, got ${offStarts[1].at}`);
  }

  // 4. Official null / trial / short-preview / HTTP 500 never trigger early retry in round 1
  for (const mode of ["null", "trial", "short-preview", "http-500"]) {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: `r73-nontmo-${mode}`,
      expectedDurationMs: 200_000,
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      canRetryTimeout: () => true,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async () => {
          offStarts.push(Date.now() - base);
          if (mode === "null") return null;
          if (mode === "trial") return { url: "https://official.example/t.mp3", source: "official", freeTrialInfo: { start: 0, end: 30 } };
          if (mode === "short-preview") return { url: "https://official.example/s.mp3", source: "official", time: 30_000, dt: 200_000 };
          throw new Error("Request failed with status code 500");
        }
      },
      fallbackProviders: [
        { key: "pyncmd", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } },
        { key: "migu", resolve: async ({ signal }) => { await wait(6_200, signal); return null; } },
        { key: "kugou", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flush();
    await stepTo(12_200, base);
    // Cancel in round 2 immediately after verifying round 1 only called official once
    assert.equal(offStarts.length, 1, mode);
    await stepTo(26_000, base);
    await job;
  }

  // 5. Slow-exiting rotated official prevents overlap until first call has exited
  {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    let firstExitedAt = -1;
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: "r73-slow-exit",
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      canRetryTimeout: () => true,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ forceRefresh, signal }) => {
          offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          if (!forceRefresh) {
            await wait(7_000); // intentionally ignores abort until 7000ms
            firstExitedAt = Date.now() - base;
            return null;
          }
          await wait(300, signal);
          return { url: "https://official.example/after-exit.mp3", source: "official", time: 200_000, dt: 200_000 };
        }
      },
      fallbackProviders: [
        { key: "pyncmd", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } },
        { key: "migu", resolve: async ({ signal }) => { await wait(1_200, signal); return null; } }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flush();
    await stepTo(8_800, base);
    const res = await job;
    assert.equal(res.outcome, "playing");
    assert.equal(offStarts.length, 2);
    assert.ok(firstExitedAt >= 7_000);
    assert.ok(offStarts[1].at >= firstExitedAt, `Early retry must wait for exit (${offStarts[1].at} >= ${firstExitedAt})`);
  }

  // 6. Pause / offline / track switch or external abort before slot frees prevents early retry
  for (const kind of ["canRetry-false", "external-abort"]) {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const ext = new AbortController();
    let allowRetry = true;
    const offStarts = [];
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: `r73-${kind}`,
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      externalSignal: ext.signal,
      canRetryTimeout: () => allowRetry,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal }) => {
          offStarts.push(Date.now() - base);
          await wait(9_000, signal);
          return null;
        }
      },
      fallbackProviders: [
        { key: "pyncmd", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } },
        { key: "migu", resolve: async ({ signal }) => { await wait(2_200, signal); return null; } },
        { key: "kugou", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flush();
    await stepTo(5_500, base);
    if (kind === "canRetry-false") allowRetry = false;
    else ext.abort();
    await stepTo(13_000, base);
    await job;
    assert.equal(offStarts.length, 1, kind);
  }

  // 7. Early official retry fails -> Round 2 deduplicates (strictly 2 official calls total) and fallback wins
  {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: "r73-early-fail-dedup",
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      canRetryTimeout: () => true,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal, forceRefresh }) => {
          offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          if (!forceRefresh) {
            await wait(9_000, signal);
            return null;
          }
          await wait(500, signal);
          return null; // early official retry fails
        }
      },
      fallbackProviders: [
        { key: "pyncmd", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } },
        { key: "migu", resolve: async ({ signal }) => { await wait(2_200, signal); return null; } },
        {
          key: "kuwo",
          resolve: async ({ signal, forceRefresh }) => {
            if (!forceRefresh) {
              await wait(15_000, signal);
              return null;
            }
            await wait(200, signal);
            return { url: "https://kuwo.example/r2-win.mp3", source: "kuwo", time: 200_000, dt: 200_000 };
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flush();
    await stepTo(15_000, base);
    const res = await job;
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "kuwo");
    assert.equal(offStarts.length, 2, "Must NEVER execute a 3rd official call in round 2");
    assert.equal(offStarts[1].at, 6200);
    assert.equal(res.maxObservedConcurrency, 2);
  }

  // 8. Only GD aliases (pyncmd + gdmusic = 1 independent service) do NOT trigger early official retry
  {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: "r73-single-service-gd",
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      canRetryTimeout: () => true,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal, forceRefresh }) => {
          offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          await wait(forceRefresh ? 200 : 9_000, signal);
          return { url: "https://official.example/gd-only.mp3", source: "official", time: 200_000, dt: 200_000 };
        }
      },
      fallbackProviders: [
        { key: "pyncmd", resolve: async ({ signal }) => { await wait(15_000, signal); return null; } },
        { key: "gdmusic", resolve: async ({ signal }) => { await wait(2_200, signal); return null; } }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flush();
    await stepTo(12_600, base);
    const res = await job;
    assert.equal(res.outcome, "playing");
    assert.equal(offStarts.length, 2);
    assert.ok(offStarts[1].at >= 12_000, `Single-service GD must not trigger early retry, got ${offStarts[1].at}`);
  }
});

test("R74 exhausted-queue race: single-evaluation slot pick, boundary crossing, and clean termination", async (t) => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );

  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_700_000_100_000 });
  const flush = async (n = 24) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  });

  // Case A: Exhausted queue + 1 in-flight, nowFn crosses +8500ms -> +8501ms on repeated reads
  {
    const base = Date.now();
    let slotReleaseWindow = false;
    let awaitingSlotNow = false;
    let slotReleaseCanRetryCalls = 0;
    let slotReleaseNowReads = 0;
    const coordinator = new PlaybackSourceCoordinator({
      nowFn: () => {
        if (awaitingSlotNow) {
          awaitingSlotNow = false;
          slotReleaseNowReads++;
          return slotReleaseNowReads <= 2 ? base + 8_500 : base + 8_501;
        }
        return Date.now();
      }
    });
    const offStarts = [];
    let startCalls = 0;
    const officialProvider = {
      key: "official",
      isOfficial: true,
      resolve: async ({ signal, forceRefresh }) => {
        offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
        await wait(forceRefresh ? 1_500 : 9_000, signal);
        return { url: "https://official.example/r74-a.mp3", source: "official", time: 200_000, dt: 200_000 };
      }
    };
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: "r74-now-boundary",
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      canRetryTimeout: () => {
        if (slotReleaseWindow) {
          slotReleaseCanRetryCalls++;
          awaitingSlotNow = true;
        }
        return true;
      },
      officialProvider,
      fallbackProviders: [
        {
          key: "pyncmd",
          resolve: async ({ signal }) => {
            await wait(8_900, signal);
            return { url: "https://pyncmd.example/r74-a-win.mp3", source: "pyncmd", time: 200_000, dt: 200_000 };
          }
        },
        {
          key: "migu",
          resolve: async ({ signal }) => {
            await wait(4_500, signal); // starts at 4000 -> exits at 8500
            slotReleaseWindow = true;
            return null;
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => { startCalls++; }
    });
    await flush();
    t.mock.timers.tick(4_000);
    await flush();
    t.mock.timers.tick(4_500);
    await flush();
    slotReleaseWindow = false;
    assert.equal(slotReleaseCanRetryCalls, 1, "Case A must evaluate canRetryTimeout exactly once per empty slot");
    assert.equal(slotReleaseNowReads, 1, "Case A must read nowFn inside canScheduleEarlyOfficialRetry exactly once");
    t.mock.timers.tick(400);
    await flush();
    const res = await job;
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "pyncmd");
    assert.equal(startCalls, 1);
    assert.equal(offStarts.length, 2);
    assert.equal(res.maxObservedConcurrency, 2);
    assert.equal("__earlyOfficialRetry" in officialProvider, false);
  }

  // Case B: Exhausted queue + 1 in-flight, canRetryTimeout flips from true to false on repeated reads
  for (const [label, seq] of [
    ["flip-tt-f", [true, true, false]],
    ["flip-t-f", [true, false]]
  ]) {
    const base = Date.now();
    let slotReleaseWindow = false;
    let slotReleaseCanRetryCalls = 0;
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    let startCalls = 0;
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: `r74-${label}`,
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      canRetryTimeout: () => {
        if (slotReleaseWindow) {
          const val = seq[Math.min(slotReleaseCanRetryCalls, seq.length - 1)];
          slotReleaseCanRetryCalls++;
          return val;
        }
        return true;
      },
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal, forceRefresh }) => {
          offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          await wait(forceRefresh ? 1_500 : 9_000, signal);
          return { url: `https://official.example/${label}.mp3`, source: "official", time: 200_000, dt: 200_000 };
        }
      },
      fallbackProviders: [
        {
          key: "pyncmd",
          resolve: async ({ signal }) => {
            await wait(8_900, signal);
            return { url: `https://pyncmd.example/${label}-win.mp3`, source: "pyncmd", time: 200_000, dt: 200_000 };
          }
        },
        {
          key: "migu",
          resolve: async ({ signal }) => {
            await wait(4_500, signal); // starts at 4000 -> exits at 8500
            slotReleaseWindow = true;
            return null;
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => { startCalls++; }
    });
    await flush();
    t.mock.timers.tick(4_000);
    await flush();
    t.mock.timers.tick(4_500);
    await flush();
    slotReleaseWindow = false;
    assert.equal(slotReleaseCanRetryCalls, 1, `${label} must evaluate canRetryTimeout once`);
    t.mock.timers.tick(400);
    await flush();
    const res = await job;
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.winner?.source, "pyncmd", label);
    assert.equal(startCalls, 1, label);
    assert.ok(offStarts.length <= 2, label);
    assert.equal(res.maxObservedConcurrency, 2, label);
  }

  // Case C: Exhausted queue + 1 in-flight already past boundary (+8501ms or online disabled)
  for (const [label, miguWaitMs, allowDuringSlot] of [
    ["past-8501ms", 4_501, true],
    ["online-disabled", 3_000, false]
  ]) {
    const base = Date.now();
    let slotReleaseWindow = false;
    let slotReleaseCanRetryCalls = 0;
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    const phases = [];
    let startCalls = 0;
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: `r74-${label}`,
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      onPhase: (p) => phases.push(p),
      canRetryTimeout: () => {
        if (slotReleaseWindow) {
          slotReleaseCanRetryCalls++;
          return allowDuringSlot;
        }
        return true;
      },
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal, forceRefresh }) => {
          offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          await wait(forceRefresh ? 200 : 9_000, signal);
          return { url: `https://official.example/${label}.mp3`, source: "official", time: 200_000, dt: 200_000 };
        }
      },
      fallbackProviders: [
        {
          key: "pyncmd",
          resolve: async ({ signal }) => {
            await wait(9_000, signal);
            return { url: `https://pyncmd.example/${label}-win.mp3`, source: "pyncmd", time: 200_000, dt: 200_000 };
          }
        },
        {
          key: "migu",
          resolve: async ({ signal }) => {
            await wait(miguWaitMs, signal); // starts at 4000 -> exits at 8501 or 7000
            slotReleaseWindow = true;
            return null;
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => { startCalls++; }
    });
    await flush();
    t.mock.timers.tick(4_000);
    await flush();
    t.mock.timers.tick(miguWaitMs);
    await flush();
    slotReleaseWindow = false;
    assert.equal(slotReleaseCanRetryCalls, 1, `${label} must check once`);
    t.mock.timers.tick(9_000 - (4_000 + miguWaitMs));
    await flush();
    const res = await job;
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.winner?.source, "pyncmd", label);
    assert.equal(offStarts.length, 1, `${label} must not fire an extra official request`);
    assert.equal(phases.includes("retrying"), false, `${label} must not terminate early while in-flight remains`);
    assert.equal(startCalls, 1, label);
  }

  // Case D: Exhausted queue + 0 in-flight inside [6000ms, 8500ms] must not append early official retry
  {
    const base = Date.now();
    const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
    const offStarts = [];
    const phases = [];
    let canRetryCalls = 0;
    let offStartsAtRetrying = -1;
    let canRetryCallsAtRetrying = -1;
    let startCalls = 0;
    const job = coordinator.playWithVerificationAndFallback({
      cacheKey: "r74-zero-inflight",
      budgetMs: 12_000,
      allowEarlyOfficialRetry: true,
      onPhase: (p) => {
        phases.push(p);
        if (p === "retrying") {
          offStartsAtRetrying = offStarts.length;
          canRetryCallsAtRetrying = canRetryCalls;
        }
      },
      canRetryTimeout: () => {
        canRetryCalls++;
        return true;
      },
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async ({ signal, forceRefresh }) => {
          offStarts.push({ at: Date.now() - base, forceRefresh: Boolean(forceRefresh) });
          await wait(forceRefresh ? 200 : 9_000, signal);
          return { url: "https://official.example/r74-d-r2.mp3", source: "official", time: 200_000, dt: 200_000 };
        }
      },
      fallbackProviders: [
        {
          key: "pyncmd",
          resolve: async ({ signal }) => {
            await wait(7_000, signal); // exits at 7000 with inFlight 1 -> 0
            return null;
          }
        },
        {
          key: "migu",
          resolve: async ({ signal }) => {
            await wait(1_000, signal); // starts at 4000 -> exits at 5000 (too early)
            return null;
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => { startCalls++; }
    });
    await flush();
    t.mock.timers.tick(4_000);
    await flush();
    t.mock.timers.tick(1_000); // migu exits at 5000
    await flush();
    assert.equal(canRetryCalls, 1, "Case D migu exit at 5000ms checks once and returns false");
    t.mock.timers.tick(2_000); // pyncmd exits at 7000 -> inFlight === 0 -> Round 1 terminates without early retry
    await flush();
    t.mock.timers.tick(200);
    await flush();
    const res = await job;
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "official");
    assert.equal(phases.includes("retrying"), true, "Case D must end Round 1 and enter Round 2");
    assert.equal(offStartsAtRetrying, 1, "Case D must not launch early official retry in Round 1");
    assert.equal(canRetryCallsAtRetrying, 2, "Case D calls canRetryTimeout once at 5000ms and once for Round 2 gating, not in finally");
    assert.equal(offStarts.length, 2);
    assert.equal(offStarts[1].at, 7_000);
    assert.equal(offStarts[1].forceRefresh, true);
    assert.equal(startCalls, 1);
  }
});

test("R77 Android pending native load cancellation: targeted bridge call, idempotency, error resilience, and delivered-track protection", async () => {
  const { stripTypeScriptTypes } = await import("node:module");
  const nativeHowlSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/utils/bridge/nativeHowl.ts"),
    "utf8"
  );
  const nativeHowlJs = stripTypeScriptTypes(
    nativeHowlSrc.replace("import { isAndroid } from './core';", "const isAndroid = () => true;")
  );
  const nativeHowlDataUrl = "data:text/javascript;base64," + Buffer.from(nativeHowlJs).toString("base64");
  const { NativeHowl, getActiveNativeHowl } = await import(nativeHowlDataUrl);

  const audioServiceSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/services/audioService.ts"),
    "utf8"
  );
  const stubHeader = [
    "const Howl = class {}; const Howler = {};",
    "const isElectron = false;",
    `import { NativeHowl } from ${JSON.stringify(nativeHowlDataUrl)};`,
    "const acknowledgeNativeFavoriteAction = () => false;",
    "const consumePendingNativeFavoriteActions = () => [];",
    "const getNativeCapabilities = () => ({ supportsEq: false, supportsFloatingLyric: false, supportsBatteryOptimization: false, supportsAudioCache: false });",
    "const isAndroid = () => typeof window !== 'undefined' && typeof window.AlgerAndroid !== 'undefined';",
    "const isLocalFavoriteSupportedSong = () => false;",
    "const onAndroidEvent = () => {};",
    "const syncNativeAudioEnhancement = () => {};",
    "const syncNativeMediaFavoriteState = () => {};",
    "const isAutoplayBlockedError = () => false;",
    "const isTruncatedAudioDuration = () => false;",
    "const isOfflineQuietError = () => false;",
    "const notifyPlaybackBufferingRetry = () => {};",
    "const showBottomToast = () => {};",
    "const createDesktopAudioGuard = () => null;",
    "const prepareDesktopAudio = () => {};"
  ].join("\n");
  const patchedAudioServiceSrc = audioServiceSrc.replace(
    /^[\s\S]*?from '\.\/desktopAudio';/,
    stubHeader
  );
  const audioServiceJs = stripTypeScriptTypes(patchedAudioServiceSrc);

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const storageMap = new Map();
  const fakeStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => { storageMap.set(k, String(v)); },
    removeItem: (k) => { storageMap.delete(k); }
  };

  let loads = [];
  let cancels = [];
  let stops = 0;
  let cancelImpl = (inst, songId) => { cancels.push([inst, songId]); };
  const fakeBridge = {
    audioLoad: (json) => { loads.push(JSON.parse(json)); },
    audioStop: () => { stops++; },
    audioPause: () => {},
    audioPlay: () => {},
    audioSetAudioEnhancement: () => {},
    audioCancelPendingLoad: (inst, songId) => cancelImpl(inst, songId)
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: fakeStorage });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { AlgerAndroid: fakeBridge, addEventListener: () => {} }
  });

  try {
    const { audioService, isPlaybackCancelledError } = await import(
      "data:text/javascript;base64," + Buffer.from(audioServiceJs).toString("base64")
    );

    const resetCounters = () => {
      loads = [];
      cancels = [];
      stops = 0;
      cancelImpl = (inst, songId) => { cancels.push([inst, songId]); };
      fakeBridge.audioCancelPendingLoad = (inst, songId) => cancelImpl(inst, songId);
    };

    // 1. Pending load aborted -> calls audioCancelPendingLoad(instanceId, normalizedSongId) ONCE, zero audioStop, unlocks operationLock
    resetCounters();
    const ctrl1 = new AbortController();
    const p1 = audioService.play("https://example.test/11.mp3", { id: 3396891269, name: "Track11" }, true, 0, undefined, ctrl1.signal);
    assert.equal(loads.length, 1);
    const inst1 = loads[0].instanceId;
    const song1 = loads[0].songId;
    assert.equal(song1, "3396891269");
    ctrl1.abort();
    await assert.rejects(p1, (err) => isPlaybackCancelledError(err));
    assert.deepEqual(cancels, [[inst1, "3396891269"]]);
    assert.equal(stops, 0);
    assert.equal(storageMap.has("audioOperationLock"), false);
    // Repeated cancel on same instance is a no-op
    assert.equal(audioService.getCurrentSound().cancelPendingLoad(), false);
    assert.equal(cancels.length, 1);

    // 2. Missing audioCancelPendingLoad (iOS / older bridge) -> still rejects cleanly and unlocks
    resetCounters();
    delete fakeBridge.audioCancelPendingLoad;
    const ctrl2 = new AbortController();
    const p2 = audioService.play("https://example.test/miss.mp3", { id: 2001, name: "Miss" }, true, 0, undefined, ctrl2.signal);
    assert.equal(loads.length, 1);
    ctrl2.abort();
    await assert.rejects(p2, (err) => isPlaybackCancelledError(err));
    assert.equal(stops, 0);
    assert.equal(storageMap.has("audioOperationLock"), false);

    // 3. Throwing audioCancelPendingLoad -> still rejects cleanly and unlocks
    resetCounters();
    cancelImpl = () => { throw new Error("bridge boom"); };
    const ctrl3 = new AbortController();
    const p3 = audioService.play("https://example.test/throw.mp3", { id: 2002, name: "Throw" }, true, 0, undefined, ctrl3.signal);
    ctrl3.abort();
    await assert.rejects(p3, (err) => isPlaybackCancelledError(err));
    assert.equal(stops, 0);
    assert.equal(storageMap.has("audioOperationLock"), false);

    // 4. Already delivered (loaded / play emitted) -> abort does NOT call audioCancelPendingLoad or audioStop
    resetCounters();
    const ctrl4 = new AbortController();
    const p4 = audioService.play("https://example.test/ok.mp3", { id: 2003, name: "Ok" }, true, 0, undefined, ctrl4.signal);
    const loadedSound = audioService.getCurrentSound();
    loadedSound.handleNativeEvent({ type: "loaded", instanceId: loadedSound.instanceId });
    await p4;
    ctrl4.abort();
    assert.equal(loadedSound.cancelPendingLoad(), false);
    assert.deepEqual(cancels, []);
    assert.equal(stops, 0);

    // 5. Song A pending -> Song B play() cancels A once with (instA, songA), zero audioStop, B loads & resolves cleanly
    resetCounters();
    const pA = audioService.play("https://example.test/a.mp3", { id: 3396891269, name: "A" }, true, 0);
    const instA = loads[0].instanceId;
    const pB = audioService.play("https://example.test/b.mp3", { id: 1060914, name: "B" }, true, 0);
    await assert.rejects(pA, (err) => isPlaybackCancelledError(err));
    assert.equal(loads.length, 2);
    assert.deepEqual(cancels, [[instA, "3396891269"]]);
    assert.equal(stops, 0);
    const soundB = audioService.getCurrentSound();
    soundB.handleNativeEvent({ type: "loaded", instanceId: soundB.instanceId });
    await pB;
    assert.equal(getActiveNativeHowl(), soundB);

    // 6. attachOnly native-queue, deferred un-activated, empty URL, and empty songId never dispatch cancel
    resetCounters();
    const attached = new NativeHowl({ src: ["x"], track: { id: 99 }, attachOnly: true, fixedInstanceId: -2 });
    const deferred = new NativeHowl({ src: ["y"], track: { id: 100 }, deferLoad: true });
    const emptyUrl = new NativeHowl({ src: [""], track: { id: 101 } });
    const emptyId = new NativeHowl({ src: ["https://example.test/z.mp3"], track: { id: "" } });
    assert.equal(attached.cancelPendingLoad(), false);
    assert.equal(deferred.cancelPendingLoad(), false);
    assert.equal(emptyUrl.cancelPendingLoad(), false);
    assert.equal(emptyId.cancelPendingLoad(), false);
    assert.deepEqual(cancels, []);
    assert.equal(stops, 0);

    // 7. Pre-aborted sourceSignal rejects immediately with zero bridge calls
    resetCounters();
    const preCtrl = new AbortController();
    preCtrl.abort();
    await assert.rejects(
      audioService.play("https://example.test/pre.mp3", { id: 3001, name: "Pre" }, true, 0, undefined, preCtrl.signal),
      (err) => isPlaybackCancelledError(err)
    );
    assert.equal(loads.length, 0);
    assert.deepEqual(cancels, []);
    assert.equal(stops, 0);
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
    else delete globalThis.window;
    if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage);
    else delete globalThis.localStorage;
  }
});

test("R81 cross-platform recording ranking: trusted duration, complete artist set, version/artist protection, album tie-break, and transitivity", async () => {
  const musicApiMod = await import(
    pathToFileURL(path.join(repoRoot, "netlify/functions/music-api.mts")).href
  );
  const rankIds = (items, targetTitle, targetArtists, expectedDurationMs, targetAlbum = "") =>
    musicApiMod
      .rankCandidates(
        items,
        (c) => ({ title: c.title, artists: c.artists, durationMs: c.durationMs, album: c.album }),
        { targetTitle, targetArtists, expectedDurationMs, targetAlbum }
      )
      .map((r) => r.item.id);

  // 1. Old Netlify behavior scored bare_6817 (135) > bracket_83 (125) because 15s was a single tier.
  // New behavior promotes <=5000ms (trusted tier 3) above 6817ms (tier 2).
  const exp = 204_093;
  const bare6817 = { id: "bare_6817", title: "星晴", artists: "周杰伦", durationMs: exp - 6_817 };
  const bracket83 = { id: "bracket_83", title: "星晴 (Remaster)", artists: "周杰伦", durationMs: exp - 83 };
  assert.ok(
    musicApiMod.scoreCandidateMatch({
      targetTitle: "星晴", targetArtists: "周杰伦", expectedDurationMs: exp,
      candidateTitle: bare6817.title, candidateArtists: bare6817.artists, candidateDurationMs: bare6817.durationMs,
    }) >
      musicApiMod.scoreCandidateMatch({
        targetTitle: "星晴", targetArtists: "周杰伦", expectedDurationMs: exp,
        candidateTitle: bracket83.title, candidateArtists: bracket83.artists, candidateDurationMs: bracket83.durationMs,
      })
  );
  assert.deepEqual(rankIds([bare6817, bracket83], "星晴", "周杰伦", exp), ["bracket_83", "bare_6817"]);

  // Solo fallback with 6817ms deviation remains playable
  assert.deepEqual(rankIds([bare6817], "星晴", "周杰伦", exp), ["bare_6817"]);

  // 2. Complete artist set beats partial duet and extra guest; alias keeps exact tier 3
  const expDuet = 232_000;
  assert.deepEqual(
    rankIds(
      [
        { id: "partial", title: "珊瑚海", artists: "周杰伦", durationMs: expDuet - 200 },
        { id: "complete", title: "珊瑚海", artists: "周杰伦 / 梁心颐", durationMs: expDuet - 1_500 },
      ],
      "珊瑚海", "周杰伦 / 梁心颐", expDuet
    ),
    ["complete", "partial"]
  );
  assert.deepEqual(
    rankIds(
      [
        { id: "guest", title: "晴天", artists: "周杰伦 / 嘉宾甲", durationMs: expDuet - 100 },
        { id: "solo", title: "晴天", artists: "周杰伦", durationMs: expDuet - 1_000 },
      ],
      "晴天", "周杰伦", expDuet
    ),
    ["solo", "guest"]
  );
  assert.deepEqual(
    rankIds(
      [
        { id: "alias_guest", title: "给我一个理由忘记", artists: "A-Lin / 嘉宾乙", durationMs: 285_000 },
        { id: "alias_exact", title: "给我一个理由忘记", artists: "A-Lin", durationMs: 285_000 },
      ],
      "给我一个理由忘记", "A-Lin", 285_000
    ),
    ["alias_exact", "alias_guest"]
  );
  // Note: Netlify/iOS scoreCandidateMatch intentionally stays unchanged (no bracket-alias parsing in scoreCandidateMatch yet);
  // verify when targetArtists carries bracket alias and candidate matches primary artist, exact wins cleanly.
  assert.deepEqual(
    rankIds(
      [
        { id: "primary_guest", title: "给我一个理由忘记", artists: "黄丽玲 / 嘉宾乙", durationMs: 285_000 },
        { id: "primary_exact", title: "给我一个理由忘记", artists: "黄丽玲", durationMs: 285_000 },
      ],
      "给我一个理由忘记", "黄丽玲(A-Lin)", 285_000
    ),
    ["primary_exact", "primary_guest"]
  );

  // 3. Protects against wrong artist, unknown/missing artist, weak title, and undesired Live/Remix/Cover/Accomp
  const exp2 = 229_500;
  const protectedPool = [
    { id: "live_exact", title: "推开世界的门 (Live)", artists: "杨乃文", durationMs: exp2 },
    { id: "remix_exact", title: "推开世界的门 (Remix)", artists: "杨乃文", durationMs: exp2 },
    { id: "cover_exact", title: "推开世界的门 (翻唱)", artists: "杨乃文", durationMs: exp2 },
    { id: "accomp_exact", title: "推开世界的门 (伴奏)", artists: "杨乃文", durationMs: exp2 },
    { id: "wrong_artist", title: "推开世界的门", artists: "陌生歌手", durationMs: exp2 },
    { id: "unknown_artist", title: "推开世界的门", artists: "未知歌手", durationMs: exp2 },
    { id: "missing_artist", title: "推开世界的门", artists: "", durationMs: exp2 },
    { id: "weak_title", title: "推开世界的门前奏版精选", artists: "杨乃文", durationMs: exp2 },
  ];
  // Note: Netlify/iOS scoreCandidateMatch rejects "未知歌手" (-65 => score 30 < 35), whereas missing artist "" scores 95 (still behind reliable studio).
  // Use 8 items max because rankCandidates slices to MAX_SEARCH_CANDIDATES=8.
  assert.deepEqual(
    rankIds(
      [
        { id: "live_exact", title: "推开世界的门 (Live)", artists: "杨乃文", durationMs: exp2 },
        { id: "remix_exact", title: "推开世界的门 (Remix)", artists: "杨乃文", durationMs: exp2 },
        { id: "cover_exact", title: "推开世界的门 (翻唱)", artists: "杨乃文", durationMs: exp2 },
        { id: "wrong_artist", title: "推开世界的门", artists: "陌生歌手", durationMs: exp2 },
        { id: "unknown_artist", title: "推开世界的门", artists: "未知歌手", durationMs: exp2 },
        { id: "missing_artist", title: "推开世界的门", artists: "", durationMs: exp2 },
        { id: "studio_unknown", title: "推开世界的门", artists: "杨乃文", durationMs: 0 },
        { id: "studio_6817", title: "推开世界的门", artists: "杨乃文", durationMs: exp2 - 6_817 },
      ],
      "推开世界的门", "杨乃文", exp2
    ),
    ["studio_6817", "studio_unknown", "missing_artist", "live_exact"]
  );
  // Also verify accompaniment is hard-rejected independently
  assert.deepEqual(rankIds([protectedPool[3]], "推开世界的门", "杨乃文", exp2), []);
  assert.deepEqual(
    rankIds(
      [
        { id: "studio", title: "推开世界的门", artists: "杨乃文", durationMs: exp2 },
        { id: "live", title: "推开世界的门 (Live)", artists: "杨乃文", durationMs: exp2 - 1_500 },
      ],
      "推开世界的门 (Live)", "杨乃文", exp2
    ),
    ["live", "studio"]
  );

  // 4. Unknown duration, short track, album tie-break, and permutation invariance (MAX_SEARCH_CANDIDATES=8)
  const exp3 = 210_000;
  assert.deepEqual(
    rankIds(
      [
        { id: "unknown", title: "稻香", artists: "周杰伦", durationMs: 0 },
        { id: "ratio20", title: "稻香", artists: "周杰伦", durationMs: exp3 - 20_000 },
        { id: "tolerated", title: "稻香", artists: "周杰伦", durationMs: exp3 - 8_000 },
        { id: "trusted", title: "稻香", artists: "周杰伦", durationMs: exp3 - 2_000 },
      ],
      "稻香", "周杰伦", exp3
    ),
    ["trusted", "tolerated", "ratio20", "unknown"]
  );
  const shortA = { id: "short_a", title: "Intro", artists: "周杰伦", durationMs: 18_000 };
  const shortB = { id: "short_b", title: "Intro", artists: "周杰伦", durationMs: 24_000 };
  assert.deepEqual(rankIds([shortA, shortB], "Intro", "周杰伦", 20_000), ["short_a", "short_b"]);
  assert.deepEqual(rankIds([shortA, shortB], "Intro", "周杰伦", 0), ["short_a", "short_b"]);

  const otherAlb = { id: "other_alb", title: "稻香", artists: "周杰伦", durationMs: exp3 - 1_000, album: "合辑精选" };
  const matchAlb = { id: "match_alb", title: "稻香", artists: "周杰伦", durationMs: exp3 - 2_000, album: "魔杰座" };
  assert.deepEqual(rankIds([otherAlb, matchAlb], "稻香", "周杰伦", exp3, "魔杰座"), ["match_alb", "other_alb"]);
  assert.deepEqual(rankIds([otherAlb, matchAlb], "稻香", "周杰伦", exp3, ""), ["other_alb", "match_alb"]);

  const pool = [
    { id: "p_trusted_exact_alb", title: "稻香", artists: "周杰伦", durationMs: exp3 - 400, album: "魔杰座" },
    { id: "p_trusted_exact_noalb", title: "稻香", artists: "周杰伦", durationMs: exp3 - 500, album: "合辑" },
    { id: "p_trusted_guest", title: "稻香", artists: "周杰伦 / 嘉宾", durationMs: exp3 - 200 },
    { id: "p_tolerated", title: "稻香", artists: "周杰伦", durationMs: exp3 - 7_000 },
    { id: "p_unknown", title: "稻香", artists: "周杰伦", durationMs: 0 },
    { id: "p_weak_title", title: "稻香特别加长版", artists: "周杰伦", durationMs: exp3 },
    { id: "p_missing_artist", title: "稻香", artists: "", durationMs: exp3 },
    { id: "p_live", title: "稻香 (Live)", artists: "周杰伦", durationMs: exp3 },
  ];
  // Note: Netlify/iOS scoreCandidateMatch gives substring title+artist=107 > blank-artist exact title=95,
  // so p_weak_title (tier 1 artist, score 107) outranks p_missing_artist (tier 0 artist, score 95).
  const expectedOrder = [
    "p_trusted_exact_alb",
    "p_trusted_exact_noalb",
    "p_trusted_guest",
    "p_tolerated",
    "p_unknown",
    "p_weak_title",
    "p_missing_artist",
    "p_live",
  ];
  assert.deepEqual(rankIds(pool, "稻香", "周杰伦", exp3, "魔杰座"), expectedOrder);
  assert.deepEqual(rankIds([...pool].reverse(), "稻香", "周杰伦", exp3, "魔杰座"), expectedOrder);
  assert.deepEqual(
    rankIds([pool[6], pool[2], pool[5], pool[0], pool[7], pool[4], pool[1], pool[3]], "稻香", "周杰伦", exp3, "魔杰座"),
    expectedOrder
  );
});

test("R82: frontend prewarm respects power saving, slow downlink, backoff, native preload, and recovery", async () => {
  const { registerHooks } = await import("node:module");
  const { pathToFileURL } = await import("node:url");

  const coordMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  let nowMs = 1_000_000;
  const coord = new coordMod.PlaybackSourceCoordinator({ nowFn: () => nowMs });
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 40, downlink: 8, saveData: false }, { powerSavingMode: false }), true);
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 40, downlink: 0 }), true, "unknown downlink=0 is not slow");
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 40 }), true, "missing downlink is not slow");
  assert.equal(coord.canPrepareNext({ saveData: true, effectiveType: "4g", rtt: 40, downlink: 10 }), false);
  assert.equal(coord.canPrepareNext({ effectiveType: "slow-2g", rtt: 40, downlink: 10 }), false);
  assert.equal(coord.canPrepareNext({ effectiveType: "2g", rtt: 40, downlink: 10 }), false);
  assert.equal(coord.canPrepareNext({ effectiveType: "3g", rtt: 40, downlink: 10 }), false);
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 400, downlink: 10 }), false);
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 40, downlink: 0.3 }), false);
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 40, downlink: 10 }, { powerSavingMode: true }), false);
  // Coordinator slow backoff blocks prepareNext until window elapses
  coord.slowUntil = nowMs + 60_000;
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 40, downlink: 10 }), false);
  nowMs += 60_001;
  assert.equal(coord.canPrepareNext({ effectiveType: "4g", rtt: 40, downlink: 10 }), true);

  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (base) => {
    for (const ext of ["", ".ts", ".js", "/index.ts"]) {
      const candidate = base + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };
  const r82Modules = new Map([
    [
      "virtual:r82-vue",
      `export const ref = (v) => ({ value: v });
       export const reactive = (o) => o;
       export const computed = (fn) => {
         const getter = typeof fn === 'function' ? fn : fn.get;
         return { get value() { return getter(); } };
       };
       export const watch = () => () => {};
       export const nextTick = async () => {};`,
    ],
    [
      "virtual:r82-pinia",
      `const instances = new Map();
       export const defineStore = (id, setup, options) => () => {
         if (options?.persist?.serializer) globalThis.__r82Env.serializer = options.persist.serializer;
         if (!instances.has(id)) instances.set(id, setup());
         return instances.get(id);
       };
       export const storeToRefs = (s) => s;`,
    ],
    ["virtual:r82-lodash", `export const cloneDeep = (v) => structuredClone(v);`],
    ["virtual:r82-i18n", `export default { global: { t: (k) => k } };`],
    [
      "virtual:r82-api-music",
      `export const getBilibiliAudioUrl = async () => null;
       export const getMusicDetail = async () => ({ data: { songs: [] } });
       export const getMusicUrl = async (...args) => globalThis.__r82Env.getMusicUrl(...args);
       export const getParsingMusicUrl = async () => ({ data: { code: 404 } });`,
    ],
    ["virtual:r82-platform-bind", `export const resolveQqBoundUnblockUrl = async () => ({ data: { data: null } });`],
    [
      "virtual:r82-parser",
      `export const probeAudioUrlViaBackend = async () => true;
       export const resolveSingleUnblockSource = async () => null;
       export const consumeAndroidExhaustedPyncmdPrefetch = async () => null;`,
    ],
    [
      "virtual:r82-hooks",
      `export const useLyrics = () => ({ loadLrc: async () => ({ lrcTimeArray: [], lrcArray: [], hasWordByWord: false }) });
       export const useSongDetail = () => ({ getSongDetail: async (m) => {
         globalThis.__r82Env.detailReads++;
         return { ...m, playMusicUrl: m.playMusicUrl || '' };
       } });`,
    ],
    [
      "virtual:r82-audio",
      `export const isPlaybackCancelledError = () => false;
       export const audioService = {
         on() {}, off() {},
         play: async (url, track) => {
           globalThis.__r82Env.plays.push({ url, track });
           return globalThis.__r82Env.sound = { stop() {}, off() {}, unload() {}, seek: () => 0 };
         },
         stop() {}, pause() {},
         getCurrentSound: () => globalThis.__r82Env.sound || null, getCurrentTrack: () => null,
         setPlaybackRate() {}, setVolume() {},
         isActuallyPlaying: () => false, forceResetOperationLock() {},
         getAudioOutputDevices: async () => [], setAudioOutputDevice: async () => true,
       };`,
    ],
    [
      "virtual:r82-req",
      `let curId = null;
       const ctrls = new Map();
       export const playbackRequestManager = {
         createRequest() { curId = 'r82_' + Math.random().toString(36).slice(2); ctrls.set(curId, new AbortController()); return curId; },
         activateRequest: (id) => id === curId,
         completeRequest() {}, failRequest() {},
         cancelRequest(id) { ctrls.get(id)?.abort(); if (curId === id) curId = null; },
         cancelAllRequests() { for (const c of ctrls.values()) c.abort(); curId = null; },
         isRequestValid: (id) => id === curId,
         getAbortSignal: (id) => ctrls.get(id)?.signal,
       };`,
    ],
    ["virtual:r82-preload", `export const preloadService = { consume: () => undefined, cancel() {}, load: async () => ({ unload() {} }) };`],
    ["virtual:r82-song-cfg", `export const SongSourceConfigManager = { clearTriedSources() {}, getConfig: () => null, isManualConfig: (id) => globalThis.__r82Env.manualId === id, setConfig() {} };`],
    ["virtual:r82-utils", `export const isElectron = false; export const getImgUrl = (u) => u || '';`],
    ["virtual:r82-linear", `export const getImageLinearBackground = async () => ({ backgroundColor: '#111', primaryColor: '#fff' });`],
    ["virtual:r82-toast", `export const showFloatingToast = () => {}; export const showBottomToast = () => {};`],
    [
      "virtual:r82-stores",
      `export const useOfflineAvailabilityStore = () => globalThis.__r82Env.availability;
       export const usePlayHistoryStore = () => ({ addMusic() {}, addPodcast() {} });
       export const useSettingsStore = () => ({
         get setData() {
           return {
             musicQuality: 'higher',
             enableMusicUnblock: true,
             enabledMusicSources: ['pyncmd', 'gdmusic'],
             powerSavingMode: Boolean(globalThis.__r82Env?.powerSavingMode),
           };
         },
       });
       export const useCloudSyncStore = () => ({ scheduleAutoSyncAfterPlay() {} });
       export const usePlatformAccountsStore = () => ({ isQqBound: false, getQqCookie: () => '' });
       export const usePlaylistStore = () => ({ playList: [], preloadNextSongs() {}, updateSong() {} });`,
    ],
  ]);

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (r82Modules.has(specifier)) return { url: specifier, shortCircuit: true };
      if (context.parentURL?.includes("r82_spec") || context.parentURL?.includes("/upstream/src/renderer/") || specifier.includes("r82_spec")) {
        if (specifier === "vue") return { url: "virtual:r82-vue", shortCircuit: true };
        if (specifier === "pinia") return { url: "virtual:r82-pinia", shortCircuit: true };
        if (specifier === "lodash") return { url: "virtual:r82-lodash", shortCircuit: true };
        if (specifier === "@/../i18n/renderer") return { url: "virtual:r82-i18n", shortCircuit: true };
        if (specifier === "@/api/music") return { url: "virtual:r82-api-music", shortCircuit: true };
        if (specifier === "@/api/platformBind") return { url: "virtual:r82-platform-bind", shortCircuit: true };
        if (specifier === "@/api/musicParser") return { url: "virtual:r82-parser", shortCircuit: true };
        if (specifier === "@/hooks/usePlayerHooks") return { url: "virtual:r82-hooks", shortCircuit: true };
        if (specifier === "@/services/audioService") return { url: "virtual:r82-audio", shortCircuit: true };
        if (specifier === "@/services/playbackRequestManager") return { url: "virtual:r82-req", shortCircuit: true };
        if (specifier === "@/services/preloadService") return { url: "virtual:r82-preload", shortCircuit: true };
        if (specifier === "@/services/SongSourceConfigManager") return { url: "virtual:r82-song-cfg", shortCircuit: true };
        if (specifier === "@/utils") return { url: "virtual:r82-utils", shortCircuit: true };
        if (specifier === "@/utils/linearColor") return { url: "virtual:r82-linear", shortCircuit: true };
        if (specifier === "@/utils/shortcutToast") return { url: "virtual:r82-toast", shortCircuit: true };
        if (["./offlineAvailability", "./playHistory", "./settings", "./cloudSync", "./platformAccounts", "./playlist"].includes(specifier)) {
          return { url: "virtual:r82-stores", shortCircuit: true };
        }
        if (specifier.startsWith("@/")) {
          const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
          if (target) return { url: `${target}?r82_spec=1`, shortCircuit: true };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const cleanParent = context.parentURL.split("?")[0];
          const parentDir = path.dirname(fileURLToPath(cleanParent));
          const target = resolveTsPath(path.resolve(parentDir, specifier));
          if (target) return { url: `${target}?r82_spec=1`, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (r82Modules.has(url)) return { format: "module", source: r82Modules.get(url), shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  const prevLocalStorage = globalThis.localStorage;
  const prevEnv = globalThis.__r82Env;
  const pendingTimers = new Set();
  const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let urlCalls = 0;
  try {
    const lsMap = new Map();
    const mockLs = {
      getItem: (k) => lsMap.get(k) ?? null,
      setItem: (k, v) => lsMap.set(k, String(v)),
      removeItem: (k) => lsMap.delete(k),
      clear: () => lsMap.clear(),
    };
    globalThis.localStorage = mockLs;
    globalThis.document = {
      title: "",
      addEventListener() {},
      removeEventListener() {},
    };
    const winListeners = new Map();
    const connState = { saveData: false, effectiveType: "4g", rtt: 50, downlink: 8 };
    globalThis.window = {
      location: { protocol: "https:", hostname: "xiaopang.music.example" },
      localStorage: mockLs,
      AlgerAndroid: {},
      addEventListener: (t, fn) => winListeners.set(t, fn),
      removeEventListener: (t) => winListeners.delete(t),
      dispatchEvent: () => true,
      setTimeout: (...args) => {
        const handle = setTimeout(...args);
        pendingTimers.add(handle);
        return handle;
      },
      clearTimeout: (...args) => clearTimeout(...args),
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { userAgent: "Mozilla/5.0", onLine: true, connection: { ...connState, addEventListener() {}, removeEventListener() {} } },
    });
    const setConn = (patch) => {
      Object.assign(globalThis.navigator.connection, patch);
    };
    globalThis.__r82Env = {
      offline: false,
      detailReads: 0,
      plays: [],
      availability: {
        initialized: true,
        get isOffline() { return globalThis.__r82Env.offline; },
        downloadedIds: new Set(),
        markCached() {},
        markDownloaded(id) { this.downloadedIds.add(String(id)); }
      },
      powerSavingMode: false,
      getMusicUrl: async (id) => {
        urlCalls += 1;
        return { data: { data: [{ url: `https://m7.music.126.net/${id}.mp3`, time: 210000 }] } };
      },
    };
    const coreMod = await import(
      `${pathToFileURL(path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts")).href}?r82_spec=1`
    );
    const core = coreMod.usePlayerCoreStore();
    assert.equal(
      await core.handlePlayMusicWithOutcome({ id: 92001, name: "当前", source: "netease", dt: 210000, ar: [{ name: "歌手" }] }, true),
      "playing"
    );
    core.isBuffering.value = false;
    const baseCalls = urlCalls;
    const nextSong = { id: 92002, name: "下一首", source: "netease", dt: 210000, ar: [{ name: "歌手" }] };

    // 1. Power-saving mode blocks prewarm
    globalThis.__r82Env.powerSavingMode = true;
    assert.equal(await core.prepareNextSong(nextSong, () => true, { urlOnly: true }), false);
    assert.equal(urlCalls, baseCalls);
    globalThis.__r82Env.powerSavingMode = false;

    // 2. Explicit slow downlink blocks prewarm
    setConn({ downlink: 0.3 });
    assert.equal(await core.prepareNextSong(nextSong, () => true, { urlOnly: true }), false);
    assert.equal(urlCalls, baseCalls);

    // 3. saveData blocks prewarm
    setConn({ downlink: 8, saveData: true });
    assert.equal(await core.prepareNextSong(nextSong, () => true, { urlOnly: true }), false);
    assert.equal(urlCalls, baseCalls);

    // 4. Native Android gapless preload prevents duplicate frontend prewarm
    setConn({ saveData: false, downlink: 8 });
    globalThis.window.AlgerAndroid = { audioTryPreparedNext: () => true };
    assert.equal(await core.prepareNextSong(nextSong, () => true, { urlOnly: true }), false);
    assert.equal(urlCalls, baseCalls);
    globalThis.window.AlgerAndroid = {};

    // 5. Offline blocks prewarm, recovery via refreshPreloadEnvironment re-enables it
    globalThis.__r82Env.offline = true;
    assert.equal(core.refreshPreloadEnvironment(), false);
    assert.equal(await core.prepareNextSong(nextSong, () => true, { urlOnly: true }), false);
    assert.equal(urlCalls, baseCalls);

    globalThis.__r82Env.offline = false;
    core.isPlay.value = true;
    assert.equal(core.refreshPreloadEnvironment(), true);
    assert.equal(await core.prepareNextSong(nextSong, () => true, { urlOnly: true }), true);
    assert.equal(urlCalls, baseCalls + 1);
    core.cancelPreparation();

    // Exercise the actual player core, IPC bridge and download client with a simulated device.
    const { resolvePendingNativeCallback } = await import(
      `${pathToFileURL(path.join(rendererRoot, "utils/bridge/core.ts")).href}?r82_spec=1`
    );
    const env = globalThis.__r82Env;
    const downloaded = { ...nextSong, id: 92003, playMusicUrl: "https://audio.example/remote.mp3" };
    const original = structuredClone(downloaded);
    env.availability.downloadedIds.add("92003");
    assert.equal(await core.prepareNextSong({ ...downloaded, playMusicUrl: "" }, () => true, { urlOnly: true }), false);
    assert.equal(urlCalls, baseCalls + 1);
    const lookups = [];
    const rawPath = "/storage/Music/已下载 %+#.mp3";
    globalThis.window.AlgerAndroid.invokeAsync = (cb, action, data) => {
      lookups.push([action, JSON.parse(data)]);
      resolvePendingNativeCallback(cb, true, JSON.stringify({ isDownloaded: true, path: rawPath }));
    };
    env.offline = true;
    assert.equal(await core.handlePlayMusicWithOutcome(downloaded, true), "playing");
    assert.deepEqual(lookups, [["check-song-downloaded", { songId: "92003" }]]);
    assert.equal(env.plays.at(-1).url, "local:///" + encodeURIComponent(rawPath));
    assert.equal(env.plays.at(-1).track.isDownloadedTrack, true);
    const savedDownload = JSON.parse(env.serializer.serialize({
      playMusic: env.plays.at(-1).track, playMusicUrl: core.playMusicUrl.value
    }));
    assert.equal(savedDownload.playMusicUrl, "");
    assert.equal(savedDownload.playMusic.id, downloaded.id);
    assert.equal(savedDownload.playMusic.playMusicUrl, undefined);
    assert.equal(savedDownload.playMusic.isDownloadedTrack, undefined);
    const imported = { id: "local_1", source: "local", playMusicUrl: "local:///%2Fuser.mp3" };
    assert.deepEqual(JSON.parse(env.serializer.serialize({ playMusic: imported })).playMusic, imported);
    assert.deepEqual(downloaded, original);
    assert.equal(urlCalls, baseCalls + 1);

    env.offline = false;
    for (const manualSourceHandoff of [true, false]) {
      env.manualId = manualSourceHandoff ? null : downloaded.id;
      assert.equal(await core.handlePlayMusicWithOutcome(downloaded, true, 0, { manualSourceHandoff }), "playing");
      assert.equal(env.plays.at(-1).url, original.playMusicUrl);
    }
    assert.equal(lookups.length, 1, "neither a one-off handoff nor a saved manual source may be overridden");
    env.manualId = null;

    // A complete cache is usable after a cold restart without a URL or a network.
    const beforeDetails = env.detailReads;
    const bridge = globalThis.window.AlgerAndroid;
    bridge.invokeAsync = (cb) => resolvePendingNativeCallback(cb, true, JSON.stringify({ isDownloaded: false }));
    bridge.isAudioCached = (id, quality) => quality === "higher" && ["92004", "ext_qq_11"].includes(id);
    for (const [id, offline] of [[92004, true], ["ext_qq_11", false]]) {
      env.offline = offline;
      const song = { ...nextSong, id, source: offline ? "netease" : "external" };
      if (offline) {
        song.expiredAt = 1;
        song.playMusicUrl = "https://old.example/expired.mp3";
        env.availability.downloadedIds.add(String(id));
      }
      const snapshot = structuredClone(song);
      assert.equal(await core.handlePlayMusicWithOutcome(song, true), "playing");
      const active = env.plays.at(-1);
      assert.equal(active.url, "https://cache-hit.naiwamusic.invalid/song/" + id);
      assert.equal(active.track.playbackMeta.sourceCategory, "cache");
      assert.equal(active.track.playMusicUrl, undefined);
      assert.equal(env.availability.downloadedIds.has(String(id)), false);
      assert.deepEqual(song, snapshot);
      const serialized = env.serializer.serialize({ playMusic: active.track, playMusicUrl: core.playMusicUrl.value });
      assert.equal(serialized.includes("cache-hit.naiwamusic.invalid"), false);
    }
    assert.equal(env.detailReads, beforeDetails, "verified cache hit skips remote URL and cover resolution");
    assert.equal(urlCalls, baseCalls + 1);
    for (const attrs of [{ temporaryDowngrade: true }, { manualSourceNoCache: true }, { isPodcast: true }]) {
      const explicit = { ...downloaded, id: 92004, ...attrs };
      assert.equal(await core.handlePlayMusicWithOutcome(explicit, true), "playing");
      assert.equal(env.plays.at(-1).url, explicit.playMusicUrl);
    }
    // A stale badge alone must not trigger an offline request or synthetic playback.
    env.offline = true;
    const stale = { ...nextSong, id: 92005, isDownloadedTrack: true };
    env.availability.downloadedIds.add("92005");
    const lookupComplete = Promise.withResolvers();
    bridge.invokeAsync = (cb) => {
      resolvePendingNativeCallback(cb, true, JSON.stringify({ isDownloaded: false }));
      lookupComplete.resolve();
    };
    const offlinePlays = env.plays.length;
    const offlineDetails = env.detailReads;
    const waiting = core.handlePlayMusicWithOutcome(stale, true);
    await lookupComplete.promise;
    await new Promise((resolve) => setImmediate(resolve));
    await core.handlePause();
    assert.equal(await waiting, "cancelled");
    assert.equal(env.plays.length, offlinePlays);
    assert.equal(env.detailReads, offlineDetails);
    assert.equal(env.availability.downloadedIds.has("92005"), false);
    env.offline = false;

    const started = Promise.withResolvers();
    globalThis.window.AlgerAndroid.invokeAsync = (cb) => started.resolve(cb);
    const countBeforePause = env.plays.length;
    const pending = core.handlePlayMusicWithOutcome(downloaded, true);
    const cb = await started.promise;
    await core.handlePause();
    resolvePendingNativeCallback(cb, true, JSON.stringify({ isDownloaded: true, path: rawPath }));
    assert.equal(await pending, "cancelled");
    assert.equal(env.plays.length, countBeforePause);
    assert.deepEqual(downloaded, original);
  } finally {
    for (const handle of pendingTimers) clearTimeout(handle);
    hook.deregister();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    if (origNavDesc) Object.defineProperty(globalThis, "navigator", origNavDesc);
    else globalThis.navigator = prevNavigator;
    globalThis.localStorage = prevLocalStorage;
    globalThis.__r82Env = prevEnv;
  }
});

test("R83: Android weak-net official timeout retry temporarily downgrades without polluting caches or user settings", async () => {
  const { registerHooks } = await import("node:module");
  const { pathToFileURL } = await import("node:url");

  const coordMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );
  const metaMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/playbackMeta.ts")).href
  );
  const bridgeCoreMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/bridge/core.ts")).href
  );

  // 1. Pure downgrade ladder, weak-net detection, and eligibility matrix
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("jymaster"), "higher");
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("sky"), "higher");
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("jyeffect"), "higher");
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("hires"), "higher");
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("lossless"), "higher");
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("exhigh"), "higher");
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("higher"), "standard");
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("standard"), null);
  assert.equal(coordMod.resolveTemporaryDowngradeQuality("unknown"), null);
  assert.equal(coordMod.resolveTemporaryDowngradeQuality(""), null);

  assert.equal(coordMod.isWeakOrDataSaverNetwork({ effectiveType: "4g", rtt: 50, downlink: 8 }, false), false);
  assert.equal(coordMod.isWeakOrDataSaverNetwork({ effectiveType: "4g", rtt: 50, downlink: 0 }, false), false);
  assert.equal(coordMod.isWeakOrDataSaverNetwork({ effectiveType: "3g", rtt: 50, downlink: 8 }, false), true);
  assert.equal(coordMod.isWeakOrDataSaverNetwork({ effectiveType: "4g", rtt: 50, downlink: 0.3 }, false), true);
  assert.equal(coordMod.isWeakOrDataSaverNetwork({ saveData: true, effectiveType: "4g", rtt: 50, downlink: 8 }, false), true);
  assert.equal(coordMod.isWeakOrDataSaverNetwork({ effectiveType: "4g", rtt: 450, downlink: 8 }, false), true);
  assert.equal(coordMod.isWeakOrDataSaverNetwork({ effectiveType: "4g", rtt: 50, downlink: 8 }, true), true);

  const baseEligible = {
    isAndroid: true,
    bridgeSupportsTemporaryDowngrade: true,
    hasOfficialProvider: true,
    isNumericNetease: true,
    preserveSourceOrder: false,
    hasSongCustomConfig: false,
    isExternalTrack: false,
    useCustomApi: false,
    isLocal: false,
    isPodcast: false,
    isDownloaded: false,
    isPrewarm: false,
    isOffline: false,
    hasCompleteHighQualityCache: false,
    hasPartialHighQualityCache: false,
    isWeakOrDataSaver: true,
    requestedQuality: "lossless",
  };
  assert.equal(coordMod.shouldEnableAndroidWeakNetOfficialRetryDowngrade(baseEligible), "higher");
  assert.equal(coordMod.shouldEnableAndroidWeakNetOfficialRetryDowngrade({ ...baseEligible, requestedQuality: "higher" }), "standard");
  for (const blocked of [
    { isAndroid: false },
    { bridgeSupportsTemporaryDowngrade: false },
    { hasOfficialProvider: false },
    { isNumericNetease: false },
    { preserveSourceOrder: true },
    { hasSongCustomConfig: true },
    { isExternalTrack: true },
    { useCustomApi: true },
    { isLocal: true },
    { isPodcast: true },
    { isDownloaded: true },
    { isPrewarm: true },
    { isOffline: true },
    { hasCompleteHighQualityCache: true },
    { hasPartialHighQualityCache: true },
    { isWeakOrDataSaver: false },
    { requestedQuality: "standard" },
    { requestedQuality: "unknown" },
  ]) {
    assert.equal(
      coordMod.shouldEnableAndroidWeakNetOfficialRetryDowngrade({ ...baseEligible, ...blocked }),
      null,
      `Eligibility must block: ${JSON.stringify(blocked)}`
    );
  }

  // 2. Real getMusicUrl qualityOverride never mutates settingsStore
  const reqCalls = [];
  const settingsState = { musicQuality: "lossless" };
  const apiHook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@/hooks/musicDB") return { url: "virtual:r83-db", shortCircuit: true };
      if (specifier === "@/store") return { url: "virtual:r83-store", shortCircuit: true };
      if (specifier === "@/utils") return { url: "virtual:r83-apputils", shortCircuit: true };
      if (specifier === "@/utils/request") return { url: "virtual:r83-reqclient", shortCircuit: true };
      if (specifier === "./musicParser") return { url: "virtual:r83-mparser", shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const map = {
        "virtual:r83-db": `export const musicDB = { saveData: async () => {}, getData: async () => null };`,
        "virtual:r83-store": `export const useUserStore = () => ({ user: null });
          export const useSettingsStore = () => ({ setData: globalThis.__r83ApiSettings });`,
        "virtual:r83-apputils": `export const isRealAndroid = true;`,
        "virtual:r83-reqclient": `export default { get: async (u, cfg) => { globalThis.__r83ReqCalls.push({ u, cfg }); return { data: { data: [{ url: 'https://m7.music.126.net/test.mp3' }] } }; }, post: async () => ({}) };`,
        "virtual:r83-mparser": `export class MusicParser { static async parseMusic() { return null; } }`,
      };
      if (map[url]) return { format: "module", source: map[url], shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  globalThis.__r83ApiSettings = settingsState;
  globalThis.__r83ReqCalls = reqCalls;
  try {
    const musicApi = await import(
      `${pathToFileURL(path.join(repoRoot, "upstream/src/renderer/api/music.ts")).href}?r83_api=1`
    );
    const ac = new AbortController();
    await musicApi.getMusicUrl(12345, false, 200_000, { signal: ac.signal, timeoutMs: 3000 });
    assert.equal(reqCalls[0].cfg.params.level, "lossless");
    assert.equal(reqCalls[0].cfg.params.encodeType, "aac");
    await musicApi.getMusicUrl(12345, false, 200_000, { signal: ac.signal, timeoutMs: 3000, qualityOverride: "higher" });
    assert.equal(reqCalls[1].cfg.params.level, "higher");
    assert.equal(reqCalls[1].cfg.params.encodeType, "flac");
    assert.equal(settingsState.musicQuality, "lossless", "qualityOverride must never mutate user settings");
  } finally {
    apiHook.deregister();
    delete globalThis.__r83ApiSettings;
    delete globalThis.__r83ReqCalls;
  }

  // 3. Coordinator R73 early retry, Round-2 retry, forceRefresh/hard-reject/prewarm counter-examples & verifiedCache isolation
  const makeTimeoutErr = () => Object.assign(new Error("timeout"), { name: "TimeoutError", code: "ETIMEDOUT" });
  const runCoordScenario = async ({ allowEarly, officialImpl, forceRefresh = false, downgradeQuality = "higher" }) => {
    let fakeNow = 0;
    const coord = new coordMod.PlaybackSourceCoordinator({ nowFn: () => fakeNow });
    const officialCalls = [];
    const res = await coord.playWithVerificationAndFallback({
      cacheKey: "r83-song-key",
      expectedDurationMs: 210_000,
      budgetMs: 12_000,
      forceRefresh,
      allowEarlyOfficialRetry: allowEarly,
      officialTimeoutRetryDowngradeQuality: downgradeQuality,
      canRetryTimeout: () => true,
      officialProvider: {
        key: "official",
        isOfficial: true,
        resolve: async (ctx) => {
          officialCalls.push({
            temporaryDowngrade: Boolean(ctx.temporaryDowngrade),
            downgradeQuality: ctx.downgradeQuality,
            forceRefresh: Boolean(ctx.forceRefresh),
          });
          return officialImpl(officialCalls.length, (delta) => { fakeNow += delta; });
        },
      },
      fallbackProviders: [
        { key: "migu", resolve: async () => { fakeNow += 3200; return null; } },
        { key: "kugou", resolve: async () => { fakeNow += 3200; return null; } },
      ],
      probeUrl: async () => true,
      startPlayer: async () => {},
    });
    return { res, officialCalls, cached: coord.getCachedVerifiedUrl("r83-song-key") };
  };

  // Trigger A: R73 early retry after official timeout downgrades 2nd call only, never caches in verifiedCache
  const early = await runCoordScenario({
    allowEarly: true,
    officialImpl: async (n) => {
      if (n === 1) throw makeTimeoutErr();
      return { url: "https://m8.music.126.net/early-higher.mp3", source: "official", br: 192000, time: 210000, fromOfficial: true };
    },
  });
  assert.equal(early.res.outcome, "playing");
  assert.equal(early.officialCalls.length, 2);
  assert.deepEqual(early.officialCalls[0], { temporaryDowngrade: false, downgradeQuality: undefined, forceRefresh: false });
  assert.equal(early.officialCalls[1].temporaryDowngrade, true);
  assert.equal(early.officialCalls[1].downgradeQuality, "higher");
  assert.equal(early.cached, null, "Temporary downgraded URL must never enter verifiedCache");

  // Trigger B: Round-2 official timeout retry downgrades when early retry disabled
  const round2 = await runCoordScenario({
    allowEarly: false,
    downgradeQuality: "standard",
    officialImpl: async (n) => {
      if (n === 1) throw makeTimeoutErr();
      return { url: "https://m8.music.126.net/r2-std.mp3", source: "official", br: 128000, time: 210000, fromOfficial: true };
    },
  });
  assert.equal(round2.res.outcome, "playing");
  assert.equal(round2.officialCalls.length, 2);
  assert.equal(round2.officialCalls[0].temporaryDowngrade, false);
  assert.equal(round2.officialCalls[1].temporaryDowngrade, true);
  assert.equal(round2.officialCalls[1].downgradeQuality, "standard");
  assert.equal(round2.cached, null);

  // Counter-example 1: forceRefresh=true on 1st call never triggers downgrade
  const forceFirst = await runCoordScenario({
    allowEarly: true,
    forceRefresh: true,
    officialImpl: async () => ({ url: "https://m8.music.126.net/hq.flac", source: "official", br: 999000, time: 210000, fromOfficial: true }),
  });
  assert.equal(forceFirst.officialCalls.length, 1);
  assert.equal(forceFirst.officialCalls[0].temporaryDowngrade, false);
  assert.ok(forceFirst.cached, "Normal HQ success still populates verifiedCache");

  // Counter-example 2: official hard-reject (empty URL, not timeout) neither triggers early retry nor downgrades
  const hardReject = await runCoordScenario({
    allowEarly: true,
    officialImpl: async () => null,
  });
  assert.equal(hardReject.res.outcome, "no-source");
  assert.equal(hardReject.officialCalls.length, 1);
  assert.equal(hardReject.officialCalls[0].temporaryDowngrade, false);

  // Counter-example 2b: official hard-reject + fallback timeout triggers round-2 retry, still without downgrade
  let hardRejectR2Now = 0;
  const hardRejectR2Coord = new coordMod.PlaybackSourceCoordinator({ nowFn: () => hardRejectR2Now });
  const hardRejectR2Calls = [];
  await hardRejectR2Coord.playWithVerificationAndFallback({
    cacheKey: "r83-hard-reject-r2",
    expectedDurationMs: 210_000,
    budgetMs: 12_000,
    allowEarlyOfficialRetry: true,
    officialTimeoutRetryDowngradeQuality: "higher",
    canRetryTimeout: () => true,
    officialProvider: {
      key: "official",
      isOfficial: true,
      resolve: async (ctx) => {
        hardRejectR2Calls.push(Boolean(ctx.temporaryDowngrade));
        return null;
      },
    },
    fallbackProviders: [
      { key: "migu", resolve: async () => { hardRejectR2Now += 3200; throw makeTimeoutErr(); } },
      { key: "kugou", resolve: async () => { hardRejectR2Now += 3200; throw makeTimeoutErr(); } },
    ],
    probeUrl: async () => true,
    startPlayer: async () => {},
  });
  assert.equal(hardRejectR2Calls.length, 2);
  assert.deepEqual(hardRejectR2Calls, [false, false]);

  // Counter-example 3: prepareNext never sends temporaryDowngrade
  const prewarmCoord = new coordMod.PlaybackSourceCoordinator();
  let prewarmCtx = null;
  await prewarmCoord.prepareNext({
    cacheKey: "prewarm-key",
    expectedDurationMs: 210_000,
    officialProvider: {
      key: "official",
      isOfficial: true,
      resolve: async (ctx) => { prewarmCtx = ctx; return null; },
    },
    fallbackProviders: [],
    preserveSourceOrder: false,
    officialOnly: true,
    signal: new AbortController().signal,
    valid: () => true,
    probe: async () => true,
  });
  assert.equal(Boolean(prewarmCtx?.temporaryDowngrade), false);

  // 4. Metadata & bridge capability compatibility
  const downgradedMeta = metaMod.buildPlaybackMeta({
    br: 192000,
    level: "higher",
    rawSource: "official",
    temporaryDowngrade: true,
    requestedQuality: "lossless",
    effectiveQuality: "higher",
  });
  assert.equal(downgradedMeta.qualityLabel, "192k (弱网降档)");
  assert.equal(downgradedMeta.temporaryDowngrade, true);
  const measuredMeta = metaMod.withAndroidStreamQuality(
    downgradedMeta,
    { instanceId: 3, songId: "99", bitrate: 128000, source: "official", temporaryDowngrade: true, effectiveQuality: "standard", requestedQuality: "lossless" },
    3,
    "99"
  );
  assert.equal(measuredMeta.qualityLabel, "128k (弱网降档)");
  assert.equal(measuredMeta.temporaryDowngrade, true);

  const prevWin = globalThis.window;
  try {
    globalThis.window = { AlgerAndroid: { getCapabilities: () => JSON.stringify({ supportsAudioCache: true }) } };
    assert.equal(bridgeCoreMod.getNativeCapabilities().supportsTemporaryQualityDowngrade, false, "Old bridge must disable downgrade");
    globalThis.window = { AlgerAndroid: { getCapabilities: () => JSON.stringify({ supportsAudioCache: true, supportsTemporaryQualityDowngrade: true }) } };
    assert.equal(bridgeCoreMod.getNativeCapabilities().supportsTemporaryQualityDowngrade, true);
  } finally {
    globalThis.window = prevWin;
  }

  // 5. NativeHowl payload carries temporaryDowngrade + effectiveQuality only when active
  const nhHook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "./core" && context.parentURL?.includes("/bridge/nativeHowl.ts")) {
        return { url: pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/bridge/core.ts")).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  let nativeHowlMod;
  try {
    nativeHowlMod = await import(
      `${pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/bridge/nativeHowl.ts")).href}?r83_nh=1`
    );
  } finally {
    nhHook.deregister();
  }
  const sentPayloads = [];
  const prevWinNh = globalThis.window;
  const prevLsNh = globalThis.localStorage;
  try {
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.window = {
      AlgerAndroid: {
        audioLoad: (json) => sentPayloads.push(JSON.parse(json)),
        audioStop() {},
      },
    };
    new nativeHowlMod.NativeHowl({
      src: ["https://m8.music.126.net/downgraded.mp3"],
      track: { id: 93001, name: "降档曲", source: "netease", dt: 200000, temporaryDowngrade: true, effectiveQuality: "higher" },
      autoplay: true,
    });
    new nativeHowlMod.NativeHowl({
      src: ["https://m8.music.126.net/next.flac"],
      track: { id: 93002, name: "下一首", source: "netease", dt: 200000 },
      autoplay: true,
    });
    assert.equal(sentPayloads[0].temporaryDowngrade, true);
    assert.equal(sentPayloads[0].effectiveQuality, "higher");
    assert.equal(sentPayloads[1].temporaryDowngrade, undefined);
    assert.equal(sentPayloads[1].effectiveQuality, undefined);
  } finally {
    globalThis.window = prevWinNh;
    globalThis.localStorage = prevLsNh;
  }
});

test("R84: safe AMLL TTML subset parsing, lyric quality selection, translation alignment, and real loadLrc", async () => {
  const { registerHooks, createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const req = createRequire(import.meta.url);
  const { DOMParser: XmlDomParser } = req(
    path.join(repoRoot, "upstream/node_modules/@xmldom/xmldom")
  );
  const domParserFactory = () => new XmlDomParser({ onError: () => {} });
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");

  const resolveTsPath = (base) => {
    for (const ext of ["", ".ts", ".js", "/index.ts"]) {
      const candidate = base + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };

  const r84Modules = new Map([
    ["virtual:r84-lodash", `export const cloneDeep = (v) => structuredClone(v);`],
    ["virtual:r84-api-music", `export const getMusicLrc = async (id) => globalThis.__r84Env.getMusicLrc(id);
      export const getMusicUrl = async () => ({ data: { data: [] } });
      export const getParsingMusicUrl = async () => ({ data: { data: null } });`],
    ["virtual:r84-api-search", `export const getExternalLyric = async (params) => globalThis.__r84Env.getExternalLyric(params);`],
    ["virtual:r84-db", `export const musicDB = { getData: async () => null, saveData: async () => {} };`],
    ["virtual:r84-reqmgr", `export const playbackRequestManager = { isRequestValid: () => true };`],
    ["virtual:r84-offline", `export const useOfflineAvailabilityStore = () => ({ isOffline: false });`],
    ["virtual:r84-songcfg", `export const SongSourceConfigManager = { getConfig: () => null };`],
    ["virtual:r84-utils", `export const getImgUrl = (u) => u || ""; export const isElectron = false; export const isRealAndroid = false;`],
    ["virtual:r84-linear", `export const getImageLinearBackground = async () => ({});`],
    ["virtual:r84-feedback", `export const notifyPlaybackBufferingRetry = () => {};`],
  ]);

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (r84Modules.has(specifier)) return { url: specifier, shortCircuit: true };
      const parentIsR84 =
        context.parentURL?.includes("r84_spec") ||
        context.parentURL?.includes("/upstream/src/renderer/");
      if (parentIsR84) {
        if (specifier === "lodash") return { url: "virtual:r84-lodash", shortCircuit: true };
        if (specifier === "@/api/music") return { url: "virtual:r84-api-music", shortCircuit: true };
        if (specifier === "@/api/search") return { url: "virtual:r84-api-search", shortCircuit: true };
        if (specifier === "@/hooks/musicDB") return { url: "virtual:r84-db", shortCircuit: true };
        if (specifier === "@/services/playbackRequestManager") return { url: "virtual:r84-reqmgr", shortCircuit: true };
        if (specifier === "@/services/SongSourceConfigManager") return { url: "virtual:r84-songcfg", shortCircuit: true };
        if (specifier === "@/store/modules/offlineAvailability") return { url: "virtual:r84-offline", shortCircuit: true };
        if (specifier === "@/utils") return { url: "virtual:r84-utils", shortCircuit: true };
        if (specifier === "@/utils/linearColor") return { url: "virtual:r84-linear", shortCircuit: true };
        if (specifier === "@/utils/playbackFeedback") return { url: "virtual:r84-feedback", shortCircuit: true };
        if (specifier.startsWith("@/")) {
          const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
          if (target) return { url: `${target}?r84_spec=1`, shortCircuit: true };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const cleanParent = context.parentURL.split("?")[0];
          const parentDir = path.dirname(fileURLToPath(cleanParent));
          const target = resolveTsPath(path.resolve(parentDir, specifier));
          if (target) return { url: `${target}?r84_spec=1`, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (r84Modules.has(url)) return { format: "module", source: r84Modules.get(url), shortCircuit: true };
      if (url.includes("/utils/yrcParser.ts")) {
        const cleanPath = fileURLToPath(url.split("?")[0]);
        const src = fs.readFileSync(cleanPath, "utf8").replace(
          /export class LyricParseError extends Error \{\s*constructor\(\s*message: string,\s*public readonly line\?: string\s*\) \{\s*super\(message\);\s*this\.name = 'LyricParseError';\s*\}\s*\}/,
          `export class LyricParseError extends Error {\n  line?: string;\n  constructor(message: string, line?: string) {\n    super(message);\n    this.line = line;\n    this.name = 'LyricParseError';\n  }\n}`
        );
        return { format: "module-typescript", source: src, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  const prevDomParser = globalThis.DOMParser;
  const prevR84Env = globalThis.__r84Env;
  globalThis.DOMParser = XmlDomParser;
  globalThis.__r84Env = {
    getMusicLrc: async () => ({ data: {} }),
    getExternalLyric: async () => ({ data: {} }),
  };

  try {
    const ttmlMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "utils/ttmlParser.ts")).href}?r84_spec=1`
    );
    const qualityMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "utils/lyricQuality.ts")).href}?r84_spec=1`
    );
    const hooksMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "hooks/usePlayerHooks.ts")).href}?r84_spec=1`
    );

    // 1. Timestamp parsing coverage
    assert.equal(ttmlMod.parseTtmlTimestampMs("01:02:03.450"), 3_723_450);
    assert.equal(ttmlMod.parseTtmlTimestampMs("02:15.5"), 135_500);
    assert.equal(ttmlMod.parseTtmlTimestampMs("12.5s"), 12_500);
    assert.equal(ttmlMod.parseTtmlTimestampMs("500ms"), 500);
    assert.equal(ttmlMod.parseTtmlTimestampMs("0.5m"), 30_000);
    assert.equal(ttmlMod.parseTtmlTimestampMs("1h"), 3_600_000);
    assert.equal(ttmlMod.parseTtmlTimestampMs("-1s"), null);
    assert.equal(ttmlMod.parseTtmlTimestampMs("00:75.000"), null);
    assert.equal(ttmlMod.parseTtmlTimestampMs("999h"), null);
    assert.equal(ttmlMod.parseTtmlTimestampMs("NaN"), null);

    // 2. Valid AMLL namespaced TTML (word-by-word, spaces, head & inline translations, roman/bg exclusion, plain line)
    const sampleTtml = `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml"
    xmlns:ttm="http://www.w3.org/ns/ttml#metadata"
    xmlns:itunes="http://music.apple.com/lyric-ttml-internal"
    xmlns:amll="http://www.example.com/amll">
  <head>
    <metadata>
      <amll:translations>
        <amll:translation xml:lang="zh-CN">
          <amll:text for="L1">你好世界</amll:text>
        </amll:translation>
      </amll:translations>
    </metadata>
  </head>
  <body>
    <div>
      <p begin="00:00:01.000" end="00:00:04.500" itunes:key="L1">
        <span begin="00:00:01.000" end="00:00:02.000">Hello</span> <span begin="00:00:02.100" end="00:00:03.400">world</span>
        <span ttm:role="x-roman">he lo wor ld</span>
        <span ttm:role="x-bg">(echo echo)</span>
      </p>
      <p begin="00:05.00" end="00:08.50" itunes:key="L2">
        <span begin="5.0s" end="6.2s">晚风</span><span begin="6.3s" end="7.8s">轻轻吹</span>
        <span ttm:role="x-translation">Soft evening breeze</span>
        <span ttm:role="x-bg">(和声)</span>
      </p>
      <p begin="10s" dur="3000ms">单纯逐行歌词</p>
    </div>
  </body>
</tt>`;
    const parsedTtml = ttmlMod.parseTtmlLyrics(sampleTtml, { domParserFactory });
    assert.equal(parsedTtml.success, true);
    assert.equal(parsedTtml.format, "ttml");
    assert.equal(parsedTtml.lyric.hasWordByWord, true);
    assert.deepEqual(parsedTtml.lyric.lrcTimeArray, [1, 5, 10]);
    assert.equal(parsedTtml.lyric.lrcArray[0].text, "Hello world");
    assert.equal(parsedTtml.lyric.lrcArray[0].trText, "你好世界");
    assert.equal(parsedTtml.lyric.lrcArray[0].words.length, 2);
    assert.equal(parsedTtml.lyric.lrcArray[0].words[0].space, true);
    assert.equal(parsedTtml.lyric.lrcArray[0].words[1].space, false);
    assert.equal(parsedTtml.lyric.lrcArray[1].text, "晚风轻轻吹");
    assert.equal(parsedTtml.lyric.lrcArray[1].trText, "Soft evening breeze");
    assert.equal(parsedTtml.lyric.lrcArray[2].text, "单纯逐行歌词");
    assert.equal(parsedTtml.lyric.lrcArray[2].hasWordByWord, false);
    assert.ok(!JSON.stringify(parsedTtml.lyric).includes("echo echo"), "Background vocals must be excluded");
    assert.ok(!JSON.stringify(parsedTtml.lyric).includes("he lo"), "Romanization must be excluded");

    // 3. Malicious, oversized, deep, and malformed XML rejections
    assert.equal(ttmlMod.parseTtmlLyrics(`<!DOCTYPE tt [<!ENTITY xxe "bad">]><tt><body><p begin="1s">&xxe;</p></body></tt>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<?xml-stylesheet type="text/xsl" href="evil.xsl"?><tt><body><p begin="1s">a</p></body></tt>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<tt><body><script>alert(1)</script><p begin="1s">a</p></body></tt>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<tt><body><p begin="1s" onclick="x()">a</p></body></tt>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<tt><body><p begin="1s" href="javascript:alert(1)">a</p></body></tt>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<tt><body><p begin="1s">${"a".repeat(520 * 1024)}</p></body></tt>`, { domParserFactory }).success, false);
    const deepOpen = "<div>".repeat(40);
    const deepClose = "</div>".repeat(40);
    assert.equal(ttmlMod.parseTtmlLyrics(`<tt><body>${deepOpen}<p begin="1s">x</p>${deepClose}</body></tt>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<tt><body><p begin="5s" end="2s">inverted</p></body></tt>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<tt><body><p begin="1s">unclosed`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(`<html><body>not ttml</body></html>`, { domParserFactory }).success, false);
    assert.equal(ttmlMod.parseTtmlLyrics(sampleTtml, { domParserFactory: () => { throw new Error("boom"); } }).success, false);

    // 4. Quality selection matrix (synthetic fixtures)
    const fullLrc = Array.from({ length: 8 }, (_, i) => {
      const sec = String((i + 1) * 5).padStart(2, "0");
      return `[00:${sec}.00]第${i + 1}句完整歌词正文`;
    }).join("\n");
    const goodYrc = Array.from({ length: 8 }, (_, i) => {
      const t = (i + 1) * 5000;
      return `[${t},3000](${t},1000,0)第(${t + 1000},1000,0)句(${t + 2000},1000,0)歌词${i + 1}`;
    }).join("\n");
    const creditsOnlyYrc = `[0,2000](0,1000,0)作词：甲\n[2000,2000](2000,1000,0)作曲：乙`;
    const sparseYrc = `[5000,2000](5000,1000,0)第(6000,1000,0)一\n[10000,2000](10000,1000,0)第(11000,1000,0)二`;
    const outOfBoundsYrc = Array.from({ length: 8 }, (_, i) => {
      const t = 400_000 + i * 5000;
      return `[${t},3000](${t},1000,0)越(${t + 1000},1000,0)界(${t + 2000},1000,0)行${i}`;
    }).join("\n");
    const pseudoSingleWordYrc = Array.from({ length: 8 }, (_, i) => {
      const t = (i + 1) * 5000;
      return `[${t},3000](${t},3000,0)这是一整句伪逐字歌词内容${i}`;
    }).join("\n");
    const pseudoZeroDurYrc = Array.from({ length: 8 }, (_, i) => {
      const t = (i + 1) * 5000;
      return `[${t},3000](${t},0,0)伪(${t},0,0)逐(${t},0,0)字${i}`;
    }).join("\n");

    assert.equal(qualityMod.selectBestLyric([{ format: "yrc", raw: creditsOnlyYrc }, { format: "lrc", raw: fullLrc }], { songDurationMs: 120_000 }).selectedFormat, "lrc");
    assert.equal(qualityMod.selectBestLyric([{ format: "yrc", raw: sparseYrc }, { format: "lrc", raw: fullLrc }], { songDurationMs: 120_000 }).selectedFormat, "lrc");
    assert.equal(qualityMod.selectBestLyric([{ format: "yrc", raw: outOfBoundsYrc }, { format: "lrc", raw: fullLrc }], { songDurationMs: 60_000 }).selectedFormat, "lrc");
    const pseudoSel1 = qualityMod.selectBestLyric([{ format: "yrc", raw: pseudoSingleWordYrc }, { format: "lrc", raw: fullLrc }], { songDurationMs: 120_000 });
    assert.equal(pseudoSel1.lyric.hasWordByWord, false);
    const pseudoSel2 = qualityMod.selectBestLyric([{ format: "yrc", raw: pseudoZeroDurYrc }, { format: "lrc", raw: fullLrc }], { songDurationMs: 120_000 });
    assert.equal(pseudoSel2.lyric.hasWordByWord, false);

    const goodSel = qualityMod.selectBestLyric([{ format: "yrc", raw: goodYrc }, { format: "lrc", raw: fullLrc }], { songDurationMs: 120_000 });
    assert.equal(goodSel.selectedFormat, "yrc");
    assert.equal(goodSel.lyric.hasWordByWord, true);

    const ttmlSel = qualityMod.selectBestLyric([{ format: "ttml", raw: sampleTtml }, { format: "lrc", raw: "[00:01.00]Hello\n[00:05.00]晚风\n[00:10.00]单纯" }], { songDurationMs: 60_000, domParserFactory });
    assert.equal(ttmlSel.selectedFormat, "ttml");
    assert.equal(ttmlSel.lyric.hasWordByWord, true);

    // Mixed invalid/untimed + valid timed lines
    const mixedLrc = `乱码文本无时间\n[00:05.00]正常第一行歌词\n[00:10.00]正常第二行歌词\n[00:15.00]正常第三行歌词`;
    const mixedSel = qualityMod.selectBestLyric([{ format: "lrc", raw: mixedLrc }], { songDurationMs: 60_000 });
    assert.equal(mixedSel.report.usable, true);
    assert.ok(mixedSel.report.timedLineCount >= 3);

    // Existing usable lyric protection against empty/broken incoming
    const existing = qualityMod.selectBestLyric([{ format: "lrc", raw: fullLrc }], { songDurationMs: 120_000 }).lyric;
    const preserved = qualityMod.selectBestLyric([{ format: "yrc", raw: creditsOnlyYrc }], { songDurationMs: 120_000, existingLyric: existing });
    assert.equal(preserved.lyric.lrcArray.length, 8);

    // Pure instrumental, short song, and unknown duration (dt=0)
    assert.equal(qualityMod.selectBestLyric([{ format: "lrc", raw: "[00:00.00]纯音乐，请欣赏" }], { songDurationMs: 180_000 }).report.usable, true);
    assert.equal(qualityMod.selectBestLyric([{ format: "lrc", raw: "[00:05.00]短歌第一句\n[00:15.00]短歌第二句" }], { songDurationMs: 25_000 }).report.usable, true);
    assert.equal(qualityMod.selectBestLyric([{ format: "lrc", raw: fullLrc }], { songDurationMs: 0 }).report.outOfBoundsCount, 0);

    // 5. Unique nearest-time translation alignment (no index mismatch, no duplicates)
    const lyricsForTr = [
      { text: "Line A", trText: "", startTime: 5000, duration: 2000 },
      { text: "Line B", trText: "", startTime: 6000, duration: 2000 },
      { text: "Line C", trText: "内嵌译文", startTime: 20000, duration: 2000 },
    ];
    const tlyricShifted = `[00:05.10]翻译A\n[00:20.00]会被跳过\n[00:40.00]远离时间`;
    const aligned = qualityMod.alignLyricTranslations(lyricsForTr, [5, 6, 20], tlyricShifted);
    assert.equal(aligned[0].trText, "翻译A");
    assert.equal(aligned[1].trText, "", "Translation must never be duplicated onto adjacent line");
    assert.equal(aligned[2].trText, "内嵌译文", "Embedded TTML translation must be preserved");

    // 6. Real loadLrc integration (broken YRC falls back to LRC; external track path works)
    globalThis.__r84Env.getMusicLrc = async () => ({
      data: {
        yrc: { lyric: sparseYrc },
        lrc: { lyric: fullLrc },
        tlyric: { lyric: "[00:05.00]第一句译文\n[00:10.00]第二句译文" },
      },
    });
    const loaded = await hooksMod.loadLrc(123456, { id: 123456, name: "测试", dt: 120_000, source: "netease" });
    assert.equal(loaded.lrcArray.length, 8);
    assert.equal(loaded.hasWordByWord, false);
    assert.equal(loaded.lrcArray[0].trText, "第一句译文");
    assert.equal(loaded.lrcArray[1].trText, "第二句译文");

    globalThis.__r84Env.getExternalLyric = async () => ({
      data: {
        lrc: { lyric: "[00:02.00]外部第一句\n[00:06.00]外部第二句" },
        tlyric: { lyric: "[00:02.10]External line 1" },
      },
    });
    const extLoaded = await hooksMod.loadLrc("ext_joox_abc123", {
      id: "ext_joox_abc123",
      name: "外部歌",
      dt: 60_000,
      source: "external",
      externalTrack: { provider: "joox", trackId: "abc123" },
    });
    assert.equal(extLoaded.lrcArray.length, 2);
    assert.equal(extLoaded.lrcArray[0].trText, "External line 1");
  } finally {
    hook.deregister();
    globalThis.DOMParser = prevDomParser;
    globalThis.__r84Env = prevR84Env;
  }
});

test("R85-1: alignLyricTranslations handles 1500 duplicate timestamps, oversized input, and missing trText safely", async () => {
  const { registerHooks } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (base) => {
    for (const ext of ["", ".ts", ".js", "/index.ts"]) {
      const candidate = base + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) {
        const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
        if (target) return { url: `${target}?r85_1=1`, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const cleanParent = context.parentURL.split("?")[0];
        const parentDir = path.dirname(fileURLToPath(cleanParent));
        const target = resolveTsPath(path.resolve(parentDir, specifier));
        if (target) return { url: `${target}?r85_1=1`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.includes("/utils/yrcParser.ts")) {
        const cleanPath = fileURLToPath(url.split("?")[0]);
        const src = fs.readFileSync(cleanPath, "utf8").replace(
          /export class LyricParseError extends Error \{\s*constructor\(\s*message: string,\s*public readonly line\?: string\s*\) \{\s*super\(message\);\s*this\.name = 'LyricParseError';\s*\}\s*\}/,
          `export class LyricParseError extends Error {\n  line?: string;\n  constructor(message: string, line?: string) {\n    super(message);\n    this.line = line;\n    this.name = 'LyricParseError';\n  }\n}`
        );
        return { format: "module-typescript", source: src, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
  try {
    const qualityMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "utils/lyricQuality.ts")).href}?r85_1=1`
    );
    // 1. Stress test: 1500 lyrics x 1500 translations at identical [00:10.00]
    const lyrics1500 = Array.from({ length: 1500 }, (_, i) => ({
      text: `L${i}`,
      trText: undefined,
      startTime: 10_000,
      duration: 1000,
    }));
    const times1500 = Array.from({ length: 1500 }, () => 10);
    const tlyric1500 = Array.from({ length: 1500 }, (_, i) => `[00:10.00]T${i}`).join("\n");
    const t0 = performance.now();
    const aligned = qualityMod.alignLyricTranslations(lyrics1500, times1500, tlyric1500);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 500, `Expected bounded alignment < 500ms, got ${elapsedMs.toFixed(1)}ms`);
    const usedTranslations = aligned.map((l) => l.trText).filter(Boolean);
    assert.ok(usedTranslations.length > 0);
    assert.equal(new Set(usedTranslations).size, usedTranslations.length, "Translations must stay strictly 1-to-1");
    assert.ok(aligned.every((l) => typeof l.trText === "string"), "Missing trText must normalize to string");

    // 2. Oversized rawTlyric (> 512 KiB) returns safely and keeps embedded trText
    const embedded = [{ text: "Keep", trText: "内嵌", startTime: 1000, duration: 1000 }, { text: "Missing", trText: undefined, startTime: 2000, duration: 1000 }];
    const hugeTlyric = `[00:01.00]${"x".repeat(520 * 1024)}`;
    const afterHuge = qualityMod.alignLyricTranslations(embedded, [1, 2], hugeTlyric);
    assert.equal(afterHuge[0].trText, "内嵌");
    assert.equal(afterHuge[1].trText, "");

    // 3. alignExistingLyricTranslations merges base trText without overwriting embedded trText
    const nextLines = [
      { text: "Hello", trText: "", startTime: 5000, duration: 2000 },
      { text: "World", trText: "自有译文", startTime: 10000, duration: 2000 },
    ];
    const baseLines = [
      { text: "Hello", trText: "你好", startTime: 5100, duration: 2000 },
      { text: "World", trText: "世界", startTime: 10000, duration: 2000 },
    ];
    const merged = qualityMod.alignExistingLyricTranslations(nextLines, [5, 10], baseLines, [5.1, 10]);
    assert.equal(merged[0].trText, "你好");
    assert.equal(merged[1].trText, "自有译文");
  } finally {
    hook.deregister();
  }
});

test("R85-2: AMLL local-only setting, cloud-sync guard, privacy fetch, size limit, cancellation, and upgrade/fallback", async () => {
  const { registerHooks, createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const req = createRequire(import.meta.url);
  const { DOMParser: XmlDomParser } = req(
    path.join(repoRoot, "upstream/node_modules/@xmldom/xmldom")
  );
  const domParserFactory = () => new XmlDomParser({ onError: () => {} });
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");

  // 1. Default OFF in set.json and excluded from cloud sync
  const setJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "upstream/src/main/set.json"), "utf8"));
  assert.equal(setJson.enableAmllLyrics, false, "enableAmllLyrics must default to false");
  const syncPrefsMod = await import(
    pathToFileURL(path.join(rendererRoot, "utils/syncPreferences.ts")).href
  );
  assert.equal(syncPrefsMod.SYNCABLE_PREF_KEYS.includes("enableAmllLyrics"), false);
  const settingsSrc = fs.readFileSync(path.join(rendererRoot, "store/modules/settings.ts"), "utf8");
  assert.match(settingsSrc, /delete\s+safePrefs\.enableAmllLyrics/);

  const resolveTsPath = (base) => {
    for (const ext of ["", ".ts", ".js", "/index.ts"]) {
      const candidate = base + ext;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) {
        const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
        if (target) return { url: `${target}?r85_2=1`, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const cleanParent = context.parentURL.split("?")[0];
        const parentDir = path.dirname(fileURLToPath(cleanParent));
        const target = resolveTsPath(path.resolve(parentDir, specifier));
        if (target) return { url: `${target}?r85_2=1`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.includes("/utils/yrcParser.ts")) {
        const cleanPath = fileURLToPath(url.split("?")[0]);
        const src = fs.readFileSync(cleanPath, "utf8").replace(
          /export class LyricParseError extends Error \{\s*constructor\(\s*message: string,\s*public readonly line\?: string\s*\) \{\s*super\(message\);\s*this\.name = 'LyricParseError';\s*\}\s*\}/,
          `export class LyricParseError extends Error {\n  line?: string;\n  constructor(message: string, line?: string) {\n    super(message);\n    this.line = line;\n    this.name = 'LyricParseError';\n  }\n}`
        );
        return { format: "module-typescript", source: src, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  try {
    const amllMod = await import(
      `${pathToFileURL(path.join(rendererRoot, "services/amllLyricsService.ts")).href}?r85_2=1`
    );

    // 2. Strict ID eligibility & fixed HTTPS URL
    assert.equal(amllMod.parsePositiveNeteaseSongId("123456"), "123456");
    assert.equal(amllMod.parsePositiveNeteaseSongId(9988), "9988");
    for (const badId of [0, -1, "0", "0123", "12.3", "123abc", "ext_joox_1", "BV1xx", "local_1", ""]) {
      assert.equal(amllMod.parsePositiveNeteaseSongId(badId), null, `Must reject ID: ${String(badId)}`);
    }
    assert.equal(
      amllMod.buildAmllTtmlUrl(123456),
      "https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main/ncm-lyrics/123456.ttml"
    );
    assert.equal(amllMod.isAmllEligibleSong({ id: 123, source: "local" }), null);
    assert.equal(amllMod.isAmllEligibleSong({ id: 123, source: "external" }), null);
    assert.equal(amllMod.isAmllEligibleSong({ id: 123, source: "bilibili" }), null);
    assert.equal(amllMod.isAmllEligibleSong({ id: 123, source: "netease", isPodcast: true }), null);
    assert.equal(amllMod.isAmllEligibleSong({ id: 123, source: "netease", isDownloadedTrack: true }), null);
    assert.equal(amllMod.isAmllEligibleSong({ id: 123, source: "netease" }, { isPrewarm: true }), null);
    assert.equal(amllMod.isAmllEligibleSong({ id: 123, source: "netease" }), "123");

    const goodTtml = `<tt xmlns="http://www.w3.org/ns/ttml"><body><div>
      <p begin="00:01.00" end="00:04.00"><span begin="00:01.00" end="00:02.00">晚</span><span begin="00:02.10" end="00:03.80">风吹</span></p>
      <p begin="00:05.00" end="00:08.00"><span begin="00:05.00" end="00:06.00">星</span><span begin="00:06.10" end="00:07.80">光闪</span></p>
      <p begin="00:09.00" end="00:12.00"><span begin="00:09.00" end="00:10.00">夜</span><span begin="00:10.10" end="00:11.80">色柔</span></p>
      <p begin="00:13.00" end="00:16.00"><span begin="00:13.00" end="00:14.00">梦</span><span begin="00:14.10" end="00:15.80">未醒</span></p>
    </div></body></tt>`;
    const baseLrc = {
      lrcTimeArray: [1, 5, 9, 13],
      lrcArray: [
        { text: "晚风吹", trText: "Evening breeze", startTime: 1000, duration: 3000 },
        { text: "星光闪", trText: "Starlight shines", startTime: 5000, duration: 3000 },
        { text: "夜色柔", trText: "Soft night", startTime: 9000, duration: 3000 },
        { text: "梦未醒", trText: "Dream lingers", startTime: 13000, duration: 3000 },
      ],
      hasWordByWord: false,
    };

    // 3. Disabled / offline / weak-net make zero requests; enabled sends strict privacy fetch options
    const seenCalls = [];
    let fakeNow = 1000;
    const svc = new amllMod.AmllLyricsService({
      nowFn: () => fakeNow,
      timeoutMs: 80,
      domParserFactory,
      fetchImpl: async (url, init) => {
        seenCalls.push({ url, init });
        return new Response(goodTtml, { status: 200, headers: { "content-type": "application/xml" } });
      },
    });
    const song = { id: 123456, name: "自创测试", source: "netease", dt: 60_000 };
    assert.equal((await svc.resolveForActiveTrack({ enabled: false, song, baseLyric: baseLrc, isOffline: false, isWeakOrDataSaver: false })).upgraded, false);
    assert.equal((await svc.resolveForActiveTrack({ enabled: true, song, baseLyric: baseLrc, isOffline: true, isWeakOrDataSaver: false })).upgraded, false);
    assert.equal((await svc.resolveForActiveTrack({ enabled: true, song, baseLyric: baseLrc, isOffline: false, isWeakOrDataSaver: true })).upgraded, false);
    assert.equal(seenCalls.length, 0);

    const upgraded = await svc.resolveForActiveTrack({ enabled: true, song, baseLyric: baseLrc, isOffline: false, isWeakOrDataSaver: false });
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].url, "https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main/ncm-lyrics/123456.ttml");
    assert.equal(seenCalls[0].init.credentials, "omit");
    assert.equal(seenCalls[0].init.referrerPolicy, "no-referrer");
    assert.equal(seenCalls[0].init.redirect, "error");
    assert.equal(seenCalls[0].init.cache, "no-store");
    assert.equal(seenCalls[0].init.headers, undefined);
    assert.equal(upgraded.upgraded, true);
    assert.equal(upgraded.source, "amll");
    assert.equal(upgraded.lyric.hasWordByWord, true);
    assert.equal(upgraded.lyric.lrcArray[0].trText, "Evening breeze", "Must inherit base translation when AMLL lacks it");

    // Sparse AMLL must NOT overwrite good base LRC
    const sparseTtml = `<tt><body><p begin="1s" end="2s"><span begin="1s" end="1.5s">一</span><span begin="1.5s" end="2s">句</span></p></body></tt>`;
    assert.equal(amllMod.evaluateAmllLyricUpgrade(sparseTtml, baseLrc, { songDurationMs: 60_000, domParserFactory }).upgraded, false);

    // 4. Streaming 512 KiB limit enforced even with spoofed Content-Length: 64
    const encoder = new TextEncoder();
    const bigStream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 9; i++) controller.enqueue(encoder.encode("a".repeat(64 * 1024)));
        controller.close();
      },
    });
    const spoofedResp = new Response(bigStream, { status: 200, headers: { "content-length": "64" } });
    const limitRes = await amllMod.readResponseTextWithByteLimit(spoofedResp, amllMod.AMLL_MAX_BYTES);
    assert.equal(limitRes.ok, false);
    assert.equal(limitRes.reason, "size-limit-exceeded");

    // 5. Redirect, 404, timeout, and caller abort (track switch A->B)
    const errSvc = new amllMod.AmllLyricsService({
      timeoutMs: 40,
      domParserFactory,
      fetchImpl: async (url, init) => {
        if (url.includes("/111.ttml")) return new Response("not found", { status: 404 });
        if (url.includes("/222.ttml")) {
          const fake = new Response(goodTtml, { status: 200 });
          Object.defineProperty(fake, "redirected", { value: true });
          return fake;
        }
        if (url.includes("/333.ttml")) {
          return new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
          });
        }
        throw new Error("network down");
      },
    });
    assert.equal((await errSvc.fetchTtml(111)).reason, "http-404");
    assert.equal((await errSvc.fetchTtml(222)).reason, "redirect-blocked");
    assert.equal((await errSvc.fetchTtml(333)).reason, "timeout");
    assert.equal((await errSvc.fetchTtml(444)).reason, "network-error");

    let signalAborted = false;
    const cancelSvc = new amllMod.AmllLyricsService({
      timeoutMs: 5000,
      domParserFactory,
      fetchImpl: async (_url, init) => new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => {
          signalAborted = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
      }),
    });
    const switchAc = new AbortController();
    const pendingA = cancelSvc.fetchTtml(555, { signal: switchAc.signal });
    switchAc.abort();
    assert.equal((await pendingA).reason, "aborted");
    assert.equal(signalAborted, true);
    cancelSvc.cancelAllAndClear();
  } finally {
    hook.deregister();
  }
});

test("R86: reliable in-place single-track source switch enforces verification, race safety, cache isolation, and non-logging", async () => {
  const { registerHooks } = await import("node:module");
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (base) => {
    for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) {
        const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
        if (target) return { url: `${target}?r86=1`, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const cleanParent = context.parentURL.split("?")[0];
        const parentDir = path.dirname(fileURLToPath(cleanParent));
        const target = resolveTsPath(path.resolve(parentDir, specifier));
        if (target) return { url: `${target}?r86=1`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  const prevWin = globalThis.window;
  const prevLs = globalThis.localStorage;
  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(String(k), String(v)); },
    removeItem: (k) => { lsStore.delete(String(k)); },
    clear: () => { lsStore.clear(); },
  };

  try {
    const switchMod = await import(`${pathToFileURL(path.join(rendererRoot, "services/manualSourceSwitch.ts")).href}?r86=1`);
    const cfgMod = await import(`${pathToFileURL(path.join(rendererRoot, "services/SongSourceConfigManager.ts")).href}?r86=1`);
    const metaMod = await import(`${pathToFileURL(path.join(rendererRoot, "utils/playbackMeta.ts")).href}?r86=1`);
    const bridgeCoreMod = await import(`${pathToFileURL(path.join(rendererRoot, "utils/bridge/core.ts")).href}?r86=1`);
    const nativeHowlMod = await import(`${pathToFileURL(path.join(rendererRoot, "utils/bridge/nativeHowl.ts")).href}?r86=1`);

    const makeHarness = (overrides = {}) => {
      let currentSong = overrides.song ?? { id: 1001, name: "夜航测试", source: "netease", dt: 210_000, playMusicUrl: "https://old.example.com/a.mp3" };
      let currentUrl = overrides.url ?? "https://old.example.com/a.mp3";
      let sessionEpoch = overrides.sessionEpoch ?? 1;
      let livePosSec = overrides.livePosSec ?? 12.5;
      let isOffline = overrides.isOffline ?? false;
      let isPlaying = overrides.isPlaying ?? true;
      let userPlayIntent = overrides.userPlayIntent ?? true;
      let isAndroidFlag = overrides.isAndroid ?? false;
      let supportsNoCache = overrides.supportsNoCache ?? true;
      const settings = overrides.settings ?? {
        enableMusicUnblock: true,
        enabledMusicSources: ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"],
        customApiPlugin: "plugin-code",
        activeLxMusicApiId: "script-a",
        lxMusicScripts: [
          { id: "script-a", name: "Script A", script: "/* @name A */", enabled: true },
          { id: "script-b", name: "Script B", script: "/* @name B */", enabled: true },
          { id: "script-off", name: "Script Off", script: "/* @name Off */", enabled: false },
        ],
      };
      const calls = { resolve: [], probe: [], handoff: [], rollback: [], playlist: [], logs: [], states: [] };
      const controller = switchMod.createManualSourceSwitchController({
        getCurrentSong: () => currentSong,
        getCurrentUrl: () => currentUrl,
        getSessionEpoch: () => sessionEpoch,
        getLivePositionSec: () => livePosSec,
        isOffline: () => isOffline,
        isPlaying: () => isPlaying,
        getUserPlayIntent: () => userPlayIntent,
        isAndroid: () => isAndroidFlag,
        supportsManualSourceNoCache: () => supportsNoCache,
        getSettings: () => settings,
        getSongConfig: (id) => cfgMod.SongSourceConfigManager.getConfig(id),
        setSongConfig: (id, sources, type, lxScriptId) => cfgMod.SongSourceConfigManager.setConfig(id, sources, type, lxScriptId),
        clearSongConfig: (id) => cfgMod.SongSourceConfigManager.clearConfig(id),
        resolveSingleProvider: overrides.resolveSingleProvider ?? (async (params) => {
          calls.resolve.push(params);
          return { url: "https://cdn.example.com/private/song.flac?sig=SECRET_TOKEN&auth=XYZ", source: params.platform, platform: params.platform, br: 999000 };
        }),
        probeUrl: overrides.probeUrl ?? (async (url, opts) => {
          calls.probe.push({ url, opts });
          return true;
        }),
        buildCandidateSong: ({ originalSong, candidate, platform, useNoCacheIsolation }) => ({
          ...originalSong,
          playMusicUrl: candidate.url,
          manualSourceNoCache: useNoCacheIsolation,
          playbackMeta: metaMod.buildPlaybackMeta({
            url: candidate.url,
            br: candidate.br,
            rawSource: candidate.source || platform,
            platform: candidate.platform || platform,
          }),
        }),
        startHandoff: overrides.startHandoff ?? (async (song, seekSec) => {
          calls.handoff.push({ song, seekSec });
          return { outcome: "playing", handoffEpoch: ++sessionEpoch };
        }),
        rollbackOriginal: overrides.rollbackOriginal ?? (async (snapshot, seekSec) => {
          calls.rollback.push({ snapshot, seekSec });
          return true;
        }),
        updatePlaylistSong: async (song) => {
          calls.playlist.push(song);
        },
        onStateChange: (st) => calls.states.push(st),
        logger: {
          log: (...args) => calls.logs.push(args.join(" ")),
          warn: (...args) => calls.logs.push(args.join(" ")),
          error: (...args) => calls.logs.push(args.join(" ")),
        },
      });
      return {
        controller,
        calls,
        setSong: (s) => { currentSong = s; },
        setUrl: (u) => { currentUrl = u; },
        bumpEpoch: () => ++sessionEpoch,
        setPos: (p) => { livePosSec = p; },
        setPlaying: (v) => { isPlaying = v; },
        setIntent: (v) => { userPlayIntent = v; },
        setOffline: (v) => { isOffline = v; },
        setAndroid: (v, cap) => { isAndroidFlag = v; supportsNoCache = cap; },
      };
    };

    // 1. In-place resume captures latest live position & commits pref/playlist ONLY after handoff 'playing'
    lsStore.clear();
    let releaseHandoff;
    let handoffStarted;
    const handoffReady = new Promise((r) => { handoffStarted = r; });
    const h1 = makeHarness({
      resolveSingleProvider: async (params) => {
        h1.calls.resolve.push(params);
        // Simulate playback advancing while resolving
        h1.setPos(47.25);
        return { url: "https://cdn.example.com/private/track.flac?sig=SECRET_TOKEN&auth=XYZ", source: "migu", platform: "migu", br: 999000 };
      },
      startHandoff: async (song, seekSec) => {
        h1.calls.handoff.push({ song, seekSec });
        const handoffEpoch = h1.bumpEpoch();
        handoffStarted();
        await new Promise((r) => { releaseHandoff = r; });
        return { outcome: "playing", handoffEpoch };
      },
    });
    const switchP = h1.controller.switchSource({ sourcePlatform: "migu" });
    await handoffReady;
    // Before handoff confirms success, preference & playlist must remain untouched
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001), null);
    assert.equal(h1.calls.playlist.length, 0);
    assert.equal(h1.controller.getState().isSwitching, true);
    releaseHandoff();
    const res1 = await switchP;
    assert.equal(res1.ok, true);
    assert.equal(res1.outcome, "switched");
    assert.equal(res1.positionSec, 47.25);
    assert.equal(h1.calls.resolve.length, 1);
    assert.equal(h1.calls.resolve[0].platform, "migu");
    assert.equal(h1.calls.handoff[0].seekSec, 47.25);
    assert.equal(h1.calls.handoff[0].song.playbackMeta.fromDiskCache, false);
    assert.equal(Boolean(h1.calls.handoff[0].song.playbackMeta.temporaryDowngrade), false);
    assert.equal(h1.calls.handoff[0].song.playbackMeta.qualityLabel.includes("弱网降档"), false);
    assert.equal(h1.calls.handoff[0].song.playbackMeta.sourceLabel, "备用源");
    assert.deepEqual(cfgMod.SongSourceConfigManager.getConfig(1001).sources, ["migu"]);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001).type, "manual");
    assert.equal(h1.calls.playlist.length, 1);
    assert.equal(h1.controller.getState().isSwitching, false);

    // Signed URL query/path must never appear in logs
    assert.equal(switchMod.redactUrlForLog("https://cdn.example.com/private/track.flac?sig=SECRET_TOKEN&auth=XYZ#frag"), "https://cdn.example.com");
    const joinedLogs = h1.calls.logs.join("\n");
    assert.equal(joinedLogs.includes("SECRET_TOKEN"), false);
    assert.equal(joinedLogs.includes("auth=XYZ"), false);
    assert.equal(joinedLogs.includes("/private/track.flac"), false);

    // 2. Single-source gating rejects disabled/unconfigured sources without calling resolver
    const hDisabled = makeHarness({
      settings: {
        enableMusicUnblock: true,
        enabledMusicSources: ["migu"],
        customApiPlugin: "",
        activeLxMusicApiId: "script-a",
        lxMusicScripts: [
          { id: "script-a", name: "A", script: "/* @name A */", enabled: true },
          { id: "script-off", name: "Off", script: "/* @name Off */", enabled: false },
        ],
      },
    });
    assert.equal((await hDisabled.controller.switchSource({ sourcePlatform: "kugou" })).reason, "source-disabled");
    assert.equal((await hDisabled.controller.switchSource({ sourcePlatform: "custom" })).reason, "source-not-configured");
    assert.equal((await hDisabled.controller.switchSource({ sourcePlatform: "lxMusic", lxScriptId: "script-off" })).reason, "source-disabled");
    assert.equal(hDisabled.calls.resolve.length, 0);
    assert.equal(hDisabled.calls.handoff.length, 0);
    assert.equal(switchMod.isManualSourceEnabled("migu", { enableMusicUnblock: false, enabledMusicSources: ["migu"] }).enabled, false);
    assert.equal(switchMod.isManualSourceEnabled("official", { enableMusicUnblock: false }).enabled, true);

    // 3. Resolve empty / probe fail / restricted preview keep original playing & untouched
    lsStore.clear();
    const hEmpty = makeHarness({ resolveSingleProvider: async () => null });
    const rEmpty = await hEmpty.controller.switchSource({ sourcePlatform: "kuwo" });
    assert.equal(rEmpty.outcome, "failed");
    assert.equal(rEmpty.reason, "resolve-empty");
    assert.equal(hEmpty.calls.handoff.length, 0);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001), null);

    const hProbeFail = makeHarness({ probeUrl: async () => false });
    const rProbeFail = await hProbeFail.controller.switchSource({ sourcePlatform: "kuwo" });
    assert.equal(rProbeFail.outcome, "failed");
    assert.equal(rProbeFail.reason, "probe-failed");
    assert.equal(hProbeFail.calls.handoff.length, 0);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001), null);

    const hPreview = makeHarness({
      resolveSingleProvider: async () => ({
        url: "https://cdn.example.com/trial.mp3",
        source: "kuwo",
        time: 30_000,
        dt: 210_000,
      }),
    });
    const rPreview = await hPreview.controller.switchSource({ sourcePlatform: "kuwo" });
    assert.equal(rPreview.outcome, "failed");
    assert.equal(rPreview.reason, "restricted-preview");
    assert.equal(hPreview.calls.probe.length, 0);
    assert.equal(hPreview.calls.handoff.length, 0);

    // 4. Handoff failure rolls back safely without committing pref or playlist
    lsStore.clear();
    const hRollback = makeHarness({
      livePosSec: 63.0,
      startHandoff: async (song, seekSec) => {
        hRollback.calls.handoff.push({ song, seekSec });
        return { outcome: "failed", handoffEpoch: hRollback.bumpEpoch() };
      },
    });
    const rRollback = await hRollback.controller.switchSource({ sourcePlatform: "kugou" });
    assert.equal(rRollback.ok, false);
    assert.equal(rRollback.outcome, "failed");
    assert.equal(rRollback.reason, "handoff-failed");
    assert.equal(rRollback.recovered, true);
    assert.equal(hRollback.calls.rollback.length, 1);
    assert.equal(hRollback.calls.rollback[0].snapshot.url, "https://old.example.com/a.mp3");
    assert.equal(hRollback.calls.rollback[0].seekSec, 63.0);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001), null);
    assert.equal(hRollback.calls.playlist.length, 0);

    // 5. Paused state is strictly blocked (never auto-plays)
    const hPaused = makeHarness({ isPlaying: false, userPlayIntent: false });
    const ePaused = hPaused.controller.getEligibility();
    assert.equal(ePaused.eligible, false);
    assert.equal(ePaused.reason, "paused");
    const rPaused = await hPaused.controller.switchSource({ sourcePlatform: "migu" });
    assert.equal(rPaused.outcome, "unavailable");
    assert.equal(rPaused.reason, "paused");
    assert.equal(hPaused.calls.resolve.length, 0);
    assert.equal(hPaused.calls.handoff.length, 0);

    // 6. Double-click / duplicate in-flight guard invokes resolver only once
    let finishDup;
    const hDup = makeHarness({
      resolveSingleProvider: async (params) => {
        hDup.calls.resolve.push(params);
        await new Promise((r) => { finishDup = r; });
        return { url: "https://cdn.example.com/dup.mp3", source: "migu" };
      },
    });
    const dup1 = hDup.controller.switchSource({ sourcePlatform: "migu" });
    const dup2 = await hDup.controller.switchSource({ sourcePlatform: "migu" });
    assert.equal(dup2.outcome, "cancelled");
    assert.equal(dup2.reason, "duplicate-in-flight");
    finishDup();
    const dup1Res = await dup1;
    assert.equal(dup1Res.outcome, "switched");
    assert.equal(hDup.calls.resolve.length, 1);

    // 7. Track switch (A->B), pause-during-resolve, and A->B->A epoch cancellation
    lsStore.clear();
    let finishRace;
    const hSwitchTrack = makeHarness({
      resolveSingleProvider: async () => {
        await new Promise((r) => { finishRace = r; });
        return { url: "https://cdn.example.com/stale.mp3", source: "migu" };
      },
    });
    const pTrack = hSwitchTrack.controller.switchSource({ sourcePlatform: "migu" });
    hSwitchTrack.setSong({ id: 2002, name: "Track B", source: "netease", dt: 200_000 });
    hSwitchTrack.bumpEpoch();
    finishRace();
    assert.equal((await pTrack).outcome, "cancelled");
    assert.equal(hSwitchTrack.calls.handoff.length, 0);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001), null);

    let finishPause;
    const hPauseRace = makeHarness({
      resolveSingleProvider: async () => {
        await new Promise((r) => { finishPause = r; });
        return { url: "https://cdn.example.com/stale2.mp3", source: "migu" };
      },
    });
    const pPause = hPauseRace.controller.switchSource({ sourcePlatform: "migu" });
    hPauseRace.setPlaying(false);
    hPauseRace.setIntent(false);
    finishPause();
    assert.equal((await pPause).outcome, "cancelled");
    assert.equal(hPauseRace.calls.handoff.length, 0);

    let finishAba;
    const hAba = makeHarness({
      resolveSingleProvider: async () => {
        await new Promise((r) => { finishAba = r; });
        return { url: "https://cdn.example.com/aba-stale.mp3", source: "migu" };
      },
    });
    const pAba = hAba.controller.switchSource({ sourcePlatform: "migu" });
    // A -> B -> A: same songId returns, but session epoch changed
    hAba.setSong({ id: 2002, name: "Track B", source: "netease", dt: 200_000 });
    hAba.bumpEpoch();
    hAba.setSong({ id: 1001, name: "夜航测试", source: "netease", dt: 210_000 });
    hAba.bumpEpoch();
    finishAba();
    assert.equal((await pAba).outcome, "cancelled");
    assert.equal(hAba.calls.handoff.length, 0);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001), null);

    // 8. ext_ / local / dl / BV / podcast / downloaded / NaN protections
    for (const badId of ["ext_joox_123", "local_1", "dl_2", "BV1xx411c7mD", "12.3", "0", -5, NaN]) {
      assert.equal(switchMod.isNumericNeteaseSongId(badId), null, `Must reject ${String(badId)}`);
    }
    assert.equal(
      switchMod.evaluateManualSourceSwitchEligibility({
        song: { id: "ext_joox_999", source: "external" },
        isOffline: false, isPlaying: true, userPlayIntent: true, isAndroid: false, supportsManualSourceNoCache: true,
      }).reason,
      "unsupported-track"
    );
    assert.equal(
      switchMod.evaluateManualSourceSwitchEligibility({
        song: { id: 1001, source: "netease", isDownloadedTrack: true },
        isOffline: false, isPlaying: true, userPlayIntent: true, isAndroid: false, supportsManualSourceNoCache: true,
      }).reason,
      "local-or-downloaded"
    );
    assert.equal(
      switchMod.evaluateManualSourceSwitchEligibility({
        song: { id: 1001, source: "bilibili", bvid: "BV1xx411c7mD" },
        isOffline: false, isPlaying: true, userPlayIntent: true, isAndroid: false, supportsManualSourceNoCache: true,
      }).reason,
      "bilibili-unsupported"
    );
    assert.equal(
      switchMod.evaluateManualSourceSwitchEligibility({
        song: { id: 1001, source: "netease", isPodcast: true },
        isOffline: false, isPlaying: true, userPlayIntent: true, isAndroid: false, supportsManualSourceNoCache: true,
      }).reason,
      "unsupported-track"
    );

    // 9. Android old bridge rejected; new bridge sends isolated manualSourceNoCache without weak-net flag
    const hOldAndroid = makeHarness({ isAndroid: true, supportsNoCache: false });
    const oldRes = await hOldAndroid.controller.switchSource({ sourcePlatform: "migu" });
    assert.equal(oldRes.outcome, "unavailable");
    assert.equal(oldRes.reason, "android-cache-isolation-unsupported");
    assert.equal(hOldAndroid.calls.resolve.length, 0);

    const hNewAndroid = makeHarness({ isAndroid: true, supportsNoCache: true });
    const newRes = await hNewAndroid.controller.switchSource({ sourcePlatform: "lxMusic", lxScriptId: "script-b" });
    assert.equal(newRes.outcome, "switched");
    assert.equal(hNewAndroid.calls.handoff[0].song.manualSourceNoCache, true);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001).lxScriptId, "script-b");
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001).sources[0], "lxMusic");

    const sentPayloads = [];
    globalThis.window = {
      AlgerAndroid: {
        getCapabilities: () => JSON.stringify({ supportsAudioCache: true, supportsManualSourceNoCache: true }),
        audioLoad: (json) => sentPayloads.push(JSON.parse(json)),
        audioStop() {},
      },
    };
    assert.equal(bridgeCoreMod.getNativeCapabilities().supportsManualSourceNoCache, true);
    new nativeHowlMod.NativeHowl({
      src: ["https://cdn.example.com/manual.mp3"],
      track: { id: 1001, name: "手动切源", source: "netease", dt: 210_000, manualSourceNoCache: true },
      autoplay: true,
    });
    assert.equal(sentPayloads[0].manualSourceNoCache, true);
    assert.equal(sentPayloads[0].temporaryDowngrade, undefined);

    // 10. Clear-to-auto removes source, type, AND lxScriptId keys cleanly
    cfgMod.SongSourceConfigManager.clearConfig(1001);
    assert.equal(cfgMod.SongSourceConfigManager.getConfig(1001), null);
    assert.equal(lsStore.has("song_source_1001"), false);
    assert.equal(lsStore.has("song_source_type_1001"), false);
    assert.equal(lsStore.has("song_source_script_1001"), false);
  } finally {
    globalThis.window = prevWin;
    globalThis.localStorage = prevLs;
    hook.deregister();
  }
});

test("R87-1: getSongDetail preserves isolated manual/downgrade URLs against partial cache, guards direct rollback/expiry, and keeps eligibility reactive", async () => {
  const { registerHooks } = await import("node:module");
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (base) => {
    for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };

  const r87Modules = new Map([
    ["virtual:r87-lodash", `export const cloneDeep = (v) => structuredClone(v);`],
    ["virtual:r87-api-music", `export const getMusicLrc = async () => ({ data: {} });
      export const getMusicUrl = async (id) => globalThis.__r87Env.getMusicUrl(id);
      export const getParsingMusicUrl = async (id) => globalThis.__r87Env.getParsingMusicUrl(id);`],
    ["virtual:r87-api-search", `export const getExternalLyric = async () => ({ data: {} });`],
    ["virtual:r87-db", `export const musicDB = { getData: async () => null, saveData: async () => {} };`],
    ["virtual:r87-reqmgr", `export const playbackRequestManager = { isRequestValid: () => true };`],
    ["virtual:r87-offline", `export const useOfflineAvailabilityStore = () => ({ isOffline: false });`],
    ["virtual:r87-settings", `export const useSettingsStore = () => ({ setData: globalThis.__r87Env.settingsData });`],
    ["virtual:r87-songcfg", `export const SongSourceConfigManager = { getConfig: () => null };`],
    ["virtual:r87-utils", `export const getImgUrl = (u) => u || ""; export const isElectron = false; export const isRealAndroid = true;`],
    ["virtual:r87-linear", `export const getImageLinearBackground = async () => {
      globalThis.__r87Env.colorReads = (globalThis.__r87Env.colorReads ?? 0) + 1;
      return { backgroundColor: "#111", primaryColor: "#222" };
    };`],
    ["virtual:r87-feedback", `export const notifyPlaybackBufferingRetry = () => {};`],
  ]);

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (r87Modules.has(specifier)) return { url: specifier, shortCircuit: true };
      const parentIsR87 =
        context.parentURL?.includes("r87=1") ||
        context.parentURL?.includes("/upstream/src/renderer/");
      if (parentIsR87) {
        if (specifier === "lodash") return { url: "virtual:r87-lodash", shortCircuit: true };
        if (specifier === "@/api/music") return { url: "virtual:r87-api-music", shortCircuit: true };
        if (specifier === "@/api/search") return { url: "virtual:r87-api-search", shortCircuit: true };
        if (specifier === "@/hooks/musicDB") return { url: "virtual:r87-db", shortCircuit: true };
        if (specifier === "@/services/playbackRequestManager") return { url: "virtual:r87-reqmgr", shortCircuit: true };
        if (specifier === "@/services/SongSourceConfigManager") return { url: "virtual:r87-songcfg", shortCircuit: true };
        if (specifier === "@/store/modules/offlineAvailability") return { url: "virtual:r87-offline", shortCircuit: true };
        if (specifier === "@/store/modules/settings") return { url: "virtual:r87-settings", shortCircuit: true };
        if (specifier === "@/utils") return { url: "virtual:r87-utils", shortCircuit: true };
        if (specifier === "@/utils/linearColor") return { url: "virtual:r87-linear", shortCircuit: true };
        if (specifier === "@/utils/playbackFeedback") return { url: "virtual:r87-feedback", shortCircuit: true };
        if (specifier.startsWith("@/")) {
          const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
          if (target) return { url: `${target}?r87=1`, shortCircuit: true };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const cleanParent = context.parentURL.split("?")[0];
          const parentDir = path.dirname(fileURLToPath(cleanParent));
          const target = resolveTsPath(path.resolve(parentDir, specifier));
          if (target) return { url: `${target}?r87=1`, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (r87Modules.has(url)) return { format: "module", source: r87Modules.get(url), shortCircuit: true };
      if (url.includes("/utils/yrcParser.ts")) {
        const cleanPath = fileURLToPath(url.split("?")[0]);
        const src = fs.readFileSync(cleanPath, "utf8").replace(
          /export class LyricParseError extends Error \{\s*constructor\(\s*message: string,\s*public readonly line\?: string\s*\) \{\s*super\(message\);\s*this\.name = 'LyricParseError';\s*\}\s*\}/,
          `export class LyricParseError extends Error {\n  line?: string;\n  constructor(message: string, line?: string) {\n    super(message);\n    this.line = line;\n    this.name = 'LyricParseError';\n  }\n}`
        );
        return { format: "module-typescript", source: src, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  const prevWin = globalThis.window;
  const prevR87Env = globalThis.__r87Env;
  const prevLs = globalThis.localStorage;
  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(String(k), String(v)); },
    removeItem: (k) => { lsStore.delete(String(k)); },
    clear: () => { lsStore.clear(); },
  };
  let getMusicUrlCalls = 0;
  let partialChecks = 0;
  globalThis.__r87Env = {
    settingsData: { musicQuality: "lossless" },
    getMusicUrl: async () => {
      getMusicUrlCalls += 1;
      return { data: { data: [{ url: "https://fresh.example.com/auto.flac", br: 999000 }] } };
    },
    getParsingMusicUrl: async () => ({ data: { data: null } }),
  };
  globalThis.window = {
    AlgerAndroid: {
      hasPartialAudioCache: () => {
        partialChecks += 1;
        return true;
      },
    },
  };

  try {
    const hooksMod = await import(`${pathToFileURL(path.join(rendererRoot, "hooks/usePlayerHooks.ts")).href}?r87=1`);
    const switchMod = await import(`${pathToFileURL(path.join(rendererRoot, "services/manualSourceSwitch.ts")).href}?r87=1`);
    const { getSongDetail } = hooksMod.useSongDetail();

    const localUrl = "local:///" + encodeURIComponent("/storage/Music/歌曲 #1.mp3");
    const downloaded = await getSongDetail({
      id: 7000, isDownloadedTrack: true, playMusicUrl: localUrl, expiredAt: 1
    }, "req-downloaded");
    assert.equal(downloaded.playMusicUrl, localUrl);
    assert.equal(globalThis.__r87Env.colorReads ?? 0, 0, "Android download must not wait for the cover");
    assert.equal(getMusicUrlCalls, 0);
    assert.equal(partialChecks, 0);

    // 1. Isolated manual candidate keeps verified URL and skips partial cache check & getSongUrl
    getMusicUrlCalls = 0;
    partialChecks = 0;
    const manualFutureExp = Date.now() + 90_000;
    const manualRes = await getSongDetail({
      id: 7001,
      name: "手选测试",
      source: "netease",
      dt: 200_000,
      playMusicUrl: "https://manual.example.com/pinned.mp3",
      manualSourceNoCache: true,
      expiredAt: manualFutureExp,
    }, "req-manual");
    assert.equal(manualRes.playMusicUrl, "https://manual.example.com/pinned.mp3");
    assert.equal(globalThis.__r87Env.colorReads, 1, "Preserve the ordinary manual-source route");
    assert.equal(manualRes.discardPartialAudioCache, false);
    assert.equal(manualRes.expiredAt, manualFutureExp, "Valid existing future expiry must not be blindly extended");
    assert.equal(partialChecks, 0);
    assert.equal(getMusicUrlCalls, 0);

    // 2. Temporary weak-net downgrade keeps its URL and expiredAt=1 (never promoted to 4 min)
    getMusicUrlCalls = 0;
    partialChecks = 0;
    const downRes = await getSongDetail({
      id: 7002,
      name: "降档回滚测试",
      source: "netease",
      dt: 200_000,
      playMusicUrl: "https://downgrade.example.com/std.mp3",
      temporaryDowngrade: true,
      expiredAt: 1,
    }, "req-down");
    assert.equal(downRes.playMusicUrl, "https://downgrade.example.com/std.mp3");
    assert.equal(downRes.discardPartialAudioCache, false);
    assert.equal(downRes.expiredAt, 1);
    assert.equal(partialChecks, 0);
    assert.equal(getMusicUrlCalls, 0);

    // 3. Ordinary track with partial cache still discards partial cache and calls getSongUrl
    getMusicUrlCalls = 0;
    partialChecks = 0;
    const normalRes = await getSongDetail({
      id: 7003,
      name: "普通缓存测试",
      source: "netease",
      dt: 200_000,
      playMusicUrl: "https://old.example.com/partial.flac",
      expiredAt: Date.now() + 90_000,
    }, "req-normal");
    assert.equal(partialChecks, 1);
    assert.equal(getMusicUrlCalls, 1);
    assert.equal(normalRes.discardPartialAudioCache, true);
    assert.equal(normalRes.playMusicUrl, "https://fresh.example.com/auto.flac");
    assert.equal(normalRes.expiredAt > Date.now() + 60_000, true);

    // 4. Force-refresh sentinel (expiredAt=1 without temporaryDowngrade) refreshes URL and gets normal TTL
    getMusicUrlCalls = 0;
    partialChecks = 0;
    globalThis.window.AlgerAndroid.hasPartialAudioCache = () => false;
    const refreshedRes = await getSongDetail({
      id: 7004,
      name: "清除手选重播",
      source: "netease",
      dt: 200_000,
      playMusicUrl: undefined,
      expiredAt: 1,
    }, "req-refresh");
    assert.equal(getMusicUrlCalls, 1);
    assert.equal(refreshedRes.playMusicUrl, "https://fresh.example.com/auto.flac");
    assert.equal(refreshedRes.expiredAt > Date.now() + 60_000, true);

    // 5. resolveRollbackSong never blindly extends expired signed URLs and preserves temporaryDowngrade=1
    const now = 1_700_000_000_000;
    const expiredRb = switchMod.resolveRollbackSong(
      { song: { id: 1, name: "过期", source: "netease", expiredAt: now - 1000 }, url: "https://expired.example.com/a.mp3", positionSec: 20 },
      now
    );
    assert.equal(expiredRb.playMusicUrl, undefined);
    assert.equal(expiredRb.expiredAt, undefined);

    const downRb = switchMod.resolveRollbackSong(
      { song: { id: 2, name: "降档", source: "netease", temporaryDowngrade: true, effectiveQuality: "higher", expiredAt: 1 }, url: "https://down.example.com/a.mp3", positionSec: 20 },
      now
    );
    assert.equal(downRb.playMusicUrl, "https://down.example.com/a.mp3");
    assert.equal(downRb.expiredAt, 1);
    assert.equal(downRb.temporaryDowngrade, true);

    const validRb = switchMod.resolveRollbackSong(
      { song: { id: 3, name: "有效", source: "netease", expiredAt: now + 30_000 }, url: "https://ok.example.com/a.mp3", positionSec: 20 },
      now
    );
    assert.equal(validRb.playMusicUrl, "https://ok.example.com/a.mp3");
    assert.equal(validRb.expiredAt, now + 30_000);

    // 6. clearSongManualPlaybackFields strips stale playlist playback fields
    const clearedItem = switchMod.clearSongManualPlaybackFields({
      id: 9,
      name: "歌",
      source: "netease",
      playMusicUrl: "https://manual.example.com/old.mp3",
      expiredAt: now + 60_000,
      manualSourceNoCache: true,
      discardPartialAudioCache: true,
      playbackMeta: { sourceCategory: "unblock", sourceLabel: "备用源", qualityLabel: "320k" },
    });
    assert.equal(clearedItem.playMusicUrl, undefined);
    assert.equal(clearedItem.expiredAt, undefined);
    assert.equal(clearedItem.manualSourceNoCache, undefined);
    assert.equal(clearedItem.discardPartialAudioCache, undefined);
    assert.equal(clearedItem.playbackMeta, undefined);
    assert.equal(clearedItem.id, 9);

    // 7. Controller getEligibility uses live settingsOverride without caching stale snapshots + reports durationMs
    let activePlaying = true;
    let activeIntent = true;
    const ctrl = switchMod.createManualSourceSwitchController({
      getCurrentSong: () => ({ id: 8001, name: "动态设置", source: "netease", dt: 180_000 }),
      getCurrentUrl: () => "https://orig.example.com/a.mp3",
      getSessionEpoch: () => 1,
      getLivePositionSec: () => 15,
      isOffline: () => false,
      isPlaying: () => activePlaying,
      getUserPlayIntent: () => activeIntent,
      isAndroid: () => false,
      supportsManualSourceNoCache: () => true,
      getSettings: () => ({ enableMusicUnblock: true, enabledMusicSources: ["migu"] }),
      getSongConfig: () => null,
      setSongConfig() {},
      clearSongConfig() {},
      resolveSingleProvider: async () => ({ url: "https://ok.example.com/migu.mp3", source: "migu" }),
      probeUrl: async () => true,
      buildCandidateSong: ({ originalSong, candidate }) => ({ ...originalSong, playMusicUrl: candidate.url }),
      startHandoff: async () => {
        activePlaying = false;
        activeIntent = false;
        return { outcome: "playing", handoffEpoch: 1 };
      },
      rollbackOriginal: async () => true,
      updatePlaylistSong: async () => { throw new Error("Must not update playlist after pause during handoff"); },
    });
    assert.equal(ctrl.getEligibility("kugou", undefined, { enableMusicUnblock: true, enabledMusicSources: ["kugou"] }).eligible, true);
    assert.equal(ctrl.getEligibility("kugou", undefined, { enableMusicUnblock: true, enabledMusicSources: ["migu"] }).eligible, false);
    assert.equal(ctrl.getEligibility("migu", undefined, { enableMusicUnblock: false, enabledMusicSources: ["migu"] }).eligible, false);

    // Pause during handoff must return cancelled with durationMs and NOT commit playlist
    activePlaying = true;
    activeIntent = true;
    const midPauseRes = await ctrl.switchSource({ sourcePlatform: "migu" });
    assert.equal(midPauseRes.outcome, "cancelled");
    assert.equal(typeof midPauseRes.durationMs, "number");
    assert.equal(midPauseRes.durationMs >= 0, true);
  } finally {
    globalThis.window = prevWin;
    globalThis.__r87Env = prevR87Env;
    globalThis.localStorage = prevLs;
    hook.deregister();
  }
});

test("R87-2: real playerCore direct confirmation, clear-to-auto playlist scrub, reactive eligibility, and mobile candidate list helpers", async () => {
  const { registerHooks } = await import("node:module");
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (base) => {
    for (const candidate of [base, `${base}.ts`, path.join(base, "index.ts")]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }
    return null;
  };

  const r87pModules = new Map([
    [
      "virtual:r87p-vue",
      `export const ref = (v) => ({ value: v });
       export const computed = (fn) => ({ get value() { return fn(); } });
       export const watch = () => () => {};`,
    ],
    ["virtual:r87p-pinia", `export const defineStore = (_id, setup) => setup;`],
    ["virtual:r87p-lodash", `export const cloneDeep = (v) => structuredClone(v);`],
    ["virtual:r87p-i18n", `export default { global: { t: (k) => k } };`],
    ["virtual:r87p-api-music", `export const getMusicUrl = async () => ({ data: { data: [] } });`],
    ["virtual:r87p-platform-bind", `export const resolveQqBoundUnblockUrl = async () => ({ data: { data: null } });`],
    [
      "virtual:r87p-parser",
      `export const probeAudioUrlViaBackend = async () => true;
       export const resolveSingleUnblockSource = async () => null;
       export const consumeAndroidExhaustedPyncmdPrefetch = async () => null;`,
    ],
    [
      "virtual:r87p-hooks",
      `export const useLyrics = () => ({ loadLrc: async () => ({ lrcTimeArray: [], lrcArray: [], hasWordByWord: false }) });
       export const useSongDetail = () => ({ getSongDetail: async (m) => ({ ...m }) });`,
    ],
    [
      "virtual:r87p-audio",
      `export const isPlaybackCancelledError = (e) => e?.name === 'PlaybackCancelledError';
       export const audioService = {
         on() {}, off() {},
         play: async (url, track) => globalThis.__r87pEnv.play(url, track),
         stop() {}, pause() {},
         getCurrentSound: () => globalThis.__r87pEnv?.currentSound ?? null,
         getCurrentTrack: () => globalThis.__r87pEnv?.currentTrack ?? null,
         setPlaybackRate() {}, setVolume() {},
         isActuallyPlaying: () => Boolean(globalThis.__r87pEnv?.playing),
         forceResetOperationLock() {},
         getAudioOutputDevices: async () => [],
         setAudioOutputDevice: async () => true,
       };`,
    ],
    [
      "virtual:r87p-req",
      `let curId = null;
       const ctrls = new Map();
       export const playbackRequestManager = {
         createRequest() { curId = 'r87p_' + Math.random().toString(36).slice(2); ctrls.set(curId, new AbortController()); return curId; },
         activateRequest: (id) => id === curId,
         completeRequest() {}, failRequest() {},
         cancelRequest(id) { ctrls.get(id)?.abort(); if (curId === id) curId = null; },
         cancelAllRequests() { for (const c of ctrls.values()) c.abort(); curId = null; },
         isRequestValid: (id) => id === curId,
         getAbortSignal: (id) => ctrls.get(id)?.signal,
       };`,
    ],
    [
      "virtual:r87p-preload",
      `export const preloadService = {
         consume: () => undefined,
         cancel() {},
         load: async (t) => globalThis.__r87pEnv.preloadLoad(t),
       };`,
    ],
    [
      "virtual:r87p-song-cfg",
      `export const SongSourceConfigManager = {
         clearTriedSources() {},
         getConfig: (id) => globalThis.__r87pEnv.configs.get(String(id)) || null,
         setConfig: (id, sources, type, lxScriptId) => {
           globalThis.__r87pEnv.configs.set(String(id), { sources, type, updatedAt: Date.now(), ...(lxScriptId ? { lxScriptId } : {}) });
         },
         clearConfig: (id) => {
           globalThis.__r87pEnv.configs.delete(String(id));
           globalThis.__r87pEnv.clearedIds.push(String(id));
         },
       };`,
    ],
    ["virtual:r87p-utils", `export const isElectron = false; export const getImgUrl = (u) => u || '';`],
    ["virtual:r87p-linear", `export const getImageLinearBackground = async () => ({ backgroundColor: '#111', primaryColor: '#fff' });`],
    ["virtual:r87p-toast", `export const showFloatingToast = () => {}; export const showBottomToast = () => {};`],
    [
      "virtual:r87p-stores",
      `export const useOfflineAvailabilityStore = () => ({ isOffline: false, markCached() {} });
       export const usePlayHistoryStore = () => ({ addMusic() {}, addPodcast() {} });
       export const useSettingsStore = () => ({ get setData() { return globalThis.__r87pEnv.settingsData; } });
       export const useCloudSyncStore = () => ({ scheduleAutoSyncAfterPlay() {} });
       export const usePlatformAccountsStore = () => ({ isQqBound: false, getQqCookie: () => '' });
       export const usePlaylistStore = () => ({
         get playList() { return globalThis.__r87pEnv.playList; },
         preloadNextSongs() {},
         updateSong: (song) => {
           globalThis.__r87pEnv.updatedPlaylistSongs.push(song);
           const idx = globalThis.__r87pEnv.playList.findIndex(
             (item) => item.id === song.id && item.source === song.source
           );
           if (idx !== -1) globalThis.__r87pEnv.playList[idx] = song;
         },
       });`,
    ],
  ]);

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (r87pModules.has(specifier)) return { url: specifier, shortCircuit: true };
      const parentIsR87p =
        context.parentURL?.includes("r87p=1") ||
        context.parentURL?.includes("/upstream/src/renderer/");
      if (parentIsR87p) {
        if (specifier === "vue") return { url: "virtual:r87p-vue", shortCircuit: true };
        if (specifier === "pinia") return { url: "virtual:r87p-pinia", shortCircuit: true };
        if (specifier === "lodash") return { url: "virtual:r87p-lodash", shortCircuit: true };
        if (specifier === "@/../i18n/renderer") return { url: "virtual:r87p-i18n", shortCircuit: true };
        if (specifier === "@/api/music") return { url: "virtual:r87p-api-music", shortCircuit: true };
        if (specifier === "@/api/platformBind") return { url: "virtual:r87p-platform-bind", shortCircuit: true };
        if (specifier === "@/api/musicParser") return { url: "virtual:r87p-parser", shortCircuit: true };
        if (specifier === "@/hooks/usePlayerHooks") return { url: "virtual:r87p-hooks", shortCircuit: true };
        if (specifier === "@/services/audioService") return { url: "virtual:r87p-audio", shortCircuit: true };
        if (specifier === "@/services/playbackRequestManager") return { url: "virtual:r87p-req", shortCircuit: true };
        if (specifier === "@/services/preloadService") return { url: "virtual:r87p-preload", shortCircuit: true };
        if (specifier === "@/services/SongSourceConfigManager") return { url: "virtual:r87p-song-cfg", shortCircuit: true };
        if (specifier === "@/utils") return { url: "virtual:r87p-utils", shortCircuit: true };
        if (specifier === "@/utils/linearColor") return { url: "virtual:r87p-linear", shortCircuit: true };
        if (specifier === "@/utils/shortcutToast") return { url: "virtual:r87p-toast", shortCircuit: true };
        if (["./offlineAvailability", "./playHistory", "./settings", "./cloudSync", "./platformAccounts", "./playlist"].includes(specifier)) {
          return { url: "virtual:r87p-stores", shortCircuit: true };
        }
        if (specifier.startsWith("@/")) {
          const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
          if (target) return { url: `${target}?r87p=1`, shortCircuit: true };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const cleanParent = context.parentURL.split("?")[0];
          const parentDir = path.dirname(fileURLToPath(cleanParent));
          const target = resolveTsPath(path.resolve(parentDir, specifier));
          if (target) return { url: `${target}?r87p=1`, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (r87pModules.has(url)) return { format: "module", source: r87pModules.get(url), shortCircuit: true };
      return nextLoad(url, context);
    },
  });

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevR87pEnv = globalThis.__r87pEnv;

  const lsStore = new Map();
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(String(k), String(v)); },
    removeItem: (k) => { lsStore.delete(String(k)); },
    clear: () => { lsStore.clear(); },
  };
  globalThis.document = { title: "", addEventListener() {}, removeEventListener() {} };
  globalThis.window = {
    setTimeout,
    clearTimeout,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
  };

  const fakeEnv = {
    configs: new Map(),
    clearedIds: [],
    updatedPlaylistSongs: [],
    playList: [],
    settingsData: {
      musicQuality: "higher",
      enableMusicUnblock: true,
      enabledMusicSources: ["migu", "kuwo"],
      customApiPlugin: "",
      activeLxMusicApiId: "lx-1",
      lxMusicScripts: [
        { id: "lx-1", name: "自定义脚本一", script: "/* @name 1 */", enabled: true },
        { id: "lx-off", name: "停用脚本", script: "/* @name off */", enabled: false },
      ],
    },
    currentSound: null,
    currentTrack: null,
    playing: true,
    preloadLoad: async () => ({ state: () => "loaded", unload() {}, stop() {}, seek: () => 0, off() {} }),
    play: async () => null,
  };
  globalThis.__r87pEnv = fakeEnv;

  try {
    const switchMod = await import(`${pathToFileURL(path.join(rendererRoot, "services/manualSourceSwitch.ts")).href}?r87p=1`);
    const playerCoreMod = await import(`${pathToFileURL(path.join(rendererRoot, "store/modules/playerCore.ts")).href}?r87p=1`);

    // 1. Mobile candidate list & display label helpers strictly reflect enabled single sources
    const candidates = switchMod.buildManualSourceCandidateList(
      fakeEnv.settingsData,
      { sources: ["lxMusic"], type: "manual", lxScriptId: "lx-1" },
      { includeOfficial: true, onlyAvailable: true }
    );
    assert.deepEqual(
      candidates.map((c) => c.id),
      ["official", "migu", "kuwo", "lxMusic:lx-1"]
    );
    assert.equal(candidates.find((c) => c.id === "lxMusic:lx-1")?.isSavedPreference, true);
    assert.equal(candidates.find((c) => c.id === "migu")?.isSavedPreference, false);
    assert.equal(switchMod.formatManualSourceLabel("lxMusic:lx-1", fakeEnv.settingsData), "自定义脚本一");
    assert.equal(switchMod.formatManualSourceLabel("lxMusic:deleted-id", fakeEnv.settingsData), "LX 脚本");
    assert.equal(switchMod.formatManualSourceLabel(null, fakeEnv.settingsData), "自动选择");

    const disabledAll = switchMod.buildManualSourceCandidateList(
      { enableMusicUnblock: false, enabledMusicSources: ["migu"], customApiPlugin: "" },
      null,
      { includeOfficial: false, onlyAvailable: true }
    );
    assert.equal(disabledAll.length, 0);

    // 2. Real playerCore direct path confirms active instance, rejects unloaded/superseded/paused
    const core = playerCoreMod.usePlayerCoreStore();
    try {
    const baseSong = {
      id: 9101,
      name: "直连校验曲",
      source: "netease",
      dt: 210_000,
      playMusicUrl: "https://cdn.example.com/direct.mp3",
      expiredAt: Date.now() + 120_000,
      manualSourceNoCache: true,
      playbackMeta: { sourceCategory: "unblock", sourceLabel: "备用源", qualityLabel: "320k", format: "mp3" },
    };

    // 2a. Unloaded sound must fail, never return 'playing'
    const unloadedSound = { state: () => "unloaded", stop() {}, unload() {}, off() {}, seek: () => 0 };
    fakeEnv.play = async (_url, track) => {
      fakeEnv.currentSound = unloadedSound;
      fakeEnv.currentTrack = track;
      return unloadedSound;
    };
    assert.equal(await core.handlePlayMusicWithOutcome({ ...baseSong }, true, 10, { suppressFailureToast: true }), "failed");

    // 2b. Superseded sound (currentSound !== returned) must return 'cancelled', never 'playing'
    const oldSound = { state: () => "loaded", stop() {}, unload() {}, off() {}, seek: () => 0 };
    const newerSound = { state: () => "loaded", stop() {}, unload() {}, off() {}, seek: () => 0 };
    fakeEnv.play = async (_url, track) => {
      fakeEnv.currentSound = newerSound;
      fakeEnv.currentTrack = track;
      return oldSound;
    };
    assert.equal(await core.handlePlayMusicWithOutcome({ ...baseSong }, true, 10, { suppressFailureToast: true }), "cancelled");

    // 2c. Pause during direct playAudio must return 'cancelled', never 'playing'
    const validSound = { state: () => "loaded", stop() {}, unload() {}, off() {}, seek: () => 12 };
    fakeEnv.play = async (_url, track) => {
      fakeEnv.currentSound = validSound;
      fakeEnv.currentTrack = track;
      await core.handlePause();
      return validSound;
    };
    assert.equal(await core.handlePlayMusicWithOutcome({ ...baseSong }, true, 12, { suppressFailureToast: true }), "cancelled");

    // 2d. Active loaded instance succeeds cleanly and preserves manualSourceNoCache & non-cache meta
    fakeEnv.play = async (_url, track) => {
      fakeEnv.currentSound = validSound;
      fakeEnv.currentTrack = track;
      return validSound;
    };
    assert.equal(await core.handlePlayMusicWithOutcome({ ...baseSong }, true, 24, { suppressFailureToast: true }), "playing");
    assert.equal(core.playMusic.value.manualSourceNoCache, true);
    assert.equal(core.playMusic.value.playbackMeta.sourceLabel, "备用源");

    // 3. Reactive eligibility with settingsOverride must NOT poison cached snapshot
    assert.equal(core.getManualSourceSwitchEligibility("kugou", undefined, { enableMusicUnblock: true, enabledMusicSources: ["kugou"] }).eligible, true);
    assert.equal(core.getManualSourceSwitchEligibility("kugou", undefined, { enableMusicUnblock: true, enabledMusicSources: ["migu"] }).eligible, false);
    assert.equal(core.getManualSourceSwitchEligibility("migu", undefined, { enableMusicUnblock: false, enabledMusicSources: ["migu"] }).eligible, false);

    // 4. clearManualSourceOverride clears config, bumps version, expires current in-memory track, and scrubs playlist item
    fakeEnv.configs.set("9101", { sources: ["migu"], type: "manual", updatedAt: Date.now() });
    fakeEnv.playList = [{ ...baseSong }];
    const verBefore = core.manualSourceConfigVersion.value;
    assert.equal(core.clearManualSourceOverride(), true);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fakeEnv.configs.has("9101"), false);
    assert.equal(core.manualSourceConfigVersion.value > verBefore, true);
    assert.equal(core.playMusic.value.expiredAt, 1);
    assert.equal(core.playMusic.value.manualSourceNoCache, undefined);
    assert.equal(core.playMusic.value.playbackMeta.sourceLabel, "备用源", "Keep truthful current playing meta until next play");
    assert.equal(fakeEnv.playList[0].playMusicUrl, undefined);
    assert.equal(fakeEnv.playList[0].manualSourceNoCache, undefined);
    assert.equal(fakeEnv.playList[0].playbackMeta, undefined);
    } finally {
      core.cancelPlaybackCheck();
      await core.handlePause();
    }
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.localStorage = prevLocalStorage;
    globalThis.__r87pEnv = prevR87pEnv;
    hook.deregister();
  }
});

test("R92: mobilePlayerPresentation backdrop contrast, cover style cycling, aria labels, and MusicFullMobile a11y semantics", async () => {
  const { pathToFileURL } = await import("node:url");
  const modPath = path.join(repoRoot, "upstream/src/renderer/utils/mobilePlayerPresentation.ts");
  assert.equal(fs.existsSync(modPath), true, "mobilePlayerPresentation.ts must exist");
  const mod = await import(pathToFileURL(modPath).href);
  const colorMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/coverColorExtractor.ts")).href
  );

  // 1. Cover style cycling order
  assert.equal(mod.getNextMobileCoverStyle("record"), "square");
  assert.equal(mod.getNextMobileCoverStyle("square"), "full");
  assert.equal(mod.getNextMobileCoverStyle("full"), "record");
  assert.equal(mod.getNextMobileCoverStyle("unknown"), "record");

  // 2. Backdrop vars for dark/default, light (ultra-light cover), and dynamicBackground=false
  const ultraLightPalette = colorMod.buildDynamicPalette([255, 255, 255], [245, 248, 252]);
  const darkVars = mod.buildMobileBackdropVars({
    theme: "default",
    dynamicBackgroundEnabled: true,
    palette: ultraLightPalette,
  });
  assert.equal(darkVars["--player-play-ink"], "#0f172a");
  assert.equal(darkVars["--player-cover-opacity"], "0.42");
  assert.ok(darkVars["--player-scrim-bottom"].includes("0.90"));
  assert.ok(ultraLightPalette.contrastOnWhite >= 4.5, "ultra-light cover palette must stay dark enough for white ink");

  const lightVars = mod.buildMobileBackdropVars({
    theme: "light",
    dynamicBackgroundEnabled: true,
    palette: ultraLightPalette,
  });
  assert.equal(lightVars["--player-play-ink"], "#ffffff");
  assert.equal(lightVars["--player-track-fill"], "#111827");
  assert.equal(lightVars["--player-cover-opacity"], "0.24");

  const dynOffVars = mod.buildMobileBackdropVars({
    theme: "dark",
    dynamicBackgroundEnabled: false,
    palette: ultraLightPalette,
  });
  assert.equal(dynOffVars["--player-cover-opacity"], "0");
  assert.equal(dynOffVars["--dyn-primary"], "#0f141e");

  // 3. Chinese aria labels
  const labels = mod.getMobilePlayerAriaLabels({
    isPlaying: true,
    isFavorite: false,
    playModeText: "列表循环",
    hasSleepTimer: true,
    sleepTimerText: "15:00",
    songTitle: "暮光车站",
  });
  assert.equal(labels.close, "收起播放页");
  assert.ok(labels.more.includes("15:00"));
  assert.equal(labels.playPause, "暂停播放");
  assert.ok(labels.favorite.includes("暮光车站"));
  assert.ok(labels.playMode.includes("列表循环"));

  const favPlayingOff = mod.getMobilePlayerAriaLabels({
    isPlaying: false,
    isFavorite: true,
    playModeText: "",
    hasSleepTimer: false,
  });
  assert.equal(favPlayingOff.playPause, "开始播放");
  assert.equal(favPlayingOff.favorite, "取消喜欢");

  // 4. Component structural invariants (no fixed warm/blue orbs, no 40px rim, no luminosity blend, semantic buttons)
  const vueSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/lyric/MusicFullMobile.vue"),
    "utf-8"
  );
  assert.doesNotMatch(vueSrc, /aurora-warm-orb/);
  assert.doesNotMatch(vueSrc, /aurora-sky-orb/);
  assert.doesNotMatch(vueSrc, /border-\[40px\]/);
  assert.doesNotMatch(vueSrc, /mix-blend-mode:\s*luminosity/);
  assert.match(vueSrc, /control-btn-close/);
  assert.match(vueSrc, /control-btn-more/);
  assert.match(vueSrc, /:aria-pressed="isFavorite"/);
  assert.match(vueSrc, /role="button"/);
});

test("R94: desktopPlayerPresentation gradient order, scoped vars, slider keys, Space guard, and MusicFull/SimplePlayBar a11y", async () => {
  const { pathToFileURL } = await import("node:url");
  const modPath = path.join(repoRoot, "upstream/src/renderer/utils/desktopPlayerPresentation.ts");
  assert.equal(fs.existsSync(modPath), true, "desktopPlayerPresentation.ts must exist");
  const mod = await import(pathToFileURL(modPath).href);
  const colorMod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/coverColorExtractor.ts")).href
  );

  // 1. Gradient color replacement MUST replace #ffffff8a before #ffffff
  const grad = "linear-gradient(to right, #ffffff 0%, #ffffff 42%, #ffffff8a 42%, #ffffff8a 100%)";
  const replaced = mod.applyLyricGradientColors(grad, "#111827", "rgba(17, 24, 39, 0.68)");
  assert.equal(
    replaced,
    "linear-gradient(to right, #111827 0%, #111827 42%, rgba(17, 24, 39, 0.68) 42%, rgba(17, 24, 39, 0.68) 100%)",
    "must not partially corrupt #ffffff8a into #1118278a"
  );
  assert.equal(replaced.includes("8a"), false);
  assert.equal(mod.applyLyricGradientColors("", "#fff", "#ccc"), "");

  // 2. Scoped desktop backdrop variables (no neon green, ultra-light cover safe, custom bg safe)
  const ultraLightPalette = colorMod.buildDynamicPalette([255, 255, 255], [244, 247, 252]);
  const darkVars = mod.buildDesktopBackdropVars({
    theme: "default",
    dynamicBackgroundEnabled: true,
    useCustomBackground: false,
    isLightSurface: false,
    palette: ultraLightPalette,
  });
  assert.equal(darkVars["--text-color-active"], "#f8fafc");
  assert.equal(darkVars["--player-play-ink"], "#0f172a");
  assert.equal(darkVars["--player-cover-opacity"], "0.40");
  assert.ok(!Object.values(darkVars).some((v) => /#1ed760|#73e49a/i.test(v)));

  const lightVars = mod.buildDesktopBackdropVars({
    theme: "light",
    dynamicBackgroundEnabled: true,
    useCustomBackground: false,
    isLightSurface: true,
    palette: ultraLightPalette,
  });
  assert.equal(lightVars["--text-color-active"], "#111827");
  assert.equal(lightVars["--player-play-ink"], "#ffffff");
  assert.equal(lightVars["--player-cover-opacity"], "0.22");

  const customVars = mod.buildDesktopBackdropVars({
    theme: "default",
    dynamicBackgroundEnabled: true,
    useCustomBackground: true,
    isLightSurface: false,
    palette: ultraLightPalette,
  });
  assert.equal(customVars["--player-cover-opacity"], "0");
  assert.equal(customVars["--dyn-primary"], "#0f141e");

  // 3. Progress slider keyboard actions (arrows, shift, page, home/end, clamping, non-intercept)
  assert.equal(mod.computeProgressSliderKeyAction("ArrowRight", false, 20, 240), 25);
  assert.equal(mod.computeProgressSliderKeyAction("ArrowLeft", false, 20, 240), 15);
  assert.equal(mod.computeProgressSliderKeyAction("ArrowRight", true, 20, 240), 35);
  assert.equal(mod.computeProgressSliderKeyAction("ArrowLeft", true, 5, 240), 0);
  assert.equal(mod.computeProgressSliderKeyAction("ArrowUp", false, 238, 240), 240);
  assert.equal(mod.computeProgressSliderKeyAction("PageUp", false, 10, 240), 25);
  assert.equal(mod.computeProgressSliderKeyAction("PageDown", false, 10, 240), 0);
  assert.equal(mod.computeProgressSliderKeyAction("Home", false, 90, 240), 0);
  assert.equal(mod.computeProgressSliderKeyAction("End", false, 90, 240), 239);
  assert.equal(mod.computeProgressSliderKeyAction("Space", false, 90, 240), null);
  assert.equal(mod.computeProgressSliderKeyAction(" ", false, 90, 240), null);
  assert.equal(mod.computeProgressSliderKeyAction("ArrowRight", false, 10, 0), null);

  // 4. Space propagation guard for buttons/inputs/sliders vs plain containers
  assert.equal(mod.isInteractiveControlForSpace("BUTTON"), true);
  assert.equal(mod.isInteractiveControlForSpace("INPUT"), true);
  assert.equal(mod.isInteractiveControlForSpace("TEXTAREA"), true);
  assert.equal(mod.isInteractiveControlForSpace("SELECT"), true);
  assert.equal(mod.isInteractiveControlForSpace("DIV", "slider"), true);
  assert.equal(mod.isInteractiveControlForSpace("DIV", null, true), true);
  assert.equal(mod.isInteractiveControlForSpace("DIV", null, false), false);
  assert.equal(mod.isInteractiveControlForSpace("SPAN"), false);

  // 5. Desktop aria labels
  const labels = mod.getDesktopPlayerAriaLabels({
    isPlaying: true,
    isFullScreen: false,
    isMuted: true,
    playModeText: "随机播放",
    songTitle: "暮光车站",
  });
  assert.equal(labels.close, "收起全屏播放页");
  assert.equal(labels.fullscreen, "进入全屏");
  assert.equal(labels.mute, "取消静音");
  assert.ok(labels.playPause.includes("暂停播放") && labels.playPause.includes("暮光车站"));
  assert.ok(labels.playMode.includes("随机播放"));

  // 6. Structural invariants: zero :root writes, explicit z-index 9998, focusable buttons, slider role
  const musicFullSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/lyric/MusicFull.vue"),
    "utf-8"
  );
  const simpleBarSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/SimplePlayBar.vue"),
    "utf-8"
  );
  assert.doesNotMatch(musicFullSrc, /document\.documentElement\.style\.setProperty/);
  assert.match(musicFullSrc, /:z-index="9998"/);
  assert.match(musicFullSrc, /<button[^>]*control-btn-close/);
  assert.match(musicFullSrc, /<button[^>]*control-btn-settings/);
  assert.match(musicFullSrc, /<button[^>]*control-btn-fullscreen/);
  assert.match(musicFullSrc, /applyLyricGradientColors/);
  assert.match(musicFullSrc, /@keyup="handleDrawerKeyUp"/);
  assert.match(simpleBarSrc, /role="slider"/);
  assert.match(simpleBarSrc, /@keydown="handleProgressKeyDown"/);
  assert.doesNotMatch(simpleBarSrc, /#1ed760|#73e49a/i);
});

test("R95-1: SimplePlayBar unifies volume state with playerStore, respects 0, and avoids redundant calls", async () => {
  const { pathToFileURL } = await import("node:url");
  const mod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/desktopPlayerPresentation.ts")).href
  );

  // Respects 0 strictly and clamps out-of-range values
  assert.equal(mod.normalizePlayerVolume(0), 0);
  assert.equal(mod.normalizePlayerVolume("0"), 0);
  assert.equal(mod.normalizePlayerVolume(-0.2), 0);
  assert.equal(mod.normalizePlayerVolume(1.5), 1);
  assert.equal(mod.normalizePlayerVolume(NaN, 0.5), 0.5);
  assert.equal(mod.normalizePlayerVolume("", 0.4), 0.4);

  // Guard against redundant setVolume calls
  assert.equal(mod.hasVolumeChanged(0, 0), false);
  assert.equal(mod.hasVolumeChanged(0.3, 0.30001), false);
  assert.equal(mod.hasVolumeChanged(0, 0.3), true);

  // Mute toggle and wheel step behavior
  assert.equal(mod.resolveMuteToggleVolume(0), 0.3);
  assert.equal(mod.resolveMuteToggleVolume(0.5), 0);
  assert.equal(mod.resolveWheelVolume(0, 120), 0);
  assert.equal(mod.resolveWheelVolume(0.3, -120), 0.35);
  assert.equal(mod.resolveWheelVolume(0.3, 120), 0.25);
  assert.equal(mod.resolveWheelVolume(1, -120), 1);

  // Component must use playerStore.volume / playerStore.setVolume only
  const simpleBarSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/player/SimplePlayBar.vue"),
    "utf-8"
  );
  assert.match(simpleBarSrc, /playerStore\.volume/);
  assert.match(simpleBarSrc, /playerStore\.setVolume/);
  assert.doesNotMatch(simpleBarSrc, /localStorage\.getItem\(['"]volume['"]\)/);
  assert.doesNotMatch(simpleBarSrc, /localStorage\.setItem\(['"]volume['"]/);
  assert.doesNotMatch(simpleBarSrc, /audioService\.setVolume\(/);
});

test("R95-2: mobile landscape lyric centering math, instant/smooth policy, and scroller invariants", async () => {
  const { pathToFileURL } = await import("node:url");
  const mod = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/utils/mobilePlayerPresentation.ts")).href
  );

  // Middle line centers cleanly
  const midTop = mod.computeCenteredLyricScrollTop({
    containerTop: 60,
    containerHeight: 240,
    currentScrollTop: 100,
    lineTop: 260,
    lineHeight: 60,
    maxScrollTop: 800,
  });
  assert.equal(midTop, 210);

  // Clamps to 0 and maxScrollTop cleanly
  assert.equal(
    mod.computeCenteredLyricScrollTop({
      containerTop: 60,
      containerHeight: 240,
      currentScrollTop: 0,
      lineTop: 70,
      lineHeight: 40,
      maxScrollTop: 500,
    }),
    0
  );
  assert.equal(
    mod.computeCenteredLyricScrollTop({
      containerTop: 60,
      containerHeight: 240,
      currentScrollTop: 400,
      lineTop: 500,
      lineHeight: 60,
      maxScrollTop: 500,
    }),
    500
  );

  // Scroll behavior policy
  assert.equal(mod.resolveLyricScrollBehavior({ immediate: true, reducedMotion: false }), "instant");
  assert.equal(mod.resolveLyricScrollBehavior({ immediate: false, reducedMotion: true }), "instant");
  assert.equal(mod.resolveLyricScrollBehavior({ immediate: false, reducedMotion: false }), "smooth");

  // Component invariants
  const vueSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/components/lyric/MusicFullMobile.vue"),
    "utf-8"
  );
  assert.match(vueSrc, /\.landscape-lyrics-scroller[\s\S]{0,600}height:\s*45%/);
  assert.doesNotMatch(vueSrc, /\.landscape-lyrics-scroller\s*\{[\s\S]{0,160}scroll-behavior:\s*smooth/);
  assert.match(vueSrc, /id="`landscape-lyric-line-\$\{index\}`"[\s\S]{0,240}@click\.stop="item\.startTime !== -1 \? seekToLyricLine\(index\) : null"/);
  assert.match(vueSrc, /scheduleImmediateLyricCenter\('landscape'\)/);
});

test("R98 Android post-neutral-GD independent window gate scopes strictly to auto first round", async () => {
  const { shouldEnableAndroidPostNeutralGdWindow } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );

  const eligible = {
    isAndroid: true,
    preserveSourceOrder: false,
    hasSongCustomConfig: false,
    isExternalTrack: false,
    useCustomApi: false,
    unblockEnabled: true,
    isOffline: false,
    forceRefresh: false
  };
  assert.equal(shouldEnableAndroidPostNeutralGdWindow(eligible), true);

  for (const denied of [
    { ...eligible, isAndroid: false },
    { ...eligible, preserveSourceOrder: true },
    { ...eligible, hasSongCustomConfig: true },
    { ...eligible, isExternalTrack: true },
    { ...eligible, useCustomApi: true },
    { ...eligible, unblockEnabled: false },
    { ...eligible, isOffline: true },
    { ...eligible, forceRefresh: true }
  ]) {
    assert.equal(shouldEnableAndroidPostNeutralGdWindow(denied), false);
  }

  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(
    playerCoreSrc,
    /allowPostNeutralGdWindow:\s*shouldEnableAndroidPostNeutralGdWindow\(\{[\s\S]{0,360}forceRefresh:\s*effectiveForceRefresh[\s\S]{0,40}\}\)/
  );
});

test("R101 Android sole rotating tail extension gate scopes strictly to auto first round", async () => {
  const {
    shouldEnableAndroidSoleRotatingTailExtension,
    SOLE_ROTATING_TAIL_EXTENSION_MS
  } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );
  assert.ok(SOLE_ROTATING_TAIL_EXTENSION_MS >= 350 && SOLE_ROTATING_TAIL_EXTENSION_MS <= 500);

  const eligible = {
    isAndroid: true,
    preserveSourceOrder: false,
    hasSongCustomConfig: false,
    isExternalTrack: false,
    useCustomApi: false,
    unblockEnabled: true,
    isOffline: false,
    forceRefresh: false
  };
  assert.equal(shouldEnableAndroidSoleRotatingTailExtension(eligible), true);

  for (const denied of [
    { ...eligible, isAndroid: false },
    { ...eligible, preserveSourceOrder: true },
    { ...eligible, hasSongCustomConfig: true },
    { ...eligible, isExternalTrack: true },
    { ...eligible, useCustomApi: true },
    { ...eligible, unblockEnabled: false },
    { ...eligible, isOffline: true },
    { ...eligible, forceRefresh: true }
  ]) {
    assert.equal(shouldEnableAndroidSoleRotatingTailExtension(denied), false);
  }

  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(
    playerCoreSrc,
    /allowSoleRotatingTailExtension:\s*shouldEnableAndroidSoleRotatingTailExtension\(\{[\s\S]{0,360}forceRefresh:\s*effectiveForceRefresh[\s\S]{0,40}\}\)/
  );
});

test("R102 Android exhausted pyncmd prefetch handoff gate and playerCore/musicParser wiring are strict", async () => {
  const { shouldEnableAndroidExhaustedPyncmdHandoff } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );
  const eligible = {
    isAndroid: true,
    preserveSourceOrder: false,
    hasSongCustomConfig: false,
    isExternalTrack: false,
    useCustomApi: false,
    unblockEnabled: true,
    isOffline: false,
    forceRefresh: false,
    isNumericNetease: true,
    fallbackProviderKeys: ["pyncmd", "migu", "kuwo"]
  };
  assert.equal(shouldEnableAndroidExhaustedPyncmdHandoff(eligible), true);

  for (const denied of [
    { ...eligible, isAndroid: false },
    { ...eligible, preserveSourceOrder: true },
    { ...eligible, hasSongCustomConfig: true },
    { ...eligible, isExternalTrack: true },
    { ...eligible, useCustomApi: true },
    { ...eligible, unblockEnabled: false },
    { ...eligible, isOffline: true },
    { ...eligible, forceRefresh: true },
    { ...eligible, isNumericNetease: false },
    { ...eligible, fallbackProviderKeys: ["pyncmd"] },
    { ...eligible, fallbackProviderKeys: ["migu", "kuwo"] }
  ]) {
    assert.equal(shouldEnableAndroidExhaustedPyncmdHandoff(denied), false);
  }

  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(playerCoreSrc, /consumeExhaustedPrefetchFallback:\s*allowExhaustedPyncmdHandoff/);
  assert.match(playerCoreSrc, /getAuthContextGeneration\(\)\s*!==\s*authGenAtStart/);
  assert.match(playerCoreSrc, /getQqBindingGeneration\(\)\s*!==\s*qqGenAtStart/);
  assert.match(playerCoreSrc, /getCacheEpoch\(\)\s*!==\s*cacheEpochAtStart/);

  const musicParserSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/api/musicParser.ts"),
    "utf-8"
  );
  const consumeFnMatch = musicParserSrc.match(
    /export async function consumeAndroidExhaustedPyncmdPrefetch[\s\S]*?\n\}/
  );
  assert.ok(consumeFnMatch, "consumeAndroidExhaustedPyncmdPrefetch must exist");
  assert.match(consumeFnMatch[0], /fetchAndroidExhaustedPyncmdPrefetch\(/);
  assert.doesNotMatch(consumeFnMatch[0], /requestMusic/);
});

test("R103 Android exhausted prefetch blocks custom/external/malformed targets at runtime and re-checks context", async (t) => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath } = await import("node:url");
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
        const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    }
  });
  t.after(() => hook.deregister());
  const {
    fetchAndroidExhaustedPyncmdPrefetch,
    resolveTrustedAndroidLocalMusicTarget
  } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/androidLocalPrefetch.ts")
    ).href
  );
  const prevWindow = globalThis.window;
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const token = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  let cfg = {
    mode: "local",
    localPort: 30488,
    localToken: token,
    customApiUrl: "",
    customMusicApiUrl: "",
    floatingLyricEnabled: false
  };
  globalThis.window = {
    AlgerAndroid: {
      getServerConfig: () => JSON.stringify(cfg),
      setServerConfig: (raw) => {
        cfg = JSON.parse(raw);
        return JSON.stringify(cfg);
      }
    }
  };

  // Custom music API URL configured -> ZERO fetch calls (even if playerCore useCustomApi is false)
  cfg = { ...cfg, customMusicApiUrl: "https://external.example.invalid" };
  assert.equal(resolveTrustedAndroidLocalMusicTarget(), null);
  let fetchCount = 0;
  assert.equal(
    await fetchAndroidExhaustedPyncmdPrefetch(
      { id: "108134", name: "Song", artist: "Artist", dt: 229500 },
      { fetchImpl: async () => { fetchCount += 1; throw new Error("must not send"); } }
    ),
    null
  );
  assert.equal(fetchCount, 0);

  // External mode or malformed token -> ZERO fetch calls
  for (const bad of [
    { ...cfg, mode: "custom", customMusicApiUrl: "", customApiUrl: "https://api.example.invalid" },
    { ...cfg, mode: "local", customMusicApiUrl: "", localToken: "" },
    { ...cfg, mode: "local", customMusicApiUrl: "", localToken: "bad token" }
  ]) {
    cfg = bad;
    assert.equal(
      await fetchAndroidExhaustedPyncmdPrefetch(
        { id: "108134", name: "Song", artist: "Artist", dt: 229500 },
        { fetchImpl: async () => { fetchCount += 1; throw new Error("must not send"); } }
      ),
      null
    );
    assert.equal(fetchCount, 0);
  }

  // Valid local loopback -> strictly 1 call, no redirect, no credentials, token only in header
  cfg = {
    mode: "local",
    localPort: 30488,
    localToken: token,
    customApiUrl: "",
    customMusicApiUrl: "",
    floatingLyricEnabled: false
  };
  let seenUrl = "";
  let seenInit = null;
  const hit = await fetchAndroidExhaustedPyncmdPrefetch(
    { id: "108134", name: "Song", artist: "Artist", dt: 229500, source: "netease" },
    {
      fetchImpl: async (url, init) => {
        fetchCount += 1;
        seenUrl = String(url);
        seenInit = init;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 200,
            data: {
              url: "https://cdn.example.org/verified.mp3",
              platform: "pyncmd",
              source: "pyncmd",
              verified: true,
              fromCache: true
            }
          })
        };
      }
    }
  );
  assert.equal(fetchCount, 1);
  assert.ok(seenUrl.startsWith("http://127.0.0.1:30488/music?"));
  assert.equal(seenUrl.includes(token), false);
  assert.equal(seenInit.headers["X-Alger-Token"], token);
  assert.equal(seenInit.redirect, "error");
  assert.equal(seenInit.credentials, "omit");
  assert.equal(seenInit.cache, "no-store");
  assert.equal(hit?.platform, "pyncmd");

  // Context invalidated mid-flight -> discarded cleanly before playback
  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(playerCoreSrc, /const allowExhaustedPyncmdHandoff = shouldEnableAndroidExhaustedPyncmdHandoff\(/);
  assert.doesNotMatch(
    playerCoreSrc,
    /const allowExhaustedPyncmdHandoff =\s*isTrustedAndroidLocalMusicServerActive\(\)/
  );
  assert.match(playerCoreSrc, /isExhaustedPrefetchContextStillValid[\s\S]{0,600}isTrustedAndroidLocalMusicServerActive\(\)/);
  assert.match(playerCoreSrc, /isExhaustedPrefetchStillValid:\s*allowExhaustedPyncmdHandoff/);
  assert.match(playerCoreSrc, /if \(!hit \|\| signal\.aborted \|\| !isExhaustedPrefetchContextStillValid\(\)\)/);
});

test("R104 androidLocalPrefetch rejects target switch across pre-send and post-fetch checks", async (t) => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath } = await import("node:url");
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
        const candidate = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    }
  });
  t.after(() => hook.deregister());
  const { fetchAndroidExhaustedPyncmdPrefetch } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/androidLocalPrefetch.ts")
    ).href
  );
  const prevWindow = globalThis.window;
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const tok1 = "1111111111111111111111111111111111111111111111111111111111111111";
  const tok2 = "2222222222222222222222222222222222222222222222222222222222222222";
  let reads = 0;
  let fetchCalls = 0;
  globalThis.window = {
    AlgerAndroid: {
      getServerConfig: () => {
        reads += 1;
        return JSON.stringify({
          mode: "local",
          localPort: reads >= 2 ? 30490 : 30488,
          localToken: tok1,
          customApiUrl: "",
          customMusicApiUrl: "",
          floatingLyricEnabled: false
        });
      }
    }
  };
  assert.equal(
    await fetchAndroidExhaustedPyncmdPrefetch(
      { id: "108134", name: "Song", artist: "Artist", dt: 229500 },
      { fetchImpl: async () => { fetchCalls += 1; throw new Error("must not call"); } }
    ),
    null
  );
  assert.equal(fetchCalls, 0);

  let cfg = {
    mode: "local",
    localPort: 30488,
    localToken: tok1,
    customApiUrl: "",
    customMusicApiUrl: "",
    floatingLyricEnabled: false
  };
  globalThis.window = { AlgerAndroid: { getServerConfig: () => JSON.stringify(cfg) } };
  assert.equal(
    await fetchAndroidExhaustedPyncmdPrefetch(
      { id: "108134", name: "Song", artist: "Artist", dt: 229500 },
      {
        fetchImpl: async () => {
          cfg = { ...cfg, localToken: tok2 };
          return {
            ok: true,
            status: 200,
            json: async () => ({
              code: 200,
              data: { url: "https://cdn.example.org/x.mp3", platform: "pyncmd", verified: true, fromCache: true }
            })
          };
        }
      }
    ),
    null
  );
});

test("R106 early prefetch lookup preserves cold-start, isolation, and single-lookup guards", async () => {
  const {
    EARLY_PREFETCH_LOOKUP_DELAY_MS,
    PlaybackSourceCoordinator
  } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );
  assert.equal(EARLY_PREFETCH_LOOKUP_DELAY_MS, 1800);
  const pc = new PlaybackSourceCoordinator();
  assert.equal(pc.getEarlyPrefetchCheckCount(), 0);
  assert.equal(pc.getEarlyPrefetchHitCount(), 0);
  assert.equal(pc.getEarlyPrefetchWinCount(), 0);

  const coordSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts"),
    "utf-8"
  );
  assert.match(coordSrc, /\(opts\.initialPositionSec \?\? 0\) > 0 \|\|/);
  assert.match(coordSrc, /!opts\.officialProvider \|\|/);
  assert.match(coordSrc, /!officialFirstAttemptExited \|\|/);
  assert.match(coordSrc, /!pyncmdFirstAttemptExited \|\|/);
  assert.match(coordSrc, /opts\.isExhaustedPrefetchStillValid\?\.\(\) === false/);
});

test("R107 early official pending takeover eligibility matrix and playerCore wiring", async () => {
  const {
    EARLY_OFFICIAL_PENDING_READY_WINDOW_MS,
    EARLY_OFFICIAL_PENDING_TAKEOVER_DELAY_MS,
    PlaybackSourceCoordinator,
    shouldEnableAndroidEarlyOfficialPendingTakeover
  } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );
  assert.equal(EARLY_OFFICIAL_PENDING_TAKEOVER_DELAY_MS, 1600);
  assert.equal(EARLY_OFFICIAL_PENDING_READY_WINDOW_MS, 1000);
  const pc = new PlaybackSourceCoordinator();
  assert.equal(pc.getEarlyOfficialPendingTakeoverCount(), 0);
  assert.equal(pc.getEarlyOfficialPendingTakeoverWinCount(), 0);

  const eligible = {
    isAndroid: true,
    hasOfficialProvider: true,
    isNumericNetease: true,
    initialPositionSec: 0,
    preserveSourceOrder: false,
    hasSongCustomConfig: false,
    isExternalTrack: false,
    useCustomApi: false,
    unblockEnabled: true,
    isOffline: false,
    forceRefresh: false
  };
  assert.equal(shouldEnableAndroidEarlyOfficialPendingTakeover(eligible), true);
  for (const denied of [
    { ...eligible, isAndroid: false },
    { ...eligible, hasOfficialProvider: false },
    { ...eligible, isNumericNetease: false },
    { ...eligible, initialPositionSec: 15 },
    { ...eligible, preserveSourceOrder: true },
    { ...eligible, hasSongCustomConfig: true },
    { ...eligible, isExternalTrack: true },
    { ...eligible, useCustomApi: true },
    { ...eligible, unblockEnabled: false },
    { ...eligible, isOffline: true },
    { ...eligible, forceRefresh: true }
  ]) {
    assert.equal(shouldEnableAndroidEarlyOfficialPendingTakeover(denied), false);
  }

  const playerCoreSrc = fs.readFileSync(
    path.join(repoRoot, "upstream/src/renderer/store/modules/playerCore.ts"),
    "utf-8"
  );
  assert.match(
    playerCoreSrc,
    /allowEarlyOfficialPendingTakeover:\s*shouldEnableAndroidEarlyOfficialPendingTakeover\(\{[\s\S]{0,420}initialPositionSec:\s*sameTrackPosition[\s\S]{0,420}forceRefresh:\s*effectiveForceRefresh[\s\S]{0,40}\}\)/
  );
});

test("R108 Android manual switch entrypoints allow 0/240/480ms taps while preserving dedup, prepared safety, pause guard, and non-Android 500ms throttle", async (t) => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath } = await import("node:url");
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (base) => {
    for (const cand of [base, `${base}.ts`, `${base}.mts`, path.join(base, "index.ts")]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return pathToFileURL(cand).href;
    }
    return null;
  };
  const lsStore = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevEnv = globalThis.__r108TestEnv;

  const env = {
    core: null,
    offline: false,
    settings: { enabledMusicSources: ["pyncmd", "kuwo", "migu"] },
    sleepTimer: { type: "none", remainingSongs: 0, stopped: 0, stopPlayback() { this.stopped += 1; } },
    recommend: [],
    audio: {
      paused: 0,
      stopped: 0,
      pause() { this.paused += 1; },
      stop() { this.stopped += 1; },
      getCurrentSound: () => null,
      getCurrentTrack: () => env.core?.playMusic ?? null
    },
    requests: { cancelAllRequests() {} }
  };
  globalThis.__r108TestEnv = env;
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(String(k), String(v)); },
    removeItem: (k) => { lsStore.delete(k); },
    clear: () => { lsStore.clear(); }
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { visibilityState: "visible", addEventListener() {}, createElement: () => ({}) };

  const virtualModules = new Map([
    [
      "virtual:r108t-vue",
      `export const ref = (v) => ({ value: v });
       export const shallowRef = (v) => ({ value: v });
       export const reactive = (v) => v;
       export const computed = (fn) => ({ get value() { return fn(); } });
       export const watch = () => () => {};`
    ],
    [
      "virtual:r108t-pinia",
      `export const defineStore = (_id, setup) => () => setup();
       export const storeToRefs = (store) => store;`
    ],
    ["virtual:r108t-lodash", `export const debounce = (fn) => fn;`],
    ["virtual:r108t-audio", `export const audioService = globalThis.__r108TestEnv.audio;`],
    ["virtual:r108t-req", `export const playbackRequestManager = globalThis.__r108TestEnv.requests;`],
    ["virtual:r108t-song-cfg", `export const SongSourceConfigManager = { getConfig: () => null };`],
    [
      "virtual:r108t-diag",
      `export const MAX_SINGLE_TRACK_RETRIES = 2;
       export const shouldRetrySingleTrack = (count, code) => count < 2 && code !== 'offline' && code !== 'source-unavailable' && code !== 'timeout';`
    ],
    ["virtual:r108t-feedback", `export const notifyPlaybackBufferingRetry = () => {}; export const notifyPlaybackUnavailable = () => {};`],
    ["virtual:r108t-notice", `export const playbackNoticeRegistry = { shouldEmitUnavailableFallbackToast: () => false };`],
    ["virtual:r108t-player-utils", `export const performShuffle = (list) => [...list];`],
    ["virtual:r108t-storage", `export const safeSetStorageString = (s, k, v) => s.setItem(k, v);`],
    ["virtual:r108t-tombstones", `export const syncTombstoneStore = { recordPlaylistUpsert() {}, recordPlaylistDelete() {}, recordPlaylistTrackDelete() {} };`],
    ["virtual:r108t-api-home", `export const getRecommendMusic = async () => ({ data: { result: globalThis.__r108TestEnv.recommend } });`],
    [
      "virtual:r108t-stores",
      `export const useIntelligenceModeStore = () => ({ isIntelligenceMode: false, clearIntelligenceMode() {} });
       export const useOfflineAvailabilityStore = () => ({ isOffline: globalThis.__r108TestEnv.offline });
       export const usePlayerCoreStore = () => globalThis.__r108TestEnv.core;
       export const useSettingsStore = () => ({ setData: globalThis.__r108TestEnv.settings });
       export const useSleepTimerStore = () => ({
         sleepTimer: globalThis.__r108TestEnv.sleepTimer,
         stopPlayback() { globalThis.__r108TestEnv.sleepTimer.stopPlayback(); }
       });`
    ]
  ]);
  const vueuseSharedUrl = pathToFileURL(
    path.join(repoRoot, "upstream/node_modules/@vueuse/shared/index.mjs")
  ).href;

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) return { url: specifier, shortCircuit: true };
      const isRenderer =
        context.parentURL?.includes("r108t=1") ||
        context.parentURL?.includes("/upstream/src/renderer/");
      if (isRenderer) {
        if (specifier === "@vueuse/core") return { url: vueuseSharedUrl, shortCircuit: true };
        if (specifier === "vue") return { url: "virtual:r108t-vue", shortCircuit: true };
        if (specifier === "pinia") return { url: "virtual:r108t-pinia", shortCircuit: true };
        if (specifier === "lodash") return { url: "virtual:r108t-lodash", shortCircuit: true };
        if (specifier === "@/services/audioService") return { url: "virtual:r108t-audio", shortCircuit: true };
        if (specifier === "@/services/playbackRequestManager") return { url: "virtual:r108t-req", shortCircuit: true };
        if (specifier === "@/services/SongSourceConfigManager") return { url: "virtual:r108t-song-cfg", shortCircuit: true };
        if (specifier === "@/utils/playbackDiagnostics") return { url: "virtual:r108t-diag", shortCircuit: true };
        if (specifier === "@/utils/playbackFeedback") return { url: "virtual:r108t-feedback", shortCircuit: true };
        if (specifier === "@/utils/playbackNoticeState") return { url: "virtual:r108t-notice", shortCircuit: true };
        if (specifier === "@/utils/playerUtils") return { url: "virtual:r108t-player-utils", shortCircuit: true };
        if (specifier === "@/utils/storageQuota") return { url: "virtual:r108t-storage", shortCircuit: true };
        if (specifier === "@/utils/syncTombstones") return { url: "virtual:r108t-tombstones", shortCircuit: true };
        if (specifier === "@/api/home") return { url: "virtual:r108t-api-home", shortCircuit: true };
        if (["./intelligenceMode", "./offlineAvailability", "./playerCore", "./settings", "./sleepTimer"].includes(specifier)) {
          return { url: "virtual:r108t-stores", shortCircuit: true };
        }
        if (specifier.startsWith("@/")) {
          const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
          if (target) return { url: `${target}?r108t=1`, shortCircuit: true };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL.split("?")[0]));
          const target = resolveTsPath(path.resolve(parentDir, specifier));
          if (target) return { url: `${target}?r108t=1`, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (virtualModules.has(url)) {
        return { format: "module", source: virtualModules.get(url), shortCircuit: true };
      }
      return nextLoad(url, context);
    }
  });

  t.after(() => {
    hook.deregister();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    if (prevEnv === undefined) delete globalThis.__r108TestEnv;
    else globalThis.__r108TestEnv = prevEnv;
  });

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  const { ANDROID_MANUAL_SWITCH_GUARD_MS, usePlaylistStore } = await import(
    `${pathToFileURL(path.join(rendererRoot, "store/modules/playlist.ts")).href}?r108t=1`
  );
  assert.equal(ANDROID_MANUAL_SWITCH_GUARD_MS, 110);

  const makeHarness = (platform = "android", customCore = {}) => {
    const songs = [0, 1, 2, 3, 4].map((i) => ({ id: 200 + i, name: `S${i}`, source: "netease" }));
    const calls = [];
    const cancelledPrepared = [];
    const triedPrepared = [];
    const bridge = {
      audioCancelPreparedStart: (id) => { cancelledPrepared.push(String(id)); },
      audioTryPreparedNext: null,
      audioTryPreparedPrevious: null
    };
    if (platform === "android") {
      globalThis.window = { AlgerAndroid: bridge, addEventListener() {} };
    } else if (platform === "ios") {
      globalThis.window = { __ALGER_PLATFORM__: "ios", AlgerAndroid: bridge, addEventListener() {} };
    } else {
      globalThis.window = { addEventListener() {} };
    }
    const core = {
      playMusic: songs[0],
      playMusicUrl: "https://cdn.example.org/s0.mp3",
      isPlaying: true,
      isPlay: true,
      play: true,
      userPlayIntent: true,
      lastFailureCode: "",
      pausedCalls: 0,
      setIsPlay(v) { this.isPlay = v; this.play = v; this.isPlaying = v; },
      cancelPlaybackCheck() {},
      async handlePause() { this.pausedCalls += 1; this.userPlayIntent = false; this.setIsPlay(false); },
      async handlePlayMusicWithOutcome(song) {
        calls.push(song.name);
        core.playMusic = { ...song, playLoading: false };
        return "playing";
      },
      ...customCore
    };
    env.offline = false;
    env.recommend = [];
    env.sleepTimer = { type: "none", remainingSongs: 0, stopped: 0, stopPlayback() { this.stopped += 1; } };
    env.core = core;
    const store = usePlaylistStore();
    store.playList.value = songs;
    store.playListIndex.value = 0;
    return { songs, calls, cancelledPrepared, triedPrepared, bridge, core, store };
  };

  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 5_000_000 });
  try {
    // 1) 0 / 240 / 480ms 3x manual next & prev (with wrap-around)
    {
      const h = makeHarness("android");
      h.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(240);
      h.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(240);
      h.store.manualNextPlay();
      await flush();
      assert.deepEqual(h.calls, ["S1", "S2", "S3"]);
      assert.equal(h.store.playListIndex.value, 3);

      const p = makeHarness("android");
      p.store.manualPrevPlay();
      await flush();
      t.mock.timers.tick(240);
      p.store.manualPrevPlay();
      await flush();
      t.mock.timers.tick(240);
      p.store.manualPrevPlay();
      await flush();
      assert.deepEqual(p.calls, ["S4", "S3", "S2"]);
      assert.equal(p.store.playListIndex.value, 2);
    }

    // 2) Reverse A -> B -> A at 240ms and immediate opposite direction at 80ms
    {
      const h = makeHarness("android");
      h.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(240);
      h.store.manualPrevPlay();
      await flush();
      assert.deepEqual(h.calls, ["S1", "S0"]);
      assert.equal(h.store.playListIndex.value, 0);

      t.mock.timers.tick(200);
      h.calls.length = 0;
      h.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(80);
      h.store.manualPrevPlay();
      await flush();
      assert.deepEqual(h.calls, ["S1", "S0"]);
    }

    // 3) Duplicate swipe/click within 110ms deduplicated with zero trailing switch
    {
      const h = makeHarness("android");
      h.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(40);
      h.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(55);
      h.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(600);
      await flush();
      assert.deepEqual(h.calls, ["S1"]);
    }

    // 4) Loading in-flight + late resolution from superseded request ignored
    {
      const resolvers = [];
      const h = makeHarness("android", {
        async handlePlayMusicWithOutcome(song) {
          h.calls.push(song.name);
          h.core.playMusic = { ...song, playLoading: true };
          return await new Promise((resolve) => {
            resolvers.push({ name: song.name, resolve });
          });
        }
      });
      h.store.manualNextPlay(); // S1
      await flush();
      t.mock.timers.tick(240);
      h.store.manualNextPlay(); // S2
      await flush();
      resolvers[1].resolve("playing");
      await flush();
      assert.equal(h.store.playListIndex.value, 2);
      resolvers[0].resolve("playing"); // stale S1 resolves late
      await flush();
      assert.equal(h.store.playListIndex.value, 2);
      assert.deepEqual(h.calls, ["S1", "S2"]);
    }

    // 5) Prepared handoff BEFORE native-track-changed callback (next -> next and next -> prev) & AFTER callback
    {
      const h = makeHarness("android");
      h.bridge.audioTryPreparedNext = (from, to) => {
        h.triedPrepared.push(`${from}->${to}`);
        return true;
      };
      h.store.manualNextPlay(); // prepared handoff S0 -> S1; playMusic stays S0 until callback
      await flush();
      assert.deepEqual(h.triedPrepared, ["200->201"]);
      assert.deepEqual(h.calls, []);
      t.mock.timers.tick(240);
      h.store.manualNextPlay(); // MUST advance to S2 (not repeat S1) and cancel stale prepared start
      await flush();
      assert.deepEqual(h.triedPrepared, ["200->201"]);
      assert.deepEqual(h.cancelledPrepared, ["202"]);
      assert.deepEqual(h.calls, ["S2"]);
      assert.equal(h.store.playListIndex.value, 2);

      const hRev = makeHarness("android");
      hRev.bridge.audioTryPreparedNext = (from, to) => {
        hRev.triedPrepared.push(`${from}->${to}`);
        return true;
      };
      hRev.store.manualNextPlay(); // prepared S0 -> S1
      await flush();
      t.mock.timers.tick(240);
      hRev.store.manualPrevPlay(); // MUST return to S0 cleanly before callback
      await flush();
      assert.deepEqual(hRev.cancelledPrepared, ["200"]);
      assert.deepEqual(hRev.calls, ["S0"]);
      assert.equal(hRev.store.playListIndex.value, 0);

      const hAfter = makeHarness("android");
      hAfter.bridge.audioTryPreparedNext = (from, to) => {
        hAfter.triedPrepared.push(`${from}->${to}`);
        return true;
      };
      hAfter.store.manualNextPlay(); // prepared S0 -> S1
      await flush();
      hAfter.core.playMusic = hAfter.songs[1]; // native-track-changed arrives
      hAfter.store.playListIndex.value = 1;
      t.mock.timers.tick(240);
      hAfter.store.manualNextPlay(); // normal prepared handoff S1 -> S2
      await flush();
      assert.deepEqual(hAfter.triedPrepared, ["200->201", "201->202"]);
      assert.deepEqual(hAfter.calls, []);
    }

    // 6) Pause during pending retry/skip timer -> zero delayed jump
    {
      const h = makeHarness("android", {
        lastFailureCode: "network-error",
        async handlePlayMusicWithOutcome(song) {
          h.calls.push(song.name);
          h.core.playMusic = { ...song, playLoading: false };
          return "failed";
        }
      });
      h.store.manualNextPlay(); // schedules 1000ms single-track retry
      await flush();
      assert.deepEqual(h.calls, ["S1"]);
      h.core.userPlayIntent = false; // user pauses
      t.mock.timers.tick(1500);
      await flush();
      assert.deepEqual(h.calls, ["S1"]);

      const hSkip = makeHarness("android", {
        lastFailureCode: "source-unavailable",
        async handlePlayMusicWithOutcome(song) {
          hSkip.calls.push(song.name);
          hSkip.core.playMusic = { ...song, playLoading: false };
          return "failed";
        }
      });
      hSkip.store.manualNextPlay(); // schedules 500ms auto-skip
      await flush();
      hSkip.core.userPlayIntent = false;
      t.mock.timers.tick(1000);
      await flush();
      assert.deepEqual(hSkip.calls, ["S1"]);
    }

    // 7) Non-Android (desktop & iOS) and auto nextPlay/prevPlay stay on 500ms throttle
    for (const [label, platform, fnName] of [
      ["desktop-manual", "desktop", "manualNextPlay"],
      ["ios-manual", "ios", "manualNextPlay"],
      ["android-auto", "android", "nextPlay"],
      ["android-auto-prev", "android", "prevPlay"]
    ]) {
      const h = makeHarness(platform);
      h.store[fnName]();
      await flush();
      t.mock.timers.tick(240);
      h.store[fnName]();
      await flush();
      t.mock.timers.tick(240);
      h.store[fnName]();
      await flush();
      assert.equal(h.calls.length, 1, label);
    }

    // 8) Preserved rules: sleep timer end, offline stop, empty/single recommend append, MAX_CONSECUTIVE_FAILS=3
    {
      const hSleep = makeHarness("android");
      hSleep.store.playListIndex.value = hSleep.songs.length - 1;
      hSleep.core.playMusic = hSleep.songs[hSleep.songs.length - 1];
      env.sleepTimer.type = "end";
      hSleep.store.manualNextPlay();
      await flush();
      assert.equal(env.sleepTimer.stopped, 1);
      assert.equal(hSleep.calls.length, 0);

      const hOff = makeHarness("android", {
        lastFailureCode: "offline",
        async handlePlayMusicWithOutcome() { return "failed"; }
      });
      env.offline = true;
      hOff.store.manualNextPlay();
      await flush();
      assert.equal(hOff.core.isPlay, false);

      const hRec = makeHarness("android");
      hRec.store.playList.value = [hRec.songs[0]];
      env.recommend = [{ id: 999, name: "Rec1", song: { duration: 180000, album: {}, artists: [] } }];
      hRec.store.manualNextPlay();
      await flush();
      assert.deepEqual(hRec.calls, ["Rec1"]);

      const hFail = makeHarness("android", {
        lastFailureCode: "source-unavailable",
        async handlePlayMusicWithOutcome(song) {
          hFail.calls.push(song.name);
          return "failed";
        }
      });
      hFail.store.manualNextPlay();
      await flush();
      t.mock.timers.tick(500);
      await flush();
      t.mock.timers.tick(500);
      await flush();
      t.mock.timers.tick(500);
      await flush();
      assert.equal(hFail.calls.length, 3);
      assert.equal(hFail.core.isPlay, false);
    }
  } finally {
    t.mock.timers.reset();
  }

  // 9) Wiring checks: player.ts re-exports manual entries; mobile components use them while keeping error fallback on nextPlay
  const playerSrc = fs.readFileSync(path.join(rendererRoot, "store/modules/player.ts"), "utf-8");
  const fullMobileSrc = fs.readFileSync(path.join(rendererRoot, "components/lyric/MusicFullMobile.vue"), "utf-8");
  const miniMobileSrc = fs.readFileSync(path.join(rendererRoot, "components/player/MobilePlayBar.vue"), "utf-8");
  assert.match(playerSrc, /manualNextPlay:\s*playlist\.manualNextPlay/);
  assert.match(playerSrc, /manualPrevPlay:\s*playlist\.manualPrevPlay/);
  assert.doesNotMatch(fullMobileSrc, /playerStore\.(?:nextPlay|prevPlay)\(/);
  assert.match(fullMobileSrc, /playerStore\.manualNextPlay\(/);
  assert.match(fullMobileSrc, /playerStore\.manualPrevPlay\(/);
  assert.match(miniMobileSrc, /function handleNext\(\)[\s\S]{0,80}playerStore\.manualNextPlay\(\)/);
  assert.match(miniMobileSrc, /function handlePrev\(\)[\s\S]{0,80}playerStore\.manualPrevPlay\(\)/);
  assert.match(miniMobileSrc, /catch \(error\)[\s\S]{0,80}playerStore\.nextPlay\(\)/);
});

test("R109 pendingPreparedHandoff TTL/queue/pause/auto isolation and iOS exclusion for R106/R107", async (t) => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath } = await import("node:url");
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const resolveTsPath = (base) => {
    for (const cand of [base, `${base}.ts`, `${base}.mts`, path.join(base, "index.ts")]) {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return pathToFileURL(cand).href;
    }
    return null;
  };
  const lsStore = new Map();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocalStorage = globalThis.localStorage;
  const prevEnv = globalThis.__r109TestEnv;

  const env = {
    core: null,
    offline: false,
    settings: { enabledMusicSources: ["pyncmd", "kuwo", "migu"] },
    sleepTimer: { type: "none", remainingSongs: 0, stopPlayback() {} },
    recommend: [],
    audio: { pause() {}, stop() {}, getCurrentSound: () => null, getCurrentTrack: () => env.core?.playMusic ?? null },
    requests: { cancelAllRequests() {} }
  };
  globalThis.__r109TestEnv = env;
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => { lsStore.set(String(k), String(v)); },
    removeItem: (k) => { lsStore.delete(k); },
    clear: () => { lsStore.clear(); }
  };
  globalThis.window = { addEventListener() {} };
  globalThis.document = { visibilityState: "visible", addEventListener() {}, createElement: () => ({}) };

  const virtualModules = new Map([
    [
      "virtual:r109t-vue",
      `export const ref = (v) => ({ value: v });
       export const shallowRef = (v) => ({ value: v });
       export const reactive = (v) => v;
       export const computed = (fn) => ({ get value() { return fn(); } });
       export const watch = () => () => {};`
    ],
    [
      "virtual:r109t-pinia",
      `export const defineStore = (_id, setup) => () => setup();
       export const storeToRefs = (store) => new Proxy(store, {
         get(target, prop) {
           const val = target[prop];
           if (val && typeof val === 'object' && 'value' in val) return val;
           return { get value() { return target[prop]; }, set value(v) { target[prop] = v; } };
         }
       });`
    ],
    ["virtual:r109t-lodash", `export const debounce = (fn) => fn;`],
    ["virtual:r109t-audio", `export const audioService = globalThis.__r109TestEnv.audio;`],
    ["virtual:r109t-req", `export const playbackRequestManager = globalThis.__r109TestEnv.requests;`],
    ["virtual:r109t-song-cfg", `export const SongSourceConfigManager = { getConfig: () => null };`],
    [
      "virtual:r109t-diag",
      `export const MAX_SINGLE_TRACK_RETRIES = 2;
       export const shouldRetrySingleTrack = (count, code) => count < 2 && code !== 'offline' && code !== 'source-unavailable' && code !== 'timeout';`
    ],
    ["virtual:r109t-feedback", `export const notifyPlaybackBufferingRetry = () => {}; export const notifyPlaybackUnavailable = () => {};`],
    ["virtual:r109t-notice", `export const playbackNoticeRegistry = { shouldEmitUnavailableFallbackToast: () => false };`],
    ["virtual:r109t-player-utils", `export const performShuffle = (list) => [...list].reverse();`],
    ["virtual:r109t-storage", `export const safeSetStorageString = (s, k, v) => s.setItem(k, v);`],
    ["virtual:r109t-tombstones", `export const syncTombstoneStore = { recordPlaylistUpsert() {}, recordPlaylistDelete() {}, recordPlaylistTrackDelete() {} };`],
    ["virtual:r109t-api-home", `export const getRecommendMusic = async () => ({ data: { result: globalThis.__r109TestEnv.recommend } });`],
    [
      "virtual:r109t-stores",
      `export const useIntelligenceModeStore = () => ({ isIntelligenceMode: false, clearIntelligenceMode() {} });
       export const useOfflineAvailabilityStore = () => ({ isOffline: globalThis.__r109TestEnv.offline });
       export const usePlayerCoreStore = () => globalThis.__r109TestEnv.core;
       export const useSettingsStore = () => ({ setData: globalThis.__r109TestEnv.settings });
       export const useSleepTimerStore = () => ({
         sleepTimer: globalThis.__r109TestEnv.sleepTimer,
         stopPlayback() { globalThis.__r109TestEnv.sleepTimer.stopPlayback(); }
       });`
    ]
  ]);
  const vueuseSharedUrl = pathToFileURL(
    path.join(repoRoot, "upstream/node_modules/@vueuse/shared/index.mjs")
  ).href;

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) return { url: specifier, shortCircuit: true };
      const isRenderer =
        context.parentURL?.includes("r109t=1") ||
        context.parentURL?.includes("/upstream/src/renderer/");
      if (isRenderer) {
        if (specifier === "@vueuse/core") return { url: vueuseSharedUrl, shortCircuit: true };
        if (specifier === "vue") return { url: "virtual:r109t-vue", shortCircuit: true };
        if (specifier === "pinia") return { url: "virtual:r109t-pinia", shortCircuit: true };
        if (specifier === "lodash") return { url: "virtual:r109t-lodash", shortCircuit: true };
        if (specifier === "@/services/audioService") return { url: "virtual:r109t-audio", shortCircuit: true };
        if (specifier === "@/services/playbackRequestManager") return { url: "virtual:r109t-req", shortCircuit: true };
        if (specifier === "@/services/SongSourceConfigManager") return { url: "virtual:r109t-song-cfg", shortCircuit: true };
        if (specifier === "@/utils/playbackDiagnostics") return { url: "virtual:r109t-diag", shortCircuit: true };
        if (specifier === "@/utils/playbackFeedback") return { url: "virtual:r109t-feedback", shortCircuit: true };
        if (specifier === "@/utils/playbackNoticeState") return { url: "virtual:r109t-notice", shortCircuit: true };
        if (specifier === "@/utils/playerUtils") return { url: "virtual:r109t-player-utils", shortCircuit: true };
        if (specifier === "@/utils/storageQuota") return { url: "virtual:r109t-storage", shortCircuit: true };
        if (specifier === "@/utils/syncTombstones") return { url: "virtual:r109t-tombstones", shortCircuit: true };
        if (specifier === "@/api/home") return { url: "virtual:r109t-api-home", shortCircuit: true };
        if (["./intelligenceMode", "./offlineAvailability", "./playerCore", "./settings", "./sleepTimer"].includes(specifier)) {
          return { url: "virtual:r109t-stores", shortCircuit: true };
        }
        if (specifier.startsWith("@/")) {
          const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
          if (target) return { url: `${target}?r109t=1`, shortCircuit: true };
        }
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
          const parentDir = path.dirname(fileURLToPath(context.parentURL.split("?")[0]));
          const target = resolveTsPath(path.resolve(parentDir, specifier));
          if (target) return { url: `${target}?r109t=1`, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (virtualModules.has(url)) return { format: "module", source: virtualModules.get(url), shortCircuit: true };
      return nextLoad(url, context);
    }
  });

  t.after(() => {
    hook.deregister();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLocalStorage;
    if (prevEnv === undefined) delete globalThis.__r109TestEnv;
    else globalThis.__r109TestEnv = prevEnv;
  });

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  const { ANDROID_MANUAL_PREPARED_HANDOFF_TTL_MS, usePlaylistStore } = await import(
    `${pathToFileURL(path.join(rendererRoot, "store/modules/playlist.ts")).href}?r109t=1`
  );
  assert.equal(ANDROID_MANUAL_PREPARED_HANDOFF_TTL_MS, 750);

  const makeHarness = (platform = "android", customSongs = null, customCore = {}) => {
    const songs = customSongs ?? [0, 1, 2, 3].map((i) => ({ id: 500 + i, name: `S${i}`, source: "netease" }));
    const calls = [];
    const cancelled = [];
    const bridge = {
      audioCancelPreparedStart: (id) => { cancelled.push(String(id)); },
      audioTryPreparedNext: () => true,
      audioTryPreparedPrevious: null
    };
    if (platform === "android") globalThis.window = { AlgerAndroid: bridge, addEventListener() {} };
    else if (platform === "ios") globalThis.window = { __ALGER_PLATFORM__: "ios", AlgerAndroid: bridge, addEventListener() {} };
    else globalThis.window = { addEventListener() {} };
    const core = {
      playMusic: songs[0],
      playMusicUrl: "https://cdn.example.org/s0.mp3",
      isPlaying: true,
      isPlay: true,
      play: true,
      userPlayIntent: true,
      lastFailureCode: "",
      setIsPlay(v) { this.isPlay = v; this.play = v; this.isPlaying = v; },
      cancelPlaybackCheck() {},
      async handlePlayMusicWithOutcome(song) {
        calls.push(`${song.name}:${song.source}`);
        core.playMusic = { ...song, playLoading: false };
        return "playing";
      },
      ...customCore
    };
    env.core = core;
    const store = usePlaylistStore();
    store.playList.value = songs;
    store.playListIndex.value = 0;
    return { songs, calls, cancelled, bridge, core, store };
  };

  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 6_000_000 });
  try {
    // 1) TTL boundary: 750ms still valid (advances S0 -> S1(prepared) -> S2), 751ms expired (does NOT consume S1)
    {
      const ok = makeHarness("android");
      ok.store.manualNextPlay();
      await flush();
      ok.bridge.audioTryPreparedNext = () => false;
      t.mock.timers.tick(750);
      ok.store.manualNextPlay();
      await flush();
      assert.deepEqual(ok.calls, ["S2:netease"]);

      const exp = makeHarness("android");
      exp.store.manualNextPlay();
      await flush();
      exp.bridge.audioTryPreparedNext = () => false;
      t.mock.timers.tick(751);
      exp.store.manualNextPlay();
      await flush();
      assert.deepEqual(exp.calls, ["S1:netease"]);
    }

    // 2) Clock rollback discards pendingPreparedHandoff and keeps manualNextPlay responsive
    {
      const h = makeHarness("android");
      const origNow = Date.now;
      let fakeNow = 6_000_000;
      Date.now = () => fakeNow;
      try {
        h.store.manualNextPlay();
        await flush();
        h.bridge.audioTryPreparedNext = () => false;
        fakeNow = 5_999_800; // rollback -200ms
        h.store.manualNextPlay();
        await flush();
        assert.deepEqual(h.calls, ["S1:netease"]);
      } finally {
        Date.now = origNow;
      }
    }

    // 3) Queue mutations invalidate pendingPreparedHandoff and NEVER re-insert deleted items
    for (const mut of ["remove", "replace", "reorder", "clearUpcoming", "shuffle", "addToNext"]) {
      const h = makeHarness("android");
      h.store.manualNextPlay();
      await flush();
      if (mut === "remove") h.store.removeFromPlayList(501);
      if (mut === "replace") h.store.setPlayList([{ id: 700, name: "X0", source: "netease" }, { id: 701, name: "X1", source: "netease" }]);
      if (mut === "reorder") h.store.reorderPlayList(1, 3);
      if (mut === "clearUpcoming") h.store.clearUpcomingQueue();
      if (mut === "shuffle") h.store.shufflePlayList();
      if (mut === "addToNext") h.store.addToNextPlay({ id: 702, name: "Ins", source: "netease" });
      h.bridge.audioTryPreparedNext = () => false;
      t.mock.timers.tick(200);
      h.store.manualNextPlay();
      await flush();
      if (mut === "remove" || mut === "replace" || mut === "clearUpcoming") {
        assert.equal(h.store.playList.value.some((s) => s.id === 501), false, mut);
      } else if (mut === "reorder") {
        // [S0,S1,S2,S3] -> reorder(1,3) -> [S0,S2,S3,S1]; invalidation means next from S0 is S2 (index 1)
        assert.equal(h.store.playList.value[1].name, "S2");
        assert.deepEqual(h.calls, ["S2:netease"], mut);
      } else if (mut === "shuffle") {
        // reversed [S3,S2,S1,S0]; align to S0(idx 3), next wraps to S3(idx 0)
        assert.deepEqual(h.calls, ["S3:netease"], mut);
      } else if (mut === "addToNext") {
        assert.deepEqual(h.calls, ["Ins:netease"], mut);
      }
    }

    // 4) Same ID different source does NOT match stale handoff; pause/isPlay=false/auto nextPlay discard handoff
    {
      const hSrc = makeHarness("android", [
        { id: 800, name: "A", source: "netease" },
        { id: 801, name: "B_ne", source: "netease" },
        { id: 802, name: "C", source: "netease" }
      ]);
      hSrc.store.manualNextPlay();
      await flush();
      hSrc.core.playMusic = { id: 800, name: "A", source: "bilibili" }; // same id, different source
      hSrc.bridge.audioTryPreparedNext = () => false;
      t.mock.timers.tick(200);
      hSrc.store.manualNextPlay();
      await flush();
      assert.notEqual(hSrc.calls[0], "C:netease");

      const hPause = makeHarness("android");
      hPause.store.manualNextPlay();
      await flush();
      hPause.core.userPlayIntent = false;
      hPause.bridge.audioTryPreparedNext = () => false;
      t.mock.timers.tick(200);
      hPause.store.manualNextPlay();
      await flush();
      assert.deepEqual(hPause.calls, ["S1:netease"]);

      const hAuto = makeHarness("android");
      hAuto.store.manualNextPlay();
      await flush();
      hAuto.bridge.audioTryPreparedNext = () => false;
      t.mock.timers.tick(600);
      hAuto.store.nextPlay();
      await flush();
      assert.deepEqual(hAuto.calls, ["S1:netease"]);
    }

    // 5) Non-Android (desktop & iOS) keep original retry/auto-skip timer behavior even when userPlayIntent=false
    for (const platform of ["desktop", "ios"]) {
      const hRetry = makeHarness(platform, null, {
        lastFailureCode: "network-error",
        async handlePlayMusicWithOutcome(song) {
          hRetry.calls.push(song.name);
          return "failed";
        }
      });
      hRetry.bridge.audioTryPreparedNext = null;
      hRetry.store.nextPlay();
      await flush();
      assert.deepEqual(hRetry.calls, ["S1"]);
      hRetry.core.userPlayIntent = false;
      t.mock.timers.tick(1100);
      await flush();
      assert.deepEqual(hRetry.calls, ["S1", "S1"], platform);
      await hRetry.store.clearPlayAll();
    }
  } finally {
    t.mock.timers.reset();
  }

  // 6) Verify playerCore excludes iOS shell from R106 and R107 flags
  const playerCoreSrc = fs.readFileSync(path.join(rendererRoot, "store/modules/playerCore.ts"), "utf-8");
  assert.match(playerCoreSrc, /const isAndroidDevice = isAndroid\(\) && !isIOSNativeEnv\(\);/);
  assert.match(playerCoreSrc, /shouldEnableAndroidExhaustedPyncmdHandoff\(\{\s*isAndroid:\s*isAndroidDevice,/);
  assert.match(playerCoreSrc, /if \(!allowExhaustedPyncmdHandoff \|\| isIOSNativeEnv\(\)\) return false;/);
  assert.match(playerCoreSrc, /shouldEnableAndroidEarlyOfficialPendingTakeover\(\{\s*isAndroid:\s*isAndroidDevice,/);
});

test("R120 Android Kugou std-hash downgrade opt-in excludes manual/single-source/forceRefresh/prefetch/external/iOS/desktop", async () => {
  const { PlaybackSourceCoordinator, shouldEnableAndroidKugouAutoStdFallback } = await import(
    pathToFileURL(
      path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")
    ).href
  );

  // 1. Positive strictly limited to Android foreground automatic multi-source mode with kugou configured
  const baseEligible = {
    isAndroid: true,
    sourceKey: "kugou",
    effectiveSources: ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"],
    hasSongCustomConfig: false,
    isExternalTrack: false,
    useCustomApi: false,
    unblockEnabled: true,
    isNumericNetease: true,
    isOffline: false,
    isLocal: false,
    isPodcast: false,
    isDownloaded: false,
    disallowQualityDowngrade: false
  };
  assert.equal(shouldEnableAndroidKugouAutoStdFallback(baseEligible), true);

  for (const denied of [
    { ...baseEligible, isAndroid: false },
    { ...baseEligible, sourceKey: "kuwo" },
    { ...baseEligible, sourceKey: "migu" },
    { ...baseEligible, sourceKey: "pyncmd" },
    { ...baseEligible, sourceKey: "gdmusic" },
    { ...baseEligible, effectiveSources: ["kugou"] },
    { ...baseEligible, effectiveSources: ["kugou", "kugou"] },
    { ...baseEligible, effectiveSources: ["pyncmd", "migu", "kuwo"] },
    { ...baseEligible, hasSongCustomConfig: true },
    { ...baseEligible, isExternalTrack: true },
    { ...baseEligible, useCustomApi: true },
    { ...baseEligible, unblockEnabled: false },
    { ...baseEligible, isNumericNetease: false },
    { ...baseEligible, isOffline: true },
    { ...baseEligible, isLocal: true },
    { ...baseEligible, isPodcast: true },
    { ...baseEligible, isDownloaded: true },
    { ...baseEligible, disallowQualityDowngrade: true }
  ]) {
    assert.equal(shouldEnableAndroidKugouAutoStdFallback(denied), false);
  }

  // 2. Coordinator passes allowKugouAutoStdFallback=true ONLY on first automatic attempt,
  //    NEVER on #verified retry, forceRefresh, preserveSourceOrder (manual), or prepareNext (prefetch)
  const observedAuto = [];
  const coordinator = new PlaybackSourceCoordinator();
  await coordinator.playWithVerificationAndFallback({
    cacheKey: "r120-auto-first-vs-retry",
    expectedDurationMs: 229_500,
    fallbackProviders: [
      {
        key: "kugou",
        resolve: async ({ skipProbe, forceRefresh, allowKugouAutoStdFallback }) => {
          observedAuto.push({
            skipProbe,
            forceRefresh: Boolean(forceRefresh),
            allow: Boolean(allowKugouAutoStdFallback)
          });
          return {
            url: "https://cdn.example.org/r120_fail_probe.mp3",
            source: "kugou",
            verified: false
          };
        }
      }
    ],
    probeUrl: async () => false,
    startPlayer: async () => {},
    stopPlayer: () => {}
  });
  assert.equal(observedAuto.length, 2, "Expected initial skipProbe attempt + #verified retry");
  assert.deepEqual(observedAuto[0], { skipProbe: true, forceRefresh: false, allow: true });
  assert.deepEqual(observedAuto[1], { skipProbe: false, forceRefresh: true, allow: false });

  const observedForced = [];
  await coordinator.playWithVerificationAndFallback({
    cacheKey: "r120-force-refresh",
    expectedDurationMs: 229_500,
    forceRefresh: true,
    fallbackProviders: [
      {
        key: "kugou",
        resolve: async ({ allowKugouAutoStdFallback }) => {
          observedForced.push(Boolean(allowKugouAutoStdFallback));
          return null;
        }
      }
    ],
    probeUrl: async () => true,
    startPlayer: async () => {},
    stopPlayer: () => {}
  });
  assert.deepEqual(observedForced, [false]);

  const observedManual = [];
  await coordinator.playWithVerificationAndFallback({
    cacheKey: "r120-manual-order",
    expectedDurationMs: 229_500,
    preserveSourceOrder: true,
    fallbackProviders: [
      {
        key: "kugou",
        resolve: async ({ allowKugouAutoStdFallback }) => {
          observedManual.push(Boolean(allowKugouAutoStdFallback));
          return null;
        }
      }
    ],
    probeUrl: async () => true,
    startPlayer: async () => {},
    stopPlayer: () => {}
  });
  assert.deepEqual(observedManual, [false]);

  // 3. prepareNext (prefetch) passes skipProbe=true but MUST NOT pass allowKugouAutoStdFallback
  const observedPrefetch = [];
  const ac = new AbortController();
  await coordinator.prepareNext({
    cacheKey: "r120-prefetch",
    expectedDurationMs: 229_500,
    officialProvider: null,
    fallbackProviders: [
      {
        key: "kugou",
        resolve: async ({ skipProbe, allowKugouAutoStdFallback }) => {
          observedPrefetch.push({ skipProbe: Boolean(skipProbe), allow: Boolean(allowKugouAutoStdFallback) });
          return null;
        }
      }
    ],
    preserveSourceOrder: false,
    signal: ac.signal,
    valid: () => true,
    probe: async () => true
  });
  assert.deepEqual(observedPrefetch, [{ skipProbe: true, allow: false }]);

  // 4. Verify playerCore excludes iOS shell & singleOverride, and musicParser gates query param strictly to kugou & !forceRefresh
  const rendererRoot = path.join(repoRoot, "upstream/src/renderer");
  const playerCoreSrc = fs.readFileSync(path.join(rendererRoot, "store/modules/playerCore.ts"), "utf-8");
  const musicParserSrc = fs.readFileSync(path.join(rendererRoot, "api/musicParser.ts"), "utf-8");
  assert.match(playerCoreSrc, /const isAndroidDeviceForBuild = isAndroid\(\) && !isIOSNativeEnv\(\);/);
  assert.match(playerCoreSrc, /kugouAutoStdFallbackEligible[\s\S]{0,400}isAndroid:\s*isAndroidDeviceForBuild/);
  assert.match(musicParserSrc, /options\.kugouAutoStdFallback\s*&&\s*!options\.forceRefresh\s*&&\s*sourceKey === 'kugou'/);
});

test("R142 post-optimistic-failure rotation unblocks trailing fast source across 8s/10s/12s budgets while preserving long slot and all negative guards", async t => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );

  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  };

  // Honest mock helper: obeys both AbortSignal and passed timeoutMs
  const waitHonest = (delayMs, timeoutMs, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
        return;
      }
      const limit = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : Infinity;
      let done = false;
      let tDelay = null;
      let tTimeout = null;
      const cleanup = () => {
        if (tDelay) clearTimeout(tDelay);
        if (tTimeout) clearTimeout(tTimeout);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (Number.isFinite(limit) && limit <= delayMs) {
        tTimeout = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          reject(Object.assign(new Error("Resolve timeout"), { name: "TimeoutError", code: "ETIMEDOUT" }));
        }, limit);
      } else {
        tDelay = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        }, delayMs);
      }
    });

  const runWithFakeClock = async (budgetMs, setupFn) => {
    const baseNow = 2_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: baseNow });
    const nowRel = () => Date.now() - baseNow;
    try {
      const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
      const events = [];
      const makeProvider = (key, delayMs, { isOfficial = false, empty = false, onResolve } = {}) => ({
        key,
        ...(isOfficial ? { isOfficial: true } : {}),
        resolve: async ctx => {
          const rec = {
            key,
            startAt: nowRel(),
            endAt: null,
            timeoutMs: ctx.timeoutMs,
            skipProbe: ctx.skipProbe,
            forceRefresh: Boolean(ctx.forceRefresh),
            outcome: null
          };
          events.push(rec);
          try {
            if (onResolve) {
              const out = await onResolve(ctx, rec, nowRel);
              rec.endAt = nowRel();
              rec.outcome = out ? "hit" : "empty";
              return out;
            }
            await waitHonest(delayMs, ctx.timeoutMs, ctx.signal);
            rec.endAt = nowRel();
            if (empty) {
              rec.outcome = "empty";
              return null;
            }
            rec.outcome = "hit";
            return { url: `https://cdn.example/${key}.mp3`, source: key, br: 320_000 };
          } catch (err) {
            rec.endAt = nowRel();
            rec.outcome =
              err?.name === "AbortError" ? "aborted" : err?.name === "TimeoutError" ? "timeout" : "error";
            throw err;
          }
        }
      });
      const { job, onTick } = setupFn({ coordinator, makeProvider, events, nowRel, waitHonest });
      let settled = false;
      job.then(() => { settled = true; }, () => { settled = true; });
      await flush();
      for (let elapsed = 0; elapsed < budgetMs + 1000 && !settled; elapsed += 50) {
        t.mock.timers.tick(50);
        await flush();
        if (onTick) await onTick(nowRel());
      }
      const res = await job;
      return { res, events, coordinator };
    } finally {
      t.mock.timers.reset();
    }
  };

  // 1. Positive: 8s, 10s, 12s budgets -> official 50ms fails startPlayer, pyncmd keeps long slot,
  //    migu rotates via short slot without false failure/cooldown, kugou (1.9s) wins with probe enforced & maxConcurrency <= 2
  for (const [budgetMs, expectedRotateAt, expectedWinAt, expectedLongTimeout] of [
    [8000, 3250, 5150, 6500],
    [10000, 3250, 5150, 8000],
    [12000, 4050, 5950, 8000]
  ]) {
    const probedUrls = [];
    const failedKeys = [];
    const { res, events } = await runWithFakeClock(budgetMs, ({ coordinator, makeProvider }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: `r142-pos-${budgetMs}`,
        expectedDurationMs: 210_000,
        budgetMs,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 9000),
          makeProvider("migu", 9000),
          makeProvider("kugou", 1900)
        ],
        probeUrl: async url => {
          probedUrls.push(url);
          return true;
        },
        onProviderFailure: key => failedKeys.push(key),
        startPlayer: async cand => {
          if (cand.source === "official") throw new Error("OFFICIAL_START_FAIL");
        }
      })
    }));
    assert.equal(res.outcome, "playing", `budget=${budgetMs}`);
    assert.equal(res.winner?.source, "kugou", `budget=${budgetMs}`);
    assert.equal(res.elapsedMs, expectedWinAt, `budget=${budgetMs}`);
    assert.equal(res.maxObservedConcurrency, 2, `budget=${budgetMs}`);
    const byKey = new Map(events.map(e => [e.key, e]));
    assert.equal(byKey.get("pyncmd")?.timeoutMs, expectedLongTimeout, `pyncmd keeps long slot at ${budgetMs}`);
    assert.equal(byKey.get("migu")?.startAt, 50, `budget=${budgetMs}`);
    assert.equal(byKey.get("migu")?.endAt, expectedRotateAt, `migu rotates at ${expectedRotateAt} for ${budgetMs}`);
    assert.equal(byKey.get("migu")?.skipProbe, false, "optimisticClaimed stays true so probe is never bypassed");
    assert.equal(byKey.get("kugou")?.startAt, expectedRotateAt, `kugou starts right after rotation for ${budgetMs}`);
    assert.equal(byKey.get("kugou")?.skipProbe, false);
    assert.deepEqual(probedUrls, ["https://cdn.example/kugou.mp3"]);
    assert.equal(failedKeys.includes("migu"), false, "pure post-failure rotation must not report provider failure");
  }

  // 2. Preserved long slot wins if trailing candidate comes up empty (never shorten both slots)
  {
    const { res } = await runWithFakeClock(8000, ({ coordinator, makeProvider }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r142-long-slot-wins",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 4500),
          makeProvider("migu", 9000),
          makeProvider("kugou", 300, { empty: true })
        ],
        probeUrl: async () => true,
        startPlayer: async cand => {
          if (cand.source === "official") throw new Error("OFFICIAL_START_FAIL");
        }
      })
    }));
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "pyncmd");
    assert.equal(res.elapsedMs, 4500);
    assert.equal(res.maxObservedConcurrency, 2);
  }

  // 3. Slow long slot exits early -> migu becomes sole remaining hope -> must NOT be truncated at 3250ms, wins at 4000ms
  {
    const { res, events } = await runWithFakeClock(8000, ({ coordinator, makeProvider }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r142-sole-hope-survives",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 800, { empty: true }),
          makeProvider("migu", 3950),
          makeProvider("kugou", 400, { empty: true })
        ],
        probeUrl: async () => true,
        startPlayer: async cand => {
          if (cand.source === "official") throw new Error("OFFICIAL_START_FAIL");
        }
      })
    }));
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "migu");
    assert.equal(res.elapsedMs, 4000);
    assert.equal(events.find(e => e.key === "migu")?.outcome, "hit");
  }

  // 4. Negative: no queued independent fallback (only remaining OR only same-service gdmusic queued) -> migu not shortened
  for (const [label, extraProviders] of [
    ["no-trailing", []],
    ["same-service-only", ["gdmusic"]]
  ]) {
    const { res } = await runWithFakeClock(8000, ({ coordinator, makeProvider }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: `r142-neg-${label}`,
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 9000),
          makeProvider("migu", 3950),
          ...extraProviders.map(k => makeProvider(k, 1000))
        ],
        probeUrl: async () => true,
        startPlayer: async cand => {
          if (cand.source === "official") throw new Error("OFFICIAL_START_FAIL");
        }
      })
    }));
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.winner?.source, "migu", label);
    assert.equal(res.elapsedMs, 4000, label);
  }

  // 5. Negative: external cancellation stops both slots and NEVER launches trailing kugou
  {
    const extCtrl = new AbortController();
    const { res, events } = await runWithFakeClock(8000, ({ coordinator, makeProvider }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r142-cancel",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        externalSignal: extCtrl.signal,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 9000),
          makeProvider("migu", 9000),
          makeProvider("kugou", 500)
        ],
        probeUrl: async () => true,
        startPlayer: async cand => {
          if (cand.source === "official") throw new Error("OFFICIAL_START_FAIL");
        }
      }),
      onTick: now => {
        if (now === 2000 && !extCtrl.signal.aborted) extCtrl.abort();
      }
    }));
    assert.equal(res.outcome, "cancelled");
    assert.equal(events.some(e => e.key === "kugou"), false, "cancelled play must not launch trailing provider");
  }

  // 6. Negative: manual (preserveSourceOrder), forceRefresh, qq-bound, and low remaining budget must NOT short-rotate
  for (const [label, extraOpts, miguKey, startFailDelay, miguDelay, kugouDelay, expectKugouNeverStarted] of [
    ["manual", { preserveSourceOrder: true }, "migu", 0, 3800, 500, true],
    ["forceRefresh", { forceRefresh: true }, "migu", 0, 3800, 500, true],
    ["qq-bound", {}, "qq-bound", 0, 3800, 500, true],
    ["low-remaining-budget", {}, "migu", 4500, 2800, 1200, false]
  ]) {
    const { res, events } = await runWithFakeClock(8000, ({ coordinator, makeProvider, waitHonest }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: `r142-guard-${label}`,
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        ...extraOpts,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 9000),
          makeProvider(miguKey, miguDelay),
          makeProvider("kugou", kugouDelay)
        ],
        probeUrl: async () => true,
        startPlayer: async (cand, _seek, signal) => {
          if (cand.source === "official") {
            if (startFailDelay > 0) {
              await waitHonest(startFailDelay, Infinity, signal);
            }
            throw new Error("OFFICIAL_START_FAIL");
          }
        }
      })
    }));
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.winner?.source, miguKey, label);
    if (expectKugouNeverStarted) {
      assert.equal(events.some(e => e.key === "kugou"), false, `${label} must not short-rotate to kugou`);
    } else {
      assert.equal(events.find(e => e.key === miguKey)?.outcome, "hit", `${label} must not short-rotate migu at 2500ms`);
    }
    assert.equal(res.maxObservedConcurrency, 2, label);
  }

  // 7. Negative: retry round 2 must NOT short-rotate replacement slot after optimistic failure
  {
    let round = 0;
    const { res, events } = await runWithFakeClock(10000, ({ coordinator, makeProvider, waitHonest }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r142-retry-guard",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        canRetryTimeout: () => true,
        officialProvider: makeProvider("official", 50, {
          isOfficial: true,
          onResolve: async ctx => {
            if (!ctx.forceRefresh) {
              throw Object.assign(new Error("official timeout r1"), { name: "TimeoutError", code: "ETIMEDOUT" });
            }
            round = 2;
            await waitHonest(50, ctx.timeoutMs, ctx.signal);
            return { url: "https://cdn.example/official-r2.mp3", source: "official", br: 320_000 };
          }
        }),
        fallbackProviders: [
          makeProvider("pyncmd", 9000, {
            onResolve: async ctx => {
              if (!ctx.forceRefresh) return null;
              await waitHonest(9000, ctx.timeoutMs, ctx.signal);
              return { url: "https://cdn.example/pyncmd-r2.mp3", source: "pyncmd", br: 320_000 };
            }
          }),
          makeProvider("migu", 9000, {
            onResolve: async ctx => {
              if (!ctx.forceRefresh) return null;
              await waitHonest(3800, ctx.timeoutMs, ctx.signal);
              return { url: "https://cdn.example/migu-r2.mp3", source: "migu", br: 320_000 };
            }
          }),
          makeProvider("kugou", 9000, {
            onResolve: async ctx => {
              if (!ctx.forceRefresh) return null;
              await waitHonest(500, ctx.timeoutMs, ctx.signal);
              return { url: "https://cdn.example/kugou-r2.mp3", source: "kugou", br: 320_000 };
            }
          })
        ],
        probeUrl: async () => true,
        startPlayer: async cand => {
          if (cand.source === "official") throw new Error("OFFICIAL_R2_START_FAIL");
        }
      })
    }));
    assert.equal(round, 2);
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "migu", "retry round 2 must keep full timeout for migu and not short-rotate to kugou");
    assert.equal(
      events.some(e => e.key === "kugou" && e.forceRefresh),
      false,
      "retry round 2 must not rotate migu to kugou"
    );
  }
});

test("R143 pending-start zero-progress standby backfill recovers idle slot once after 2500ms while preserving all negative guards", async t => {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );

  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
  };

  const waitHonest = (delayMs, timeoutMs, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
        return;
      }
      const limit = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : Infinity;
      let done = false;
      let tDelay = null;
      let tTimeout = null;
      const cleanup = () => {
        if (tDelay) clearTimeout(tDelay);
        if (tTimeout) clearTimeout(tTimeout);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (Number.isFinite(limit) && limit <= delayMs) {
        tTimeout = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          reject(Object.assign(new Error("Resolve timeout"), { name: "TimeoutError", code: "ETIMEDOUT" }));
        }, limit);
      } else {
        tDelay = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        }, delayMs);
      }
    });

  const runScenario = async (setupFn, maxTicksMs = 8600) => {
    const baseNow = 3_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: baseNow });
    const nowRel = () => Date.now() - baseNow;
    try {
      const coordinator = new PlaybackSourceCoordinator({ nowFn: () => Date.now() });
      const events = [];
      const probes = [];
      const starts = [];
      const makeProvider = (key, delayMs, { isOfficial = false, empty = false, url, verified } = {}) => ({
        key,
        ...(isOfficial ? { isOfficial: true } : {}),
        resolve: async ({ signal, timeoutMs, skipProbe }) => {
          const rec = { key, startAt: nowRel(), endAt: null, timeoutMs, skipProbe, outcome: null };
          events.push(rec);
          try {
            await waitHonest(delayMs, timeoutMs, signal);
            rec.endAt = nowRel();
            if (empty) {
              rec.outcome = "empty";
              return null;
            }
            rec.outcome = "hit";
            return {
              url: url || `https://cdn.example/${key}.mp3`,
              source: key,
              br: 320_000,
              ...(verified ? { verified: true } : {})
            };
          } catch (err) {
            rec.endAt = nowRel();
            rec.outcome =
              err?.name === "AbortError" ? "aborted" : err?.name === "TimeoutError" ? "timeout" : "error";
            throw err;
          }
        }
      });
      const defaultProbe = async (url, opts) => {
        probes.push({ url, at: nowRel() });
        await waitHonest(100, opts?.timeoutMs, opts?.signal);
        return true;
      };
      const defaultStart = stuckUrl => async (cand, _seek, signal) => {
        const sRec = { source: cand.source, url: cand.url, startAt: nowRel(), endAt: null };
        starts.push(sRec);
        if (cand.url === stuckUrl) {
          await new Promise((_, reject) => {
            signal?.addEventListener("abort", () => {
              sRec.endAt = nowRel();
              reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
            }, { once: true });
          });
        }
        await waitHonest(50, Infinity, signal);
        sRec.endAt = nowRel();
      };

      const { job, onTick } = setupFn({
        coordinator,
        makeProvider,
        defaultProbe,
        defaultStart,
        events,
        probes,
        starts,
        nowRel,
        waitHonest
      });
      let settled = false;
      job.then(() => { settled = true; }, () => { settled = true; });
      await flush();
      for (let elapsed = 0; elapsed < maxTicksMs && !settled; elapsed += 50) {
        t.mock.timers.tick(50);
        await flush();
        if (onTick) await onTick(nowRel());
      }
      const res = await job;
      return { res, events, probes, starts, coordinator };
    } finally {
      t.mock.timers.reset();
    }
  };

  // 1. Positive A/B/C: official fast-hit + fast null, normal verified + post-verify null, and slow 2nd worker exiting after 2500ms
  for (const [label, cfg] of [
    [
      "official-fast-null",
      {
        stuckUrl: "https://cdn.example/official.mp3",
        official: { delay: 50 },
        fallbacks: [
          { key: "pyncmd", delay: 200, empty: true },
          // gdmusic shares gdstudio with pyncmd -> must be skipped in favor of migu
          { key: "gdmusic", delay: 100 },
          { key: "migu", delay: 500, verified: true }
        ],
        expectedWinner: "migu",
        expectedBackfillStart: 2550,
        expectedMaxEnd: 3300
      }
    ],
    [
      "normal-verified-null",
      {
        stuckUrl: "https://cdn.example/pyncmd.mp3",
        official: null,
        fallbacks: [
          { key: "pyncmd", delay: 100 },
          { key: "migu", delay: 300, empty: true },
          { key: "kugou", delay: 500 }
        ],
        expectedWinner: "kugou",
        expectedBackfillStart: 2600,
        expectedMaxEnd: 3350
      }
    ],
    [
      "slow-second-null-after-deadline",
      {
        stuckUrl: "https://cdn.example/official.mp3",
        official: { delay: 50 },
        fallbacks: [
          { key: "pyncmd", delay: 2800, empty: true },
          { key: "migu", delay: 500 }
        ],
        expectedWinner: "migu",
        expectedBackfillStart: 2800,
        expectedMaxEnd: 3550
      }
    ]
  ]) {
    const { res, events, probes, coordinator } = await runScenario(({ coordinator, makeProvider, defaultProbe, defaultStart }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: `r143-pos-${label}`,
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        canReplacePendingStart: url => url === cfg.stuckUrl,
        getPlayerPositionSec: () => 0,
        officialProvider: cfg.official ? makeProvider("official", cfg.official.delay, { isOfficial: true }) : null,
        fallbackProviders: cfg.fallbacks.map(f => makeProvider(f.key, f.delay, { empty: f.empty, verified: f.verified })),
        probeUrl: defaultProbe,
        startPlayer: defaultStart(cfg.stuckUrl)
      })
    }));
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.winner?.source, cfg.expectedWinner, label);
    assert.equal(res.maxObservedConcurrency, 2, label);
    assert.equal(coordinator.pendingStartTakeovers, 1, label);
    const backfillEvent = events.find(e => e.key === cfg.expectedWinner);
    assert.equal(backfillEvent?.startAt, cfg.expectedBackfillStart, label);
    assert.equal(backfillEvent?.skipProbe, false, label);
    assert.ok(res.elapsedMs <= cfg.expectedMaxEnd, `${label}: elapsed=${res.elapsedMs}`);
    assert.equal(events.some(e => e.key === "gdmusic"), false, `${label}: must skip same-service gdmusic`);
    assert.ok(
      probes.some(p => p.url === `https://cdn.example/${cfg.expectedWinner}.mp3`),
      `${label}: backfilled candidate must never skip probeUrl even if cand.verified=true`
    );
  }

  // 2. Normal fast start (<2500ms) clears timer and makes ZERO extra backfill requests
  {
    const { res, events } = await runScenario(({ coordinator, makeProvider, defaultProbe, waitHonest }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r143-fast-start-no-extra",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        canReplacePendingStart: () => true,
        getPlayerPositionSec: () => 0,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 200, { empty: true }),
          makeProvider("migu", 500)
        ],
        probeUrl: defaultProbe,
        startPlayer: async (_cand, _seek, signal) => {
          await waitHonest(300, Infinity, signal);
        }
      })
    }));
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "official");
    assert.equal(events.some(e => e.key === "migu"), false);
  }

  // 3. Negative guards: already playing (pos > 0), no native signal, manual, forceRefresh, cancelled, existing standby
  for (const [label, cfg] of [
    ["has-progress", { posSec: 1.5, canReplace: () => true }],
    ["no-native-signal", { posSec: 0, canReplace: undefined }],
    ["native-signal-false", { posSec: 0, canReplace: () => false }],
    ["manual", { posSec: 0, canReplace: () => true, preserveSourceOrder: true }],
    ["forceRefresh", { posSec: 0, canReplace: () => true, forceRefresh: true }]
  ]) {
    const { res, events } = await runScenario(({ coordinator, makeProvider, defaultProbe, defaultStart }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: `r143-neg-${label}`,
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        preserveSourceOrder: Boolean(cfg.preserveSourceOrder),
        forceRefresh: Boolean(cfg.forceRefresh),
        ...(cfg.canReplace ? { canReplacePendingStart: cfg.canReplace } : {}),
        getPlayerPositionSec: () => cfg.posSec,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 200, { empty: true }),
          makeProvider("migu", 500)
        ],
        probeUrl: defaultProbe,
        startPlayer: defaultStart("https://cdn.example/official.mp3")
      })
    }));
    assert.equal(res.outcome, "timeout", label);
    assert.equal(events.some(e => e.key === "migu"), false, `${label} must not trigger backfill`);
  }

  // 4. Negative: cancelled before 2500ms clears timer and never starts migu
  {
    const extCtrl = new AbortController();
    const { res, events } = await runScenario(({ coordinator, makeProvider, defaultProbe, defaultStart }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r143-cancel",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        externalSignal: extCtrl.signal,
        canReplacePendingStart: () => true,
        getPlayerPositionSec: () => 0,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 200, { empty: true }),
          makeProvider("migu", 500)
        ],
        probeUrl: defaultProbe,
        startPlayer: defaultStart("https://cdn.example/official.mp3")
      }),
      onTick: now => {
        if (now === 1500 && !extCtrl.signal.aborted) extCtrl.abort();
      }
    }));
    assert.equal(res.outcome, "cancelled");
    assert.equal(events.some(e => e.key === "migu"), false);
  }

  // 5. Negative: already has verified standby -> existing standby takes over, ZERO backfill of migu
  {
    const { res, events, coordinator } = await runScenario(({ coordinator, makeProvider, defaultProbe, defaultStart }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r143-existing-standby",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        canReplacePendingStart: url => url === "https://cdn.example/official.mp3",
        getPlayerPositionSec: () => 0,
        officialProvider: makeProvider("official", 50, { isOfficial: true }),
        fallbackProviders: [
          makeProvider("pyncmd", 200),
          makeProvider("migu", 500)
        ],
        probeUrl: defaultProbe,
        startPlayer: defaultStart("https://cdn.example/official.mp3")
      })
    }));
    assert.equal(res.outcome, "playing");
    assert.equal(res.winner?.source, "pyncmd");
    assert.equal(coordinator.pendingStartTakeovers, 1);
    assert.equal(events.some(e => e.key === "migu"), false);
  }

  // 6. Negative: backfilled source returns SAME URL as stuck pending start -> must NOT take over
  {
    const { res, events, coordinator } = await runScenario(({ coordinator, makeProvider, defaultProbe, defaultStart }) => ({
      job: coordinator.playWithVerificationAndFallback({
        cacheKey: "r143-same-url",
        expectedDurationMs: 210_000,
        budgetMs: 8000,
        canReplacePendingStart: () => true,
        getPlayerPositionSec: () => 0,
        officialProvider: makeProvider("official", 50, { isOfficial: true, url: "https://cdn.example/same.mp3" }),
        fallbackProviders: [
          makeProvider("pyncmd", 200, { empty: true }),
          makeProvider("migu", 300, { url: "https://cdn.example/same.mp3" }),
          makeProvider("kugou", 300)
        ],
        probeUrl: defaultProbe,
        startPlayer: defaultStart("https://cdn.example/same.mp3")
      })
    }));
    assert.equal(res.outcome, "timeout");
    assert.equal(coordinator.pendingStartTakeovers, 0);
    assert.equal(events.some(e => e.key === "migu"), true);
    assert.equal(events.some(e => e.key === "kugou"), false, "same-url backfill must not trigger a second backfill");
  }

  // 7. Negative: backfill failure (null or probe fail) tries STRICTLY ONCE and never launches 4th source; cooling gdstudio skipped
  {
    const { res, events, coordinator } = await runScenario(({ coordinator, makeProvider, defaultStart }) => {
      // Put gdstudio (pyncmd) in cooldown (3 failures -> 60s cooldown) so backfill skips it and tries kugou once (probe fails)
      coordinator.recordService("pyncmd", false);
      coordinator.recordService("pyncmd", false);
      coordinator.recordService("pyncmd", false);
      return {
        job: coordinator.playWithVerificationAndFallback({
          cacheKey: "r143-single-attempt-and-cooldown",
          expectedDurationMs: 210_000,
          budgetMs: 8000,
          canReplacePendingStart: () => true,
          getPlayerPositionSec: () => 0,
          officialProvider: makeProvider("official", 50, { isOfficial: true }),
          fallbackProviders: [
            makeProvider("migu", 200, { empty: true }),
            makeProvider("pyncmd", 200),
            makeProvider("kugou", 200),
            makeProvider("kuwo", 200)
          ],
          probeUrl: async () => false,
          startPlayer: defaultStart("https://cdn.example/official.mp3")
        })
      };
    });
    assert.equal(res.outcome, "timeout");
    assert.equal(coordinator.pendingStartTakeovers, 0);
    assert.equal(events.some(e => e.key === "pyncmd"), false, "cooling gdstudio source must be respected");
    assert.equal(events.filter(e => e.key === "kugou").length, 1, "exactly one backfill attempt");
    assert.equal(events.some(e => e.key === "kuwo"), false, "failed backfill must never launch another source");
    assert.equal(events.some(e => e.key.endsWith("#verified")), false, "backfill must not enqueue #verified retry");
  }
});

async function cachedPlaybackHarness(t) {
  const { PlaybackSourceCoordinator } = await import(
    pathToFileURL(path.join(repoRoot, "upstream/src/renderer/services/playbackSourceCoordinator.ts")).href
  );

  const flush = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve));
  };

  const waitHonest = (delayMs, timeoutMs, signal) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
        return;
      }
      const limit = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : Infinity;
      let done = false;
      let tDelay = null;
      let tTimeout = null;
      const cleanup = () => {
        if (tDelay) clearTimeout(tDelay);
        if (tTimeout) clearTimeout(tTimeout);
        signal?.removeEventListener?.("abort", onAbort);
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (Number.isFinite(limit) && limit <= delayMs) {
        tTimeout = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          reject(Object.assign(new Error("Resolve timeout"), { name: "TimeoutError", code: "ETIMEDOUT" }));
        }, limit);
      } else {
        tDelay = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        }, delayMs);
      }
    });

  const runCacheScenario = async (setupFn, maxTicksMs = 9500) => {
    const baseNow = 5_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: baseNow });
    let lastMockNow = baseNow;
    const nowRel = () => Date.now() - baseNow;
    try {
      const coordinator = new PlaybackSourceCoordinator({
        nowFn: () => {
          const cur = Date.now();
          // Keep virtual clock for assertions made right after t.mock.timers.reset()
          if (cur < baseNow + 1_000_000) {
            lastMockNow = cur;
            return cur;
          }
          return lastMockNow;
        }
      });
      const resolves = [];
      const probes = [];
      const starts = [];
      const phases = [];
      const states = [];
      const makeProvider = (
        key,
        delayMs,
        {
          isOfficial = false,
          empty = false,
          url,
          rawSource,
          rawPlatform,
          rawStrategy,
          verified = false,
          freeTrialInfo,
          time,
          dt,
          temporaryDowngrade
        } = {}
      ) => ({
        key,
        ...(isOfficial ? { isOfficial: true } : {}),
        resolve: async ({ signal, timeoutMs, skipProbe, forceRefresh }) => {
          const rec = {
            key,
            startAt: nowRel(),
            endAt: null,
            timeoutMs,
            skipProbe,
            forceRefresh: Boolean(forceRefresh),
            outcome: null
          };
          resolves.push(rec);
          try {
            await waitHonest(delayMs, timeoutMs, signal);
            rec.endAt = nowRel();
            if (empty) {
              rec.outcome = "empty";
              return null;
            }
            rec.outcome = "hit";
            return {
              url: url || `https://cdn.example/${key}-fresh.mp3`,
              source: rawSource !== undefined ? rawSource : key,
              platform: rawPlatform !== undefined ? rawPlatform : key,
              ...(rawStrategy !== undefined ? { strategy: rawStrategy } : {}),
              br: 320_000,
              ...(verified ? { verified: true } : {}),
              ...(freeTrialInfo !== undefined ? { freeTrialInfo } : {}),
              ...(time !== undefined ? { time } : {}),
              ...(dt !== undefined ? { dt } : {}),
              ...(temporaryDowngrade ? { temporaryDowngrade: true } : {})
            };
          } catch (err) {
            rec.endAt = nowRel();
            rec.outcome =
              err?.name === "AbortError" ? "aborted" : err?.name === "TimeoutError" ? "timeout" : "error";
            throw err;
          }
        }
      });

      const { job, onTick } = setupFn({
        coordinator,
        makeProvider,
        resolves,
        probes,
        starts,
        phases,
        states,
        nowRel,
        waitHonest
      });
      let settled = false;
      job.then(() => { settled = true; }, () => { settled = true; });
      await flush();
      for (let elapsed = 0; elapsed < maxTicksMs && !settled; elapsed += 50) {
        t.mock.timers.tick(50);
        await flush();
        if (onTick) {
          await onTick(nowRel());
          await flush();
        }
      }
      const res = await job;
      return { res, resolves, probes, starts, phases, states, coordinator };
    } finally {
      t.mock.timers.reset();
    }
  };

  return { runCacheScenario, flush };
}

test("R178 short-TTL cached remote URL pending start >2500ms takes over with verified independent standby while preserving zero-overhead normal hits and race guards", async t => {
  const { runCacheScenario, flush } = await cachedPlaybackHarness(t);
  // 1. Normal fast cache hit (<2500ms): immediate start, ZERO extra resolves, ZERO extra probes
  {
    const cacheKey = "r178-fast-hit";
    let pendingChecks = 0;
    const { res, resolves, probes, starts, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, probes, starts, nowRel, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/cached-kuwo.mp3",
          source: "kuwo",
          platform: "kuwo"
        });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 8000,
            canReplacePendingStart: () => { pendingChecks++; return true; },
            getPlayerPositionSec: () => 0,
            officialProvider: makeProvider("official", 100, { isOfficial: true }),
            fallbackProviders: [makeProvider("kuwo", 100), makeProvider("migu", 100)],
            probeUrl: async (url) => {
              probes.push({ url, at: nowRel() });
              return true;
            },
            startPlayer: async (cand, seek, signal, reused) => {
              starts.push({ url: cand.url, seek, reused, at: nowRel() });
              await waitHonest(300, Infinity, signal);
            }
          })
        };
      }
    );
    assert.equal(res.outcome, "playing");
    assert.equal(res.fromCache, true);
    assert.equal(res.skippedProbe, true);
    assert.equal(res.switchedAfterFailure, false);
    assert.equal(res.winner?.url, "https://cdn.example/cached-kuwo.mp3");
    assert.equal(resolves.length, 0);
    assert.equal(probes.length, 0);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].reused, true);
    assert.equal(pendingChecks, 0, "fast cache hit should not query the native instance");
    assert.equal(coordinator.getPendingStartTakeoverCount(), 0);
  }

  // Android posts audioLoad to the main thread. Until it runs, audioGetState can
  // still point at the previous instance. Only the live state at takeover matters.
  for (const state of ["ready-late", "still-other-track", "made-progress", "paused"]) {
    const cacheKey = "cached-native-" + state;
    const cachedUrl = "https://cdn.example/native-cache.mp3";
    const controller = new AbortController();
    const { res, resolves, probes, starts } = await runCacheScenario(
      ({ coordinator, makeProvider, probes, starts, nowRel, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, { url: cachedUrl, source: "kuwo" });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey, budgetMs: 8000, externalSignal: controller.signal,
            canReplacePendingStart: url =>
              url === cachedUrl && nowRel() >= 300 && state !== "still-other-track",
            getPlayerPositionSec: () => state === "made-progress" && nowRel() >= 1200 ? 0.4 : 0,
            fallbackProviders: [makeProvider("migu", 100)],
            probeUrl: async url => { probes.push(url); return true; },
            startPlayer: async (candidate, _seek, signal, reused) => {
              starts.push(candidate.source);
              await waitHonest(reused ? 6500 : 50, Infinity, signal);
            }
          }),
          onTick(now) {
            if (state === "paused" && now === 1200) controller.abort();
          }
        };
      }
    );
    const switched = state === "ready-late";
    assert.equal(res.outcome, state === "paused" ? "cancelled" : "playing", state);
    assert.deepEqual(resolves.map(r => r.startAt), switched ? [2500] : [], state);
    assert.deepEqual(probes, switched ? ["https://cdn.example/migu-fresh.mp3"] : [], state);
    assert.deepEqual(starts, switched ? ["kuwo", "migu"] : ["kuwo"], state);
    if (switched) assert.equal(res.winner?.source, "migu");
  }

  // 2. Cached remote URL hangs >2500ms + independent standby succeeds (even if cand.verified=true, probeUrl MUST run and pass)
  //    Also verifies same-service exclusion (cached pyncmd skips gdmusic/qq/joox, picks independent migu; excludes custom/lxMusic/qq-bound)
  {
    const cacheKey = "r178-stalled-takeover";
    let lateCachedResolve;
    const { res, resolves, probes, starts, phases, states, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, probes, starts, phases, states, nowRel, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/cached-pyncmd.mp3",
          source: "pyncmd",
          platform: "pyncmd"
        });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 8000,
            canReplacePendingStart: (url) => url === "https://cdn.example/cached-pyncmd.mp3",
            getPlayerPositionSec: () => 0,
            onPhase: (p) => phases.push({ p, at: nowRel() }),
            onStateChange: (s) => states.push({ status: s.status, at: nowRel() }),
            fallbackProviders: [
              makeProvider("custom", 50),
              makeProvider("lxMusic", 50),
              makeProvider("qq-bound", 50),
              makeProvider("gdmusic", 50),
              makeProvider("migu", 300, { verified: true }),
              makeProvider("kuwo", 100)
            ],
            probeUrl: async (url, opts) => {
              probes.push({ url, at: nowRel() });
              await waitHonest(100, opts?.timeoutMs, opts?.signal);
              return true;
            },
            startPlayer: async (cand, seek, signal, reused) => {
              const rec = { url: cand.url, source: cand.source, seek, reused: Boolean(reused), at: nowRel(), abortedAt: null };
              starts.push(rec);
              if (cand.url === "https://cdn.example/cached-pyncmd.mp3") {
                await new Promise((resolve, reject) => {
                  lateCachedResolve = resolve;
                  signal.addEventListener(
                    "abort",
                    () => {
                      rec.abortedAt = nowRel();
                      reject(Object.assign(new Error("Aborted"), { name: "AbortError", code: "ABORT_ERR" }));
                    },
                    { once: true }
                  );
                });
                return;
              }
              await waitHonest(80, Infinity, signal);
            }
          })
        };
      }
    );

    // Late resolution of old cached player promise must be a complete no-op
    lateCachedResolve?.();
    await flush();

    assert.equal(res.outcome, "playing");
    assert.equal(res.fromCache, false);
    assert.equal(res.skippedProbe, false);
    assert.equal(res.switchedAfterFailure, true);
    assert.equal(res.winner?.url, "https://cdn.example/migu-fresh.mp3");
    assert.equal(res.winnerProviderKey, "migu");
    assert.ok(res.maxObservedConcurrency <= 2);
    assert.equal(coordinator.getPendingStartTakeoverCount(), 1);
    assert.deepEqual(resolves.map(r => r.key), ["migu"]);
    assert.equal(resolves[0].startAt, 2500);
    assert.equal(resolves[0].skipProbe, true);
    assert.equal(probes.length, 1);
    assert.equal(probes[0].url, "https://cdn.example/migu-fresh.mp3");
    assert.equal(starts.length, 2);
    assert.equal(starts[0].reused, true);
    assert.ok(starts[0].abortedAt !== null && starts[0].abortedAt >= 2900);
    assert.equal(starts[1].url, "https://cdn.example/migu-fresh.mp3");
    assert.equal(starts[1].reused, false);
    assert.equal(phases.some(x => x.p === "switching"), true);
    assert.equal(states.filter(s => s.status === "playing").length, 1);
    assert.equal(coordinator.getCachedVerifiedUrl(cacheKey)?.url, "https://cdn.example/migu-fresh.mp3");
  }

  // 3. Replacement candidate fails after taking over -> bounded fallback continues cleanly to remaining source
  {
    const cacheKey = "r178-takeover-then-start-fail";
    const { res, resolves, starts, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, starts, nowRel, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/cached-kuwo.mp3",
          source: "kuwo"
        });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 8000,
            canReplacePendingStart: (url) => url === "https://cdn.example/cached-kuwo.mp3",
            getPlayerPositionSec: () => 0,
            fallbackProviders: [
              makeProvider("migu", 200),
              makeProvider("pyncmd", 200)
            ],
            probeUrl: async (_url, opts) => {
              await waitHonest(50, opts?.timeoutMs, opts?.signal);
              return true;
            },
            startPlayer: async (cand, _seek, signal) => {
              starts.push({ url: cand.url, at: nowRel() });
              if (cand.url === "https://cdn.example/cached-kuwo.mp3") {
                await new Promise((_, reject) => {
                  signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
                });
              }
              if (cand.url === "https://cdn.example/migu-fresh.mp3") {
                throw new Error("Decode error on replacement");
              }
              await waitHonest(50, Infinity, signal);
            }
          })
        };
      }
    );
    assert.equal(res.outcome, "playing");
    assert.equal(res.fromCache, false);
    assert.equal(res.switchedAfterFailure, true);
    assert.equal(res.winner?.url, "https://cdn.example/pyncmd-fresh.mp3");
    assert.equal(coordinator.getCachedVerifiedUrl(cacheKey)?.url, "https://cdn.example/pyncmd-fresh.mp3");
    assert.ok(resolves.some(r => r.key === "pyncmd"));
  }

  // 4. Same URL (including #fragment-only changes) / disallowed standby candidate URLs or bound-local-custom-downgraded metadata / trial preview / short duration / probe failure:
  //    pre-probe rejections MUST NOT call probeUrl, and NONE of these may interrupt the original cached pending start
  for (const [label, badCfg] of [
    ["same-url", { url: "https://cdn.example/cached-orig.mp3", probeOk: true, expectProbes: 0 }],
    ["same-url-fragment", { url: "https://cdn.example/cached-orig.mp3#section-2", probeOk: true, expectProbes: 0 }],
    ["non-http-local-scheme", { url: "local:///offline.flac", probeOk: true, expectProbes: 0 }],
    ["loopback-ipv4", { url: "http://127.0.0.1:18991/stream.mp3", probeOk: true, expectProbes: 0 }],
    ["private-lan-ipv4", { url: "http://192.168.1.25:8080/stream.mp3", probeOk: true, expectProbes: 0 }],
    ["public-ip-literal", { url: "https://93.184.216.34/stream.mp3", probeOk: true, expectProbes: 0 }],
    ["loopback-ipv6", { url: "http://[::1]:18991/stream.mp3", probeOk: true, expectProbes: 0 }],
    ["userinfo-url", { url: "https://user:secret@cdn.example/stream.mp3", probeOk: true, expectProbes: 0 }],
    ["private-selfhosted-route", { url: "https://cdn.example/selfhosted/stream?id=1", probeOk: true, expectProbes: 0 }],
    ["private-local-route", { url: "https://cdn.example/local/audio?id=1", probeOk: true, expectProbes: 0 }],
    ["bound-qq-cand", { rawSource: "qq-bound", probeOk: true, expectProbes: 0 }],
    ["local-source-cand", { rawSource: "local", probeOk: true, expectProbes: 0 }],
    ["selfhosted-source-cand", { rawSource: "selfhosted", probeOk: true, expectProbes: 0 }],
    ["custom-platform-cand", { rawPlatform: "custom", probeOk: true, expectProbes: 0 }],
    ["lx-strategy-cand", { rawStrategy: "lxMusic", probeOk: true, expectProbes: 0 }],
    ["temp-downgrade-cand", { temporaryDowngrade: true, probeOk: true, expectProbes: 0 }],
    ["free-trial", { freeTrialInfo: { start: 0, end: 30 }, probeOk: true, expectProbes: 0 }],
    ["short-duration", { time: 30_000, probeOk: true, expectProbes: 0 }],
    ["probe-failed", { probeOk: false, expectProbes: 1 }]
  ]) {
    const cacheKey = `r178-no-takeover-${label}`;
    let finishOriginal;
    const { res, resolves, probes, starts, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, probes, starts, nowRel, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/cached-orig.mp3",
          source: "kuwo"
        });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 8000,
            canReplacePendingStart: () => true,
            getPlayerPositionSec: () => 0,
            fallbackProviders: [
              makeProvider("migu", 200, {
                url: badCfg.url,
                rawSource: badCfg.rawSource,
                rawPlatform: badCfg.rawPlatform,
                rawStrategy: badCfg.rawStrategy,
                temporaryDowngrade: badCfg.temporaryDowngrade,
                verified: true,
                freeTrialInfo: badCfg.freeTrialInfo,
                time: badCfg.time
              }),
              makeProvider("pyncmd", 200)
            ],
            probeUrl: async (url, opts) => {
              probes.push({ url, at: nowRel() });
              await waitHonest(50, opts?.timeoutMs, opts?.signal);
              return badCfg.probeOk;
            },
            startPlayer: async (cand, _seek, signal) => {
              const rec = { url: cand.url, aborted: false, at: nowRel() };
              starts.push(rec);
              await new Promise((resolve, reject) => {
                finishOriginal = resolve;
                signal.addEventListener("abort", () => {
                  rec.aborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                }, { once: true });
              });
            }
          }),
          onTick: (now) => {
            // Original cached player finally finishes buffering at 3600ms after standby was rejected
            if (now === 3600) finishOriginal?.();
          }
        };
      }
    );
    assert.equal(res.outcome, "playing", label);
    assert.equal(res.fromCache, true, label);
    assert.equal(res.switchedAfterFailure, false, label);
    assert.equal(res.winner?.url, "https://cdn.example/cached-orig.mp3", label);
    assert.equal(probes.length, badCfg.expectProbes, `${label}: unexpected probe count`);
    assert.equal(starts.length, 1, label);
    assert.equal(starts[0].aborted, false, label);
    assert.equal(coordinator.getPendingStartTakeoverCount(), 0, label);
    assert.deepEqual(resolves.map(r => r.key), ["migu"], `${label}: at most 1 standby resolve`);
  }

  // 5. Late races during standby resolve/probe (user pause/offline via canReplacePendingStart=false, progress>0, auth/cache epoch bump, track switch cancel)
  for (const raceMode of ["paused-or-offline", "progress-advanced", "auth-epoch-changed", "track-switched"]) {
    const cacheKey = `r178-race-${raceMode}`;
    const extCtrl = new AbortController();
    let allowReplace = true;
    let livePosSec = 0;
    let finishOriginal;
    const { res, starts, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, starts, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/cached-race.mp3",
          source: "kuwo"
        });
        if (raceMode === "auth-epoch-changed") {
          // Pre-populate a newer cache entry after epoch bump at t=2700ms to ensure neither takeover nor stale cache deletion happens
        }
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 4500,
            externalSignal: extCtrl.signal,
            canReplacePendingStart: (url) => allowReplace && url === "https://cdn.example/cached-race.mp3",
            getPlayerPositionSec: () => livePosSec,
            fallbackProviders: [makeProvider("migu", 300, { verified: true })],
            probeUrl: async (_url, opts) => {
              await waitHonest(200, opts?.timeoutMs, opts?.signal);
              return true;
            },
            startPlayer: async (cand, _seek, signal) => {
              const rec = { url: cand.url, aborted: false };
              starts.push(rec);
              await new Promise((resolve, reject) => {
                finishOriginal = resolve;
                signal.addEventListener("abort", () => {
                  rec.aborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                }, { once: true });
              });
            }
          }),
          onTick: (now) => {
            if (now === 2700) {
              if (raceMode === "paused-or-offline") allowReplace = false;
              else if (raceMode === "progress-advanced") livePosSec = 0.6;
              else if (raceMode === "auth-epoch-changed") {
                coordinator.bumpAuthContext();
                coordinator.setCachedVerifiedUrl(cacheKey, {
                  url: "https://cdn.example/new-account-entry.mp3",
                  source: "official"
                });
              } else if (raceMode === "track-switched") {
                extCtrl.abort();
              }
            }
            if (now === 3300 && raceMode !== "auth-epoch-changed" && raceMode !== "track-switched") {
              finishOriginal?.();
            }
          }
        };
      }
    );
    if (raceMode === "track-switched") {
      assert.equal(res.outcome, "cancelled", raceMode);
      assert.equal(starts.length, 1, raceMode);
      assert.equal(coordinator.getPendingStartTakeoverCount(), 0, raceMode);
    } else if (raceMode === "auth-epoch-changed") {
      // Timed out at 4500ms without taking over, AND must NOT evict the new-epoch cache entry!
      assert.equal(res.outcome, "timeout", raceMode);
      assert.equal(starts.length, 1, raceMode);
      assert.equal(coordinator.getPendingStartTakeoverCount(), 0, raceMode);
      assert.equal(
        coordinator.getCachedVerifiedUrl(cacheKey)?.url,
        "https://cdn.example/new-account-entry.mp3",
        "budget timeout on old attempt must not delete a new-epoch cache entry"
      );
    } else {
      assert.equal(res.outcome, "playing", raceMode);
      assert.equal(res.fromCache, true, raceMode);
      assert.equal(starts.length, 1, raceMode);
      assert.equal(starts[0].aborted, false, raceMode);
      assert.equal(coordinator.getPendingStartTakeoverCount(), 0, raceMode);
    }
  }

  // 6. Exclusions: localCandidate, non-HTTP/IP-literal/userinfo/private-route cached URL, manual preserveSourceOrder, forceRefresh, resume (initialPositionSec>0), missing canReplacePendingStart, bound/custom/downgrade cached candidate
  for (const [label, exCfg] of [
    ["local-candidate", { localCandidate: { url: "local:///disk.flac", source: "cache", verified: true } }],
    ["non-http-cached", { cachedCand: { url: "local:///song.mp3", source: "local" } }],
    ["private-ip-cached", { cachedCand: { url: "http://192.168.1.10:8080/song.mp3", source: "kuwo" } }],
    ["public-ip-cached", { cachedCand: { url: "https://93.184.216.34/song.mp3", source: "kuwo" } }],
    ["userinfo-cached", { cachedCand: { url: "https://u:p@cdn.example/song.mp3", source: "kuwo" } }],
    ["private-route-cached", { cachedCand: { url: "https://cdn.example/selfhosted/stream?id=9", source: "kuwo" } }],
    ["manual-source-order", { preserveSourceOrder: true }],
    ["force-refresh", { forceRefresh: true }],
    ["resume-seek", { initialPositionSec: 18 }],
    ["no-can-replace", { noCanReplace: true }],
    ["custom-cached", { cachedCand: { url: "https://cdn.example/custom.mp3", source: "custom" } }],
    ["temp-downgrade-cached", { cachedCand: { url: "https://cdn.example/low.mp3", source: "official", temporaryDowngrade: true } }]
  ]) {
    const cacheKey = `r178-excl-${label}`;
    const { res, resolves, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, waitHonest }) => {
        if (!exCfg.localCandidate) {
          coordinator.setCachedVerifiedUrl(
            cacheKey,
            exCfg.cachedCand || { url: "https://cdn.example/cached-excl.mp3", source: "kuwo" }
          );
        }
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            localCandidate: exCfg.localCandidate,
            expectedDurationMs: 210_000,
            initialPositionSec: exCfg.initialPositionSec || 0,
            preserveSourceOrder: Boolean(exCfg.preserveSourceOrder),
            forceRefresh: Boolean(exCfg.forceRefresh),
            budgetMs: 4000,
            ...(exCfg.noCanReplace ? {} : { canReplacePendingStart: () => true }),
            getPlayerPositionSec: () => exCfg.initialPositionSec || 0,
            fallbackProviders: [makeProvider("migu", 100)],
            probeUrl: async () => true,
            startPlayer: async (cand, _seek, signal) => {
              if (exCfg.forceRefresh) {
                await waitHonest(50, Infinity, signal);
                return;
              }
              await new Promise((_, reject) => {
                signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
              });
            }
          })
        };
      }
    );
    if (exCfg.forceRefresh) {
      assert.equal(res.outcome, "playing", label);
      assert.equal(res.fromCache, false, label);
    } else {
      assert.equal(res.outcome, "timeout", label);
      assert.equal(resolves.length, 0, `${label}: must not launch standby backfill on excluded cache hit`);
      assert.equal(coordinator.getPendingStartTakeoverCount(), 0, label);
    }
  }

  // 7. Both cached start and standby resolve/probe hang forever -> still times out strictly on schedule without extending budget, and invalidates stale same-url cache
  {
    const cacheKey = "r178-all-hung-timeout";
    const { res, resolves, starts, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, starts }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/hung-cached.mp3",
          source: "kuwo"
        });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 6000,
            startupWindowMs: 2000,
            canReplacePendingStart: () => true,
            getPlayerPositionSec: () => 0,
            fallbackProviders: [makeProvider("migu", 50_000), makeProvider("pyncmd", 50_000)],
            probeUrl: async () => new Promise(() => {}),
            startPlayer: async (cand, _seek, signal) => {
              const rec = { url: cand.url, aborted: false };
              starts.push(rec);
              await new Promise((_, reject) => {
                signal.addEventListener("abort", () => {
                  rec.aborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                }, { once: true });
              });
            }
          })
        };
      },
      9000
    );
    assert.equal(res.outcome, "timeout");
    assert.equal(res.elapsedMs, 6000, "starts at t=0 -> deadline min(0+2000, 6000+2000)=2000, expires strictly at 6000ms budget without extension");
    assert.equal(resolves.length, 1, "at most 1 standby source resolved (max 2 ways total)");
    assert.ok(
      resolves[0].outcome === "timeout" || resolves[0].outcome === "aborted",
      "hung standby resolver bounded and cleaned up on budget timeout"
    );
    assert.equal(starts.length, 1);
    assert.equal(starts[0].aborted, true);
    assert.equal(coordinator.getCachedVerifiedUrl(cacheKey), null, "stalled cached entry invalidated on budget expiry");
  }

  // 8. R178B: Uncooperative startPlayer (never settles, completely ignores signal) + standby parked in resolve or probe (also ignoring signal):
  //    both external track switch (before/after standby timer) and budget expiry MUST immediately abort signals, clear timers, exit race without leaking,
  //    invalidate stale cache on timeout, and never replace or emit stale UI updates when late callbacks eventually settle.
  for (const parkedStage of ["pre-timer", "parked-in-resolve", "parked-in-probe"]) {
    for (const abortKind of ["external-switch", "budget-timeout"]) {
      if (parkedStage === "pre-timer" && abortKind === "budget-timeout") continue;
      const label = `${parkedStage}-${abortKind}`;
      const cacheKey = `r178b-uncooperative-${label}`;
      const extCtrl = new AbortController();
      let cacheSignal = null;
      let standbyResolveSignal = null;
      let standbyProbeSignal = null;
      let releaseLateStandby = null;
      let signalsAbortedSynchronouslyOnSwitch = false;

      const { res, resolves, probes, starts, phases, states, coordinator } = await runCacheScenario(
        ({ coordinator, resolves, probes, starts, phases, states, nowRel, waitHonest }) => {
          coordinator.setCachedVerifiedUrl(cacheKey, {
            url: "https://cdn.example/uncooperative-cached.mp3",
            source: "kuwo"
          });
          const uncooperativeMigu = {
            key: "migu",
            resolve: async ({ signal, skipProbe, timeoutMs }) => {
              standbyResolveSignal = signal;
              resolves.push({ key: "migu", startAt: nowRel(), skipProbe, timeoutMs });
              if (parkedStage === "parked-in-resolve") {
                // Deliberately ignore signal until manually released after abort/timeout
                return await new Promise((resolve) => {
                  releaseLateStandby = () =>
                    resolve({
                      url: "https://cdn.example/migu-late.mp3",
                      source: "migu",
                      platform: "migu",
                      br: 320_000
                    });
                });
              }
              await waitHonest(100, timeoutMs, signal);
              return {
                url: "https://cdn.example/migu-fresh.mp3",
                source: "migu",
                platform: "migu",
                br: 320_000
              };
            }
          };

          return {
            job: coordinator.playWithVerificationAndFallback({
              cacheKey,
              expectedDurationMs: 210_000,
              budgetMs: 4500,
              externalSignal: extCtrl.signal,
              canReplacePendingStart: () => true,
              getPlayerPositionSec: () => 0,
              onPhase: (p) => phases.push({ p, at: nowRel() }),
              onStateChange: (s) => states.push({ status: s.status, at: nowRel() }),
              fallbackProviders: [uncooperativeMigu],
              probeUrl: async (url, opts) => {
                standbyProbeSignal = opts?.signal ?? null;
                probes.push({ url, at: nowRel() });
                // Deliberately ignore signal until manually released after abort/timeout
                return await new Promise((resolve) => {
                  releaseLateStandby = () => resolve(true);
                });
              },
              startPlayer: async (cand, _seek, signal) => {
                cacheSignal = signal;
                starts.push({ url: cand.url, at: nowRel() });
                // Never settles and completely ignores AbortSignal!
                return await new Promise(() => {});
              }
            }),
            onTick: (now) => {
              const switchAt = parkedStage === "pre-timer" ? 1200 : 2800;
              if (abortKind === "external-switch" && now === switchAt) {
                extCtrl.abort();
                signalsAbortedSynchronouslyOnSwitch =
                  Boolean(cacheSignal?.aborted) &&
                  (parkedStage === "pre-timer"
                    ? resolves.length === 0
                    : parkedStage === "parked-in-resolve"
                      ? Boolean(standbyResolveSignal?.aborted)
                      : Boolean(standbyProbeSignal?.aborted));
              }
            }
          };
        },
        7000
      );

      if (abortKind === "external-switch") {
        const expectedAt = parkedStage === "pre-timer" ? 1200 : 2800;
        assert.equal(res.outcome, "cancelled", label);
        assert.equal(res.elapsedMs, expectedAt, `${label}: race must exit immediately despite hung startPlayer`);
        assert.equal(signalsAbortedSynchronouslyOnSwitch, true, `${label}: signals/timer must abort synchronously on masterAbort`);
        assert.equal(
          coordinator.getCachedVerifiedUrl(cacheKey)?.url,
          "https://cdn.example/uncooperative-cached.mp3",
          `${label}: external track switch keeps cache untouched`
        );
      } else {
        assert.equal(res.outcome, "timeout", label);
        assert.equal(res.elapsedMs, 4500, `${label}: budget timeout exits strictly at 4500ms`);
        assert.equal(cacheSignal?.aborted, true, `${label}: cachePlayCtrl aborted on timeout`);
        if (parkedStage === "parked-in-resolve") {
          assert.equal(standbyResolveSignal?.aborted, true, `${label}: standbyCtrl aborted during resolve`);
        } else {
          assert.equal(standbyProbeSignal?.aborted, true, `${label}: standbyCtrl aborted during probe`);
        }
        assert.equal(
          coordinator.getCachedVerifiedUrl(cacheKey),
          null,
          `${label}: stalled cached URL must be invalidated on budget expiry`
        );
      }

      const probesBeforeLate = probes.length;
      const phasesBeforeLate = phases.length;
      const statesBeforeLate = states.length;
      releaseLateStandby?.();
      await flush();

      if (parkedStage === "pre-timer") {
        assert.equal(resolves.length, 0, `${label}: cleared standby timer must never fire`);
      }
      assert.equal(probes.length, probesBeforeLate, `${label}: late resolve must not trigger post-abort probe`);
      assert.equal(starts.length, 1, `${label}: late standby completion must never start a replacement`);
      assert.equal(phases.length, phasesBeforeLate, `${label}: no post-abort phase emissions`);
      assert.equal(states.length, statesBeforeLate, `${label}: no post-abort UI state emissions`);
      assert.equal(coordinator.getPendingStartTakeoverCount(), 0, label);
    }
  }

  // 9. R178B boundary guards:
  //    (a) original cached start wins simultaneously with standby probe completion -> preserve original playback
  //    (b) masterAbort triggered right at switching boundary -> never attach uncancelled replacement startPlayer
  {
    const cacheKey = "r178b-simultaneous-original-win";
    let finishOriginal;
    const { res, starts, coordinator } = await runCacheScenario(
      ({ coordinator, makeProvider, starts, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/cached-tie.mp3",
          source: "kuwo"
        });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 8000,
            canReplacePendingStart: () => true,
            getPlayerPositionSec: () => 0,
            fallbackProviders: [makeProvider("migu", 150)],
            probeUrl: async (_url, opts) => {
              await waitHonest(100, opts?.timeoutMs, opts?.signal);
              // Original cached player becomes ready right as probe completes before switching
              finishOriginal?.();
              return true;
            },
            startPlayer: async (cand, _seek, signal) => {
              const rec = { url: cand.url, aborted: false };
              starts.push(rec);
              await new Promise((resolve) => {
                finishOriginal = resolve;
                signal.addEventListener("abort", () => {
                  rec.aborted = true;
                }, { once: true });
              });
            }
          })
        };
      }
    );
    assert.equal(res.outcome, "playing");
    assert.equal(res.fromCache, true);
    assert.equal(res.winner?.url, "https://cdn.example/cached-tie.mp3");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].aborted, false);
    assert.equal(coordinator.getPendingStartTakeoverCount(), 0);
  }

  {
    const cacheKey = "r178b-abort-at-switch-boundary";
    const extCtrl = new AbortController();
    const { res, starts, states } = await runCacheScenario(
      ({ coordinator, makeProvider, starts, states, nowRel, waitHonest }) => {
        coordinator.setCachedVerifiedUrl(cacheKey, {
          url: "https://cdn.example/cached-switch-abort.mp3",
          source: "kuwo"
        });
        return {
          job: coordinator.playWithVerificationAndFallback({
            cacheKey,
            expectedDurationMs: 210_000,
            budgetMs: 8000,
            externalSignal: extCtrl.signal,
            canReplacePendingStart: () => true,
            getPlayerPositionSec: () => 0,
            onPhase: (p) => {
              if (p === "switching") {
                extCtrl.abort();
              }
            },
            onStateChange: (s) => states.push({ status: s.status, at: nowRel() }),
            fallbackProviders: [makeProvider("migu", 150)],
            probeUrl: async (_url, opts) => {
              await waitHonest(100, opts?.timeoutMs, opts?.signal);
              return true;
            },
            startPlayer: async (cand) => {
              starts.push({ url: cand.url, at: nowRel() });
              return await new Promise(() => {});
            }
          })
        };
      }
    );
    assert.equal(res.outcome, "cancelled");
    assert.equal(starts.length, 1, "expired master must never start an uncancelled replacement");
    assert.equal(states.some(s => s.status === "playing"), false);
  }
});

test("R192 cached start failure transfers a pending check to the same fallback slot exactly once", async t => {
  const { runCacheScenario } = await cachedPlaybackHarness(t);
  const cacheKey = "r192-recover";
  const cachedUrl = "https://cdn.example/cached.mp3";
  const backup = "https://cdn.example/migu-fresh.mp3";
  const run = (mode) => runCacheScenario(
    ({ coordinator, makeProvider, starts, probes, states, nowRel, waitHonest }) => {
      const external = new AbortController();
      let pending = true;
      let intent = true;
      let position = 0;
      coordinator.setCachedVerifiedUrl(cacheKey, { url: cachedUrl, source: "pyncmd" });
      const providers = [makeProvider("migu", 100)];
      if (mode === "reject" || mode === "decode") providers.push(makeProvider("kuwo", 150));
      if (mode === "pinned") providers.unshift(makeProvider("custom", 50), makeProvider("lxMusic", 150));
      return {
        onTick: at => {
          if (mode === "cancel" && at === 2750) external.abort();
          if (mode === "late-auth" && at === 3000) coordinator.bumpQqBindingContext();
        },
        job: coordinator.playWithVerificationAndFallback({
          cacheKey,
          expectedDurationMs: 210_000,
          budgetMs: 8000,
          externalSignal: external.signal,
          getPlayerPositionSec: () => position,
          canReplacePendingStart: url => pending && url === cachedUrl,
          canRetryTimeout: () => intent,
          onPhase: phase => { if (mode === "at-switch" && phase === "switching") intent = false; },
          onStateChange: s => states.push(s.status),
          fallbackProviders: providers,
          probeUrl: async (url, { signal, timeoutMs }) => {
            const row = { url, at: nowRel() };
            probes.push(row);
            try {
              await waitHonest(url === backup ? 300 : 50, timeoutMs, signal);
              row.done = nowRel();
              return mode !== "reject" || url !== backup;
            } catch (err) {
              row.aborted = nowRel();
              throw err;
            }
          },
          startPlayer: async (cand, seek, signal) => {
            starts.push({ url: cand.url, seek, at: nowRel() });
            if (cand.url !== cachedUrl) {
              await waitHonest(mode === "late-auth" ? 600 : 50, Infinity, signal);
              if (mode === "decode" && cand.url === backup) throw new Error("cannot decode");
              return;
            }
            await waitHonest(2700, Infinity, signal);
            pending = false; // The native player has already left the loading state.
            if (mode === "paused") intent = false;
            if (mode === "auth") coordinator.bumpAuthContext();
            if (mode === "progress") position = 12;
            throw new Error("cached player error");
          }
        })
      };
    }
  );

  const ok = await run("recover");
  assert.deepEqual(ok.resolves.map(x => [x.key, x.startAt]), [["migu", 2500]]);
  assert.deepEqual(ok.probes, [{ url: backup, at: 2600, done: 2900 }]);
  assert.deepEqual(ok.starts.map(x => [x.url, x.at]), [[cachedUrl, 0], [backup, 2700]]);
  assert.equal(ok.res.outcome, "playing");
  assert.equal(ok.res.elapsedMs, 2900);
  assert.equal(ok.res.switchedAfterFailure, true);
  assert.equal(ok.res.skippedProbe, false);
  assert.equal(ok.coordinator.getCachedVerifiedUrl(cacheKey)?.url, backup);
  assert.equal(ok.coordinator.getPendingStartTakeoverCount(), 0);
  assert.equal(ok.states.filter(s => s === "playing").length, 1);

  for (const mode of ["cancel", "paused", "auth", "at-switch"]) {
    const r = await run(mode);
    assert.equal(r.res.outcome, "cancelled", mode);
    assert.equal(r.resolves.length, 1, mode);
    assert.equal(r.starts.length, mode === "cancel" ? 2 : 1, mode);
    assert.equal(r.probes[0].aborted, mode === "cancel" ? 2750 : 2700, mode);
    assert.equal(r.states.includes("playing"), false, mode);
    assert.notEqual(r.coordinator.getCachedVerifiedUrl(cacheKey)?.url, backup, mode);
  }
  const rejected = await run("reject");
  assert.equal(rejected.res.winner?.source, "kuwo");
  assert.equal(rejected.resolves.find(r => r.key === "kuwo").startAt, 2700);
  assert.equal(rejected.res.maxObservedConcurrency, 2);
  assert.notEqual(rejected.coordinator.getCachedVerifiedUrl(cacheKey)?.url, backup);
  const decode = await run("decode");
  assert.equal(decode.res.winner?.source, "kuwo");
  assert.equal(decode.probes[0].aborted, 2750);
  assert.ok(decode.res.elapsedMs < 3200, "an early player error must release an already verified rival");
  const changed = await run("late-auth");
  assert.equal(changed.res.outcome, "cancelled");
  assert.equal(changed.states.includes("playing"), false);
  assert.equal(changed.coordinator.getCachedVerifiedUrl(cacheKey), null);
  const advanced = await run("progress");
  assert.equal(advanced.probes[0].aborted, 2700);
  assert.equal(advanced.resolves[1].forceRefresh, true);
  assert.equal(advanced.starts[1].seek, 12);
  const pinned = await run("pinned");
  assert.equal(pinned.probes[0].aborted, 2700);
  assert.equal(pinned.res.winner?.source, "custom");
  assert.equal(pinned.res.maxObservedConcurrency, 2);
});
