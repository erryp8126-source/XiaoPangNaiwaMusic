import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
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
import {
  createDownloadClient,
  downloadBatch,
  preferAndroidDownloadedTrack,
  preferDownloadedTrack,
  prepareDownload,
  queueMobileDownload,
  shouldPreferAndroidQueueDownload,
  shouldSkipAndroidRemotePrepare
} from '../src/renderer/services/downloadClient.ts';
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
import {
  createOfficialStandardCheck,
  EARLY_OFFICIAL_PENDING_READY_WINDOW_MS,
  EARLY_OFFICIAL_PENDING_TAKEOVER_DELAY_MS,
  PlaybackSourceCoordinator
} from '../src/renderer/services/playbackSourceCoordinator.ts';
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
import { parsePlaylistTextLines } from '../src/renderer/utils/playlistImport.ts';
import {
  collectCoordinatorDiagnosticsSnapshot,
  fetchAndroidPlaybackDiagnostics,
  formatSanitizedDiagnosticsReport,
  sanitizeNativeDiagnosticsPayload
} from '../src/renderer/utils/playbackSourceDiagnostics.ts';
import {
  browseSelfHostedLibrary,
  buildSelfHostedCoverUrl,
  buildSelfHostedDownloadPayload,
  buildSelfHostedStreamUrl,
  buildWebDavBreadcrumbs,
  detectLanHttpHint,
  fetchSelfHostedLyric,
  isEphemeralSelfHostedLoopbackUrl,
  isRfc1918Ipv4Host,
  isSelfHostedLibrarySupported,
  isSelfHostedSong,
  listSelfHostedServers,
  refreshSelfHostedTrackUrls,
  resolveSelfHostedCoverUrl,
  stripSelfHostedSessionTokensForStorage,
  toSelfHostedSongResult,
  validateSelfHostedServerForm
} from '../src/renderer/utils/selfHostedLibrary.ts';
import {
  isLocalFavoriteSupportedSong,
  resolvePendingNativeCallback
} from '../src/renderer/utils/bridge/core.ts';
import { compactStoredTrackRecord } from '../src/renderer/utils/storageQuota.ts';

const connectionFault = (code = 'ERR_AUDIO_NETWORK') => Object.assign(new Error('connection lost'), { code });
const recoveredTrack = { url: 'https://example.invalid/recovered.mp3', source: 'migu', time: 223000 };

async function runConnectionCase(resolve, options = {}) {
  const coordinator = new PlaybackSourceCoordinator();
  const calls = [], starts = [], states = [], phases = [];
  let stops = 0;
  const result = await coordinator.playWithVerificationAndFallback({
    cacheKey: 'first-tap',
    budgetMs: 3000,
    canRetryTimeout: () => true,
    canRetryTransientResolve: () => true,
    fallbackProviders: [{ key: 'migu', resolve: async ctx => {
      calls.push(ctx);
      return resolve(calls.length, coordinator);
    }}],
    probeUrl: async () => true,
    startPlayer: async candidate => { starts.push(candidate.url); },
    stopPlayer: () => { stops++; },
    onStateChange: state => states.push(state.status),
    ...options,
    onPhase: phase => { phases.push(phase); options.onPhase?.(phase, coordinator); }
  });
  return { result, calls, starts, states, phases, stops, timings: coordinator.recentTimings() };
}

test('Android 首点连接故障仅在剩余预算内恢复一次，不闪报无源', async () => {
  const run = await runConnectionCase(n => {
    if (n === 1) throw connectionFault();
    return recoveredTrack;
  });
  assert.equal(run.result.outcome, 'playing');
  assert.equal(run.calls.length, 2);
  assert.equal(run.calls[1].forceRefresh, true);
  assert.equal(run.calls[1].skipProbe, false);
  assert.ok(run.calls[1].timeoutMs > 0 && run.calls[1].timeoutMs <= 2200);
  assert.deepEqual(run.starts, [recoveredTrack.url]);
  assert.equal(run.stops, 0);
  assert.equal(run.states.some(s => s === 'timeout' || s === 'no-source'), false);
  assert.equal(run.timings.length, 1);
  assert.equal(run.timings[0].retry, true);
});

test('Android 首点已有并发可用地址就直接播放，全部瞬断只恢复官方一路', async () => {
  for (const available of [true, false]) {
    let official = 0;
    const run = await runConnectionCase(() => {
      if (available) return recoveredTrack;
      throw connectionFault();
    }, {
      officialProvider: { key: 'official', isOfficial: true, resolve: async () => {
        if (++official === 1) throw { response: { status: 502, data: { code: 502 } } };
        return { ...recoveredTrack, source: 'official' };
      }}
    });
    assert.equal(run.result.outcome, 'playing');
    assert.equal(official, available ? 1 : 2);
    assert.equal(run.calls.length, 1);
    assert.equal(run.starts.length, 1);
    assert.equal(run.timings[0].retry, !available);
  }
});

test('Android 首点恢复请求发出后换号，丢弃迟到的地址', async () => {
  const run = await runConnectionCase((n, coordinator) => {
    if (n === 1) throw connectionFault('EAI_AGAIN');
    coordinator.bumpAuthContext();
    return recoveredTrack;
  });
  assert.equal(run.result.outcome, 'cancelled');
  assert.equal(run.calls.length, 2);
  assert.equal(run.starts.length + run.stops, 0);
});

test('Android 首点重试失败不再开启整轮超时重试，重试无源仍显示无源', async () => {
  for (const outcome of ['timeout', 'no-source']) {
    const run = await runConnectionCase(n => {
      if (n === 1) throw { response: { status: 502 } };
      if (outcome === 'timeout') throw connectionFault('ECONNRESET');
      return null;
    });
    assert.equal(run.calls.length, 2);
    assert.equal(run.result.outcome, outcome);
    assert.equal(run.states.filter(s => s === outcome).length, 1);
    assert.equal(run.stops, 1);
  }
});

test('Android 首点不重试无源、拒绝、限流、手动顺序或预算不足的请求', async () => {
  for (const fault of [null, { response: { status: 403 } }, { response: { status: 429 } },
    { code: 'ERR_NETWORK', response: { status: 503, data: { code: -110 } } }]) {
    const run = await runConnectionCase(() => { if (fault) throw fault; return null; });
    assert.equal(run.calls.length, 1);
    assert.equal(run.result.outcome, 'no-source');
  }
  for (const opt of [{ preserveSourceOrder: true }, { budgetMs: 900 }, { forceRefresh: true },
    { canRetryTransientResolve: undefined }, { canRetryTransientResolve: () => false }]) {
    const run = await runConnectionCase(() => { throw connectionFault(); }, opt);
    assert.equal(run.calls.length, 1);
    assert.ok(!run.phases.includes('retrying'));
  }
});

test('Android 首点在退避期间切歌、暂停或换号后不重试也不停新歌', async () => {
  for (const action of ['switch', 'pause', 'auth']) {
    const controller = new AbortController();
    let playing = true;
    const run = await runConnectionCase(() => { throw connectionFault('ERR_NETWORK'); }, {
      canRetryTimeout: () => playing,
      externalSignal: controller.signal,
      onPhase: (phase, coordinator) => {
        if (phase !== 'retrying') return;
        if (action === 'switch') controller.abort();
        if (action === 'pause') playing = false;
        if (action === 'auth') coordinator.bumpAuthContext();
      }
    });
    assert.equal(run.result.outcome, 'cancelled', action);
    assert.equal(run.calls.length, 1);
    assert.equal(run.starts.length + run.stops, 0);
  }
});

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

async function desktopPreloads() {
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
  return { sounds, service };
}

test('切歌和换源立即卸载仍在等待网络的音频，迟到的取消不会影响新地址', async () => {
  const { sounds, service } = await desktopPreloads();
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

test('桌面仅允许当前前台网络加载被替换，排除预取、其他地址、取消、已加载及本地音频', async () => {
  const { sounds, service } = await desktopPreloads();
  const track = { id: 81, name: 'test', dt: 180000, playMusicUrl: 'https://example.org/start' };
  const pending = () => service.isPendingRemoteStart(track.id, track.playMusicUrl);
  const prefetch = service.load(track);
  assert.equal(pending(), false);
  const request = new AbortController();
  const foreground = service.load(track, request.signal);
  assert.equal(sounds.length, 1);
  assert.equal(pending(), true);
  assert.equal(service.isPendingRemoteStart(82, track.playMusicUrl), false);
  assert.equal(service.isPendingRemoteStart(track.id, 'https://example.org/new'), false);
  request.abort();
  assert.equal(pending(), false);
  const fresh = service.load(track, new AbortController().signal);
  sounds[0].options.onload();
  await Promise.all([prefetch, foreground, fresh]);
  assert.equal(pending(), false);
  const disk = { ...track, playMusicUrl: 'local:///song.mp3' };
  const local = service.load(disk, new AbortController().signal);
  assert.equal(service.isPendingRemoteStart(disk.id, disk.playMusicUrl), false);
  sounds[1].options.onload();
  await local;
  service.clearAll();
});

test('桌面首个网络音源无进展时 2.5 秒交给已验证备选，旧回调不能覆盖新实例', async t => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const { sounds, service } = await desktopPreloads();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const pc = new PlaybackSourceCoordinator();
  const id = 83;
  const urls = ['https://example.org/stuck', 'https://example.org/standby'];
  const starts = [];
  const job = pc.playWithVerificationAndFallback({
    cacheKey: 'desktop-pending', budgetMs: 8000, expectedDurationMs: 180000,
    fallbackProviders: ['kuwo', 'migu'].map((key, i) => ({
      key, resolve: async () => ({ url: urls[i], source: key, verified: true })
    })),
    probeUrl: async () => true,
    canReplacePendingStart: url => service.isPendingRemoteStart(id, url),
    startPlayer: async ({ url }, position, signal) => {
      starts.push(url);
      const cancel = () => service.cancel(id, url);
      signal.addEventListener('abort', cancel, { once: true });
      try {
        const loading = service.load({ id, name: 'test', dt: 180000, playMusicUrl: url }, signal);
        if (url === urls[1]) sounds[1].options.onload();
        await loading;
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    }
  });
  await setImmediate();
  t.mock.timers.tick(2499);
  await setImmediate();
  assert.deepEqual(starts, [urls[0]]);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(starts, urls);
  assert.equal((await job).outcome, 'playing');
  assert.equal(pc.getPendingStartTakeoverCount(), 1);
  sounds[0].options.onload();
  assert.equal(service.consume(id, urls[1]), sounds[1]);
  assert.deepEqual(sounds.map(s => s.unloaded), [1, 0]);
});

test('桌面点击复用短期链接时真实 playAudio 可在 2.5 秒换源，续播和暂停不参与抢播', async t => {
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const { sounds, service } = await desktopPreloads();
  // Run the store's actual preload handoff. Passing the signal directly to service.load here
  // would hide a cached-URL regression between playerCore and the coordinator.
  const source = await readFile(new URL('../src/renderer/store/modules/playerCore.ts', import.meta.url), 'utf8');
  const script = stripTypeScriptTypes(source.slice(source.indexOf('const playAudio ='), source.indexOf('const handlePause =')));
  const id = 84;
  const cached = 'https://example.org/cached.mp3';
  const standby = 'https://example.org/standby.mp3';
  const played = [];
  const deps = {
    play: { value: true }, playMusic: { value: null }, playMusicUrl: { value: '' },
    isBuffering: { value: false }, isAndroid: () => false, isElectron: true,
    playbackRequestManager: { isRequestValid: () => true }, preloadService: service,
    audioService: { play: async (url, _, shouldPlay, position, sound) => {
      played.push([url, shouldPlay, position]);
      return sound;
    } },
    localStorage: { getItem: () => null }, window: new EventTarget(),
    console: { log() {}, error() {}, warn() {} }
  };
  const playAudio = new Function(...Object.keys(deps), script + '\nreturn playAudio;')(...Object.values(deps));
  const startPlayer = ({ url }, position, signal, reused) => {
    deps.playMusicUrl.value = url;
    deps.playMusic.value = { id, name: 'test', dt: 180000, playMusicUrl: url };
    return playAudio('request', position, true, signal, reused);
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const pc = new PlaybackSourceCoordinator();
  const cacheKey = 'desktop-reused-foreground';
  pc.setCachedVerifiedUrl(cacheKey, { url: cached, source: 'kuwo' });
  const probes = [];
  const job = pc.playWithVerificationAndFallback({
    cacheKey, budgetMs: 8000, expectedDurationMs: 180000, startPlayer,
    canReplacePendingStart: url => service.isPendingRemoteStart(id, url),
    fallbackProviders: [{ key: 'migu', resolve: async () => ({ url: standby, source: 'migu' }) }],
    probeUrl: async url => { probes.push(url); return true; }
  });
  await setImmediate();
  t.mock.timers.tick(2499);
  await setImmediate();
  assert.deepEqual(probes, []);
  assert.equal(sounds[0].unloaded, 0);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.deepEqual(probes, [standby]);
  assert.equal(sounds[0].unloaded, 1);
  sounds[0].options.onload();
  sounds[1].options.onload();
  assert.equal((await job).winner?.url, standby);
  assert.deepEqual(played, [[standby, true, 0]]);
  for (const [position, shouldPlay] of [[26, true], [0, false]]) {
    deps.play.value = shouldPlay;
    const load = startPlayer({ url: cached }, position, new AbortController().signal, true);
    assert.equal(service.isPendingRemoteStart(id, cached), false);
    sounds.at(-1).options.onload();
    await load;
    assert.deepEqual(played.at(-1), [cached, shouldPlay, position]);
  }
  service.clearAll();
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

test('官方标准音质补查仅对当前歌曲尝试一次，空地址、短提示和试听均须拿到完整结果', async () => {
  for (const [duration, first] of [
    [276338, { url: null }],
    [276338, { url: 'https://example.invalid/prompt', size: 181521 }],
    [258866, { url: null, freeTrialInfo: { start: 0, end: 52 } }],
    [258866, { url: 'https://example.invalid/trial', time: 52000 }]
  ]) {
    const check = createOfficialStandardCheck(123, duration, 'higher', () => true);
    const signal = new AbortController().signal;
    const initial = { code: 200, data: [{ id: 123, code: 200, ...first }] };
    const complete = { id: '123', url: 'https://example.invalid/standard', time: duration - 100, level: 'standard' };
    let calls = 0;
    const request = async ms => {
      calls++;
      assert.equal(ms, first.freeTrialInfo || first.time === 52000 ? 2000 : 1200);
      return { code: 200, data: [complete] };
    };
    assert.equal(await check(initial, signal, 290, request), null);
    assert.equal(await check(initial, signal, 5000, request), complete);
    assert.equal(await check(initial, signal, 5000, request), null);
    assert.equal(calls, 1);
  }
});

test('试听后查询标准音质可等到 1.48 秒的完整响应，不突破当前请求预算或重复查询', async () => {
  const first = { code: 200, data: [{ id: 123, url: null, time: 52000, freeTrialInfo: {} }] };
  const full = { id: 123, level: 'standard', time: 276338, url: 'https://example.invalid/ok' };
  for (const remaining of [349, 880.4, 1640, 5000]) {
    const controller = new AbortController();
    const check = createOfficialStandardCheck(123, full.time, 'higher', () => true);
    const calls = [];
    const request = async ms => {
      calls.push(ms);
      if (ms < 1480) throw Object.assign(new Error('network timeout'), { code: 'ECONNABORTED' });
      return { code: 200, data: [full] };
    };
    const run = () => check(first, controller.signal, remaining, request);
    if (remaining === 880.4) await assert.rejects(run(), { code: 'ECONNABORTED' });
    else assert.equal(await run(), remaining >= 1480 ? full : null);
    assert.equal(await run(), null);
    assert.deepEqual(calls, remaining < 350 ? [] : [Math.min(2000, Math.floor(remaining))]);
  }
});

test('半截缓存和过期链接的首次刷新可以补查完整标准音质，内部重试不能额外补查', async () => {
  const signal = new AbortController().signal;
  const trial = { code: 200, data: [{ id: 123, level: 'higher', time: 52000, freeTrialInfo: {} }] };
  const full = { id: 123, level: 'standard', time: 276338, url: 'https://example.invalid/full' };
  for (const reason of ['partial', 'expired', undefined]) {
    const check = createOfficialStandardCheck(123, 276338, 'higher', () => true);
    const refresh = { forceRefresh: true, storedAudio: reason };
    let calls = 0;
    const request = async () => {
      calls++;
      return { code: 200, data: [full] };
    };
    assert.equal(await check(trial, signal, 900, request, refresh), reason ? full : null);
    assert.equal(await check(trial, signal, 900, request, refresh), null);
    assert.equal(calls, reason ? 1 : 0);
  }
  const check = createOfficialStandardCheck(123, 276338, 'higher', () => true);
  const refresh = { forceRefresh: true, storedAudio: 'partial' };
  const denied = { code: 200, data: [{ ...trial.data[0], code: -110 }] };
  assert.equal(await check(denied, signal, 900, () => assert.fail('permission denied'), refresh), null);
  assert.equal(await check(trial, signal, 900, async () => trial, refresh), null);
});

test('官方标准音质补查不重试权限拒绝、错歌、已可播放或已标准音质的请求', async () => {
  const signal = new AbortController().signal;
  const check = createOfficialStandardCheck(123, 258866, 'lossless', () => true);
  const unexpected = async () => assert.fail('must not issue another request');
  const empty = { id: 123, url: null };
  for (const detail of [
    { id: 124 }, { level: 'standard' }, { url: 'https://example.invalid/full' },
    { freeTrialPrivilege: { cannotListenReason: 1 } }, { code: -110 }, { code: 403 }, { code: 429 }
  ]) {
    assert.equal(await check({ code: 200, data: [{ ...empty, ...detail }] }, signal, 800, unexpected), null);
  }
  for (const code of [301, 401, 403, 429, -460]) {
    assert.equal(await check({ code, data: [empty] }, signal, 800, unexpected), null);
  }
  const low = createOfficialStandardCheck(123, 258866, 'standard', () => true);
  assert.equal(await low({ code: 200, data: [empty] }, signal, 800, unexpected), null);
});

test('官方标准音质补查拒绝二次试听、时长不符、切歌、取消及账号变化后的迟到响应', async () => {
  const first = { code: 200, data: [{ id: 123, url: null }] };
  for (const change of [
    { id: 999 }, { time: 0 }, { time: 52000 }, { time: 200000 }, { size: 181521 },
    { freeTrialInfo: {} }, { code: 403 }, { freeTrialPrivilege: { cannotListenReason: 1 } },
    { level: 'lossless' }, { url: 'file:///music.mp3' }, { url: 'https://user@example.invalid' },
    'cancel', 'stale'
  ]) {
    const controller = new AbortController();
    let current = true;
    const check = createOfficialStandardCheck(123, 258866, 'higher', () => current);
    const result = await check(first, controller.signal, 610.7, async ms => {
      assert.equal(ms, 610);
      if (change === 'cancel') controller.abort();
      if (change === 'stale') current = false;
      const detail = { id: 123, time: 258866, url: 'https://example.invalid/full' };
      return { code: 200, data: [{ ...detail, ...change }] };
    });
    assert.equal(result, null);
  }
});

test('Android 高音质地址起播失败后同账号仅补查一次，标准地址先验后播且不污染缓存', async () => {
  for (const mode of ['ok', 'decoder', 'probe', 'repeat', 'preview', 'denied', 'manual', 'abort', 'route', 'stall']) {
    const pc = new PlaybackSourceCoordinator();
    if (mode === 'probe') pc.recordOfficialFailure();
    const primary = { id: 123, level: 'higher', time: 258866, url: 'https://example.invalid/high' };
    const standard = { ...primary, level: 'standard', url: 'https://example.invalid/standard' };
    const check = createOfficialStandardCheck(123, primary.time, 'higher', () => true);
    const calls = [];
    const ctl = new AbortController();
    const outcome = await pc.playWithVerificationAndFallback({
      cacheKey: 'load', externalSignal: ctl.signal, expectedDurationMs: primary.time, budgetMs: mode === 'stall' ? 8000 : 2400,
      canReplacePendingStart: url => mode === 'stall' && url === primary.url,
      preserveSourceOrder: mode === 'manual', fallbackProviders: [],
      officialProvider: {
        key: 'official', isOfficial: true,
        resolve: async () => ({ ...primary, source: 'official' }),
        recoverStandard: async (failedUrl, signal, left) => {
          calls.push('recover');
          assert.equal(failedUrl, primary.url);
          const detail = await check({ code: 200, data: [primary] }, signal, left, async () => {
            const change = mode === 'repeat' ? { url: primary.url } : mode === 'preview'
              ? { freeTrialInfo: {} } : mode === 'denied' ? { code: -110 } : {};
            return { code: 200, data: [{ ...standard, ...change }] };
          }, { failedUrl });
          return detail && { ...detail, source: 'official', strategy: 'official-standard',
            temporaryDowngrade: true, effectiveQuality: 'standard' };
        }
      },
      probeUrl: async url => { calls.push('probe-' + url.split('/').pop()); return url === standard.url; },
      startPlayer: async cand => {
        calls.push('play-' + cand.level);
        if (cand.level !== 'higher' || mode === 'ok' || mode === 'probe') return;
        if (mode === 'stall') return new Promise(() => {});
        if (mode === 'abort') ctl.abort();
        if (mode === 'route') pc.updatePlaybackRoute('vpn', 2);
        throw new Error('decoder unavailable');
      }
    });
    const rescued = ['decoder', 'probe', 'stall'].includes(mode);
    assert.equal(outcome.outcome === 'playing', rescued || mode === 'ok', mode + ' ' + calls);
    assert.equal(calls.filter(c => c === 'recover').length, ['ok', 'manual', 'abort', 'route'].includes(mode) ? 0 : 1);
    if (rescued) assert.deepEqual(calls.slice(-2), ['probe-standard', 'play-standard']);
    if (mode !== 'ok') assert.equal(pc.getCachedVerifiedUrl('load'), null);
  }
});

test('官方标准音质补查先验后播，不写高音质缓存，实测码率更新后保留临时音质说明', async () => {
  const { buildPlaybackMeta, withAndroidStreamQuality } = await import('../src/renderer/utils/playbackMeta.ts');
  for (const allowed of [true, false]) {
    const pc = new PlaybackSourceCoordinator();
    const calls = [];
    const cacheKey = 'official-standard|higher';
    const candidate = {
      url: 'https://example.invalid/standard.mp3', source: 'official', strategy: 'official-standard',
      temporaryDowngrade: true, requestedQuality: 'higher', effectiveQuality: 'standard'
    };
    const outcome = await pc.playWithVerificationAndFallback({
      cacheKey, expectedDurationMs: 258866, budgetMs: 2500, fallbackProviders: [],
      officialProvider: { key: 'official', isOfficial: true, resolve: async () => candidate },
      probeUrl: async () => { calls.push('probe'); return allowed; },
      startPlayer: async () => { calls.push('play'); }
    });
    assert.deepEqual(calls, allowed ? ['probe', 'play'] : ['probe']);
    assert.equal(Boolean(outcome.winner), allowed);
    if (allowed) {
      assert.equal(outcome.skippedProbe, false, 'official-standard executed probeUrl and must report skippedProbe=false');
    }
    assert.equal(pc.getCachedVerifiedUrl(cacheKey), null);
  }
  // Even when official is marked stable, official-standard still probes and reports skippedProbe=false,
  // whereas normal stable official links still skip probing and report skippedProbe=true.
  const stablePc = new PlaybackSourceCoordinator();
  stablePc.recordOfficialSuccess();
  assert.equal(stablePc.isOfficialSourceStable(), true);
  let standardProbes = 0;
  const standardOutcome = await stablePc.playWithVerificationAndFallback({
    cacheKey: 'official-standard-stable|higher',
    expectedDurationMs: 258866,
    budgetMs: 2500,
    fallbackProviders: [],
    officialProvider: {
      key: 'official',
      isOfficial: true,
      resolve: async () => ({
        url: 'https://example.invalid/standard-stable.mp3',
        source: 'official',
        strategy: 'official-standard',
        temporaryDowngrade: true,
        requestedQuality: 'higher',
        effectiveQuality: 'standard'
      })
    },
    probeUrl: async () => {
      standardProbes += 1;
      return true;
    },
    startPlayer: async () => {}
  });
  assert.equal(standardOutcome.outcome, 'playing');
  assert.equal(standardProbes, 1);
  assert.equal(standardOutcome.skippedProbe, false);

  let normalProbes = 0;
  const normalOutcome = await stablePc.playWithVerificationAndFallback({
    cacheKey: 'official-normal-stable|higher',
    expectedDurationMs: 258866,
    budgetMs: 2500,
    fallbackProviders: [],
    officialProvider: {
      key: 'official',
      isOfficial: true,
      resolve: async () => ({
        url: 'https://example.invalid/normal-stable.mp3',
        source: 'official'
      })
    },
    probeUrl: async () => {
      normalProbes += 1;
      return true;
    },
    startPlayer: async () => {}
  });
  assert.equal(normalOutcome.outcome, 'playing');
  assert.equal(normalProbes, 0);
  assert.equal(normalOutcome.skippedProbe, true);
  const info = { br: 128000, rawSource: 'official', temporaryDowngrade: true, effectiveQuality: 'standard' };
  assert.match(buildPlaybackMeta(info).qualityLabel, /弱网降档/);
  const meta = buildPlaybackMeta({ ...info, standardReplacement: true });
  const measured = withAndroidStreamQuality(meta, { instanceId: 1, songId: '123', bitrate: 128000, source: 'official' }, 1, 123);
  assert.match(measured.qualityLabel, /临时标准音质/);
  assert.doesNotMatch(measured.qualityLabel, /弱网/);
});

test('同曲标准音质查询反馈明确拒绝或试听，错歌、切歌、取消的结果不得更新提示', async () => {
  const first = { code: 200, data: [{ id: 123, url: null, time: 52000, freeTrialInfo: {} }] };
  for (const [response, expected, stop] of [
    [first, 'official-trial'],
    [{ code: 301 }, 'login-expired'],
    [{ code: 403, data: [] }, 'official-unavailable'],
    [{ code: 200, data: [{ id: '123', code: -110 }] }, 'account-restricted'],
    [{ code: 200, data: [{ id: 456, code: -110 }] }, null],
    [{ code: 200, data: [{ id: 123, code: -110 }, { id: 456 }] }, null],
    [{ code: 401 }, null, 'abort'],
    [{ code: 401 }, null, 'switch']
  ]) {
    const controller = new AbortController();
    let current = true;
    const notices = [];
    const check = createOfficialStandardCheck(123, 276338, 'higher', () => current,
      data => notices.push(classifyOfficialUrlResponse(data, 276338)));
    const result = await check(first, controller.signal, 3100, async () => {
      if (stop === 'abort') controller.abort();
      if (stop === 'switch') current = false;
      return response;
    });
    assert.equal(result, null);
    assert.deepEqual(notices, expected ? [expected] : []);
  }
});

test('状态码优先于附带的试听片段，超时提供重试，取消不冒充超时', () => {
  const trial = { url: null, freeTrialInfo: { start: 0, end: 52 } };
  for (const [code, reason] of [[301, 'login-expired'], [401, 'login-expired'],
    [403, 'official-unavailable'], [408, 'timeout'], [504, 'timeout']]) {
    assert.equal(classifyOfficialUrlResponse({ code, data: [trial] }), reason);
    assert.equal(classifyOfficialResolveError({ response: { status: code } }), reason);
  }
  assert.equal(classifyOfficialUrlResponse({ code: 200, data: [{ ...trial, code: -110 }] }), 'account-restricted');
  assert.equal(classifyOfficialResolveError({ code: 'ERR_CANCELED' }), null);
  assert.equal(classifyOfficialResolveError({ name: 'AbortError', code: 'ECONNABORTED' }), null);
  for (const code of ['ECONNABORTED', 'ETIMEDOUT']) {
    const evidence = classifyOfficialResolveError({ code });
    const banner = resolveTerminalPlaybackFailure({ outcome: 'no-source', officialEvidence: evidence });
    const notice = resolvePlaybackNoticeModel({ trackId: 123, isBuffering: false, playLoading: false, banner });
    assert.equal(banner.status, 'timeout');
    assert.equal(notice.showRetry, true);
    assert.match(notice.message, /超时/);
  }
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

test('R49 假时钟复现 R48 #27：GD 占长槽时首个独立平台获得 700ms 有界余量并在首轮校验起播，不跳过探测或试听拦截', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1797826646875 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  // 1) 正例：official +1825ms 返回 null；pyncmd 占长槽挂起；kuwo 2572ms 返回合法 URL -> 首轮直接起播，无轮换、无重试
  {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    const receivedTimeouts = {};
    const probeCalls = [];
    let startCalledWith = null;

    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-27-repro',
      budgetMs: 10000,
      expectedDurationMs: 331720,
      officialProvider: {
        key: 'official',
        isOfficial: true,
        resolve: ({ timeoutMs }) => {
          started.push('official');
          receivedTimeouts.official = timeoutMs;
          return new Promise((resolve) => setTimeout(() => resolve(null), 1825));
        }
      },
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: ({ signal, timeoutMs }) => {
            started.push('pyncmd');
            receivedTimeouts.pyncmd = timeoutMs;
            return new Promise((resolve) => {
              signal.addEventListener('abort', () => resolve(null), { once: true });
            });
          }
        },
        {
          key: 'gdmusic',
          resolve: ({ timeoutMs }) => {
            started.push('gdmusic');
            receivedTimeouts.gdmusic = timeoutMs;
            return Promise.resolve(null);
          }
        },
        {
          key: 'kuwo',
          resolve: ({ signal, timeoutMs }) => {
            started.push('kuwo');
            receivedTimeouts.kuwo = timeoutMs;
            return new Promise((resolve) => {
              const id = setTimeout(() => {
                resolve({
                  url: 'https://kuwo.example/clair-de-lune.mp3',
                  source: 'kuwo',
                  platform: 'kuwo',
                  time: 335699
                });
              }, 2572);
              signal.addEventListener('abort', () => {
                clearTimeout(id);
                resolve(null);
              }, { once: true });
            });
          }
        },
        {
          key: 'kugou',
          resolve: async ({ timeoutMs }) => {
            started.push('kugou');
            receivedTimeouts.kugou = timeoutMs;
            return null;
          }
        },
        {
          key: 'migu',
          resolve: async ({ timeoutMs }) => {
            started.push('migu');
            receivedTimeouts.migu = timeoutMs;
            return null;
          }
        }
      ],
      probeUrl: async (url) => {
        probeCalls.push(url);
        return true;
      },
      startPlayer: async (cand) => {
        startCalledWith = cand.source;
      }
    });

    await flushMicrotasks();
    assert.deepEqual(started, ['official', 'pyncmd']);
    t.mock.timers.tick(1825);
    await flushMicrotasks();
    assert.deepEqual(started, ['official', 'pyncmd', 'kuwo']);
    assert.equal(receivedTimeouts.kuwo, 3200);

    // 超过旧 2500ms 阈值仍不得提前轮换到 kugou
    t.mock.timers.tick(2500);
    await flushMicrotasks();
    assert.deepEqual(started, ['official', 'pyncmd', 'kuwo']);

    // 第 2572ms（总计 4397ms）酷我返回并经探测校验起播
    t.mock.timers.tick(72);
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.equal(res.maxObservedConcurrency, 2);
    assert.equal(startCalledWith, 'kuwo');
    assert.deepEqual(probeCalls, ['https://kuwo.example/clair-de-lune.mp3']);
    assert.deepEqual(started, ['official', 'pyncmd', 'kuwo']);
    assert.deepEqual(pc.recentTimings(), [{
      outcome: 'playing',
      firstStartMs: 4397,
      elapsedMs: 4397,
      rotations: 0,
      retry: false,
      fromCache: false
    }]);
  }

  // 2) 不跳过试听拦截或探测校验：有界余量命中的独立源若返回试听短片或 probe=false，必须继续拒绝并切源
  {
    const pc = new PlaybackSourceCoordinator();
    const events = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-no-skip-validation',
      budgetMs: 10000,
      expectedDurationMs: 240000,
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: ({ signal }) => new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(null), { once: true });
          })
        },
        {
          key: 'kuwo',
          resolve: ({ signal }) => new Promise((resolve) => {
            const id = setTimeout(() => {
              events.push('kuwo-returned-trial');
              resolve({
                url: 'https://kuwo.example/trial.mp3',
                source: 'kuwo',
                platform: 'kuwo',
                time: 45000
              });
            }, 2572);
            signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
          })
        },
        {
          key: 'kugou',
          resolve: async () => {
            events.push('kugou-resolved');
            return {
              url: 'https://kugou.example/full.mp3',
              source: 'kugou',
              platform: 'kugou',
              time: 240000
            };
          }
        }
      ],
      probeUrl: async (url) => {
        events.push(`probe:${url}`);
        return url.includes('kugou');
      },
      startPlayer: async (cand) => {
        events.push(`play:${cand.source}`);
      }
    });
    await flushMicrotasks();
    t.mock.timers.tick(2572);
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kugou');
    assert.equal(events.includes('kuwo-returned-trial'), true);
    assert.equal(events.includes('play:kuwo'), false);
    assert.equal(events.includes('play:kugou'), true);
  }
});

test('R49 硬慢源仍轮换且余量仅限单次短槽，显式无源立即释放，取消清理全部任务与计时器', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 20_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  // A) kuwo 硬慢超过 3200ms -> 3200ms 轮换至 kugou；kugou 仅拿 2500ms，不复用余量
  {
    const pc = new PlaybackSourceCoordinator();
    const timeouts = {};
    const events = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-hard-slow',
      budgetMs: 10000,
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: ({ signal }) => new Promise((resolve) => {
            events.push('start-pyncmd');
            signal.addEventListener('abort', () => resolve(null), { once: true });
          })
        },
        {
          key: 'kuwo',
          resolve: ({ signal, timeoutMs }) => new Promise((resolve) => {
            events.push('start-kuwo');
            timeouts.kuwo = timeoutMs;
            signal.addEventListener('abort', () => {
              events.push('abort-kuwo');
              resolve(null);
            }, { once: true });
          })
        },
        {
          key: 'kugou',
          resolve: ({ signal, timeoutMs }) => new Promise((resolve) => {
            events.push('start-kugou');
            timeouts.kugou = timeoutMs;
            const id = setTimeout(() => resolve({
              url: 'https://kugou.example/ok.mp3',
              source: 'kugou',
              platform: 'kugou',
              time: 200000
            }), 50);
            signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
          })
        },
        {
          key: 'migu',
          resolve: async () => null
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });

    await flushMicrotasks();
    assert.equal(timeouts.kuwo, 3200);
    t.mock.timers.tick(3199);
    await flushMicrotasks();
    assert.equal(events.includes('start-kugou'), false);

    t.mock.timers.tick(1);
    await flushMicrotasks();
    assert.equal(events.includes('abort-kuwo'), true);
    assert.equal(events.includes('start-kugou'), true);
    assert.equal(timeouts.kugou, 2500);

    t.mock.timers.tick(50);
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kugou');
    assert.equal(res.maxObservedConcurrency, 2);
    assert.equal(pc.recentTimings()[0].rotations, 1);
  }

  // B) 获余量的 kuwo 若在 300ms 明确返回 null，立刻释放并发位启动 kugou，不空等 3200ms
  {
    const pc = new PlaybackSourceCoordinator();
    const starts = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-null-release',
      budgetMs: 10000,
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: ({ signal }) => new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(null), { once: true });
          })
        },
        {
          key: 'kuwo',
          resolve: ({ signal }) => new Promise((resolve) => {
            starts.push('kuwo');
            const id = setTimeout(() => resolve(null), 300);
            signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
          })
        },
        {
          key: 'kugou',
          resolve: async () => {
            starts.push('kugou');
            return { url: 'https://kugou.example/fast.mp3', source: 'kugou', platform: 'kugou', time: 200000 };
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    t.mock.timers.tick(300);
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kugou');
    assert.equal(res.elapsedMs, 300);
    assert.deepEqual(starts, ['kuwo', 'kugou']);
  }

  // C) 2700ms 外部取消 -> 立即中止 pyncmd 与 kuwo，不触发 kugou 或额外计时器
  {
    const pc = new PlaybackSourceCoordinator();
    const ac = new AbortController();
    const events = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-cancel-grace',
      budgetMs: 10000,
      externalSignal: ac.signal,
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: ({ signal }) => new Promise((resolve) => {
            events.push('start-pyncmd');
            signal.addEventListener('abort', () => { events.push('abort-pyncmd'); resolve(null); }, { once: true });
          })
        },
        {
          key: 'kuwo',
          resolve: ({ signal }) => new Promise((resolve) => {
            events.push('start-kuwo');
            signal.addEventListener('abort', () => { events.push('abort-kuwo'); resolve(null); }, { once: true });
          })
        },
        {
          key: 'kugou',
          resolve: async () => {
            events.push('start-kugou');
            return null;
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => assert.fail('cancelled must not start player')
    });
    await flushMicrotasks();
    t.mock.timers.tick(2700);
    ac.abort();
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'cancelled');
    assert.equal(events.includes('abort-pyncmd'), true);
    assert.equal(events.includes('abort-kuwo'), true);
    assert.equal(events.includes('start-kugou'), false);
    assert.equal(pc.recentTimings()[0].rotations, 0);
  }
});

test('R49 不全局延长 2500ms：非 GD 长槽、剩余预算不足、慢网 12s、手动保序与偏好优先级均保持原约束', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 30_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  // 1) 非 GD 长槽（migu 占长槽）-> kuwo 短槽保持 2500ms
  {
    const pc = new PlaybackSourceCoordinator();
    const timeouts = {};
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-nongd-patient',
      budgetMs: 10000,
      fallbackProviders: [
        { key: 'migu', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) },
        { key: 'kuwo', resolve: ({ signal, timeoutMs }) => { timeouts.kuwo = timeoutMs; return new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })); } },
        { key: 'kugou', resolve: async () => ({ url: 'https://kugou.example/ok.mp3', source: 'kugou', time: 200000 }) }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    assert.equal(timeouts.kuwo, 2500);
    t.mock.timers.tick(2500);
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kugou');
  }

  // 2) 剩余预算不足（official 耗去 5000ms，仅剩 5000ms < 5700ms）-> kuwo 短槽保持 2500ms
  {
    const pc = new PlaybackSourceCoordinator();
    const timeouts = {};
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-tight-budget',
      budgetMs: 10000,
      officialProvider: {
        key: 'official',
        isOfficial: true,
        resolve: () => new Promise((r) => setTimeout(() => r(null), 5000))
      },
      fallbackProviders: [
        { key: 'pyncmd', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) },
        { key: 'kuwo', resolve: ({ signal, timeoutMs }) => { timeouts.kuwo = timeoutMs; return new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })); } },
        { key: 'kugou', resolve: async () => ({ url: 'https://kugou.example/ok.mp3', source: 'kugou', time: 200000 }) }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    t.mock.timers.tick(5000);
    await flushMicrotasks();
    assert.equal(timeouts.kuwo, 2500);
    t.mock.timers.tick(2500);
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kugou');
  }

  // 3) 慢网 12s 预算 -> baseRotateMs=4000ms，不得再叠 700ms 成 4700ms
  {
    const pc = new PlaybackSourceCoordinator();
    const timeouts = {};
    const ac = new AbortController();
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-slownet-12s',
      budgetMs: 12000,
      externalSignal: ac.signal,
      fallbackProviders: [
        { key: 'pyncmd', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) },
        { key: 'kuwo', resolve: ({ signal, timeoutMs }) => { timeouts.kuwo = timeoutMs; return new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })); } },
        { key: 'kugou', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    assert.equal(timeouts.kuwo, 4000);
    ac.abort();
    await flushMicrotasks();
    assert.equal((await job).outcome, 'cancelled');
  }

  // 4) 手动保序与首选记忆优先级不变
  {
    const pc = new PlaybackSourceCoordinator();
    const manualOrder = [];
    const ac = new AbortController();
    const manualJob = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-manual-order',
      budgetMs: 10000,
      preserveSourceOrder: true,
      preferredFallbackKey: 'migu',
      externalSignal: ac.signal,
      fallbackProviders: [
        { key: 'pyncmd', resolve: ({ signal }) => { manualOrder.push('pyncmd'); return new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })); } },
        { key: 'kuwo', resolve: ({ signal }) => { manualOrder.push('kuwo'); return new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })); } },
        { key: 'migu', resolve: async () => { manualOrder.push('migu'); return null; } }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    assert.deepEqual(manualOrder, ['pyncmd', 'kuwo']);
    t.mock.timers.tick(5000);
    await flushMicrotasks();
    assert.deepEqual(manualOrder, ['pyncmd', 'kuwo']);
    ac.abort();
    await flushMicrotasks();
    assert.equal((await manualJob).outcome, 'cancelled');

    const prefOrder = [];
    const prefJob = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-preferred-order',
      budgetMs: 10000,
      preferredFallbackKey: 'migu',
      fallbackProviders: [
        { key: 'pyncmd', resolve: async () => { prefOrder.push('pyncmd'); return null; } },
        { key: 'migu', resolve: async () => { prefOrder.push('migu'); return { url: 'https://migu.example/ok.mp3', source: 'migu', time: 200000 }; } }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    assert.equal((await prefJob).winnerProviderKey, 'migu');
    assert.equal(prefOrder[0], 'migu');
  }
});

test('R49 超时重试 delivered 为空时不再置顶已超时 GD、避免同服务双压，且纯轮换不污染全局健康', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 40_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  // A) 首轮 pyncmd 挂起触发预算超时且 delivered 为空 -> 重试优先启动独立源 kuwo/kugou，不再把 pyncmd/gdmusic 置顶
  {
    const pc = new PlaybackSourceCoordinator();
    const round1 = [];
    const round2 = [];
    let attempt = 0;
    const make = (key, fn) => ({
      key,
      resolve: (ctx) => {
        const list = attempt === 0 ? round1 : round2;
        list.push(key);
        return fn(ctx);
      }
    });
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-retry-deprioritize-gd',
      budgetMs: 8000,
      canRetryTimeout: () => true,
      fallbackProviders: [
        make('pyncmd', ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true }))),
        make('gdmusic', () => Promise.resolve(null)),
        make('kuwo', () => {
          if (attempt === 0) return Promise.resolve(null);
          return Promise.resolve({ url: 'https://kuwo.example/retry-ok.mp3', source: 'kuwo', time: 200000 });
        }),
        make('kugou', ({ signal }) => {
          if (attempt === 0) return Promise.resolve(null);
          return new Promise((r) => {
            const id = setTimeout(() => r(null), 100);
            signal.addEventListener('abort', () => { clearTimeout(id); r(null); }, { once: true });
          });
        })
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });

    await flushMicrotasks();
    t.mock.timers.tick(8000);
    attempt = 1;
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.deepEqual(round2.slice(0, 2), ['kuwo', 'kugou']);
    assert.equal(round2.includes('pyncmd'), false);
    assert.equal(round2.includes('gdmusic'), false);
  }

  // B) 重试只剩同一 GD 服务（pyncmd + gdmusic，pyncmd 首轮超时）-> gdmusic 先跑，同服务最大并发严格为 1
  {
    const pc = new PlaybackSourceCoordinator();
    let inGd = 0;
    let maxGdInRetry = 0;
    const round2Starts = [];
    let inRetry = false;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-retry-no-double-gd',
      budgetMs: 8000,
      canRetryTimeout: () => true,
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: ({ signal }) => {
            if (inRetry) {
              round2Starts.push('pyncmd');
              inGd++;
              maxGdInRetry = Math.max(maxGdInRetry, inGd);
              return Promise.resolve(null).finally(() => { inGd--; });
            }
            return new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true }));
          }
        },
        {
          key: 'gdmusic',
          resolve: ({ signal }) => {
            if (!inRetry) return Promise.resolve(null);
            round2Starts.push('gdmusic');
            inGd++;
            maxGdInRetry = Math.max(maxGdInRetry, inGd);
            return new Promise((r) => {
              const id = setTimeout(() => {
                inGd--;
                r({ url: 'https://gd.example/ok.mp3', source: 'gdmusic', time: 200000 });
              }, 200);
              signal.addEventListener('abort', () => { clearTimeout(id); inGd--; r(null); }, { once: true });
            });
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    t.mock.timers.tick(8000);
    inRetry = true;
    await flushMicrotasks();
    assert.deepEqual(round2Starts, ['gdmusic']);
    assert.equal(maxGdInRetry, 1);
    t.mock.timers.tick(200);
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'gdmusic');
    assert.equal(maxGdInRetry, 1);
  }

  // C) 重试有可验证先验（健康 preferredFallbackKey）且首轮 pyncmd 超时 -> 重试先跑 migu
  {
    const pc = new PlaybackSourceCoordinator();
    const round2Starts = [];
    let attempt = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r49-retry-prior',
      budgetMs: 8000,
      preferredFallbackKey: 'migu',
      canRetryTimeout: () => true,
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: ({ signal }) => {
            if (attempt === 1) round2Starts.push('pyncmd');
            return new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true }));
          }
        },
        {
          key: 'migu',
          resolve: () => {
            if (attempt === 0) return Promise.resolve(null);
            round2Starts.push('migu');
            return Promise.resolve({ url: 'https://migu.example/ok.mp3', source: 'migu', time: 200000 });
          }
        }
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await flushMicrotasks();
    t.mock.timers.tick(8000);
    attempt = 1;
    await flushMicrotasks();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(round2Starts[0], 'migu');
  }

  // D) 纯短槽轮换（连续 3 次被 2500ms 轮换而非真实超时/故障）不得触发 gdstudio 冷却或降低 kuwo 全局偏好
  {
    const pc = new PlaybackSourceCoordinator();
    const failureCallbacks = [];
    for (let i = 0; i < 3; i++) {
      const job = pc.playWithVerificationAndFallback({
        cacheKey: `r49-pure-rot-gd-${i}`,
        budgetMs: 10000,
        onProviderFailure: (k) => failureCallbacks.push(k),
        fallbackProviders: [
          { key: 'migu', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) },
          { key: 'pyncmd', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) },
          { key: 'kugou', resolve: async () => ({ url: 'https://kugou.example/ok.mp3', source: 'kugou', time: 200000 }) }
        ],
        probeUrl: async () => true,
        startPlayer: async () => {}
      });
      await flushMicrotasks();
      t.mock.timers.tick(2500);
      await flushMicrotasks();
      assert.equal((await job).winnerProviderKey, 'kugou');
    }
    assert.deepEqual(failureCallbacks, []);
    const orderAfterRot = [];
    const checkGd = await pc.playWithVerificationAndFallback({
      cacheKey: 'r49-gd-not-cooled',
      preferredFallbackKey: 'pyncmd',
      fallbackProviders: [
        { key: 'migu', resolve: async () => { orderAfterRot.push('migu'); return null; } },
        { key: 'pyncmd', resolve: async () => { orderAfterRot.push('pyncmd'); return null; } }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    assert.equal(checkGd.outcome, 'no-source');
    assert.equal(orderAfterRot[0], 'pyncmd');

    const kuwoRotFailures = [];
    for (let i = 0; i < 3; i++) {
      const job = pc.playWithVerificationAndFallback({
        cacheKey: `r49-pure-rot-kuwo-${i}`,
        budgetMs: 10000,
        onProviderFailure: (k) => kuwoRotFailures.push(k),
        fallbackProviders: [
          { key: 'migu', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) },
          { key: 'kuwo', resolve: ({ signal }) => new Promise((r) => signal.addEventListener('abort', () => r(null), { once: true })) },
          { key: 'kugou', resolve: async () => ({ url: 'https://kugou.example/ok.mp3', source: 'kugou', time: 200000 }) }
        ],
        probeUrl: async () => true,
        startPlayer: async () => {}
      });
      await flushMicrotasks();
      t.mock.timers.tick(2500);
      await flushMicrotasks();
      assert.equal((await job).winnerProviderKey, 'kugou');
    }
    assert.deepEqual(kuwoRotFailures, []);
    const kuwoOrder = [];
    await pc.playWithVerificationAndFallback({
      cacheKey: 'r49-kuwo-not-demoted',
      preferredFallbackKey: 'kuwo',
      fallbackProviders: [
        { key: 'migu', resolve: async () => { kuwoOrder.push('migu'); return null; } },
        { key: 'kuwo', resolve: async () => { kuwoOrder.push('kuwo'); return null; } }
      ],
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    assert.equal(kuwoOrder[0], 'kuwo');
  }
});

test('R50 普通首发备用源装载卡顿时按 startCandidate 起算 2500ms 安全接管（含提前与迟到 standby），不触发永久失败或重复请求', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 50_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const flush = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  // 1) 提前到达的已验证不同 URL 备用源：kuwo 0ms 开始播放，800ms 过 probe，migu 1200ms 过 probe -> 仍须等到 2500ms（非 1200+2500）
  {
    const pc = new PlaybackSourceCoordinator();
    const starts = [];
    const failures = [];
    const resolveCalls = [];
    const uiStates = [];
    const phases = [];
    const origPlay = Promise.withResolvers();
    const kuwoProbe = Promise.withResolvers();
    const miguResolve = Promise.withResolvers();

    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r50-early-standby',
      budgetMs: 8000,
      expectedDurationMs: 220_000,
      onProviderFailure: (k) => failures.push(k),
      onStateChange: (s) => uiStates.push(s.status),
      onPhase: (p) => phases.push(p),
      canReplacePendingStart: (url) => url === 'https://kuwo.example/a.mp3',
      fallbackProviders: [
        {
          key: 'kuwo',
          resolve: async () => {
            resolveCalls.push('kuwo');
            return { url: 'https://kuwo.example/a.mp3', source: 'kuwo', platform: 'kuwo', time: 220_000 };
          }
        },
        {
          key: 'migu',
          resolve: () => {
            resolveCalls.push('migu');
            return miguResolve.promise;
          }
        }
      ],
      probeUrl: (url) => (url.includes('kuwo') ? kuwoProbe.promise : Promise.resolve(true)),
      startPlayer: async (cand, pos, signal) => {
        starts.push({ url: cand.url, pos, signal });
        if (cand.url.includes('kuwo')) {
          await origPlay.promise;
        }
      }
    });

    await flush();
    assert.equal(starts.length, 1);
    t.mock.timers.tick(800);
    kuwoProbe.resolve(true);
    await flush();

    t.mock.timers.tick(400); // t=1200ms
    miguResolve.resolve({ url: 'https://migu.example/b.mp3', source: 'migu', platform: 'migu', time: 220_000 });
    await flush();
    assert.equal(starts.length, 1);

    t.mock.timers.tick(1299); // t=2499ms
    await flush();
    assert.equal(starts.length, 1);
    assert.equal(starts[0].signal.aborted, false);

    t.mock.timers.tick(1); // t=2500ms（自 startCandidate 起算）
    await flush();
    assert.equal(starts.length, 2);
    assert.equal(starts[0].signal.aborted, true);
    assert.equal(starts[1].url, 'https://migu.example/b.mp3');

    const res = await job;
    // 旧首发迟到成功不得覆盖胜者或 UI
    origPlay.resolve();
    await flush();
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(res.elapsedMs, 2500);
    assert.equal(res.switchedAfterFailure, true);
    assert.equal(res.maxObservedConcurrency, 2);
    assert.equal(pc.getPendingStartTakeoverCount(), 1);
    assert.deepEqual(failures, []);
    assert.deepEqual(resolveCalls, ['kuwo', 'migu']);
    assert.equal(uiStates.filter((s) => s === 'playing').length, 1);
    assert.equal(phases.includes('switching'), true);
  }

  // 2) 迟到到达的已验证备用源（3200ms > 2500ms 门槛）-> 到齐后立即接管
  {
    const pc = new PlaybackSourceCoordinator();
    const starts = [];
    const origPlay = Promise.withResolvers();
    const miguResolve = Promise.withResolvers();

    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r50-late-standby',
      budgetMs: 8000,
      expectedDurationMs: 220_000,
      canReplacePendingStart: (url) => url === 'https://kuwo.example/slow.mp3',
      fallbackProviders: [
        {
          key: 'kuwo',
          resolve: async () => ({ url: 'https://kuwo.example/slow.mp3', source: 'kuwo', time: 220_000 })
        },
        {
          key: 'migu',
          resolve: () => miguResolve.promise
        }
      ],
      probeUrl: async () => true,
      startPlayer: async (cand, _pos, signal) => {
        starts.push({ url: cand.url, signal });
        if (cand.url.includes('kuwo')) await origPlay.promise;
      }
    });

    await flush();
    t.mock.timers.tick(3200);
    miguResolve.resolve({ url: 'https://migu.example/late-ok.mp3', source: 'migu', time: 220_000 });
    await flush();
    assert.equal(starts.length, 1);
    t.mock.timers.tick(1);
    await flush();
    const res = await job;
    origPlay.resolve();
    await flush();
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(starts[0].signal.aborted, true);
    assert.equal(pc.getPendingStartTakeoverCount(), 1);
    assert.equal(res.elapsedMs, 3201);
  }
});

test('R50 接管后旧首发迟到拒绝无未捕获异常，备用源起播失败继续回退剩余来源且并发<=2', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 60_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const flush = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  // A) 旧首发迟到 reject + 接管后不再回写 UI
  {
    const pc = new PlaybackSourceCoordinator();
    const origPlay = Promise.withResolvers();
    const uiStates = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r50-late-reject',
      budgetMs: 8000,
      onStateChange: (s) => uiStates.push(s.status),
      canReplacePendingStart: (url) => url === 'https://a.example/1.mp3',
      fallbackProviders: [
        { key: 'kuwo', resolve: async () => ({ url: 'https://a.example/1.mp3', source: 'kuwo', time: 200_000 }) },
        { key: 'migu', resolve: async () => ({ url: 'https://b.example/2.mp3', source: 'migu', time: 200_000 }) }
      ],
      probeUrl: async () => true,
      startPlayer: async (cand) => {
        if (cand.url.includes('a.example')) await origPlay.promise;
      }
    });
    await flush();
    t.mock.timers.tick(2500);
    await flush();
    const res = await job;
    origPlay.reject(new Error('late decode error'));
    await flush();
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(uiStates[uiStates.length - 1], 'playing');
    assert.equal(uiStates.filter((s) => s === 'playing').length, 1);
  }

  // B) 备用 migu 接管后 startPlayer 报错 -> 回退至第 3 路 kugou 胜出，不复用被弃 URL
  {
    const pc = new PlaybackSourceCoordinator();
    const starts = [];
    const origPlay = Promise.withResolvers();
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r50-standby-fail-fallthrough',
      budgetMs: 8000,
      canReplacePendingStart: (url) => url === 'https://a.example/1.mp3',
      fallbackProviders: [
        { key: 'kuwo', resolve: async () => ({ url: 'https://a.example/1.mp3', source: 'kuwo', time: 200_000 }) },
        { key: 'migu', resolve: async () => ({ url: 'https://b.example/2.mp3', source: 'migu', time: 200_000 }) },
        { key: 'kugou', resolve: async () => ({ url: 'https://c.example/3.mp3', source: 'kugou', time: 200_000 }) }
      ],
      probeUrl: async () => true,
      startPlayer: async (cand) => {
        starts.push(cand.url);
        if (cand.url.includes('a.example')) await origPlay.promise;
        if (cand.url.includes('b.example')) throw new Error('standby decode error');
      }
    });
    await flush();
    t.mock.timers.tick(2500);
    await flush();
    const res = await job;
    origPlay.resolve();
    await flush();
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kugou');
    assert.equal(res.maxObservedConcurrency <= 2, true);
    assert.deepEqual(starts, [
      'https://a.example/1.mp3',
      'https://b.example/2.mp3',
      'https://c.example/3.mp3'
    ]);
  }
});

test('R50 严格防误切换守卫：同 URL/未验证/桌面无原生严判/手选/非零进度/守卫拒切/取消/按时完成均不接管', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 70_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  const flush = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  const cases = [
    'same-url',
    'unverified-standby',
    'desktop-no-guard',
    'manual-order',
    'initial-seek',
    'live-nonzero-pos',
    'guard-false-at-deadline',
    'cancelled',
    'original-ready-before-2500'
  ];

  for (const mode of cases) {
    const pc = new PlaybackSourceCoordinator();
    const ac = new AbortController();
    const starts = [];
    const origPlay = Promise.withResolvers();
    let livePos = 0;

    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r50-guard-${mode}`,
      budgetMs: 8000,
      externalSignal: ac.signal,
      preserveSourceOrder: mode === 'manual-order',
      initialPositionSec: mode === 'initial-seek' ? 18 : 0,
      getPlayerPositionSec: () => livePos,
      canReplacePendingStart:
        mode === 'desktop-no-guard'
          ? undefined
          : (url) => mode !== 'guard-false-at-deadline' && url === 'https://a.example/1.mp3',
      fallbackProviders: [
        {
          key: 'kuwo',
          resolve: async () => ({ url: 'https://a.example/1.mp3', source: 'kuwo', time: 200_000 })
        },
        {
          key: 'migu',
          resolve: async () => ({
            url: mode === 'same-url' ? 'https://a.example/1.mp3' : 'https://b.example/2.mp3',
            source: 'migu',
            time: 200_000
          })
        }
      ],
      probeUrl: async (url) => !(mode === 'unverified-standby' && url.includes('b.example')),
      startPlayer: async (cand, _pos, signal) => {
        starts.push({ url: cand.url, signal });
        if (starts.length === 1) await origPlay.promise;
      }
    });

    await flush();
    if (mode === 'live-nonzero-pos') livePos = 1.2;
    if (mode === 'cancelled') ac.abort();
    if (mode === 'original-ready-before-2500') {
      t.mock.timers.tick(1200);
      origPlay.resolve();
      await flush();
    } else {
      t.mock.timers.tick(2600);
      await flush();
    }

    assert.equal(starts.length, 1, mode);
    assert.equal(pc.getPendingStartTakeoverCount(), 0, mode);
    if (mode !== 'original-ready-before-2500') {
      origPlay.resolve();
    }
    const res = await job;
    assert.equal(res.outcome, mode === 'cancelled' ? 'cancelled' : 'playing', mode);
    if (mode !== 'cancelled') {
      assert.equal(res.winnerProviderKey, 'kuwo', mode);
    }
  }
});

test('R51 真实生产 NativeHowl + AudioService + Coordinator：接管取消不悬置、零误停、隔离迟到事件并保护操作锁归属', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 80_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  const nativeHowlSrc = await readFile(
    new URL('../src/renderer/utils/bridge/nativeHowl.ts', import.meta.url),
    'utf8'
  );
  const nativeHowlJs = stripTypeScriptTypes(
    nativeHowlSrc.replace("import { isAndroid, isIOSNativeEnv } from './core';", 'const isAndroid = () => true, isIOSNativeEnv = () => false;')
  );
  const { NativeHowl, getActiveNativeHowl } = await import(
    'data:text/javascript;base64,' + Buffer.from(nativeHowlJs).toString('base64')
  );

  const audioSvcSrc = await readFile(
    new URL('../src/renderer/services/audioService.ts', import.meta.url),
    'utf8'
  );
  const sliceStart = audioSvcSrc.indexOf('export const isPlaybackCancelledError');
  const sliceEnd = audioSvcSrc.indexOf('export const audioService = new AudioService();');
  const audioSvcJs = stripTypeScriptTypes(
    audioSvcSrc.slice(sliceStart, sliceEnd).replace('export const isPlaybackCancelledError', 'const isPlaybackCancelledError')
  );

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const makeHarness = () => {
    const loads = [];
    const stops = [];
    const pauses = [];
    const storageData = new Map();
    const fakeLocalStorage = {
      getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
      setItem: (k, v) => storageData.set(k, String(v)),
      removeItem: (k) => storageData.delete(k)
    };
    let nativeState = { instanceId: 0, playing: false, position: 0 };
    const fakeWindow = {
      addEventListener: () => {},
      removeEventListener: () => {},
      AlgerAndroid: {
        audioLoad: (json) => {
          const parsed = JSON.parse(json);
          loads.push(parsed);
          nativeState = { instanceId: parsed.instanceId, playing: false, position: 0 };
        },
        audioStop: () => {
          stops.push(Date.now());
        },
        audioPause: () => {
          pauses.push(Date.now());
        },
        audioPlay: () => {
          nativeState.playing = true;
        },
        audioSeek: () => {},
        audioSetVolume: () => {},
        audioSetRate: () => {},
        audioGetState: () => JSON.stringify(nativeState),
        eqSetEnabled: () => {},
        eqSetBandGain: () => {}
      }
    };
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeLocalStorage });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });

    const factory = new Function(
      'Howl',
      'Howler',
      'isElectron',
      'isAndroid',
      'NativeHowl',
      'onAndroidEvent',
      'getNativeCapabilities',
      'syncNativeAudioEnhancement',
      'isAutoplayBlockedError',
      'isTruncatedAudioDuration',
      'isOfflineQuietError',
      'notifyPlaybackBufferingRetry',
      'showBottomToast',
      'createDesktopAudioGuard',
      'prepareDesktopAudio',
      'acknowledgeNativeFavoriteAction',
      'consumePendingNativeFavoriteActions',
      'isLocalFavoriteSupportedSong',
      'syncNativeMediaFavoriteState',
      audioSvcJs + '\nreturn { svc: new AudioService(), isPlaybackCancelledError };'
    );

    const { svc, isPlaybackCancelledError } = factory(
      class FakeHowl {},
      { ctx: null },
      false,
      () => true,
      NativeHowl,
      () => {},
      () => ({ supportsEq: false }),
      () => {},
      () => false,
      () => false,
      () => false,
      () => {},
      () => {},
      () => null,
      () => {},
      () => true,
      () => [],
      () => true,
      () => {}
    );

    const svcEvents = [];
    for (const evt of ['url_expired', 'loaderror', 'playerror', 'pause', 'play', 'load', 'end']) {
      svc.on(evt, (payload) => svcEvents.push({ evt, payload }));
    }

    return {
      svc,
      isPlaybackCancelledError,
      loads,
      stops,
      pauses,
      svcEvents,
      setNativeState: (s) => {
        nativeState = { ...nativeState, ...s };
      }
    };
  };

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };

  try {
    // 1) 端到端 R50 接管：首发 NativeHowl 永不回调 load/loaderror，取消后原 play() Promise 立即收尾、零 audioStop、迟到事件完全隔离
    {
      const h = makeHarness();
      const pc = new PlaybackSourceCoordinator();
      const failures = [];
      let play1Outcome = 'pending';
      let sound1 = null;
      let sound2 = null;
      const track = { id: 27682855, source: 'netease', name: 'Clair de lune', dt: 331720 };

      const job = pc.playWithVerificationAndFallback({
        cacheKey: 'r51-e2e-takeover',
        budgetMs: 8000,
        expectedDurationMs: 331720,
        onProviderFailure: (k) => failures.push(k),
        canReplacePendingStart: (url) => {
          const s = getActiveNativeHowl();
          if (!s || s.state() !== 'loading') return false;
          const st = JSON.parse(globalThis.window.AlgerAndroid.audioGetState());
          return st.instanceId === s.instanceId && st.playing === false && st.position === 0 && url.includes('kuwo');
        },
        fallbackProviders: [
          { key: 'kuwo', resolve: async () => ({ url: 'https://kuwo.example/a.mp3', source: 'kuwo', time: 331720 }) },
          { key: 'migu', resolve: async () => ({ url: 'https://migu.example/b.mp3', source: 'migu', time: 331720 }) }
        ],
        probeUrl: async () => true,
        startPlayer: async (cand, pos, signal) => {
          const p = h.svc.play(cand.url, track, true, pos, undefined, signal);
          if (cand.url.includes('kuwo')) {
            // 此时原生刚创建 instanceId 1，保存句柄用于后续注入迟到/交错事件
            sound1 = h.svc.getCurrentSound();
            p.then(
              () => { play1Outcome = 'resolved'; },
              (err) => { play1Outcome = h.isPlaybackCancelledError(err) ? 'cancelled' : `err:${err.message}`; }
            );
            await p;
            return;
          }
          sound2 = h.svc.getCurrentSound();
          // 模拟原生为新实例回传 loaded + play（先注入旧实例迟到事件，检验顺序交错不干扰新实例）
          sound1.handleNativeEvent({ type: 'loaderror', instanceId: sound1.instanceId, error: 'late old err' });
          sound1.handleNativeEvent({ type: 'loaded', instanceId: sound1.instanceId, duration: 331.72 });
          sound2.handleNativeEvent({ type: 'loaderror', instanceId: sound1.instanceId, error: 'stale id on active' });
          sound2.handleNativeEvent({ type: 'play', instanceId: sound1.instanceId });
          sound2.handleNativeEvent({ type: 'loaded', instanceId: sound2.instanceId, duration: 331.72 });
          sound2.handleNativeEvent({ type: 'play', instanceId: sound2.instanceId });
          h.setNativeState({ instanceId: sound2.instanceId, playing: true, position: 0.3 });
          await p;
        }
      });

      await flush();
      assert.equal(h.loads.length, 1);
      assert.equal(play1Outcome, 'pending');

      t.mock.timers.tick(2500);
      await flush();

      const res = await job;
      assert.equal(play1Outcome, 'cancelled', '旧首发原生 play() 在无 load/loaderror 回调下必须收尾为取消');
      assert.equal(res.outcome, 'playing');
      assert.equal(res.winnerProviderKey, 'migu');
      assert.equal(pc.getPendingStartTakeoverCount(), 1);
      assert.equal(h.stops.length, 0, '同曲接管取消不得向共享播放器发送无实例参数的 audioStop');
      assert.deepEqual(failures, []);
      assert.equal(h.svcEvents.filter((e) => e.evt === 'url_expired').length, 0);
      assert.equal(h.svcEvents.filter((e) => e.evt === 'loaderror').length, 0);
      assert.equal(h.svcEvents.filter((e) => e.evt === 'playerror').length, 0);
      assert.equal(h.svcEvents.filter((e) => e.evt === 'pause').length, 0);
      assert.equal(getActiveNativeHowl(), sound2);
      assert.equal(sound2.playing(), true);

      // 播放就绪后注入旧实例迟到事件及迟到 abort，不得暂停/停止正在播放的新声音
      sound2.handleNativeEvent({ type: 'pause', instanceId: sound1.instanceId });
      sound2.handleNativeEvent({ type: 'playerror', instanceId: sound1.instanceId, error: 'late' });
      assert.equal(sound2.playing(), true);
      assert.equal(h.stops.length, 0);
      assert.equal(h.pauses.length, 0);
    }

    // 2) 抢先取消 & 成功后取消：不发 audioLoad，也不停掉已成功播放的声音
    {
      const h = makeHarness();
      const track = { id: 101, source: 'netease', name: 'PreAbort', dt: 180000 };
      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        h.svc.play('https://a.example/pre.mp3', track, true, 0, undefined, preAborted.signal),
        (err) => h.isPlaybackCancelledError(err)
      );
      assert.equal(h.loads.length, 0);
      assert.equal(h.stops.length, 0);

      const postAbort = new AbortController();
      const pOk = h.svc.play('https://a.example/ok.mp3', track, true, 0, undefined, postAbort.signal);
      const sOk = h.svc.getCurrentSound();
      sOk.handleNativeEvent({ type: 'loaded', instanceId: sOk.instanceId, duration: 180 });
      sOk.handleNativeEvent({ type: 'play', instanceId: sOk.instanceId });
      await pOk;
      postAbort.abort();
      await flush();
      assert.equal(sOk.playing(), true);
      assert.equal(h.stops.length, 0);
      assert.equal(h.pauses.length, 0);
    }

    // 3) 连续切歌（1->2->3）+ 新锁所有权保护 + 显式暂停/停止保留既有语义
    {
      const h = makeHarness();
      const mkTrack = (id) => ({ id, source: 'netease', name: `T${id}`, dt: 180000 });
      const results = [];

      const p1 = h.svc.play('https://a.example/1.mp3', mkTrack(1), true, 0).then(
        () => results.push('1:ok'),
        (e) => results.push(h.isPlaybackCancelledError(e) ? '1:cancel' : '1:err')
      );
      assert.equal(h.svc.hasOperationLock(), true);

      const p2 = h.svc.play('https://a.example/2.mp3', mkTrack(2), true, 0).then(
        () => results.push('2:ok'),
        (e) => results.push(h.isPlaybackCancelledError(e) ? '2:cancel' : '2:err')
      );
      await p1;
      // 第 1 首 finally 执行完毕后，不得误释放第 2 首持有的操作锁
      assert.equal(h.svc.hasOperationLock(), true);

      const p3 = h.svc.play('https://a.example/3.mp3', mkTrack(3), true, 0);
      const s3 = h.svc.getCurrentSound();
      await p2;
      assert.equal(h.svc.hasOperationLock(), true);
      assert.equal(h.stops.length, 0);

      s3.handleNativeEvent({ type: 'loaded', instanceId: s3.instanceId, duration: 180 });
      s3.handleNativeEvent({ type: 'play', instanceId: s3.instanceId });
      await p3;
      await flush();
      assert.equal(h.svc.hasOperationLock(), false);
      assert.deepEqual(results, ['1:cancel', '2:cancel']);

      // 显式暂停发 audioPause；显式停止会取消待加载请求并发 audioStop
      h.svc.pause();
      assert.equal(h.pauses.length, 1);

      const p4 = h.svc.play('https://a.example/4.mp3', mkTrack(4), true, 0).then(
        () => '4:ok',
        (e) => (h.isPlaybackCancelledError(e) ? '4:cancel' : '4:err')
      );
      h.svc.stop();
      assert.equal(await p4, '4:cancel');
      // 既有显式 stop() 语义依次调用 currentSound.stop() 与 unload()，在 active 时各发一次 audioStop（2 次）
      assert.equal(h.stops.length, 2);
      assert.equal(h.svc.hasOperationLock(), false);
    }
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else delete globalThis.localStorage;
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    else delete globalThis.navigator;
  }
});

test('R89 显式 stop 与按实例取消语义：兼容新旧桥、挂起/已载入及过期实例交错且不误停新实例', async () => {
  const nativeHowlSrc = await readFile(
    new URL('../src/renderer/utils/bridge/nativeHowl.ts', import.meta.url),
    'utf8'
  );
  const nativeHowlJs = stripTypeScriptTypes(
    nativeHowlSrc.replace("import { isAndroid, isIOSNativeEnv } from './core';", 'const isAndroid = () => true, isIOSNativeEnv = () => false;')
  );
  const { NativeHowl, getActiveNativeHowl } = await import(
    'data:text/javascript;base64,' + Buffer.from(nativeHowlJs).toString('base64')
  );

  const audioSvcSrc = await readFile(
    new URL('../src/renderer/services/audioService.ts', import.meta.url),
    'utf8'
  );
  const sliceStart = audioSvcSrc.indexOf('export const isPlaybackCancelledError');
  const sliceEnd = audioSvcSrc.indexOf('export const audioService = new AudioService();');
  const audioSvcJs = stripTypeScriptTypes(
    audioSvcSrc.slice(sliceStart, sliceEnd).replace('export const isPlaybackCancelledError', 'const isPlaybackCancelledError')
  );

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  const makeBridgeHarness = ({ withCancelMethod }) => {
    const loads = [];
    const stops = [];
    const cancels = [];
    const storageData = new Map();
    const fakeLocalStorage = {
      getItem: (k) => (storageData.has(k) ? storageData.get(k) : null),
      setItem: (k, v) => storageData.set(k, String(v)),
      removeItem: (k) => storageData.delete(k)
    };
    const bridge = {
      audioLoad: (json) => { loads.push(JSON.parse(json)); },
      audioStop: () => { stops.push(stops.length + 1); },
      audioPause: () => {},
      audioPlay: () => {},
      audioSeek: () => {},
      audioSetVolume: () => {},
      audioSetRate: () => {},
      audioGetState: () => JSON.stringify({ instanceId: loads.at(-1)?.instanceId ?? 0, playing: false, position: 0 }),
      eqSetEnabled: () => {},
      eqSetBandGain: () => {}
    };
    if (withCancelMethod) {
      bridge.audioCancelPendingLoad = (instanceId, songId) => {
        cancels.push({ instanceId, songId: String(songId) });
      };
    }
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { addEventListener: () => {}, removeEventListener: () => {}, AlgerAndroid: bridge }
    });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: fakeLocalStorage });
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });

    const factory = new Function(
      'Howl', 'Howler', 'isElectron', 'isAndroid', 'NativeHowl', 'onAndroidEvent',
      'getNativeCapabilities', 'syncNativeAudioEnhancement', 'isAutoplayBlockedError',
      'isTruncatedAudioDuration', 'isOfflineQuietError', 'notifyPlaybackBufferingRetry',
      'showBottomToast', 'createDesktopAudioGuard', 'prepareDesktopAudio',
      'acknowledgeNativeFavoriteAction', 'consumePendingNativeFavoriteActions',
      'isLocalFavoriteSupportedSong', 'syncNativeMediaFavoriteState',
      audioSvcJs + '\nreturn { svc: new AudioService(), isPlaybackCancelledError };'
    );
    const { svc, isPlaybackCancelledError } = factory(
      class DummyHowl {}, { autoSuspend: false }, false, () => true, NativeHowl, () => {},
      () => ({ supportsEq: false }), () => {}, () => false, () => false, () => false,
      () => {}, () => {}, () => ({ start() {}, release() {} }), () => {},
      () => {}, () => [], () => false, () => {}
    );
    return { svc, isPlaybackCancelledError, loads, stops, cancels };
  };

  const mkTrack = (id) => ({ id, name: `track-${id}`, source: 'netease', dt: 180_000, ar: [{ name: 'artist' }] });

  try {
    // 1. 旧桥（无 audioCancelPendingLoad）挂起加载 + 显式 stop() -> 必须发 audioStop、取消 promise、释放锁并置空 activeNativeHowl
    const oldH = makeBridgeHarness({ withCancelMethod: false });
    const oldPending = oldH.svc.play('https://a.example/old.mp3', mkTrack(101), true, 0).then(
      () => 'ok',
      (e) => (oldH.isPlaybackCancelledError(e) ? 'cancel' : 'err')
    );
    oldH.svc.stop();
    assert.equal(await oldPending, 'cancel');
    assert.equal(oldH.stops.length, 2);
    assert.equal(oldH.cancels.length, 0);
    assert.equal(oldH.svc.hasOperationLock(), false);
    assert.equal(getActiveNativeHowl(), null);

    // 2. 新桥（有 audioCancelPendingLoad）挂起加载 + 显式 stop() -> 即使原生已 READY 未回调，也必须发 audioStop 而非用 cancelPendingLoad 吞掉停止
    const newH = makeBridgeHarness({ withCancelMethod: true });
    const newPending = newH.svc.play('https://a.example/new.mp3', mkTrack(102), true, 0).then(
      () => 'ok',
      (e) => (newH.isPlaybackCancelledError(e) ? 'cancel' : 'err')
    );
    newH.svc.stop();
    assert.equal(await newPending, 'cancel');
    assert.equal(newH.stops.length, 2);
    assert.equal(newH.cancels.length, 0);
    assert.equal(newH.svc.hasOperationLock(), false);
    assert.equal(getActiveNativeHowl(), null);

    // 3. 新桥切歌（A 挂起 -> B 接管）与 AbortSignal 取消 -> 精确按实例调用 audioCancelPendingLoad，零全局 audioStop
    const switchH = makeBridgeHarness({ withCancelMethod: true });
    const pA = switchH.svc.play('https://a.example/a.mp3', mkTrack(201), true, 0).then(
      () => 'a:ok',
      (e) => (switchH.isPlaybackCancelledError(e) ? 'a:cancel' : 'a:err')
    );
    const sA = switchH.svc.getCurrentSound();
    const acB = new AbortController();
    const pB = switchH.svc.play('https://a.example/b.mp3', mkTrack(202), true, 0, undefined, acB.signal).then(
      () => 'b:ok',
      (e) => (switchH.isPlaybackCancelledError(e) ? 'b:cancel' : 'b:err')
    );
    const sB = switchH.svc.getCurrentSound();
    assert.equal(await pA, 'a:cancel');
    assert.equal(switchH.stops.length, 0);
    assert.deepEqual(switchH.cancels, [{ instanceId: sA.instanceId, songId: '201' }]);

    // 过期实例 A 调用 stop/unload/cancelPendingLoad 绝不能停掉或影响当前已接管的新实例 B
    sA.stop();
    sA.unload();
    sA.cancelPendingLoad();
    assert.equal(switchH.stops.length, 0);
    assert.equal(getActiveNativeHowl(), sB);

    // Coordinator AbortSignal 取消挂起的 B -> 精确取消 B，零全局 audioStop
    acB.abort();
    assert.equal(await pB, 'b:cancel');
    assert.equal(switchH.stops.length, 0);
    assert.deepEqual(switchH.cancels, [
      { instanceId: sA.instanceId, songId: '201' },
      { instanceId: sB.instanceId, songId: '202' }
    ]);
    assert.equal(switchH.svc.hasOperationLock(), false);

    // 4. 已载入并播放的实例 + 显式 stop() -> 发送 audioStop、置空 activeNativeHowl、释放锁
    const loadedH = makeBridgeHarness({ withCancelMethod: true });
    const pLoaded = loadedH.svc.play('https://a.example/loaded.mp3', mkTrack(301), true, 0);
    const sLoaded = loadedH.svc.getCurrentSound();
    sLoaded.handleNativeEvent({ type: 'loaded', instanceId: sLoaded.instanceId, duration: 180 });
    sLoaded.handleNativeEvent({ type: 'play', instanceId: sLoaded.instanceId });
    await pLoaded;
    loadedH.svc.stop();
    assert.equal(loadedH.stops.length, 2);
    assert.equal(loadedH.cancels.length, 0);
    assert.equal(loadedH.svc.hasOperationLock(), false);
    assert.equal(getActiveNativeHowl(), null);
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
    else delete globalThis.window;
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage);
    else delete globalThis.localStorage;
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator);
    else delete globalThis.navigator;
  }
});

test('R98 GD 中性跳过后允许后发独立源一次性获得 4300ms 窗口，108493/3382908505 首轮命中 migu 且保留另一路 2500ms 轮转', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 500_000 });
  const { PlaybackSourceCoordinator, POST_NEUTRAL_GD_INDEPENDENT_WINDOW_MS } = await import(
    '../src/renderer/services/playbackSourceCoordinator.ts'
  );
  assert.equal(POST_NEUTRAL_GD_INDEPENDENT_WINDOW_MS, 4300);

  const flush = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const makeProvider = (key, planFn, log, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal, forceRefresh, timeoutMs, markNeutralSkip }) =>
      new Promise((resolve) => {
        const entry = {
          key,
          forceRefresh: Boolean(forceRefresh),
          timeoutMs,
          aborted: false,
          result: 'pending'
        };
        log.push(entry);
        const spec = planFn(entry);
        const id = setTimeout(() => {
          if (signal.aborted) return;
          if (spec.neutral) markNeutralSkip?.();
          entry.result = spec.candidate ? 'ok' : 'null';
          resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(id);
            entry.aborted = true;
            entry.result = 'aborted';
            resolve(null);
          },
          { once: true }
        );
      })
  });
  const advanceTo = async (job, steps) => {
    await flush();
    for (const ms of steps) {
      t.mock.timers.tick(ms);
      await flush();
    }
    return await job;
  };

  // 1) Track 108493 simulated timeline: pyncmd neutral skip 89ms, kuwo fails 3453ms (rotated at 2500ms), migu ok 2719ms
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r98-108493',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      canRetryTimeout: () => true,
      officialProvider: makeProvider('official', () => ({ delayMs: 236 }), log, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 89, neutral: true }), log),
        makeProvider('kuwo', () => ({ delayMs: 3453 }), log),
        makeProvider('migu', () => ({
          delayMs: 2719,
          candidate: { url: 'https://migu.example/108493.mp3', source: 'migu', platform: 'migu', time: 247507 }
        }), log),
        makeProvider('gdmusic', () => ({ delayMs: 3000 }), log),
        makeProvider('kugou', () => ({ delayMs: 931 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceTo(job, [89, 147, 2353, 366]);
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(res.maxObservedConcurrency, 2);
    assert.equal(res.elapsedMs, 2955);
    assert.equal(pc.getPostNeutralGdWindowGrantCount(), 1);
    assert.equal(pc.getPostNeutralGdWindowWinCount(), 1);
    const kuwoCall = log.find((c) => c.key === 'kuwo');
    const miguCalls = log.filter((c) => c.key === 'migu');
    assert.equal(kuwoCall.timeoutMs, 2500);
    assert.equal(kuwoCall.aborted, true);
    assert.equal(miguCalls.length, 1);
    assert.equal(miguCalls[0].forceRefresh, false);
    assert.equal(miguCalls[0].timeoutMs, 4300);
  }

  // 2) Track 3382908505 simulated timeline: pyncmd neutral skip 98ms, migu ok 3847ms in round 1
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r98-3382908505',
      expectedDurationMs: 185040,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      canRetryTimeout: () => true,
      officialProvider: makeProvider('official', () => ({ delayMs: 228 }), log, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 98, neutral: true }), log),
        makeProvider('kuwo', () => ({ delayMs: 3100 }), log),
        makeProvider('migu', () => ({
          delayMs: 3847,
          candidate: { url: 'https://migu.example/3382908505.mp3', source: 'migu', platform: 'migu', time: 185040 }
        }), log),
        makeProvider('gdmusic', () => ({ delayMs: 45, neutral: true }), log),
        makeProvider('kugou', () => ({ delayMs: 1004 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceTo(job, [98, 130, 2370, 45, 1004, 428]);
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(res.maxObservedConcurrency, 2);
    assert.equal(res.elapsedMs, 4075);
    assert.equal(pc.getPostNeutralGdWindowGrantCount(), 1);
    assert.equal(pc.getPostNeutralGdWindowWinCount(), 1);
    const miguCalls = log.filter((c) => c.key === 'migu');
    assert.equal(miguCalls.length, 1);
    assert.equal(miguCalls[0].forceRefresh, false);
    assert.equal(miguCalls[0].timeoutMs, 4300);
    assert.equal(log.find((c) => c.key === 'kuwo').timeoutMs, 2500);
  }

  // 3) Symmetric migu -> kuwo order: kuwo gets 4300ms while migu keeps 2500ms
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r98-symmetric-kuwo',
      expectedDurationMs: 220000,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 200 }), log, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 90, neutral: true }), log),
        makeProvider('migu', () => ({ delayMs: 3600 }), log),
        makeProvider('kuwo', () => ({
          delayMs: 3400,
          candidate: { url: 'https://kuwo.example/sym.mp3', source: 'kuwo', platform: 'kuwo', time: 220000 }
        }), log),
        makeProvider('kugou', () => ({ delayMs: 1200 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceTo(job, [90, 110, 2390, 1010]);
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.equal(log.find((c) => c.key === 'migu').timeoutMs, 2500);
    assert.equal(log.find((c) => c.key === 'kuwo').timeoutMs, 4300);
    assert.equal(pc.getPostNeutralGdWindowGrantCount(), 1);
    assert.equal(pc.getPostNeutralGdWindowWinCount(), 1);
  }

  // 4) Fast path unchanged & exhausted 4300ms window still rotates to kugou
  {
    const pcFast = new PlaybackSourceCoordinator();
    const logFast = [];
    const fastJob = pcFast.playWithVerificationAndFallback({
      cacheKey: 'r98-fast',
      expectedDurationMs: 220000,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      officialProvider: makeProvider('official', () => ({ delayMs: 150 }), logFast, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 80, neutral: true }), logFast),
        makeProvider('kuwo', () => ({ delayMs: 2500 }), logFast),
        makeProvider('migu', () => ({
          delayMs: 280,
          candidate: { url: 'https://migu.example/fast.mp3', source: 'migu', platform: 'migu', time: 220000 }
        }), logFast),
        makeProvider('kugou', () => ({ delayMs: 1000 }), logFast)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const fastRes = await advanceTo(fastJob, [80, 70, 280]);
    assert.equal(fastRes.outcome, 'playing');
    assert.equal(fastRes.winnerProviderKey, 'migu');
    assert.equal(fastRes.elapsedMs, 430);

    const pcExhaust = new PlaybackSourceCoordinator();
    const logExhaust = [];
    const exhaustJob = pcExhaust.playWithVerificationAndFallback({
      cacheKey: 'r98-exhaust',
      expectedDurationMs: 220000,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      officialProvider: makeProvider('official', () => ({ delayMs: 200 }), logExhaust, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 80, neutral: true }), logExhaust),
        makeProvider('kuwo', () => ({ delayMs: 5000 }), logExhaust),
        makeProvider('migu', () => ({ delayMs: 5000 }), logExhaust),
        makeProvider('kugou', () => ({
          delayMs: 2100,
          candidate: { url: 'https://kugou.example/fallback.mp3', source: 'kugou', platform: 'kugou', time: 220000 }
        }), logExhaust)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const exhaustRes = await advanceTo(exhaustJob, [80, 120, 2380, 1920, 180]);
    assert.equal(exhaustRes.outcome, 'playing');
    assert.equal(exhaustRes.winnerProviderKey, 'kugou');
    assert.equal(logExhaust.find((c) => c.key === 'migu').timeoutMs, 4300);
    assert.equal(logExhaust.find((c) => c.key === 'migu').aborted, true);
    assert.equal(pcExhaust.getPostNeutralGdWindowGrantCount(), 1);
    assert.equal(pcExhaust.getPostNeutralGdWindowWinCount(), 0);
  }
});

test('R98 排除场景不授 4300ms 窗口、保留试听/探测校验、快速切歌取消后迟到结果绝不启播', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 800_000 });
  const { PlaybackSourceCoordinator } = await import(
    '../src/renderer/services/playbackSourceCoordinator.ts'
  );
  const flush = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const makeProvider = (key, planFn, log, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal, timeoutMs, markNeutralSkip }) =>
      new Promise((resolve) => {
        const entry = { key, timeoutMs, aborted: false };
        log.push(entry);
        const spec = planFn(entry);
        const id = setTimeout(() => {
          if (signal.aborted) return;
          if (spec.neutral) markNeutralSkip?.();
          resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(id);
            entry.aborted = true;
            resolve(null);
          },
          { once: true }
        );
      })
  });

  const advanceToDone = async (job, label, maxMs = 15000) => {
    let settled = false;
    job.then(() => { settled = true; }, () => { settled = true; });
    await flush();
    for (let elapsed = 0; !settled && elapsed < maxMs; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R98 test timed out: ${label}`);
    return await job;
  };

  // Excluded cases: opt-in false, non-neutral GD 429, manual preserveSourceOrder,
  // forceRefresh=true, weak-net budgetMs=12000 (no stacking over 4000), tight budgetMs=6500
  const cases = [
    { name: 'opt_in_false', opts: { allowPostNeutralGdWindow: false, budgetMs: 8000 }, neutral: true, expectMiguTmo: 2500 },
    { name: 'gd_non_neutral_429', opts: { allowPostNeutralGdWindow: true, budgetMs: 8000 }, neutral: false, expectMiguTmo: 2500 },
    { name: 'preserve_source_order', opts: { allowPostNeutralGdWindow: true, budgetMs: 8000, preserveSourceOrder: true }, neutral: true, expectMiguTmo: 6500 },
    { name: 'force_refresh', opts: { allowPostNeutralGdWindow: true, budgetMs: 8000, forceRefresh: true }, neutral: true, expectMiguTmo: 2500 },
    { name: 'weak_net_12000_no_stack', opts: { allowPostNeutralGdWindow: true, budgetMs: 12000 }, neutral: true, expectMiguTmo: 4000 },
    { name: 'tight_budget_6500', opts: { allowPostNeutralGdWindow: true, budgetMs: 6500 }, neutral: true, expectMiguTmo: 2500 }
  ];
  for (const tc of cases) {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r98-excl-${tc.name}`,
      expectedDurationMs: 220000,
      ...tc.opts,
      officialProvider: makeProvider('official', () => ({ delayMs: 200 }), log, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 90, neutral: tc.neutral }), log),
        makeProvider('kuwo', () => ({ delayMs: 1000 }), log),
        makeProvider('migu', () => ({ delayMs: 1000 }), log),
        makeProvider('kugou', () => ({ delayMs: 100 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, tc.name);
    assert.equal(pc.getPostNeutralGdWindowGrantCount(), 0, tc.name);
    const migu = log.find((c) => c.key === 'migu');
    assert.equal(migu.timeoutMs, tc.expectMiguTmo, tc.name);
  }

  // R49 already granted (1060914 pattern): kuwo gets 3200ms, migu stays 2500ms, zero post-neutral grants
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r98-1060914-no-dup',
      expectedDurationMs: 266693,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      officialProvider: makeProvider('official', () => ({ delayMs: 120 }), log, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 780, neutral: true }), log),
        makeProvider('kuwo', () => ({
          delayMs: 2890,
          candidate: { url: 'https://kuwo.example/1060914.mp3', source: 'kuwo', platform: 'kuwo', time: 266693 }
        }), log),
        makeProvider('migu', () => ({ delayMs: 3109 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 500 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, '1060914-no-dup');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.equal(log.find((c) => c.key === 'kuwo').timeoutMs, 3200);
    assert.equal(log.find((c) => c.key === 'migu').timeoutMs, 2500);
    assert.equal(pc.getPostNeutralGdWindowGrantCount(), 0);
  }

  // Trial clip returned inside 4300ms window is actually returned and rejected before kugou wins
  {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    const events = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r98-trial-reject',
      expectedDurationMs: 240000,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      officialProvider: makeProvider('official', () => ({ delayMs: 200 }), [], true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 90, neutral: true }), []),
        makeProvider('kuwo', () => ({ delayMs: 3000 }), []),
        {
          key: 'migu',
          resolve: ({ signal }) => new Promise((resolve) => {
            const id = setTimeout(() => {
              if (signal.aborted) return;
              events.push('migu-trial-returned');
              resolve({ url: 'https://migu.example/trial.mp3', source: 'migu', platform: 'migu', time: 30000 });
            }, 2900);
            signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
          })
        },
        makeProvider('kugou', () => ({
          delayMs: 800,
          candidate: { url: 'https://kugou.example/full.mp3', source: 'kugou', platform: 'kugou', time: 240000 }
        }), [])
      ],
      probeUrl: async (url) => !url.includes('trial'),
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    const res = await advanceToDone(job, 'trial-reject');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kugou');
    assert.equal(events.includes('migu-trial-returned'), true);
    assert.deepEqual(started, ['https://kugou.example/full.mp3']);

    // Quick track switch cancels in-flight 4300ms window and late result never starts playback
    const switchPc = new PlaybackSourceCoordinator();
    const ac = new AbortController();
    const switchStarted = [];
    const switchLog = [];
    const switchJob = switchPc.playWithVerificationAndFallback({
      cacheKey: 'r98-cancel',
      expectedDurationMs: 240000,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      externalSignal: ac.signal,
      officialProvider: makeProvider('official', () => ({ delayMs: 200 }), switchLog, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 90, neutral: true }), switchLog),
        makeProvider('kuwo', () => ({ delayMs: 3500 }), switchLog),
        makeProvider('migu', () => ({
          delayMs: 3200,
          candidate: { url: 'https://migu.example/late.mp3', source: 'migu', platform: 'migu', time: 240000 }
        }), switchLog),
        makeProvider('kugou', () => ({ delayMs: 1000 }), switchLog)
      ],
      probeUrl: async () => true,
      startPlayer: async (cand) => { switchStarted.push(cand.url); }
    });
    await flush();
    t.mock.timers.tick(90); await flush();
    t.mock.timers.tick(110); await flush();
    assert.equal(switchLog.find((c) => c.key === 'migu').timeoutMs, 4300);
    t.mock.timers.tick(1000); await flush();
    ac.abort();
    const cancelRes = await advanceToDone(switchJob, 'cancel');
    assert.equal(cancelRes.outcome, 'cancelled');
    t.mock.timers.tick(5000); await flush();
    assert.deepEqual(switchStarted, []);
  }

  // Single fallback source, custom/lxMusic/qq-bound never receive 4300ms post-neutral window
  for (const extra of [
    { name: 'single_fallback', fb: ['pyncmd', 'migu'], expectTmo: { migu: 6500 } },
    { name: 'custom_pinned', fb: ['pyncmd', 'kuwo', 'custom', 'kugou'], expectTmo: { custom: 6500 } },
    { name: 'lx_pinned', fb: ['pyncmd', 'kuwo', 'lxMusic', 'kugou'], expectTmo: { lxMusic: 6500 } },
    { name: 'qq_bound_pinned', fb: ['pyncmd', 'kuwo', 'qq-bound', 'kugou'], expectTmo: { 'qq-bound': 6500 } }
  ]) {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r98-extra-${extra.name}`,
      expectedDurationMs: 220000,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      officialProvider: makeProvider('official', () => ({ delayMs: 200 }), log, true),
      fallbackProviders: extra.fb.map((k) =>
        makeProvider(k, () => ({ delayMs: k === 'pyncmd' ? 90 : 300, neutral: k === 'pyncmd' }), log)
      ),
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, extra.name);
    assert.equal(pc.getPostNeutralGdWindowGrantCount(), 0, extra.name);
    for (const [k, tmo] of Object.entries(extra.expectTmo)) {
      assert.equal(log.find((c) => c.key === k).timeoutMs, tmo, `${extra.name}:${k}`);
    }
  }
});

test('R101 Android 自动首轮仅剩唯一轮转 migu/kuwo 时最多延长 450ms（不拉长超时、不改 recentTimings 结构）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 900_000 });
  const {
    PlaybackSourceCoordinator,
    SOLE_ROTATING_TAIL_EXTENSION_MS
  } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  assert.equal(SOLE_ROTATING_TAIL_EXTENSION_MS, 450);

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const http429 = () => {
    const err = new Error('Request failed with status code 429');
    err.response = { status: 429 };
    return err;
  };
  const makeProvider = (key, planFn, log, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal, forceRefresh, timeoutMs, markNeutralSkip }) =>
      new Promise((resolve, reject) => {
        const entry = {
          key,
          forceRefresh: Boolean(forceRefresh),
          timeoutMs,
          aborted: false,
          transportTimedOut: false,
          result: 'pending'
        };
        log.push(entry);
        const spec = planFn(entry);
        let done = false;
        let tmoId;
        const delayId = setTimeout(() => {
          if (done || signal.aborted) return;
          done = true;
          clearTimeout(tmoId);
          if (spec.neutral) markNeutralSkip?.();
          entry.result = spec.error ? 'error' : spec.candidate ? 'ok' : 'null';
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        if (typeof timeoutMs === 'number' && timeoutMs > 0) {
          tmoId = setTimeout(() => {
            if (done || signal.aborted) return;
            done = true;
            clearTimeout(delayId);
            entry.transportTimedOut = true;
            entry.result = 'transport_timeout';
            const err = new Error(`timeout of ${timeoutMs}ms exceeded`);
            err.code = 'ECONNABORTED';
            reject(err);
          }, timeoutMs);
        }
        signal.addEventListener(
          'abort',
          () => {
            if (done) return;
            done = true;
            clearTimeout(delayId);
            clearTimeout(tmoId);
            entry.aborted = true;
            entry.result = 'aborted';
            resolve(null);
          },
          { once: true }
        );
      })
  });
  const advanceToDone = async (job, label, maxMs = 25000) => {
    let settled = false;
    job.finally(() => {
      settled = true;
    });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R101 test timed out: ${label}`);
    return await job;
  };

  // 1) 1381723556 foreground timeline: migu 2560ms (2452ms native + transport overhead) wins round 1 without retry
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r101-1381723556',
      expectedDurationMs: 259720,
      budgetMs: 8000,
      allowSoleRotatingTailExtension: true,
      canRetryTimeout: () => true,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 580, error: http429() }), log),
        makeProvider('kuwo', () => ({ delayMs: 1224 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 1776, error: http429() }), log),
        makeProvider('migu', () => ({
          delayMs: 2560,
          candidate: { url: 'https://migu.example/1381723556.mp3', source: 'migu', platform: 'migu', time: 259720 }
        }), log),
        makeProvider('kugou', () => ({ delayMs: 653 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, '1381723556');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(res.maxObservedConcurrency, 2);
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 1);
    assert.equal(pc.getSoleRotatingTailExtensionWinCount(), 1);
    const miguCalls = log.filter((c) => c.key === 'migu');
    assert.equal(miguCalls.length, 1);
    assert.equal(miguCalls[0].timeoutMs, 2950);
    assert.equal(miguCalls[0].result, 'ok');
    assert.equal(log.find((c) => c.key === 'kuwo').timeoutMs, 3200);
    const timings = pc.recentTimings();
    assert.equal(timings.length, 1);
    assert.deepEqual(Object.keys(timings[0]).sort(), [
      'elapsedMs',
      'firstStartMs',
      'fromCache',
      'outcome',
      'retry',
      'rotations'
    ]);
    assert.equal(timings[0].retry, false);
    assert.equal(timings[0].rotations, 0);
  }

  // 2) Symmetric kuwo sole rotating tail win
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r101-kuwo-sym',
      expectedDurationMs: 220000,
      budgetMs: 8000,
      allowSoleRotatingTailExtension: true,
      canRetryTimeout: () => false,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: http429() }), log),
        makeProvider('migu', () => ({ delayMs: 1100 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 1000, error: http429() }), log),
        makeProvider('kuwo', () => ({
          delayMs: 2620,
          candidate: { url: 'https://kuwo.example/sym.mp3', source: 'kuwo', platform: 'kuwo', time: 220000 }
        }), log),
        makeProvider('kugou', () => ({ delayMs: 500 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'kuwo-sym');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 1);
    assert.equal(pc.getSoleRotatingTailExtensionWinCount(), 1);
    assert.equal(log.find((c) => c.key === 'kuwo').timeoutMs, 2950);
  }

  // 3) True hang past 2500 + 450 = 2950ms still times out and triggers retry when enabled
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r101-true-hang-retry',
      expectedDurationMs: 259720,
      budgetMs: 8000,
      allowSoleRotatingTailExtension: true,
      canRetryTimeout: () => true,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 580, error: http429() }), log),
        makeProvider('kuwo', () => ({ delayMs: 1224 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 1776, error: http429() }), log),
        makeProvider('migu', (entry) => ({
          delayMs: entry.forceRefresh ? 300 : 5000,
          candidate: entry.forceRefresh
            ? { url: 'https://migu.example/retry-ok.mp3', source: 'migu', platform: 'migu', time: 259720 }
            : null
        }), log),
        makeProvider('kugou', () => ({ delayMs: 653 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'true-hang-retry');
    assert.equal(res.outcome, 'playing');
    assert.equal(pc.recentTimings().at(-1).retry, true);
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 1);
    assert.equal(pc.getSoleRotatingTailExtensionWinCount(), 0);
    const miguCalls = log.filter((c) => c.key === 'migu');
    assert.equal(miguCalls.length, 2);
    assert.equal(miguCalls[0].timeoutMs, 2950);
    assert.equal(miguCalls[1].forceRefresh, true);
  }

  // 4) Non-sole (parallel in-flight OR queued source waiting) still rotates promptly at 2500ms
  for (const scenario of [
    { name: 'parallel_inflight', extraQueue: false, kugouMs: 1800 },
    { name: 'queued_waiting', extraQueue: true, kugouMs: 1500 }
  ]) {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const providers = [
      makeProvider('pyncmd', () => ({ delayMs: 580, error: http429() }), log),
      makeProvider('kuwo', () => ({ delayMs: 1224 }), log),
      makeProvider('gdmusic', () => ({ delayMs: 1776, error: http429() }), log),
      makeProvider('migu', () => ({
        delayMs: 2560,
        candidate: { url: 'https://migu.example/non-sole.mp3', source: 'migu', platform: 'migu', time: 259720 }
      }), log),
      makeProvider('kugou', () => ({ delayMs: scenario.kugouMs }), log)
    ];
    if (scenario.extraQueue) {
      providers.push(makeProvider('qq', () => ({ delayMs: 200 }), log));
    }
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r101-${scenario.name}`,
      expectedDurationMs: 259720,
      budgetMs: 8000,
      allowSoleRotatingTailExtension: true,
      canRetryTimeout: () => false,
      fallbackProviders: providers,
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, scenario.name);
    assert.equal(res.outcome, 'timeout', scenario.name);
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 0, scenario.name);
    assert.equal(pc.getSoleRotatingTailExtensionWinCount(), 0, scenario.name);
    assert.equal(log.find((c) => c.key === 'migu').aborted, true, scenario.name);
    assert.equal(pc.recentTimings().at(-1).rotations, 1, scenario.name);
  }
});

test('R101 切歌取消清理尾延定时器，排除非 Android/R49/R98/弱网/强刷/手动/固定源/预算不足并保留验证门槛', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 950_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const http429 = () => {
    const err = new Error('Request failed with status code 429');
    err.response = { status: 429 };
    return err;
  };
  const makeProvider = (key, planFn, log, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal, forceRefresh, timeoutMs, markNeutralSkip }) =>
      new Promise((resolve, reject) => {
        const entry = {
          key,
          forceRefresh: Boolean(forceRefresh),
          timeoutMs,
          aborted: false,
          result: 'pending'
        };
        log.push(entry);
        const spec = planFn(entry);
        let done = false;
        const delayId = setTimeout(() => {
          if (done || signal.aborted) return;
          done = true;
          if (spec.neutral) markNeutralSkip?.();
          entry.result = spec.error ? 'error' : spec.candidate ? 'ok' : 'null';
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener(
          'abort',
          () => {
            if (done) return;
            done = true;
            clearTimeout(delayId);
            entry.aborted = true;
            entry.result = 'aborted';
            resolve(null);
          },
          { once: true }
        );
      })
  });
  const advanceToDone = async (job, label, maxMs = 25000) => {
    let settled = false;
    job.finally(() => {
      settled = true;
    });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R101 excl test timed out: ${label}`);
    return await job;
  };

  // 1) Track switch / pause during 450ms tail extension cancels immediately and never starts player
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const ac = new AbortController();
    const started = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r101-cancel-tail',
      expectedDurationMs: 259720,
      budgetMs: 8000,
      allowSoleRotatingTailExtension: true,
      externalSignal: ac.signal,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 580, error: http429() }), log),
        makeProvider('kuwo', () => ({ delayMs: 1224 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 1776, error: http429() }), log),
        makeProvider('migu', () => ({
          delayMs: 2700,
          candidate: { url: 'https://migu.example/late.mp3', source: 'migu', platform: 'migu', time: 259720 }
        }), log),
        makeProvider('kugou', () => ({ delayMs: 653 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    await flush();
    // Advance to t=3760ms (36ms inside migu's 450ms tail extension after 1224 + 2500 = 3724)
    for (let elapsed = 0; elapsed < 3760; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 1);
    ac.abort();
    const res = await advanceToDone(job, 'cancel-tail');
    assert.equal(res.outcome, 'cancelled');
    assert.equal(pc.getSoleRotatingTailExtensionWinCount(), 0);
    assert.equal(log.find((c) => c.key === 'migu').aborted, true);
    t.mock.timers.tick(5000);
    await flush();
    assert.deepEqual(started, []);
  }

  // 2) Exclusions: non-Android default, forceRefresh, preserveSourceOrder, weak-net 12000, tight budget 5500
  for (const tc of [
    { name: 'non_android_default', opts: { budgetMs: 8000 }, expectTmo: 2500 },
    { name: 'opt_in_false', opts: { allowSoleRotatingTailExtension: false, budgetMs: 8000 }, expectTmo: 2500 },
    { name: 'force_refresh', opts: { allowSoleRotatingTailExtension: true, budgetMs: 8000, forceRefresh: true }, expectTmo: 2500 },
    { name: 'preserve_source_order', opts: { allowSoleRotatingTailExtension: true, budgetMs: 8000, preserveSourceOrder: true }, expectTmo: 6500 },
    { name: 'weak_net_12000', opts: { allowSoleRotatingTailExtension: true, budgetMs: 12000 }, expectTmo: 4000 },
    { name: 'tight_budget_5500', opts: { allowSoleRotatingTailExtension: true, budgetMs: 5500 }, expectTmo: 2500 }
  ]) {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r101-excl-${tc.name}`,
      expectedDurationMs: 259720,
      canRetryTimeout: () => false,
      ...tc.opts,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 580, error: http429() }), log),
        makeProvider('kuwo', () => ({ delayMs: 1224 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 1776, error: http429() }), log),
        makeProvider('migu', () => ({ delayMs: 2560 }), log),
        makeProvider('kugou', () => ({ delayMs: 653 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, tc.name);
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 0, tc.name);
    assert.equal(log.find((c) => c.key === 'migu').timeoutMs, tc.expectTmo, tc.name);
  }

  // 3) R98 post-neutral-GD 4300ms window does NOT stack R101 tail extension
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r101-no-stack-r98',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      allowPostNeutralGdWindow: true,
      allowSoleRotatingTailExtension: true,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 200 }), log, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 90, neutral: true }), log),
        makeProvider('kuwo', () => ({ delayMs: 300 }), log),
        makeProvider('migu', () => ({ delayMs: 2600 }), log),
        makeProvider('kugou', () => ({ delayMs: 300 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, 'no-stack-r98');
    assert.equal(pc.getPostNeutralGdWindowGrantCount(), 1);
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 0);
    assert.equal(log.find((c) => c.key === 'migu').timeoutMs, 4300);
  }

  // 4) Non-eligible keys (custom, lxMusic, qq-bound) and official never get R101 tail extension
  for (const pinnedKey of ['custom', 'lxMusic', 'qq-bound']) {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r101-pinned-${pinnedKey}`,
      expectedDurationMs: 220000,
      budgetMs: 8000,
      allowSoleRotatingTailExtension: true,
      canRetryTimeout: () => false,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 580, error: http429() }), log),
        makeProvider('kuwo', () => ({ delayMs: 1224 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 1776, error: http429() }), log),
        makeProvider(pinnedKey, () => ({ delayMs: 2560 }), log),
        makeProvider('kugou', () => ({ delayMs: 653 }), log)
      ],
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, `pinned-${pinnedKey}`);
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 0, pinnedKey);
    assert.equal(log.find((c) => c.key === pinnedKey).timeoutMs, 6500, pinnedKey);
  }

  // 5) Trial audio URL & probe failure on tail-extended response stay strictly rejected (#verified retry gets no extension)
  for (const badCase of [
    {
      name: 'trial_url',
      url: 'https://kwcdn.example/audition/1381723556.mp3',
      probeOk: true
    },
    {
      name: 'probe_fail',
      url: 'https://migu.example/bad-probe.mp3',
      probeOk: false
    }
  ]) {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r101-reject-${badCase.name}`,
      expectedDurationMs: 259720,
      budgetMs: 8000,
      allowSoleRotatingTailExtension: true,
      canRetryTimeout: () => false,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 580, error: http429() }), log),
        makeProvider('kuwo', () => ({ delayMs: 1224 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 1776, error: http429() }), log),
        makeProvider('migu', (entry) => ({
          delayMs: entry.forceRefresh ? 200 : 2560,
          candidate: entry.forceRefresh
            ? null
            : { url: badCase.url, source: 'migu', platform: 'migu', time: 259720 }
        }), log),
        makeProvider('kugou', () => ({ delayMs: 653 }), log)
      ],
      probeUrl: async () => badCase.probeOk,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, badCase.name);
    assert.equal(res.outcome, 'no-source', badCase.name);
    assert.equal(pc.getSoleRotatingTailExtensionCount(), 1, badCase.name);
    assert.equal(pc.getSoleRotatingTailExtensionWinCount(), 0, badCase.name);
    const miguCalls = log.filter((c) => c.key === 'migu');
    assert.equal(miguCalls.length, 2, badCase.name);
    assert.equal(miguCalls[1].forceRefresh, true, badCase.name);
  }
});

test('R102 前台全部未取到候选时仅单次读取本机已验证 pyncmd 预取，正常成功路径零额外调用', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_200_000 });
  const {
    PlaybackSourceCoordinator,
    EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS
  } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  assert.equal(EXHAUSTED_PREFETCH_LOOKUP_TIMEOUT_MS, 200);

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const http429 = () => {
    const err = new Error('Request failed with status code 429');
    err.response = { status: 429 };
    return err;
  };
  const makeProvider = (key, planFn, log) => ({
    key,
    isOfficial: false,
    resolve: ({ signal, forceRefresh, timeoutMs }) =>
      new Promise((resolve, reject) => {
        const entry = { key, forceRefresh: Boolean(forceRefresh), timeoutMs, aborted: false };
        log.push(entry);
        const spec = planFn(entry);
        const id = setTimeout(() => {
          if (signal.aborted) return;
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(id);
            entry.aborted = true;
            resolve(null);
          },
          { once: true }
        );
      })
  });
  const advanceToDone = async (job, label, maxMs = 20000) => {
    let settled = false;
    job.finally(() => { settled = true; });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R102 test timed out: ${label}`);
    return await job;
  };

  // 1) 108134 sequence: all foreground sources fail/empty -> local cache hit wins via normal probe + startPlayer without polluting health
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    let lookupCalls = 0;
    let probeCalls = 0;
    let startCalls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r102-108134',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 699, error: http429() }), log),
        makeProvider('kuwo', () => ({ delayMs: 1258 }), log),
        makeProvider('gdmusic', () => ({ delayMs: 912, error: http429() }), log),
        makeProvider('kugou', () => ({ delayMs: 1160 }), log),
        makeProvider('migu', () => ({ delayMs: 1800 }), log)
      ],
      consumeExhaustedPrefetchFallback: async ({ signal, timeoutMs }) => {
        lookupCalls += 1;
        assert.equal(timeoutMs, 200);
        assert.equal(signal.aborted, false);
        return {
          url: 'https://cdn.example.org/pyncmd_108134.mp3',
          source: 'pyncmd',
          platform: 'pyncmd',
          br: 320000,
          size: 9100000,
          verified: true
        };
      },
      probeUrl: async () => { probeCalls += 1; return true; },
      startPlayer: async () => { startCalls += 1; }
    });
    const res = await advanceToDone(job, '108134-hit');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'pyncmd');
    assert.equal(lookupCalls, 1);
    assert.equal(probeCalls, 1);
    assert.equal(startCalls, 1);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 1);
    assert.equal(pc.getExhaustedPrefetchHitCount(), 1);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 1);
    assert.deepEqual(Object.keys(pc.recentTimings()[0]).sort(), [
      'elapsedMs',
      'firstStartMs',
      'fromCache',
      'outcome',
      'retry',
      'rotations'
    ]);
  }

  // 2) Normal success path makes ZERO exhausted prefetch calls
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    let lookupCalls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r102-normal-ok',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({
          delayMs: 120,
          candidate: { url: 'https://cdn.example.org/ok.mp3', source: 'pyncmd', platform: 'pyncmd', time: 229500 }
        }), log),
        makeProvider('migu', () => ({ delayMs: 500 }), log)
      ],
      consumeExhaustedPrefetchFallback: async () => { lookupCalls += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'normal-ok');
    assert.equal(res.outcome, 'playing');
    assert.equal(lookupCalls, 0);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // 3) Cache miss returns no-source cleanly without retries or extra remote calls
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    let lookupCalls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r102-miss',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 200 }), log),
        makeProvider('migu', () => ({ delayMs: 200 }), log)
      ],
      consumeExhaustedPrefetchFallback: async () => { lookupCalls += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'miss');
    assert.equal(res.outcome, 'no-source');
    assert.equal(lookupCalls, 1);
    assert.equal(log.length, 2);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 1);
    assert.equal(pc.getExhaustedPrefetchHitCount(), 0);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 0);
  }
});

test('R102 耗尽兜底排除强刷/固定顺序/未试 pyncmd/候选已拒/预算不足/超时取消且不触发 #verified 循环', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_250_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const makeProvider = (key, planFn, log) => ({
    key,
    isOfficial: false,
    resolve: ({ signal, timeoutMs }) =>
      new Promise((resolve) => {
        log.push({ key, timeoutMs });
        const spec = planFn();
        const id = setTimeout(() => {
          if (!signal.aborted) resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
      })
  });
  const advanceToDone = async (job, label, maxMs = 20000) => {
    let settled = false;
    job.finally(() => { settled = true; });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R102 excl timed out: ${label}`);
    return await job;
  };

  // Exclusions: forceRefresh, preserveSourceOrder, pyncmd never attempted, tight remaining budget, candidate already produced & rejected
  for (const tc of [
    { name: 'force_refresh', opts: { forceRefresh: true, budgetMs: 8000 }, fb: ['pyncmd', 'migu'] },
    { name: 'preserve_source_order', opts: { preserveSourceOrder: true, budgetMs: 8000 }, fb: ['pyncmd', 'migu'] },
    { name: 'pyncmd_not_attempted', opts: { budgetMs: 8000 }, fb: ['kuwo', 'migu'] },
    { name: 'insufficient_remaining_budget', opts: { budgetMs: 900 }, fb: ['pyncmd', 'migu'], delayMs: 100 },
    {
      name: 'candidate_produced_and_rejected',
      opts: { budgetMs: 8000 },
      fb: ['pyncmd', 'migu'],
      miguCand: { url: 'https://kwcdn.example/audition/108134.mp3', source: 'migu', platform: 'migu', time: 229500 }
    }
  ]) {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    let lookupCalls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r102-excl-${tc.name}`,
      expectedDurationMs: 229500,
      canRetryTimeout: () => false,
      ...tc.opts,
      fallbackProviders: tc.fb.map((k) =>
        makeProvider(k, () => ({ delayMs: tc.delayMs ?? 100, candidate: k === 'migu' ? tc.miguCand : null }), log)
      ),
      consumeExhaustedPrefetchFallback: async () => { lookupCalls += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, tc.name);
    assert.equal(lookupCalls, 0, tc.name);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0, tc.name);
  }

  // Probe failure on cache candidate strictly rejects and NEVER enqueues #verified remote retry
  {
    const pc = new PlaybackSourceCoordinator();
    const log = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r102-cache-probe-fail',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 100 }), log),
        makeProvider('migu', () => ({ delayMs: 100 }), log)
      ],
      consumeExhaustedPrefetchFallback: async () => ({
        url: 'https://cdn.example.org/bad-probe.mp3',
        source: 'pyncmd',
        platform: 'pyncmd',
        verified: true
      }),
      probeUrl: async () => false,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'cache-probe-fail');
    assert.equal(res.outcome, 'no-source');
    assert.equal(log.length, 2);
    assert.equal(pc.getExhaustedPrefetchHitCount(), 1);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 0);
  }

  // Slow lookup (> 200ms) is aborted promptly at 200ms
  {
    const pc = new PlaybackSourceCoordinator();
    let aborted = false;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r102-lookup-timeout',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 100 }), []),
        makeProvider('migu', () => ({ delayMs: 100 }), [])
      ],
      consumeExhaustedPrefetchFallback: ({ signal }) =>
        new Promise((resolve) => {
          const id = setTimeout(() => resolve({
            url: 'https://cdn.example.org/too-late.mp3',
            source: 'pyncmd',
            platform: 'pyncmd',
            verified: true
          }), 500);
          signal.addEventListener('abort', () => { aborted = true; clearTimeout(id); resolve(null); }, { once: true });
        }),
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'lookup-timeout');
    assert.equal(res.outcome, 'no-source');
    assert.equal(aborted, true);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 0);
  }

  // Track switch / cancel during lookup immediately aborts and never starts player
  {
    const pc = new PlaybackSourceCoordinator();
    const ac = new AbortController();
    const started = [];
    let lookupAborted = false;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r102-cancel-lookup',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      externalSignal: ac.signal,
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 100 }), []),
        makeProvider('migu', () => ({ delayMs: 100 }), [])
      ],
      consumeExhaustedPrefetchFallback: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => { lookupAborted = true; resolve(null); }, { once: true });
        }),
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    await flush();
    t.mock.timers.tick(120);
    await flush();
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 1);
    ac.abort();
    const res = await advanceToDone(job, 'cancel-lookup');
    assert.equal(res.outcome, 'cancelled');
    assert.equal(lookupAborted, true);
    assert.deepEqual(started, []);
  }
});

test('R103 androidLocalPrefetch 严格限定本机回环/无自定义地址/合法令牌/禁重定向/令牌不进 URL', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_300_000 });
  const { registerHooks } = await import('node:module');
  const { existsSync } = await import('node:fs');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
        const candidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    }
  });
  t.after(() => hook.deregister());
  const {
    resolveTrustedAndroidLocalMusicTarget,
    isTrustedAndroidLocalMusicServerActive,
    fetchAndroidExhaustedPyncmdPrefetch
  } = await import('../src/renderer/services/androidLocalPrefetch.ts');
  const { saveAndroidServerConfig } = await import('../src/renderer/utils/bridge/core.ts');

  const validToken = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const prevWindow = globalThis.window;
  const restoreWindow = () => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  };
  t.after(restoreWindow);

  let cfgObj = {
    mode: 'local',
    localPort: 30488,
    localToken: validToken,
    customApiUrl: '',
    customMusicApiUrl: '',
    floatingLyricEnabled: false
  };
  const setMockAndroid = (nextCfg, extraWindow = {}) => {
    cfgObj = nextCfg;
    globalThis.window = {
      AlgerAndroid: {
        getServerConfig: () => JSON.stringify(cfgObj),
        setServerConfig: (raw) => {
          cfgObj = JSON.parse(raw);
          return JSON.stringify(cfgObj);
        }
      },
      ...extraWindow
    };
  };

  // 1) Valid Android local server -> exactly 1 fetch with strict security options & token only in header
  {
    setMockAndroid({
      mode: 'local',
      localPort: 30488,
      localToken: validToken,
      customApiUrl: '',
      customMusicApiUrl: '',
      floatingLyricEnabled: false
    });
    assert.equal(isTrustedAndroidLocalMusicServerActive(), true);
    const target = resolveTrustedAndroidLocalMusicTarget();
    assert.equal(target?.endpointUrl, 'http://127.0.0.1:30488/music');
    assert.equal(target?.token, validToken);

    const calls = [];
    const res = await fetchAndroidExhaustedPyncmdPrefetch(
      { id: '108134', name: '测试歌', artist: '歌手甲 歌手乙', dt: 229500, source: 'netease' },
      {
        timeoutMs: 200,
        fetchImpl: async (url, init) => {
          calls.push({ url, init });
          return {
            ok: true,
            status: 200,
            json: async () => ({
              code: 200,
              data: {
                url: 'https://cdn.example.org/py_108134.mp3',
                platform: 'pyncmd',
                source: 'pyncmd',
                br: 320000,
                size: 9100000,
                verified: true,
                fromCache: true
              }
            })
          };
        }
      }
    );
    assert.equal(calls.length, 1);
    const u = new URL(calls[0].url);
    assert.equal(u.origin, 'http://127.0.0.1:30488');
    assert.equal(u.pathname, '/music');
    assert.equal(u.searchParams.get('id'), '108134');
    assert.equal(u.searchParams.get('sources'), 'pyncmd');
    assert.equal(u.searchParams.get('exhaustedPrefetchCacheOnly'), '1');
    assert.equal(u.searchParams.has('token'), false);
    assert.equal(calls[0].url.includes(validToken), false);
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.headers['X-Alger-Token'], validToken);
    assert.equal(calls[0].init.credentials, 'omit');
    assert.equal(calls[0].init.redirect, 'error');
    assert.equal(calls[0].init.cache, 'no-store');
    assert.ok(calls[0].init.signal instanceof AbortSignal);
    assert.deepEqual(res, {
      url: 'https://cdn.example.org/py_108134.mp3',
      source: 'pyncmd',
      strategy: 'unblockMusic',
      platform: 'pyncmd',
      br: 320000,
      size: 9100000,
      verified: true
    });
  }

  // 2) Rejected environments & configs -> ZERO fetch calls
  const badConfigs = [
    { name: 'custom_music_url', cfg: { mode: 'local', localPort: 30488, localToken: validToken, customApiUrl: '', customMusicApiUrl: 'https://remote.example.com', floatingLyricEnabled: false } },
    { name: 'custom_mode', cfg: { mode: 'custom', localPort: 30488, localToken: validToken, customApiUrl: 'https://api.example.com', customMusicApiUrl: '', floatingLyricEnabled: false } },
    { name: 'port_zero', cfg: { mode: 'local', localPort: 0, localToken: validToken, customApiUrl: '', customMusicApiUrl: '', floatingLyricEnabled: false } },
    { name: 'port_overflow', cfg: { mode: 'local', localPort: 70000, localToken: validToken, customApiUrl: '', customMusicApiUrl: '', floatingLyricEnabled: false } },
    { name: 'missing_token', cfg: { mode: 'local', localPort: 30488, localToken: '', customApiUrl: '', customMusicApiUrl: '', floatingLyricEnabled: false } },
    { name: 'short_token', cfg: { mode: 'local', localPort: 30488, localToken: 'abc123', customApiUrl: '', customMusicApiUrl: '', floatingLyricEnabled: false } },
    { name: 'crlf_token', cfg: { mode: 'local', localPort: 30488, localToken: `${validToken}\r\nX-Bad:1`, customApiUrl: '', customMusicApiUrl: '', floatingLyricEnabled: false } },
    { name: 'ios_platform', cfg: { mode: 'local', localPort: 30488, localToken: validToken, customApiUrl: '', customMusicApiUrl: '', floatingLyricEnabled: false }, extra: { __ALGER_PLATFORM__: 'ios' } },
    { name: 'electron_env', cfg: { mode: 'local', localPort: 30488, localToken: validToken, customApiUrl: '', customMusicApiUrl: '', floatingLyricEnabled: false }, extra: { electron: {} } }
  ];
  for (const bc of badConfigs) {
    setMockAndroid(bc.cfg, bc.extra || {});
    let calls = 0;
    const res = await fetchAndroidExhaustedPyncmdPrefetch(
      { id: '108134', name: '测试歌', artist: '歌手', dt: 229500 },
      { fetchImpl: async () => { calls += 1; return { ok: true, status: 200, json: async () => ({}) }; } }
    );
    assert.equal(res, null, bc.name);
    assert.equal(calls, 0, bc.name);
  }
  // Non-Android (no AlgerAndroid)
  delete globalThis.window;
  assert.equal(isTrustedAndroidLocalMusicServerActive(), false);
  assert.equal(
    await fetchAndroidExhaustedPyncmdPrefetch(
      { id: '108134', name: '测试歌', artist: '歌手', dt: 229500 },
      { fetchImpl: async () => { throw new Error('must not call'); } }
    ),
    null
  );

  // 3) Bad responses (redirect error, non-200, unverified, not fromCache, wrong platform, non-http url) & signal-ignoring timeout
  setMockAndroid({
    mode: 'local',
    localPort: 30488,
    localToken: validToken,
    customApiUrl: '',
    customMusicApiUrl: '',
    floatingLyricEnabled: false
  });
  for (const badResp of [
    async () => { throw new TypeError('redirect blocked'); },
    async () => ({ ok: false, status: 403, json: async () => ({ code: 403 }) }),
    async () => ({ ok: true, status: 200, json: async () => ({ code: 200, data: { url: 'https://cdn.example.org/a.mp3', platform: 'pyncmd', verified: false, fromCache: true } }) }),
    async () => ({ ok: true, status: 200, json: async () => ({ code: 200, data: { url: 'https://cdn.example.org/a.mp3', platform: 'pyncmd', verified: true, fromCache: false } }) }),
    async () => ({ ok: true, status: 200, json: async () => ({ code: 200, data: { url: 'https://cdn.example.org/a.mp3', platform: 'migu', verified: true, fromCache: true } }) }),
    async () => ({ ok: true, status: 200, json: async () => ({ code: 200, data: { url: 'file:///tmp/a.mp3', platform: 'pyncmd', verified: true, fromCache: true } }) })
  ]) {
    const out = await fetchAndroidExhaustedPyncmdPrefetch(
      { id: '108134', name: '测试歌', artist: '歌手', dt: 229500 },
      { fetchImpl: badResp }
    );
    assert.equal(out, null);
  }
  // Fetch ignores signal completely -> still resolves null promptly at 200ms
  let lateTimerCleared = true;
  const hangPromise = fetchAndroidExhaustedPyncmdPrefetch(
    { id: '108134', name: '测试歌', artist: '歌手', dt: 229500 },
    {
      timeoutMs: 200,
      fetchImpl: () =>
        new Promise(() => {
          lateTimerCleared = false;
        })
    }
  );
  t.mock.timers.tick(199);
  await Promise.resolve();
  t.mock.timers.tick(1);
  assert.equal(await hangPromise, null);
  assert.equal(lateTimerCleared, false);
  // Restore clean bridge state
  saveAndroidServerConfig({ mode: 'local', localPort: 30488, localToken: validToken, customApiUrl: '', customMusicApiUrl: '' });
});

test('R103 coordinator 真正限制 200ms 竞速上限（回调完全忽略 signal），切歌与二次上下文失效不误启播', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_350_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const makeFail = (key) => ({
    key,
    isOfficial: false,
    resolve: ({ signal }) =>
      new Promise((resolve) => {
        const id = setTimeout(() => { if (!signal.aborted) resolve(null); }, 100);
        signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
      })
  });
  const advanceToDone = async (job, label, maxMs = 2000) => {
    let settled = false;
    job.finally(() => { settled = true; });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R103 coord test timed out: ${label}`);
    return await job;
  };

  // 1) Callback completely ignores signal and resolves late after 5000ms -> coordinator settles at ~300ms (100ms + 200ms)
  {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    let resolveLate;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r103-ignore-signal-timeout',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      fallbackProviders: [makeFail('pyncmd'), makeFail('migu')],
      consumeExhaustedPrefetchFallback: () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    const res = await advanceToDone(job, 'ignore-signal-timeout');
    assert.equal(res.outcome, 'no-source');
    assert.ok(res.elapsedMs <= 340, `expected <=340ms, got ${res.elapsedMs}`);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 1);
    assert.equal(pc.getExhaustedPrefetchHitCount(), 0);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 0);
    resolveLate?.({ url: 'https://cdn.example.org/late.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true });
    await flush();
    assert.deepEqual(started, []);
  }

  // 2) Track switch cancels signal-ignoring lookup immediately before 200ms
  {
    const pc = new PlaybackSourceCoordinator();
    const ac = new AbortController();
    const started = [];
    let resolveLate;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r103-cancel-ignore-signal',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      externalSignal: ac.signal,
      fallbackProviders: [makeFail('pyncmd'), makeFail('migu')],
      consumeExhaustedPrefetchFallback: () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    await flush();
    t.mock.timers.tick(120);
    await flush();
    ac.abort();
    const res = await advanceToDone(job, 'cancel-ignore-signal', 500);
    assert.equal(res.outcome, 'cancelled');
    assert.ok(res.elapsedMs <= 160, `expected <=160ms, got ${res.elapsedMs}`);
    resolveLate?.({ url: 'https://cdn.example.org/late-cancel.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true });
    await flush();
    assert.deepEqual(started, []);
  }

  // 3) Context flips invalid AFTER lookup returns -> discarded before startPlayer
  {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    let stillValid = true;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r103-ctx-changed-after-lookup',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      fallbackProviders: [makeFail('pyncmd'), makeFail('migu')],
      isExhaustedPrefetchStillValid: () => stillValid,
      consumeExhaustedPrefetchFallback: async () => {
        stillValid = false;
        return {
          url: 'https://cdn.example.org/stale-ctx.mp3',
          source: 'pyncmd',
          platform: 'pyncmd',
          verified: true
        };
      },
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    const res = await advanceToDone(job, 'ctx-changed-after-lookup');
    assert.equal(res.outcome, 'no-source');
    assert.equal(pc.getExhaustedPrefetchHitCount(), 0);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 0);
    assert.deepEqual(started, []);
  }
});

test('R104 目标切换（发出前/返回后/解析 JSON 后）均拒绝发送或丢弃结果，正常成功路径零次调用有效性校验', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_400_000 });
  const { registerHooks } = await import('node:module');
  const { existsSync } = await import('node:fs');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { dirname, resolve } = await import('node:path');
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
        const candidate = resolve(dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    }
  });
  t.after(() => hook.deregister());
  const { fetchAndroidExhaustedPyncmdPrefetch } = await import('../src/renderer/services/androidLocalPrefetch.ts');
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  const prevWindow = globalThis.window;
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const tokA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const tokB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const baseCfg = {
    mode: 'local',
    localPort: 30488,
    localToken: tokA,
    customApiUrl: '',
    customMusicApiUrl: '',
    floatingLyricEnabled: false
  };

  // 1) Target switches BEFORE fetchFn runs (between 1st read and pre-send check) -> 0 fetch calls
  for (const mutate of [
    (c) => ({ ...c, localPort: 30489 }),
    (c) => ({ ...c, localToken: tokB }),
    (c) => ({ ...c, customMusicApiUrl: 'https://remote.example.invalid' }),
    (c) => ({ ...c, mode: 'custom' })
  ]) {
    let reads = 0;
    let fetchCalls = 0;
    globalThis.window = {
      AlgerAndroid: {
        getServerConfig: () => {
          reads += 1;
          const active = reads >= 2 ? mutate(baseCfg) : baseCfg;
          return JSON.stringify(active);
        }
      }
    };
    const out = await fetchAndroidExhaustedPyncmdPrefetch(
      { id: '108134', name: '歌', artist: '人', dt: 229500 },
      { fetchImpl: async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({ code: 200 }) }; } }
    );
    assert.equal(out, null);
    assert.equal(fetchCalls, 0);
  }

  // 2) Target switches DURING fetchFn -> response discarded (null)
  for (const mutate of [
    (c) => ({ ...c, localPort: 30489 }),
    (c) => ({ ...c, localToken: tokB }),
    (c) => ({ ...c, customMusicApiUrl: 'https://remote.example.invalid' })
  ]) {
    let cfg = baseCfg;
    globalThis.window = {
      AlgerAndroid: {
        getServerConfig: () => JSON.stringify(cfg)
      }
    };
    const out = await fetchAndroidExhaustedPyncmdPrefetch(
      { id: '108134', name: '歌', artist: '人', dt: 229500 },
      {
        fetchImpl: async () => {
          cfg = mutate(baseCfg);
          return {
            ok: true,
            status: 200,
            json: async () => ({
              code: 200,
              data: { url: 'https://cdn.example.org/stale.mp3', platform: 'pyncmd', verified: true, fromCache: true }
            })
          };
        }
      }
    );
    assert.equal(out, null);
  }

  // 3) Target switches DURING resp.json() -> response discarded (null)
  {
    let cfg = baseCfg;
    globalThis.window = {
      AlgerAndroid: {
        getServerConfig: () => JSON.stringify(cfg)
      }
    };
    const out = await fetchAndroidExhaustedPyncmdPrefetch(
      { id: '108134', name: '歌', artist: '人', dt: 229500 },
      {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => {
            cfg = { ...baseCfg, localToken: tokB };
            return {
              code: 200,
              data: { url: 'https://cdn.example.org/stale-json.mp3', platform: 'pyncmd', verified: true, fromCache: true }
            };
          }
        })
      }
    );
    assert.equal(out, null);
  }

  // 4) Normal success path calls isExhaustedPrefetchStillValid ZERO times and consumeExhaustedPrefetchFallback ZERO times
  {
    const pc = new PlaybackSourceCoordinator();
    let validChecks = 0;
    let consumeCalls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r104-normal-zero-sync-check',
      expectedDurationMs: 229500,
      budgetMs: 8000,
      fallbackProviders: [
        {
          key: 'pyncmd',
          resolve: () =>
            new Promise((resolve) =>
              setTimeout(() => resolve({ url: 'https://cdn.example.org/ok.mp3', source: 'pyncmd', platform: 'pyncmd', time: 229500 }), 40)
            )
        },
        {
          key: 'migu',
          resolve: () => new Promise((resolve) => setTimeout(() => resolve(null), 200))
        }
      ],
      isExhaustedPrefetchStillValid: () => { validChecks += 1; return true; },
      consumeExhaustedPrefetchFallback: async () => { consumeCalls += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    t.mock.timers.tick(60);
    for (let i = 0; i < 12; i++) await Promise.resolve();
    const res = await job;
    assert.equal(res.outcome, 'playing');
    assert.equal(validChecks, 0);
    assert.equal(consumeCalls, 0);
  }
});

test('R106 安卓冷起播前台 official/pyncmd 退出后 1.8s 提前查本机预取，保留耗尽兜底与单播放器仲裁', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_500_000 });
  const {
    PlaybackSourceCoordinator,
    EARLY_PREFETCH_LOOKUP_DELAY_MS
  } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  assert.equal(EARLY_PREFETCH_LOOKUP_DELAY_MS, 1800);

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const http429 = () => {
    const err = new Error('Request failed with status code 429');
    err.response = { status: 429 };
    return err;
  };
  const makeProvider = (key, planFn, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal }) =>
      new Promise((resolve, reject) => {
        const spec = planFn();
        const id = setTimeout(() => {
          if (signal.aborted) return;
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
      })
  });
  const advanceToDone = async (job, label, maxMs = 15000) => {
    let settled = false;
    job.finally(() => { settled = true; });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R106 test timed out: ${label}`);
    return await job;
  };

  // 1) 108493 early hit at ~1800ms (saves ~3500ms vs exhausted 5380ms)
  {
    const pc = new PlaybackSourceCoordinator();
    const startMs = Date.now();
    let cacheReady = false;
    let consumed = false;
    let lookupAt = null;
    let startCalls = 0;
    setTimeout(() => { cacheReady = true; }, 1622);
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-108493-early',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 350 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 665, error: http429() })),
        makeProvider('kuwo', () => ({ delayMs: 3300 })),
        makeProvider('migu', () => ({ delayMs: 2742 })),
        makeProvider('gdmusic', () => ({ delayMs: 1769, error: http429() })),
        makeProvider('kugou', () => ({ delayMs: 1804 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => {
        lookupAt = Date.now() - startMs;
        if (!cacheReady || consumed) return null;
        consumed = true;
        return { url: 'https://cdn.example.org/early_108493.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true };
      },
      probeUrl: async () => true,
      startPlayer: async () => { startCalls += 1; }
    });
    const res = await advanceToDone(job, '108493-early');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'pyncmd');
    assert.equal(lookupAt, 1800);
    assert.ok(res.elapsedMs <= 1840, `expected <=1840ms, got ${res.elapsedMs}`);
    assert.equal(startCalls, 1);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getEarlyPrefetchHitCount(), 1);
    assert.equal(pc.getEarlyPrefetchWinCount(), 1);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
    assert.deepEqual(Object.keys(pc.recentTimings()[0]).sort(), [
      'elapsedMs',
      'firstStartMs',
      'fromCache',
      'outcome',
      'retry',
      'rotations'
    ]);
  }

  // 2) Preconditions met late (official exits at 2200ms) -> early check waits until 2200ms
  {
    const pc = new PlaybackSourceCoordinator();
    const startMs = Date.now();
    let lookupAt = null;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-late-precond',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 2200 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 600, error: http429() })),
        makeProvider('kuwo', () => ({ delayMs: 3500 })),
        makeProvider('migu', () => ({ delayMs: 3500 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => {
        lookupAt = Date.now() - startMs;
        return { url: 'https://cdn.example.org/late_precond.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true };
      },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'late-precond');
    assert.equal(res.outcome, 'playing');
    assert.equal(lookupAt, 2200);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getEarlyPrefetchWinCount(), 1);
  }

  // 3) Early miss at 1800ms + late publish at 2400ms -> exhausted fallback still catches it, never concurrent
  {
    const pc = new PlaybackSourceCoordinator();
    let cacheReady = false;
    let inFlightLookup = 0;
    let maxInFlightLookup = 0;
    setTimeout(() => { cacheReady = true; }, 2400);
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-late-publish',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 350 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 665, error: http429() })),
        makeProvider('kuwo', () => ({ delayMs: 3300 })),
        makeProvider('migu', () => ({ delayMs: 2742 })),
        makeProvider('gdmusic', () => ({ delayMs: 1769, error: http429() })),
        makeProvider('kugou', () => ({ delayMs: 1804 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => {
        inFlightLookup += 1;
        maxInFlightLookup = Math.max(maxInFlightLookup, inFlightLookup);
        await new Promise((r) => setTimeout(r, 20));
        inFlightLookup -= 1;
        if (!cacheReady) return null;
        return { url: 'https://cdn.example.org/late_pub.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true };
      },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'late-publish');
    assert.equal(res.outcome, 'playing');
    assert.equal(maxInFlightLookup, 1);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getEarlyPrefetchHitCount(), 0);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 1);
    assert.equal(pc.getExhaustedPrefetchHitCount(), 1);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 1);
  }

  // 4) Normal fast path before 1800ms -> zero lookup calls, zero delay
  {
    const pc = new PlaybackSourceCoordinator();
    let lookups = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-fast-path',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 350 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({
          delayMs: 517,
          candidate: { url: 'https://cdn.example.org/fast.mp3', source: 'pyncmd', platform: 'pyncmd', time: 247507 }
        })),
        makeProvider('kuwo', () => ({ delayMs: 3000 }))
      ],
      consumeExhaustedPrefetchFallback: async () => { lookups += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'fast-path');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.elapsedMs, 520);
    assert.equal(lookups, 0);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 0);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
  }
});

test('R106 早查竞争单播放仲裁、失败不吞备用源、取消/A→B→A 隔离及冷起播/预算排除', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_550_000 });
  const { PlaybackSourceCoordinator } = await import('../src/renderer/services/playbackSourceCoordinator.ts');

  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const http429 = () => {
    const err = new Error('Request failed with status code 429');
    err.response = { status: 429 };
    return err;
  };
  const makeProvider = (key, planFn, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal }) =>
      new Promise((resolve, reject) => {
        const spec = planFn();
        const id = setTimeout(() => {
          if (signal.aborted) return;
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener('abort', () => { clearTimeout(id); resolve(null); }, { once: true });
      })
  });
  const advanceToDone = async (job, label, maxMs = 15000) => {
    let settled = false;
    job.finally(() => { settled = true; });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    if (!settled) throw new Error(`R106 arb test timed out: ${label}`);
    return await job;
  };

  // 1) Racing normal provider claims playback while early lookup is in flight -> strictly ONE startPlayer call
  {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-race-single-player',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 300 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: http429() })),
        // kuwo starts at 300ms and resolves at 1820ms (while early lookup at 1800ms takes 80ms -> returns at 1880ms)
        makeProvider('kuwo', () => ({
          delayMs: 1520,
          candidate: { url: 'https://cdn.example.org/kuwo_win.mp3', source: 'kuwo', platform: 'kuwo', time: 247507 }
        })),
        makeProvider('migu', () => ({ delayMs: 3000 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { url: 'https://cdn.example.org/early_late.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true };
      },
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    const res = await advanceToDone(job, 'race-single-player');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.deepEqual(started, ['https://cdn.example.org/kuwo_win.mp3']);
    assert.equal(pc.getEarlyPrefetchWinCount(), 0);
  }

  // 2) Early hit fails probeUrl -> normal standby candidate continues and wins (does not swallow backup!)
  {
    const pc = new PlaybackSourceCoordinator();
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-early-probe-fail',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 300 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: http429() })),
        makeProvider('kuwo', () => ({
          delayMs: 1900,
          candidate: { url: 'https://cdn.example.org/kuwo_backup.mp3', source: 'kuwo', platform: 'kuwo', time: 247507 }
        })),
        makeProvider('migu', () => ({ delayMs: 3000 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => ({
        url: 'https://cdn.example.org/early_bad_probe.mp3',
        source: 'pyncmd',
        platform: 'pyncmd',
        verified: true
      }),
      probeUrl: async (url) => !url.includes('early_bad_probe'),
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'early-probe-fail');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.equal(pc.getEarlyPrefetchHitCount(), 1);
    assert.equal(pc.getEarlyPrefetchWinCount(), 0);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // 3) Fast A -> B -> A switch during early lookup cancels old A and never starts stale candidate
  {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    const acA1 = new AbortController();
    let resolveStaleA1;
    const jobA1 = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-switch-A',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      externalSignal: acA1.signal,
      officialProvider: makeProvider('official', () => ({ delayMs: 300 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: http429() })),
        makeProvider('kuwo', () => ({ delayMs: 3500 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: () => new Promise((r) => { resolveStaleA1 = r; }),
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    await flush();
    for (let ms = 0; ms < 1820; ms += 20) { t.mock.timers.tick(20); await flush(); }
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    acA1.abort();
    const resA1 = await advanceToDone(jobA1, 'switch-A1', 500);
    assert.equal(resA1.outcome, 'cancelled');

    const acB = new AbortController();
    const jobB = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-switch-B',
      expectedDurationMs: 200000,
      budgetMs: 8000,
      externalSignal: acB.signal,
      officialProvider: makeProvider('official', () => ({ delayMs: 200, candidate: { url: 'https://cdn.example.org/B.mp3', source: 'official', time: 200000 } }), true),
      fallbackProviders: [makeProvider('pyncmd', () => ({ delayMs: 1000 }))],
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    const resB = await advanceToDone(jobB, 'switch-B', 1000);
    assert.equal(resB.outcome, 'playing');

    const jobA2 = pc.playWithVerificationAndFallback({
      cacheKey: 'r106-switch-A',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 200, candidate: { url: 'https://cdn.example.org/A2.mp3', source: 'official', time: 247507 } }), true),
      fallbackProviders: [makeProvider('pyncmd', () => ({ delayMs: 1000 }))],
      probeUrl: async () => true,
      startPlayer: async (cand) => { started.push(cand.url); }
    });
    const resA2 = await advanceToDone(jobA2, 'switch-A2', 1000);
    assert.equal(resA2.outcome, 'playing');
    resolveStaleA1?.({ url: 'https://cdn.example.org/stale_A1.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true });
    await flush();
    assert.equal(started.includes('https://cdn.example.org/stale_A1.mp3'), false);
  }

  // 4) Exclusions: resume position (>0), forceRefresh, preserveSourceOrder, tight budget (2500ms), context invalid
  for (const tc of [
    { name: 'resume_pos', opts: { initialPositionSec: 42, budgetMs: 8000 } },
    { name: 'force_refresh', opts: { forceRefresh: true, budgetMs: 8000 } },
    { name: 'preserve_source_order', opts: { preserveSourceOrder: true, budgetMs: 8000 } },
    { name: 'tight_budget', opts: { budgetMs: 2500 } },
    { name: 'invalid_ctx', opts: { budgetMs: 8000, isExhaustedPrefetchStillValid: () => false } }
  ]) {
    const pc = new PlaybackSourceCoordinator();
    let calls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r106-excl-${tc.name}`,
      expectedDurationMs: 247507,
      canRetryTimeout: () => false,
      ...tc.opts,
      officialProvider: makeProvider('official', () => ({ delayMs: 300 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: http429() })),
        makeProvider('kuwo', () => ({ delayMs: 3500 }))
      ],
      consumeExhaustedPrefetchFallback: async () => { calls += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, tc.name);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 0, tc.name);
    if (tc.name === 'invalid_ctx' || tc.name === 'force_refresh' || tc.name === 'preserve_source_order') {
      assert.equal(calls, 0, tc.name);
    }
  }
});

test('R107 安卓冷起播 pyncmd 卡住且真官方 1s 内就绪时 1600ms 精确接管，快歌零延迟并保留 2500ms 一般接管', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
  const flush = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const makeProvider = (key, planFn, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal }) =>
      new Promise((resolve, reject) => {
        const spec = planFn();
        const id = setTimeout(() => {
          if (signal.aborted) return;
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener('abort', () => {
          clearTimeout(id);
          resolve(null);
        }, { once: true });
      })
  });
  const advanceToDone = async (job, label, maxMs = 15000) => {
    let settled = false;
    job.finally(() => { settled = true; });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 1) {
      t.mock.timers.tick(1);
      await flush(20);
    }
    if (!settled) throw new Error(`R107 test timed out: ${label}`);
    return await job;
  };
  const runDualScenario = async (name, cfg) => {
    const t0 = Date.now();
    const pc = new PlaybackSourceCoordinator();
    const events = [];
    let pyncmdStartAt = null;
    let pyncmdCancelAt = null;
    let secondStartAt = null;
    let secondSource = null;
    let state = { loading: false, playing: false, position: 0 };
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r107-${name}`,
      expectedDurationMs: 220466,
      budgetMs: cfg.budgetMs ?? 8000,
      startupWindowMs: 10000,
      initialPositionSec: cfg.initialPositionSec ?? 0,
      forceRefresh: cfg.forceRefresh ?? false,
      preserveSourceOrder: cfg.preserveSourceOrder ?? false,
      canRetryTimeout: cfg.canRetryTimeout ?? (() => false),
      allowEarlyOfficialPendingTakeover: cfg.allowEarly ?? true,
      externalSignal: cfg.externalSignal,
      getPlayerPositionSec: cfg.getPlayerPositionSec,
      canReplacePendingStart: (url) => {
        if (cfg.canReplacePendingStart) {
          return cfg.canReplacePendingStart(Date.now() - t0, url, state);
        }
        return state.loading && !state.playing && state.position === 0;
      },
      officialProvider: cfg.omitOfficial
        ? null
        : makeProvider(
            'official',
            () => ({
              delayMs: cfg.officialResolveAtMs ?? 1409,
              candidate: {
                url: cfg.officialUrl ?? 'https://cdn.example.org/official_3398362045.mp3',
                source: 'official',
                platform: 'official',
                fromOfficial: true,
                temporaryDowngrade: cfg.officialTemporaryDowngrade ?? false,
                time: 220466,
                br: 320000
              }
            }),
            true
          ),
      fallbackProviders: cfg.fallbackProviders ?? [
        makeProvider(cfg.firstKey ?? 'pyncmd', () => ({
          delayMs: cfg.firstResolveAtMs ?? 1371,
          candidate: {
            url: cfg.firstUrl ?? 'https://cdn.example.org/pyncmd_3398362045.mp3',
            source: cfg.firstKey ?? 'pyncmd',
            platform: cfg.firstKey ?? 'pyncmd',
            time: 220466,
            br: 320000
          }
        })),
        ...(cfg.extraFallbacks ?? [])
      ],
      probeUrl: async () => true,
      startPlayer: async (cand, _seek, signal) => {
        const nowRel = Date.now() - t0;
        const label = cand.fromOfficial ? 'official' : cand.source;
        if (pyncmdStartAt === null) {
          pyncmdStartAt = nowRel;
          state = { loading: true, playing: false, position: 0 };
          events.push(`start:${label}@${nowRel}`);
          if (cfg.firstCompletesInMs != null) {
            await new Promise((resolve, reject) => {
              const id = setTimeout(() => {
                if (signal.aborted) return;
                state = { loading: false, playing: true, position: 0.05 };
                events.push(`load:${label}@${Date.now() - t0}`);
                resolve();
              }, cfg.firstCompletesInMs);
              signal.addEventListener('abort', () => {
                clearTimeout(id);
                pyncmdCancelAt = Date.now() - t0;
                events.push(`cancel:${label}@${pyncmdCancelAt}`);
                reject(new Error('aborted'));
              }, { once: true });
            });
            return;
          }
          await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              pyncmdCancelAt = Date.now() - t0;
              events.push(`cancel:${label}@${pyncmdCancelAt}`);
              reject(new Error('aborted'));
            }, { once: true });
          });
          return;
        }
        secondStartAt = nowRel;
        secondSource = label;
        state = { loading: true, playing: false, position: 0 };
        events.push(`start:${label}@${nowRel}`);
        await new Promise((resolve, reject) => {
          const id = setTimeout(() => {
            if (signal.aborted) return;
            state = { loading: false, playing: true, position: 0.02 };
            events.push(`load:${label}@${Date.now() - t0}`);
            resolve();
          }, cfg.secondLoadMs ?? 200);
          signal.addEventListener('abort', () => {
            clearTimeout(id);
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
    });
    const res = await advanceToDone(job, name);
    return { pc, res, events, pyncmdStartAt, pyncmdCancelAt, secondStartAt, secondSource };
  };

  assert.equal(EARLY_OFFICIAL_PENDING_TAKEOVER_DELAY_MS, 1600);
  assert.equal(EARLY_OFFICIAL_PENDING_READY_WINDOW_MS, 1000);

  // 1) #87 3398362045 before (allowEarly=false -> 2500ms) vs after (allowEarly=true -> 1600ms, saving 900ms)
  const before = await runDualScenario('87-before', { allowEarly: false, secondLoadMs: 2926 });
  assert.equal(before.res.outcome, 'playing');
  assert.equal(before.res.winnerProviderKey, 'official');
  assert.equal(before.pyncmdCancelAt - before.pyncmdStartAt, 2500);
  assert.equal(before.pc.getPendingStartTakeoverCount(), 1);
  assert.equal(before.pc.getEarlyOfficialPendingTakeoverCount(), 0);
  assert.equal(before.pc.getEarlyOfficialPendingTakeoverWinCount(), 0);

  const after = await runDualScenario('87-after', { allowEarly: true, secondLoadMs: 2926 });
  assert.equal(after.res.outcome, 'playing');
  assert.equal(after.res.winnerProviderKey, 'official');
  assert.equal(after.pyncmdCancelAt - after.pyncmdStartAt, 1600);
  assert.equal(before.res.elapsedMs - after.res.elapsedMs, 900);
  assert.deepEqual(after.events.slice(0, 3), [
    'start:pyncmd@1371',
    'cancel:pyncmd@2971',
    'start:official@2971'
  ]);
  assert.equal(after.pc.getPendingStartTakeoverCount(), 1);
  assert.equal(after.pc.getEarlyOfficialPendingTakeoverCount(), 1);
  assert.equal(after.pc.getEarlyOfficialPendingTakeoverWinCount(), 1);
  assert.deepEqual(
    Object.keys(after.pc.recentTimings()[0]).sort(),
    ['elapsedMs', 'firstStartMs', 'fromCache', 'outcome', 'retry', 'rotations']
  );

  // 2) Fast song zero delay
  const fast = await runDualScenario('fast-song', { firstCompletesInMs: 180 });
  assert.equal(fast.res.outcome, 'playing');
  assert.equal(fast.res.winnerProviderKey, 'pyncmd');
  assert.equal(fast.pyncmdCancelAt, null);
  assert.equal(fast.res.elapsedMs, 1371 + 180);
  assert.equal(fast.pc.getPendingStartTakeoverCount(), 0);
  assert.equal(fast.pc.getEarlyOfficialPendingTakeoverCount(), 0);

  // 3) Exact official pinning: kuwo standby arrives before official, 1600ms MUST choose official
  const pinned = await runDualScenario('pin-official', {
    officialResolveAtMs: 1430,
    extraFallbacks: [
      makeProvider('kuwo', () => ({
        delayMs: 1390,
        candidate: {
          url: 'https://cdn.example.org/kuwo_early.mp3',
          source: 'kuwo',
          platform: 'kuwo',
          time: 220466,
          br: 320000
        }
      }))
    ]
  });
  assert.equal(pinned.res.outcome, 'playing');
  assert.equal(pinned.secondSource, 'official');
  assert.equal(pinned.pyncmdCancelAt - pinned.pyncmdStartAt, 1600);
  assert.equal(pinned.pc.getEarlyOfficialPendingTakeoverWinCount(), 1);

  // 4) Exclusions: same URL, resume position (>0), live position (>0), paused/offline, cancelled, manual
  const sameUrl = await runDualScenario('same-url', {
    officialUrl: 'https://cdn.example.org/pyncmd_3398362045.mp3',
    firstCompletesInMs: 3200
  });
  assert.equal(sameUrl.pc.getPendingStartTakeoverCount(), 0);
  assert.equal(sameUrl.pc.getEarlyOfficialPendingTakeoverCount(), 0);

  const resume = await runDualScenario('resume-pos', { initialPositionSec: 12, firstCompletesInMs: 3200 });
  assert.equal(resume.pc.getPendingStartTakeoverCount(), 0);
  assert.equal(resume.pc.getEarlyOfficialPendingTakeoverCount(), 0);

  const livePos = await runDualScenario('live-pos', {
    getPlayerPositionSec: () => 0.4,
    firstCompletesInMs: 3200
  });
  assert.equal(livePos.pc.getPendingStartTakeoverCount(), 0);
  assert.equal(livePos.pc.getEarlyOfficialPendingTakeoverCount(), 0);

  const paused = await runDualScenario('paused', {
    canReplacePendingStart: () => false,
    firstCompletesInMs: 3200
  });
  assert.equal(paused.pc.getPendingStartTakeoverCount(), 0);
  assert.equal(paused.pc.getEarlyOfficialPendingTakeoverCount(), 0);

  const manual = await runDualScenario('manual', {
    preserveSourceOrder: true,
    firstCompletesInMs: 3200
  });
  assert.equal(manual.pc.getPendingStartTakeoverCount(), 0);
  assert.equal(manual.pc.getEarlyOfficialPendingTakeoverCount(), 0);

  const cancelCtrl = new AbortController();
  setTimeout(() => cancelCtrl.abort(), 2000);
  const cancelled = await runDualScenario('cancelled', { externalSignal: cancelCtrl.signal });
  assert.equal(cancelled.res.outcome, 'cancelled');
  assert.equal(cancelled.pc.getEarlyOfficialPendingTakeoverCount(), 0);
  assert.equal(cancelled.secondStartAt, null);

  // 5) Non-target scenes MUST preserve original 2500ms general takeover
  for (const tc of [
    { name: 'force-refresh', cfg: { forceRefresh: true } },
    { name: 'non-pyncmd-first', cfg: { firstKey: 'kuwo' } },
    { name: 'official-after-1s', cfg: { officialResolveAtMs: 1371 + 1001 } },
    { name: 'official-temp-downgrade', cfg: { officialTemporaryDowngrade: true } },
    {
      name: 'non-official-only',
      cfg: {
        omitOfficial: true,
        extraFallbacks: [
          makeProvider('kuwo', () => ({
            delayMs: 1409,
            candidate: {
              url: 'https://cdn.example.org/kuwo_standby.mp3',
              source: 'kuwo',
              platform: 'kuwo',
              time: 220466,
              br: 320000
            }
          }))
        ]
      }
    },
    {
      name: 'guard-false-at-1600-true-at-2500',
      cfg: {
        canReplacePendingStart: (ms, _url, st) =>
          ms >= 3500 && st.loading && !st.playing && st.position === 0
      }
    }
  ]) {
    const out = await runDualScenario(tc.name, tc.cfg);
    assert.equal(out.res.outcome, 'playing', tc.name);
    assert.equal(out.pyncmdCancelAt - out.pyncmdStartAt, 2500, tc.name);
    assert.equal(out.pc.getPendingStartTakeoverCount(), 1, tc.name);
    assert.equal(out.pc.getEarlyOfficialPendingTakeoverCount(), 0, tc.name);
  }

  // 6) R106 early prefetch starting as pyncmd (skipHealthObserve) stays independent -> 2500ms
  {
    const pc = new PlaybackSourceCoordinator();
    const t0 = Date.now();
    let pfStart = null;
    let pfCancel = null;
    let state = { loading: false, playing: false, position: 0 };
    let officialCalls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r107-r106-independent',
      expectedDurationMs: 220466,
      budgetMs: 8000,
      startupWindowMs: 10000,
      canRetryTimeout: () => false,
      allowEarlyOfficialPendingTakeover: true,
      canReplacePendingStart: () => state.loading && !state.playing && state.position === 0,
      officialProvider: makeProvider('official', () => {
        officialCalls += 1;
        return { delayMs: 200 };
      }, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 400, error: new Error('429') })),
        makeProvider('kuwo', () => ({
          delayMs: 1650,
          candidate: { url: 'https://cdn.example.org/kuwo_1850.mp3', source: 'kuwo', platform: 'kuwo', time: 220466 }
        })),
        makeProvider('migu', () => ({ delayMs: 5000 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => ({
        url: 'https://cdn.example.org/early_pf.mp3',
        source: 'pyncmd',
        platform: 'pyncmd',
        verified: true
      }),
      probeUrl: async () => true,
      startPlayer: async (cand, _seek, signal) => {
        if (cand.url.includes('early_pf')) {
          pfStart = Date.now() - t0;
          state = { loading: true, playing: false, position: 0 };
          await new Promise((_r, rej) => {
            signal.addEventListener('abort', () => {
              pfCancel = Date.now() - t0;
              rej(new Error('aborted'));
            }, { once: true });
          });
        } else {
          state = { loading: false, playing: true, position: 0.05 };
        }
      }
    });
    const res = await advanceToDone(job, 'r106-independent');
    assert.equal(officialCalls, 1);
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.equal(pfCancel - pfStart, 2500);
    assert.equal(pc.getEarlyOfficialPendingTakeoverCount(), 0);
  }

  // 7) Second attempt (retry round after timeout) MUST NOT use 1600ms early takeover -> 2500ms
  {
    const pc = new PlaybackSourceCoordinator();
    const t0 = Date.now();
    let round = 0;
    let pyncmdStart = null;
    let pyncmdCancel = null;
    let state = { loading: false, playing: false, position: 0 };
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r107-retry-round-2500',
      expectedDurationMs: 220466,
      budgetMs: 8000,
      startupWindowMs: 10000,
      canRetryTimeout: () => true,
      allowEarlyOfficialPendingTakeover: true,
      canReplacePendingStart: () => state.loading && !state.playing && state.position === 0,
      officialProvider: makeProvider('official', () => {
        round += 1;
        if (round === 1) return { delayMs: 9000 };
        return {
          delayMs: 1409,
          candidate: { url: 'https://cdn.example.org/off_retry.mp3', source: 'official', platform: 'official', fromOfficial: true, time: 220466 }
        };
      }, true),
      fallbackProviders: [
        makeProvider('pyncmd', () => {
          if (round === 1) return { delayMs: 9000 };
          return {
            delayMs: 1371,
            candidate: { url: 'https://cdn.example.org/py_retry.mp3', source: 'pyncmd', platform: 'pyncmd', time: 220466 }
          };
        })
      ],
      probeUrl: async () => true,
      startPlayer: async (cand, _seek, signal) => {
        if (!cand.fromOfficial) {
          pyncmdStart = Date.now() - t0;
          state = { loading: true, playing: false, position: 0 };
          await new Promise((_r, rej) => {
            signal.addEventListener('abort', () => {
              pyncmdCancel = Date.now() - t0;
              rej(new Error('aborted'));
            }, { once: true });
          });
        } else {
          state = { loading: false, playing: true, position: 0.02 };
        }
      }
    });
    const res = await advanceToDone(job, 'retry-round-2500', 25000);
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'official');
    assert.equal(pyncmdCancel - pyncmdStart, 2500);
    assert.equal(pc.getEarlyOfficialPendingTakeoverCount(), 0);
  }
});

test('R107 迟到事件隔离、连续快切 A→B→C / A→B→A、上下文失效与 R106 早查竞争修复', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 3_000_000 });
  const flush = async (rounds = 10) => {
    for (let i = 0; i < rounds; i++) await Promise.resolve();
  };
  const makeProvider = (key, planFn, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal }) =>
      new Promise((resolve, reject) => {
        const spec = planFn();
        const id = setTimeout(() => {
          if (signal.aborted) return;
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal.addEventListener('abort', () => {
          clearTimeout(id);
          resolve(null);
        }, { once: true });
      })
  });
  const advanceToDone = async (job, label, maxMs = 15000) => {
    let settled = false;
    job.finally(() => { settled = true; });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 1) {
      t.mock.timers.tick(1);
      await flush(20);
    }
    if (!settled) throw new Error(`R107 race test timed out: ${label}`);
    return await job;
  };

  // 1) Late resolve from cancelled first pyncmd instance is completely ignored
  {
    const pc = new PlaybackSourceCoordinator();
    const winners = [];
    let lateResolve;
    let state = { loading: false, playing: false, position: 0 };
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r107-late-event',
      expectedDurationMs: 220466,
      budgetMs: 8000,
      startupWindowMs: 10000,
      canRetryTimeout: () => false,
      allowEarlyOfficialPendingTakeover: true,
      canReplacePendingStart: () => state.loading && !state.playing && state.position === 0,
      officialProvider: makeProvider('official', () => ({
        delayMs: 1409,
        candidate: {
          url: 'https://cdn.example.org/official_late.mp3',
          source: 'official',
          platform: 'official',
          fromOfficial: true,
          time: 220466
        }
      }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({
          delayMs: 1371,
          candidate: { url: 'https://cdn.example.org/pyncmd_late.mp3', source: 'pyncmd', platform: 'pyncmd', time: 220466 }
        }))
      ],
      probeUrl: async () => true,
      startPlayer: async (cand) => {
        winners.push(cand.url);
        if (!cand.fromOfficial) {
          state = { loading: true, playing: false, position: 0 };
          await new Promise((resolve) => { lateResolve = resolve; });
          return;
        }
        await new Promise((r) => setTimeout(r, 150));
        state = { loading: false, playing: true, position: 0.02 };
      }
    });
    const res = await advanceToDone(job, 'late-event');
    lateResolve?.();
    await flush();
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'official');
    assert.deepEqual(winners, [
      'https://cdn.example.org/pyncmd_late.mp3',
      'https://cdn.example.org/official_late.mp3'
    ]);
    assert.equal(pc.getEarlyOfficialPendingTakeoverWinCount(), 1);
  }

  // 2) Rapid A -> B -> C and A -> B -> A latest-request exclusive playback + listener cleanup
  for (const seq of [['A', 'B', 'C'], ['A', 'B', 'A']]) {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    const ctrls = [];
    const jobs = [];
    for (let i = 0; i < seq.length; i++) {
      const label = `${seq[i]}${i}`;
      const ac = new AbortController();
      if (ctrls.length > 0) ctrls[ctrls.length - 1].abort();
      ctrls.push(ac);
      const isLast = i === seq.length - 1;
      jobs.push(pc.playWithVerificationAndFallback({
        cacheKey: `r107-rapid-${seq[i]}`,
        expectedDurationMs: 220466,
        budgetMs: 8000,
        startupWindowMs: 10000,
        externalSignal: ac.signal,
        allowEarlyOfficialPendingTakeover: true,
        canReplacePendingStart: () => true,
        officialProvider: makeProvider('official', () => ({
          delayMs: isLast ? 120 : 1409,
          candidate: { url: `https://cdn.example.org/${label}_off.mp3`, source: 'official', platform: 'official', fromOfficial: true, time: 220466 }
        }), true),
        fallbackProviders: [
          makeProvider('pyncmd', () => ({
            delayMs: isLast ? 400 : 1371,
            candidate: { url: `https://cdn.example.org/${label}_py.mp3`, source: 'pyncmd', platform: 'pyncmd', time: 220466 }
          }))
        ],
        probeUrl: async () => true,
        startPlayer: async (cand) => {
          started.push(cand.url);
          if (!isLast) await new Promise(() => {});
        }
      }));
      t.mock.timers.tick(20);
      await flush();
    }
    const results = [];
    for (let i = 0; i < jobs.length; i++) {
      results.push(await advanceToDone(jobs[i], `rapid-${seq.join('')}-${i}`, 3000));
    }
    for (let i = 0; i < results.length - 1; i++) {
      assert.equal(results[i].outcome, 'cancelled');
    }
    assert.equal(results[results.length - 1].outcome, 'playing');
    assert.deepEqual(started, [`https://cdn.example.org/${seq[seq.length - 1]}${seq.length - 1}_off.mp3`]);
    assert.equal(pc.getEarlyOfficialPendingTakeoverCount(), 0);
  }

  // 3) Context changes invalidate cached entries cleanly
  {
    const pc = new PlaybackSourceCoordinator();
    pc.setCachedVerifiedUrl('r107-ctx', { url: 'https://cdn.example.org/c1.mp3', source: 'official', verified: true });
    assert.ok(pc.getCachedVerifiedUrl('r107-ctx'));
    pc.bumpAuthContext();
    assert.equal(pc.getCachedVerifiedUrl('r107-ctx'), null);
    pc.setCachedVerifiedUrl('r107-ctx', { url: 'https://cdn.example.org/c2.mp3', source: 'official', verified: true });
    pc.bumpQqBindingContext();
    assert.equal(pc.getCachedVerifiedUrl('r107-ctx'), null);
  }

  // 4) R106 race: early lookup in flight while kuwo claims & fails and migu standby fails -> NO false finishAllFailed!
  {
    const pc = new PlaybackSourceCoordinator();
    const starts = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r107-r106-inflight-all-fail',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 300 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: new Error('429') })),
        // kuwo resolves at 1810ms (during R106 lookup at 1800ms..1920ms), fails start at 1840ms
        makeProvider('kuwo', () => ({
          delayMs: 1510,
          candidate: { url: 'https://cdn.example.org/kuwo_fail.mp3', source: 'kuwo', platform: 'kuwo', time: 247507 }
        })),
        // migu resolves at 1820ms as standby, fails start at 1860ms -> inFlight=0 while early lookup still in flight!
        makeProvider('migu', () => ({
          delayMs: 1320,
          candidate: { url: 'https://cdn.example.org/migu_fail.mp3', source: 'migu', platform: 'migu', time: 247507 }
        }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => {
        await new Promise((r) => setTimeout(r, 120));
        return { url: 'https://cdn.example.org/early_rescue.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true };
      },
      probeUrl: async () => true,
      startPlayer: async (cand) => {
        starts.push(cand.url);
        if (cand.url.includes('fail')) {
          await new Promise((_r, rej) => setTimeout(() => rej(new Error('decode error')), 20));
        }
      }
    });
    const res = await advanceToDone(job, 'r106-inflight-all-fail');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'pyncmd');
    assert.equal(res.winner?.url, 'https://cdn.example.org/early_rescue.mp3');
    assert.equal(pc.getEarlyPrefetchHitCount(), 1);
    assert.equal(pc.getEarlyPrefetchWinCount(), 1);
    assert.equal(starts.filter((u) => u.includes('early_rescue')).length, 1);
  }

  // 5) R106 race: early hit returns during optimisticVerifiedAndFinishing, then kuwo fails -> rescues from standby (and respects ctx invalidation)
  for (const ctxValid of [true, false]) {
    const pc = new PlaybackSourceCoordinator();
    let valid = true;
    const started = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r107-r106-finishing-${ctxValid}`,
      expectedDurationMs: 247507,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 300 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: new Error('429') })),
        makeProvider('kuwo', () => ({
          delayMs: 1510, // 300 + 1510 = 1810ms -> starts during R106 lookup (1800..1840ms)
          candidate: { url: 'https://cdn.example.org/kuwo_throw.mp3', source: 'kuwo', platform: 'kuwo', time: 247507 }
        })),
        makeProvider('migu', () => ({ delayMs: 3000 }))
      ],
      isExhaustedPrefetchStillValid: () => valid,
      consumeExhaustedPrefetchFallback: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { url: 'https://cdn.example.org/early_standby.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true };
      },
      probeUrl: async () => true,
      startPlayer: async (cand) => {
        started.push(cand.url);
        if (cand.url.includes('kuwo_throw')) {
          await new Promise((_r, rej) => setTimeout(() => {
            if (!ctxValid) valid = false;
            rej(new Error('late decode fail'));
          }, 120));
        }
      }
    });
    const res = await advanceToDone(job, `r106-finishing-${ctxValid}`);
    if (ctxValid) {
      assert.equal(res.outcome, 'playing');
      assert.equal(res.winner?.url, 'https://cdn.example.org/early_standby.mp3');
      assert.equal(pc.getEarlyPrefetchWinCount(), 1);
    } else {
      assert.notEqual(res.winner?.url, 'https://cdn.example.org/early_standby.mp3');
      assert.equal(started.includes('https://cdn.example.org/early_standby.mp3'), false);
      assert.equal(pc.getEarlyPrefetchWinCount(), 0);
    }
  }

  // 6) R106 race: early lookup in flight while kuwo succeeds -> R106 aborted, zero double playback
  {
    const pc = new PlaybackSourceCoordinator();
    const started = [];
    let earlyAborted = false;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r107-r106-inflight-kuwo-win',
      expectedDurationMs: 247507,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 300 }), true),
      fallbackProviders: [
        makeProvider('pyncmd', () => ({ delayMs: 500, error: new Error('429') })),
        makeProvider('kuwo', () => ({
          delayMs: 1515,
          candidate: { url: 'https://cdn.example.org/kuwo_ok.mp3', source: 'kuwo', platform: 'kuwo', time: 247507 }
        })),
        makeProvider('migu', () => ({ delayMs: 3000 }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: ({ signal }) =>
        new Promise((resolve) => {
          const id = setTimeout(() => {
            resolve({ url: 'https://cdn.example.org/early_loser.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true });
          }, 120);
          signal.addEventListener('abort', () => {
            earlyAborted = true;
            clearTimeout(id);
            resolve(null);
          }, { once: true });
        }),
      probeUrl: async () => true,
      startPlayer: async (cand) => {
        started.push(cand.url);
      }
    });
    const res = await advanceToDone(job, 'r106-inflight-kuwo-win');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'kuwo');
    assert.equal(earlyAborted, true);
    assert.deepEqual(started, ['https://cdn.example.org/kuwo_ok.mp3']);
    assert.equal(pc.getEarlyPrefetchWinCount(), 0);
  }
});

test('R112 早查在途期间常规源耗尽直接收尾不重复查询，保留晚发布兜底与在途命中/取消隔离', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 4_000_000 });
  const flush = async (rounds = 20) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };
  const sleepWithAbort = (ms, signal) =>
    new Promise((resolve) => {
      const id = setTimeout(resolve, ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(id);
          resolve();
        },
        { once: true }
      );
    });
  const makeProvider = (key, planFn, isOfficial = false) => ({
    key,
    isOfficial,
    resolve: ({ signal }) =>
      new Promise((resolve, reject) => {
        const spec = planFn();
        if (!spec || spec.delayMs === 0) {
          if (signal?.aborted) return resolve(null);
          if (spec?.error) return reject(spec.error);
          return resolve(spec?.candidate ?? null);
        }
        const id = setTimeout(() => {
          if (signal?.aborted) return;
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(id);
            resolve(null);
          },
          { once: true }
        );
      })
  });
  const advanceToDone = async (job, label, maxMs = 15000) => {
    let settled = false;
    job.finally(() => {
      settled = true;
    });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 1) {
      t.mock.timers.tick(1);
      await flush(20);
    }
    if (!settled) throw new Error(`R112 test timed out: ${label}`);
    return await job;
  };
  const runCase = async (name, cfg) => {
    const t0 = Date.now();
    const pc = new PlaybackSourceCoordinator();
    const pfCalls = [];
    const started = [];
    const ac = cfg.cancelAtMs != null ? new AbortController() : null;
    const cancelTimer = ac ? setTimeout(() => ac.abort(), cfg.cancelAtMs) : undefined;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r112-${name}`,
      expectedDurationMs: 245000,
      budgetMs: 8000,
      startupWindowMs: 10000,
      externalSignal: ac?.signal,
      canRetryTimeout: () => false,
      allowPostNeutralGdWindow: true,
      allowSoleRotatingTailExtension: true,
      officialProvider: makeProvider('official', () => ({ delayMs: 180, candidate: null }), true),
      fallbackProviders: cfg.fallbackProviders,
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async ({ signal }) => {
        const idx = pfCalls.length;
        pfCalls.push(Date.now() - t0);
        return await cfg.prefetchImpl({ idx, signal });
      },
      probeUrl: async () => true,
      startPlayer: async (cand) => {
        started.push(cand.url);
      }
    });
    const res = await advanceToDone(job, name);
    if (cancelTimer !== undefined) clearTimeout(cancelTimer);
    return { pc, res, pfCalls, started };
  };
  const make560780790Fallbacks = () => [
    makeProvider('kuwo', () => ({ delayMs: 1190, candidate: null })),
    makeProvider('pyncmd', () => ({ delayMs: 0, candidate: null })),
    makeProvider('gdmusic', () => ({ delayMs: 0, candidate: null })),
    makeProvider('migu', () => ({ delayMs: 1680, candidate: null })),
    makeProvider('kugou', () => ({ delayMs: 497, candidate: null }))
  ];
  const makeRateLimitedFallbacks = (miguSpec, kuwoSpec) => [
    makeProvider('pyncmd', () => ({ delayMs: 300, error: new Error('status code 429') })),
    makeProvider('gdmusic', () => ({ delayMs: 0, candidate: null })),
    makeProvider('migu', () => miguSpec),
    makeProvider('kuwo', () => kuwoSpec),
    makeProvider('kugou', () => ({ delayMs: 0, candidate: null }))
  ];

  // D1: 560780790 shape exhausts at 1860ms during 1800..1980ms R106 miss -> single lookup, finishes at 1980ms
  {
    const out = await runCase('d1', {
      fallbackProviders: make560780790Fallbacks(),
      prefetchImpl: async ({ signal }) => {
        await sleepWithAbort(180, signal);
        return null;
      }
    });
    assert.equal(out.res.outcome, 'no-source');
    assert.equal(out.res.elapsedMs, 1980);
    assert.deepEqual(out.pfCalls, [1800]);
    assert.equal(out.pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // D2: 560780790 shape exhausts at 1860ms during 1800..2000ms R106 200ms timeout -> single lookup, finishes at 2000ms
  {
    const out = await runCase('d2', {
      fallbackProviders: make560780790Fallbacks(),
      prefetchImpl: async ({ signal }) => {
        await sleepWithAbort(250, signal);
        return null;
      }
    });
    assert.equal(out.res.outcome, 'no-source');
    assert.equal(out.res.elapsedMs, 2000);
    assert.deepEqual(out.pfCalls, [1800]);
    assert.equal(out.pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // D3: worst-case boundary exhaust at 1800ms during 1800..2000ms R106 timeout -> single lookup, finishes at 2000ms
  {
    const out = await runCase('d3', {
      fallbackProviders: makeRateLimitedFallbacks(
        { delayMs: 1620, candidate: null },
        { delayMs: 1500, candidate: null }
      ),
      prefetchImpl: async ({ signal }) => {
        await sleepWithAbort(250, signal);
        return null;
      }
    });
    assert.equal(out.res.outcome, 'no-source');
    assert.equal(out.res.elapsedMs, 2000);
    assert.deepEqual(out.pfCalls, [1800]);
    assert.equal(out.pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // D4: R106 callback throws after normal sources exhaust in-flight -> single lookup, finishes at 1920ms
  {
    const out = await runCase('d4', {
      fallbackProviders: make560780790Fallbacks(),
      prefetchImpl: async ({ signal }) => {
        await sleepWithAbort(120, signal);
        throw new Error('prefetch io failure');
      }
    });
    assert.equal(out.res.outcome, 'no-source');
    assert.equal(out.res.elapsedMs, 1920);
    assert.deepEqual(out.pfCalls, [1800]);
    assert.equal(out.pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // E1: normal sources exhaust at 1860ms while R106 is in flight and R106 hits at 1920ms -> R106 wins
  {
    const out = await runCase('e1', {
      fallbackProviders: make560780790Fallbacks(),
      prefetchImpl: async ({ idx, signal }) => {
        await sleepWithAbort(120, signal);
        if (idx === 0) {
          return {
            url: 'https://cdn.example.org/r112_early_hit.mp3',
            source: 'pyncmd',
            platform: 'pyncmd',
            verified: true
          };
        }
        return null;
      }
    });
    assert.equal(out.res.outcome, 'playing');
    assert.equal(out.res.winnerProviderKey, 'pyncmd');
    assert.equal(out.res.elapsedMs, 1920);
    assert.deepEqual(out.pfCalls, [1800]);
    assert.equal(out.pc.getEarlyPrefetchHitCount(), 1);
    assert.equal(out.pc.getEarlyPrefetchWinCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // E2: R106 misses at 1840ms while normal source runs until 1841ms (1ms later!) -> R102 STILL catches late publish
  {
    let latePublished = false;
    const out = await runCase('e2', {
      fallbackProviders: makeRateLimitedFallbacks(
        { delayMs: 1661, candidate: null },
        { delayMs: 1200, candidate: null }
      ),
      prefetchImpl: async ({ idx, signal }) => {
        await sleepWithAbort(40, signal);
        if (idx === 0) {
          latePublished = true;
          return null;
        }
        return latePublished
          ? {
              url: 'https://cdn.example.org/r112_late_1ms.mp3',
              source: 'pyncmd',
              platform: 'pyncmd',
              verified: true
            }
          : null;
      }
    });
    assert.equal(out.res.outcome, 'playing');
    assert.equal(out.res.winnerProviderKey, 'pyncmd');
    assert.deepEqual(out.pfCalls, [1800, 1841]);
    assert.equal(out.pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(out.pc.getEarlyPrefetchHitCount(), 0);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchWinCount(), 1);
  }

  // E3: R106 times out at 2000ms while normal source runs until 2005ms (5ms later!) -> R102 STILL catches late publish
  {
    const out = await runCase('e3', {
      fallbackProviders: makeRateLimitedFallbacks(
        { delayMs: 1825, candidate: null },
        { delayMs: 1200, candidate: null }
      ),
      prefetchImpl: async ({ idx, signal }) => {
        if (idx === 0) {
          await sleepWithAbort(250, signal);
          return null;
        }
        await sleepWithAbort(20, signal);
        return {
          url: 'https://cdn.example.org/r112_late_5ms.mp3',
          source: 'pyncmd',
          platform: 'pyncmd',
          verified: true
        };
      }
    });
    assert.equal(out.res.outcome, 'playing');
    assert.equal(out.res.winnerProviderKey, 'pyncmd');
    assert.deepEqual(out.pfCalls, [1800, 2005]);
    assert.equal(out.pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchWinCount(), 1);
  }

  // E4: late normal migu wins during R106 miss (1850ms) and after R106 timeout (2100ms)
  for (const tc of [
    { name: 'e4a', miguDelay: 1670, pfDelay: 180, expectedMs: 1850 },
    { name: 'e4b', miguDelay: 1920, pfDelay: 250, expectedMs: 2100 }
  ]) {
    const out = await runCase(tc.name, {
      fallbackProviders: makeRateLimitedFallbacks(
        {
          delayMs: tc.miguDelay,
          candidate: {
            url: `https://cdn.example.org/r112_${tc.name}.mp3`,
            source: 'migu',
            platform: 'migu',
            time: 245000
          }
        },
        { delayMs: 1000, candidate: null }
      ),
      prefetchImpl: async ({ signal }) => {
        await sleepWithAbort(tc.pfDelay, signal);
        return null;
      }
    });
    assert.equal(out.res.outcome, 'playing', tc.name);
    assert.equal(out.res.winnerProviderKey, 'migu', tc.name);
    assert.equal(out.res.elapsedMs, tc.expectedMs, tc.name);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 0, tc.name);
  }

  // E5: cancel during in-flight R106 finishes cancelled cleanly without R102 or stray start
  {
    const out = await runCase('e5', {
      cancelAtMs: 1850,
      fallbackProviders: makeRateLimitedFallbacks(
        { delayMs: 2500, candidate: null },
        { delayMs: 2500, candidate: null }
      ),
      prefetchImpl: async ({ signal }) => {
        await sleepWithAbort(180, signal);
        return null;
      }
    });
    assert.equal(out.res.outcome, 'cancelled');
    assert.equal(out.pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(out.pc.getExhaustedPrefetchCheckCount(), 0);
    assert.deepEqual(out.started, []);
  }
});

test('R118 排队中未启动 pyncmd 于 3.5s 复查接住 R102 已验证预取，不重复发同源请求且兼容 R106/R112', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 4_500_000 });
  const {
    PlaybackSourceCoordinator,
    EARLY_PREFETCH_LOOKUP_DELAY_MS,
    EARLY_QUEUED_PYNCMD_PREFETCH_LOOKUP_DELAY_MS
  } = await import('../src/renderer/services/playbackSourceCoordinator.ts');
  assert.equal(EARLY_PREFETCH_LOOKUP_DELAY_MS, 1800);
  assert.equal(EARLY_QUEUED_PYNCMD_PREFETCH_LOOKUP_DELAY_MS, 3500);

  const flush = async (rounds = 20) => {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
  };
  const sleepWithAbort = (ms, signal) =>
    new Promise((resolve) => {
      const id = setTimeout(resolve, ms);
      signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(id);
          resolve();
        },
        { once: true }
      );
    });
  const makeProvider = (key, planFn, isOfficial = false, onStart) => ({
    key,
    isOfficial,
    resolve: ({ signal }) =>
      new Promise((resolve, reject) => {
        onStart?.(key);
        const spec = planFn();
        if (!spec || spec.delayMs === 0) {
          if (signal?.aborted) return resolve(null);
          if (spec?.error) return reject(spec.error);
          return resolve(spec?.candidate ?? null);
        }
        const id = setTimeout(() => {
          if (signal?.aborted) return;
          if (spec.error) reject(spec.error);
          else resolve(spec.candidate ?? null);
        }, spec.delayMs);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(id);
            resolve(null);
          },
          { once: true }
        );
      })
  });
  const advanceToDone = async (job, label, maxMs = 20000) => {
    let settled = false;
    job.finally(() => {
      settled = true;
    });
    await flush();
    for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += 10) {
      t.mock.timers.tick(10);
      await flush(20);
    }
    if (!settled) throw new Error(`R118 test timed out: ${label}`);
    return await job;
  };

  // 1) R117 #65 (3399777345) equivalent timeline:
  //    kuwo/migu fail, gdmusic/kugou still running, pyncmd queued at tail;
  //    background R102 pyncmd publishes at +3359ms -> R118 checks at +3500ms, hits & wins,
  //    queued normal pyncmd is NEVER started (0 duplicate remote calls) & concurrency <= 2.
  {
    const pc = new PlaybackSourceCoordinator();
    const t0 = Date.now();
    const startedProviders = [];
    const pfCalls = [];
    const startedUrls = [];
    let cacheReady = false;
    setTimeout(() => {
      cacheReady = true;
    }, 3359);
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-3399777345-hit',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 845, candidate: null }), true, (k) => startedProviders.push(k)),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2680, candidate: null }), false, (k) => startedProviders.push(k)),
        makeProvider('migu', () => ({ delayMs: 2010, candidate: null }), false, (k) => startedProviders.push(k)),
        makeProvider('gdmusic', () => ({ delayMs: 3720, candidate: null }), false, (k) => startedProviders.push(k)),
        makeProvider('kugou', () => ({ delayMs: 2360, candidate: null }), false, (k) => startedProviders.push(k)),
        makeProvider(
          'pyncmd',
          () => ({
            delayMs: 800,
            candidate: { url: 'https://cdn.example.org/r118_remote_pyncmd.mp3', source: 'pyncmd', platform: 'pyncmd', time: 213281 }
          }),
          false,
          (k) => startedProviders.push(k)
        )
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async ({ signal }) => {
        pfCalls.push(Date.now() - t0);
        await sleepWithAbort(20, signal);
        if (!cacheReady || signal.aborted) return null;
        return {
          url: 'https://cdn.example.org/r118_prefetched_pyncmd.mp3',
          source: 'pyncmd',
          platform: 'pyncmd',
          verified: true,
          time: 213281
        };
      },
      probeUrl: async () => {
        await new Promise((r) => setTimeout(r, 40));
        return true;
      },
      startPlayer: async (cand) => {
        startedUrls.push(cand.url);
        await new Promise((r) => setTimeout(r, 40));
      }
    });
    const res = await advanceToDone(job, '3399777345-hit');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'pyncmd');
    assert.deepEqual(pfCalls, [3500]);
    assert.ok(res.elapsedMs <= 3600, `expected <=3600ms, got ${res.elapsedMs}`);
    assert.equal(res.maxObservedConcurrency, 2);
    assert.deepEqual(startedUrls, ['https://cdn.example.org/r118_prefetched_pyncmd.mp3']);
    assert.equal(startedProviders.includes('pyncmd'), false, 'queued normal pyncmd must not start when prefetch wins');
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getEarlyPrefetchHitCount(), 1);
    assert.equal(pc.getEarlyPrefetchWinCount(), 1);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // 2) Mid-probe slot-free race: kugou exits at +3540ms while R118 hit is probing (3520..3600ms)
  //    a) Hit passes probe -> queued pyncmd deferred and NEVER launched.
  //    b) Hit fails probe -> deferred queued pyncmd IS launched in finally and wins (no swallowed backup).
  for (const probePass of [true, false]) {
    const pc = new PlaybackSourceCoordinator();
    const startedProviders = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r118-defer-pyncmd-${probePass}`,
      expectedDurationMs: 213281,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null }), false, (k) => startedProviders.push(k)),
        makeProvider('migu', () => ({ delayMs: 2000, candidate: null }), false, (k) => startedProviders.push(k)),
        makeProvider('gdmusic', () => ({ delayMs: 3000, candidate: null }), false, (k) => startedProviders.push(k)),
        // kugou starts at 2800ms, exits at 3540ms (right in middle of 3520..3600ms probe)
        makeProvider('kugou', () => ({ delayMs: 740, candidate: null }), false, (k) => startedProviders.push(k)),
        makeProvider(
          'pyncmd',
          () => ({
            delayMs: 300,
            candidate: { url: 'https://cdn.example.org/r118_fallback_pyncmd.mp3', source: 'pyncmd', platform: 'pyncmd', time: 213281 }
          }),
          false,
          (k) => startedProviders.push(k)
        )
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async ({ signal }) => {
        await sleepWithAbort(20, signal);
        return {
          url: 'https://cdn.example.org/r118_prefetch_candidate.mp3',
          source: 'pyncmd',
          platform: 'pyncmd',
          verified: true,
          time: 213281
        };
      },
      probeUrl: async (url) => {
        await new Promise((r) => setTimeout(r, 80));
        if (url.includes('r118_prefetch_candidate')) return probePass;
        return true;
      },
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, `defer-pyncmd-${probePass}`);
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'pyncmd');
    if (probePass) {
      assert.equal(startedProviders.includes('pyncmd'), false, 'queued pyncmd must remain deferred on hit win');
      assert.equal(pc.getEarlyPrefetchWinCount(), 1);
    } else {
      assert.equal(startedProviders.includes('pyncmd'), true, 'queued pyncmd must rescue after prefetch probe failure');
      assert.equal(pc.getEarlyPrefetchHitCount(), 1);
      assert.equal(pc.getEarlyPrefetchWinCount(), 0);
      assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
    }
  }

  // 3) Miss at +3500ms does not slow normal winner; and if all fail after normal pyncmd runs,
  //    no second early check occurs, while R102 exhausted fallback still catches a late publish.
  {
    const pc = new PlaybackSourceCoordinator();
    const t0 = Date.now();
    const pfCalls = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-miss-normal-win',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('gdmusic', () => ({
          delayMs: 1300, // 2600 + 1300 = 3900ms
          candidate: { url: 'https://cdn.example.org/r118_gd_win.mp3', source: 'gdmusic', platform: 'gdmusic', time: 213281 }
        })),
        makeProvider('kugou', () => ({ delayMs: 2200, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 500, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async ({ signal }) => {
        pfCalls.push(Date.now() - t0);
        await sleepWithAbort(30, signal);
        return null;
      },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'miss-normal-win');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'gdmusic');
    assert.equal(res.elapsedMs, 3900);
    assert.deepEqual(pfCalls, [3500]);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getEarlyPrefetchHitCount(), 0);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
  }
  {
    const pc = new PlaybackSourceCoordinator();
    const t0 = Date.now();
    const pfCalls = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-miss-then-r102',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('gdmusic', () => ({ delayMs: 1400, candidate: null })), // 4000ms
        makeProvider('kugou', () => ({ delayMs: 1400, candidate: null })),   // 4200ms
        makeProvider('pyncmd', () => ({ delayMs: 400, candidate: null }))    // 4400ms
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async ({ signal }) => {
        const idx = pfCalls.length;
        pfCalls.push(Date.now() - t0);
        await sleepWithAbort(20, signal);
        if (idx === 0) return null;
        return {
          url: 'https://cdn.example.org/r118_late_r102.mp3',
          source: 'pyncmd',
          platform: 'pyncmd',
          verified: true,
          time: 213281
        };
      },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'miss-then-r102');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'pyncmd');
    assert.deepEqual(pfCalls, [3500, 4400]);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 1);
    assert.equal(pc.getExhaustedPrefetchWinCount(), 1);
  }

  // 4) Normal provider wins BEFORE 3500ms -> timer cleared, zero lookup;
  //    Normal provider claims DURING in-flight 3500ms lookup -> single startPlayer (no double play).
  {
    const pc = new PlaybackSourceCoordinator();
    let lookups = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-normal-before-3500',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 600, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 3200, candidate: null })),
        makeProvider('migu', () => ({
          delayMs: 2300, // 600 + 2300 = 2900ms < 3500ms (pyncmd still queued)
          candidate: { url: 'https://cdn.example.org/r118_migu_2900.mp3', source: 'migu', platform: 'migu', time: 213281 }
        })),
        makeProvider('pyncmd', () => ({ delayMs: 500, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => { lookups += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'normal-before-3500');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'migu');
    assert.equal(lookups, 0);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 0);
  }
  {
    const pc = new PlaybackSourceCoordinator();
    const startedUrls = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-race-during-lookup',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('gdmusic', () => ({
          delayMs: 930, // 2600 + 930 = 3530ms (during 3500..3580ms lookup)
          candidate: { url: 'https://cdn.example.org/r118_gd_race.mp3', source: 'gdmusic', platform: 'gdmusic', time: 213281 }
        })),
        makeProvider('kugou', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 500, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async ({ signal }) => {
        await sleepWithAbort(80, signal);
        return {
          url: 'https://cdn.example.org/r118_late_prefetch.mp3',
          source: 'pyncmd',
          platform: 'pyncmd',
          verified: true,
          time: 213281
        };
      },
      probeUrl: async () => true,
      startPlayer: async (cand) => { startedUrls.push(cand.url); }
    });
    const res = await advanceToDone(job, 'race-during-lookup');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'gdmusic');
    assert.deepEqual(startedUrls, ['https://cdn.example.org/r118_gd_race.mp3']);
    assert.equal(pc.getEarlyPrefetchWinCount(), 0);
  }

  // 5) Cancel before 3.5s, cancel during 3.5s lookup + A->B->A switch with late response -> zero leak
  {
    const pc = new PlaybackSourceCoordinator();
    const ac = new AbortController();
    let lookups = 0;
    setTimeout(() => ac.abort(), 2000);
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-cancel-before-3500',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      externalSignal: ac.signal,
      officialProvider: makeProvider('official', () => ({ delayMs: 600, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 600, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => { lookups += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'cancel-before-3500');
    assert.equal(res.outcome, 'cancelled');
    t.mock.timers.tick(2000);
    await flush();
    assert.equal(lookups, 0);
  }
  {
    const pc = new PlaybackSourceCoordinator();
    const startedUrls = [];
    const acA1 = new AbortController();
    let resolveStaleA1;
    const jobA1 = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-switch-A',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      externalSignal: acA1.signal,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('gdmusic', () => ({ delayMs: 3000, candidate: null })),
        makeProvider('kugou', () => ({ delayMs: 3000, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 500, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: () => new Promise((r) => { resolveStaleA1 = r; }),
      probeUrl: async () => true,
      startPlayer: async (cand) => { startedUrls.push(cand.url); }
    });
    await flush();
    for (let ms = 0; ms < 3520; ms += 20) {
      t.mock.timers.tick(20);
      await flush();
    }
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    acA1.abort();
    const resA1 = await advanceToDone(jobA1, 'r118-switch-A1', 500);
    assert.equal(resA1.outcome, 'cancelled');

    const jobB = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-switch-B',
      expectedDurationMs: 200000,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 200, candidate: { url: 'https://cdn.example.org/r118_B.mp3', source: 'official', time: 200000 } }), true),
      fallbackProviders: [makeProvider('pyncmd', () => ({ delayMs: 1000 }))],
      probeUrl: async () => true,
      startPlayer: async (cand) => { startedUrls.push(cand.url); }
    });
    assert.equal((await advanceToDone(jobB, 'r118-switch-B', 1000)).outcome, 'playing');

    const jobA2 = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-switch-A',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 200, candidate: { url: 'https://cdn.example.org/r118_A2.mp3', source: 'official', time: 213281 } }), true),
      fallbackProviders: [makeProvider('pyncmd', () => ({ delayMs: 1000 }))],
      probeUrl: async () => true,
      startPlayer: async (cand) => { startedUrls.push(cand.url); }
    });
    assert.equal((await advanceToDone(jobA2, 'r118-switch-A2', 1000)).outcome, 'playing');
    resolveStaleA1?.({ url: 'https://cdn.example.org/r118_stale_A1.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true });
    await flush();
    assert.equal(startedUrls.includes('https://cdn.example.org/r118_stale_A1.mp3'), false);
  }

  // 6) Exclusions: pyncmd unconfigured, no independent fallback attempted, manual order, resume,
  //    forceRefresh, tight budget, invalid context, no official provider, disabled callback, trial candidate
  for (const tc of [
    { name: 'pyncmd_unconfigured', fb: ['kuwo', 'migu', 'gdmusic', 'kugou'], opts: {} },
    { name: 'no_independent_fallback', fb: ['gdmusic', 'joox', 'qq', 'pyncmd'], opts: { winKey: 'gdmusic', winDelayMs: 4000, delayMs: 2000 } },
    { name: 'preserve_source_order', fb: ['kuwo', 'migu', 'gdmusic', 'kugou', 'pyncmd'], opts: { preserveSourceOrder: true } },
    { name: 'resume_pos', fb: ['kuwo', 'migu', 'gdmusic', 'kugou', 'pyncmd'], opts: { initialPositionSec: 30 } },
    { name: 'force_refresh', fb: ['kuwo', 'migu', 'gdmusic', 'kugou', 'pyncmd'], opts: { forceRefresh: true } },
    { name: 'tight_budget', fb: ['kuwo', 'migu', 'gdmusic', 'kugou', 'pyncmd'], opts: { budgetMs: 4200 } },
    { name: 'invalid_ctx', fb: ['kuwo', 'migu', 'gdmusic', 'kugou', 'pyncmd'], opts: { isExhaustedPrefetchStillValid: () => false } },
    { name: 'no_official', fb: ['kuwo', 'migu', 'gdmusic', 'kugou', 'pyncmd'], opts: { noOfficial: true } },
    { name: 'disabled_callback', fb: ['kuwo', 'migu', 'gdmusic', 'kugou', 'pyncmd'], opts: { disableCb: true } }
  ]) {
    const pc = new PlaybackSourceCoordinator();
    let calls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: `r118-excl-${tc.name}`,
      expectedDurationMs: 213281,
      budgetMs: tc.opts.budgetMs ?? 8000,
      canRetryTimeout: () => false,
      preserveSourceOrder: tc.opts.preserveSourceOrder,
      initialPositionSec: tc.opts.initialPositionSec,
      forceRefresh: tc.opts.forceRefresh,
      officialProvider: tc.opts.noOfficial ? null : makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: tc.fb.map((k) =>
        makeProvider(k, () => ({
          delayMs: tc.opts.winKey === k ? (tc.opts.winDelayMs ?? 2500) : (tc.opts.delayMs ?? 2500),
          candidate:
            tc.opts.winKey === k
              ? { url: `https://cdn.example.org/r118_excl_${k}.mp3`, source: k, platform: k, time: 213281 }
              : null
        }))
      ),
      isExhaustedPrefetchStillValid: tc.opts.isExhaustedPrefetchStillValid ?? (() => true),
      consumeExhaustedPrefetchFallback: tc.opts.disableCb
        ? undefined
        : async () => { calls += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, tc.name);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 0, tc.name);
    if (tc.name !== 'resume_pos' && tc.name !== 'tight_budget') {
      assert.equal(calls, 0, tc.name);
    }
  }

  // 7) Compatibility with existing R106 & R112:
  //    a) Queued pyncmd starts at 2000ms (cancels 3.5s timer) and stays running past 3500ms -> NO check at 3500ms.
  //    b) Queued pyncmd starts at 2000ms and exits null at 2400ms -> R106 fires immediately at 2400ms (not delayed to 3500ms).
  //    c) R112 invariant under R118: all normal sources exhaust during 3500..3680ms lookup -> finishes at 3680ms without duplicate R102.
  {
    const pc = new PlaybackSourceCoordinator();
    let lookups = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-pyncmd-starts-before-3500-wins',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 4000, candidate: null })),
        makeProvider('pyncmd', () => ({
          delayMs: 2000, // starts at 2000ms, finishes at 4000ms (crossing 3500ms while active!)
          candidate: { url: 'https://cdn.example.org/r118_running_pyncmd.mp3', source: 'pyncmd', platform: 'pyncmd', time: 213281 }
        }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => { lookups += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'pyncmd-running-past-3500');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'pyncmd');
    assert.equal(lookups, 0);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 0);
  }
  {
    const pc = new PlaybackSourceCoordinator();
    const t0 = Date.now();
    const pfCalls = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-fallback-to-r106-at-2400',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 4000, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 400, candidate: null })), // starts 2000ms, exits 2400ms
        makeProvider('kugou', () => ({ delayMs: 3000, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => {
        pfCalls.push(Date.now() - t0);
        return { url: 'https://cdn.example.org/r118_r106_2400.mp3', source: 'pyncmd', platform: 'pyncmd', verified: true, time: 213281 };
      },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'fallback-to-r106-2400');
    assert.equal(res.outcome, 'playing');
    assert.deepEqual(pfCalls, [2400]);
    assert.equal(pc.getEarlyPrefetchWinCount(), 1);
  }
  {
    const pc = new PlaybackSourceCoordinator();
    const t0 = Date.now();
    const pfCalls = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-r112-exhaust-during-3500',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('gdmusic', () => ({ delayMs: 950, candidate: null })),  // 2600 + 950 = 3550ms
        makeProvider('kugou', () => ({ delayMs: 760, candidate: null })),    // 2800 + 760 = 3560ms
        makeProvider('pyncmd', () => ({ delayMs: 0, candidate: null }))      // cooled 0ms at 3550ms -> exhausts at 3560ms during 3500..3680ms lookup!
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async ({ signal }) => {
        pfCalls.push(Date.now() - t0);
        await sleepWithAbort(180, signal);
        return null;
      },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    const res = await advanceToDone(job, 'r112-exhaust-during-3500');
    assert.equal(res.outcome, 'no-source');
    assert.equal(res.elapsedMs, 3680);
    assert.deepEqual(pfCalls, [3500]);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getExhaustedPrefetchCheckCount(), 0);
  }

  // 8) Trial prefetch URL rejected + earlier rejected normal candidate suppresses 3.5s check + retry round excluded
  {
    const pc = new PlaybackSourceCoordinator();
    const startedUrls = [];
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-trial-prefetch-rejected',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 2600, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('gdmusic', () => ({
          delayMs: 1400, // 4000ms
          candidate: { url: 'https://cdn.example.org/r118_real_gd.mp3', source: 'gdmusic', platform: 'gdmusic', time: 213281 }
        })),
        makeProvider('kugou', () => ({ delayMs: 2000, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 500, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => ({
        url: 'https://cdn.example.org/r118_trial_30s.mp3',
        source: 'pyncmd',
        platform: 'pyncmd',
        verified: true,
        freeTrialInfo: { start: 0, end: 30 },
        time: 30000
      }),
      probeUrl: async () => true,
      startPlayer: async (cand) => { startedUrls.push(cand.url); }
    });
    const res = await advanceToDone(job, 'trial-prefetch-rejected');
    assert.equal(res.outcome, 'playing');
    assert.equal(res.winnerProviderKey, 'gdmusic');
    assert.deepEqual(startedUrls, ['https://cdn.example.org/r118_real_gd.mp3']);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 1);
    assert.equal(pc.getEarlyPrefetchHitCount(), 0);
  }
  {
    const pc = new PlaybackSourceCoordinator();
    let lookups = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-rejected-normal-clears-timer',
      expectedDurationMs: 213281,
      budgetMs: 8000,
      canRetryTimeout: () => false,
      officialProvider: makeProvider('official', () => ({ delayMs: 600, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({
          delayMs: 1500,
          candidate: { url: 'https://cdn.example.org/r118_kuwo_trial.mp3', source: 'kuwo', platform: 'kuwo', freeTrialInfo: { start: 0, end: 30 }, time: 30000 }
        })),
        makeProvider('migu', () => ({ delayMs: 3600, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 1000, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => { lookups += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, 'rejected-normal-clears-timer');
    assert.equal(lookups, 0);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 0);
  }
  {
    // Round 1 times out (no pyncmd prefetch during round 1) -> Round 2 (retry=true) must NOT trigger early check
    const pc = new PlaybackSourceCoordinator();
    let calls = 0;
    const job = pc.playWithVerificationAndFallback({
      cacheKey: 'r118-retry-round-excluded',
      expectedDurationMs: 213281,
      budgetMs: 4200, // round 1 tight -> no early check; times out -> round 2 has retry=true
      canRetryTimeout: () => true,
      officialProvider: makeProvider('official', () => ({ delayMs: 800, candidate: null }), true),
      fallbackProviders: [
        makeProvider('kuwo', () => ({ delayMs: 6000, candidate: null })),
        makeProvider('migu', () => ({ delayMs: 6000, candidate: null })),
        makeProvider('pyncmd', () => ({ delayMs: 6000, candidate: null }))
      ],
      isExhaustedPrefetchStillValid: () => true,
      consumeExhaustedPrefetchFallback: async () => { calls += 1; return null; },
      probeUrl: async () => true,
      startPlayer: async () => {}
    });
    await advanceToDone(job, 'retry-round-excluded', 30000);
    assert.equal(calls, 0);
    assert.equal(pc.getEarlyPrefetchCheckCount(), 0);
  }
});

test('歌单文本导入：跳过纯分享链接行，拆包独立外层书名号/直角引号，并保留复合标题中的内部书名号', () => {
  const input = [
    'https://y.qq.com/n/ryqq/playlist/7654321',
    '  http://music.163.com/playlist?id=998877  ',
    '1. 《晴天》 - 周杰伦',
    '2. 「七里香」 / 周杰伦',
    '3. 『夜曲』 - 周杰伦',
    '4. 贝多芬: 《月光奏鸣曲》第一乐章 - 郎朗',
    '5. 《红楼梦》插曲《枉凝眉》 - 陈力',
    '6. 晴天 - 周杰伦',
    '7. 稻香-周杰伦'
  ].join('\n');

  const res = parsePlaylistTextLines(input);
  assert.equal(res.duplicateCount, 1);
  assert.equal(res.truncatedCount, 0);
  assert.deepEqual(
    res.tracks.map(t => ({ title: t.title, artist: t.artist })),
    [
      { title: '晴天', artist: '周杰伦' },
      { title: '七里香', artist: '周杰伦' },
      { title: '夜曲', artist: '周杰伦' },
      { title: '贝多芬: 《月光奏鸣曲》第一乐章', artist: '郎朗' },
      { title: '《红楼梦》插曲《枉凝眉》', artist: '陈力' },
      { title: '稻香', artist: '周杰伦' }
    ]
  );
});

test('起播诊断只统计成功就绪耗时，失败、超时和取消不能拉低中位数', () => {
  const sample = (outcome, firstStartMs, elapsedMs) =>
    ({ outcome, firstStartMs, elapsedMs, rotations: 0, retry: false, fromCache: false });
  const failed = [
    sample('timeout', 3, 8000),
    sample('cancelled', 9, 105),
    sample('no-source', 1, 20),
    sample('autoplay-blocked', 0, 100)
  ];
  const empty = collectCoordinatorDiagnosticsSnapshot({ recentTimings: () => failed });
  assert.equal(empty.playingCount, 0);
  assert.equal(empty.p50StartMs, null);
  assert.equal(empty.maxStartMs, null);
  const full = collectCoordinatorDiagnosticsSnapshot({
    recentTimings: () => [
      ...failed, sample('playing', 19, 2598), sample('playing', 0, 82),
      sample('playing', 50, Infinity), sample('playing', 100, -2)
    ]
  });
  assert.equal(full.sampleCount, 8);
  assert.equal(full.p50StartMs, 1340);
  assert.equal(full.avgStartMs, 1340);
  assert.equal(full.maxStartMs, 2598);
  assert.equal(full.p90StartMs, 2598);
  const report = formatSanitizedDiagnosticsReport({ platform: 'android', coordinator: full });
  assert.match(report, /timeout=1 noSource=1 cancelled=1 blocked=1/);
  const tail = collectCoordinatorDiagnosticsSnapshot({
    recentTimings: () => [90, 20, 6000, 40, 30, 50, 60, 80, 10, 70].map(ms => sample('playing', 0, ms))
  });
  assert.equal(tail.p50StartMs, 55);
  assert.equal(tail.p90StartMs, 90);
  assert.equal(tail.maxStartMs, 6000);
});

test('起播诊断将超时再试合为一次点播，含首轮等待且与并行点播隔离', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const pc = new PlaybackSourceCoordinator();
  const track = { url: 'https://audio.example.test/fixture.wav', verified: true, source: 'test' };
  let calls = 0;
  const pending = pc.playWithVerificationAndFallback({
    cacheKey: 'slow-fixture',
    budgetMs: 800,
    canRetryTimeout: () => true,
    fallbackProviders: [{ key: 'test', resolve: async () => ++calls === 1 ? new Promise(() => {}) : track }],
    probeUrl: async () => true,
    startPlayer: () => new Promise(resolve => setTimeout(resolve, 210))
  });
  await setImmediate();
  t.mock.timers.tick(800);
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(pc.recentTimings().length, 0);
  pc.setCachedVerifiedUrl('fast-fixture', track);
  const fast = pc.playWithVerificationAndFallback({
    cacheKey: 'fast-fixture', fallbackProviders: [],
    probeUrl: async () => true, startPlayer: async () => {}
  });
  assert.equal((await fast).outcome, 'playing');
  t.mock.timers.tick(210);
  await setImmediate();
  const result = await pending;
  assert.equal(result.outcome, 'playing');
  assert.equal(result.elapsedMs, 1010);
  const rows = pc.recentTimings();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(x => [x.outcome, x.retry, x.firstStartMs, x.elapsedMs]), [
    ['playing', false, 0, 0], ['playing', true, 800, 1010]
  ]);
  const snap = collectCoordinatorDiagnosticsSnapshot(pc);
  assert.equal(snap.playingCount, 2);
  assert.equal(snap.retryCount, 1);
  assert.equal(snap.p50StartMs, 505);
  assert.doesNotMatch(JSON.stringify(rows), /fixture|https:|example/);
});

test('起播诊断不把浏览器阻止自动播放算成成功，不再发起额外加载', async () => {
  const pc = new PlaybackSourceCoordinator();
  let starts = 0;
  for (let i = 0; i < 14; i++) {
    const cacheKey = 'blocked-' + i;
    pc.setCachedVerifiedUrl(cacheKey, { url: 'https://audio.example.test/blocked.wav', verified: true });
    await pc.playWithVerificationAndFallback({
      cacheKey, canRetryTimeout: () => true, fallbackProviders: [],
      probeUrl: async () => true,
      startPlayer: async () => { starts++; return 'autoplay-blocked'; }
    });
  }
  assert.equal(starts, 14);
  const snap = collectCoordinatorDiagnosticsSnapshot(pc);
  assert.equal(snap.sampleCount, 12);
  assert.equal(snap.playingCount, 0);
  assert.equal(snap.p50StartMs, null);
  assert.equal(snap.outcomes['autoplay-blocked'], 12);
});

test('播放与音源诊断：统计切歌时延与优化计数，严格过滤敏感字段并生成脱敏报告', async () => {
  // 1) Coordinator snapshot aggregation (P50 / avg / max / cache hit rate / counters)
  const snapshot = collectCoordinatorDiagnosticsSnapshot({
    recentTimings: () => [
      { outcome: 'playing', firstStartMs: 200, elapsedMs: 250, rotations: 0, retry: false, fromCache: true },
      { outcome: 'playing', firstStartMs: 500, elapsedMs: 520, rotations: 1, retry: false, fromCache: false },
      { outcome: 'playing', firstStartMs: 1100, elapsedMs: 1150, rotations: 2, retry: true, fromCache: true },
      { outcome: 'no-source', firstStartMs: null, elapsedMs: 4200, rotations: 1, retry: true, fromCache: false }
    ],
    getPendingStartTakeoverCount: () => 2,
    getEarlyOfficialPendingTakeoverCount: () => 3,
    getEarlyOfficialPendingTakeoverWinCount: () => 2,
    getEarlyPrefetchCheckCount: () => 4,
    getEarlyPrefetchHitCount: () => 3,
    getEarlyPrefetchWinCount: () => 2,
    getExhaustedPrefetchCheckCount: () => 1,
    getExhaustedPrefetchHitCount: () => 1,
    getExhaustedPrefetchWinCount: () => 1
  });
  assert.equal(snapshot.sampleCount, 4);
  assert.equal(snapshot.playingCount, 3);
  assert.equal(snapshot.cacheHitCount, 2);
  assert.equal(snapshot.cacheHitRatePct, 50);
  assert.equal(snapshot.retryCount, 2);
  assert.equal(snapshot.totalRotations, 4);
  assert.equal(snapshot.p50StartMs, 520);
  assert.equal(snapshot.avgStartMs, 640);
  assert.equal(snapshot.maxStartMs, 1150);
  assert.equal(snapshot.counters.pendingStartTakeovers, 2);
  assert.equal(snapshot.counters.earlyPrefetchWins, 2);

  // Real coordinator instance works with zero samples
  const emptySnap = collectCoordinatorDiagnosticsSnapshot(new PlaybackSourceCoordinator());
  assert.equal(emptySnap.sampleCount, 0);
  assert.equal(emptySnap.p50StartMs, null);
  assert.equal(emptySnap.cacheHitRatePct, null);

  // 2) Sanitizer strips injected sensitive fields and rejects invalid status/keys
  const dirtyAxiosResp = {
    data: {
      code: 200,
      secretToken: 'x-alger-secret-token-123',
      cookie: 'MUSIC_U=secretcookie',
      lastUrl: 'https://cdn.example.invalid/secret.mp3',
      sources: {
        pyncmd: { coolingDown: true, url: 'https://leak.invalid/a.mp3' },
        gdmusic: { coolingDown: true },
        kuwo: { coolingDown: false },
        migu: { coolingDown: false },
        kugou: { coolingDown: false },
        injected_source: { coolingDown: true }
      },
      sourceOutcomes: {
        pyncmd_ok: 5,
        kuwo_timeout: 2,
        'https://evil.invalid/track': 99,
        'cookie_MUSIC_U': 1,
        '../etc/passwd': 3,
        migu_zero: 0
      },
      counters: {
        kuwoHardRejectExtension: 1,
        kuwoCooledTailSearchExpand: 2,
        kuwoCooledTailProbe: 3,
        kuwoCooledTailWin: 1,
        prefetchHandoffHit: 4,
        exhaustedPyncmdPublish: 2,
        exhaustedPyncmdHit: 1,
        prefetchForegroundYield: 3,
        kugouPrefetchYieldSkip: 1,
        injectedCounter: 999
      }
    }
  };
  const cleanNative = sanitizeNativeDiagnosticsPayload(dirtyAxiosResp);
  assert.ok(cleanNative);
  assert.equal(cleanNative.sources.pyncmd.coolingDown, true);
  assert.equal(cleanNative.sources.gdmusic.coolingDown, true);
  assert.equal(cleanNative.sources.kuwo.coolingDown, false);
  assert.equal('injected_source' in cleanNative.sources, false);
  assert.deepEqual(cleanNative.sourceOutcomes, { kuwo_timeout: 2, pyncmd_ok: 5 });
  assert.equal(cleanNative.counters.prefetchHandoffHit, 4);
  assert.equal(cleanNative.counters.exhaustedPyncmdHit, 1);
  assert.equal('injectedCounter' in cleanNative.counters, false);

  assert.equal(sanitizeNativeDiagnosticsPayload({ data: { code: 401, msg: 'Unauthorized' } }), null);
  assert.equal(sanitizeNativeDiagnosticsPayload(null), null);

  // 3) Fetcher wrapper passes path + timeout and fails safely
  const calls = [];
  const fetched = await fetchAndroidPlaybackDiagnostics(async (path, opts) => {
    calls.push({ path, opts });
    return dirtyAxiosResp;
  }, 1800);
  assert.deepEqual(calls, [{ path: '/diagnostics/playback', opts: { timeout: 1800 } }]);
  assert.equal(fetched?.sources.pyncmd.coolingDown, true);
  const failed = await fetchAndroidPlaybackDiagnostics(async () => {
    throw new Error('ECONNREFUSED');
  });
  assert.equal(failed, null);

  // 4) Formatted report is strictly sanitized (zero URLs/cookies/tokens/paths)
  const report = formatSanitizedDiagnosticsReport({
    platform: 'android https://leak.invalid/x',
    appVersion: '1.1.5',
    coordinator: snapshot,
    native: cleanNative,
    capturedAt: '2026-12-25T05:00:00.000Z'
  });
  assert.match(report, /\[Playback Diagnostics \| Sanitized\]/);
  assert.match(report, /p50=520ms avg=640ms max=1150ms/);
  assert.match(report, /pyncmd:cooldown gdmusic:cooldown kuwo:ok migu:ok kugou:ok/);
  assert.match(report, /prefetchHandoff=4/);
  for (const forbidden of ['http://', 'https://', 'secret', 'MUSIC_U', 'cookie', 'passwd', 'leak.invalid']) {
    assert.equal(report.toLowerCase().includes(forbidden.toLowerCase()), false, `leaked ${forbidden}`);
  }
});

test('自托管曲库表单校验、回环流 URL 构造、Token 剥离与会话刷新守卫', async () => {
  // 1) RFC1918 & SSRF URL 表单校验
  assert.equal(isRfc1918Ipv4Host('192.168.1.20'), true);
  assert.equal(isRfc1918Ipv4Host('10.0.0.5'), true);
  assert.equal(isRfc1918Ipv4Host('172.16.4.8'), true);
  assert.equal(isRfc1918Ipv4Host('172.32.0.1'), false);
  assert.equal(isRfc1918Ipv4Host('127.0.0.1'), false);

  assert.equal(
    validateSelfHostedServerForm({
      name: 'NAS',
      type: 'subsonic',
      baseUrl: 'https://music.example.com:4533/',
      username: 'alice',
      password: 'pw',
      allowLanHttp: false
    }).valid,
    true
  );

  // 公网 HTTP / 回环 / 云元数据 / 内嵌 userinfo / 未勾选 allowLanHttp 的局域网均拒绝
  for (const bad of [
    { baseUrl: 'http://8.8.8.8:4533', allowLanHttp: true },
    { baseUrl: 'http://192.168.1.10:4533', allowLanHttp: false },
    { baseUrl: 'http://127.0.0.1:4533', allowLanHttp: true },
    { baseUrl: 'https://localhost:4533', allowLanHttp: true },
    { baseUrl: 'https://nas.local:4533', allowLanHttp: true },
    { baseUrl: 'http://169.254.169.254/latest', allowLanHttp: true },
    { baseUrl: 'https://user:pass@music.example.com', allowLanHttp: true },
    { baseUrl: 'file:///etc/passwd', allowLanHttp: true }
  ]) {
    const res = validateSelfHostedServerForm({
      name: 'Bad',
      type: 'subsonic',
      baseUrl: bad.baseUrl,
      username: 'alice',
      password: 'pw',
      allowLanHttp: bad.allowLanHttp
    });
    assert.equal(res.valid, false, `must reject ${bad.baseUrl}`);
  }

  // 允许局域网 HTTP + 编辑已有密码可留空
  const lanRes = validateSelfHostedServerForm(
    {
      id: 'sh_12345678',
      name: 'Home',
      type: 'subsonic',
      baseUrl: 'http://192.168.1.20:4533/',
      username: 'alice',
      password: '',
      allowLanHttp: true,
      hasSecret: true
    },
    true
  );
  assert.equal(lanRes.valid, true);
  assert.equal(lanRes.normalizedBaseUrl, 'http://192.168.1.20:4533');

  // 2) 回环 URL 仅允许 http://127.0.0.1:<port>
  assert.equal(buildSelfHostedStreamUrl('https://evil.com', 'tok', 'sh_1', 'tr1'), '');
  const streamUrl = buildSelfHostedStreamUrl('http://127.0.0.1:30488', 'tokA', 'sh_1', 'tr1');
  assert.match(streamUrl, /^http:\/\/127\.0\.0\.1:30488\/selfhosted\/stream\?/);
  assert.ok(streamUrl.includes('serverId=sh_1'));
  assert.ok(streamUrl.includes('item=tr1'));
  assert.ok(streamUrl.includes('token=tokA'));

  const coverUrl = buildSelfHostedCoverUrl('http://127.0.0.1:30488', 'tokA', 'sh_1', 'cov1');
  assert.match(coverUrl, /^http:\/\/127\.0\.0\.1:30488\/selfhosted\/cover\?/);

  // 3) SongResult 转换、持久化剥离 Token、重启后动态刷新新 Token
  const song = toSelfHostedSongResult(
    { id: 'sh_1', name: 'Home Nav', type: 'subsonic' },
    {
      itemId: 'tr-99',
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      durationMs: 269000,
      sizeBytes: 9000000,
      suffix: 'flac',
      bitRateKbps: 960,
      coverId: 'cov-99'
    },
    { baseUrl: 'http://127.0.0.1:30488', token: 'oldTok' }
  );
  assert.equal(isSelfHostedSong(song), true);
  assert.equal(song.source, 'selfhosted');
  assert.equal(song.playbackMeta?.qualityLabel, 'FLAC');
  assert.ok(song.playMusicUrl?.includes('token=oldTok'));

  const [stripped] = stripSelfHostedSessionTokensForStorage([song]);
  assert.equal(stripped.playMusicUrl, undefined);
  assert.equal(stripped.picUrl, '');
  assert.equal(stripped.selfHostedTrack?.itemId, 'tr-99');

  const refreshed = refreshSelfHostedTrackUrls(stripped, {
    baseUrl: 'http://127.0.0.1:31999',
    token: 'newSessionTok'
  });
  assert.ok(refreshed.playMusicUrl?.startsWith('http://127.0.0.1:31999/selfhosted/stream?'));
  assert.ok(refreshed.playMusicUrl?.includes('token=newSessionTok'));
  assert.ok(refreshed.picUrl.includes('token=newSessionTok'));

  // 4) 请求封装仅发往 127.0.0.1 回环并携带 X-Alger-Token
  const seenFetch = [];
  const servers = await listSelfHostedServers({
    baseUrl: 'http://127.0.0.1:30488',
    token: 'hdrTok',
    fetchImpl: async (url, init) => {
      seenFetch.push({ url, headers: init?.headers });
      return new Response(
        JSON.stringify({
          code: 200,
          servers: [{ id: 'sh_1', name: 'NAS', type: 'subsonic', baseUrl: 'https://n.example.com', username: 'u', rootPath: '/', allowLanHttp: false, hasSecret: true }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
  });
  assert.equal(servers.length, 1);
  assert.equal(seenFetch[0].url, 'http://127.0.0.1:30488/selfhosted/servers');
  assert.equal(seenFetch[0].headers['X-Alger-Token'], 'hdrTok');

  // 5) 局域网内网访问一键引导与 WebDAV 面包屑工具
  assert.equal(detectLanHttpHint('http://192.168.1.20:4533', false), true);
  assert.equal(detectLanHttpHint('http://10.0.0.8:5244/dav', false), true);
  assert.equal(detectLanHttpHint('https://192.168.1.20:4533', false), true);
  assert.equal(detectLanHttpHint('http://192.168.1.20:4533', true), false);
  assert.equal(detectLanHttpHint('https://192.168.1.20:4533', true), false);
  assert.equal(detectLanHttpHint('http://127.0.0.1:4533', false), false);
  assert.equal(detectLanHttpHint('http://8.8.8.8:4533', false), false);

  assert.deepEqual(buildWebDavBreadcrumbs('/music/Lossless/Jay', '/music'), [
    { label: 'music', path: '/music' },
    { label: 'Lossless', path: '/music/Lossless' },
    { label: 'Jay', path: '/music/Lossless/Jay' }
  ]);
  assert.deepEqual(buildWebDavBreadcrumbs('/music2/other', '/music'), [
    { label: 'music', path: '/music' }
  ]);
  assert.deepEqual(buildWebDavBreadcrumbs('/flac/2026', '/'), [
    { label: '根目录', path: '/' },
    { label: 'flac', path: '/flac' },
    { label: '2026', path: '/flac/2026' }
  ]);

  // 6) 离线下载载荷构造（URL 绝不携带会话 token）+ 已下载曲目不覆盖 local:// + 历史精简保留 selfHostedTrack 且剥离回环 token 封面
  const dlPayload = buildSelfHostedDownloadPayload(
    { id: 'sh_1', name: 'Home Nav', type: 'subsonic' },
    {
      itemId: 'tr-99',
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      durationMs: 269000,
      sizeBytes: 9000000,
      suffix: 'flac',
      bitRateKbps: 960,
      coverId: 'cov-99'
    },
    { baseUrl: 'http://127.0.0.1:30488', token: 'secretTok' }
  );
  assert.ok(dlPayload);
  assert.equal(dlPayload.filename, '周杰伦 - 晴天');
  assert.equal(dlPayload.type, 'flac');
  assert.equal(dlPayload.url.includes('secretTok'), false, 'download URL must omit query token');
  assert.equal(dlPayload.songInfo.picUrl, '');

  const localDownloadedSh = { ...song, playMusicUrl: 'local:///music/a.flac', isDownloadedTrack: true };
  assert.equal(
    refreshSelfHostedTrackUrls(localDownloadedSh, { baseUrl: 'http://127.0.0.1:30488', token: 'tok2' }).playMusicUrl,
    'local:///music/a.flac'
  );

  const compactedSh = compactStoredTrackRecord(song);
  assert.equal(compactedSh.source, 'selfhosted');
  assert.equal(compactedSh.selfHostedTrack?.serverId, 'sh_1');
  assert.equal(compactedSh.selfHostedTrack?.itemId, 'tr-99');
  assert.equal(compactedSh.picUrl, undefined, 'must strip ephemeral loopback cover URL with token');
  assert.equal(compactedSh.al?.picUrl, undefined);

  // 7) 私有曲库歌词请求接口
  const lyricCalls = [];
  const lrcRes = await fetchSelfHostedLyric(
    { serverId: 'sh_1', itemId: 'tr-99', title: '晴天', artist: '周杰伦' },
    {
      baseUrl: 'http://127.0.0.1:30488',
      token: 'hdrTok',
      fetchImpl: async (url, init) => {
        lyricCalls.push({ url, headers: init?.headers });
        return new Response(
          JSON.stringify({ code: 200, source: 'subsonic', lrc: { lyric: '[00:01.00]晴天' }, tlyric: { lyric: '' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }
  );
  assert.equal(lrcRes.source, 'subsonic');
  assert.equal(lrcRes.lrc.lyric, '[00:01.00]晴天');
  assert.ok(lyricCalls[0].url.startsWith('http://127.0.0.1:30488/selfhosted/lyric?'));

  // 8) 静态安全红线检查：无 v-html、无 :global(.dark)、模态框 z-index=12000、禁用系统密码自动填充
  const modalSrc = await readFile(
    new URL('../src/renderer/components/library/SelfHostedLibraryModal.vue', import.meta.url),
    'utf8'
  );
  assert.equal(modalSrc.includes('v-html'), false, 'SelfHostedLibraryModal must not use v-html');
  assert.equal(modalSrc.includes(':global(.dark)'), false, 'SelfHostedLibraryModal must not use :global(.dark)');
  assert.ok(modalSrc.includes(':z-index="12000"'), 'SelfHostedLibraryModal must set z-index=12000');
  assert.equal(modalSrc.includes('autocomplete="current-password"'), false, 'avoid OS password autofill overlay');
  assert.equal(modalSrc.includes('type="password"'), false, 'use masked text input to prevent OriginOS cipherchain hijack');
  assert.ok(modalSrc.includes('sh-secret-masked'), 'password input must stay visually masked');
  assert.ok(modalSrc.includes('overflow-y-auto overscroll-contain'), 'modal must use native touch-scrollable flex container');
  assert.ok(modalSrc.includes("emit('track-downloaded')"), 'modal must notify MyMusicLibrary on offline download completion');

  // 9) 审查加固回归：非规范 IPv4 / query / fragment / IANA 文档网段拦截、端口范围、iOS 误判拦截、封面动态重建、收藏统一与 AbortSignal 透传
  for (const adversarialUrl of [
    'http://2130706433:4533',
    'https://0177.0.0.1:4533',
    'http://0x7f.0.0.1:4533',
    'https://192.0.2.1:4533',
    'https://198.51.100.2:4533',
    'https://203.0.113.5:4533',
    'https://198.18.0.1:4533',
    'https://music.example.com/dav?x=1',
    'https://music.example.com/dav#frag'
  ]) {
    const chk = validateSelfHostedServerForm({
      name: 'Adv',
      type: 'subsonic',
      baseUrl: adversarialUrl,
      username: 'alice',
      password: 'pw',
      allowLanHttp: true
    });
    assert.equal(chk.valid, false, `must reject adversarial URL ${adversarialUrl}`);
  }

  // 端口越界拦截
  assert.equal(buildSelfHostedStreamUrl('http://127.0.0.1:80', 'tok', 'sh_1', 'tr1'), '');
  assert.equal(buildSelfHostedStreamUrl('http://127.0.0.1:70000', 'tok', 'sh_1', 'tr1'), '');

  // 动态封面重建：剥离过期回环封面并用当前会话重建
  assert.equal(
    isEphemeralSelfHostedLoopbackUrl('http://127.0.0.1:30488/selfhosted/cover?serverId=sh_1&coverId=c1&token=old'),
    true
  );
  const liveCover = resolveSelfHostedCoverUrl(
    {
      picUrl: 'http://127.0.0.1:30488/selfhosted/cover?serverId=sh_1&coverId=c1&token=stale',
      selfHostedTrack: { serverId: 'sh_1', itemId: 'tr1', serverType: 'subsonic', coverId: 'c1' }
    },
    { baseUrl: 'http://127.0.0.1:31999', token: 'freshTok' }
  );
  assert.ok(liveCover.startsWith('http://127.0.0.1:31999/selfhosted/cover?'));
  assert.ok(liveCover.includes('token=freshTok'));
  // 无 coverId 时绝不返回过期回环 URL
  assert.equal(
    resolveSelfHostedCoverUrl({
      picUrl: 'http://127.0.0.1:30488/selfhosted/cover?serverId=sh_1&coverId=c1&token=stale',
      selfHostedTrack: { serverId: 'sh_1', itemId: 'tr1', serverType: 'webdav', coverId: '' }
    }),
    ''
  );

  // 已离线下载的自托管曲目仍走统一在线/快照收藏池（避免重复喜欢）
  assert.equal(
    isLocalFavoriteSupportedSong({
      id: 'sh_1_abcdef01',
      source: 'selfhosted',
      isDownloadedTrack: true,
      playMusicUrl: 'local:///music/sh.flac',
      selfHostedTrack: { serverId: 'sh_1', itemId: 'tr1', serverType: 'subsonic' }
    }),
    true
  );

  // iOS WebView 即使注入 AlgerAndroid.getServerConfig() 也必须识别为不支持自托管回环服务
  const prevWin = globalThis.window;
  const prevNav = globalThis.navigator;
  try {
    globalThis.window = {
      __ALGER_PLATFORM__: 'ios',
      AlgerAndroid: { getServerConfig: () => JSON.stringify({ localPort: 30488, localToken: 't' }) }
    };
    assert.equal(isSelfHostedLibrarySupported(), false);
    globalThis.window = {
      AlgerAndroid: { getServerConfig: () => JSON.stringify({ localPort: 30488, localToken: 't' }) }
    };
    Object.defineProperty(globalThis, 'navigator', {
      value: { userAgent: 'Mozilla/5.0 AlgerIOS/1.1.5' },
      configurable: true
    });
    assert.equal(isSelfHostedLibrarySupported(), false);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { value: prevNav, configurable: true });
  }

  // browseSelfHostedLibrary 支持外部 AbortSignal 取消过时请求
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    browseSelfHostedLibrary(
      { serverId: 'sh_1' },
      {
        baseUrl: 'http://127.0.0.1:30488',
        token: 'tok',
        signal: ac.signal,
        fetchImpl: async (_url, init) => {
          if (init?.signal?.aborted) {
            throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          }
          return new Response('{}', { status: 200 });
        }
      }
    ),
    { name: 'AbortError' }
  );
});

test('安卓单曲查盘只发歌曲 ID，iOS 和非法输入不查，超时 800 ms 不移除下载标记', async (t) => {
  const adapterUrl = new URL('../src/renderer/utils/bridge/ipcAdapter.ts', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === adapterUrl) {
        if (specifier === './core') return next(new URL('core.ts', adapterUrl).href, context);
        if (specifier === '@/utils/shortcutToast') {
          return { url: 'data:text/javascript,export function showBottomToast(){}', shortCircuit: true };
        }
      }
      return next(specifier, context);
    }
  });
  const { androidIpcAdapter: ipc } = await import(adapterUrl).finally(() => hook.deregister());
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  globalThis.window = {
    __ALGER_PLATFORM__: 'ios', setTimeout, clearTimeout,
    AlgerAndroid: { invokeAsync: (cb, action, data) => calls.push({ cb, action, data: JSON.parse(data) }) }
  };
  const action = 'check-song-downloaded';
  assert.deepEqual(await ipc.invoke(action, 186016), { isDownloaded: false });
  delete window.__ALGER_PLATFORM__;
  for (const invalid of [0, '', { path: '/x.mp3' }]) {
    assert.deepEqual(await ipc.invoke(action, invalid), { isDownloaded: false });
  }
  assert.equal(calls.length, 0);

  const remote = 'https://example.com/song.mp3';
  const copy = { id: 186016, playMusicUrl: remote, isDownloadedTrack: true };
  let settled = false;
  const pending = preferAndroidDownloadedTrack(copy, {
    ipc, isOffline: true, onStaleDownloaded: () => assert.fail('IPC 超时不能清除下载标记')
  }).finally(() => { settled = true; });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, action);
  assert.deepEqual(calls[0].data, { songId: '186016' });
  t.mock.timers.tick(799);
  await setImmediate();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.equal(await pending, 'error');
  resolvePendingNativeCallback(calls[0].cb, true, JSON.stringify({ isDownloaded: true, path: '/old.mp3' }));
  assert.equal(copy.playMusicUrl, remote);
  assert.equal(copy.isDownloadedTrack, false);
});

test('安卓下载优先保留数字、外部和自托管 ID，路径仅编码一次且不污染原始列表', async () => {
  const raw = '/storage/Music/中文 空格 # + %25.mp3';
  for (const id of [186016, 'ext_qq_001', 'sh_nav_9']) {
    const source = Object.freeze({
      id, playMusicUrl: 'https://example.com/old.mp3', expiredAt: 1,
      playbackMeta: { platform: 'qq-bound' }, _playbackCacheEpoch: 7
    });
    const copy = { ...source };
    const ipc = { invoke: async (action, key) => {
      assert.equal(action, 'check-song-downloaded');
      assert.equal(key, String(id));
      return { isDownloaded: true, path: raw };
    } };
    assert.equal(await preferAndroidDownloadedTrack(copy, { ipc, availabilityInitialized: false }), 'matched');
    assert.equal(copy.id, id);
    assert.equal(copy.playMusicUrl, 'local:///' + encodeURIComponent(raw));
    assert.equal(copy.isDownloadedTrack, true);
    assert.equal(copy.playbackMeta, undefined);
    assert.equal(copy.expiredAt, undefined);
    assert.equal('_playbackCacheEpoch' in copy, false);
    assert.equal(source.playMusicUrl, 'https://example.com/old.mp3');
    assert.equal(source.isDownloadedTrack, undefined);
  }
});

test('安卓核实下载时，仅有效未命中清理失效标记，异常、非法路径和取消不改下载集合', async () => {
  const remote = 'https://example.com/cached.mp3';
  const pruned = [];
  const check = async (invoke, isStillActive = () => true) => {
    const track = { id: 23, isDownloadedTrack: true, playMusicUrl: remote, playbackMeta: { isDownloaded: true } };
    const outcome = await preferAndroidDownloadedTrack(track, {
      ipc: { invoke }, downloadedIds: new Set(['23']), isOffline: true,
      availabilityInitialized: true, onStaleDownloaded: (id) => pruned.push(id), isStillActive
    });
    assert.equal(track.playMusicUrl, remote);
    assert.equal(track.isDownloadedTrack, outcome === 'cancelled');
    if (outcome !== 'cancelled') assert.equal(track.playbackMeta, undefined);
    return outcome;
  };
  for (const path of ['', 'relative/a.mp3', 'local:///a.mp3', 'https://example.com/a.mp3',
    '//network/a.mp3', '/storage/../a.mp3', '/storage/\0bad.mp3', '/storage/\ud800.mp3']) {
    assert.equal(await check(async () => ({ isDownloaded: true, path })), 'error');
  }
  assert.equal(await check(async () => { throw new Error('IPC'); }), 'error');
  for (const isDownloaded of [true, false]) {
    const response = Promise.withResolvers();
    let active = true;
    const pending = check(() => response.promise, () => active);
    active = false;
    response.resolve({ isDownloaded, path: '/storage/late.mp3' });
    assert.equal(await pending, 'cancelled');
  }
  assert.deepEqual(pruned, []);
  assert.equal(await check(async () => ({ isDownloaded: false })), 'not-downloaded');
  assert.deepEqual(pruned, ['23']);
});

test('安卓查盘与远端预解析尊重下载索引、手选、临时降档、播客和 B 站', async () => {
  const downloadedIds = new Set(['42', 'ext_kw_2', 'sh_1']);
  let calls = 0;
  const options = {
    ipc: { invoke: async () => { calls++; return { isDownloaded: false }; } },
    availabilityInitialized: true, downloadedIds, isRealAndroid: true
  };
  for (const track of [
    { id: 43 }, { id: 42, source: 'local' }, { id: 42, isPodcast: true }, { id: 42, program: { id: 1 } },
    { id: 42, source: 'bilibili' }, { id: 42, bvid: 'BV1xx411c7mD' },
    { id: 42, manualSourceNoCache: true }, { id: 42, temporaryDowngrade: true }
  ]) {
    assert.equal(await preferAndroidDownloadedTrack(track, options), 'skipped');
    assert.equal(shouldSkipAndroidRemotePrepare(track, options), false);
  }
  for (const id of ['local_1', 'dl_1', 'BV1xx411c7mD', 0, -5, '', 'ext_../bad', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(await preferAndroidDownloadedTrack({ id }, { ...options, isOffline: true }), 'skipped');
  }
  const manual = { ...options, hasManualSourceConfig: () => true };
  assert.equal(await preferAndroidDownloadedTrack({ id: 42 }, manual), 'skipped');
  assert.equal(await preferAndroidDownloadedTrack({ id: 42, playMusicUrl: 'local:///a.mp3' }, options), 'skipped');
  assert.equal(calls, 0);
  assert.equal(shouldSkipAndroidRemotePrepare({ id: 42 }, manual), false);
  assert.equal(shouldSkipAndroidRemotePrepare({ id: 42 }, { ...options, isRealAndroid: false }), false);
  assert.equal(shouldSkipAndroidRemotePrepare({ id: 42 }, options), true);
  assert.equal(shouldSkipAndroidRemotePrepare({ id: 'ext_kw_2' }, options), true);
  assert.equal(shouldSkipAndroidRemotePrepare({ id: 'sh_1' }, options), false);
  assert.equal(await preferAndroidDownloadedTrack({ id: 43 }, { ...options, isOffline: true }), 'not-downloaded');
  assert.equal(calls, 1);
});

test('锁屏队列仅传下载提示，保留原地址，移除下载或手动选源后不再提示', async (t) => {
  const moduleUrl = new URL('../src/renderer/utils/bridge/nativeHowl.ts', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === moduleUrl && specifier === './core') {
        return next(new URL('core.ts', moduleUrl).href, context);
      }
      return next(specifier, context);
    }
  });
  const { syncAndroidPlaybackQueue } = await import(moduleUrl).finally(() => hook.deregister());
  const previous = globalThis.window;
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
  const events = [];
  globalThis.window = { AlgerAndroid: { audioSyncQueue: (json) => events.push(JSON.parse(json)) } };
  const tracks = [
    { id: 42, playMusicUrl: 'https://example.com/old.mp3' }, { id: 'ext_qq_23' }, { id: 'sh_17' },
    { id: 44, manualSourceNoCache: true }, { id: 45, isPodcast: true }, { id: 46, temporaryDowngrade: true },
    { id: 47, source: 'bilibili' }, { id: 48 }, { id: 49 }, { id: 'local_1', source: 'local' }, { id: 50 }
  ];
  const original = structuredClone(tracks);
  const downloadedIds = new Set(tracks.slice(0, -1).map(s => String(s.id)));
  const preferDownloaded = song => shouldPreferAndroidQueueDownload(song, {
    isRealAndroid: true, downloadedIds, hasManualSourceConfig: () => {
      if (song.id === 49) throw new Error('storage unavailable');
      return song.id === 48;
    }
  });
  const sync = (canLookup) => {
    syncAndroidPlaybackQueue({ playList: tracks, currentIndex: 0, playMode: 0, preferDownloaded: canLookup });
    const items = events.at(-1).items;
    assert.equal(items[0].url, original[0].playMusicUrl);
    assert.equal(items[1].url, '');
    assert.equal(JSON.stringify(items).includes('local:///'), false);
    return items.filter(s => s.preferDownloaded === true).map(s => s.id);
  };
  assert.deepEqual(sync(preferDownloaded), ['42', 'ext_qq_23', 'sh_17']);
  downloadedIds.delete('42');
  downloadedIds.add('50');
  assert.deepEqual(sync(preferDownloaded), ['ext_qq_23', 'sh_17', '50']);
  assert.deepEqual(sync(undefined), []);
  assert.equal(events.length, 3);
  assert.deepEqual(tracks, original);
});
