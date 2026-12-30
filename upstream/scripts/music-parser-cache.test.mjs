import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const dbStore = new Map();

const stubModule = (source) => `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;

globalThis.__musicParserTestDb = {
  async saveData(_store, value) {
    dbStore.set(String(value.id), value);
  },
  async getData(_store, key) {
    return dbStore.get(String(key)) ?? null;
  },
  async deleteData(_store, key) {
    dbStore.delete(String(key));
  }
};

const musicDbStub = stubModule(`
  export const musicDB = {
    saveData: (...args) => globalThis.__musicParserTestDb.saveData(...args),
    getData: (...args) => globalThis.__musicParserTestDb.getData(...args),
    deleteData: (...args) => globalThis.__musicParserTestDb.deleteData(...args)
  };
`);

const noopStub = stubModule(`
  export default {};
  export const fetchAndroidExhaustedPyncmdPrefetch = async () => null;
  export const PLAYBACK_MAX_CONCURRENT_SOURCES = 2;
  export const PLAYBACK_PROBE_TIMEOUT_MS = 1800;
  export const VERIFIED_PLAYBACK_URL_TTL_MS = 240000;
  export const playbackSourceCoordinator = {};
  export const SongSourceConfigManager = { getConfig: () => null };
  export const useSettingsStore = () => ({ setData: {} });
  export const usePlatformAccountsStore = () => ({});
  export const isRestrictedAudioPreview = () => false;
  export const decodeExternalTrackId = () => null;
  export const extractTrackDurationMs = () => 0;
  export const extractVerifiedQqMidFromTrack = () => null;
  export const formatTrackArtistsForSearch = () => '';
  export const isExternalSong = () => false;
  export const isNative = false;
  export const parseFromGDMusic = async () => null;
  export class LxMusicStrategy {}
  export const parseFromCustomApi = async () => null;
  export const resolveQqBoundUnblockUrl = async () => null;
`);

const lodashStub = stubModule(`
  export const cloneDeep = (v) => structuredClone(v);
`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'lodash') {
      return { url: lodashStub, shortCircuit: true };
    }
    if (specifier === '@/hooks/musicDB') {
      return { url: musicDbStub, shortCircuit: true };
    }
    if (
      specifier.startsWith('@/') ||
      (context.parentURL?.endsWith('/api/musicParser.ts') && specifier.startsWith('./'))
    ) {
      return { url: noopStub, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
});

const { CacheManager } = await import('../src/renderer/api/musicParser.ts');

test('W4: CacheManager.getCachedMusicUrl does not mutate caller musicSources priority order', async () => {
  dbStore.clear();
  const cachedOrder = ['pyncmd', 'gdmusic', 'kuwo'];
  await CacheManager.setCachedMusicUrl(
    1001,
    { data: { code: 200, message: 'ok', data: { url: 'https://cdn.example.invalid/song.mp3' } } },
    cachedOrder
  );

  // Cache hit with different order (B -> A): must hit cache AND leave both arrays in original order.
  const userPriorityHit = ['kuwo', 'pyncmd', 'gdmusic'];
  const hit = await CacheManager.getCachedMusicUrl(1001, userPriorityHit);
  assert.equal(hit?.data?.data?.url, 'https://cdn.example.invalid/song.mp3');
  assert.deepEqual(userPriorityHit, ['kuwo', 'pyncmd', 'gdmusic']);
  assert.deepEqual(dbStore.get('1001')?.musicSources, ['pyncmd', 'gdmusic', 'kuwo']);

  // Cache miss when source set changed: must invalidate cache AND still preserve caller array order.
  const userPriorityMiss = ['migu', 'kuwo'];
  const miss = await CacheManager.getCachedMusicUrl(1001, userPriorityMiss);
  assert.equal(miss, null);
  assert.deepEqual(userPriorityMiss, ['migu', 'kuwo']);
  assert.equal(dbStore.has('1001'), false);
});
