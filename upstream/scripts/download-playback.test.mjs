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
import { createDesktopAudioGuard } from '../src/renderer/services/desktopAudio.ts';
import { createDownloadRecords } from '../src/renderer/services/downloadRecords.ts';
import { createDownloadClient, downloadBatch, queueMobileDownload, prepareDownload, preferDownloadedTrack } from '../src/renderer/services/downloadClient.ts';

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
