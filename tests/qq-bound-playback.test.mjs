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
  let throwOnSet = false;
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      if (throwOnSet) {
        throw new Error("QuotaExceededError");
      }
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
    setThrowOnSet(flag) {
      throwOnSet = Boolean(flag);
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
    verifyQqProfile: async () => ({ data: { code: 502, status: "error", reason: "invalid_response", verified: false } }),
    requestMusicGet: async () => ({ data: { code: 404, data: null } }),
    getMusicUrl: async () => ({ data: { data: [{ url: null }] } }),
    parseFromGDMusic: async () => null,
    parseFromCustomApi: async () => null,
    probeAudio: async () => true,
    unblockMusic: async () => null,
    axiosDispatches: [],
    axiosResponse: async (cfg) => ({ data: { code: 200, status: "verified", verified: true }, config: cfg }),
    idbMap: mockIdb,
    localStorage: mockLocalStorage,
    qqCalls: [],
    verifyQqCalls: [],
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
    __ALGER_PLATFORM__: undefined,
    location: { hostname: "localhost" },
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
       export const verifyQqProfile = async (cookie, options) => {
         globalThis.__r134Env.verifyQqCalls.push({
           cookie,
           options: options ? { ...options } : undefined
         });
         return globalThis.__r134Env.verifyQqProfile(cookie, options);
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
       export const showBottomToast = () => {};
       export const showFloatingToast = () => {};`,
    ],
    [
      "virtual:r136b-axios",
      `export const InternalAxiosRequestConfig = {};
       export default {
         create(defaults = {}) {
           const reqInterceptors = [];
           const resInterceptors = [];
           const dispatch = async (rawConfig) => {
             let cfg = { ...defaults, ...rawConfig, headers: { ...(defaults.headers || {}), ...(rawConfig.headers || {}) } };
             try {
               for (const ic of reqInterceptors) {
                 cfg = await ic.fulfilled(cfg);
               }
               globalThis.__r134Env.axiosDispatches.push({
                 url: cfg.url,
                 baseURL: cfg.baseURL,
                 method: cfg.method,
                 withCredentials: cfg.withCredentials,
                 maxRedirects: cfg.maxRedirects,
                 noRetry: cfg.noRetry,
                 androidLocalLoopbackOnly: cfg.androidLocalLoopbackOnly,
                 headers: { ...(cfg.headers || {}) },
                 hasCookieBody: Boolean(cfg.data && cfg.data.cookie),
               });
               let resp = await globalThis.__r134Env.axiosResponse(cfg);
               for (const ic of resInterceptors) {
                 resp = await ic.fulfilled(resp);
               }
               return resp;
             } catch (err) {
               let currentErr = err;
               for (const ic of resInterceptors) {
                 if (ic.rejected) {
                   currentErr = await ic.rejected(currentErr);
                 }
               }
               throw currentErr;
             }
           };
           const instance = (cfg) => dispatch(cfg);
           instance.post = (url, data, cfg = {}) => dispatch({ ...cfg, method: 'post', url, data });
           instance.get = (url, cfg = {}) => dispatch({ ...cfg, method: 'get', url });
           instance.interceptors = {
             request: { use(fulfilled, rejected) { reqInterceptors.push({ fulfilled, rejected }); } },
             response: { use(fulfilled, rejected) { resInterceptors.push({ fulfilled, rejected }); } },
           };
           return instance;
         }
       };`,
    ],
    [
      "virtual:r136b-user-store",
      `export const useUserStore = () => ({ user: null, loginType: null, handleLogout: async () => {} });`,
    ],
    [
      "virtual:r136b-auth-util",
      `export const ensureAndroidAuthRestoredSync = () => {};`,
    ],
    [
      "virtual:r136b-desktop-api",
      `export const authorizeDesktopRequest = () => {};
       export const desktopMusicApi = { baseURL: '' };`,
    ],
    [
      "virtual:r134-other-stores",
      `export const useOfflineAvailabilityStore = () => ({ isOffline: false, isOfflinePlayable: () => false, markPlayable() {}, markOnline() {} });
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
      if (specifier === "axios") return { url: "virtual:r136b-axios", shortCircuit: true };
      if (specifier === "@/../i18n/renderer") return { url: "virtual:r134-i18n", shortCircuit: true };
      if (specifier === "@/utils" || specifier === ".") return { url: "virtual:r134-utils", shortCircuit: true };
      if (specifier === "@/store/modules/user") return { url: "virtual:r136b-user-store", shortCircuit: true };
      if (specifier === "@/utils/auth") return { url: "virtual:r136b-auth-util", shortCircuit: true };
      if (specifier === "./desktopMusicApi") return { url: "virtual:r136b-desktop-api", shortCircuit: true };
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
      if (specifier === "@/store/modules/offlineAvailability") {
        return { url: "virtual:r134-other-stores", shortCircuit: true };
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

// ==================== R136b2: Android Saved QQ Auth Recovery & Store Contract Tests ====================
const piniaMod = await import("virtual:r134-pinia");
const { __resetPiniaStores } = piniaMod;

const TRUSTED_LOCAL_TOKEN = "local_test_token_a1b2c3d4e5f6g7h8";

function setupMockAndroidBridge(options = {}) {
  const secrets = new Map(Object.entries(options.secrets || {}));
  let serverConfig = {
    mode: "local",
    localPort: 30488,
    customApiUrl: "",
    customMusicApiUrl: "",
    floatingLyricEnabled: false,
    localToken: TRUSTED_LOCAL_TOKEN,
    ...(options.serverConfig || {}),
  };
  const bridgeState = {
    secrets,
    failSetSecret: Boolean(options.failSetSecret),
    failRemoveSecret: Boolean(options.failRemoveSecret),
    setCalls: 0,
    removeCalls: 0,
    setServerConfig(patch) {
      serverConfig = { ...serverConfig, ...patch };
    },
  };
  globalThis.window.electron = options.electron ?? undefined;
  globalThis.window.__ALGER_PLATFORM__ = options.ios ? "ios" : undefined;
  Object.defineProperty(globalThis, "navigator", {
    value: { onLine: true, userAgent: options.ios ? "Mozilla/5.0 AlgerIOS/1.0" : "Mozilla/5.0 Android" },
    configurable: true,
    writable: true,
  });
  if (options.disableBridge) {
    globalThis.window.AlgerAndroid = undefined;
  } else {
    globalThis.window.AlgerAndroid = {
      getServerConfig: () => JSON.stringify(serverConfig),
      secureGetSecret: (key) => secrets.get(key) || "",
      secureSetSecret: (key, value) => {
        bridgeState.setCalls += 1;
        if (bridgeState.failSetSecret) return false;
        secrets.set(key, String(value));
        return true;
      },
      secureRemoveSecret: (key) => {
        bridgeState.removeCalls += 1;
        if (bridgeState.failRemoveSecret) return false;
        secrets.delete(key);
        return true;
      },
    };
  }
  return bridgeState;
}

function resetRecoveryHarness(bridgeOptions = {}) {
  env.localStorage.setThrowOnSet(false);
  env.localStorage.clear();
  env.verifyQqCalls.length = 0;
  env.axiosDispatches.length = 0;
  env.verifyQqProfile = async () => ({
    data: {
      code: 200,
      status: "verified",
      reason: "verified",
      verified: true,
      profile: {
        uid: ACCOUNT_A.profile.uid,
        nickname: ACCOUNT_A.profile.nickname,
        avatar: "https://y.gtimg.cn/avatar_a.jpg",
        isVip: true,
      },
    },
  });
  const bridge = setupMockAndroidBridge(bridgeOptions);
  __resetPiniaStores();
  return bridge;
}

test("R136b-1: Android valid recovery runs once, binds & bumps generations; no-credential, already-bound, missing-credential make zero requests; persistence failure is honest", async () => {
  // (a) No profile + no Keystore credential -> 0 requests
  resetRecoveryHarness({ secrets: {} });
  let acct = usePlatformAccountsStore();
  const noCred = await acct.recoverQqAccountIfNeeded();
  assert.equal(noCred.status, "skipped");
  assert.equal(noCred.reason, "no_credential");
  assert.equal(env.verifyQqCalls.length, 0);
  assert.equal(acct.isQqBound, false);

  // (b) Missing profile + valid Keystore credential -> recovers once, bumps generations, second auto call makes 0 requests
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  acct = usePlatformAccountsStore();
  assert.equal(acct.isQqBound, false);
  const genBefore = acct.qqBindGeneration;
  const coordGenBefore = playbackSourceCoordinator.getQqBindingGeneration();

  const recovered = await acct.recoverQqAccountIfNeeded();
  assert.equal(recovered.status, "recovered");
  assert.equal(recovered.verified, true);
  assert.equal(recovered.persisted, true);
  assert.equal(recovered.retryable, false);
  assert.equal(recovered.reason, "verified");
  assert.equal(env.verifyQqCalls.length, 1);
  assert.equal(env.verifyQqCalls[0].options?.androidLocalLoopbackOnly, true);
  assert.equal(acct.isQqBound, true);
  assert.equal(acct.qqProfile?.uid, ACCOUNT_A.profile.uid);
  assert.equal(acct.qqRecoveryStatus, "recovered");
  assert.ok(acct.qqBindGeneration > genBefore, "qqBindGeneration must bump on recovery");
  assert.ok(
    playbackSourceCoordinator.getQqBindingGeneration() > coordGenBefore,
    "coordinator QQ generation must bump on recovery"
  );

  // Already bound now -> second call makes 0 requests (no first-play delay)
  const alreadyBound = await acct.recoverQqAccountIfNeeded();
  assert.equal(alreadyBound.status, "already_bound");
  assert.equal(alreadyBound.persisted, true);
  assert.equal(env.verifyQqCalls.length, 1);

  // Cold restart with persisted profile + Keystore credential -> already_bound with 0 requests
  __resetPiniaStores();
  acct = usePlatformAccountsStore();
  assert.equal(acct.isQqBound, true);
  assert.equal(acct.qqRecoveryStatus, "bound");
  const coldBound = await acct.recoverQqAccountIfNeeded();
  assert.equal(coldBound.status, "already_bound");
  assert.equal(env.verifyQqCalls.length, 1);

  // (c) Profile exists in localStorage WITHOUT Keystore credential on Android -> NOT bound, profile preserved for UI, 0 requests
  resetRecoveryHarness({ secrets: {} });
  env.localStorage.setItem(
    "xiaopang_bound_platforms_v1",
    JSON.stringify({ bilibili: null, qq: { ...ACCOUNT_A.profile, boundAt: 1700000000000 } })
  );
  __resetPiniaStores();
  acct = usePlatformAccountsStore();
  assert.equal(acct.isQqBound, false, "profile without Android Keystore credential must NOT pretend bound");
  assert.equal(acct.qqProfile?.uid, ACCOUNT_A.profile.uid, "profile metadata must be preserved for UI display");
  assert.equal(acct.qqRecoveryStatus, "missing_credential");
  assert.equal(acct.qqNeedsReauth, true);
  const missingCredRes = await acct.recoverQqAccountIfNeeded();
  assert.equal(missingCredRes.status, "missing_credential");
  assert.equal(env.verifyQqCalls.length, 0);

  // (d) Profile persistence failure during recovery -> must NOT claim persisted=true
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  env.localStorage.setThrowOnSet(true);
  acct = usePlatformAccountsStore();
  const persistFail = await acct.recoverQqAccountIfNeeded();
  assert.equal(persistFail.status, "recovered");
  assert.equal(persistFail.verified, true);
  assert.equal(persistFail.persisted, false, "must NOT lie persisted=true when localStorage fails");
  assert.equal(persistFail.retryable, true);
  assert.equal(persistFail.reason, "profile_persist_failed");
  assert.equal(acct.qqRecoveryRetryable, true);
  // Subsequent call while localStorage still failing must still honestly report persisted=false
  const followUpFail = await acct.recoverQqAccountIfNeeded();
  assert.equal(followUpFail.persisted, false);
  assert.equal(followUpFail.reason, "profile_persist_failed");
  env.localStorage.setThrowOnSet(false);
});

test("R136b-2: transient faults, spoofed/unverified responses, and UID mismatch preserve credentials & allow manual retry; explicit 401 marks expired without leaking secrets", async () => {
  const bridge = resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  let acct = usePlatformAccountsStore();

  // (a) Transient network error with sensitive payload in raw error message -> redacted safe reason, credential kept
  env.verifyQqProfile = async () => {
    const err = new Error(
      `Network failed for https://c.y.qq.com?uin=${ACCOUNT_A.profile.uid}&qm_keyst=SYNTH_QQ_COOKIE_ACCOUNT_A_ALPHA`
    );
    err.code = "ETIMEDOUT";
    throw err;
  };
  const netErr = await acct.recoverQqAccountIfNeeded();
  assert.equal(netErr.status, "retryable_error");
  assert.equal(netErr.retryable, true);
  assert.equal(netErr.reason, "timeout");
  assert.equal(acct.qqRecoveryStatus, "retryable_error");
  assert.equal(acct.qqRecoveryRetryable, true);
  assert.equal(acct.isQqBound, false);
  assert.equal(bridge.removeCalls, 0, "transient failure must NEVER delete Keystore credential");
  assert.equal(bridge.secrets.get("qqmusic_auth_cookie"), ACCOUNT_A.cookie);

  // Ensure ZERO secret/UID/URL leakage in state or return payload
  const serializedErr = JSON.stringify({
    netErr,
    status: acct.qqRecoveryStatus,
    reason: acct.qqRecoveryReason,
    ls: env.localStorage.entries(),
  });
  assert.ok(!serializedErr.includes("SYNTH_QQ_COOKIE_"));
  assert.ok(!serializedErr.includes(ACCOUNT_A.profile.uid));
  assert.ok(!serializedErr.includes("c.y.qq.com"));

  // Second automatic call must NOT spam network (auto runs at most once)
  const autoAgain = await acct.recoverQqAccountIfNeeded();
  assert.equal(autoAgain.status, "retryable_error");
  assert.equal(env.verifyQqCalls.length, 1);

  // (b) Spoofed / incomplete responses MUST be rejected as retryable_error (never bind)
  const spoofedPayloads = [
    {
      label: "missing_status_verified",
      data: { code: 200, status: "ok", verified: true, profile: { ...ACCOUNT_A.profile } },
      expectedReason: "invalid_response",
    },
    {
      label: "verified_false",
      data: { code: 200, status: "verified", verified: false, profile: { ...ACCOUNT_A.profile } },
      expectedReason: "invalid_response",
    },
    {
      label: "uid_mismatch",
      data: { code: 200, status: "verified", verified: true, profile: { ...ACCOUNT_B.profile } },
      expectedReason: "identity_mismatch",
    },
    {
      label: "unverified_identity_502",
      data: { code: 502, status: "error", reason: "unverified_identity", verified: false },
      expectedReason: "unverified_identity",
    },
  ];
  for (const tc of spoofedPayloads) {
    env.verifyQqProfile = async () => ({ data: tc.data });
    const res = await acct.retryQqRecovery();
    assert.equal(res.status, "retryable_error", `${tc.label}: must not bind`);
    assert.equal(res.verified, false, `${tc.label}: verified must be false`);
    assert.equal(res.reason, tc.expectedReason, `${tc.label}: safe reason`);
    assert.equal(acct.isQqBound, false, `${tc.label}: store must remain unbound`);
    assert.equal(bridge.removeCalls, 0, `${tc.label}: must preserve saved credential`);
  }

  // (c) Manual retry succeeds once upstream recovers with strict code=200 + status='verified' + verified=true + UID match
  env.verifyQqProfile = async () => ({
    data: {
      code: 200,
      status: "verified",
      reason: "verified",
      verified: true,
      profile: { ...ACCOUNT_A.profile },
    },
  });
  const retried = await acct.retryQqRecovery();
  assert.equal(retried.status, "recovered");
  assert.equal(retried.verified, true);
  assert.equal(acct.isQqBound, true);
  assert.equal(acct.qqProfile?.uid, ACCOUNT_A.profile.uid);

  // (d) Explicit 401 / authExpired -> expired & qqNeedsReauth=true
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  acct = usePlatformAccountsStore();
  env.verifyQqProfile = async () => {
    const err = new Error("Request failed with status code 401");
    err.response = { status: 401, data: { code: 401, authExpired: true, reason: "auth_expired" } };
    throw err;
  };
  const expiredRes = await acct.recoverQqAccountIfNeeded();
  assert.equal(expiredRes.status, "expired");
  assert.equal(expiredRes.retryable, false);
  assert.equal(expiredRes.reason, "auth_expired");
  assert.equal(acct.qqRecoveryStatus, "expired");
  assert.equal(acct.qqNeedsReauth, true);
  assert.equal(acct.isQqBound, false);
});

test("R136b-3: concurrent dedup, coordinator generation cancel never sticks in checking, unbind/switch races discard stale results, manual unbind with remove failure never resurrects, and bindQq rejects invalid inputs / secure write failure", async () => {
  // (a) Concurrent calls deduplicate into 1 in-flight request
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  let acct = usePlatformAccountsStore();
  const dDedup = createDeferred();
  env.verifyQqProfile = () => dDedup.promise;
  const p1 = acct.recoverQqAccountIfNeeded();
  const p2 = acct.recoverQqAccountIfNeeded();
  assert.equal(acct.qqRecoveryStatus, "checking");
  dDedup.resolve({
    data: { code: 200, status: "verified", verified: true, profile: { ...ACCOUNT_A.profile } },
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(env.verifyQqCalls.length, 1, "concurrent calls must dedup");
  assert.equal(r1.status, "recovered");
  assert.equal(r2.status, "recovered");

  // (b) External coordinator generation switch mid-flight MUST NOT leave status stuck on 'checking', and stays retryable
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  acct = usePlatformAccountsStore();
  const dCoord = createDeferred();
  const sCoord = createDeferred();
  env.verifyQqProfile = () => {
    sCoord.resolve();
    return dCoord.promise;
  };
  const pCoord = acct.recoverQqAccountIfNeeded();
  await sCoord.promise;
  assert.equal(acct.qqRecoveryStatus, "checking");
  playbackSourceCoordinator.bumpQqBindingContext();
  dCoord.resolve({
    data: { code: 200, status: "verified", verified: true, profile: { ...ACCOUNT_A.profile } },
  });
  const coordCancelled = await pCoord;
  assert.equal(coordCancelled.status, "cancelled");
  assert.equal(coordCancelled.retryable, true);
  assert.equal(coordCancelled.reason, "generation_changed");
  assert.notEqual(acct.qqRecoveryStatus, "checking", "must NEVER stay stuck in checking after cancel");
  assert.equal(acct.qqRecoveryStatus, "retryable_error");
  assert.equal(acct.qqRecoveryRetryable, true);
  assert.equal(acct.isQqBound, false);
  // Manual retry immediately recovers cleanly
  env.verifyQqProfile = async () => ({
    data: { code: 200, status: "verified", verified: true, profile: { ...ACCOUNT_A.profile } },
  });
  const afterCancelRetry = await acct.retryQqRecovery();
  assert.equal(afterCancelRetry.status, "recovered");
  assert.equal(acct.isQqBound, true);

  // (c) Concurrent unbind mid-flight discards late recovery result
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  acct = usePlatformAccountsStore();
  const dUnbind = createDeferred();
  const sUnbind = createDeferred();
  env.verifyQqProfile = () => {
    sUnbind.resolve();
    return dUnbind.promise;
  };
  const pUnbindRace = acct.recoverQqAccountIfNeeded();
  await sUnbind.promise;
  const unbindOut = acct.unbindQq();
  assert.equal(unbindOut.ok, true);
  dUnbind.resolve({
    data: { code: 200, status: "verified", verified: true, profile: { ...ACCOUNT_A.profile } },
  });
  const staleAfterUnbind = await pUnbindRace;
  assert.equal(staleAfterUnbind.status, "cancelled");
  assert.equal(acct.isQqBound, false);
  assert.equal(acct.qqProfile, null);

  // (d) Concurrent switch to Account B mid-flight discards stale Account A recovery result
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  acct = usePlatformAccountsStore();
  const dSwitch = createDeferred();
  const sSwitch = createDeferred();
  env.verifyQqProfile = () => {
    sSwitch.resolve();
    return dSwitch.promise;
  };
  const pSwitchRace = acct.recoverQqAccountIfNeeded();
  await sSwitch.promise;
  const bindB = acct.bindQq(ACCOUNT_B.profile, ACCOUNT_B.cookie);
  assert.equal(bindB.ok, true);
  assert.equal(bindB.secureStored, true);
  dSwitch.resolve({
    data: { code: 200, status: "verified", verified: true, profile: { ...ACCOUNT_A.profile } },
  });
  const staleAfterSwitch = await pSwitchRace;
  assert.equal(staleAfterSwitch.status, "cancelled");
  assert.equal(acct.isQqBound, true);
  assert.equal(acct.qqProfile?.uid, ACCOUNT_B.profile.uid, "Account B must NOT be overwritten by stale Account A");
  assert.equal(acct.qqRecoveryStatus, "bound");

  // (e) Manual unbind when Keystore remove FAILS -> residual secret NEVER resurrects (even after restart!)
  const removeFailBridge = resetRecoveryHarness({
    secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie },
    failRemoveSecret: true,
  });
  acct = usePlatformAccountsStore();
  acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  const failedUnbind = acct.unbindQq();
  assert.equal(failedUnbind.ok, false);
  assert.equal(failedUnbind.secretRemoved, false);
  assert.equal(failedUnbind.persisted, true);
  assert.equal(failedUnbind.reason, "secret_remove_failed");
  assert.equal(removeFailBridge.secrets.get("qqmusic_auth_cookie"), ACCOUNT_A.cookie, "residual secret still in Keystore");
  assert.equal(acct.qqManuallyUnbound, true);
  assert.equal(acct.isQqBound, false);
  assert.equal(acct.getQqCookie(), "", "getQqCookie must return empty after manual unbind even if Keystore remove failed");

  // Simulate full app restart (fresh Pinia store with persisted localStorage + lingering Keystore secret)
  __resetPiniaStores();
  acct = usePlatformAccountsStore();
  assert.equal(acct.qqManuallyUnbound, true);
  assert.equal(acct.isQqBound, false);
  assert.equal(acct.getQqCookie(), "");
  const autoResurrect = await acct.recoverQqAccountIfNeeded();
  const manualResurrect = await acct.retryQqRecovery();
  assert.equal(autoResurrect.status, "skipped");
  assert.equal(autoResurrect.reason, "manually_unbound");
  assert.equal(manualResurrect.status, "skipped");
  assert.equal(manualResurrect.reason, "manually_unbound");
  assert.equal(env.verifyQqCalls.length, 0, "residual secret after manual unbind must trigger 0 verify requests");

  // (f) bindQq rejects invalid UID, invalid cookie, UID mismatch, and Android Keystore write failure (ZERO plaintext fallback!)
  resetRecoveryHarness({ secrets: {}, failSetSecret: true });
  acct = usePlatformAccountsStore();
  assert.deepEqual(acct.bindQq({ uid: "", nickname: "Bad", avatar: "" }, ACCOUNT_A.cookie), {
    ok: false,
    persisted: false,
    secureStored: false,
    reason: "invalid_uid",
  });
  assert.deepEqual(acct.bindQq({ uid: "abc", nickname: "Bad", avatar: "" }, ACCOUNT_A.cookie), {
    ok: false,
    persisted: false,
    secureStored: false,
    reason: "invalid_uid",
  });
  assert.deepEqual(acct.bindQq(ACCOUNT_A.profile, "foo=bar"), {
    ok: false,
    persisted: false,
    secureStored: false,
    reason: "invalid_cookie",
  });
  assert.deepEqual(acct.bindQq(ACCOUNT_A.profile, ACCOUNT_B.cookie), {
    ok: false,
    persisted: false,
    secureStored: false,
    reason: "identity_mismatch",
  });
  const writeFail = acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  assert.deepEqual(writeFail, {
    ok: false,
    persisted: false,
    secureStored: false,
    reason: "secure_storage_write_failed",
  });
  assert.equal(acct.isQqBound, false);
  assert.equal(acct.qqProfile, null);
  assert.ok(
    !JSON.stringify(env.localStorage.entries()).includes("SYNTH_QQ_COOKIE_"),
    "must NEVER fall back to plaintext localStorage on Keystore write failure"
  );
});

test("R136b-4: non-Android (iOS/Web/Desktop) and custom/remote endpoints are blocked at store, platformBind, and request.ts dispatch-time interceptor", async () => {
  // (a) iOS native (shares window.AlgerAndroid!) -> recovery blocked, existing iOS bindQq behavior preserved
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie }, ios: true });
  let acct = usePlatformAccountsStore();
  const iosRes = await acct.recoverQqAccountIfNeeded();
  assert.equal(iosRes.status, "skipped");
  assert.equal(iosRes.reason, "unsupported_platform");
  assert.equal(env.verifyQqCalls.length, 0);
  const iosBind = acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  assert.equal(iosBind.ok, true);
  assert.equal(acct.isQqBound, true);

  // (b) Web / PWA (no bridge) -> recovery blocked, existing PWA bindQq behavior preserved
  resetRecoveryHarness({ disableBridge: true });
  acct = usePlatformAccountsStore();
  const webRes = await acct.recoverQqAccountIfNeeded();
  assert.equal(webRes.status, "skipped");
  assert.equal(webRes.reason, "unsupported_platform");
  assert.equal(env.verifyQqCalls.length, 0);
  const pwaBind = acct.bindQq(ACCOUNT_A.profile, ACCOUNT_A.cookie);
  assert.equal(pwaBind.ok, true);
  assert.equal(acct.isQqBound, true);

  // (c) Desktop Electron -> recovery blocked
  resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie }, electron: { ipcRenderer: {} } });
  acct = usePlatformAccountsStore();
  const desktopRes = await acct.recoverQqAccountIfNeeded();
  assert.equal(desktopRes.status, "skipped");
  assert.equal(desktopRes.reason, "unsupported_platform");
  assert.equal(env.verifyQqCalls.length, 0);

  // (d) Android with custom/remote API or missing/weak localToken -> recovery blocked with 0 requests
  const untrustedConfigs = [
    { mode: "custom", customApiUrl: "https://remote.example.com" },
    { mode: "local", customApiUrl: "https://remote.example.com" },
    { mode: "local", customMusicApiUrl: "https://remote-music.example.com" },
    { mode: "local", localToken: "" },
    { mode: "local", localToken: "short" },
    { mode: "local", localPort: 0 },
  ];
  for (const cfg of untrustedConfigs) {
    resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie }, serverConfig: cfg });
    acct = usePlatformAccountsStore();
    const res = await acct.recoverQqAccountIfNeeded();
    assert.equal(res.status, "skipped", `untrusted config ${JSON.stringify(cfg)} must skip`);
    assert.equal(res.reason, "untrusted_endpoint");
    assert.equal(env.verifyQqCalls.length, 0);
  }

  // (e) Real platformBind.ts + real request.ts dispatch-time interceptor lock
  const liveBridge = resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  const realPlatformBindMod = await import(
    `${pathToFileURL(path.join(rendererRoot, "api/platformBind.ts")).href}?r136b_direct=1`
  );
  const realRequestMod = await import(
    `${pathToFileURL(path.join(rendererRoot, "utils/request.ts")).href}?r136b_direct=1`
  );

  // Valid Android local loopback dispatches with locked 127.0.0.1 baseURL, X-Alger-Token, no redirects, no credentials
  const origin = 'http://127.0.0.1:30488';
  const local = realRequestMod.isNativeLocalRequest;
  assert.equal(local({ baseURL: origin, url: '/music' }, origin), true);
  for (const baseURL of ['http://127.0.0.1:30489', origin + '/api', 'https://demo.invalid']) {
    assert.equal(local({ baseURL, url: '/music' }, origin), false);
  }
  for (const url of ['//demo.invalid', 'https://demo.invalid', '/\\demo.invalid']) {
    assert.equal(local({ baseURL: origin, url }, origin), false);
  }
  await realPlatformBindMod.verifyQqProfile(ACCOUNT_A.cookie, { androidLocalLoopbackOnly: true });
  assert.equal(env.axiosDispatches.length, 1);
  assert.equal(env.axiosDispatches[0].baseURL, "http://127.0.0.1:30488");
  assert.equal(env.axiosDispatches[0].headers["X-Alger-Token"], TRUSTED_LOCAL_TOKEN);
  assert.equal(env.axiosDispatches[0].withCredentials, false);
  assert.equal(env.axiosDispatches[0].maxRedirects, 0);
  assert.equal(env.axiosDispatches[0].androidLocalLoopbackOnly, true);

  // Flip Android config to external custom URL -> both verifyQqProfile AND request.ts dispatch-time interceptor block!
  liveBridge.setServerConfig({ mode: "custom", customApiUrl: "https://attacker.example.com" });
  await assert.rejects(
    () => realPlatformBindMod.verifyQqProfile(ACCOUNT_A.cookie, { androidLocalLoopbackOnly: true }),
    (err) => err?.code === "ERR_UNTRUSTED_LOOPBACK_ENDPOINT" && !String(err?.message).includes("SYNTH_QQ_COOKIE_")
  );
  // Even calling request.post directly with androidLocalLoopbackOnly=true (simulating config flip AFTER pre-check!)
  await assert.rejects(
    () =>
      realRequestMod.default.post(
        "/bind/qq/profile",
        { cookie: ACCOUNT_A.cookie },
        { androidLocalLoopbackOnly: true, baseURL: "http://127.0.0.1:30488", noRetry: true }
      ),
    (err) => err?.code === "ERR_UNTRUSTED_LOOPBACK_ENDPOINT" && !String(err?.message).includes("attacker.example.com")
  );
  assert.equal(env.axiosDispatches.length, 1, "external/custom endpoint must trigger ZERO outbound dispatches");
});

// ==================== R136c: UI State Helpers, Auto-Recovery Scheduler & QR Loopback Tests ====================
const qqUiStateMod = await import(
  `${pathToFileURL(path.join(rendererRoot, "utils/qqAuthUiState.ts")).href}?r134_spec=1`
);
const {
  formatMaskedQqUid,
  getQqAccountCardViewState,
  evaluateQqQrGenerateResponse,
  evaluateQqQrPollResponse,
  evaluateQqManualVerifyResponse,
  scheduleAndroidQqAutoRecovery,
  getPlatformBindModalActionState,
  shouldShowQrSaveResultToast,
  executePlatformBindSaveQrAction,
  executePlatformBindOpenClientAction,
  parseSafeQqPollStage,
  parseSafeUpstreamHttpStatus,
  shouldAutoRetrySameQqQrPoll,
  resolveQqQrPollTransition,
  QQ_POLL_TRANSIENT_MAX_RETRIES,
  QQ_POLL_TRANSIENT_RETRY_DELAY_MS,
  QQ_POLL_NORMAL_INTERVAL_MS,
  shouldUseAndroidQqWebLogin,
  evaluateQqWebLoginResult,
} = qqUiStateMod;

test("R136c-1: scheduleAndroidQqAutoRecovery waits asynchronously for local loopback readiness, fires once, cancels cleanly, and skips non-Android", async () => {
  // (a) Non-Android -> 0 timers, 0 calls
  let nonAndroidTimers = 0;
  let nonAndroidCalls = 0;
  scheduleAndroidQqAutoRecovery({
    isAndroidNative: () => false,
    isLocalLoopbackReady: () => true,
    recover: async () => {
      nonAndroidCalls += 1;
    },
    scheduleTimer: (fn) => {
      nonAndroidTimers += 1;
      fn();
      return 1;
    },
  });
  assert.equal(nonAndroidTimers, 0);
  assert.equal(nonAndroidCalls, 0);

  // (b) Android: waits asynchronously until loopback becomes ready on 3rd check, then triggers ONCE
  const pendingTimers = [];
  let readyTicks = 0;
  let recoverCalls = 0;
  scheduleAndroidQqAutoRecovery({
    isAndroidNative: () => true,
    isLocalLoopbackReady: () => {
      readyTicks += 1;
      return readyTicks >= 3;
    },
    recover: async () => {
      recoverCalls += 1;
      throw new Error("simulated rejection must be swallowed");
    },
    scheduleTimer: (fn, ms) => {
      const id = pendingTimers.length + 1;
      pendingTimers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimer: (id) => {
      const item = pendingTimers.find((t) => t.id === id);
      if (item) item.cleared = true;
    },
  });
  assert.equal(recoverCalls, 0, "must NOT invoke recover synchronously (must not block first play)");
  assert.equal(pendingTimers.length, 1);
  assert.equal(pendingTimers[0].ms, 0);

  // Tick 1 (not ready) -> reschedules
  pendingTimers[0].fn();
  assert.equal(recoverCalls, 0);
  assert.equal(pendingTimers.length, 2);
  // Tick 2 (not ready) -> reschedules
  pendingTimers[1].fn();
  assert.equal(recoverCalls, 0);
  assert.equal(pendingTimers.length, 3);
  // Tick 3 (ready) -> triggers once
  pendingTimers[2].fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(recoverCalls, 1);
  assert.equal(pendingTimers.length, 3, "must NOT schedule more timers after triggering once");

  // (c) Cancel before ready -> 0 calls
  const cancelTimers = [];
  let cancelledCalls = 0;
  const handle = scheduleAndroidQqAutoRecovery({
    isAndroidNative: () => true,
    isLocalLoopbackReady: () => false,
    recover: async () => {
      cancelledCalls += 1;
    },
    scheduleTimer: (fn, ms) => {
      const id = cancelTimers.length + 1;
      cancelTimers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimer: (id) => {
      const item = cancelTimers.find((t) => t.id === id);
      if (item) item.cleared = true;
    },
  });
  handle.cancel();
  assert.equal(cancelTimers[0].cleared, true);
  cancelTimers[0].fn();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(cancelledCalls, 0);
});

test("R136c-2: getQqAccountCardViewState covers all card states, masks UID, omits VIP promises, prioritizes Mobile QQ QR, and reflects cleanup/persist failures honestly", () => {
  assert.equal(formatMaskedQqUid("999000111"), "99***11");
  assert.equal(formatMaskedQqUid("12345"), "1***5");
  assert.equal(formatMaskedQqUid("bad"), "");

  // Unbound -> Mobile QQ QR is primary, NOT Cookie paste
  const unbound = getQqAccountCardViewState({
    isQqBound: false,
    qqProfile: null,
    qqRecoveryStatus: "idle",
    qqRecoveryReason: "",
    qqRecoveryRetryable: false,
    qqNeedsReauth: false,
    qqManuallyUnbound: false,
  });
  assert.equal(unbound.primaryActionLabel, "手机 QQ 扫码");
  assert.ok(!unbound.primaryActionLabel.includes("Cookie"));
  assert.ok(!unbound.subtitle.includes("Cookie"));

  // Checking
  const checking = getQqAccountCardViewState({
    isQqBound: false,
    qqProfile: null,
    qqRecoveryStatus: "checking",
    qqRecoveryReason: "",
    qqRecoveryRetryable: false,
    qqNeedsReauth: false,
    qqManuallyUnbound: false,
  });
  assert.equal(checking.badgeText, "核验中");
  assert.equal(checking.primaryActionDisabled, true);

  // Recovered -> masked UID only, NO full UID, NO VIP claim
  const recovered = getQqAccountCardViewState({
    isQqBound: true,
    qqProfile: ACCOUNT_A.profile,
    qqRecoveryStatus: "recovered",
    qqRecoveryReason: "verified",
    qqRecoveryRetryable: false,
    qqNeedsReauth: false,
    qqManuallyUnbound: false,
  });
  assert.equal(recovered.badgeText, "已恢复");
  assert.ok(recovered.subtitle.includes("99***11"));
  assert.ok(!recovered.subtitle.includes("999000111"), "full UID must NOT be shown");
  assert.ok(!/VIP|绿钻/i.test(recovered.subtitle), "must NOT promise VIP");

  // Profile persist failed -> honest warning + retry button
  const persistFailed = getQqAccountCardViewState({
    isQqBound: true,
    qqProfile: ACCOUNT_A.profile,
    qqRecoveryStatus: "recovered",
    qqRecoveryReason: "profile_persist_failed",
    qqRecoveryRetryable: true,
    qqNeedsReauth: false,
    qqManuallyUnbound: false,
  });
  assert.equal(persistFailed.badgeText, "资料未落盘");
  assert.equal(persistFailed.showRetryButton, true);
  assert.equal(persistFailed.retryButtonLabel, "重试保存");
  assert.ok(!persistFailed.subtitle.includes("999000111"));

  // Temporary unverified -> clickable retry
  const retryable = getQqAccountCardViewState({
    isQqBound: false,
    qqProfile: null,
    qqRecoveryStatus: "retryable_error",
    qqRecoveryReason: "network_error",
    qqRecoveryRetryable: true,
    qqNeedsReauth: false,
    qqManuallyUnbound: false,
  });
  assert.equal(retryable.badgeText, "暂未核验");
  assert.equal(retryable.showRetryButton, true);
  assert.equal(retryable.retryButtonLabel, "重试核验");

  // Expired & missing credential -> rebind required
  const expired = getQqAccountCardViewState({
    isQqBound: false,
    qqProfile: null,
    qqRecoveryStatus: "expired",
    qqRecoveryReason: "auth_expired",
    qqRecoveryRetryable: false,
    qqNeedsReauth: true,
    qqManuallyUnbound: false,
  });
  assert.equal(expired.badgeText, "授权已过期");
  assert.equal(expired.primaryActionLabel, "重新扫码绑定");

  const missingCred = getQqAccountCardViewState({
    isQqBound: false,
    qqProfile: ACCOUNT_A.profile,
    qqRecoveryStatus: "missing_credential",
    qqRecoveryReason: "missing_credential",
    qqRecoveryRetryable: false,
    qqNeedsReauth: true,
    qqManuallyUnbound: false,
  });
  assert.equal(missingCred.badgeText, "缺少本机授权");
  assert.equal(missingCred.title, ACCOUNT_A.profile.nickname);
  assert.equal(missingCred.primaryActionLabel, "重新扫码绑定");

  // Manual unbind with Keystore remove failure
  const unbindWarn = getQqAccountCardViewState({
    isQqBound: false,
    qqProfile: null,
    qqRecoveryStatus: "idle",
    qqRecoveryReason: "secret_remove_failed",
    qqRecoveryRetryable: false,
    qqNeedsReauth: false,
    qqManuallyUnbound: true,
  });
  assert.equal(unbindWarn.badgeText, "清理异常");
  assert.ok(unbindWarn.subtitle.includes("清理异常"));
});

test("R136c-3: QR generate/poll and manual verify evaluators distinguish failures, reject spoofed/unverified/timeout payloads, and never echo untrusted raw text or misreport risk_control", () => {
  // (a) QR generate: valid vs invalid image vs timeout vs untrusted loopback
  const validGen = evaluateQqQrGenerateResponse({
    data: { code: 200, data: { qrsig: "sig_abc", qrImg: "data:image/png;base64,iVBORw0KGgo=" } },
  });
  assert.equal(validGen.ok, true);
  assert.equal(validGen.status, "waiting");
  assert.ok(validGen.message.includes("手机 QQ"));

  const badImgGen = evaluateQqQrGenerateResponse({
    data: { code: 200, data: { qrsig: "sig_abc", qrImg: "<html>UNTRUSTED_HTML_LEAK</html>" }, message: "RAW_ECHO" },
  });
  assert.equal(badImgGen.ok, false);
  assert.equal(badImgGen.status, "error", "parse/image error must NOT be misreported as risk_control");
  assert.ok(!badImgGen.message.includes("RAW_ECHO"));
  assert.ok(!badImgGen.message.includes("UNTRUSTED_HTML_LEAK"));

  const timeoutGen = evaluateQqQrGenerateResponse(null, Object.assign(new Error("raw timeout https://leak.test"), { code: "ETIMEDOUT" }));
  assert.equal(timeoutGen.ok, false);
  assert.equal(timeoutGen.status, "error");
  assert.equal(timeoutGen.reason, "timeout");
  assert.ok(!timeoutGen.message.includes("leak.test"));

  const untrustedGen = evaluateQqQrGenerateResponse(null, Object.assign(new Error("untrusted"), { code: "ERR_UNTRUSTED_LOOPBACK_ENDPOINT" }));
  assert.equal(untrustedGen.ok, false);
  assert.equal(untrustedGen.reason, "untrusted_endpoint");

  // (b) QR poll: distinct states & strict Android verified=true gate
  assert.equal(evaluateQqQrPollResponse({ data: { status: "waiting" } }, null, { isAndroidNative: true }).stopPolling, false);
  assert.equal(evaluateQqQrPollResponse({ data: { status: "scanned" } }, null, { isAndroidNative: true }).stopPolling, false);

  const unsupported = evaluateQqQrPollResponse(
    { data: { status: "error", reason: "qr_unsupported_or_download_required", message: "RAW_UNTRUSTED" } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(unsupported.status, "error", "unsupported channel must NOT be misreported as risk_control");
  assert.equal(unsupported.reason, "qr_unsupported_or_download_required");
  assert.ok(!unsupported.message.includes("RAW_UNTRUSTED"));

  const parseFail = evaluateQqQrPollResponse(
    { data: { status: "error", reason: "unexpected_html", message: "<html>bad</html>" } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(parseFail.status, "error", "unexpected_html must NOT be misreported as risk_control");
  assert.ok(!parseFail.message.includes("<html>"));

  const secReject = evaluateQqQrPollResponse(
    { data: { status: "risk_control", reason: "security_rejected" } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(secReject.status, "risk_control");
  assert.equal(secReject.stopPolling, true);

  const cancelled = evaluateQqQrPollResponse(
    { data: { status: "rejected", reason: "user_cancelled" } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(cancelled.status, "rejected");

  const expired = evaluateQqQrPollResponse(
    { data: { status: "expired", reason: "qr_expired" } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(expired.status, "expired");

  // Spoofed Android confirmed WITHOUT verified=true or with UID mismatch -> rejected!
  const spoofedNoVerified = evaluateQqQrPollResponse(
    { data: { status: "confirmed", verified: false, cookie: ACCOUNT_A.cookie, profile: ACCOUNT_A.profile } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(spoofedNoVerified.confirmed, false);
  assert.equal(spoofedNoVerified.status, "error");
  assert.equal(spoofedNoVerified.reason, "unverified_confirm");

  const spoofedUidMismatch = evaluateQqQrPollResponse(
    { data: { status: "confirmed", verified: true, cookie: ACCOUNT_A.cookie, profile: ACCOUNT_B.profile } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(spoofedUidMismatch.confirmed, false);
  assert.equal(spoofedUidMismatch.status, "error");

  const validAndroidConfirm = evaluateQqQrPollResponse(
    { data: { status: "confirmed", verified: true, cookie: ACCOUNT_A.cookie, profile: ACCOUNT_A.profile } },
    null,
    { isAndroidNative: true }
  );
  assert.equal(validAndroidConfirm.confirmed, true);
  assert.equal(validAndroidConfirm.profile?.uid, ACCOUNT_A.profile.uid);

  // Non-Android (Web/iOS) confirmed preserves compatibility
  const webConfirm = evaluateQqQrPollResponse(
    { data: { status: "confirmed", cookie: ACCOUNT_A.cookie, profile: ACCOUNT_A.profile } },
    null,
    { isAndroidNative: false }
  );
  assert.equal(webConfirm.confirmed, true);

  // (c) Manual verify: Android requires code=200 + status='verified' + verified=true + UID match
  const spoofedManual = evaluateQqManualVerifyResponse(
    { data: { code: 200, status: "ok", verified: true, profile: ACCOUNT_A.profile, message: "RAW_MSG" } },
    null,
    { expectedUid: ACCOUNT_A.profile.uid, fallbackCookie: ACCOUNT_A.cookie, isAndroidNative: true }
  );
  assert.equal(spoofedManual.ok, false);
  assert.ok(!spoofedManual.message.includes("RAW_MSG"));

  const mismatchManual = evaluateQqManualVerifyResponse(
    { data: { code: 200, status: "verified", verified: true, profile: ACCOUNT_B.profile } },
    null,
    { expectedUid: ACCOUNT_A.profile.uid, fallbackCookie: ACCOUNT_A.cookie, isAndroidNative: true }
  );
  assert.equal(mismatchManual.ok, false);
  assert.equal(mismatchManual.reason, "identity_mismatch");

  const expiredManual = evaluateQqManualVerifyResponse(
    { data: { code: 401, authExpired: true, reason: "auth_expired" } },
    null,
    { expectedUid: ACCOUNT_A.profile.uid, fallbackCookie: ACCOUNT_A.cookie, isAndroidNative: true }
  );
  assert.equal(expiredManual.ok, false);
  assert.equal(expiredManual.expired, true);

  const timeoutManual = evaluateQqManualVerifyResponse(
    null,
    Object.assign(new Error("timeout leak SYNTH_QQ_COOKIE_"), { code: "ETIMEDOUT" }),
    { expectedUid: ACCOUNT_A.profile.uid, fallbackCookie: ACCOUNT_A.cookie, isAndroidNative: true }
  );
  assert.equal(timeoutManual.ok, false);
  assert.equal(timeoutManual.retryable, true);
  assert.equal(timeoutManual.reason, "timeout");
  assert.ok(!timeoutManual.message.includes("SYNTH_QQ_COOKIE_"));

  const validManual = evaluateQqManualVerifyResponse(
    { data: { code: 200, status: "verified", verified: true, profile: ACCOUNT_A.profile, cookie: ACCOUNT_A.cookie } },
    null,
    { expectedUid: ACCOUNT_A.profile.uid, fallbackCookie: ACCOUNT_A.cookie, isAndroidNative: true }
  );
  assert.equal(validManual.ok, true);
  assert.equal(validManual.profile?.uid, ACCOUNT_A.profile.uid);
});

test("R136c-4: generateQqQr and pollQqQr enforce androidLocalLoopbackOnly on Android while preserving non-Android & Bilibili behavior", async () => {
  const liveBridge = resetRecoveryHarness({ secrets: { qqmusic_auth_cookie: ACCOUNT_A.cookie } });
  const realPlatformBindMod = await import(
    `${pathToFileURL(path.join(rendererRoot, "api/platformBind.ts")).href}?r136b_direct=1`
  );

  // Trusted Android local loopback -> generateQqQr & pollQqQr dispatch strictly to 127.0.0.1 with token & maxRedirects=0
  await realPlatformBindMod.generateQqQr({ androidLocalLoopbackOnly: true });
  await realPlatformBindMod.pollQqQr("sig_test_1", { androidLocalLoopbackOnly: true });
  assert.equal(env.axiosDispatches.length, 2);
  for (const d of env.axiosDispatches) {
    assert.equal(d.baseURL, "http://127.0.0.1:30488");
    assert.equal(d.headers["X-Alger-Token"], TRUSTED_LOCAL_TOKEN);
    assert.equal(d.withCredentials, false);
    assert.equal(d.maxRedirects, 0);
    assert.equal(d.androidLocalLoopbackOnly, true);
  }

  // Flip Android config to external/custom -> both generateQqQr & pollQqQr reject with 0 outbound dispatches
  liveBridge.setServerConfig({ mode: "custom", customApiUrl: "https://evil.example.com" });
  await assert.rejects(
    () => realPlatformBindMod.generateQqQr({ androidLocalLoopbackOnly: true }),
    (err) => err?.code === "ERR_UNTRUSTED_LOOPBACK_ENDPOINT"
  );
  await assert.rejects(
    () => realPlatformBindMod.pollQqQr("sig_test_1", { androidLocalLoopbackOnly: true }),
    (err) => err?.code === "ERR_UNTRUSTED_LOOPBACK_ENDPOINT"
  );
  assert.equal(env.axiosDispatches.length, 2, "untrusted endpoint must block generateQqQr and pollQqQr");

  // Non-Android / Bilibili path (without androidLocalLoopbackOnly) still dispatches normally
  await realPlatformBindMod.generateBilibiliQr();
  await realPlatformBindMod.generateQqQr();
  assert.equal(env.axiosDispatches.length, 4);
});

// ==================== R138: PlatformBindModal Scan Guide & Action Guard Behavior Tests ====================
test("R138-1: QQ modal action states cover waiting, scanned, expired/rejected/error/loading, and preserve Bilibili behavior", () => {
  // (a) QQ waiting with valid QR -> shows Mobile QQ penguin-icon guide & QQ Music download warning, enables both actions
  const qqWaiting = getPlatformBindModalActionState({
    platform: "qq",
    show: true,
    qrStatus: "waiting",
    hasQrImage: true,
    savingQr: false,
  });
  assert.equal(qqWaiting.canSaveQr, true);
  assert.equal(qqWaiting.canOpenClientApp, true);
  assert.equal(qqWaiting.showQqScanGuide, true);
  assert.ok(qqWaiting.qqScanHeadline.includes("手机 QQ（企鹅图标）"));
  assert.ok(qqWaiting.qqScanWarning.includes("QQ 音乐内扫码可能打开下载页"));
  assert.ok(qqWaiting.qqSameDeviceSteps.includes("相册"));
  assert.equal(qqWaiting.openClientLabel, "打开手机 QQ");

  // (b) QQ scanned -> disables saving QR, keeps Open Mobile QQ available for confirmation, hides waiting guide
  const qqScanned = getPlatformBindModalActionState({
    platform: "qq",
    show: true,
    qrStatus: "scanned",
    hasQrImage: true,
    savingQr: false,
  });
  assert.equal(qqScanned.canSaveQr, false, "scanned QR must NOT be saveable");
  assert.equal(qqScanned.canOpenClientApp, true, "scanned state keeps Open Mobile QQ for confirmation");
  assert.equal(qqScanned.showQqScanGuide, false);

  // (c) QQ expired / rejected / risk_control / error / loading / confirmed -> blocks BOTH save and open
  for (const st of ["loading", "expired", "rejected", "risk_control", "error", "confirmed"]) {
    const blocked = getPlatformBindModalActionState({
      platform: "qq",
      show: true,
      qrStatus: st,
      hasQrImage: true,
      savingQr: false,
    });
    assert.equal(blocked.canSaveQr, false, `QQ ${st} must block saving QR`);
    assert.equal(blocked.canOpenClientApp, false, `QQ ${st} must block launching Mobile QQ`);
    assert.equal(blocked.showQqScanGuide, false, `QQ ${st} must hide waiting guide`);
  }

  // (d) QQ waiting without QR image -> blocks both
  const qqNoImg = getPlatformBindModalActionState({
    platform: "qq",
    show: true,
    qrStatus: "waiting",
    hasQrImage: false,
    savingQr: false,
  });
  assert.equal(qqNoImg.canSaveQr, false);
  assert.equal(qqNoImg.canOpenClientApp, false);

  // (e) Non-QQ (Bilibili) -> keeps original save/open behavior and never shows QQ scan guide
  const biliWaiting = getPlatformBindModalActionState({
    platform: "bilibili",
    show: true,
    qrStatus: "waiting",
    hasQrImage: true,
    savingQr: false,
  });
  assert.equal(biliWaiting.canSaveQr, true);
  assert.equal(biliWaiting.canOpenClientApp, true);
  assert.equal(biliWaiting.showQqScanGuide, false);
  assert.equal(biliWaiting.openClientLabel, "打开哔哩哔哩");

  const biliExpired = getPlatformBindModalActionState({
    platform: "bilibili",
    show: true,
    qrStatus: "expired",
    hasQrImage: true,
    savingQr: false,
  });
  assert.equal(biliExpired.canSaveQr, true, "Bilibili retains original save behavior");
  assert.equal(biliExpired.canOpenClientApp, true, "Bilibili retains original open-app behavior");
});

test("R138-2: click handlers enforce state guards and suppress stale async save toasts across refresh, close, platform switch, and status change", async () => {
  const launched = [];
  const state = {
    platform: "qq",
    show: true,
    qrStatus: "expired",
    qrImgUrl: "data:image/png;base64,OLD_QR",
    savingQr: false,
    sessionNonce: 1,
  };

  // (a) Direct click handler calls on expired QQ QR -> blocked with 0 side effects
  let saveCalls = 0;
  const toasts = [];
  const blockedSave = await executePlatformBindSaveQrAction({
    getSnapshot: () => ({ ...state }),
    setSaving: (v) => { state.savingQr = v; },
    saveQr: async () => {
      saveCalls += 1;
      return { ok: true, message: "已保存二维码到系统相册" };
    },
    onSuccess: (m) => toasts.push({ type: "success", m }),
    onError: (m) => toasts.push({ type: "error", m }),
  });
  assert.equal(blockedSave, "blocked");
  assert.equal(saveCalls, 0);
  assert.equal(toasts.length, 0);

  const blockedOpen = executePlatformBindOpenClientAction({
    getSnapshot: () => ({ ...state }),
    launchScheme: (u) => launched.push(u),
  });
  assert.equal(blockedOpen, false);
  assert.equal(launched.length, 0);

  // (b) Scanned QQ state -> save blocked, open Mobile QQ allowed
  state.qrStatus = "scanned";
  assert.equal(
    executePlatformBindOpenClientAction({
      getSnapshot: () => ({ ...state }),
      launchScheme: (u) => launched.push(u),
    }),
    true
  );
  assert.deepEqual(launched, ["mqqapi://"]);

  // (c) Valid waiting QQ save succeeds and shows toast when state remains unchanged
  state.qrStatus = "waiting";
  state.qrImgUrl = "data:image/png;base64,QR_1";
  const okSave = await executePlatformBindSaveQrAction({
    getSnapshot: () => ({ ...state }),
    setSaving: (v) => { state.savingQr = v; },
    saveQr: async (prefix, url) => {
      saveCalls += 1;
      assert.equal(prefix, "qqmusic-bind-qr");
      assert.equal(url, "data:image/png;base64,QR_1");
      return { ok: true, message: "已保存二维码到系统相册" };
    },
    onSuccess: (m) => toasts.push({ type: "success", m }),
    onError: (m) => toasts.push({ type: "error", m }),
  });
  assert.equal(okSave, "success");
  assert.equal(state.savingQr, false);
  assert.equal(toasts.length, 1);

  // (d) Async save transitions (expired, scanned, refreshed nonce, modal closed, platform switched) suppress stale toasts
  const staleTransitions = [
    { label: "status_expired", mutate: () => { state.qrStatus = "expired"; } },
    { label: "status_scanned", mutate: () => { state.qrStatus = "scanned"; } },
    { label: "qr_refreshed", mutate: () => { state.sessionNonce += 1; state.qrImgUrl = "data:image/png;base64,QR_NEW"; } },
    { label: "modal_closed", mutate: () => { state.show = false; } },
    { label: "platform_switched", mutate: () => { state.platform = "bilibili"; } },
  ];
  for (const tc of staleTransitions) {
    state.platform = "qq";
    state.show = true;
    state.qrStatus = "waiting";
    state.qrImgUrl = `data:image/png;base64,QR_${tc.label}`;
    state.savingQr = false;
    state.sessionNonce += 1;
    toasts.length = 0;

    const d = createDeferred();
    const p = executePlatformBindSaveQrAction({
      getSnapshot: () => ({ ...state }),
      setSaving: (v) => { state.savingQr = v; },
      saveQr: () => d.promise,
      onSuccess: (m) => toasts.push({ type: "success", m }),
      onError: (m) => toasts.push({ type: "error", m }),
    });
    assert.equal(state.savingQr, true, `${tc.label}: savingQr should be true in-flight`);
    tc.mutate();
    d.resolve({ ok: true, message: "已保存二维码到系统相册" });
    const res = await p;
    assert.equal(res, "stale", `${tc.label}: stale async save must be suppressed`);
    assert.equal(toasts.length, 0, `${tc.label}: must NOT pop stale success toast`);
    assert.equal(state.savingQr, false, `${tc.label}: savingQr must reset cleanly`);
  }

  // (e) Direct guard check for Bilibili (valid while open, stale when closed)
  assert.equal(
    shouldShowQrSaveResultToast({
      startedPlatform: "bilibili",
      currentPlatform: "bilibili",
      show: true,
      startedNonce: 5,
      currentNonce: 5,
      startedQrImg: "data:image/png;base64,BILI",
      currentQrImg: "data:image/png;base64,BILI",
      currentQrStatus: "waiting",
    }),
    true
  );
  assert.equal(
    shouldShowQrSaveResultToast({
      startedPlatform: "bilibili",
      currentPlatform: "bilibili",
      show: false,
      startedNonce: 5,
      currentNonce: 5,
      startedQrImg: "data:image/png;base64,BILI",
      currentQrImg: "data:image/png;base64,BILI",
      currentQrStatus: "waiting",
    }),
    false
  );
});

// ==================== R139b: Poll/Callback/Verify Stage, UpstreamStatus & Same-QR Retry Tests ====================
test("R139b-1: stage allowlist and upstreamStatus 300..599 validation differentiate poll/callback/verify without echoing raw text or faking local 502", () => {
  // Allowlist & integer bounds
  assert.equal(parseSafeQqPollStage("poll"), "poll");
  assert.equal(parseSafeQqPollStage("callback"), "callback");
  assert.equal(parseSafeQqPollStage("verify"), "verify");
  assert.equal(parseSafeQqPollStage("evil_stage"), undefined);
  assert.equal(parseSafeQqPollStage(123), undefined);

  assert.equal(parseSafeUpstreamHttpStatus(403), 403);
  assert.equal(parseSafeUpstreamHttpStatus(503), 503);
  assert.equal(parseSafeUpstreamHttpStatus(300), 300);
  assert.equal(parseSafeUpstreamHttpStatus(599), 599);
  assert.equal(parseSafeUpstreamHttpStatus(200), undefined);
  assert.equal(parseSafeUpstreamHttpStatus(600), undefined);
  assert.equal(parseSafeUpstreamHttpStatus(403.5), undefined);
  assert.equal(parseSafeUpstreamHttpStatus("403"), undefined);

  // (a) stage=verify + HTTP 403 -> explicitly states Mobile QQ confirmed + HTTP 403, no auto-retry, no raw echo
  const verify403 = evaluateQqQrPollResponse(
    {
      data: {
        code: 200,
        status: "error",
        stage: "verify",
        upstreamStatus: 403,
        reason: "http_error",
        retryable: true,
        verified: false,
        message: "RAW_SECRET_LEAK_https://c.y.qq.com/secret",
      },
    },
    null,
    { isAndroidNative: true }
  );
  assert.equal(verify403.status, "error");
  assert.equal(verify403.stage, "verify");
  assert.equal(verify403.upstreamStatus, 403);
  assert.equal(verify403.autoRetrySameQr, false);
  assert.ok(verify403.message.includes("手机 QQ 已确认"));
  assert.ok(verify403.message.includes("HTTP 403"));
  assert.ok(!verify403.message.includes("RAW_SECRET_LEAK"));
  assert.ok(!verify403.message.includes("c.y.qq.com"));

  // (b) stage=callback + HTTP 403 -> identifies 授权回调 (must NOT claim 已确认), no auto-retry
  const cb403 = evaluateQqQrPollResponse(
    {
      data: {
        code: 200,
        status: "error",
        stage: "callback",
        upstreamStatus: 403,
        reason: "http_error",
        retryable: false,
        verified: false,
        message: "RAW_CB_TICKET",
      },
    },
    null,
    { isAndroidNative: true }
  );
  assert.equal(cb403.stage, "callback");
  assert.equal(cb403.upstreamStatus, 403);
  assert.equal(cb403.autoRetrySameQr, false);
  assert.ok(cb403.message.includes("授权回调"));
  assert.ok(cb403.message.includes("HTTP 403"));
  assert.ok(!cb403.message.includes("手机 QQ 已确认"));
  assert.ok(!cb403.message.includes("RAW_CB_TICKET"));

  // (c) stage=poll + HTTP 403 -> identifies 扫码状态查询 (NOT 已确认), NO auto-retry on 403
  const poll403 = evaluateQqQrPollResponse(
    {
      data: {
        code: 200,
        status: "error",
        stage: "poll",
        upstreamStatus: 403,
        reason: "http_error",
        retryable: true,
        verified: false,
      },
    },
    null,
    { isAndroidNative: true }
  );
  assert.equal(poll403.stage, "poll");
  assert.equal(poll403.upstreamStatus, 403);
  assert.equal(poll403.autoRetrySameQr, false);
  assert.ok(poll403.message.includes("扫码状态查询"));
  assert.ok(poll403.message.includes("HTTP 403"));
  assert.ok(!poll403.message.includes("手机 QQ 已确认"));

  // (d) Local gateway code=502 without upstreamStatus must NOT show fake "HTTP 502"
  const local502NoUpstream = evaluateQqQrPollResponse(
    {
      data: {
        code: 502,
        status: "error",
        stage: "verify",
        reason: "unverified_identity",
        retryable: true,
        verified: false,
      },
    },
    null,
    { isAndroidNative: true }
  );
  assert.equal(local502NoUpstream.upstreamStatus, undefined);
  assert.ok(!local502NoUpstream.message.includes("502"));

  // (e) risk_control retains status=risk_control and never auto-retries
  const risk403 = evaluateQqQrPollResponse(
    {
      data: {
        code: 200,
        status: "risk_control",
        stage: "poll",
        upstreamStatus: 403,
        reason: "security_rejected",
        retryable: false,
        verified: false,
      },
    },
    null,
    { isAndroidNative: true }
  );
  assert.equal(risk403.status, "risk_control");
  assert.equal(risk403.autoRetrySameQr, false);
  assert.ok(risk403.message.includes("HTTP 403"));
});

test("R139b-2: Android stage=poll transient faults auto-retry same QR up to 2 times and recover cleanly; callback/verify/unknown/401/403/404/429/non-Android never auto-retry", () => {
  // (a) Eligible Android stage=poll transient faults: network_error, timeout, 408, 503
  for (const payload of [
    { status: "error", stage: "poll", reason: "network_error", retryable: true },
    { status: "error", stage: "poll", reason: "timeout", retryable: true },
    { status: "error", stage: "poll", reason: "http_error", upstreamStatus: 408, retryable: true },
    { status: "error", stage: "poll", reason: "service_unavailable", upstreamStatus: 503, retryable: true },
  ]) {
    const out = evaluateQqQrPollResponse({ data: { code: 200, ...payload } }, null, { isAndroidNative: true });
    assert.equal(out.autoRetrySameQr, true, `expected auto-retry for ${JSON.stringify(payload)}`);

    // Attempt 1 -> retry_same_qr (count 1)
    const t1 = resolveQqQrPollTransition({
      outcome: out,
      isAndroidNative: true,
      currentTransientRetries: 0,
      previousStatus: "waiting",
    });
    assert.equal(t1.action, "retry_same_qr");
    assert.equal(t1.nextTransientRetries, 1);
    assert.equal(t1.delayMs, QQ_POLL_TRANSIENT_RETRY_DELAY_MS);
    assert.equal(t1.nextStatus, "waiting");
    assert.equal(t1.retryingSameQr, true);

    // Attempt 2 -> retry_same_qr (count 2)
    const t2 = resolveQqQrPollTransition({
      outcome: out,
      isAndroidNative: true,
      currentTransientRetries: t1.nextTransientRetries,
      previousStatus: "waiting",
    });
    assert.equal(t2.action, "retry_same_qr");
    assert.equal(t2.nextTransientRetries, QQ_POLL_TRANSIENT_MAX_RETRIES);

    // Attempt 3 (cap reached) -> stops at terminal error
    const t3 = resolveQqQrPollTransition({
      outcome: out,
      isAndroidNative: true,
      currentTransientRetries: t2.nextTransientRetries,
      previousStatus: "waiting",
    });
    assert.equal(t3.action, "stop");
    assert.equal(t3.nextStatus, "error");
    assert.equal(t3.retryingSameQr, false);
  }

  // (b) Recovery back to normal waiting resets transient retry counter to 0
  const waitOut = evaluateQqQrPollResponse({ data: { code: 200, status: "waiting" } }, null, { isAndroidNative: true });
  const recoveredWait = resolveQqQrPollTransition({
    outcome: waitOut,
    isAndroidNative: true,
    currentTransientRetries: 2,
    previousStatus: "waiting",
  });
  assert.equal(recoveredWait.action, "continue");
  assert.equal(recoveredWait.nextTransientRetries, 0);
  assert.equal(recoveredWait.delayMs, QQ_POLL_NORMAL_INTERVAL_MS);
  assert.equal(recoveredWait.retryingSameQr, false);

  // (c) Forbidden auto-retry cases: callback, verify, missing stage, 401/403/404/429, expired/rejected/risk_control, non-Android, transport error
  const forbiddenCases = [
    { data: { code: 200, status: "error", stage: "callback", reason: "service_unavailable", upstreamStatus: 503, retryable: true } },
    { data: { code: 200, status: "error", stage: "verify", reason: "service_unavailable", upstreamStatus: 503, retryable: true } },
    { data: { code: 200, status: "error", reason: "network_error", retryable: true } }, // missing stage
    { data: { code: 200, status: "error", stage: "poll", reason: "http_error", upstreamStatus: 401, retryable: true } },
    { data: { code: 200, status: "error", stage: "poll", reason: "http_error", upstreamStatus: 403, retryable: true } },
    { data: { code: 200, status: "error", stage: "poll", reason: "http_error", upstreamStatus: 404, retryable: true } },
    { data: { code: 200, status: "error", stage: "poll", reason: "rate_limited", upstreamStatus: 429, retryable: true } },
    { data: { code: 200, status: "expired", reason: "qr_expired" } },
    { data: { code: 200, status: "rejected", reason: "user_cancelled" } },
    { data: { code: 200, status: "risk_control", stage: "poll", reason: "security_rejected" } },
    { data: { code: 200, status: "error", stage: "poll", reason: "identity_mismatch", retryable: true } },
  ];
  for (const fc of forbiddenCases) {
    const out = evaluateQqQrPollResponse(fc, null, { isAndroidNative: true });
    assert.equal(shouldAutoRetrySameQqQrPoll(out, { isAndroidNative: true }), false, `must NOT auto-retry ${JSON.stringify(fc.data)}`);
    const tr = resolveQqQrPollTransition({
      outcome: out,
      isAndroidNative: true,
      currentTransientRetries: 0,
      previousStatus: "waiting",
    });
    assert.equal(tr.action, "stop");
  }

  // Non-Android must NOT auto-retry even on stage=poll network_error
  const nonAndroidOut = evaluateQqQrPollResponse(
    { data: { code: 200, status: "error", stage: "poll", reason: "network_error", retryable: true } },
    null,
    { isAndroidNative: false }
  );
  assert.equal(nonAndroidOut.autoRetrySameQr, false);

  // Raw Axios transport exception (no structured stage=poll) must NOT auto-retry (could occur after callback)
  const rawErrOut = evaluateQqQrPollResponse(null, Object.assign(new Error("socket hang up"), { code: "ERR_NETWORK" }), {
    isAndroidNative: true,
  });
  assert.equal(rawErrOut.stage, undefined);
  assert.equal(shouldAutoRetrySameQqQrPoll(rawErrOut, { isAndroidNative: true }), false);
});

// ==================== R140b: Hide Unconfirmed Android QQ QR Until First Waiting & Stop Cleanly on Poll 403 ====================
test("R140b-1: Android QQ QR stays hidden before first explicit waiting (including during retry_same_qr) and releases only after waiting; Bilibili stays unchanged", async () => {
  // (a) Before first waiting on Android (qrChannelReady=false) -> QR hidden, guide hidden, save/open blocked
  const preWaiting = getPlatformBindModalActionState({
    platform: "qq",
    show: true,
    qrStatus: "waiting",
    hasQrImage: true,
    savingQr: false,
    qrChannelReady: false,
  });
  assert.equal(preWaiting.showQrImage, false, "must NOT show QR before first waiting");
  assert.equal(preWaiting.showChannelChecking, true);
  assert.equal(preWaiting.canSaveQr, false);
  assert.equal(preWaiting.canOpenClientApp, false);
  assert.equal(preWaiting.showQqScanGuide, false);

  // Direct handler calls before channel ready must be blocked
  const saveBlocked = await executePlatformBindSaveQrAction({
    getSnapshot: () => ({
      platform: "qq",
      show: true,
      qrStatus: "waiting",
      qrImgUrl: "data:image/png;base64,UNVERIFIED_QR",
      savingQr: false,
      sessionNonce: 1,
      qrChannelReady: false,
    }),
    setSaving: () => {},
    saveQr: async () => {
      throw new Error("saveQr must NOT be called before channel ready");
    },
    onSuccess: () => {},
    onError: () => {},
  });
  assert.equal(saveBlocked, "blocked");
  assert.equal(
    executePlatformBindOpenClientAction({
      getSnapshot: () => ({
        platform: "qq",
        show: true,
        qrStatus: "waiting",
        qrImgUrl: "data:image/png;base64,UNVERIFIED_QR",
        savingQr: false,
        qrChannelReady: false,
      }),
      launchScheme: () => {
        throw new Error("launchScheme must NOT be called before channel ready");
      },
    }),
    false
  );

  // (b) Transient stage=poll retry_same_qr before first waiting MUST NOT release QR (channelReady stays false!)
  const transient503 = evaluateQqQrPollResponse(
    { data: { code: 200, status: "error", stage: "poll", upstreamStatus: 503, reason: "service_unavailable", retryable: true } },
    null,
    { isAndroidNative: true }
  );
  const retryPreWaiting = resolveQqQrPollTransition({
    outcome: transient503,
    isAndroidNative: true,
    currentTransientRetries: 0,
    previousStatus: "waiting",
    currentChannelReady: false,
  });
  assert.equal(retryPreWaiting.action, "retry_same_qr");
  assert.equal(retryPreWaiting.channelReady, false, "retry_same_qr must NOT release QR before first waiting");
  assert.equal(retryPreWaiting.nextMessage, "正在检查 QQ 扫码通道…");

  // (c) Explicit waiting -> releases QR (channelReady=true)
  const firstWaiting = evaluateQqQrPollResponse(
    { data: { code: 200, status: "waiting", ptCode: "66" } },
    null,
    { isAndroidNative: true }
  );
  const trReady = resolveQqQrPollTransition({
    outcome: firstWaiting,
    isAndroidNative: true,
    currentTransientRetries: 1,
    previousStatus: "waiting",
    currentChannelReady: false,
  });
  assert.equal(trReady.action, "continue");
  assert.equal(trReady.channelReady, true);
  assert.equal(trReady.nextTransientRetries, 0);

  const afterWaiting = getPlatformBindModalActionState({
    platform: "qq",
    show: true,
    qrStatus: "waiting",
    hasQrImage: true,
    savingQr: false,
    qrChannelReady: trReady.channelReady,
  });
  assert.equal(afterWaiting.showQrImage, true);
  assert.equal(afterWaiting.showChannelChecking, false);
  assert.equal(afterWaiting.canSaveQr, true);
  assert.equal(afterWaiting.canOpenClientApp, true);
  assert.equal(afterWaiting.showQqScanGuide, true);

  // (d) Refresh / nonce reset prevents stale save toast even if qrChannelReady drops back to false
  assert.equal(
    shouldShowQrSaveResultToast({
      startedPlatform: "qq",
      currentPlatform: "qq",
      show: true,
      startedNonce: 1,
      currentNonce: 2,
      startedQrImg: "data:image/png;base64,OLD",
      currentQrImg: "data:image/png;base64,NEW",
      currentQrStatus: "waiting",
      currentQrChannelReady: false,
    }),
    false
  );

  // (e) Bilibili remains unchanged (shows QR immediately even if qrChannelReady is omitted/false)
  const biliState = getPlatformBindModalActionState({
    platform: "bilibili",
    show: true,
    qrStatus: "waiting",
    hasQrImage: true,
    savingQr: false,
    qrChannelReady: false,
  });
  assert.equal(biliState.showQrImage, true);
  assert.equal(biliState.showChannelChecking, false);
  assert.equal(biliState.canSaveQr, true);
  assert.equal(biliState.canOpenClientApp, true);
  assert.equal(biliState.hideHelperButtons, false);
});

test("R140b-2: Android stage=poll HTTP 403 is non-retryable, stops cleanly without inducing re-scan, hides useless actions, and preserves risk_control", () => {
  const poll403 = evaluateQqQrPollResponse(
    {
      data: {
        code: 200,
        status: "error",
        stage: "poll",
        upstreamStatus: 403,
        reason: "http_error",
        retryable: false,
        verified: false,
      },
    },
    null,
    { isAndroidNative: true }
  );
  assert.equal(poll403.status, "error");
  assert.equal(poll403.stage, "poll");
  assert.equal(poll403.upstreamStatus, 403);
  assert.equal(poll403.retryable, false, "stage=poll HTTP 403 must be non-retryable");
  assert.equal(poll403.autoRetrySameQr, false);
  assert.equal(poll403.pollRejected403, true);
  assert.equal(poll403.confirmed, false);
  assert.equal(poll403.message, "QQ 拒绝了扫码状态查询（HTTP 403），本次无法绑定，无需重复扫码。");
  assert.equal(poll403.secondaryHint, "公开歌单可在「我的 → 导入歌单」粘贴分享链接");

  const tr403 = resolveQqQrPollTransition({
    outcome: poll403,
    isAndroidNative: true,
    currentTransientRetries: 0,
    previousStatus: "waiting",
    currentChannelReady: false,
  });
  assert.equal(tr403.action, "stop");
  assert.equal(tr403.channelReady, false);
  assert.equal(tr403.pollRejected403, true);
  assert.equal(tr403.nextSecondaryHint, "公开歌单可在「我的 → 导入歌单」粘贴分享链接");

  const ui403 = getPlatformBindModalActionState({
    platform: "qq",
    show: true,
    qrStatus: tr403.nextStatus,
    hasQrImage: true,
    savingQr: false,
    qrChannelReady: tr403.channelReady,
    pollRejected403: tr403.pollRejected403,
  });
  assert.equal(ui403.showQrImage, false);
  assert.equal(ui403.canSaveQr, false);
  assert.equal(ui403.canOpenClientApp, false);
  assert.equal(ui403.hideHelperButtons, true, "must hide useless save/open/refresh buttons on poll 403");
  assert.equal(ui403.showRefreshInTerminal, false, "must NOT induce immediate re-scan on poll 403");

  // Explicit risk_control branch remains preserved
  const risk = evaluateQqQrPollResponse(
    {
      data: {
        code: 200,
        status: "risk_control",
        stage: "poll",
        upstreamStatus: 403,
        reason: "security_rejected",
        retryable: false,
        verified: false,
      },
    },
    null,
    { isAndroidNative: true }
  );
  assert.equal(risk.status, "risk_control");
  assert.equal(risk.reason, "security_rejected");
  assert.equal(risk.retryable, false);
  assert.equal(risk.autoRetrySameQr, false);
});

// ==================== Android Isolated Official WebView QQ Login ====================
test("Android isolated QQ WebView login gating, strict identity/cookie validation, redaction, and WebView isolation invariants", () => {
  // (a) Gating: ONLY enabled for QQ on Android native when capability is present
  assert.equal(
    shouldUseAndroidQqWebLogin({ platform: "qq", isAndroidNative: true, supportsNativeQqWebLogin: true }),
    true
  );
  assert.equal(
    shouldUseAndroidQqWebLogin({ platform: "bilibili", isAndroidNative: true, supportsNativeQqWebLogin: true }),
    false
  );
  assert.equal(
    shouldUseAndroidQqWebLogin({ platform: "qq", isAndroidNative: false, supportsNativeQqWebLogin: true }),
    false
  );
  assert.equal(
    shouldUseAndroidQqWebLogin({ platform: "qq", isAndroidNative: true, supportsNativeQqWebLogin: false }),
    false
  );

  // (b) Verified result with consistent UID and valid whitelisted cookie passes
  const okRes = evaluateQqWebLoginResult({
    status: "verified",
    profile: { uid: "12345678", nickname: "测试用户", avatar: "https://q.qlogo.cn/g?b=qq&nk=12345678" },
    cookie: "uin=o012345678; qm_keyst=Q_H_L_validToken999; MUSIC_U=must_be_dropped",
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.cancelled, false);
  assert.equal(okRes.profile?.uid, "12345678");
  assert.equal(okRes.profile?.nickname, "测试用户");
  assert.ok(okRes.cookie?.includes("qm_keyst=Q_H_L_validToken999"));
  assert.ok(!okRes.cookie?.includes("MUSIC_U"));

  // (c) UID mismatch rejected cleanly
  const mismatch = evaluateQqWebLoginResult({
    status: "verified",
    profile: { uid: "99999999", nickname: "Wrong" },
    cookie: "uin=o012345678; qm_keyst=Q_H_L_validToken999",
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, "identity_mismatch");

  // (d) Missing auth cookie rejected cleanly
  const noAuth = evaluateQqWebLoginResult({
    status: "verified",
    profile: { uid: "12345678", nickname: "NoAuth" },
    cookie: "uin=o012345678",
  });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.reason, "invalid_cookie");

  // (e) Cancelled returns non-error cancelled state
  const cancelled = evaluateQqWebLoginResult({ status: "cancelled" });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);

  // (f) Error message containing sensitive cookie/token substrings is redacted
  const leakedErr = evaluateQqWebLoginResult({
    status: "error",
    message: "Failed with qm_keyst=SECRET_TOKEN_XYZ",
  });
  assert.equal(leakedErr.ok, false);
  assert.ok(!leakedErr.message.includes("SECRET_TOKEN_XYZ"));
  assert.ok(!leakedErr.message.includes("qm_keyst"));

  // (g) Static isolation invariants on QqWebLoginActivity.kt and AndroidManifest.xml
  const webLoginKt = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/kotlin/com/xiaopang/naiwamusic/auth/QqWebLoginActivity.kt"),
    "utf-8"
  );
  assert.doesNotMatch(webLoginKt, /addJavascriptInterface\s*\(/, "QqWebLoginActivity must NEVER inject any JS interface");
  assert.doesNotMatch(webLoginKt, /removeAllCookies\s*\(/, "QqWebLoginActivity must NEVER wipe non-QQ cookies globally");
  assert.match(webLoginKt, /allowFileAccess\s*=\s*false/);
  assert.match(webLoginKt, /allowContentAccess\s*=\s*false/);
  assert.match(webLoginKt, /MIXED_CONTENT_NEVER_ALLOW/);

  const manifestXml = fs.readFileSync(
    path.join(repoRoot, "android/app/src/main/AndroidManifest.xml"),
    "utf-8"
  );
  assert.match(
    manifestXml,
    /android:name="\.auth\.QqWebLoginActivity"[\s\S]{0,120}android:exported="false"/,
    "QqWebLoginActivity must be non-exported"
  );
});
