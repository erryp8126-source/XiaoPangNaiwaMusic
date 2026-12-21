import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { stripTypeScriptTypes } from 'node:module';
import { readFile, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import howler from 'howler';

import { downloadKey, DownloadQueue, findDownloadedSong } from '../src/main/modules/downloadQueue.ts';
import { MusicCacheQueue } from '../src/main/modules/musicCacheQueue.ts';
import { saveOptionalPreference } from '../src/main/modules/startupPreferences.ts';
import { createDesktopAudioGuard } from '../src/renderer/services/desktopAudio.ts';
import { createDownloadRecords } from '../src/renderer/services/downloadRecords.ts';
import { createDownloadClient, downloadBatch, queueMobileDownload, prepareDownload, preferDownloadedTrack } from '../src/renderer/services/downloadClient.ts';
import {
  buildDownloadItemMenuDescriptors,
  createDownloadTabController,
  resolveDownloadItemDisplay
} from '../src/renderer/utils/downloadPageHelpers.ts';
import {
  canClearAllAudioCache,
  filterAndSortLibraryItems,
  getAvailableLibrarySortOptions,
  pruneSelectedKeys,
  resolveEffectiveLibrarySort,
  resolveLibraryBatchDeletePlan
} from '../src/renderer/utils/libraryFilter.ts';
import {
  ACCOUNT_PERMISSION_RESTRICTED_MESSAGE,
  classifyOfficialResolveError,
  classifyOfficialUrlResponse,
  LOGIN_EXPIRED_MESSAGE,
  OFFICIAL_TRIAL_ONLY_MESSAGE,
  OFFICIAL_UNAVAILABLE_MESSAGE,
  resolveTerminalPlaybackFailure
} from '../src/renderer/utils/playbackFailureReason.ts';
import {
  createPlaybackNoticeRegistry,
  resolvePlaybackNoticeModel
} from '../src/renderer/utils/playbackNoticeState.ts';
import {
  PLAYBACK_VERSION_DIFF_HINT_TEXT,
  resolvePlaybackVersionDiffHint
} from '../src/renderer/utils/playbackVersionHint.ts';
import {
  assertValidNormalSearchResponse,
  createEmptySearchBuckets,
  createNormalSearchController,
  mergeSearchBuckets,
  resolveSearchPlayAll,
  resolveSearchSinglePlay,
  resolveSearchViewFlags
} from '../src/renderer/utils/searchResultHelpers.ts';
import {
  canReuseQueuedNext,
  isNativeActiveTrackDifferent,
  resolvePreparedAdjacentHandoff
} from '../src/renderer/utils/playlistIndexSync.ts';
import { PlaybackSourceCoordinator } from '../src/renderer/services/playbackSourceCoordinator.ts';
import {
  buildTrackPreferenceIdentity,
  createTrackSourceLearner,
  normalizeTrackFallbackProviderKey,
  resolveLearnableFallbackProviderKey,
  TRACK_SOURCE_PREF_STORAGE_KEY,
  TrackSourcePreferenceStore
} from '../src/renderer/services/trackSourcePreference.ts';
import {
  createQqBoundMidLearner,
  QqBoundMidSessionCache
} from '../src/renderer/services/qqBoundMidCache.ts';
import {
  encodeExternalTrackId,
  extractVerifiedQqMidFromTrack,
  isValidQqSongMid
} from '../src/renderer/utils/externalTrack.ts';

test('后台缓存给首播留出时间，切歌取消旧任务，预加载不抢占当前歌曲', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cache = new MusicCacheQueue();
  const calls = [];
  cache.schedule(async () => calls.push('skipped'), true);
  t.mock.timers.tick(7999);
  assert.deepEqual(calls, []);
  cache.cancel();
  const running = Promise.withResolvers();
  cache.schedule(async signal => {
    calls.push('playing');
    signal.addEventListener('abort', () => running.resolve('aborted'));
    await running.promise;
  }, true);
  t.mock.timers.tick(8000);
  assert.deepEqual(calls, ['playing']);
  assert.equal(cache.schedule(async () => calls.push('prefetch'), false), false);
  cache.cancel();
  cache.schedule(async () => calls.push('next'), true);
  assert.equal(await running.promise, 'aborted');
  await setImmediate();
  assert.equal(cache.schedule(async () => calls.push('prefetch'), false), false);
  t.mock.timers.tick(8000);
  assert.deepEqual(calls, ['playing', 'next']);
});

test('弱网先显示本地记录，外部和已完整条目不补查，清空后旧响应不回填', async () => {
  const lookup = Promise.withResolvers();
  const requests = [];
  let visible;
  let local = [{ id: 42 }, { id: 'ext_qq_1' }, { id: 9, source: 'external' },
    { id: 'dl_3' }, { id: 0 }, { id: 42 }, { id: 23, name: 'A', picUrl: 'cover', ar: [{ name: 'B' }] }];
  const records = createDownloadRecords(async () => local, rows => { visible = rows; },
    ids => { requests.push(ids); return lookup.promise; }, () => true);
  await records.refresh();
  assert.equal(visible.length, 7);
  assert.deepEqual(requests, [[42]]);
  records.invalidate();
  local = [];
  await records.refresh();
  lookup.resolve([{ id: 42, name: 'late' }]);
  await setImmediate();
  assert.deepEqual(visible, []);
});

test('离线、存储不可访问和刷新失败均保留设备下载记录', async () => {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() {
    throw new DOMException('full', 'QuotaExceededError');
  }});
  try {
    let visible;
    let fail = false;
    let requests = 0;
    const records = createDownloadRecords(async () => {
      if (fail) throw new Error('index unavailable');
      return [{ id: 7, name: 'sample', path: 'song.wav' }];
    }, rows => { visible = rows; }, async () => { requests++; return []; }, () => false);
    await records.refresh();
    assert.equal(requests, 0);
    assert.equal(visible[0].path, 'song.wav');
    fail = true;
    await assert.rejects(records.refresh(), /index unavailable/);
    assert.equal(visible[0].name, 'sample');
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete globalThis.localStorage;
  }
});

test('同名文件乱序完成、重复回调和其他窗口的消息不能提前结束批量下载', async () => {
  const ipc = new EventEmitter();
  const sent = [];
  ipc.send = (channel, payload) => {
    assert.equal(channel, 'download-music');
    sent.push(payload.requestId);
    ipc.emit('music-download-queued', {}, payload);
  };
  const client = createDownloadClient(ipc);
  const busy = { value: false };
  const batch = downloadBatch([1, 2], id =>
    client({ filename: '相同歌名', songInfo: { id }, url: 'test' }), busy);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0], sent[1]);
  const emit = (requestId, success) =>
    ipc.emit('music-download-complete', {}, { requestId, success, filename: '相同歌名' });
  emit('other', true);
  emit(sent[1], false);
  emit(sent[1], true);
  await setImmediate();
  assert.equal(busy.value, true);
  emit(sent[0], true);
  assert.deepEqual(await batch, { succeeded: 1, failed: 1 });
  assert.equal(busy.value, false);
});

test('解析抛错、链接为空、发送失败与入队拒绝各只计一次，随即可以重试', async () => {
  const ipc = new EventEmitter();
  const client = createDownloadClient(ipc);
  const busy = { value: false };
  ipc.send = (_, data) => {
    if (data.filename === 'send') throw Error('send');
    ipc.emit('music-download-error', {}, { ...data, error: 'already downloaded' });
  };
  const one = async filename => {
    if (filename === 'resolve') throw Error('resolve');
    if (filename === 'empty') return { success: false };
    return client({ filename, url: 'test', songInfo: {} });
  };
  assert.deepEqual(await downloadBatch(['resolve'], one, busy), { succeeded: 0, failed: 1 });
  assert.equal(busy.value, false);
  assert.deepEqual(await downloadBatch(['resolve', 'empty', 'send', 'duplicate'], one, busy),
    { succeeded: 0, failed: 4 });
  ipc.send = (_, data) => ipc.emit('music-download-complete', {}, { ...data, success: true });
  assert.deepEqual(await downloadBatch(['send'], one, busy), { succeeded: 1, failed: 0 });
  assert.equal(busy.value, false);
});

test('队列覆盖等待和传输中的歌曲，同名不同 ID 可并行，失败后释放占用', async () => {
  const queue = new DownloadQueue(2);
  const key = (id, filename = '同名') => downloadKey({ songInfo: { id }, filename });
  const pending = Promise.withResolvers();
  const events = [];
  const submit = (id, run, filename) => queue.enqueue(key(id, filename), run, () => events.push('error'));
  assert.equal(submit(1, () => pending.promise), true);
  assert.equal(submit(2, async () => { throw Error('offline'); }), true);
  assert.equal(submit('1', assert.fail, '重命名'), false);
  assert.equal(submit(3, async () => events.push('third')), true);
  assert.equal(submit(3, assert.fail), false);
  await setImmediate();
  assert.deepEqual(events, ['error', 'third']);
  assert.equal(submit(2, async () => events.push('retry')), true);
  assert.equal(submit(1, assert.fail), false);
  pending.resolve();
  await setImmediate();
  assert.deepEqual(events, ['error', 'third', 'retry']);
});

test('文件被移走后立即放行该 ID，保留其他下载记录及仍存在的同曲文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-redownload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, '样本 # 1.wav');
  const missing = join(dir, '已移走.wav');
  await writeFile(file, 'test');
  const records = { [file]: { id: 7 }, [missing]: { id: '7' }, other: { id: 9 } };
  let writes = 0;
  const check = () => findDownloadedSong(records, '7', () => writes++);
  assert.equal(check().path, file);
  assert.equal(writes, 1);
  assert.equal(check().path, file);
  assert.equal(writes, 1);
  await unlink(file);
  assert.equal(check(), undefined);
  assert.equal(writes, 2);
  assert.deepEqual(records, { other: { id: 9 } });
});

test('实际 Howler 的 30 秒休眠计时器在桌面 HTML5 播放时跳过，暂停后重新生效', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let suspended = 0;
  const engine = {
    autoSuspend: true,
    ctx: { suspend: async () => { suspended++; } },
    _howls: [{ _webAudio: false, _sounds: [{ _paused: false }] }],
    _autoSuspend: howler.Howler._autoSuspend
  };
  const guard = createDesktopAudioGuard(engine);
  engine._autoSuspend();
  t.mock.timers.tick(30000);
  assert.equal(suspended, 1);
  engine._autoSuspend();
  guard.start();
  t.mock.timers.tick(30000);
  assert.equal(suspended, 1);
  guard.release();
  t.mock.timers.tick(5000);
  guard.start();
  t.mock.timers.tick(30000);
  assert.equal(suspended, 1);
  guard.release();
  t.mock.timers.tick(30000);
  assert.equal(suspended, 2);
});

test('从历史重播优先使用下载文件，移走文件恢复在线解析，本地导入不受影响', async () => {
  const track = { id: 'ext_12', playMusicUrl: 'https://cdn.example.org/expired', playbackMeta: {} };
  const ipc = { invoke: async (channel, id) => {
    assert.equal(channel, 'check-song-downloaded');
    assert.equal(id, 'ext_12');
    return { isDownloaded: true, localPath: 'local:///track.flac' };
  } };
  await preferDownloadedTrack(track, ipc);
  assert.equal(track.playMusicUrl, 'local:///track.flac');
  assert.equal(track.isDownloadedTrack, true);
  assert.equal(track.playbackMeta, undefined);
  assert.equal(prepareDownload(track), false);
  await preferDownloadedTrack(track, { invoke: async () => ({ isDownloaded: false }) });
  assert.equal(track.playMusicUrl, undefined);
  assert.equal(track.isDownloadedTrack, false);
  const local = { id: 'local_9', playMusicUrl: 'local:///imported' };
  await preferDownloadedTrack(local, ipc);
  assert.equal(local.playMusicUrl, 'local:///imported');
  assert.equal(prepareDownload(local), false);
});

test('缓存和过期链接重新解析，原生队列确认后才提示成功', async () => {
  for (const track of [{ id: 1, playMusicUrl: 'local:///cache' },
    { id: 1, expiredAt: 5, playMusicUrl: 'https://example.org/expired' }]) {
    assert.equal(prepareDownload(track), true);
    assert.equal(track.playMusicUrl, undefined);
  }
  let queued = 0;
  const report = () => queued++;
  const request = { url: 'https://example.org/song' };
  const rejected = await queueMobileDownload({ invoke: async () => ({ queued: false }) }, request, report);
  assert.equal(rejected.success, false);
  const local = await queueMobileDownload({ invoke: assert.fail }, { url: 'local:///cache' }, report);
  assert.equal(local.success, false);
  const pending = Promise.withResolvers();
  const result = queueMobileDownload({ invoke: () => pending.promise }, request, report);
  assert.equal(queued, 0);
  pending.resolve({ queued: true });
  assert.equal((await result).success, true);
  assert.equal(queued, 1);
});

async function qrSession(overrides) {
  const vue = await readFile(new URL('../src/renderer/components/login/QrLogin.vue', import.meta.url), 'utf8');
  const script = stripTypeScriptTypes(vue.slice(vue.indexOf('const qrUrl ='), vue.indexOf('</script>')));
  const state = { timers: new Set(), notices: 0, token: 'previous', successes: 0 };
  const deps = {
    ref: value => ({ value }), isElectron: false, t: key => key,
    getQrKey: async () => ({ data: { data: { unikey: 'key' } } }),
    createQr: async () => ({ data: { data: { qrimg: 'image' } } }),
    message: { info: () => state.notices++, warning() {}, success() {}, error() {} },
    emit: name => { if (name === 'loginSuccess') state.successes++; },
    localStorage: { getItem: () => state.token },
    persistNeteaseAuthToken: value => { state.token = value; },
    removeNeteaseAuthToken: () => { state.token = null; },
    getUserDetail: async () => ({ data: { profile: { userId: 1 } } }),
    setInterval: fn => { state.timers.add(fn); return fn; },
    clearInterval: fn => state.timers.delete(fn),
    onMounted() {}, onActivated: fn => { state.activate = fn; },
    onDeactivated: fn => { state.leave = fn; }, onUnmounted: fn => { state.close = fn; },
    ...overrides
  };
  state.load = new Function(...Object.keys(deps), script + '\nreturn loadLogin;')(...Object.values(deps));
  state.poll = () => [...state.timers][0]();
  return state;
}

test('扫码页面离开后不再启动轮询，不接受过期登录，重复扫码只提醒一次', async () => {
  const image = Promise.withResolvers();
  const old = await qrSession({ createQr: () => image.promise });
  const load = old.load();
  await setImmediate();
  old.close();
  image.resolve({ data: { data: { qrimg: 'image' } } });
  await load;
  assert.equal(old.timers.size, 0);
  const check = Promise.withResolvers();
  let checks = 0;
  const state = await qrSession({ checkQr: async () => ++checks <= 2 ? { data: { code: 802 } } : check.promise });
  await state.load();
  await state.poll();
  await state.poll();
  assert.equal(state.notices, 1);
  const polling = state.poll();
  await state.poll();
  assert.equal(checks, 3);
  state.leave();
  check.resolve({ data: { code: 803, cookie: 'late' } });
  await polling;
  assert.equal(state.token, 'previous');
  assert.equal(state.successes, 0);
  assert.equal(state.timers.size, 0);
  state.activate();
  await setImmediate();
  assert.equal(state.timers.size, 1);
  await state.poll();
  assert.equal(state.successes, 1);
  assert.equal(state.timers.size, 0);
});

test('扫码确认后账号验证未完成，刷新恢复旧凭据，旧请求不能覆盖新页面', async () => {
  const profile = Promise.withResolvers();
  const state = await qrSession({
    checkQr: async () => ({ data: { code: 803, cookie: 'candidate' } }),
    getUserDetail: () => profile.promise
  });
  await state.load();
  const polling = state.poll();
  await setImmediate();
  assert.equal(state.token, 'candidate');
  await state.load();
  assert.equal(state.token, 'previous');
  profile.resolve({ data: { profile: { userId: 1 } } });
  await polling;
  assert.equal(state.successes, 0);
  assert.equal(state.timers.size, 1);
});

test('桌面下载完成时立即标记，延迟的旧列表不能覆盖新下载，删除后刷新撤销标记', async () => {
  const source = await readFile(new URL('../src/renderer/store/modules/offlineAvailability.ts', import.meta.url), 'utf8');
  const script = stripTypeScriptTypes(source.slice(source.indexOf('export const useOfflineAvailabilityStore'))
    .replace('export const', 'const').replace("import('./localMusic')",
      'Promise.resolve({useLocalMusicStore: () => ({musicList: []})})'));
  const ipc = new EventEmitter();
  const first = Promise.withResolvers();
  let list = first.promise;
  ipc.invoke = async channel => {
    assert.equal(channel, 'get-downloaded-music');
    return list;
  };
  const deps = {
    window: { addEventListener() {} }, defineStore: (_, setup) => setup,
    getNativeIpc: () => ipc, isAndroid: () => false, computed: get => ({ get value() { return get(); } }),
    ref: value => ({ value })
  };
  const store = new Function(...Object.keys(deps), script + '\nreturn useOfflineAvailabilityStore();')(...Object.values(deps));
  const stale = store.refresh();
  const song = { id: 18 };
  list = [song];
  ipc.emit('music-download-complete', {}, { success: true, songInfo: song });
  assert.equal(store.getOfflineBadge(song), 'downloaded');
  await setImmediate();
  first.resolve([]);
  await stale;
  assert.equal(store.getOfflineBadge(song), 'downloaded');
  list = [];
  await store.refresh();
  assert.equal(store.getOfflineBadge(song), null);
});

test('搜索筛选队列仅使用可见歌曲，三首中仅第二首可离线时只入队第二首，零命中不回退原列表', () => {
  const songs = [
    { id: 101, name: 'Online Only', ar: [{ name: 'A' }], al: { picUrl: 'p1' } },
    { id: 102, name: 'Offline Ready', ar: [{ name: 'B' }], al: { picUrl: 'p2' } },
    { id: 103, name: 'Also Online', ar: [{ name: 'C' }], al: { picUrl: 'p3' } }
  ];
  const visible = [songs[1]];
  const formatSong = (item) => ({
    ...item,
    picUrl: item.al?.picUrl,
    song: { artists: item.ar, name: item.name, id: item.id }
  });

  const singleDesktop = resolveSearchSinglePlay({
    isSongSearch: true,
    visibleSongs: visible,
    clickedItem: formatSong(songs[1]),
    formatSong
  });
  assert.equal(singleDesktop.action, 'set-queue');
  assert.deepEqual(singleDesktop.queue.map((s) => s.id), [102]);
  assert.equal(singleDesktop.target.picUrl, 'p2');

  const singleMobile = resolveSearchSinglePlay({
    isSongSearch: true,
    visibleSongs: visible,
    clickedItem: songs[1]
  });
  assert.equal(singleMobile.action, 'set-queue');
  assert.deepEqual(singleMobile.queue.map((s) => s.id), [102]);

  const playAllDesktop = resolveSearchPlayAll({
    isSongSearch: true,
    visibleSongs: visible,
    formatSong
  });
  assert.deepEqual(playAllDesktop?.queue.map((s) => s.id), [102]);
  assert.equal(playAllDesktop?.first.id, 102);

  assert.equal(
    resolveSearchSinglePlay({
      isSongSearch: true,
      visibleSongs: [],
      clickedItem: songs[0],
      formatSong
    }).action,
    'none'
  );
  assert.equal(
    resolveSearchPlayAll({
      isSongSearch: true,
      visibleSongs: [],
      formatSong
    }),
    null
  );
});

test('普通搜索区分失败与真空结果，翻页失败保留已加载页并同页重试、去重与拦截陈旧响应', async () => {
  assert.throws(() => assertValidNormalSearchResponse({ code: 500, result: {} }), /500/);
  assert.throws(() => assertValidNormalSearchResponse({ code: 200 }), /missing/);

  let ctx = ['searchResult', 'jay', 1];
  const controller = createNormalSearchController({
    pageSize: 2,
    readContext: () => ctx,
    emptyState: createEmptySearchBuckets,
    mergeState: mergeSearchBuckets
  });

  // 1. 首次搜索失败 -> 明确报错状态，不伪装为空结果
  const firstFail = await controller.run('fresh', async () => {
    throw new Error('network down');
  });
  assert.equal(firstFail.ok, false);
  let snap = controller.getState();
  const songFlags = (snap, overrides = {}) => resolveSearchViewFlags({
    isExternal: false,
    isSongSearch: true,
    loading: snap.loading,
    isLoadingMore: snap.isLoadingMore,
    rawCount: snap.data.songs.length,
    visibleCount: snap.data.songs.length,
    hasMore: snap.hasMore,
    catalogFailed: false,
    normalErrorMode: snap.errorMode,
    onlyOfflinePlayable: false,
    hasCompletedRequest: snap.hasCompletedRequest,
    ...overrides
  });
  let flags = songFlags(snap);
  assert.equal(flags.showInitialError, true);
  assert.equal(flags.showEmptyState, false);
  assert.equal(flags.showCatalogSuggestion, false);

  // 2. 重试第 0 页成功（同一页 offset=0），返回 2 首且 hasMore=true
  const requestedPages = [];
  await controller.run('retry', async ({ pageIndex, offset }) => {
    requestedPages.push({ pageIndex, offset });
    return {
      data: {
        ...createEmptySearchBuckets(),
        songs: [{ id: 1, name: 'S1' }, { id: 2, name: 'S2' }]
      },
      hasMore: true
    };
  });
  assert.deepEqual(requestedPages, [{ pageIndex: 0, offset: 0 }]);
  snap = controller.getState();
  assert.deepEqual(snap.data.songs.map((s) => s.id), [1, 2]);
  assert.equal(snap.errorMode, 'none');
  assert.equal(songFlags(snap).showCatalogSuggestion, true);
  for (const override of [
    { loading: true }, { hasCompletedRequest: false }, { isExternal: true }, { isSongSearch: false }
  ]) {
    assert.equal(songFlags(snap, override).showCatalogSuggestion, false);
  }

  // 3. 翻页第 1 页失败 -> 保留第 0 页，并阻止错误态下重复触发 load-more
  await controller.run('load-more', async ({ pageIndex, offset }) => {
    requestedPages.push({ pageIndex, offset });
    throw new Error('page 1 timeout');
  });
  snap = controller.getState();
  assert.deepEqual(snap.data.songs.map((s) => s.id), [1, 2]);
  assert.equal(snap.errorMode, 'load-more');
  assert.equal(songFlags(snap).showCatalogSuggestion, false);
  assert.equal(songFlags(snap).showLoadMoreError, true);
  const blockedLoadMore = await controller.run('load-more', async () => {
    throw new Error('should not run while load-more error active');
  });
  assert.equal(blockedLoadMore.skipped, true);

  // 4. 点击翻页重试 -> 仍请求第 1 页（offset=2），去重重叠 ID 并合并到底部
  await controller.run('retry', async ({ pageIndex, offset }) => {
    const retryFlags = songFlags(controller.getState());
    assert.equal(retryFlags.showCatalogSuggestion, false);
    assert.equal(retryFlags.showLoadMoreError, false);
    requestedPages.push({ pageIndex, offset });
    return {
      data: {
        ...createEmptySearchBuckets(),
        songs: [{ id: 2, name: 'S2-dup' }, { id: 3, name: 'S3' }]
      },
      hasMore: false
    };
  });
  assert.deepEqual(requestedPages.slice(-2), [
    { pageIndex: 1, offset: 2 },
    { pageIndex: 1, offset: 2 }
  ]);
  snap = controller.getState();
  assert.deepEqual(snap.data.songs.map((s) => s.id), [1, 2, 3]);
  flags = songFlags(snap);
  assert.equal(flags.showCatalogSuggestion, true);
  assert.equal(flags.showNoMore, true);
  assert.equal(flags.showLoadMoreError, false);

  // 5. 上下文切换后旧响应不能覆盖新搜索，真空结果正确展示空状态
  const deferredOld = Promise.withResolvers();
  const staleRun = controller.run('fresh', () => deferredOld.promise);
  ctx = ['searchResult', 'empty-album', 10];
  await controller.run('fresh', async () => ({
    data: createEmptySearchBuckets(),
    hasMore: false
  }));
  deferredOld.resolve({
    data: { ...createEmptySearchBuckets(), albums: [{ id: 999, name: 'Old Album' }] },
    hasMore: true
  });
  assert.equal((await staleRun).stale, true);
  snap = controller.getState();
  assert.equal(snap.data.albums.length, 0);
  const emptyFlags = resolveSearchViewFlags({
    isExternal: false,
    isSongSearch: false,
    loading: snap.loading,
    isLoadingMore: snap.isLoadingMore,
    rawCount: 0,
    visibleCount: 0,
    hasMore: false,
    catalogFailed: false,
    normalErrorMode: snap.errorMode,
    onlyOfflinePlayable: false,
    hasCompletedRequest: snap.hasCompletedRequest
  });
  assert.equal(emptyFlags.showEmptyState, true);
  assert.equal(emptyFlags.showInitialError, false);
  assert.equal(emptyFlags.showCatalogSuggestion, false);
  assert.equal(songFlags(snap).showCatalogSuggestion, true);
});

test('批量操作区分永久删除下载文件、移出曲库和清空缓存，各语言提供对应确认按钮', async () => {
  for (const lang of ['zh-CN', 'zh-Hant', 'en-US', 'ja-JP', 'ko-KR']) {
    const { batch } = (await import(`../src/i18n/lang/${lang}/download.ts`)).default;
    const actions = [batch.downloaded, batch.local, batch.cached];
    assert.equal(new Set(actions.map((item) => item.confirm)).size, 3);
    for (const item of actions) assert.ok(item.message && item.title && item.confirm);
    for (const item of [batch.downloaded, batch.local]) assert.ok(item.title.includes('{count}'));
    if (lang === 'zh-CN') {
      assert.match(batch.downloaded.message, /永久删除.*音乐文件.*无法撤销/);
      assert.match(batch.local.message, /音乐文件会保留/);
      assert.match(batch.cached.message, /保留已下载的音乐文件/);
    }
  }
});

test('PlaybackUnavailableNotice 模型优先突出重试、保留导入/关闭，并避免重复超时提示', () => {
  const timeoutModel = resolvePlaybackNoticeModel({
    trackId: 88,
    isBuffering: false,
    playLoading: false,
    banner: {
      status: 'timeout',
      message: '播放加载超时，请点击重试',
      actionLabel: '导入本地文件'
    }
  });
  assert.equal(timeoutModel.visible, true);
  assert.equal(timeoutModel.isTimeout, true);
  assert.equal(timeoutModel.showRetry, true);
  assert.equal(timeoutModel.retryPrimary, true);
  assert.equal(timeoutModel.importPrimary, false);
  assert.equal(timeoutModel.importLabel, '导入本地文件');

  const noSourceModel = resolvePlaybackNoticeModel({
    trackId: 88,
    isBuffering: false,
    playLoading: false,
    banner: {
      status: 'no-source',
      message: '这首歌暂无可用音源'
    }
  });
  assert.equal(noSourceModel.visible, true);
  assert.equal(noSourceModel.showRetry, false);
  assert.equal(noSourceModel.importPrimary, true);

  const registry = createPlaybackNoticeRegistry();
  const unmount = registry.mount();
  assert.equal(
    registry.shouldEmitTimeoutToast({
      isOffline: false,
      bannerStatus: 'timeout',
      expectedTrackId: 88,
      currentTrackId: 88
    }),
    false
  );
  unmount();
  assert.equal(
    registry.shouldEmitTimeoutToast({
      isOffline: false,
      bannerStatus: 'timeout',
      expectedTrackId: 88,
      currentTrackId: 88
    }),
    true
  );
  assert.equal(registry.shouldEmitUnavailableFallbackToast('timeout'), false);
  assert.equal(registry.shouldEmitUnavailableFallbackToast('no-source'), false);
  assert.equal(registry.shouldEmitUnavailableFallbackToast('network'), true);
});

test('下载管理默认优先下载中（含在途/失败），无任务进已下载，手动切换后不被刷新抢占；移动端展示去重', () => {
  const idleCtrl = createDownloadTabController([]);
  assert.equal(idleCtrl.getTab(), 'downloaded');
  assert.equal(idleCtrl.enter([{ status: 'error' }]), 'downloading');
  assert.equal(idleCtrl.select('downloaded'), 'downloaded');
  assert.equal(idleCtrl.syncWithTasks([{ status: 'downloading' }]), 'downloaded');

  const activeCtrl = createDownloadTabController([{ status: 'downloading' }]);
  assert.equal(activeCtrl.getTab(), 'downloading');
  assert.equal(activeCtrl.select('downloaded'), 'downloaded');
  assert.equal(activeCtrl.syncWithTasks([{ status: 'downloading' }]), 'downloaded');
  assert.equal(activeCtrl.enter([{ status: 'downloading' }]), 'downloading');

  assert.deepEqual(
    resolveDownloadItemDisplay({
      displayName: '晴天 - 周杰伦',
      filename: '晴天 - 周杰伦.mp3',
      ar: [{ name: '周杰伦' }]
    }),
    { title: '晴天', artist: '周杰伦' }
  );
  assert.deepEqual(
    resolveDownloadItemDisplay({
      filename: '周杰伦 - 稻香.flac',
      artist: '周杰伦'
    }),
    { title: '稻香', artist: '周杰伦' }
  );

  const menu = buildDownloadItemMenuDescriptors({
    copyPath: '复制路径',
    openFolder: '打开文件夹',
    deleteLabel: '删除'
  });
  assert.deepEqual(
    menu.map((m) => m.key),
    ['copy-path', 'open-folder', 'delete']
  );
  assert.equal(menu[2].danger, true);
});

test('我的音乐本地搜索与排序不改原数组、按真实字段显示大小/时间，队列与批删仅作用于可见项并保护缓存清空', () => {
  const downloaded = [
    { key: 'dl:1', name: '夜曲', artist: '周杰伦', album: '十一月的萧邦', size: 4_000_000, timestamp: 100 },
    { key: 'dl:2', name: '青花瓷', artist: '周杰伦', album: '我很忙', size: 9_000_000, timestamp: 300 },
    { key: 'dl:3', name: '十年', artist: '陈奕迅', album: '黑白灰', size: 6_000_000, timestamp: 200 }
  ];
  const snapshotBefore = JSON.stringify(downloaded);

  // 支持按专辑检索与按大小/时间倒序，且保持原数组未被就地排序
  const byAlbum = filterAndSortLibraryItems(downloaded, '我很忙', 'default');
  assert.deepEqual(byAlbum.map((i) => i.key), ['dl:2']);
  const byArtistAndSize = filterAndSortLibraryItems(downloaded, '周杰伦', 'size');
  assert.deepEqual(byArtistAndSize.map((i) => i.key), ['dl:2', 'dl:1']);
  const byTime = filterAndSortLibraryItems(downloaded, '', 'time');
  assert.deepEqual(byTime.map((i) => i.key), ['dl:2', 'dl:3', 'dl:1']);
  assert.equal(JSON.stringify(downloaded), snapshotBefore);

  // 已缓存没有真实文件 size 时，隐藏 size 排序并自动回退为默认顺序
  const cachedNoSize = [
    { key: 'cache:1', name: 'B Track', artist: 'Singer', album: '', size: 0, timestamp: 0 },
    { key: 'cache:2', name: 'A Track', artist: 'Singer', album: '', size: 0, timestamp: 0 }
  ];
  assert.deepEqual(
    getAvailableLibrarySortOptions(cachedNoSize).map((o) => o.value),
    ['default', 'name']
  );
  assert.equal(resolveEffectiveLibrarySort('size', cachedNoSize), 'default');
  assert.deepEqual(
    filterAndSortLibraryItems(cachedNoSize, '', 'name').map((i) => i.key),
    ['cache:2', 'cache:1']
  );

  // 筛选收窄后裁剪已选键，批删计划仅作用当前可见已选项，筛选态阻止缓存全清
  const pruned = pruneSelectedKeys(new Set(['dl:1', 'dl:2', 'dl:3']), ['dl:2']);
  assert.deepEqual([...pruned], ['dl:2']);
  const dlPlan = resolveLibraryBatchDeletePlan({
    tab: 'downloaded',
    visibleItems: byAlbum,
    totalItems: downloaded,
    selectedKeys: new Set(['dl:1', 'dl:2']),
    isFiltered: true
  });
  assert.equal(dlPlan.mode, 'delete-selected');
  assert.deepEqual(dlPlan.targets.map((t) => t.key), ['dl:2']);

  assert.equal(
    resolveLibraryBatchDeletePlan({
      tab: 'cached',
      visibleItems: [cachedNoSize[0]],
      totalItems: cachedNoSize,
      selectedKeys: new Set(['cache:1']),
      isFiltered: true
    }).mode,
    'blocked-partial-cache'
  );
  assert.equal(
    resolveLibraryBatchDeletePlan({
      tab: 'cached',
      visibleItems: cachedNoSize,
      totalItems: cachedNoSize,
      selectedKeys: new Set(['cache:1', 'cache:2']),
      isFiltered: false
    }).mode,
    'clear-all-cache'
  );
  assert.equal(canClearAllAudioCache({ isFiltered: true, audioCacheBytes: 1024 }), false);
  assert.equal(canClearAllAudioCache({ isFiltered: false, audioCacheBytes: 1024 }), true);
});


test('只预备下一首已核验的音频，命中后直接起播，弱网与省流量模式不争抢带宽', async () => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const pc = new PlaybackSourceCoordinator();
  assert.equal(pc.canPrepareNext({ effectiveType: '4g' }), true);
  assert.equal(pc.canPrepareNext({ effectiveType: '3g' }), false);
  assert.equal(pc.canPrepareNext({ saveData: true }), false);
  assert.equal(pc.canPrepareNext({ rtt: 500 }), false);
  const calls = [];
  const controller = new AbortController();
  const options = {
    cacheKey: 'song2|high', expectedDurationMs: 240000, signal: controller.signal,
    valid: () => true, preserveSourceOrder: false,
    officialProvider: { key: 'official', resolve: async () => {
      calls.push('trial');
      return { url: 'https://example.org/preview', source: 'official', time: 52000 };
    } },
    fallbackProviders: [{ key: 'migu', resolve: async () => {
      calls.push('full');
      return { url: 'https://example.org/full.mp3', source: 'migu' };
    } }],
    probe: async url => { calls.push('probe'); return url.endsWith('full.mp3'); }
  };
  await pc.prepareNext(options);
  assert.deepEqual(calls, ['trial', 'full', 'probe']);
  assert.equal(pc.getCachedVerifiedUrl('song2|other'), null);
  const result = await pc.playWithVerificationAndFallback({
    ...options, externalSignal: controller.signal,
    startPlayer: async candidate => calls.push(candidate.url), stopPlayer() {}
  });
  assert.equal(result.outcome, 'playing');
  assert.equal(result.fromCache, true);
  assert.deepEqual(calls, ['trial', 'full', 'probe', 'https://example.org/full.mp3']);
});

test('切换队列、暂停或校验失败后，旧预加载不能覆盖新结果', async () => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  for (const reason of ['queue', 'abort', 'invalid']) {
    const pc = new PlaybackSourceCoordinator();
    const controller = new AbortController();
    let current = true;
    await pc.prepareNext({
      signal: controller.signal, cacheKey: 'id', valid: () => current,
      expectedDurationMs: 260000, officialProvider: null, preserveSourceOrder: true,
      fallbackProviders: [{ key: 'a', resolve: async () => ({ url: 'https://example.org/a', source: 'a' }) }],
      probe: async () => {
        if (reason === 'queue') current = false;
        if (reason === 'abort') controller.abort();
        return reason !== 'invalid';
      }
    });
    assert.equal(pc.getCachedVerifiedUrl('id'), null);
  }
});

test('切歌和换源立即卸载仍在等待网络的音频，迟到的取消不会影响新地址', async () => {
  const source = await readFile(new URL('../src/renderer/services/preloadService.ts', import.meta.url), 'utf8');
  const script = stripTypeScriptTypes(source.slice(source.indexOf('class PreloadService'), source.indexOf('export const preloadService')));
  const sounds = [];
  class Audio {
    constructor(options) { this.options = options; this.unloaded = 0; sounds.push(this); }
    unload() { this.unloaded++; }
    duration() { return 180; }
  }
  const service = new Function('Howl', 'isAndroid', 'window', 'prepareDesktopAudio',
    script + '\nreturn new PreloadService();')(Audio, () => false, {}, () => {});
  const track = { id: 78, name: 'test', dt: 180000, playMusicUrl: 'https://example.org/old' };
  const pending = service.load(track);
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  const next = service.load({ ...track, playMusicUrl: 'https://example.org/new' });
  await rejected;
  assert.equal(sounds[0].unloaded, 1);
  service.cancel(track.id, track.playMusicUrl);
  sounds[0].options.onload();
  sounds[1].options.onload();
  assert.equal(await next, sounds[1]);
  assert.equal(sounds[1].unloaded, 0);
  const last = service.load({ ...track, id: 79 });
  const cleared = assert.rejects(last, { name: 'AbortError' });
  service.clearAll();
  await cleared;
  assert.deepEqual(sounds.map(s => s.unloaded), [1, 1, 1]);
});

test('只有复用远程地址才缩短等待，卡住后重新解析并从原进度播放', async () => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const pc = new PlaybackSourceCoordinator();
  const cacheKey = 'song';
  pc.setCachedVerifiedUrl(cacheKey, { url: 'https://example.org/old', source: 'migu' });
  const calls = [];
  const result = await pc.playWithVerificationAndFallback({
    cacheKey, initialPositionSec: 56, probeUrl: async () => true,
    startPlayer: async (candidate, position, signal, reused) => {
      calls.push([candidate.url, position, !!reused]);
      if (reused) throw new DOMException('stalled', 'AbortError');
    },
    fallbackProviders: [{ key: 'migu', resolve: async ({ forceRefresh }) =>
      forceRefresh ? { url: 'https://example.org/fresh', source: 'migu' } : null }]
  });
  assert.equal(result.outcome, 'playing');
  assert.deepEqual(calls, [['https://example.org/old', 56, true], ['https://example.org/fresh', 56, false]]);
});

test('自动选源保留一路慢请求，另一路轮换后马上起播，诊断不记录链接和歌曲', async t => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const pc = new PlaybackSourceCoordinator();
  const events = [];
  const slow = key => ({ key, resolve: ({ signal }) => new Promise(resolve => {
    events.push(key);
    signal.addEventListener('abort', () => { events.push('stop-' + key); resolve(null); });
  }) });
  const job = pc.playWithVerificationAndFallback({
    cacheKey: 'private-song', budgetMs: 10000, expectedDurationMs: 200000,
    officialProvider: { ...slow('one'), isOfficial: true },
    fallbackProviders: [slow('two'), { key: 'three', resolve: async () => {
      events.push('three');
      return { url: 'https://example.org/song.mp3?token=secret' };
    } }],
    probeUrl: async () => true,
    onPhase: phase => events.push(phase),
    startPlayer: async () => events.push('play')
  });
  await setImmediate();
  t.mock.timers.tick(2499);
  assert.deepEqual(events, ['resolving', 'one', 'two']);
  t.mock.timers.tick(1);
  await setImmediate();
  const result = await job;
  assert.equal(result.outcome, 'playing');
  assert.equal(result.maxObservedConcurrency, 2);
  assert.deepEqual(events.slice(3), ['stop-one', 'switching', 'three', 'starting', 'play', 'stop-two']);
  assert.deepEqual(pc.recentTimings(), [{ outcome: 'playing', firstStartMs: 2500,
    elapsedMs: 2500, rotations: 1, retry: false, fromCache: false }]);
});

test('手动选源不提前轮换，取消时停止两路并清理计时器', async t => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const pc = new PlaybackSourceCoordinator();
  const controller = new AbortController();
  const calls = [];
  const job = pc.playWithVerificationAndFallback({
    cacheKey: 'manual', preserveSourceOrder: true, externalSignal: controller.signal,
    fallbackProviders: ['a', 'b', 'c'].map(key => ({ key, resolve: ({ signal }) =>
      new Promise(resolve => {
        calls.push(key);
        signal.addEventListener('abort', () => resolve(null));
      }) })),
    probeUrl: async () => true, startPlayer: async () => assert.fail('cancelled')
  });
  await setImmediate();
  t.mock.timers.tick(5000);
  controller.abort();
  await setImmediate();
  assert.equal((await job).outcome, 'cancelled');
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(pc.recentTimings()[0].rotations, 0);
});

test('只有新校验的预加载链接可替代过期队列项，显式刷新与过期缓存不复用', async () => {
  const { PlaybackSourceCoordinator, VERIFIED_PLAYBACK_URL_TTL_MS } =
    await import('../src/renderer/services/playbackSourceCoordinator.ts');
  let now = 50000;
  const pc = new PlaybackSourceCoordinator({ nowFn: () => now });
  await pc.prepareNext({
    cacheKey: 'test', expectedDurationMs: 210000, signal: new AbortController().signal,
    valid: () => true, preserveSourceOrder: false, officialProvider: null,
    fallbackProviders: [{ key: 'a', resolve: async () => ({ url: 'https://example.org/a.mp3' }) }],
    probe: async () => true
  });
  assert.equal(pc.hasNewerPreparation('test', 49000), true);
  assert.equal(pc.hasNewerPreparation('test', 1), false);
  assert.equal(pc.hasNewerPreparation('test', now), false);
  now += VERIFIED_PLAYBACK_URL_TTL_MS;
  assert.equal(pc.hasNewerPreparation('test', 49000), false);
});

test('手机探测超时只接受同一实例持续前进且时长匹配的播放', async t => {
  const { confirmLiveAudio } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sound = {};
  for (const [after, ok] of [[{ sound, position: 1.6 }, true], [{ sound, position: 1 }, false],
    [{ sound: {}, position: 1.6 }, false], [{ sound, position: 1.6, duration: 52 }, false]]) {
    let current = { sound, duration: 260, position: 1 };
    const result = confirmLiveAudio(260000, () => current, 650);
    current = { ...current, ...after };
    t.mock.timers.tick(650);
    assert.equal(await result, ok);
  }
});

test('启动配置临时占用后可恢复，持续失败有上限且不覆盖新设置', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warning = t.mock.method(console, 'warn', () => {});
  for (const mode of ['recover', 'changed', 'locked', 'other']) {
    let calls = 0;
    let saved;
    saveOptionalPreference(() => {
      if (saved) return;
      calls++;
      if (mode === 'other') throw Object.assign(new Error(), { code: 'ENOSPC' });
      if (mode === 'locked' || calls === 1) throw Object.assign(new Error(), { code: 'EPERM', syscall: 'rename' });
      saved = 'default';
    });
    if (mode === 'changed') saved = 'user';
    t.mock.timers.tick(150);
    t.mock.timers.tick(600);
    t.mock.timers.tick(6000);
    assert.equal(calls, { recover: 2, changed: 1, locked: 3, other: 1 }[mode]);
    assert.equal(saved, { recover: 'default', changed: 'user' }[mode]);
  }
  assert.equal(warning.mock.callCount(), 2);
});

test('短暂联网后继续等待，网络稳定后只恢复一次，暂停和切歌取消等待', async () => {
  const { waitForPlaybackNetwork } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    let update, removed = 0;
    const result = waitForPlaybackNetwork(fn => {
      update = fn;
      return () => removed++;
    }, controller.signal, 12);
    update(true);
    update(false);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(removed, 0);
    update(true);
    if (cancel) controller.abort();
    assert.equal(await result, !cancel);
    assert.equal(removed, 1);
  }
});

test('断网不清缓存，恢复网络后卡住才原位重试，正常缓冲、手动暂停和切歌都不重播', async () => {
  const { watchRemotePlayback } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const previousWindow = globalThis.window;
  try {
    globalThis.window = new EventTarget();
    for (const scenario of ['stalled', 'continued', 'cancel', 'pause', 'weak']) {
      let online = scenario === 'weak';
      const audio = Object.assign(new EventTarget(), { currentTime: 196, paused: false, readyState: 1 });
      const attempts = [];
      const stop = watchRemotePlayback(audio, () => online, pos => attempts.push(pos), 10, 10);
      audio.dispatchEvent(new Event('waiting'));
      await new Promise(resolve => setTimeout(resolve, 18));
      if (!online) assert.deepEqual(attempts, []);
      online = true;
      window.dispatchEvent(new Event('online'));
      if (scenario === 'continued') audio.currentTime += 1;
      if (scenario === 'cancel') stop();
      if (scenario === 'pause') audio.paused = true;
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(attempts, ['weak', 'stalled'].includes(scenario) ? [196] : []);
      stop();
    }
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('播放版本差异提示严格在真实在线时长差>10秒时显示，排除本地/播客/B站/过期或无效时长且不修改原song.dt', () => {
  const baseTrack = {
    id: 108134,
    source: 'netease',
    dt: 229500,
    playLoading: false,
    playMusicUrl: 'https://kw-er.kuwo.cn/track.mp3',
    playbackMeta: { sourceCategory: 'unblock' }
  };
  const check = (override = {}) =>
    resolvePlaybackVersionDiffHint({
      displayedTrack: baseTrack,
      activeAudioTrackId: 108134,
      activeAudioTrackSource: 'netease',
      isLoaded: true,
      isCurrentSound: true,
      measuredDurationSec: 209.084,
      ...override
    });

  // Real R17 diffs: 学不会 (20.416s) and Santa Tell Me (10.265s) -> visible, original dt intact
  const xue = check();
  assert.equal(xue.visible, true);
  assert.equal(xue.message, PLAYBACK_VERSION_DIFF_HINT_TEXT);
  assert.equal(baseTrack.dt, 229500);
  const santa = check({
    displayedTrack: { ...baseTrack, id: 29753938, dt: 204093 },
    activeAudioTrackId: 29753938,
    measuredDurationSec: 193.828
  });
  assert.equal(santa.visible, true);

  // Strict 10s boundary
  assert.equal(check({ measuredDurationSec: 219.5 }).visible, false); // exact 10.0s diff
  assert.equal(check({ measuredDurationSec: 239.5 }).visible, false); // exact +10.0s diff
  assert.equal(check({ measuredDurationSec: 219.4 }).visible, true); // 10.1s diff

  // Stale callback / track switch / source mismatch / unloaded / playLoading
  assert.equal(check({ activeAudioTrackId: 999999 }).visible, false);
  assert.equal(check({ activeAudioTrackSource: 'joox' }).visible, false);
  assert.equal(check({ isLoaded: false }).visible, false);
  assert.equal(check({ isCurrentSound: false }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, playLoading: true } }).visible, false);

  // Invalid durations
  for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(check({ measuredDurationSec: bad }).visible, false);
  }
  assert.equal(check({ displayedTrack: { ...baseTrack, dt: 0 } }).visible, false);

  // Excluded non-network / podcast / bilibili / local / downloaded tracks
  assert.equal(check({ displayedTrack: { ...baseTrack, isPodcast: true } }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, source: 'bilibili' }, activeAudioTrackSource: 'bilibili' }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, bvid: 'BV1xx411c7mD' } }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, id: 'BV1xx411c7mD' }, activeAudioTrackId: 'BV1xx411c7mD' }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, source: 'local' }, activeAudioTrackSource: 'local' }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, id: 'local_1' }, activeAudioTrackId: 'local_1' }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, playbackMeta: { sourceCategory: 'local' } } }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, playbackMeta: { sourceCategory: 'downloaded' } } }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, playMusicUrl: 'file:///a.mp3' } }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, playMusicUrl: '/local-file?path=a.mp3' } }).visible, false);
  assert.equal(check({ displayedTrack: { ...baseTrack, playMusicUrl: '' } }).visible, false);

  // Cached online track with local proxy URL still shows hint when real duration differs >10s
  assert.equal(
    check({
      displayedTrack: {
        ...baseTrack,
        playMusicUrl: '/local-file?cache=1',
        playbackMeta: { sourceCategory: 'cache' }
      }
    }).visible,
    true
  );
});

test('终态播放失败分类仅凭确切证据区分试听/权限/无源/超时，不凭空URL猜测VIP或版权', () => {
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: 'https://m8.music.126.net/full.mp3', time: 220000 }] }, 220000),
    null
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: null, freeTrialInfo: { start: 0, end: 30 } }] }, 229328),
    'official-trial'
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: 'https://m8.music.126.net/p.mp3', time: 30000 }] }, 229328),
    'official-trial'
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: null, freeTrialPrivilege: { cannotListenReason: 1 } }] }, 229328),
    'account-restricted'
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: null, code: -110 }] }, 229328),
    'account-restricted'
  );
  // cannotListenReason: 0 / negative / string and bare fee=1+payed=0 must NOT claim account-restricted
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: null, freeTrialPrivilege: { cannotListenReason: 0 } }] }, 229328),
    null
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: null, freeTrialPrivilege: { cannotListenReason: -1 } }] }, 229328),
    null
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: null, fee: 1, payed: 0 }] }, 229328),
    null
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ url: null, fee: 4, payed: 0 }] }, 229328),
    null
  );
  // 301/401 -> login-expired; 403 -> official-unavailable
  assert.equal(
    classifyOfficialUrlResponse({ code: 301, data: [{ url: null }] }, 229328),
    'login-expired'
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 401, data: [{ url: null }] }, 229328),
    'login-expired'
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 403, data: [{ url: null }] }, 229328),
    'official-unavailable'
  );
  assert.equal(
    classifyOfficialUrlResponse({ code: 200, data: [{ code: 403, url: null }] }, 229328),
    'official-unavailable'
  );
  // Empty URL without explicit trial/permission evidence must stay generic null
  assert.equal(classifyOfficialUrlResponse({ code: 200, data: [{ url: null }] }, 229328), null);
  assert.equal(classifyOfficialUrlResponse({ code: 404, data: [] }, 229328), null);
  assert.equal(classifyOfficialResolveError({ response: { status: 403 } }), 'official-unavailable');
  assert.equal(classifyOfficialResolveError({ response: { data: { code: 403 } } }), 'official-unavailable');
  assert.equal(classifyOfficialResolveError({ response: { status: 401 } }), 'login-expired');
  assert.equal(classifyOfficialResolveError({ response: { data: { code: 301 } } }), 'login-expired');
  assert.equal(classifyOfficialResolveError({ response: { status: 500 } }), null);

  assert.equal(
    resolveTerminalPlaybackFailure({ outcome: 'no-source', officialEvidence: 'official-trial' }).message,
    OFFICIAL_TRIAL_ONLY_MESSAGE
  );
  assert.equal(
    resolveTerminalPlaybackFailure({ outcome: 'no-source', officialEvidence: 'account-restricted' }).message,
    ACCOUNT_PERMISSION_RESTRICTED_MESSAGE
  );
  assert.equal(
    resolveTerminalPlaybackFailure({ outcome: 'no-source', officialEvidence: 'login-expired' }).message,
    LOGIN_EXPIRED_MESSAGE
  );
  assert.equal(
    resolveTerminalPlaybackFailure({ outcome: 'no-source', officialEvidence: 'official-unavailable' }).message,
    OFFICIAL_UNAVAILABLE_MESSAGE
  );
  assert.equal(
    resolveTerminalPlaybackFailure({ outcome: 'no-source', officialEvidence: null }).message,
    '这首歌暂无可用音源'
  );
  assert.equal(
    resolveTerminalPlaybackFailure({ outcome: 'timeout', officialEvidence: 'official-trial' }).status,
    'timeout'
  );
  assert.equal(
    resolveTerminalPlaybackFailure({
      outcome: 'no-source',
      officialEvidence: 'official-trial',
      translate: (k) => (k === 'player.playbackFailure.officialTrial' ? 'Preview only' : k)
    }).message,
    'Preview only'
  );
  assert.equal(
    resolveTerminalPlaybackFailure({
      outcome: 'no-source',
      officialEvidence: 'login-expired',
      translate: (k) => (k === 'player.playbackFailure.loginExpired' ? 'Session expired' : k)
    }).message,
    'Session expired'
  );
  assert.equal(
    resolveTerminalPlaybackFailure({
      outcome: 'no-source',
      officialEvidence: 'official-unavailable',
      translate: (k) => (k === 'player.playbackFailure.officialUnavailable' ? 'Official down' : k)
    }).message,
    'Official down'
  );
});

test('顺序播放下第二首仅串行预取官方URL且命中缓存，跳过备用源、插件、qq-bound、试听和取消场景', async () => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  // 1) PlaybackSourceCoordinator.prepareNext({ officialOnly: true }) happy path + cache reuse
  {
    const pc = new PlaybackSourceCoordinator();
    const controller = new AbortController();
    const calls = [];
    const options = {
      cacheKey: '1003|higher|migu|multi|u00000001',
      expectedDurationMs: 210000,
      signal: controller.signal,
      valid: () => true,
      preserveSourceOrder: false,
      officialOnly: true,
      officialProvider: {
        key: 'official',
        resolve: async () => {
          calls.push('official-C');
          return { url: 'https://m8.music.126.net/full-c.mp3', source: 'official', time: 210000 };
        }
      },
      fallbackProviders: [
        {
          key: 'migu',
          resolve: async () => {
            calls.push('FALLBACK_MUST_NOT_RUN');
            return { url: 'https://cdn.example.net/migu.mp3', source: 'migu' };
          }
        }
      ],
      probe: async (url) => {
        calls.push(`probe:${url}`);
        return url.endsWith('full-c.mp3');
      }
    };
    const res = await pc.prepareNext(options);
    assert.equal(res?.url, 'https://m8.music.126.net/full-c.mp3');
    assert.deepEqual(calls, ['official-C', 'probe:https://m8.music.126.net/full-c.mp3']);

    // Playing C afterwards reuses verifiedCache with zero resolve/probe calls
    const played = await pc.playWithVerificationAndFallback({
      ...options,
      officialOnly: undefined,
      externalSignal: controller.signal,
      startPlayer: async (c) => calls.push(`play:${c.url}`),
      stopPlayer() {}
    });
    assert.equal(played.outcome, 'playing');
    assert.equal(played.fromCache, true);
    assert.deepEqual(calls, [
      'official-C',
      'probe:https://m8.music.126.net/full-c.mp3',
      'play:https://m8.music.126.net/full-c.mp3'
    ]);
    // Account tag isolation
    assert.equal(pc.getCachedVerifiedUrl('1003|higher|migu|multi|u00000002'), null);
  }

  // 2) Trial preview / probe failure in officialOnly never touches fallback and never caches
  for (const scenario of ['trial', 'probe-fail']) {
    const pc = new PlaybackSourceCoordinator();
    const calls = [];
    const res = await pc.prepareNext({
      cacheKey: `c|${scenario}`,
      expectedDurationMs: 210000,
      signal: new AbortController().signal,
      valid: () => true,
      preserveSourceOrder: false,
      officialOnly: true,
      officialProvider: {
        key: 'official',
        resolve: async () => {
          calls.push('official');
          return scenario === 'trial'
            ? { url: 'https://m8.music.126.net/trial.mp3', source: 'official', time: 30000 }
            : { url: 'https://m8.music.126.net/bad.mp3', source: 'official', time: 210000 };
        }
      },
      fallbackProviders: [
        { key: 'migu', resolve: async () => { calls.push('fallback'); return { url: 'https://cdn.example.net/x.mp3', source: 'migu' }; } }
      ],
      probe: async () => {
        calls.push('probe');
        return false;
      }
    });
    assert.equal(res, null);
    assert.equal(pc.getCachedVerifiedUrl(`c|${scenario}`), null);
    assert.deepEqual(calls, scenario === 'trial' ? ['official'] : ['official', 'probe']);
  }

  // 3) Plugins and qq-bound skip speculative officialOnly prefetch completely
  for (const forbiddenKey of ['custom', 'lxMusic', 'qq-bound']) {
    const pc = new PlaybackSourceCoordinator();
    let touched = 0;
    const res = await pc.prepareNext({
      cacheKey: `skip|${forbiddenKey}`,
      expectedDurationMs: 210000,
      signal: new AbortController().signal,
      valid: () => true,
      preserveSourceOrder: false,
      officialOnly: true,
      officialProvider: { key: 'official', resolve: async () => { touched++; return null; } },
      fallbackProviders: [{ key: forbiddenKey, resolve: async () => { touched++; return null; } }],
      probe: async () => { touched++; return true; }
    });
    assert.equal(res, null);
    assert.equal(touched, 0);
  }

  // 4) Abort / saveData / slow-network / queue invalidation skip second-track cache write
  {
    const pc = new PlaybackSourceCoordinator();
    assert.equal(pc.canPrepareNext({ saveData: true }), false);
    assert.equal(pc.canPrepareNext({ effectiveType: '3g' }), false);
    const controller = new AbortController();
    let validNow = true;
    const r1 = await pc.prepareNext({
      cacheKey: 'c|abort',
      expectedDurationMs: 210000,
      signal: controller.signal,
      valid: () => validNow,
      preserveSourceOrder: false,
      officialOnly: true,
      officialProvider: {
        key: 'official',
        resolve: async () => ({ url: 'https://m8.music.126.net/full-c.mp3', source: 'official', time: 210000 })
      },
      fallbackProviders: [],
      probe: async () => {
        controller.abort();
        validNow = false;
        return true;
      }
    });
    assert.equal(r1, null);
    assert.equal(pc.getCachedVerifiedUrl('c|abort'), null);
  }

  // 5) Real playlist.ts preloadNextSongs enforces A -> B -> C serial order & all skip guards
  const playlistSrc = await readFile(new URL('../src/renderer/store/modules/playlist.ts', import.meta.url), 'utf8');
  const startIdx = playlistSrc.indexOf('const preloadNextSongs =');
  const endIdx = playlistSrc.indexOf('/**\n     * 应用随机播放', startIdx) >= 0
    ? playlistSrc.indexOf('/**\n     * 应用随机播放', startIdx)
    : playlistSrc.indexOf('const shufflePlayList =', startIdx);
  const fnCode = stripTypeScriptTypes(playlistSrc.slice(startIdx, endIdx));

  const runPlaylistCase = async (items, opts = {}) => {
    const playList = { value: items };
    const playMode = { value: opts.mode ?? 0 };
    const calls = [];
    const core = {
      playMusic: { id: items[0]?.id },
      prepareNextSong: async (song, stillValid, extra) => {
        calls.push({ id: song.id, urlOnly: Boolean(extra?.urlOnly) });
        if (opts.mutateOnFirst && calls.length === 1) {
          assert.equal(stillValid(), true);
          playList.value = [...items];
          assert.equal(stillValid(), false);
        } else {
          assert.equal(stillValid(), true);
        }
        return opts.firstOk ?? true;
      }
    };
    const preloadNextSongs = new Function(
      'playList', 'playMode', 'usePlayerCoreStore',
      `${fnCode}\nreturn preloadNextSongs;`
    )(playList, playMode, () => core);
    await preloadNextSongs(0);
    return calls;
  };

  const trackA = { id: 1001, source: 'netease' };
  const trackB = { id: 1002, source: 'netease' };
  const trackC = { id: 1003, source: 'netease' };

  assert.deepEqual(await runPlaylistCase([trackA, trackB, trackC]), [
    { id: 1002, urlOnly: false },
    { id: 1003, urlOnly: true }
  ]);
  assert.deepEqual(await runPlaylistCase([trackA, trackB, trackC], { firstOk: false }), [
    { id: 1002, urlOnly: false }
  ]);
  assert.deepEqual(await runPlaylistCase([trackA, trackB, trackC], { mode: 1 }), [
    { id: 1002, urlOnly: false }
  ]);
  assert.deepEqual(await runPlaylistCase([trackA, trackB, trackC], { mode: 2 }), [
    { id: 1002, urlOnly: false }
  ]);
  assert.deepEqual(await runPlaylistCase([trackA, trackB, trackC], { mutateOnFirst: true }), [
    { id: 1002, urlOnly: false }
  ]);
  for (const skipC of [
    trackA,
    trackB,
    { id: 1003, source: 'netease', isPodcast: true },
    { id: 1003, source: 'netease', playMusicUrl: 'https://cdn.example.net/pre.mp3' },
    { id: 1003, source: 'external' },
    { id: 1003, externalProvider: 'qq' },
    { id: 1003, externalId: 'qq_abc' },
    { id: 'ext_migu_1003', source: 'external' },
    { id: 'local_1', source: 'local' },
    { id: 'BV1xx411c7mD', source: 'bilibili' }
  ]) {
    assert.deepEqual(await runPlaylistCase([trackA, trackB, skipC]), [
      { id: 1002, urlOnly: false }
    ]);
  }
});

test('PlaybackSourceCoordinator 按来源与音质隔离缓存，禁止缓存 qq-bound 且代次变更拦截晚到写入', async () => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const pc = new PlaybackSourceCoordinator();

  // 1) Valid reuse + source/quality isolation + invalidateSongCache prefix safety
  const ncmKey = '12345|netease|higher|pyncmd,migu|multi|g0|qu0';
  const extKey = '12345|external|higher|pyncmd,migu|multi|g0|qu0';
  const hqKey = '12345|netease|lossless|pyncmd,migu|multi|g0|qu0';
  const neighborKey = '123450|netease|higher|pyncmd,migu|multi|g0|qu0';

  pc.setCachedVerifiedUrl(ncmKey, { url: 'https://m7.music.126.net/ncm.mp3', source: 'official' });
  pc.setCachedVerifiedUrl(extKey, { url: 'https://cdn.example.net/ext.mp3', source: 'migu' });
  pc.setCachedVerifiedUrl(hqKey, { url: 'https://m7.music.126.net/hq.flac', source: 'official' });
  pc.setCachedVerifiedUrl(neighborKey, { url: 'https://m7.music.126.net/neighbor.mp3', source: 'official' });

  assert.equal(pc.getCachedVerifiedUrl(ncmKey)?.url, 'https://m7.music.126.net/ncm.mp3');
  assert.equal(pc.getCachedVerifiedUrl(extKey)?.url, 'https://cdn.example.net/ext.mp3');
  assert.equal(pc.getCachedVerifiedUrl(hqKey)?.url, 'https://m7.music.126.net/hq.flac');

  pc.invalidateSongCache('12345');
  assert.equal(pc.getCachedVerifiedUrl(ncmKey), null);
  assert.equal(pc.getCachedVerifiedUrl(extKey), null);
  assert.equal(pc.getCachedVerifiedUrl(hqKey), null);
  assert.equal(pc.getCachedVerifiedUrl(neighborKey)?.url, 'https://m7.music.126.net/neighbor.mp3');

  // 2) qq-bound winners must NEVER enter verifiedCache (via setter or playWithVerificationAndFallback)
  const qqKey = '77777|netease|higher|migu|multi|g0|qb1';
  for (const field of ['source', 'strategy', 'platform']) {
    pc.setCachedVerifiedUrl(qqKey, { url: 'https://cdn.example.net/qq.mp3', [field]: 'qq-bound' });
    assert.equal(pc.getCachedVerifiedUrl(qqKey), null);
  }
  const qqPlay = await pc.playWithVerificationAndFallback({
    cacheKey: qqKey,
    expectedDurationMs: 200000,
    officialProvider: null,
    fallbackProviders: [
      {
        key: 'qq-bound',
        resolve: async () => ({
          url: 'https://cdn.example.net/qq-win.mp3',
          source: 'qq-bound',
          strategy: 'qq-bound',
          platform: 'qq-bound'
        })
      }
    ],
    preserveSourceOrder: true,
    probeUrl: async () => true,
    startPlayer: async () => {},
    stopPlayer() {}
  });
  assert.equal(qqPlay.outcome, 'playing');
  assert.equal(pc.getCachedVerifiedUrl(qqKey), null);

  // 3) Late write from in-flight prepareNext / playAttempt after bumpQqBindingContext, bumpAuthContext, or clearAllCache is blocked
  for (const trigger of ['qq', 'auth', 'clear']) {
    const c = new PlaybackSourceCoordinator();
    const key = `88888|netease|higher|migu|multi|g0|qu0`;
    const bump = () => {
      if (trigger === 'qq') return c.bumpQqBindingContext();
      if (trigger === 'auth') return c.bumpAuthContext();
      c.clearAllCache();
    };
    const prep = await c.prepareNext({
      cacheKey: key,
      expectedDurationMs: 200000,
      officialProvider: {
        key: 'official',
        resolve: async () => ({ url: 'https://m7.music.126.net/late.mp3', source: 'official', time: 200000 })
      },
      fallbackProviders: [],
      preserveSourceOrder: true,
      officialOnly: true,
      signal: new AbortController().signal,
      valid: () => true,
      probe: async () => {
        bump();
        return true;
      }
    });
    assert.equal(prep, null);
    assert.equal(c.getCachedVerifiedUrl(key), null);

    const epochBeforePlay = c.getCacheEpoch();
    const playRes = await c.playWithVerificationAndFallback({
      cacheKey: key,
      expectedDurationMs: 200000,
      officialProvider: {
        key: 'official',
        resolve: async () => ({ url: 'https://m7.music.126.net/late-play.mp3', source: 'official', time: 200000 })
      },
      fallbackProviders: [],
      preserveSourceOrder: true,
      probeUrl: async () => {
        bump();
        return true;
      },
      startPlayer: async () => {},
      stopPlayer() {}
    });
    assert.equal(playRes.outcome, 'playing');
    assert.ok(c.getCacheEpoch() > epochBeforePlay);
    assert.equal(c.getCachedVerifiedUrl(key), null);
  }
});

test('R26 相邻预取交接同步淘汰过时准备实例，命中保留收益且不误伤同曲/新请求/A->B->A', () => {
  // 1. 预取未命中时必须在同一同步 tick 立即调用 audioCancelPreparedStart
  {
    const trace = [];
    const accepted = resolvePreparedAdjacentHandoff({
      targetSongId: '34880061',
      tryPrepared: () => {
        trace.push('try:miss');
        return false;
      },
      cancelPreparedStart: (target) => {
        trace.push(`cancel:${target}`);
      },
      isStillCurrent: () => true
    });
    assert.equal(accepted, false);
    assert.deepEqual(trace, ['try:miss', 'cancel:34880061']);
  }

  // 2. 预取命中时绝不调用 audioCancelPreparedStart，完整保留无缝切换收益
  {
    const trace = [];
    const accepted = resolvePreparedAdjacentHandoff({
      targetSongId: '2729390570',
      tryPrepared: () => {
        trace.push('try:hit');
        return true;
      },
      cancelPreparedStart: (target) => {
        trace.push(`cancel:${target}`);
      },
      isStillCurrent: () => true
    });
    assert.equal(accepted, true);
    assert.deepEqual(trace, ['try:hit']);
  }

  // 3. 已过期/被取消请求在未命中时不得误伤较新请求
  {
    const trace = [];
    const accepted = resolvePreparedAdjacentHandoff({
      targetSongId: 'old',
      tryPrepared: () => {
        trace.push('try:stale');
        return false;
      },
      cancelPreparedStart: (target) => {
        trace.push(`cancel:${target}`);
      },
      isStillCurrent: () => false
    });
    assert.equal(accepted, false);
    assert.deepEqual(trace, ['try:stale']);
  }

  // 4. 快速 A->B->A：原生已切到 B 但 JS 尚未收到 native-track-changed 时，不能误判为同曲暂停
  assert.equal(
    isNativeActiveTrackDifferent(JSON.stringify({ hasActiveTrack: true, songId: 'B' }), 'A'),
    true
  );
  // 正常同曲暂停/继续、原生无活动曲目或非法 JSON 时均保持原同曲判定
  assert.equal(
    isNativeActiveTrackDifferent(JSON.stringify({ hasActiveTrack: true, songId: 'A' }), 'A'),
    false
  );
  assert.equal(
    isNativeActiveTrackDifferent(JSON.stringify({ hasActiveTrack: false, songId: 'B' }), 'A'),
    false
  );
  assert.equal(isNativeActiveTrackDifferent('{invalid', 'A'), false);
  assert.equal(isNativeActiveTrackDifferent(undefined, 'A'), false);

  // 5. canReuseQueuedNext 仅对匹配的相邻普通曲目放行
  assert.equal(
    canReuseQueuedNext(
      [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
      0,
      { id: 'A' },
      1,
      { id: 'B' }
    ),
    true
  );
  assert.equal(
    canReuseQueuedNext(
      [{ id: 'A' }, { id: 'B' }, { id: 'C' }],
      0,
      { id: 'A' },
      2,
      { id: 'C' }
    ),
    false
  );
});

function createMemoryStorage(overrides = {}) {
  const data = new Map();
  return {
    data,
    getItem(key) {
      if (overrides.getItem) return overrides.getItem(key, data);
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, val) {
      if (overrides.setItem) return overrides.setItem(key, val, data);
      data.set(key, String(val));
    },
    removeItem(key) {
      if (overrides.removeItem) return overrides.removeItem(key, data);
      data.delete(key);
    }
  };
}

test('R28 逐曲来源偏好持久化重载后仅提升自动备用顺位，保留官方首位与双路并发且不存敏感数据', async () => {
  const storage = createMemoryStorage();
  let now = 1_700_000_000_000;
  const track = {
    id: 3467083068,
    source: 'netease',
    name: '秘密测试歌名_绝不落盘',
    ar: [{ name: '测试歌手' }],
    al: { id: 998877 },
    dt: 229328
  };
  const identity = buildTrackPreferenceIdentity(track);
  assert.ok(identity);

  // 白名单与映射校验（#verified、qq/joox->gdmusic、拒绝 official/custom/lxMusic/qq-bound/local/cache）
  assert.equal(normalizeTrackFallbackProviderKey('migu#verified'), 'migu');
  assert.equal(normalizeTrackFallbackProviderKey('qq'), 'gdmusic');
  assert.equal(normalizeTrackFallbackProviderKey('joox'), 'gdmusic');
  assert.equal(normalizeTrackFallbackProviderKey('official'), null);
  assert.equal(normalizeTrackFallbackProviderKey('custom'), null);
  assert.equal(normalizeTrackFallbackProviderKey('lxMusic'), null);
  assert.equal(normalizeTrackFallbackProviderKey('qq-bound'), null);
  assert.equal(normalizeTrackFallbackProviderKey('local'), null);
  assert.equal(normalizeTrackFallbackProviderKey('cache'), null);
  assert.equal(
    resolveLearnableFallbackProviderKey({ providerKey: 'migu#verified', source: 'migu', platform: 'migu' }),
    'migu'
  );
  assert.equal(
    resolveLearnableFallbackProviderKey({ providerKey: 'migu', source: 'qq-bound', platform: 'qq-bound' }),
    null
  );
  assert.equal(
    resolveLearnableFallbackProviderKey({ providerKey: 'official', source: 'official', fromOfficial: true }),
    null
  );
  assert.equal(
    resolveLearnableFallbackProviderKey({ providerKey: 'migu', source: 'migu', freeTrialInfo: { start: 0, end: 30 } }),
    null
  );

  // 写入并序列化校验：零 URL、零明文歌名、零 Cookie/账号字段
  const store1 = new TrackSourcePreferenceStore({ storage, nowFn: () => now });
  assert.equal(store1.recordConfirmedSuccess(identity, 'migu#verified'), true);
  assert.equal(store1.recordConfirmedSuccess(identity, 'migu'), true);
  const rawJson = storage.getItem(TRACK_SOURCE_PREF_STORAGE_KEY);
  assert.ok(rawJson);
  assert.equal(/https?:\/\/|秘密测试歌名|测试歌手|cookie|token|qq-bound|MUSIC_U/i.test(rawJson), false);

  // 模拟重启/重载：新 Store 实例从同一 storage 读取，并由真实 coordinator 按偏好排序（原 URL 过期仍重新解析）
  const store2 = new TrackSourcePreferenceStore({ storage, nowFn: () => now });
  const preferred = store2.getPreferredProvider(identity);
  assert.equal(preferred, 'migu');

  const coordinator = new PlaybackSourceCoordinator({ nowFn: () => now });
  const callOrder = [];
  const makeProvider = (key, shouldReturnUrl = true) => ({
    key,
    resolve: async () => {
      callOrder.push(key);
      if (!shouldReturnUrl) return null;
      return { url: `https://${key}.example/fresh-re-resolved.mp3`, source: key, platform: key, time: 229328 };
    }
  });
  const res = await coordinator.playWithVerificationAndFallback({
    cacheKey: '3467083068|netease|higher|pyncmd,gdmusic,migu|multi|g0|qu0',
    expectedDurationMs: 229328,
    preferredFallbackKey: preferred,
    officialProvider: {
      key: 'official',
      isOfficial: true,
      resolve: async () => {
        callOrder.push('official');
        return null;
      }
    },
    fallbackProviders: [makeProvider('pyncmd', false), makeProvider('gdmusic', false), makeProvider('migu', true)],
    probeUrl: async () => true,
    startPlayer: async () => {}
  });
  assert.equal(res.outcome, 'playing');
  assert.equal(res.winnerProviderKey, 'migu');
  assert.equal(res.fromCache, false);
  assert.ok(res.maxObservedConcurrency <= 2);
  // 官方保留首位并发位，记忆的 migu 被提升为第一备用并发位，先于 pyncmd/gdmusic
  assert.equal(callOrder[0], 'official');
  assert.equal(callOrder[1], 'migu');
});

test('R28 记忆源故障自动降权遗忘并回退，用户取消不误降权；冷却/禁用/手动/异源/异版本严格隔离', async () => {
  const storage = createMemoryStorage();
  let now = 1_700_000_000_000;
  const store = new TrackSourcePreferenceStore({ storage, nowFn: () => now });
  const trackNetease = { id: 560780790, source: 'netease', name: 'Canon in D', ar: [{ name: 'A' }], al: { id: 1 }, dt: 245000 };
  const trackExternal = { id: 560780790, source: 'external', name: 'Canon in D', ar: [{ name: 'A' }], al: { id: 1 }, dt: 245000 };
  const trackAltVer = { id: 560780790, source: 'netease', name: 'Canon in D', ar: [{ name: 'A' }], al: { id: 2 }, dt: 195000 };
  const idN = buildTrackPreferenceIdentity(trackNetease);
  const idE = buildTrackPreferenceIdentity(trackExternal);
  const idV = buildTrackPreferenceIdentity(trackAltVer);
  assert.notEqual(idN, idE);
  assert.notEqual(idN, idV);

  store.recordConfirmedSuccess(idN, 'kuwo');
  assert.equal(store.getPreferredProvider(idN), 'kuwo');
  assert.equal(store.getPreferredProvider(idE), null);
  assert.equal(store.getPreferredProvider(idV), null);

  // 用户取消（AbortController.abort()）不得触发 onProviderFailure 或遗忘偏好
  {
    const coord = new PlaybackSourceCoordinator({ nowFn: () => now });
    const ac = new AbortController();
    let failedKeys = [];
    const p = coord.playWithVerificationAndFallback({
      cacheKey: 'k-cancel',
      expectedDurationMs: 245000,
      preferredFallbackKey: store.getPreferredProvider(idN),
      externalSignal: ac.signal,
      onProviderFailure: (k) => {
        failedKeys.push(k);
        store.recordPlaybackFailure(idN, k);
      },
      fallbackProviders: [
        {
          key: 'kuwo',
          resolve: ({ signal }) =>
            new Promise((resolve) => {
              signal.addEventListener('abort', () => resolve(null), { once: true });
            })
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    ac.abort();
    const res = await p;
    assert.equal(res.outcome, 'cancelled');
    assert.deepEqual(failedKeys, []);
    assert.equal(store.getPreferredProvider(idN), 'kuwo');
  }

  // 记忆源故障：降权遗忘并自动回退到下一个备用源
  {
    const coord = new PlaybackSourceCoordinator({ nowFn: () => now });
    const tried = [];
    const res = await coord.playWithVerificationAndFallback({
      cacheKey: 'k-failover',
      expectedDurationMs: 245000,
      preferredFallbackKey: store.getPreferredProvider(idN),
      onProviderFailure: (k) => store.recordPlaybackFailure(idN, k),
      fallbackProviders: [
        {
          key: 'migu',
          resolve: async () => {
            tried.push('migu');
            return { url: 'https://migu.example/ok.mp3', source: 'migu', platform: 'migu', time: 245000 };
          }
        },
        {
          key: 'kuwo',
          resolve: async () => {
            tried.push('kuwo');
            throw new Error('upstream network status code 502');
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(tried[0], 'kuwo');
    assert.equal(store.getPreferredProvider(idN), null);
  }

  // 冷却（gdstudio 3 连败）、手动保序（preserveSourceOrder=true）、禁用源（不在列表）
  {
    const coord = new PlaybackSourceCoordinator({ nowFn: () => now });
    // Trigger 3 gdstudio failures to enter 60s cooldown
    await coord.playWithVerificationAndFallback({
      cacheKey: 'k-cool-1',
      fallbackProviders: [
        { key: 'pyncmd', resolve: async () => { throw new Error('status code 503'); } },
        { key: 'gdmusic', resolve: async () => { throw new Error('status code 503'); } },
        { key: 'qq', resolve: async () => { throw new Error('status code 503'); } }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    const orderAfterCool = [];
    await coord.playWithVerificationAndFallback({
      cacheKey: 'k-cool-2',
      preferredFallbackKey: 'gdmusic',
      fallbackProviders: [
        { key: 'gdmusic', resolve: async () => { orderAfterCool.push('gdmusic'); return null; } },
        { key: 'migu', resolve: async () => { orderAfterCool.push('migu'); return null; } },
        { key: 'kuwo', resolve: async () => { orderAfterCool.push('kuwo'); return null; } }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    assert.equal(orderAfterCool[0], 'migu');
    assert.equal(orderAfterCool[1], 'kuwo');

    // 手动保序不得被记忆覆盖
    const manualOrder = [];
    await coord.playWithVerificationAndFallback({
      cacheKey: 'k-manual',
      preserveSourceOrder: true,
      preferredFallbackKey: 'kuwo',
      fallbackProviders: [
        { key: 'migu', resolve: async () => { manualOrder.push('migu'); return null; } },
        { key: 'kuwo', resolve: async () => { manualOrder.push('kuwo'); return null; } }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    assert.deepEqual(manualOrder, ['migu', 'kuwo']);

    // 禁用源（不在 fallbackProviders）绝不会新增请求
    const enabledOrder = [];
    await coord.playWithVerificationAndFallback({
      cacheKey: 'k-disabled',
      preferredFallbackKey: 'kugou',
      fallbackProviders: [
        { key: 'migu', resolve: async () => { enabledOrder.push('migu'); return null; } }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    assert.deepEqual(enabledOrder, ['migu']);
  }
});

test('R28 仅真实非试听且时长可信并持续推进的当前播放才学习来源；预加载/无推进/切歌/过期/试听/差异>10s 均不写入', async () => {
  const storage = createMemoryStorage();
  const store = new TrackSourcePreferenceStore({ storage });
  const track = { id: 1973665667, source: 'netease', name: 'Sample', dt: 200000 };
  const identity = buildTrackPreferenceIdentity(track);

  const runLearner = (samples, overrides = {}) => {
    const queue = [];
    let idx = 0;
    const handle = createTrackSourceLearner(store, {
      identity,
      providerKey: 'migu',
      targetTrackId: track.id,
      targetTrackSource: track.source,
      expectedDurationMs: track.dt,
      startUrl: 'https://migu.example/song.mp3',
      isStillCurrent: overrides.isStillCurrent ?? (() => true),
      hasPlayIntent: overrides.hasPlayIntent ?? (() => true),
      sample: () => samples[Math.min(idx++, samples.length - 1)] ?? null,
      setTimer: (fn) => {
        queue.push(fn);
        return queue.length;
      },
      clearTimer: () => {}
    });
    if (overrides.disposeBeforeTick) handle.dispose();
    while (queue.length > 0) queue.shift()();
    return handle;
  };

  const soundA = { id: 'a' };
  const soundB = { id: 'b' };
  const baseSample = {
    sound: soundA,
    url: 'https://migu.example/song.mp3',
    trackId: track.id,
    trackSource: 'netease',
    playing: true,
    positionSec: 0.4,
    durationSec: 200.2
  };

  // 1. 仅 URL / 仅探测 / play() 无推进
  runLearner([baseSample, { ...baseSample, positionSec: 0.4 }]);
  assert.equal(store.getPreferredProvider(identity), null);
  // 2. 切歌/暂停/过期回调
  runLearner([baseSample, { ...baseSample, positionSec: 1.2 }], { disposeBeforeTick: true });
  assert.equal(store.getPreferredProvider(identity), null);
  runLearner([baseSample, { ...baseSample, positionSec: 1.2 }], { isStillCurrent: () => false });
  assert.equal(store.getPreferredProvider(identity), null);
  runLearner([baseSample, { ...baseSample, positionSec: 1.2 }], { hasPlayIntent: () => false });
  assert.equal(store.getPreferredProvider(identity), null);
  // 3. 错曲 / 异源 / 换实例
  runLearner([baseSample, { ...baseSample, trackId: 999, positionSec: 1.2 }]);
  assert.equal(store.getPreferredProvider(identity), null);
  runLearner([baseSample, { ...baseSample, trackSource: 'external', positionSec: 1.2 }]);
  assert.equal(store.getPreferredProvider(identity), null);
  runLearner([baseSample, { ...baseSample, sound: soundB, positionSec: 1.2 }]);
  assert.equal(store.getPreferredProvider(identity), null);
  // 4. 试听短片 / 显著版本差异 > 10s
  runLearner([{ ...baseSample, durationSec: 30 }, { ...baseSample, durationSec: 30, positionSec: 1.2 }]);
  assert.equal(store.getPreferredProvider(identity), null);
  runLearner([{ ...baseSample, freeTrialInfo: { end: 30 } }, { ...baseSample, freeTrialInfo: { end: 30 }, positionSec: 1.2 }]);
  assert.equal(store.getPreferredProvider(identity), null);
  runLearner([{ ...baseSample, durationSec: 215 }, { ...baseSample, durationSec: 215, positionSec: 1.2 }]);
  assert.equal(store.getPreferredProvider(identity), null);

  // 5. prepareNext 预加载绝不触发学习
  const coord = new PlaybackSourceCoordinator();
  await coord.prepareNext({
    cacheKey: 'prep-no-learn',
    expectedDurationMs: 200000,
    officialProvider: null,
    fallbackProviders: [
      {
        key: 'migu',
        resolve: async () => ({ url: 'https://migu.example/p.mp3', source: 'migu', platform: 'migu', time: 200000 })
      }
    ],
    preserveSourceOrder: false,
    signal: new AbortController().signal,
    valid: () => true,
    probe: async () => true
  });
  assert.equal(store.getPreferredProvider(identity), null);

  // 6. 合法真实播放推进 -> 成功学习
  runLearner([baseSample, { ...baseSample, positionSec: 1.15 }]);
  assert.equal(store.getPreferredProvider(identity), 'migu');
});

test('R28 TTL 过期、容量 LRU、字节上限、坏数据与 QuotaExceededError 静默降级不清理用户其他数据', () => {
  let now = 1_700_000_000_000;
  const storage = createMemoryStorage();
  storage.setItem('favoriteList', '["keep-user-data"]');

  const store = new TrackSourcePreferenceStore({
    storage,
    ttlMs: 10_000,
    maxEntries: 3,
    maxBytes: 1024,
    nowFn: () => now
  });

  const ids = [1, 2, 3, 4].map((n) => buildTrackPreferenceIdentity({ id: n, source: 'netease', dt: 180000 }));
  store.recordConfirmedSuccess(ids[0], 'migu');
  now += 100;
  store.recordConfirmedSuccess(ids[1], 'kuwo');
  now += 100;
  store.recordConfirmedSuccess(ids[2], 'kugou');
  now += 100;
  store.recordConfirmedSuccess(ids[3], 'gdmusic');
  assert.equal(store.size(), 3);
  assert.equal(store.getPreferredProvider(ids[0]), null); // LRU evicted
  assert.equal(store.getPreferredProvider(ids[3]), 'gdmusic');

  // TTL 过期
  now += 10_500;
  assert.equal(store.getPreferredProvider(ids[3]), null);
  assert.equal(store.size(), 0);

  // 坏 JSON 容错且不影响 favoriteList
  storage.setItem(TRACK_SOURCE_PREF_STORAGE_KEY, '{not-valid-json');
  store.reloadFromStorage();
  assert.equal(store.size(), 0);
  assert.equal(storage.getItem('favoriteList'), '["keep-user-data"]');

  // QuotaExceededError 静默降级，不抛异常、不清用户其他数据
  const fullStorage = createMemoryStorage({
    setItem(key, val, data) {
      if (key === TRACK_SOURCE_PREF_STORAGE_KEY) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      data.set(key, val);
    }
  });
  fullStorage.setItem('favoriteList', '["keep-me"]');
  const degradedStore = new TrackSourcePreferenceStore({ storage: fullStorage, nowFn: () => now });
  assert.doesNotThrow(() => degradedStore.recordConfirmedSuccess(ids[0], 'migu'));
  assert.equal(fullStorage.getItem('favoriteList'), '["keep-me"]');

  // 清播放缓存入口 clear()
  store.recordConfirmedSuccess(ids[1], 'migu');
  assert.equal(store.getPreferredProvider(ids[1]), 'migu');
  store.clear();
  assert.equal(store.getPreferredProvider(ids[1]), null);
  assert.equal(storage.getItem(TRACK_SOURCE_PREF_STORAGE_KEY), null);
  assert.equal(storage.getItem('favoriteList'), '["keep-user-data"]');
});

test('R36 连续单曲未匹配/试听/探测拒绝不污染全局健康或压制他曲 R28 偏好，真实故障仍降级且取消不扣分', async () => {
  const storage = createMemoryStorage();
  let now = 1_700_000_000_000;
  const prefStore = new TrackSourcePreferenceStore({ storage, nowFn: () => now });
  const songB = { id: 3467083068, source: 'netease', name: '该怎么写我', ar: [{ name: '程响' }], dt: 229328 };
  const idB = buildTrackPreferenceIdentity(songB);
  prefStore.recordConfirmedSuccess(idB, 'migu');
  assert.equal(prefStore.getPreferredProvider(idB), 'migu');

  const coord = new PlaybackSourceCoordinator({ nowFn: () => now });

  // 1) A 歌连续出现合法无结果(null)、试听URL拒绝、probeUrl 返回 false，不得压制 B 歌对 migu 的优先权
  for (let i = 0; i < 3; i++) {
    const mode = i === 0 ? 'empty' : i === 1 ? 'trial' : 'probe_fail';
    await coord.playWithVerificationAndFallback({
      cacheKey: `song-a-${i}`,
      expectedDurationMs: 200000,
      fallbackProviders: [
        {
          key: 'migu',
          resolve: async () => {
            if (mode === 'empty') return null;
            if (mode === 'trial') {
              return { url: 'https://migu.example/t.mp3', source: 'migu', freeTrialInfo: { start: 0, end: 30 } };
            }
            return { url: 'https://migu.example/bad-probe.mp3', source: 'migu', platform: 'migu', time: 200000 };
          }
        }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
  }
  const orderForB = [];
  const resB = await coord.playWithVerificationAndFallback({
    cacheKey: 'song-b-after-a-misses',
    expectedDurationMs: 229328,
    preferredFallbackKey: prefStore.getPreferredProvider(idB),
    fallbackProviders: [
      { key: 'kuwo', resolve: async () => { orderForB.push('kuwo'); return null; } },
      { key: 'kugou', resolve: async () => { orderForB.push('kugou'); return null; } },
      {
        key: 'migu',
        resolve: async () => {
          orderForB.push('migu');
          return { url: 'https://migu.example/b-ok.mp3', source: 'migu', platform: 'migu', time: 229328 };
        }
      }
    ],
    probeUrl: async () => true,
    startPlayer: async () => {}
  });
  assert.equal(resB.outcome, 'playing');
  assert.equal(resB.winnerProviderKey, 'migu');
  assert.equal(orderForB[0], 'migu', 'A 歌无匹配/试听/探测拒绝不得将 B 歌记住的 migu 挤出首位');

  // 2) 用户取消（外部 AbortSignal 及 AbortError/ERR_CANCELED 即使消息含 timeout）不得扣健康分、不得触发 onProviderFailure
  const cancelFailed = [];
  const coordCancel = new PlaybackSourceCoordinator({ nowFn: () => now });
  const prefCancelId = buildTrackPreferenceIdentity({ id: 547223724, source: 'netease', name: 'X', dt: 130973 });
  prefStore.recordConfirmedSuccess(prefCancelId, 'kuwo');
  for (const errSpec of [
    { name: 'AbortError', message: 'timeout aborted' },
    { code: 'ERR_CANCELED', message: 'request timeout canceled' }
  ]) {
    await coordCancel.playWithVerificationAndFallback({
      cacheKey: `cancel-err-${errSpec.name || errSpec.code}`,
      preferredFallbackKey: prefStore.getPreferredProvider(prefCancelId),
      onProviderFailure: (k) => {
        cancelFailed.push(k);
        prefStore.recordPlaybackFailure(prefCancelId, k);
      },
      fallbackProviders: [
        {
          key: 'kuwo',
          resolve: async () => {
            throw Object.assign(new Error(errSpec.message), errSpec);
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
  }
  assert.deepEqual(cancelFailed, []);
  assert.equal(prefStore.getPreferredProvider(prefCancelId), 'kuwo');
  const orderAfterCancel = [];
  await coordCancel.playWithVerificationAndFallback({
    cacheKey: 'after-cancel-order',
    preferredFallbackKey: prefStore.getPreferredProvider(prefCancelId),
    fallbackProviders: [
      { key: 'migu', resolve: async () => { orderAfterCancel.push('migu'); return null; } },
      { key: 'kuwo', resolve: async () => { orderAfterCancel.push('kuwo'); return null; } }
    ],
    probeUrl: async () => false,
    startPlayer: async () => {}
  });
  assert.equal(orderAfterCancel[0], 'kuwo');

  // 3) 真实服务故障（503 / 429 / ETIMEDOUT / Playback source timeout / ECONNREFUSED）仍触发全局降权与 gdstudio 冷却
  const coordFault = new PlaybackSourceCoordinator({ nowFn: () => now });
  for (const fault of [
    new Error('Request failed with status code 503'),
    Object.assign(new Error('rate limited'), { message: 'status code 429' }),
    Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })
  ]) {
    await coordFault.playWithVerificationAndFallback({
      cacheKey: `gd-fault-${fault.message}`,
      fallbackProviders: [{ key: 'pyncmd', resolve: async () => { throw fault; } }],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
  }
  const orderAfterFault = [];
  const resAfterFault = await coordFault.playWithVerificationAndFallback({
    cacheKey: 'after-gd-fault',
    preferredFallbackKey: 'pyncmd',
    fallbackProviders: [
      { key: 'pyncmd', resolve: async () => { orderAfterFault.push('pyncmd'); return null; } },
      { key: 'gdmusic', resolve: async () => { orderAfterFault.push('gdmusic'); return null; } },
      {
        key: 'migu',
        resolve: async () => {
          orderAfterFault.push('migu');
          return { url: 'https://migu.example/independent.mp3', source: 'migu', platform: 'migu', time: 200000 };
        }
      }
    ],
    probeUrl: async () => true,
    startPlayer: async () => {}
  });
  assert.equal(resAfterFault.outcome, 'playing');
  assert.equal(resAfterFault.winnerProviderKey, 'migu');
  assert.equal(orderAfterFault[0], 'migu');

  // 独立源真实超时也应降权（但另一健康独立源照常竞速获胜）
  const coordInd = new PlaybackSourceCoordinator({ nowFn: () => now });
  await coordInd.playWithVerificationAndFallback({
    cacheKey: 'ind-timeout',
    fallbackProviders: [
      { key: 'kugou', resolve: async () => { throw Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }); } },
      { key: 'kuwo', resolve: async () => { throw new Error('Playback source timeout'); } }
    ],
    probeUrl: async () => false,
    startPlayer: async () => {}
  });
  const indOrder = [];
  await coordInd.playWithVerificationAndFallback({
    cacheKey: 'after-ind-timeout',
    preferredFallbackKey: 'kugou',
    fallbackProviders: [
      { key: 'kugou', resolve: async () => { indOrder.push('kugou'); return null; } },
      { key: 'migu', resolve: async () => { indOrder.push('migu'); return null; } }
    ],
    probeUrl: async () => false,
    startPlayer: async () => {}
  });
  assert.equal(indOrder[0], 'migu', 'kugou 遭遇真实超时后应降权，不压制健康的 migu');
});

test('R43 QQ 精确 mid 提取校验严格隔离来源与冲突，仅内存会话缓存须经真实双采样推进后学习', () => {
  // 1) isValidQqSongMid & extractVerifiedQqMidFromTrack
  assert.equal(isValidQqSongMid('0039MnYb0qxYhV'), true);
  assert.equal(isValidQqSongMid('3467083068'), false);
  assert.equal(isValidQqSongMid('h_1234abcd'), false);
  assert.equal(isValidQqSongMid('0039MnYb;evil=1'), false);

  const validQqId = encodeExternalTrackId('qq', '0039MnYb0qxYhV');
  assert.equal(
    extractVerifiedQqMidFromTrack({
      id: validQqId,
      source: 'external',
      externalTrack: { provider: 'qq', trackId: '0039MnYb0qxYhV' }
    }),
    '0039MnYb0qxYhV'
  );
  // 仅编码 ID 为 QQ 也接受
  assert.equal(extractVerifiedQqMidFromTrack({ id: validQqId, source: 'external' }), '0039MnYb0qxYhV');
  // 网易云 / 本地 / B 站 / migu / joox 绝不冒充 QQ mid
  assert.equal(
    extractVerifiedQqMidFromTrack({
      id: 3467083068,
      source: 'netease',
      externalTrack: { provider: 'qq', trackId: '0039MnYb0qxYhV' }
    }),
    null
  );
  assert.equal(
    extractVerifiedQqMidFromTrack({
      id: encodeExternalTrackId('migu', '0039MnYb0qxYhV'),
      source: 'external',
      externalTrack: { provider: 'migu', trackId: '0039MnYb0qxYhV' }
    }),
    null
  );
  assert.equal(
    extractVerifiedQqMidFromTrack({
      id: validQqId,
      source: 'external',
      externalTrack: { provider: 'qq', trackId: '009ConflictXXX' }
    }),
    null
  );
  // 大小写敏感：仅大小写不同的 QQ mid 冲突也必须拒绝
  assert.equal(
    extractVerifiedQqMidFromTrack({
      id: validQqId,
      source: 'external',
      externalTrack: { provider: 'qq', trackId: '0039mnyb0qxyhv' }
    }),
    null
  );
  assert.equal(
    extractVerifiedQqMidFromTrack({
      id: encodeExternalTrackId('qq', '1234567890'),
      source: 'external',
      externalTrack: { provider: 'qq', trackId: '1234567890' }
    }),
    null
  );

  // 2) QqBoundMidSessionCache: 仅内存、代际隔离、容量/TTL 有界、不落盘 ordinary 来源偏好
  let now = 1_700_000_000_000;
  const cache = new QqBoundMidSessionCache({ ttlMs: 10_000, maxEntries: 2, nowFn: () => now });
  const idA = buildTrackPreferenceIdentity({ id: 101, source: 'netease', name: '甲', dt: 200000, ar: [{ name: 'A' }] });
  const idB = buildTrackPreferenceIdentity({ id: 102, source: 'netease', name: '乙', dt: 200000, ar: [{ name: 'B' }] });
  const idC = buildTrackPreferenceIdentity({ id: 103, source: 'netease', name: '丙', dt: 200000, ar: [{ name: 'C' }] });
  assert.equal(cache.recordConfirmedMid(idA, '001ValidMidAAA', 1), true);
  assert.equal(cache.get(idA, 1), '001ValidMidAAA');
  // 拒绝非 QQ mid
  assert.equal(cache.recordConfirmedMid(idB, '12345678', 1), false);
  // LRU 容量限制
  cache.recordConfirmedMid(idB, '002ValidMidBBB', 1);
  cache.recordConfirmedMid(idC, '003ValidMidCCC', 1);
  assert.equal(cache.size(), 2);
  assert.equal(cache.get(idA, 1), null);
  assert.equal(cache.get(idB, 1), '002ValidMidBBB');
  // TTL 过期
  now += 10_001;
  assert.equal(cache.get(idB, 1), null);
  // 绑定代际切换立即清空
  cache.recordConfirmedMid(idA, '001ValidMidAAA', 1);
  assert.equal(cache.get(idA, 2), null);
  assert.equal(cache.size(), 0);

  // 3) createQqBoundMidLearner: 双采样真实推进才学习，试听/停滞/代际变化一律拒绝
  const runLearner = (samples, optsOverride = {}) => {
    const c = new QqBoundMidSessionCache({ ttlMs: 60_000, nowFn: () => now });
    const callbacks = [];
    const learner = createQqBoundMidLearner(c, {
      identity: idA,
      qqMid: '004LearnedMidD',
      qqBindingGeneration: 5,
      targetTrackId: 101,
      targetTrackSource: 'netease',
      expectedDurationMs: 200_000,
      startUrl: 'https://ws.stream.qqmusic.qq.com/M800.mp3',
      isStillCurrent: () => true,
      hasPlayIntent: () => true,
      isStillQqBound: () => true,
      getCurrentQqBindingGeneration: () => 5,
      sample: () => samples.shift() ?? null,
      scheduleFn: (cb) => { callbacks.push(cb); return callbacks.length; },
      cancelFn: () => {},
      ...optsOverride
    });
    while (callbacks.length > 0) callbacks.shift()();
    learner.dispose();
    return c.get(idA, 5);
  };
  const sameSound = {};
  assert.equal(
    runLearner([
      { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.0, durationSec: 200 },
      { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.8, durationSec: 200 }
    ]),
    '004LearnedMidD'
  );
  // 试听时长（30s）拒绝学习
  assert.equal(
    runLearner([
      { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.0, durationSec: 30 },
      { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.8, durationSec: 30 }
    ]),
    null
  );
  // 进度停滞拒绝学习
  assert.equal(
    runLearner([
      { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.0, durationSec: 200 },
      { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.1, durationSec: 200 }
    ]),
    null
  );
  // 绑定代际变更拒绝学习
  assert.equal(
    runLearner(
      [
        { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.0, durationSec: 200 },
        { sound: sameSound, url: 'https://ws.stream.qqmusic.qq.com/M800.mp3', trackId: 101, trackSource: 'netease', playing: true, positionSec: 1.8, durationSec: 200 }
      ],
      { getCurrentQqBindingGeneration: () => 6 }
    ),
    null
  );
});

test('R44 酷我精准补试标识仅限前台自动选源首轮透传，手动保序/强刷重试/后台预取默认关闭', async () => {
  const seen = [];
  const makeProviders = (label) => [
    {
      key: 'kuwo',
      resolve: async (ctx) => {
        seen.push({ label, forceRefresh: Boolean(ctx.forceRefresh), ext: Boolean(ctx.allowHardRejectExtension) });
        return null;
      }
    }
  ];

  // 1) 前台自动选源首轮开启
  const c1 = new PlaybackSourceCoordinator();
  await c1.playWithVerificationAndFallback({
    cacheKey: 'r44-auto',
    allowHardRejectExtension: true,
    preserveSourceOrder: false,
    fallbackProviders: makeProviders('auto'),
    probeUrl: async () => false,
    startPlayer: async () => {}
  });
  assert.deepEqual(seen.filter((x) => x.label === 'auto'), [
    { label: 'auto', forceRefresh: false, ext: true }
  ]);

  // 2) 手动指定保序关闭
  await c1.playWithVerificationAndFallback({
    cacheKey: 'r44-manual',
    allowHardRejectExtension: true,
    preserveSourceOrder: true,
    fallbackProviders: makeProviders('manual'),
    probeUrl: async () => false,
    startPlayer: async () => {}
  });
  assert.deepEqual(seen.filter((x) => x.label === 'manual'), [
    { label: 'manual', forceRefresh: false, ext: false }
  ]);

  // 3) 强刷重试（forceRefresh=true）关闭
  await c1.playWithVerificationAndFallback({
    cacheKey: 'r44-refresh',
    allowHardRejectExtension: true,
    forceRefresh: true,
    preserveSourceOrder: false,
    fallbackProviders: makeProviders('refresh'),
    probeUrl: async () => false,
    startPlayer: async () => {}
  });
  assert.deepEqual(seen.filter((x) => x.label === 'refresh'), [
    { label: 'refresh', forceRefresh: true, ext: false }
  ]);

  // 4) 后台低优先级预取（prepareNext）关闭
  const c2 = new PlaybackSourceCoordinator({ nowFn: () => 1_700_000_000_000 });
  await c2.prepareNext({
    cacheKey: 'r44-prefetch',
    expectedDurationMs: 200_000,
    officialProvider: null,
    fallbackProviders: makeProviders('prefetch'),
    signal: new AbortController().signal,
    valid: () => true,
    probe: async () => false
  });
  for (const row of seen.filter((x) => x.label === 'prefetch')) {
    assert.equal(row.ext, false);
  }
});
