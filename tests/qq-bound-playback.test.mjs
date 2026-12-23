import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const rendererRoot = path.join(repoRoot, "upstream/src/renderer");

function resolveTsPath(basePath) {
  for (const candidate of [
    basePath,
    `${basePath}.ts`,
    `${basePath}.js`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.js"),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return pathToFileURL(candidate).href;
    }
  }
  return null;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
    entries() {
      return Array.from(map.entries());
    },
  };
}

function createHarness() {
  const mockLocalStorage = createMemoryStorage();
  const mockIdb = new Map(); // `${store}:${key}` -> value
  const env = {
    isNative: true,
    isAndroid: false,
    enableMusicUnblock: true,
    enabledMusicSources: ["pyncmd", "gdmusic", "migu"],
    resolveQqBound: async () => ({ data: { code: 404, data: null } }),
    requestMusicGet: async () => ({ data: { code: 404, data: null } }),
    getMusicUrl: async () => ({ data: { data: [{ url: null }] } }),
    parseFromGDMusic: async () => null,
    parseFromCustomApi: async () => null,
    probeAudio: async () => true,
    unblockMusic: async () => null,
    idbMap: mockIdb,
    localStorage: mockLocalStorage,
    qqCalls: [],
  };
  globalThis.__r134Env = env;
  globalThis.localStorage = mockLocalStorage;
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: true },
    configurable: true,
    writable: true,
  });
  globalThis.document = {
    title: "",
    hidden: false,
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.CustomEvent = globalThis.CustomEvent || class CustomEvent extends Event {
    constructor(type, params = {}) {
      super(type, params);
      this.detail = params.detail;
    }
  };
  globalThis.window = {
    isElectron: false,
    electron: undefined,
    AlgerAndroid: undefined,
    setTimeout: (...args) => {
      const t = setTimeout(...args);
      if (t && typeof t.unref === "function") t.unref();
      return t;
    },
    clearTimeout,
    dispatchEvent() { return true; },
    addEventListener() {},
    removeEventListener() {},
    api: {
      unblockMusic: (...args) => globalThis.__r134Env.unblockMusic(...args),
    },
  };

  const virtualModules = new Map([
    [
      "virtual:r134-vue",
      `export const ref = (v) => ({ value: v });
       export const shallowRef = (v) => ({ value: v });
       export const computed = (fn) => ({ get value() { return fn(); } });
       export const reactive = (v) => v;
       export const watch = () => () => {};
       export const nextTick = async () => {};`,
    ],
    [
      "virtual:r134-pinia",
      `const stores = new Map();
       export const defineStore = (id, setup) => () => {
         if (!stores.has(id)) {
           const raw = setup();
           const wrapped = {};
           for (const [k, v] of Object.entries(raw)) {
             if (v && typeof v === 'object' && ('value' in v || typeof Object.getOwnPropertyDescriptor(v, 'value')?.get === 'function')) {
               Object.defineProperty(wrapped, k, {
                 enumerable: true,
                 configurable: true,
                 get() { return v.value; },
                 set(nv) { v.value = nv; }
               });
             } else {
               wrapped[k] = v;
             }
           }
           stores.set(id, wrapped);
         }
         return stores.get(id);
       };
       export const __resetPiniaStores = () => stores.clear();`,
    ],
    [
      "virtual:r134-lodash",
      `export const cloneDeep = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));`,
    ],
    [
      "virtual:r134-i18n",
      `export default { global: { t: (k) => k } };`,
    ],
    [
      "virtual:r134-utils",
      `export const isElectron = false;
       export const isNative = true;
       export const isAndroid = () => Boolean(globalThis.__r134Env?.isAndroid);
       export const isIOS = () => false;
       export const isMobile = false;
       export const getImgUrl = (u) => u || '';
       export const createDiscreteApi = () => ({ message: { warning() {}, info() {}, error() {}, success() {} } });`,
    ],
    [
      "virtual:r134-musicdb",
      `export const musicDB = {
         async saveData(store, data) {
           const k = store + ':' + String(data?.id ?? '');
           globalThis.__r134Env.idbMap.set(k, JSON.parse(JSON.stringify(data)));
         },
         async getData(store, id) {
           const k = store + ':' + String(id);
           const hit = globalThis.__r134Env.idbMap.get(k);
           return hit ? JSON.parse(JSON.stringify(hit)) : undefined;
         },
         async deleteData(store, id) {
           const k = store + ':' + String(id);
           globalThis.__r134Env.idbMap.delete(k);
         }
       };`,
    ],
    [
      "virtual:r134-request-music",
      `export default {
         async get(url, cfg) {
           return globalThis.__r134Env.requestMusicGet(url, cfg);
         }
       };`,
    ],
    [
      "virtual:r134-gdmusic",
      `export const parseFromGDMusic = (...args) => globalThis.__r134Env.parseFromGDMusic(...args);`,
    ],
    [
      "virtual:r134-custom-api",
      `export const parseFromCustomApi = (...args) => globalThis.__r134Env.parseFromCustomApi(...args);`,
    ],
    [
      "virtual:r134-lx",
      `export class LxMusicStrategy {
         name = 'lxMusic';
         priority = 0.5;
         canHandle() { return false; }
         async parse() { return null; }
       }`,
    ],
    [
      "virtual:r134-platform-bind",
      `export const resolveQqBoundUnblockUrl = async (params, options) => {
         globalThis.__r134Env.qqCalls.push({
           params: { ...params },
           hasSignal: Boolean(options?.signal),
           timeoutMs: options?.timeoutMs
         });
         return globalThis.__r134Env.resolveQqBound(params, options);
       };
       export const resolveBilibiliAudioUrl = async () => ({ data: { data: null } });`,
    ],
    [
      "virtual:r134-android-prefetch",
      `export const fetchAndroidExhaustedPyncmdPrefetch = async () => null;
       export const isTrustedAndroidLocalMusicServerActive = () => false;`,
    ],
    [
      "virtual:r134-song-cfg",
      `export class SongSourceConfigManager {
         static getConfig() { return null; }
         static clearTriedSources() {}
         static addTriedSource() {}
       }`,
    ],
    [
      "virtual:r134-store-index",
      `export const useSettingsStore = () => ({
         setData: {
           musicQuality: 'higher',
           enableMusicUnblock: globalThis.__r134Env.enableMusicUnblock,
           enabledMusicSources: globalThis.__r134Env.enabledMusicSources,
           powerSavingMode: false,
         }
       });`,
    ],
    [
      "virtual:r134-api-music",
      `export const getMusicUrl = (...args) => globalThis.__r134Env.getMusicUrl(...args);
       export const getMusicDetail = async () => ({ data: { songs: [] } });
       export const getMusicLrc = async () => ({ data: { lrc: { lyric: '' } } });
       export const getSongDetail = async () => ({ data: { songs: [] } });`,
    ],
    [
      "virtual:r134-audio-service",
      `const listeners = new Map();
       export const isPlaybackCancelledError = (e) =>
         Boolean(e && (e.isCancelled || e.name === 'PlaybackCancelledError' || e.name === 'AbortError'));
       export const audioService = {
         isPlaying: false,
         async play(url) {
           this.isPlaying = true;
           this.currentUrl = url;
           return { play() {}, stop() {}, unload() {}, seek: () => 0, once() {}, on() {}, off() {}, playing: () => true, duration: () => 210 };
         },
         pause() { this.isPlaying = false; },
         stop() { this.isPlaying = false; },
         isActuallyPlaying() { return this.isPlaying; },
         on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); },
         off(ev, fn) { listeners.get(ev)?.delete(fn); },
         once() {},
         setVolume() {},
         getVolume() { return 1; },
         setPlaybackRate() {},
         seek() {},
         getCurrentSound() { return null; },
         getCurrentTrack() { return null; },
         forceResetOperationLock() {},
         getAudioOutputDevices: async () => [],
         setAudioOutputDevice: async () => true,
         preload() {},
       };`,
    ],
    [
      "virtual:r134-player-hooks",
      `export const getSongUrl = async () => null;
       export const loadLrcAsync = async () => {};
       export const getSongDetail = async (s) => s;
       export const getParsingMusicUrl = async () => null;
       export const useLyrics = () => ({ loadLrc: async () => {}, loadLrcAsync: async () => {}, lrcArray: { value: [] }, lrcTimeArray: { value: [] }, lrcMap: { value: new Map() }, nowIndex: { value: 0 }, text: { value: '' }, hasLyrics: { value: false } });
       export const useSongDetail = () => ({ getSongDetail: async (s) => s, getSongUrl: async () => null });`,
    ],
    [
      "virtual:r134-preload",
      `export const preloadService = {
         consume: () => undefined,
         cancelAll() {},
         cancel() {},
         load: async () => ({ unload() {} }),
         preloadNext() {},
       };`,
    ],
    [
      "virtual:r134-linear-color",
      `export const getImageLinearBackground = async () => ({ backgroundColor: '#111', primaryColor: '#222' });`,
    ],
    [
      "virtual:r134-req-mgr",
      `let seq = 0;
       let activeId = null;
       const controllers = new Map();
       export const RequestStatus = { PENDING: 'pending', ACTIVE: 'active', COMPLETED: 'completed', CANCELLED: 'cancelled', FAILED: 'failed' };
       export const playbackRequestManager = {
         createRequest() {
           if (activeId && controllers.has(activeId)) {
             try { controllers.get(activeId).abort(); } catch {}
           }
           seq += 1;
           activeId = 'req_' + seq;
           controllers.set(activeId, new AbortController());
           return activeId;
         },
         activateRequest(id) { return id === activeId && !controllers.get(id)?.signal?.aborted; },
         isRequestValid(id) { return id === activeId && !controllers.get(id)?.signal?.aborted; },
         getAbortSignal(id) { return controllers.get(id)?.signal || new AbortController().signal; },
         cancelRequest(id) {
           if (controllers.has(id)) {
             try { controllers.get(id).abort(); } catch {}
           }
           if (activeId === id) activeId = null;
         },
         cancelAllRequests() {
           for (const c of controllers.values()) { try { c.abort(); } catch {} }
           activeId = null;
         },
         cancelCurrentRequest() {
           if (activeId && controllers.has(activeId)) {
             try { controllers.get(activeId).abort(); } catch {}
           }
           activeId = null;
         },
         completeRequest() {},
         failRequest() {},
       };`,
    ],
    [
      "virtual:r134-toast",
      `export const showShortcutToast = () => {};
       export const showBottomToast = () => {};`,
    ],
    [
      "virtual:r134-other-stores",
      `export const useOfflineAvailabilityStore = () => ({ isOfflinePlayable: () => false, markPlayable() {} });
       export const usePlayHistoryStore = () => ({ addPlayHistory() {}, addMusic() {} });
       export const useSettingsStore = () => ({
         setData: {
           musicQuality: 'higher',
           enableMusicUnblock: globalThis.__r134Env.enableMusicUnblock,
           enabledMusicSources: globalThis.__r134Env.enabledMusicSources,
           powerSavingMode: false,
         }
       });
       export const useCloudSyncStore = () => ({ scheduleAutoSyncAfterPlay() {} });
       export const usePlaylistStore = () => ({ playList: [], preloadNextSongs() {}, updateSong() {}, nextPlay() {} });`,
    ],
    [
      "virtual:r134-native-secret",
      `export const nativeSecureGetSecret = () => '';
       export const nativeSecureSetSecret = () => {};
       export const nativeSecureRemoveSecret = () => {};`,
    ],
  ]);

  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) return { url: specifier, shortCircuit: true };
      const inTree =
        context.parentURL?.includes("r134_spec") ||
        specifier.includes("r134_spec") ||
        context.parentURL?.includes("/upstream/src/renderer/");
      if (!inTree) return nextResolve(specifier, context);

      if (specifier === "vue") return { url: "virtual:r134-vue", shortCircuit: true };
      if (specifier === "pinia") return { url: "virtual:r134-pinia", shortCircuit: true };
      if (specifier === "lodash") return { url: "virtual:r134-lodash", shortCircuit: true };
      if (specifier === "@/../i18n/renderer") return { url: "virtual:r134-i18n", shortCircuit: true };
      if (specifier === "@/utils") return { url: "virtual:r134-utils", shortCircuit: true };
      if (specifier === "@/hooks/musicDB") return { url: "virtual:r134-musicdb", shortCircuit: true };
      if (specifier === "@/utils/request_music") return { url: "virtual:r134-request-music", shortCircuit: true };
      if (specifier === "./gdmusic") return { url: "virtual:r134-gdmusic", shortCircuit: true };
      if (specifier === "./parseFromCustomApi") return { url: "virtual:r134-custom-api", shortCircuit: true };
      if (specifier === "./lxMusicStrategy" || specifier === "@/api/lxMusicStrategy") {
        return { url: "virtual:r134-lx", shortCircuit: true };
      }
      if (specifier === "./platformBind" || specifier === "@/api/platformBind") {
        return { url: "virtual:r134-platform-bind", shortCircuit: true };
      }
      if (specifier === "@/services/androidLocalPrefetch") {
        return { url: "virtual:r134-android-prefetch", shortCircuit: true };
      }
      if (specifier === "@/services/SongSourceConfigManager") {
        return { url: "virtual:r134-song-cfg", shortCircuit: true };
      }
      if (specifier === "@/store") return { url: "virtual:r134-store-index", shortCircuit: true };
      if (specifier === "@/api/music") return { url: "virtual:r134-api-music", shortCircuit: true };
      if (specifier === "@/services/audioService") return { url: "virtual:r134-audio-service", shortCircuit: true };
      if (specifier === "@/hooks/usePlayerHooks") return { url: "virtual:r134-player-hooks", shortCircuit: true };
      if (specifier === "@/services/playbackRequestManager") return { url: "virtual:r134-req-mgr", shortCircuit: true };
      if (specifier === "@/services/preloadService") return { url: "virtual:r134-preload", shortCircuit: true };
      if (specifier === "@/utils/linearColor") return { url: "virtual:r134-linear-color", shortCircuit: true };
      if (specifier === "@/utils/shortcutToast") return { url: "virtual:r134-toast", shortCircuit: true };
      if (specifier === "@/utils/nativeSecretStorage") {
        return { url: "virtual:r134-native-secret", shortCircuit: true };
      }
      if (
        specifier === "./offlineAvailability" ||
        specifier === "./playHistory" ||
        specifier === "./settings" ||
        specifier === "./cloudSync" ||
        specifier === "./playlist"
      ) {
        return { url: "virtual:r134-other-stores", shortCircuit: true };
      }

      if (specifier.startsWith("@/")) {
        const target = resolveTsPath(path.join(rendererRoot, specifier.slice(2)));
        if (target) return { url: `${target}?r134_spec=1`, shortCircuit: true };
      }
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const cleanParent = context.parentURL.split("?")[0];
        const parentDir = path.dirname(fileURLToPath(cleanParent));
        const target = resolveTsPath(path.resolve(parentDir, specifier));
        if (target) return { url: `${target}?r134_spec=1`, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (virtualModules.has(url)) {
        return { format: "module", source: virtualModules.get(url), shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  return { env, hook };
}

const { env, hook } = createHarness();
const musicParserMod = await import(
  `${pathToFileURL(path.join(rendererRoot, "api/musicParser.ts")).href}?r134_spec=1`
);
const platformAccountsMod = await import(
  `${pathToFileURL(path.join(rendererRoot, "store/modules/platformAccounts.ts")).href}?r134_spec=1`
);
const coordinatorMod = await import(
  `${pathToFileURL(path.join(rendererRoot, "services/playbackSourceCoordinator.ts")).href}?r134_spec=1`
);
const playerCoreMod = await import(
  `${pathToFileURL(path.join(rendererRoot, "store/modules/playerCore.ts")).href}?r134_spec=1`
);
const externalTrackMod = await import(
  `${pathToFileURL(path.join(rendererRoot, "utils/externalTrack.ts")).href}?r134_spec=1`
);

const { MusicParser, CacheManager, buildUnblockQueryParams } = musicParserMod;
const { usePlatformAccountsStore } = platformAccountsMod;
const { playbackSourceCoordinator } = coordinatorMod;
const { usePlayerCoreStore } = playerCoreMod;

const ACCOUNT_A = {
  profile: { uid: "999000111", nickname: "SyntheticUserA", avatar: "", isVip: true },
  cookie: "uin=o999000111; qm_keyst=SYNTH_QQ_COOKIE_ACCOUNT_A_ALPHA",
};
const ACCOUNT_B = {
  profile: { uid: "999000222", nickname: "SyntheticUserB", avatar: "", isVip: true },
  cookie: "uin=o999000222; qm_keyst=SYNTH_QQ_COOKIE_ACCOUNT_B_BETA",
};

function resetState() {
  const acct = usePlatformAccountsStore();
  acct.unbindQq();
  playbackSourceCoordinator.clearAllCache();
  env.idbMap.clear();
  env.qqCalls.length = 0;
  env.enableMusicUnblock = true;
  env.enabledMusicSources = ["pyncmd", "gdmusic", "migu"];
  env.resolveQqBound = async () => ({ data: { code: 404, data: null } });
  env.requestMusicGet = async () => ({ data: { code: 404, data: null } });
  env.getMusicUrl = async () => ({ data: { data: [{ url: null }] } });
  env.parseFromGDMusic = async () => null;
  env.unblockMusic = async () => null;
  env.probeAudio = async () => true;
}

test.after(() => {
  hook.deregister();
});

test("R134-1: unbound QQ makes zero outbound calls in both MusicParser and playerCore", async () => {
  resetState();
  const track = {
    id: 101001,
    name: "Unbound Check Song",
    artists: [{ name: "Noble Music Project" }],
    dt: 215000,
    source: "netease",
  };
  await MusicParser.parseMusic(track.id, track);
  assert.equal(env.qqCalls.length, 0, "MusicParser must make zero QQ calls when unbound");

  const playerCore = usePlayerCoreStore();
  const outcome = await playerCore.handlePlayMusicWithOutcome(track, true);
  assert.equal(outcome, "failed");
  assert.equal(env.qqCalls.length, 0, "playerCore must make zero QQ calls when unbound");
});

test("R134-2: artist & duration extraction covers ar/artists/song.artists, empty/invalid ar, spaced & multi-artist, and dt/duration/song.duration across BOTH MusicParser and playerCore", async () => {
  resetState();
  const acct = usePlatformAccountsStore();
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);

  // Case A: empty ar[] must NOT shadow top-level artists (with spaces in artist name), dt=0 must NOT shadow duration
  const trackA = {
    id: 202001,
    name: "Canon in D",
    ar: [],
    artists: [{ name: "Noble Music Project" }],
    dt: 0,
    duration: 245000,
    source: "netease",
  };
  env.resolveQqBound = async () => ({
    data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/M800testA.mp3", br: 320000 } },
  });
  env.requestMusicGet = async (url) => {
    if (url === "/music/probe") return { data: { ok: true } };
    return { data: { code: 404, data: null } };
  };

  await MusicParser.parseMusic(trackA.id, trackA);
  assert.equal(env.qqCalls.length, 1);
  assert.equal(env.qqCalls[0].params.artist, "Noble Music Project");
  assert.equal(env.qqCalls[0].params.dt, 245000);

  env.qqCalls.length = 0;
  const playerCore = usePlayerCoreStore();
  const resA = await playerCore.handlePlayMusicWithOutcome({ ...trackA }, true);
  assert.equal(resA, "playing");
  assert.equal(env.qqCalls.length, 1);
  assert.equal(env.qqCalls[0].params.artist, "Noble Music Project");
  assert.equal(env.qqCalls[0].params.dt, 245000);

  // Case B: all-invalid ar (null, {}, empty name, object name -> no [object Object]) falls back to top-level multi-artist with spaces
  const trackB = {
    id: 202002,
    name: "Kawaii Collaboration",
    ar: [null, {}, { name: "" }, { name: "   " }, { name: { bad: 1 } }],
    artists: [{ name: "FRUITS ZIPPER" }, { name: "MORE STAR" }],
    dt: Number.NaN,
    duration: -10,
    song: { duration: 198000 },
    source: "netease",
  };
  env.qqCalls.length = 0;
  await MusicParser.parseMusic(trackB.id, trackB);
  assert.equal(env.qqCalls.length, 1);
  assert.equal(env.qqCalls[0].params.artist, "FRUITS ZIPPER / MORE STAR");
  assert.ok(!env.qqCalls[0].params.artist.includes("[object Object]"));
  assert.equal(env.qqCalls[0].params.dt, 198000);

  env.qqCalls.length = 0;
  const resB = await playerCore.handlePlayMusicWithOutcome({ ...trackB }, true);
  assert.equal(resB, "playing");
  assert.equal(env.qqCalls.length, 1);
  assert.equal(env.qqCalls[0].params.artist, "FRUITS ZIPPER / MORE STAR");
  assert.equal(env.qqCalls[0].params.dt, 198000);

  // Case C: string array artists & song.artists fallback + buildUnblockQueryParams parity
  const trackC = {
    id: 202003,
    name: "Duet Track",
    ar: [{ name: "" }],
    artists: [],
    song: {
      artists: [{ name: "林俊杰" }, { name: "   " }, { name: "蔡卓妍" }],
      duration: 234567,
    },
    source: "netease",
  };
  const unblockParams = buildUnblockQueryParams(trackC.id, trackC);
  assert.equal(unblockParams.artist, "林俊杰 / 蔡卓妍");
  assert.equal(unblockParams.dt, 234567);

  // Case D: explicit verified QQ mid is preserved; manual single-source override skips qq-bound
  const qqMid = "0039MnYb0qxYhV";
  const qqTrack = {
    id: externalTrackMod.encodeExternalTrackId("qq", qqMid),
    name: "Explicit QQ Mid Song",
    artists: ["Johann Pachelbel"],
    dt: 210000,
    source: "external",
    externalTrack: { provider: "qq", trackId: qqMid },
  };
  env.qqCalls.length = 0;
  await MusicParser.parseMusic(qqTrack.id, qqTrack);
  assert.equal(env.qqCalls.length, 1);
  assert.equal(env.qqCalls[0].params.mid, qqMid);
  assert.equal(env.qqCalls[0].params.artist, "Johann Pachelbel");

  // Manual single-source switch via reparseCurrentSong('migu') must skip qq-bound
  await playerCore.handlePlayMusicWithOutcome({ ...qqTrack }, true);
  env.qqCalls.length = 0;
  await playerCore.reparseCurrentSong("migu");
  assert.equal(env.qqCalls.length, 0, "Manual single-source selection must not invoke qq-bound");
});

test("R134-3: MusicParser BoundQqMusicStrategy never persists private QQ URLs to IndexedDB and discards stale A->unbind, A->B, and A->unbind->A late successes/errors", async () => {
  resetState();
  const acct = usePlatformAccountsStore();
  const track = {
    id: 303001,
    name: "Isolation Song",
    artists: [{ name: "Singer Alpha" }],
    dt: 220000,
    source: "netease",
  };

  // (a) Bound QQ succeeds when shared GD/unblock fail, and NEVER writes private URL to music_url_cache
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  env.parseFromGDMusic = async () => null;
  env.unblockMusic = async () => null;
  env.resolveQqBound = async () => ({
    data: {
      code: 200,
      data: { url: "https://ws.stream.qqmusic.qq.com/M800privateA.mp3?vkey=SECRET_A", br: 320000 },
    },
  });
  const okA = await MusicParser.parseMusic(track.id, track);
  assert.equal(okA?.data?.data?.url, "https://ws.stream.qqmusic.qq.com/M800privateA.mp3?vkey=SECRET_A");
  assert.equal(
    env.idbMap.has(`music_url_cache:${track.id}`),
    false,
    "Private qq-bound URL must NEVER be persisted into IndexedDB music_url_cache"
  );

  // Unbind A -> subsequent parseMusic must NOT receive A's URL and must make 0 new QQ calls
  acct.unbindQq();
  env.qqCalls.length = 0;
  const afterUnbind = await MusicParser.parseMusic(track.id, track);
  assert.notEqual(
    afterUnbind?.data?.data?.url,
    "https://ws.stream.qqmusic.qq.com/M800privateA.mp3?vkey=SECRET_A",
    "Unbound user must never receive account A's cached QQ URL"
  );
  assert.equal(env.qqCalls.length, 0);

  // (b) In-flight A -> unbind: late success from A is discarded
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  const dUnbind = createDeferred();
  const sUnbind = createDeferred();
  env.resolveQqBound = () => {
    sUnbind.resolve();
    return dUnbind.promise;
  };
  const pUnbind = MusicParser.parseMusic(303002, { ...track, id: 303002 });
  await sUnbind.promise;
  acct.unbindQq();
  dUnbind.resolve({
    data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/M800staleUnbind.mp3", br: 320000 } },
  });
  const resUnbind = await pUnbind;
  assert.equal(resUnbind?.data?.data?.url ?? null, null, "Late stale success after A->unbind must be discarded");

  // (c) In-flight A -> B: late success and late error from A do NOT play or pollute B
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  const dSwitchA = createDeferred();
  const sSwitchA = createDeferred();
  env.resolveQqBound = (params) => {
    if (params.cookie === ACCOUNT_A.cookie) {
      sSwitchA.resolve();
      return dSwitchA.promise;
    }
    return Promise.resolve({
      data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/M800freshB.mp3", br: 320000 } },
    });
  };
  const pSwitchA = MusicParser.parseMusic(303003, { ...track, id: 303003 });
  await sSwitchA.promise;
  acct.bindQq(ACCOUNT_B.profile, ACCOUNT_B.cookie);
  dSwitchA.resolve({
    data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/M800staleA.mp3", br: 320000 } },
  });
  const resStaleA = await pSwitchA;
  assert.equal(resStaleA?.data?.data?.url ?? null, null, "Late stale A success after A->B must be discarded");
  const resB = await MusicParser.parseMusic(303003, { ...track, id: 303003 });
  assert.equal(resB?.data?.data?.url, "https://ws.stream.qqmusic.qq.com/M800freshB.mp3");

  // (d) In-flight A -> unbind -> re-bind A (same cookie!): monotonic generation still discards stale old-A result
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  const dRebindA = createDeferred();
  const sRebindA = createDeferred();
  env.resolveQqBound = () => {
    sRebindA.resolve();
    return dRebindA.promise;
  };
  const pRebindA = MusicParser.parseMusic(303004, { ...track, id: 303004 });
  await sRebindA.promise;
  acct.unbindQq();
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  dRebindA.resolve({
    data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/M800staleRebindA.mp3", br: 320000 } },
  });
  const resRebindA = await pRebindA;
  assert.equal(
    resRebindA?.data?.data?.url ?? null,
    null,
    "Late stale success across A->unbind->A must be discarded by generation check"
  );

  // (e) Late error from A after switching to B must NOT poison B's negative cache
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  const dErrA = createDeferred();
  const sErrA = createDeferred();
  env.resolveQqBound = (params) => {
    if (params.cookie === ACCOUNT_A.cookie) {
      sErrA.resolve();
      return dErrA.promise;
    }
    return Promise.resolve({
      data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/M800afterErrB.mp3", br: 320000 } },
    });
  };
  const pErrA = MusicParser.parseMusic(303005, { ...track, id: 303005 });
  await sErrA.promise;
  acct.bindQq(ACCOUNT_B.profile, ACCOUNT_B.cookie);
  dErrA.resolve({ data: { code: 404, message: "not found under A" } });
  await pErrA;
  const resAfterErrB = await MusicParser.parseMusic(303005, { ...track, id: 303005 });
  assert.equal(
    resAfterErrB?.data?.data?.url,
    "https://ws.stream.qqmusic.qq.com/M800afterErrB.mp3",
    "Stale A failure must not pollute B's retry"
  );
});

test("R134-4: same song failing under A can immediately retry under B; same-gen real miss dedups briefly; transient 401/timeout/abort/network are NOT negative-cached", async () => {
  resetState();
  const acct = usePlatformAccountsStore();
  const track = {
    id: 404001,
    name: "Retry Policy Song",
    artists: [{ name: "Artist X" }],
    dt: 205000,
    source: "netease",
  };

  // (a) Real 404 miss under A: dedups briefly under A's same generation, but B retries immediately!
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  env.resolveQqBound = async (params) => {
    if (params.cookie === ACCOUNT_A.cookie) {
      return { data: { code: 404, message: "当前 QQ 凭据未能取得该曲目播放链接" } };
    }
    return {
      data: { code: 200, data: { url: "https://ws.stream.qqmusic.qq.com/M800accountB_ok.mp3", br: 320000 } },
    };
  };
  await MusicParser.parseMusic(track.id, track);
  assert.equal(env.qqCalls.length, 1);

  // Second immediate call under same A generation -> short-lived dedup skips redundant QQ call
  await MusicParser.parseMusic(track.id, track);
  assert.equal(env.qqCalls.length, 1, "Same-generation non-transient miss should dedup briefly");

  // Switch to B -> MUST immediately retry the exact same song!
  acct.bindQq(ACCOUNT_B.profile, ACCOUNT_B.cookie);
  const bRes = await MusicParser.parseMusic(track.id, track);
  assert.equal(env.qqCalls.length, 2, "Switching A->B must allow immediate retry of the same song");
  assert.equal(bRes?.data?.data?.url, "https://ws.stream.qqmusic.qq.com/M800accountB_ok.mp3");

  // (b) Transient faults (timeout, abort, 401/authExpired, network) must NOT become song-level negative cache
  const transientCases = [
    { label: "timeout", fn: () => Promise.reject(Object.assign(new Error("request timeout"), { code: "ETIMEDOUT" })) },
    { label: "abort", fn: () => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })) },
    { label: "http401", fn: () => Promise.resolve({ data: { code: 401, authExpired: true, message: "expired" } }) },
    { label: "reject401", fn: () => Promise.reject({ response: { status: 401, data: { code: 401, authExpired: true } } }) },
    { label: "network", fn: () => Promise.reject(Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" })) },
  ];

  for (let i = 0; i < transientCases.length; i += 1) {
    const tc = transientCases[i];
    const songId = 404100 + i;
    const t = { ...track, id: songId };
    let attempts = 0;
    env.resolveQqBound = async () => {
      attempts += 1;
      if (attempts === 1) return tc.fn();
      return {
        data: { code: 200, data: { url: `https://ws.stream.qqmusic.qq.com/M800recovered_${tc.label}.mp3`, br: 320000 } },
      };
    };
    const first = await MusicParser.parseMusic(songId, t);
    assert.equal(first?.data?.data?.url ?? null, null, `${tc.label}: first attempt should not succeed`);
    const second = await MusicParser.parseMusic(songId, t);
    assert.equal(attempts, 2, `${tc.label}: transient fault must NOT be negative-cached`);
    assert.equal(
      second?.data?.data?.url,
      `https://ws.stream.qqmusic.qq.com/M800recovered_${tc.label}.mp3`,
      `${tc.label}: immediate retry under same generation must succeed`
    );
  }
});

test("R134-5: playerCore bound QQ succeeds when GD is cooled, isolates track switch & A->B/unbind, rejects preview, and leaks zero credentials/URLs", async () => {
  resetState();
  const acct = usePlatformAccountsStore();
  const playerCore = usePlayerCoreStore();

  env.requestMusicGet = async (url) => {
    if (url === "/music/probe") return { data: { ok: true } };
    throw Object.assign(new Error("GD service offline"), { code: "ERR_NETWORK" });
  };

  // (a) Preview / freeTrialInfo returned by QQ must be rejected in BOTH MusicParser and playerCore
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  const previewTrack = {
    id: 505001,
    name: "VIP Trial Track",
    artists: [{ name: "Artist Trial" }],
    dt: 240000,
    source: "netease",
  };
  env.resolveQqBound = async () => ({
    data: {
      code: 200,
      data: {
        url: "https://ws.stream.qqmusic.qq.com/M800trial.mp3",
        br: 128000,
        time: 30000,
        freeTrialInfo: { start: 0, end: 30 },
      },
    },
  });
  const mpPreview = await MusicParser.parseMusic(previewTrack.id, previewTrack);
  assert.equal(mpPreview?.data?.data?.url ?? null, null, "MusicParser must reject QQ preview/trial");

  const pcPreview = await playerCore.handlePlayMusicWithOutcome({ ...previewTrack }, true);
  assert.equal(pcPreview, "failed", "playerCore must reject QQ preview/trial");

  // (b) Shared GD sources cooled/unavailable -> bound QQ still succeeds independently
  env.resolveQqBound = async () => ({
    data: {
      code: 200,
      data: { url: "https://ws.stream.qqmusic.qq.com/M800full_independent.mp3", br: 320000, time: 240000 },
    },
  });
  const okIndependent = await playerCore.handlePlayMusicWithOutcome(
    { ...previewTrack, id: 505002 },
    true
  );
  assert.equal(okIndependent, "playing");
  assert.equal(playerCore.playMusicUrl, "https://ws.stream.qqmusic.qq.com/M800full_independent.mp3");
  assert.equal(playerCore.playMusic.expiredAt, 1);

  // (c) Track switch mid-flight (before/after bind) cancels/discards track 1 and plays track 2
  const dTrack1 = createDeferred();
  const sTrack1 = createDeferred();
  env.resolveQqBound = (params) => {
    if (params.name === "Track One Slow") {
      sTrack1.resolve();
      return dTrack1.promise;
    }
    return Promise.resolve({
      data: {
        code: 200,
        data: { url: "https://ws.stream.qqmusic.qq.com/M800track2.mp3", br: 320000, time: 210000 },
      },
    });
  };
  const pTrack1 = playerCore.handlePlayMusicWithOutcome(
    { id: 505003, name: "Track One Slow", artists: [{ name: "S1" }], dt: 210000, source: "netease" },
    true
  );
  await sTrack1.promise;
  const pTrack2 = playerCore.handlePlayMusicWithOutcome(
    { id: 505004, name: "Track Two Fast", artists: [{ name: "S2" }], dt: 210000, source: "netease" },
    true
  );
  dTrack1.resolve({
    data: {
      code: 200,
      data: { url: "https://ws.stream.qqmusic.qq.com/M800track1_stale.mp3", br: 320000, time: 210000 },
    },
  });
  const [o1, o2] = await Promise.all([pTrack1, pTrack2]);
  assert.equal(o1, "cancelled");
  assert.equal(o2, "playing");
  assert.equal(playerCore.playMusicUrl, "https://ws.stream.qqmusic.qq.com/M800track2.mp3");

  // (d) Zero leakage of cookie, UID, or private QQ URL into localStorage, IndexedDB, or coordinator cache keys
  const serializedStorage = JSON.stringify({
    idb: Array.from(env.idbMap.entries()),
    ls: env.localStorage.entries(),
    verifiedKeys: Array.from(playbackSourceCoordinator.verifiedCache?.keys?.() || []),
  });
  assert.ok(!serializedStorage.includes("SYNTH_QQ_COOKIE_"), "Cookie must never appear in cache/storage");
  assert.ok(!serializedStorage.includes("vkey=SECRET_A"), "Private QQ URL must never appear in persistent storage");
});
