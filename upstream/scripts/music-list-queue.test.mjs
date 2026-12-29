import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { compileScript, parse } from '@vue/compiler-sfc';
import PinyinMatch from 'pinyin-match';
import ts from 'typescript';
import * as vue from 'vue';

// Exercise the actual page handlers, watchers and computed filters, without a DOM or a network.
const filename = 'MusicListPage.vue';
const source = await readFile(new URL('../src/renderer/views/music/' + filename, import.meta.url), 'utf8');
const { descriptor } = parse(source, { filename });
const script = compileScript(descriptor, { id: 'queue' });
const { outputText } = ts.transpileModule(script.content, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
});
const evaluate = new Function('exports', 'require', 'localStorage', outputText);

function song(id) {
  return { id, name: '歌曲' + id, ar: [{ name: '歌手' + id }], al: { name: '专辑' + id } };
}

function createList({ count = 200, loaded = count, offline = [], dislike = [], daily = false, mobile = true, detail, getListDetail } = {}) {
  const tracks = Array.from({ length: count }, (_, i) => song(i + 1));
  const route = vue.reactive({ params: { id: '7' }, query: { type: daily ? 'dailyRecommend' : 'playlist' }, fullPath: '/list/7' });
  const music = vue.reactive({
    currentMusicList: tracks.slice(0, loaded),
    currentListInfo: { id: 7, trackIds: tracks.map(({ id }) => ({ id })) },
    setCurrentMusicList(songs, _name, info) {
      this.currentMusicList = songs;
      this.currentListInfo = info;
    }
  });
  const available = new Set(offline);
  const events = { queues: [], starts: [], history: [] };
  const player = {
    dislikeList: dislike,
    playMusic: { id: 62 },
    setPlayList: songs => events.queues.push(songs.map(s => s.id)),
    setPlay: item => events.starts.push(item?.id)
  };
  const deps = {
    vue: { ...vue, onMounted() {} },
    'naive-ui': { useMessage: () => ({}) },
    'pinyin-match': PinyinMatch,
    'vue-i18n': { useI18n: () => ({ t: key => key }) },
    'vue-router': { useRoute: () => route },
    '@/api/list': { getListDetail },
    '@/api/music': { getMusicDetail: detail ?? (async ids => ({ data: { songs: ids.map(song) } })) },
    '@/hooks/useDownload': { useDownload: () => ({}) },
    '@/hooks/useScrollTitle': { useScrollTitle() {} },
    '@/store': {
      useMusicStore: () => music, usePlayerStore: () => player, useUserStore: () => ({}),
      useRecommendStore: () => ({ dailyRecommendSongs: tracks })
    },
    '@/store/modules/offlineAvailability': {
      useOfflineAvailabilityStore: () => ({ ensureInitialized() {}, refresh() {}, isOfflinePlayable: s => available.has(s.id) })
    },
    '@/store/modules/playHistory': { usePlayHistoryStore: () => ({ addPlaylist: list => events.history.push(list.id) }) },
    '@/utils': { isMobile: vue.ref(mobile) },
    '@/utils/androidBridge': { triggerHaptic() {} },
    '@/utils/auth': {},
    '@/utils/imageUrl': { isKnownBlankCoverUrl: () => false },
    '@/utils/playbackFeedback': {},
    '@/utils/selfHostedLibrary': { resolveSelfHostedCoverUrl: () => '' }
  };
  const mod = {};
  evaluate(mod, key => {
    if (key.endsWith('.vue')) return {};
    assert.ok(Object.hasOwn(deps, key), 'unexpected dependency ' + key);
    return deps[key];
  }, { getItem: () => null });
  const page = mod.default.setup({}, { expose() {} });
  return { page, music, events, tracks, route };
}

test('离线筛选后单曲和播放全部都只排入可用歌曲，关闭筛选恢复全量', async () => {
  const offline = [2, 58, 119, 198];
  const { page, events, tracks } = createList({ offline });
  await page.loadFullPlaylist();
  page.toggleOnlyOffline();
  assert.deepEqual(page.filteredSongs.value.map(s => s.id), offline);
  page.handlePlayItem(page.filteredSongs.value[2]);
  assert.equal(events.starts.length, 0, 'the row starts its own song');
  page.handlePlayAll();
  assert.deepEqual(events.queues, [offline, offline]);
  assert.deepEqual(events.starts, [2]);
  page.toggleOnlyOffline();
  assert.equal(page.filteredSongs.value.length, 40);
  page.handlePlayAll();
  assert.deepEqual(events.queues.at(-1), tracks.map(s => s.id));
  assert.deepEqual(events.starts, [2, 1]);
});

test('桌面播放不受首屏 40 项限制，搜索、离线和不喜欢条件共同生效', async () => {
  const offline = Array.from({ length: 63 }, (_, i) => i + 1);
  const { page, events } = createList({ offline, dislike: [3, 54], mobile: false });
  await page.loadFullPlaylist();
  page.toggleOnlyOffline();
  page.handlePlayAll();
  assert.deepEqual(events.queues.at(-1), offline.filter(id => id !== 3 && id !== 54));
  page.searchKeyword.value = '歌手5';
  page.handlePlayItem(page.filteredSongs.value[0]);
  assert.deepEqual(events.queues.at(-1), [5, 50, 51, 52, 53, 55, 56, 57, 58, 59]);
  page.searchKeyword.value = '专辑62';
  page.handlePlayAll();
  assert.deepEqual(events.queues.at(-1), [62]);
  assert.equal(events.starts.at(-1), 62);
});

test('空筛选和空搜索都保留原队列，不播放空曲目、不记新历史', async () => {
  const { page, events } = createList();
  await page.loadFullPlaylist();
  page.handlePlayAll();
  page.toggleOnlyOffline();
  page.handlePlayAll();
  page.toggleOnlyOffline();
  page.searchKeyword.value = 'not-found-99999';
  page.handlePlayAll();
  assert.equal(events.queues.length, 1);
  assert.deepEqual(events.starts, [1]);
  assert.deepEqual(events.history, [7]);
});

test('分批加载只在下次点播加入新可用歌曲，已提交的队列不被异步改写', async () => {
  const next = Promise.withResolvers();
  const { page, events } = createList({ count: 8, loaded: 3, offline: [3, 7], detail: () => next.promise });
  page.toggleOnlyOffline();
  page.handlePlayAll();
  assert.deepEqual(events.queues, [[3]]);
  next.resolve({ data: { songs: [4, 5, 6, 7, 8].map(song) } });
  await setImmediate();
  assert.deepEqual(events.queues, [[3]]);
  page.handlePlayItem(page.filteredSongs.value[1]);
  assert.deepEqual(events.queues, [[3], [3, 7]]);
});

test('无 trackIds 的每日推荐第二次播放仍有队列', async () => {
  const { page, events } = createList({ daily: true, count: 4, offline: [1, 4] });
  page.toggleOnlyOffline();
  page.handlePlayAll();
  page.handlePlayAll();
  assert.deepEqual(events.queues, [[1, 4], [1, 4]]);
  assert.deepEqual(events.starts, [1, 1]);
});

test('列表定位按筛选后的顺序，清空搜索词恢复正常分批显示', () => {
  const { page } = createList({ dislike: ['1'] });
  page.searchKeyword.value = ' 歌手62 ';
  assert.equal(page.currentPlayingIndex.value, 0);
  page.searchKeyword.value = '歌手1';
  assert.equal(page.currentPlayingIndex.value, -1);
  for (const keyword of [null, '  ', '']) {
    page.searchKeyword.value = keyword;
    assert.equal(page.filteredSongs.value.length, 40);
    assert.equal(page.filteredSongs.value[0].id, 2);
    assert.equal(page.currentPlayingIndex.value, 60);
  }
});

test('滚动翻页未返回时点播放，后台补齐不会重复请求和追加同一批歌曲', async () => {
  const batch = Promise.withResolvers();
  const calls = [];
  const { page, events } = createList({
    count: 6, loaded: 3, detail: ids => { calls.push(ids); return batch.promise; }
  });
  const more = page.loadMoreSongs();
  page.handlePlayAll();
  batch.resolve({ data: { songs: [4, 5, 6].map(song) } });
  await more;
  await setImmediate();
  page.handlePlayAll();
  assert.deepEqual(calls, [[4, 5, 6]]);
  assert.deepEqual(events.queues, [[1, 2, 3], [1, 2, 3, 4, 5, 6]]);
});

test('歌单切换后迟到的详情批次不能改动新队列或封住新的分页', async () => {
  const first = Promise.withResolvers();
  const { page, music, events } = createList({
    count: 4, loaded: 2,
    detail: async ids => ids[0] === 3 ? first.promise : { data: { songs: ids.map(song) } }
  });
  const old = page.loadFullPlaylist();
  music.setCurrentMusicList([song(9)], 'new', { id: 8, trackIds: [{ id: 9 }, { id: 10 }] });
  await vue.nextTick();
  first.resolve({ data: { songs: [song(3), song(4)] } });
  await old;
  await page.loadMoreSongs();
  page.handlePlayAll();
  assert.deepEqual(events.queues, [[9, 10]]);
  assert.deepEqual(events.history, [8]);
});

test('歌单详情逆序返回时只展示和播放最后进入的歌单', async () => {
  const requests = { 8: Promise.withResolvers(), 9: Promise.withResolvers() };
  const { page, events, route } = createList({ getListDetail: id => requests[id].promise });
  for (const id of ['8', '9']) {
    route.params.id = id;
    route.fullPath = '/list/' + id;
    await vue.nextTick();
  }
  for (const id of [9, 8]) {
    requests[id].resolve({ data: { code: 200, playlist: { id, tracks: [song(id)] } } });
    await setImmediate();
  }
  page.handlePlayAll();
  assert.deepEqual(events.queues, [[9]]);
  assert.deepEqual(events.history, [9]);
});
