import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const miguGuestMod = await import(
  pathToFileURL(path.join(repoRoot, "netlify/lib/migu-guest.mts")).href
);
const musicApiMod = await import(
  pathToFileURL(path.join(repoRoot, "netlify/functions/music-api.mts")).href
);
const benchmarkMod = await import(
  pathToFileURL(path.join(repoRoot, "scripts/offline-coverage-benchmark.mjs")).href
);

const {
  buildMiguGuestListenUrl,
  buildMiguGuestPlaybackPlan,
  precheckMiguSearchCandidate,
  resolveMeasuredMiguBitrateBps,
} = miguGuestMod;
const { handleMusicProbe, handleMusicUnblock, resetVerifiedUnblockCacheForTests } = musicApiMod;
const { evalMigu } = benchmarkMod;

const PUBLIC_DNS = async () => [{ address: "203.0.113.25", family: 4 }];

test("a pinned probe can inspect an ambiguous 200 response and closes it without waiting for the full song", { timeout: 3000 }, async () => {
  const { probeTransport } = await import("../netlify/lib/pinned-probe.mts");
  for (const [prefix, ok] of [["ID3\x04", true], ['{"code":403}', false]]) {
    let socket;
    const transport = probeTransport(PUBLIC_DNS, (_url, opts, receive) => ({
      once() {},
      end() {
        assert.equal(opts.headers.range, "bytes=0-1");
        socket = new Readable({ read() {} });
        socket.statusCode = 200;
        socket.headers = { "content-type": "application/octet-stream" };
        socket.push(Buffer.from(prefix));
        socket.push(Buffer.alloc(1024));
        receive(socket);
      },
    }), () => true);
    assert.equal(await musicApiMod.checkAudioUrlReachable("https://media.migu.cn/track.mp3", {
      ...transport, strictProbeEndpoint: true,
    }), ok);
    assert.equal(socket.destroyed, true);
  }
});

test("auto substitution preserves the requested recording, including a requested live performance", () => {
  const same = (targetTitle, candidateTitle) => musicApiMod.isAutoUnblockSameVersionCandidate({
    targetTitle, candidateTitle, targetArtists: "陈奕迅", candidateArtists: "陈奕迅",
    expectedDurationMs: 256_000, candidateDurationMs: 256_000,
  });
  for (const suffix of ["(2023 FEAR 世界巡回演唱会上海站)", "（精彩音乐汇）", "【电台】", " - Live", "(治愈版)", "(3D环绕版)", "(伴奏)", "(DJ Remix)"]) {
    assert.equal(same("孤勇者", "孤勇者" + suffix), false, suffix);
    assert.equal(same("孤勇者" + suffix, "孤勇者"), false, suffix);
  }
  assert.equal(same("孤勇者 (Live)", "孤勇者（演唱会现场版）"), true);
  assert.equal(same("孤勇者", "孤勇者（动画主题曲）"), true);
  for (const title of ["电台情歌", "Live Forever", "Alive"]) {
    assert.equal(same(title, title), true);
    assert.equal(musicApiMod.extractVersionQualifierTags(title).size, 0);
  }
});

test("automatic playback keeps clips, duets and different recordings out of a solo studio request", () => {
  const match = (title, artists = "王菲", duration = 256_000, expected = 256_000, request = "红豆") =>
    musicApiMod.isAutoUnblockSameVersionCandidate({
      targetTitle: request, candidateTitle: title, targetArtists: "王菲", candidateArtists: artists,
      expectedDurationMs: expected, candidateDurationMs: duration,
    });
  for (const s of ["国语", "粤语版", "清唱版", "钢琴演奏版", "1989 Mix", "自白版", "重录", "国庆特辑", "嘉宾专属",
    "Taylor’s Version", "Voice Memo", "Acoustic", "mp3.2", "Instrumental version originally performed by X"]) {
    assert.equal(match("红豆 (" + s + ")"), false, s);
  }
  assert.equal(match("红豆", "王菲&其他歌手"), false);
  assert.equal(match("红豆", "其他歌手 / 王菲"), false);
  assert.equal(match("红豆", "王菲菲"), false);
  assert.equal(match("红豆", "王菲翻唱团"), false);
  assert.equal(musicApiMod.isAutoUnblockSameVersionCandidate({
    targetTitle: "Love Story", targetArtists: "Taylor Swift",
    candidateTitle: "Love Story", candidateArtists: "Taylor Swifton",
  }), false);
  assert.equal(match("红豆糕"), false);
  assert.equal(match("红豆", "王菲", 22_000, 0), false);
  assert.equal(match("红豆", "王菲", 22_000, 22_000), true);
  assert.equal(match("红豆（清唱版）", "王菲", 256_000, 256_000, "红豆 (清唱版)"), true);
  assert.equal(match("红豆 (国语)", "王菲", 256_000, 256_000, "红豆（普通话版）"), true);
  assert.equal(match("红豆 (电视剧片尾曲)"), true);
  assert.equal(match("红豆 (Single Version)"), true);
  assert.equal(musicApiMod.isAutoUnblockSameVersionCandidate({
    targetTitle: "喜欢你", targetArtists: "邓紫棋", candidateTitle: "喜欢你", candidateArtists: "G.E.M.邓紫棋",
  }), true);
});

test("Kuwo matches late results only with a precise target, distinct safe IDs and close duration", () => {
  const row = (rid, extra = {}) => ({
    MUSICRID: "MUSIC_" + rid, SONGNAME: "富士山下", ARTIST: "陈奕迅", DURATION: 259, ...extra,
  });
  const target = { targetTitle: "富士山下", targetArtists: "陈奕迅", expectedDurationMs: 259_000 };
  const select = (xs, options = {}) => musicApiMod.selectKuwoPlaybackCandidates(xs, { ...target, ...options });
  const blocked = Array.from({ length: 8 }, (_, i) => row(i+1, { payInfo: {play: 1111, listen_fragment: 1} }));
  const late = [...blocked, row(1), row(9, {DURATION: 265}), row(10, {DURATION: null}),
    row(11, {ARTIST: "嘉宾&陈奕迅"}), row(12, {SONGNAME:"富士山下 (Live)"}), row(13, {DURATION: 264})];
  assert.deepEqual(select(late), ["13"]);
  assert.deepEqual(select(late, {expectedDurationMs: 0}), []);
  assert.deepEqual(select(late, {targetArtists: ""}), []);
  assert.deepEqual(select([...late.slice(0, 7), row(42), row(13)]), ["42"]);
  assert.deepEqual(select([...blocked, ...Array(12).fill(null), row(13)]), []);
  assert.equal(select([...blocked, row(21), row(21), row(22), row(23), row(24)]).length, 3);
});

test("a band suffix needs a full title and trusted duration, with exact artist names first", () => {
  const target = { targetTitle: "总有一天你会出现在我身边", targetArtists: "棱镜", expectedDurationMs: 266031 };
  const band = { title: target.targetTitle, artists: "棱镜乐队", durationMs: 270000 };
  const exact = { ...band, artists: target.targetArtists };
  const pick = (rows, opts = {}) =>
    musicApiMod.rankAutoUnblockCandidates(rows, x => x, { ...target, ...opts }).map(x => x.item);
  assert.deepEqual(pick([band]), [band]);
  assert.deepEqual(pick([exact], { targetArtists: band.artists }), [exact]);
  assert.deepEqual(pick([{ ...band, durationMs: 266031 }, exact])[0], exact);
  assert.deepEqual(pick([band], { expectedDurationMs: 0 }), []);
  assert.deepEqual(pick([band], { expectedDurationMs: 265000 }), [band]);
  assert.deepEqual(pick([band], { expectedDurationMs: 264999 }), []);
  const duet = target.targetTitle + " (feat. 阿甲)";
  assert.deepEqual(pick([{ ...band, title: duet }], { targetTitle: duet }), []);
  for (const override of [
    { durationMs: 0 }, { title: target.targetTitle + " (Live)" }, { title: target.targetTitle + " (伴奏)" },
    { title: target.targetTitle + " (feat. 阿甲)" }, { artists: "棱镜乐队 / 阿乙" },
    { artists: "棱镜乐队翻唱" }, { artists: "新棱镜乐队" }, { artists: "棱镜乐团" },
  ]) assert.deepEqual(pick([{ ...band, ...override }]), [], JSON.stringify(override));
  for (const name of ["群星", "未知歌手", "甲", "某人 / 乙"]) {
    assert.deepEqual(pick([{ ...band, artists: name + "乐队" }], { targetArtists: name }), []);
  }
  assert.deepEqual(pick([{ ...band, durationMs: 35000 }], { expectedDurationMs: 35000 }), []);
  const title = "目击你刚刚完成这一跳";
  const rows = [{ title, artists: "寸铁乐队", durationMs: 313000 }];
  assert.deepEqual(pick(rows, { targetTitle: title, targetArtists: "寸铁", expectedDurationMs: 313846 }), rows);
});

test("automatic playback distinguishes arrangements even with the same artist and duration", () => {
  const original = { targetTitle: "青花瓷", targetArtists: "周杰伦", expectedDurationMs: 239_000 };
  const same = (targetTitle, candidateTitle) => musicApiMod.isAutoUnblockSameVersionCandidate({
    ...original, targetTitle, candidateTitle, candidateArtists: original.targetArtists, candidateDurationMs: 239_000,
  });
  for (const label of ["二胡", "变音版", "尤克里里弹唱版", "加速挑战版", "3女版", "交谊舞版",
    "欢快律动版", "浪漫教堂版", "氛围版", "0.8X版", "合唱版", "古筝演奏版", "变调版", "变速版", "枪声版", "PopMix"]) {
    const other = `青花瓷（${label}）`;
    assert.equal(same("青花瓷", other), false, label);
    assert.equal(same(other, "青花瓷"), false, label);
    assert.equal(same(other, `青花瓷 (${label})`), true, label);
  }
  assert.equal(same("青花瓷 (二胡)", "青花瓷 (古筝)"), false);
  assert.equal(same("青花瓷 (吉他弹唱版)", "青花瓷 (尤克里里弹唱版)"), false);
  for (const tag of ["正式版", "原版", "完整版", "Single Version", "电影《二胡》主题曲"]) {
    assert.equal(same("青花瓷", `青花瓷 (${tag})`), true, tag);
  }
  const row = (id, title) => ({ MUSICRID: "MUSIC_" + id, SONGNAME: title, ARTIST: "周杰伦", DURATION: 239 });
  const edit = row(1, "青花瓷（二胡)");
  const requested = row(2, "青花瓷");
  assert.deepEqual(musicApiMod.selectKuwoPlaybackCandidates([edit, requested], original), ["2"]);
  assert.deepEqual(musicApiMod.selectKuwoPlaybackCandidates([edit], { ...original, expectedDurationMs: 0 }), []);
  const ordinary = musicApiMod.rankCandidates([edit], x => ({
    title: x.SONGNAME, artists: x.ARTIST, durationMs: 239_000,
  }), original);
  assert.equal(ordinary[0]?.item, edit);
});

for (const source of ["kugou", "gdmusic"]) {
  test(`automatic recording selection on ${source} resolves only the requested arrangement`, async () => {
    for (const [name, expectedId] of [["学不会", "103"], ["学不会（二胡）", "101"], ["学不会（琵琶）", null]]) {
      resetVerifiedUnblockCacheForTests();
      const lookups = [];
      let searches = 0;
      const fetchImpl = async (rawUrl) => {
        const { hostname, searchParams } = new URL(String(rawUrl));
        if (hostname === "mobilecdn.kugou.com") {
          searches++;
          return jsonResp({ data: { info: [
            { songname_original: "学不会", songname: "学不会（二胡）", singername: "林俊杰", duration: 230, hash: "101" },
            { songname: "学不会", singername: "林俊杰、另一位", duration: 230, hash: "102" },
            { songname: "学不会", singername: "林俊杰", duration: 230, hash: "103" },
          ] } });
        }
        if (searchParams.get("types") === "search") {
          searches++;
          return jsonResp([
            { name: "学不会（二胡）", artist: ["林俊杰"], duration: 230, id: "101" },
            { name: "学不会", artist: ["林俊杰", "另一位"], duration: 230, id: "102" },
            { name: "学不会", artist: [{ name: "林俊杰" }], duration: 230, id: "103" },
          ]);
        }
        if (hostname === "wwwapi.kugou.com") {
          lookups.push(searchParams.get("hash"));
          return jsonResp({ data: { play_url: "https://fs.kugou.com/full/song.mp3", bitrate: 320, filesize: 9_200_000 } });
        }
        if (searchParams.get("types") === "url") {
          lookups.push(searchParams.get("id"));
          return jsonResp({ url: "https://fs.kugou.com/full/song.mp3", br: 320, size: 9_200_000 });
        }
        if (hostname === "fs.kugou.com") return rangeAudioResp(9_200_000);
        throw new Error("Unexpected test request");
      };
      const response = await handleMusicUnblock(
        { id: "ext_generic_dGVzdA", name, artist: "林俊杰", dt: 230_000, sources: source },
        {},
        { fetchImpl, dnsLookup: PUBLIC_DNS }
      );
      const result = await response.json();
      assert.ok(searches > 0, name);
      assert.deepEqual(lookups, expectedId ? [expectedId] : [], name);
      assert.equal(Boolean(result.data?.url), Boolean(expectedId), name);
    }
  });
}

for (const source of ["gdmusic", "kugou"]) {
  test(`automatic ${source} lookup spends its budget on distinct usable IDs with a consistent duration`, async () => {
    for (const [kind, ids, expected] of [
      ["metadata", [null, "bad&x=1", " ", "101", "101", "102"], ["101", "102"]],
      ["duration", ["214", "316", "102"], ["102"]],
      ["cap", ["101", "101", "103", "104", "102"], ["101", "103", "104"]],
    ]) {
      resetVerifiedUnblockCacheForTests();
      const lookups = [];
      const fetchImpl = async (rawUrl) => {
        const { hostname, searchParams: p } = new URL(String(rawUrl));
        const duration = (id) => kind === "duration" && id !== "102" ? Number(id) : 261;
        if (hostname === "mobilecdn.kugou.com") return jsonResp({ data: { info: ids.map(hash => ({
          songname: "演员", singername: "薛之谦", duration: duration(hash), hash,
        })) } });
        if (p.get("types") === "search") return jsonResp(p.get("source") !== "joox" ? [] : ids.map(id => ({
          name: "演员", artist: ["薛之谦"], duration: duration(id),
          ...(id === "102" ? { id: "999", url_id: "102" } : { id }),
        })));
        if (hostname === "fs.kugou.com") return rangeAudioResp(9_200_000);
        const id = p.get("hash") || p.get("id");
        lookups.push(id);
        if (id !== "102") return jsonResp({});
        const url = "https://fs.kugou.com/full/synthetic.mp3";
        return jsonResp(source === "kugou" ? { data: { play_url: url, bitrate: 256, filesize: 9_200_000 } } :
          { url, br: 256, size: 9_200_000 });
      };
      const result = await (await handleMusicUnblock(
        { id: "ext_generic_dGVzdA", name: "演员", artist: "薛之谦", dt: 261_000, sources: source },
        {}, { fetchImpl, dnsLookup: PUBLIC_DNS }
      )).json();
      assert.deepEqual(lookups, expected, kind);
      assert.equal(Boolean(result.data?.url), kind !== "cap", kind);
    }
  });
}

test("automatic playback compares featured performers across title and singer fields", () => {
  const single = ["圣诞星", "周杰伦"];
  const duet = ["圣诞星", "周杰伦 / 杨瑞代"];
  const credited = ["圣诞星（feat. 杨瑞代）", "周杰伦"];
  for (const [a, b, expected] of [
    [credited, duet, true],
    [credited, [credited[0], duet[1]], true],
    [credited, ["圣诞星【FT.杨瑞代】", single[1]], true],
    [credited, ["圣诞星 featuring 杨瑞代", single[1]], true],
    [duet, ["圣诞星", "周杰伦 feat. 杨瑞代"], true],
    [["Star Crossing Night (feat. GALI)", "徐明浩"], ["Star Crossing Night", "徐明浩 / GALI"], true],
    [["Song (feat. Bob)", "Amy (Ami)"], ["Song", "Ami"], false],
    [["Song (feat. Bob)", "Amy"], ["Song", "Amy (Bob)"], false],
    [["Song (feat. Bob)", "Amy"], ["Song feat. Bob (OST)", "Amy"], true],
    [credited, single, false],
    [credited, ["圣诞星 (feat. 方文山)", single[1]], false],
    [credited, ["圣诞星（现场版）", duet[1]], false],
    [credited, ["圣诞星 (ft. 杨瑞代) (二胡)", single[1]], false],
    [credited, ["圣诞星", "杨瑞代"], false],
    [credited, ["圣诞星", "周杰伦 / 杨瑞代 / 方文山"], false],
    [["星", "杨瑞代"], ["星 (feat. 杨瑞代)", ""], false],
    [["The Feat", "Taylor Swift"], ["The", "Taylor Swift"], false],
    [["Left", "Taylor Swift"], ["Left", "Taylor Swift"], true],
  ]) {
    for (const [[targetTitle, targetArtists], [title, artists]] of [[a,b], [b,a]]) {
      const target = { targetTitle, targetArtists, expectedDurationMs: 218000 };
      const candidate = { title, artists, durationMs: 218000 };
      const message = JSON.stringify([targetTitle, targetArtists, title, artists]);
      assert.equal(musicApiMod.rankAutoUnblockCandidates([candidate], x => x, target).length, Number(expected), message);
      assert.equal(musicApiMod.isAutoUnblockSameVersionCandidate({
        ...target, candidateTitle: title, candidateArtists: artists, candidateDurationMs: 218000,
      }), expected, message);
    }
  }
});

test("automatic playback keeps Kugou's displayed guest and does not change the manual search title", () => {
  const item = { songname_original: "圣诞星", songname: "圣诞星 (feat. 杨瑞代)", singername: "周杰伦", duration: 218 };
  const candidates = (artists) => musicApiMod.rankAutoUnblockCandidates([item], musicApiMod.kugouSearchCandidate, {
    targetTitle: "圣诞星", targetArtists: artists, expectedDurationMs: 218000,
  });
  assert.equal(candidates("周杰伦").length, 0);
  assert.equal(candidates("周杰伦 / 杨瑞代")[0]?.item, item);
  assert.equal(item.songname_original, "圣诞星");
  assert.equal(item.songname, "圣诞星 (feat. 杨瑞代)");
});

test("automatic duration checks keep unknown durations, real short tracks and the ten-second boundary", () => {
  const check = (expectedDurationMs, durationMs) => musicApiMod.rankAutoUnblockCandidates(
    [{ title: "演员", artists: "薛之谦", durationMs }], item => item,
    { targetTitle: "演员", targetArtists: "薛之谦", expectedDurationMs }
  ).length;
  assert.equal(check(261000, 271001), 0);
  assert.equal(check(261000, 250999), 0);
  assert.equal(check(261000, 251000), 1);
  assert.equal(check(90000, 100000), 1);
  assert.equal(check(90000, 100001), 0);
  assert.equal(check(261000, 0), 1);
  assert.equal(check(0, 261000), 1);
  assert.equal(check(22000, 22000), 1);
  assert.equal(musicApiMod.rankCandidates([{ title: "演员", artists: "薛之谦", durationMs: 214000 }],
    item => item, { targetTitle: "演员", targetArtists: "薛之谦", expectedDurationMs: 261000 }).length, 1);
});

test("the 60-song benchmark does not borrow an ID or duration from a different recording", () => {
  const target = { title: "青花瓷", artist: "周杰伦" };
  const duet = { id: 1, name: "青花瓷（正式版）", ar: [{ name: "周杰伦." }, { name: "其他歌手" }], dt: 95037 };
  const solo = { id: 2, name: "青花瓷", ar: [{ name: "周杰伦" }], dt: 239000 };
  const live = { ...solo, id: 3, name: "青花瓷 (Live)" };
  assert.equal(benchmarkMod.matchBenchmarkCatalogSong(target, [duet, live]), undefined);
  assert.equal(benchmarkMod.matchBenchmarkCatalogSong(target, [duet, live, solo]), solo);
});

test("a preview is only negative evidence when the requested duration is unknown", () => {
  const target = { targetTitle: "青花瓷", targetArtists: "周杰伦", expectedDurationMs: 0 };
  const preview = { MUSICRID: "MUSIC_31", SONGNAME: "青花瓷", ARTIST: "周杰伦", DURATION: "239",
    payInfo: { play: 1111, listen_fragment: 1 } };
  const other = { MUSICRID: "MUSIC_32", SONGNAME: "青花瓷", ARTIST: "周杰伦", DURATION: "270" };
  const pick = musicApiMod.selectKuwoPlaybackCandidates;
  assert.deepEqual(pick([preview, other], target), []);
  assert.deepEqual(pick([other, preview], target), []);
  assert.deepEqual(pick([preview, { ...other, DURATION: 240 }], target), ["32"]);
  assert.deepEqual(pick([preview, other], { ...target, expectedDurationMs: 270_000 }), ["32"]);
  assert.deepEqual(pick([{ ...preview, ARTIST: "其他歌手" }, other], target), ["32"]);
  assert.deepEqual(pick([{ ...preview, SONGNAME: "青花瓷 (Live)" }, other], target), ["32"]);
});

test("Kuwo auto substitution checks known durations and the combination of preview flags", () => {
  const check = (duration, dt = 90_000, payInfo) =>
    musicApiMod.precheckKuwoSearchCandidate({ MUSICRID: "MUSIC_1", DURATION: duration, payInfo }, dt).ok;
  assert.equal(check(100), true);
  assert.equal(check("01:41"), false);
  assert.equal(check(79), false);
  assert.equal(check(79, 89_999), true);
  assert.equal(check(undefined), true);
  assert.equal(check("0:99"), false);
  assert.equal(check(90, 90_000, { play: "1111", listen_fragment: "1" }), false);
  assert.equal(check(90, 90_000, { play: "1111", listen_fragment: "0" }), true);
});

test("Kuwo benchmark and app select the same late recording, require a probe and report the same rate", async () => {
  const seen = [];
  const fetchImpl = async (raw) => {
    const u = new URL(raw);
    const row = (id) => ({ MUSICRID: "MUSIC_" + id, SONGNAME: "富士山下", ARTIST: "陈奕迅", DURATION: "259" });
    seen.push([u.protocol, u.pathname, u.searchParams.get("rn") ?? u.searchParams.get("rid") ?? u.searchParams.get("mid")]);
    if (u.pathname === "/r.s") return jsonResp({ abslist: [
      ...Array.from({ length: 8 }, (_, i) => ({ ...row(i+1), payInfo: { play: 1111, listen_fragment: 1 } })),
      { ...row(9), ARTIST: "陈奕迅翻唱团" }, { ...row(10), SONGNAME: "富士山下 (Live)" }, row(11),
    ] });
    if (u.pathname === "/anti.s") return jsonResp({});
    if (u.pathname.endsWith("/playUrl")) return jsonResp({ data: { url: "https://sycdn.kuwo.cn/full.mp3" } });
    if (u.pathname === "/full.mp3") return rangeAudioResp(4_144_000, "audio/mpeg", 206);
    throw new Error("Unexpected request");
  };
  resetVerifiedUnblockCacheForTests();
  const opts = { skipProbe: true, fetchImpl, dnsLookup: PUBLIC_DNS };
  const song = { title: "富士山下", artist: "陈奕迅", durationMs: 259_000 };
  const response = await handleMusicUnblock(
    { id: "fixture", name: song.title, artist: song.artist, dt: song.durationMs, sources: "kuwo", skipProbe: "1" },
    {}, opts
  );
  const { data } = await response.json();
  const expected = seen.splice(0);
  assert.deepEqual(expected, [
    ["https:", "/r.s", "20"], ["https:", "/anti.s", "11"],
    ["https:", "/api/v1/www/music/playUrl", "11"], ["https:", "/full.mp3", null],
  ]);
  const bench = await benchmarkMod.evalKuwo(song, opts);
  assert.deepEqual(seen, expected);
  assert.equal(bench.br, 128_000);
  assert.equal(bench.verified, true);
  assert.equal(bench.url, data.url);
  assert.equal(bench.br, data.br);
});

test("Kuwo filters unusable results before budgeting three distinct requests", async () => {
  const run = async (rows, winner) => {
    resetVerifiedUnblockCacheForTests();
    const attempted = [];
    const fetchImpl = async (raw) => {
      const u = new URL(raw);
      if (u.pathname === "/r.s") {
        return jsonResp({ abslist: rows.map(([id, extra]) => ({
          MUSICRID: "MUSIC_" + id, SONGNAME: "孤勇者", ARTIST: "陈奕迅", DURATION: "256", ...extra,
        })) });
      }
      if (u.searchParams.get("type") === "convert_url3") {
        const id = u.searchParams.get("rid");
        attempted.push(id);
        return jsonResp(id === winner ? { url: "https://sycdn.kuwo.cn/valid.mp3" } : {});
      }
      if (u.pathname === "/valid.mp3") return rangeAudioResp(4_001_298);
      return jsonResp({});
    };
    const response = await handleMusicUnblock(
      { id: "fixture", name: "孤勇者", artist: "陈奕迅", dt: 256_000, sources: "kuwo", skipProbe: "1" },
      {}, { fetchImpl, dnsLookup: PUBLIC_DNS }
    );
    return { attempted, url: (await response.json()).data?.url };
  };
  const found = await run([
    ["1", { payInfo: { play: "1111", listen_fragment: "1" } }], ["2"], ["2"], ["3"],
    ["4", { SONGNAME: "孤勇者（演唱会上海站）" }],
  ], "3");
  assert.deepEqual(found, { attempted: ["2", "3"], url: "https://sycdn.kuwo.cn/valid.mp3" });
  const missing = await run([["1"], ["1"], ["2"], ["3"], ["4"]], "4");
  assert.deepEqual(missing.attempted, ["1", "2", "3"]);
  assert.ok(!missing.url);
  const late = await run([
    ...Array.from({ length: 8 }, (_, i) => [String(i + 1), { payInfo: {play: 1111, listen_fragment: "1"} }]),
    ["9", { SONGNAME: "孤勇者 (钢琴版)" }], ["10"],
  ], "10");
  assert.deepEqual(late, { attempted: ["10"], url: "https://sycdn.kuwo.cn/valid.mp3" });
});

test("Migu handles alternate artist fields and rejects empty format objects and headerless JSON", async () => {
  const song = { name: "江南", singers: [], artists: [{ name: "林俊杰" }] };
  assert.equal(miguGuestMod.extractMiguCandidateArtists(song), "林俊杰");
  assert.equal(miguGuestMod.extractMiguCandidateArtists({ singers: [], singerName: "G.E.M.邓紫棋" }), "G.E.M.邓紫棋");
  const base = { ...song, copyrightId: "60054701999", contentId: "60090200000999" };
  const empty = buildMiguGuestPlaybackPlan({
    searchItem: base, infoRoot: makeFreeMiguResource({ newRateFormats: [{}], rateFormats: [] }),
    expectedDurationMs: 268_000,
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.candidates.length, 0);
  resetVerifiedUnblockCacheForTests();
  const requested = [];
  const fetchImpl = async (raw) => {
    const u = new URL(raw);
    if (u.pathname.endsWith("search_all.do")) return jsonResp({ code: 0, songResultData: { result: [
      { ...base, copyrightId: "VIP", vipFlag: "1" },
      { ...base, copyrightId: "B", contentId: "" },
      { ...base, copyrightId: "C", name: "江南(电台)" }, base,
    ] } });
    if (u.pathname.endsWith("resourceinfo.do")) {
      requested.push(u.searchParams.get("copyrightId"));
      return jsonResp(makeFreeMiguResource({ newRateFormats: [
        { formatType: "PQ", url: "https://media.example.com/normal.mp3" },
        { formatType: "HQ", url: "https://media.example.com/unavailable.mp3" },
      ] }));
    }
    requested.push(u.pathname);
    if (u.pathname === "/unavailable.mp3") {
      return new Response(new TextEncoder().encode(JSON.stringify({ code: 403, message: "x".repeat(600) })));
    }
    if (u.pathname === "/normal.mp3") return rangeAudioResp(4_301_430);
    return jsonResp({});
  };
  const response = await handleMusicUnblock(
    { id: "fixture", name: "江南", artist: "林俊杰", dt: 268_000, sources: "migu", skipProbe: "1" },
    {}, { fetchImpl, dnsLookup: PUBLIC_DNS }
  );
  assert.deepEqual(requested, [base.copyrightId, "/unavailable.mp3", "/normal.mp3"]);
  assert.equal((await response.json()).data?.br, 128_000);
});

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function rangeAudioResp(totalBytes, contentType = "audio/mpeg", status = 206) {
  const headers =
    status === 206
      ? {
          "content-type": contentType,
          "content-range": `bytes 0-1/${totalBytes}`,
          "content-length": "2",
        }
      : {
          "content-type": contentType,
          "content-length": String(totalBytes),
        };
  return new Response(new Uint8Array([0xff, 0xfb]), { status, headers });
}

function makeFreeMiguResource({
  copyrightId = "60054701999",
  contentId = "60090200000999",
  songName = "江南",
  singer = "林俊杰",
  length = "00:04:27",
  pqSize = 4_301_430,
  hqSize = 10_753_257,
  newRateFormats,
  rateFormats,
  extra = {},
} = {}) {
  return {
    code: "000000",
    info: "成功",
    resource: [
      {
        copyrightId,
        contentId,
        songName,
        singer,
        length,
        vipType: "",
        vipFlag: null,
        loginListenFlag: null,
        auditionsFlag: null,
        auditionsType: "00",
        auditionsLength: null,
        listenFlag: null,
        chargeAuditions: "0",
        isInDAlbum: "0",
        preSale: "0",
        isInSalesPeriod: "0",
        validStatus: true,
        materialValidStatus: true,
        toneControl: "111111",
        newRateFormats:
          newRateFormats !== undefined
            ? newRateFormats
            : [
                { formatType: "PQ", fileType: "mp3", size: String(pqSize) },
                { formatType: "HQ", fileType: "mp3", size: String(hqSize) },
              ],
        rateFormats:
          rateFormats !== undefined
            ? rateFormats
            : [
                { formatType: "LQ", fileType: "mp3", size: "2150901" },
                { formatType: "PQ", fileType: "mp3", size: String(pqSize) },
                { formatType: "HQ", fileType: "mp3", size: String(hqSize) },
              ],
        ...extra,
      },
    ],
  };
}

test("migu-guest helper: builds userId-free guest plan, falls back to rateFormats when newRateFormats is empty, and rejects restricted/invalid/conflicting metadata", () => {
  const baseSearch = {
    copyrightId: "60054701999",
    contentId: "60090200000999",
    name: "江南",
    singers: [{ name: "林俊杰" }],
    vipType: "",
  };

  // 1. Valid guest plan + empty newRateFormats still preserves rateFormats inline URL + guest fallback
  const plan = buildMiguGuestPlaybackPlan({
    searchItem: baseSearch,
    infoRoot: makeFreeMiguResource({
      newRateFormats: [],
      rateFormats: [
        {
          formatType: "PQ",
          size: "4301430",
          androidUrl: "ftp://218.200.160.29:21/public/jiangnan_pq.mp3",
        },
      ],
    }),
    expectedDurationMs: 268_000,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.pqSize, 4_301_430);
  assert.equal(plan.candidates.length, 2);
  assert.equal(plan.candidates[0].kind, "format");
  assert.equal(plan.candidates[0].url, "https://freetyst.nf.migu.cn/public/jiangnan_pq.mp3");
  assert.equal(plan.candidates[1].kind, "guest_listen");
  assert.doesNotMatch(plan.candidates[1].url, /userId/i);
  assert.doesNotMatch(buildMiguGuestListenUrl("60054701999", "60090200000999"), /userId/i);

  // Measured bitrate matches 128k when Content-Range totalBytes matches pqSize (never blindly 320k)
  assert.equal(
    resolveMeasuredMiguBitrateBps({
      totalBytes: 4_301_430,
      durationMs: 267_000,
      pqSize: 4_301_430,
      hqSize: 10_753_257,
    }),
    128_000
  );

  // 2. Rejections across search & resource objects
  const rejectCases = [
    ["search vipType", { ...baseSearch, vipType: "1" }, makeFreeMiguResource(), 268_000],
    ["resource vipFlag", baseSearch, makeFreeMiguResource({ extra: { vipFlag: "1" } }), 268_000],
    ["resource loginListenFlag", baseSearch, makeFreeMiguResource({ extra: { loginListenFlag: "1" } }), 268_000],
    ["resource auditionsFlag", baseSearch, makeFreeMiguResource({ extra: { auditionsFlag: "11", auditionsLength: 60 } }), 268_000],
    ["resource digital album", baseSearch, makeFreeMiguResource({ extra: { isInDAlbum: "1" } }), 268_000],
    ["resource disabled validStatus", baseSearch, makeFreeMiguResource({ extra: { validStatus: false } }), 268_000],
    ["empty resource array", baseSearch, { code: "000000", resource: [] }, 268_000],
    ["error code response", baseSearch, { code: "999999", resource: makeFreeMiguResource().resource }, 268_000],
    ["copyrightId conflict", baseSearch, makeFreeMiguResource({ copyrightId: "60054709999" }), 268_000],
    ["contentId conflict", baseSearch, makeFreeMiguResource({ contentId: "60090209999999" }), 268_000],
    ["duration mismatch >10s", baseSearch, makeFreeMiguResource({ length: "00:03:10" }), 268_000],
    ["negative duration", baseSearch, makeFreeMiguResource({ length: "-120" }), 268_000],
    ["invalid id", { ...baseSearch, contentId: "0000" }, makeFreeMiguResource(), 268_000],
  ];
  for (const [label, sItem, infoRoot, expDur] of rejectCases) {
    const res = buildMiguGuestPlaybackPlan({ searchItem: sItem, infoRoot, expectedDurationMs: expDur });
    assert.equal(res.ok, false, `Expected rejection for ${label}`);
    assert.equal(res.candidates.length, 0, `Expected 0 URLs for ${label}`);
  }
  assert.equal(precheckMiguSearchCandidate({ ...baseSearch, isVip: 1 }, 268_000).ok, false);
});

test("handleMusicUnblock & evalMigu: guest hit without userId recognizes 128k via pqSize, skips VIP/missing/ID-conflict without probing, and deduplicates", async () => {
  resetVerifiedUnblockCacheForTests();
  const requestedUrls = [];
  const mockFetch = async (rawUrl) => {
    const u = String(rawUrl);
    requestedUrls.push(u);
    if (u.includes("search_all.do")) {
      return jsonResp({
        code: "000000",
        songResultData: {
          result: [
            // Candidate 1: search-level VIP -> skipped before resourceinfo.do
            { copyrightId: "CID_VIP_S", contentId: "CNT_VIP_S", name: "江南", singers: [{ name: "林俊杰" }], vipType: "1" },
            // Candidate 2: resource-level ID conflict -> skipped before listenSong.do
            { copyrightId: "CID_CONFLICT", contentId: "CNT_CONFLICT", name: "江南", singers: [{ name: "林俊杰" }], vipType: "" },
            // Duplicate of Candidate 2 -> deduplicated without second resourceinfo.do
            { copyrightId: "CID_CONFLICT", contentId: "CNT_CONFLICT", name: "江南", singers: [{ name: "林俊杰" }], vipType: "" },
          ],
        },
      });
    }
    if (u.includes("resourceinfo.do") && u.includes("CID_CONFLICT")) {
      return jsonResp(makeFreeMiguResource({ copyrightId: "CID_OTHER", contentId: "CNT_CONFLICT" }));
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const blockedResp = await handleMusicUnblock(
    { id: "ext_generic_dGVzdA", name: "江南", artist: "林俊杰", dt: 268_000, sources: "migu", skipProbe: "1" },
    {},
    { fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  const blockedBody = await blockedResp.json();
  assert.equal(blockedBody.code, 404);
  assert.equal(requestedUrls.some((u) => u.includes("CID_VIP_S")), false, "search VIP must not query resourceinfo");
  assert.equal(requestedUrls.filter((u) => u.includes("CID_CONFLICT")).length, 1, "duplicate ID pair must not re-query");
  assert.equal(requestedUrls.some((u) => u.includes("listenSong.do")), false, "ID conflict must never probe listenSong.do");

  // Clean guest hit: verifies no userId in listenSong.do and 128_000 br from pqSize
  requestedUrls.length = 0;
  const hitFetch = async (rawUrl) => {
    const u = String(rawUrl);
    requestedUrls.push(u);
    if (u.includes("search_all.do")) {
      return jsonResp({
        code: "000000",
        songResultData: {
          result: [{ copyrightId: "60054701999", contentId: "60090200000999", name: "江南", singers: [{ name: "林俊杰" }], vipType: "" }],
        },
      });
    }
    if (u.includes("resourceinfo.do")) {
      return jsonResp(makeFreeMiguResource({ pqSize: 4_301_430, hqSize: 10_753_257 }));
    }
    if (u.includes("listenSong.do")) {
      assert.doesNotMatch(u, /userId/i, "listenSong.do must not carry userId");
      return new Response(null, {
        status: 302,
        headers: { location: "https://freetyst.nf.migu.cn/media/jiangnan_guest.mp3" },
      });
    }
    if (u.includes("freetyst.nf.migu.cn/media/jiangnan_guest.mp3")) {
      return rangeAudioResp(4_301_430, "audio/mpeg", 206);
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const okResp = await handleMusicUnblock(
    { id: "ext_generic_amlhbmduYW4", name: "江南", artist: "林俊杰", dt: 268_000, sources: "migu" },
    {},
    { fetchImpl: hitFetch, dnsLookup: PUBLIC_DNS }
  );
  const okBody = await okResp.json();
  assert.equal(okBody.code, 200);
  assert.equal(okBody.data.source, "migu");
  assert.equal(okBody.data.verified, true);
  assert.equal(okBody.data.br, 128_000);
  assert.equal(okBody.data.size, 4_301_430);
  assert.doesNotMatch(okBody.data.url, /userId/i);

  // Benchmark evalMigu shares the exact same guest helper & forced probe on skipProbe=true
  const benchRes = await evalMigu(
    { title: "江南", artist: "林俊杰", durationMs: 268_000 },
    { skipProbe: true, fetchImpl: hitFetch, dnsLookup: PUBLIC_DNS }
  );
  assert.equal(benchRes.gotUrl, true);
  assert.equal(benchRes.verified, true);
  assert.equal(benchRes.br, 128_000);
  assert.doesNotMatch(benchRes.url, /userId/i);
});

test("skipProbe=1 high-risk verification: rejects Migu 200 JSON and Kuwo 181521B clip, advances to next valid candidate without duplicate probes, keeps non-high-risk sources unchanged, and respects cancellation", async () => {
  resetVerifiedUnblockCacheForTests();

  // 1. Migu skipProbe=1: Candidate 1 returns HTTP 200 application/json error -> rejected, Candidate 2 valid audio -> wins with verified=true
  let miguProbeCalls = 0;
  const miguMockFetch = async (rawUrl) => {
    const u = String(rawUrl);
    if (u.includes("search_all.do")) {
      return jsonResp({
        code: "000000",
        songResultData: {
          result: [
            { copyrightId: "MIGU_JSON_1", contentId: "CNT_1", name: "十年", singers: [{ name: "陈奕迅" }], vipType: "" },
            { copyrightId: "MIGU_REAL_2", contentId: "CNT_2", name: "十年", singers: [{ name: "陈奕迅" }], vipType: "" },
          ],
        },
      });
    }
    if (u.includes("resourceinfo.do") && u.includes("MIGU_JSON_1")) {
      return jsonResp(
        makeFreeMiguResource({
          copyrightId: "MIGU_JSON_1",
          contentId: "CNT_1",
          songName: "十年",
          singer: "陈奕迅",
          length: "00:03:25",
          pqSize: 3_287_878,
          hqSize: 8_219_378,
        })
      );
    }
    if (u.includes("resourceinfo.do") && u.includes("MIGU_REAL_2")) {
      return jsonResp(
        makeFreeMiguResource({
          copyrightId: "MIGU_REAL_2",
          contentId: "CNT_2",
          songName: "十年",
          singer: "陈奕迅",
          length: "00:03:25",
          pqSize: 3_287_878,
          hqSize: 8_219_378,
        })
      );
    }
    if (u.includes("listenSong.do") && u.includes("MIGU_JSON_1")) {
      miguProbeCalls++;
      return jsonResp({ code: "200002", info: "当前歌曲需要会员权限" }, 200);
    }
    if (u.includes("listenSong.do") && u.includes("MIGU_REAL_2")) {
      miguProbeCalls++;
      return rangeAudioResp(3_287_878, "audio/mpeg", 206);
    }
    throw new Error(`Unexpected Migu URL: ${u}`);
  };

  const miguResp = await handleMusicUnblock(
    { id: "ext_generic_c2hpbmlhbg", name: "十年", artist: "陈奕迅", dt: 205_000, sources: "migu", skipProbe: "1" },
    {},
    { fetchImpl: miguMockFetch, dnsLookup: PUBLIC_DNS }
  );
  const miguBody = await miguResp.json();
  assert.equal(miguBody.code, 200);
  assert.equal(miguBody.data.verified, true);
  assert.equal(miguBody.data.br, 128_000);
  assert.match(miguBody.data.url, /MIGU_REAL_2/);
  assert.equal(miguProbeCalls, 2);

  // 2. Kuwo skipProbe=1: Candidate 1 returns 181,521B short clip on both convert_url3 and playUrl (same URL deduplicated!), Candidate 2 returns 4,001,298B full MP3 -> wins
  const kuwoMediaProbes = [];
  const kuwoMockFetch = async (rawUrl) => {
    const u = String(rawUrl);
    if (u.includes("search.kuwo.cn/r.s")) {
      return jsonResp({
        abslist: [
          { MUSICRID: "MUSIC_101", SONGNAME: "孤勇者", ARTIST: "陈奕迅", DURATION: "256" },
          { MUSICRID: "MUSIC_102", SONGNAME: "孤勇者", ARTIST: "陈奕迅", DURATION: "255" },
        ],
      });
    }
    if (u.includes("convert_url3") && u.includes("rid=101")) {
      return jsonResp({ code: 200, url: "https://sycdn.kuwo.cn/clip/short_181521.mp3" });
    }
    if (u.includes("playUrl") && u.includes("mid=101")) {
      // Returns identical URL -> probedUrls set must prevent a second Range probe!
      return jsonResp({ code: 200, data: { url: "https://sycdn.kuwo.cn/clip/short_181521.mp3" } });
    }
    if (u.includes("convert_url3") && u.includes("rid=102")) {
      return jsonResp({ code: 200, url: "https://sycdn.kuwo.cn/full/real_4001298.mp3" });
    }
    if (u.includes("sycdn.kuwo.cn/clip/short_181521.mp3")) {
      kuwoMediaProbes.push(u);
      return rangeAudioResp(181_521, "audio/mpeg", 206);
    }
    if (u.includes("sycdn.kuwo.cn/full/real_4001298.mp3")) {
      kuwoMediaProbes.push(u);
      return rangeAudioResp(4_001_298, "audio/mpeg", 206);
    }
    throw new Error(`Unexpected Kuwo URL: ${u}`);
  };

  const kuwoResp = await handleMusicUnblock(
    { id: "ext_generic_Z3V5b25nemhl", name: "孤勇者", artist: "陈奕迅", dt: 256_000, sources: "kuwo", skipProbe: "1" },
    {},
    { fetchImpl: kuwoMockFetch, dnsLookup: PUBLIC_DNS }
  );
  const kuwoBody = await kuwoResp.json();
  assert.equal(kuwoBody.code, 200);
  assert.equal(kuwoBody.data.source, "kuwo");
  assert.equal(kuwoBody.data.verified, true);
  assert.equal(kuwoBody.data.br, 128_000);
  assert.equal(kuwoBody.data.url, "https://sycdn.kuwo.cn/full/real_4001298.mp3");
  assert.equal(
    kuwoMediaProbes.filter((u) => u.includes("short_181521")).length,
    1,
    "Identical candidate URL across convert_url3 and playUrl must only be probed once"
  );

  // 3. Non-high-risk source (kugou) under skipProbe=1 keeps optimistic fast return (verified=false, 0 media Range probe)
  let kugouMediaProbed = false;
  const kugouMockFetch = async (rawUrl) => {
    const u = String(rawUrl);
    if (u.includes("mobilecdn.kugou.com/api/v3/search/song")) {
      return jsonResp({
        data: { info: [{ songname: "江南", singername: "林俊杰", duration: 268, hash: "abc123hash", album_id: "9" }] },
      });
    }
    if (u.includes("wwwapi.kugou.com/yy/index.php")) {
      return jsonResp({ data: { play_url: "https://fs.kugou.com/fast/track.mp3", bitrate: 320, filesize: 10_000_000 } });
    }
    if (u.includes("fs.kugou.com")) {
      kugouMediaProbed = true;
      return rangeAudioResp(10_000_000);
    }
    throw new Error(`Unexpected Kugou URL: ${u}`);
  };
  const kugouFastResp = await handleMusicUnblock(
    { id: "ext_generic_a2dfZmFzdA", name: "江南", artist: "林俊杰", dt: 268_000, sources: "kugou", skipProbe: "1" },
    {},
    { fetchImpl: kugouMockFetch, dnsLookup: PUBLIC_DNS }
  );
  const kugouFastBody = await kugouFastResp.json();
  assert.equal(kugouFastBody.code, 200);
  assert.equal(kugouFastBody.data.source, "kugou");
  assert.equal(kugouFastBody.data.verified, false);
  assert.equal(kugouMediaProbed, false, "Non-high-risk source must keep skipProbe=1 fast path");

  // 4. External deadlineSignal cancellation stops Migu cleanly without probing media
  const abortCtrl = new AbortController();
  let mediaCalledAfterAbort = false;
  const cancelFetch = async (rawUrl) => {
    const u = String(rawUrl);
    if (u.includes("search_all.do")) {
      abortCtrl.abort();
      return jsonResp({
        code: "000000",
        songResultData: {
          result: [{ copyrightId: "C1", contentId: "N1", name: "江南", singers: [{ name: "林俊杰" }], vipType: "" }],
        },
      });
    }
    mediaCalledAfterAbort = true;
    return rangeAudioResp(4_301_430);
  };
  const cancelResp = await handleMusicUnblock(
    { id: "ext_generic_Y2FuY2Vs", name: "江南", artist: "林俊杰", dt: 268_000, sources: "migu", skipProbe: "1" },
    {},
    { fetchImpl: cancelFetch, dnsLookup: PUBLIC_DNS, deadlineSignal: abortCtrl.signal }
  );
  const cancelBody = await cancelResp.json();
  assert.equal(cancelBody.code, 504);
  assert.equal(mediaCalledAfterAbort, false);
});

test("Kuwo primary and secondary URLs report measured quality only after passing the original size check", async () => {
  for (const [bytes, expected, secondary] of [
    [4_183_147, 128_000, false], [6_288_000, 192_000, true], [10_480_000, 320_000, false],
    [2_000_000, null, false],
  ]) {
    resetVerifiedUnblockCacheForTests();
    const url = "https://sycdn.kuwo.cn/full/quality.mp3";
    let probes = 0;
    const fetchImpl = async (raw) => {
      if (raw.includes("search.kuwo.cn")) return jsonResp({
        abslist: [{ MUSICRID: "MUSIC_17", SONGNAME: "倔强", ARTIST: "五月天", DURATION: "262" }],
      });
      if (raw.includes("convert_url3")) return jsonResp(secondary ? {} : { url });
      if (raw.includes("playUrl")) return jsonResp({ data: { url } });
      if (raw === url) {
        probes++;
        return rangeAudioResp(bytes, "audio/mpeg", 206);
      }
      throw new Error("Unexpected request");
    };
    const response = await handleMusicUnblock(
      { id: "quality", name: "倔强", artist: "五月天", dt: 262_000, sources: "kuwo", skipProbe: "1" },
      {}, { fetchImpl, dnsLookup: PUBLIC_DNS }
    );
    const { data } = await response.json();
    assert.equal(probes, 1);
    if (expected === null) assert.equal(data, null);
    else {
      assert.equal(data.br, expected);
      assert.equal(data.size, bytes);
    }
  }
});

test("recentStrictProbes bridge: reuses exact URL+duration+bitrate once within 3s and never bypasses strict syntax or SSRF checks", async () => {
  resetVerifiedUnblockCacheForTests();
  let clock = 5_000_000;
  let rangeHits = 0;

  const mockFetch = async (rawUrl) => {
    const u = String(rawUrl);
    if (u.includes("search.kuwo.cn/r.s")) {
      return jsonResp({
        abslist: [{ MUSICRID: "MUSIC_777", SONGNAME: "倔强", ARTIST: "五月天", DURATION: "262" }],
      });
    }
    if (u.includes("convert_url3")) {
      return jsonResp({ code: 200, url: "https://sycdn.kuwo.cn/strict/juejiang.mp3" });
    }
    if (u === "https://sycdn.kuwo.cn/strict/juejiang.mp3") {
      rangeHits++;
      return rangeAudioResp(4_183_147, "audio/mpeg", 206);
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  // Step 1: skipProbe=1 forces strict probe (rangeHits -> 1) and populates 3s one-shot bridge
  const unblockResp = await handleMusicUnblock(
    { id: "ext_generic_YnJpZGdl", name: "倔强", artist: "五月天", dt: 262_000, sources: "kuwo", skipProbe: "1" },
    {},
    { clockMs: () => clock, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  const unblockBody = await unblockResp.json();
  assert.equal(unblockBody.code, 200);
  assert.equal(unblockBody.data.br, 128_000);
  assert.equal(rangeHits, 1);

  // Mismatched bitrate or duration does NOT consume or hit the bridge (must perform real network probe)
  const diffBrProbe = await handleMusicProbe(
    { url: unblockBody.data.url, dt: 262_000, br: 320_000 },
    {},
    { clockMs: () => clock + 100, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  assert.equal((await diffBrProbe.json()).ok, true);
  assert.equal(rangeHits, 2, "Different bitrate must not reuse cached strict probe");

  const diffDtProbe = await handleMusicProbe(
    { url: unblockBody.data.url, dt: 240_000, br: unblockBody.data.br },
    {},
    { clockMs: () => clock + 150, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  assert.equal((await diffDtProbe.json()).ok, true);
  assert.equal(rangeHits, 3, "Different duration must not reuse cached strict probe");

  // Exact same URL + duration + bitrate within 3s -> hits one-shot bridge (rangeHits stays 3!)
  clock += 1_200;
  const firstExactProbe = await handleMusicProbe(
    { url: unblockBody.data.url, dt: 262_000, br: unblockBody.data.br },
    {},
    { clockMs: () => clock, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  assert.equal((await firstExactProbe.json()).ok, true);
  assert.equal(rangeHits, 3, "Exact match within 3s must reuse strict probe once without duplicate network request");

  // Second call immediately after -> bridge entry was consumed, must re-probe over network (rangeHits -> 4)
  const secondExactProbe = await handleMusicProbe(
    { url: unblockBody.data.url, dt: 262_000, br: unblockBody.data.br },
    {},
    { clockMs: () => clock + 50, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  assert.equal((await secondExactProbe.json()).ok, true);
  assert.equal(rangeHits, 4, "Second probe must not reuse single-use bridge entry");

  // Expired (>3s) entry must not reuse
  await handleMusicUnblock(
    { id: "ext_generic_YnJpZGdlMg", name: "倔强", artist: "五月天", dt: 262_000, sources: "kuwo", skipProbe: "1" },
    {},
    { clockMs: () => clock, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  assert.equal(rangeHits, 5);
  clock += 3_001;
  const expiredProbe = await handleMusicProbe(
    { url: unblockBody.data.url, dt: 262_000, br: unblockBody.data.br },
    {},
    { clockMs: () => clock, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
  );
  assert.equal((await expiredProbe.json()).ok, true);
  assert.equal(rangeHits, 6, "Probe at >=3s must expire and perform fresh Range check");

  // Strict syntax & security rejections can NEVER be bypassed
  for (const unsafeUrl of [
    "http://sycdn.kuwo.cn/strict/juejiang.mp3",
    "https://sycdn.kuwo.cn:8443/strict/juejiang.mp3",
    "https://user:pass@sycdn.kuwo.cn/strict/juejiang.mp3",
    "https://127.0.0.1/strict/juejiang.mp3",
    "https://proj.supabase.co/storage/v1/juejiang.mp3",
  ]) {
    const unsafeResp = await handleMusicProbe(
      { url: unsafeUrl, dt: 262_000, br: 320_000 },
      {},
      { clockMs: () => clock, fetchImpl: mockFetch, dnsLookup: PUBLIC_DNS }
    );
    const unsafeBody = await unsafeResp.json();
    assert.equal(unsafeBody.ok, false, `Unsafe URL must be rejected: ${unsafeUrl}`);
    assert.equal(unsafeBody.reason, "invalid-url");
  }
});
