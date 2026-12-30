import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// The renderer uses extensionless TypeScript imports under Vite.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './core' && context.parentURL?.endsWith('/bridge/nativeHowl.ts')) {
      return nextResolve('./core.ts', context);
    }
    return nextResolve(specifier, context);
  }
});

const audioLoads = [];
const pendingCancels = [];
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window = {
  AlgerAndroid: {
    audioLoad(payloadJson) {
      audioLoads.push(JSON.parse(payloadJson));
    },
    audioCancelPendingLoad(instanceId, songId) {
      pendingCancels.push({ instanceId, songId });
    },
    audioStop() {},
    audioSeek() {},
    audioPause() {},
    audioPlay() {}
  }
};

const { NativeHowl, shouldConfirmNativeStartup } = await import(
  '../src/renderer/utils/bridge/nativeHowl.ts'
);
const { PlaybackSourceCoordinator } = await import(
  '../src/renderer/services/playbackSourceCoordinator.ts'
);

test('shouldConfirmNativeStartup enables only coordinator Android remote HTTP(S) autoplay from 0', () => {
  const base = {
    url: 'https://synthetic-cdn.invalid/song.mp3',
    track: { id: '1001', name: 'SynthSong' },
    autoplay: true,
    seekTime: 0,
    hasSourceSignal: true
  };

  assert.equal(shouldConfirmNativeStartup(base), true);
  assert.equal(shouldConfirmNativeStartup({ ...base, url: 'http://synthetic-cdn.invalid/song.mp3' }), true);

  // Out-of-scope environments & modes stay unchanged
  const bridge = window.AlgerAndroid;
  try {
    window.__ALGER_PLATFORM__ = 'ios';
    assert.equal(shouldConfirmNativeStartup(base), false);
    delete window.__ALGER_PLATFORM__;
    delete window.AlgerAndroid;
    assert.equal(shouldConfirmNativeStartup(base), false);
  } finally {
    delete window.__ALGER_PLATFORM__;
    window.AlgerAndroid = bridge;
  }
  assert.equal(shouldConfirmNativeStartup({ ...base, hasSourceSignal: false }), false);
  assert.equal(shouldConfirmNativeStartup({ ...base, autoplay: false }), false);
  assert.equal(shouldConfirmNativeStartup({ ...base, attachOnly: true }), false);
  assert.equal(shouldConfirmNativeStartup({ ...base, seekTime: 12 }), false);
  assert.equal(shouldConfirmNativeStartup({ ...base, track: { ...base.track, isPodcast: true } }), false);
  assert.equal(
    shouldConfirmNativeStartup({ ...base, track: { ...base.track, manualSourceNoCache: true } }),
    false
  );
  assert.equal(
    shouldConfirmNativeStartup({ ...base, track: { ...base.track, isDownloadedTrack: true } }),
    false
  );

  for (const excludedUrl of [
    'local://downloads/song.mp3',
    'file:///storage/emulated/0/Music/song.mp3',
    'content://media/external/audio/media/9',
    'http://127.0.0.1:30488/selfhosted/stream?item=1',
    'http://localhost:30488/audio.mp3',
    'http://[::1]:30488/audio.mp3',
    'https://cache-hit.naiwamusic.invalid/song/1001'
  ]) {
    assert.equal(
      shouldConfirmNativeStartup({ ...base, url: excludedUrl }),
      false,
      `expected excluded URL: ${excludedUrl}`
    );
  }
});

test('NativeHowl includes confirmStartup in audioLoad payload only when explicitly enabled', () => {
  audioLoads.length = 0;

  const gated = new NativeHowl({
    src: ['https://synthetic-cdn.invalid/gated.mp3'],
    track: { id: '2001', name: 'Gated' },
    autoplay: true,
    deferLoad: true,
    coordinatedStartup: true
  });
  gated.activateAndLoad(true);
  assert.equal(audioLoads.at(-1).confirmStartup, true);

  const plain = new NativeHowl({
    src: ['https://synthetic-cdn.invalid/plain.mp3'],
    track: { id: '2002', name: 'Plain' },
    autoplay: true,
    deferLoad: true,
    coordinatedStartup: false
  });
  plain.activateAndLoad(true);
  assert.equal('confirmStartup' in audioLoads.at(-1), false);
});

test('85ms gated failure rejects startup load under coordinator ownership and promotes standby without poisoning cache', async () => {
  audioLoads.length = 0;
  let virtualNow = 10_000;
  const coordinator = new PlaybackSourceCoordinator(() => virtualNow);
  const url1 = 'https://synthetic-cdn-a.invalid/fail-85ms.mp3';
  const url2 = 'https://synthetic-cdn-b.invalid/ok-200ms.mp3';
  const track = { id: '3001', name: 'FallbackTrack', dt: 240_000 };
  const events = [];
  let ownsAt85msError = null;
  let standbyAborted = false;
  let currentSound;

  const result = await coordinator.playWithVerificationAndFallback({
    cacheKey: 'synth:3001:higher',
    expectedDurationMs: 240_000,
    budgetMs: 8000,
    startupWindowMs: 10_000,
    officialProvider: null,
    fallbackProviders: [
      {
        key: 'pyncmd',
        resolve: async () => ({ url: url1, source: 'pyncmd', time: 240_000, size: 4_000_000 })
      },
      {
        key: 'gdmusic',
        resolve: async ({ signal }) =>
          await new Promise((resolve) => {
            const timer = setTimeout(() => {
              resolve({ url: url2, source: 'gdmusic', time: 240_000, size: 4_000_000 });
            }, 30);
            signal.addEventListener('abort', () => {
              standbyAborted = true;
              clearTimeout(timer);
              resolve(null);
            });
          })
      }
    ],
    probeUrl: async () => true,
    getPlayerPositionSec: () => Number(currentSound?.seek() ?? 0),
    startPlayer: async (candidate, seekTime, signal) => {
      await new Promise((resolve, reject) => {
        const howl = new NativeHowl({
          src: [candidate.url],
          track,
          autoplay: true,
          deferLoad: true,
          seekTime,
          coordinatedStartup: Boolean(signal)
        });
        howl.on('load', () => events.push({ url: candidate.url, type: 'load' }));
        howl.on('play', () => events.push({ url: candidate.url, type: 'play' }));
        howl.once('load', () => resolve());
        howl.once('loaderror', (_id, err) => {
          events.push({ url: candidate.url, type: 'loaderror' });
          reject(new Error(String(err)));
        });
        currentSound = howl;
        howl.activateAndLoad(true);

        if (candidate.url === url1) {
          // Android startup gate holds loaded/play during 85ms brief play, then emits loaderror on failure.
          setTimeout(() => {
            virtualNow += 85;
            ownsAt85msError = coordinator.ownsStartupError(url1);
            howl.handleNativeEvent({
              type: 'loaderror',
              instanceId: howl.instanceId,
              position: 0.085,
              duration: 240,
              playing: false,
              awaitingReplacement: true,
              error: 'Synthetic 85ms failure before confirmation'
            });
          }, 15);
        } else {
          // Standby candidate confirms after >=150ms & >=80ms -> Android emits loaded then play once.
          setTimeout(() => {
            virtualNow += 200;
            howl.handleNativeEvent({
              type: 'loaded',
              instanceId: howl.instanceId,
              position: 0.2,
              duration: 240,
              playing: true
            });
            howl.handleNativeEvent({
              type: 'play',
              instanceId: howl.instanceId,
              position: 0.2,
              duration: 240,
              playing: true
            });
          }, 15);
        }
      });
    }
  });

  assert.equal(ownsAt85msError, true, 'coordinator still owns startup error at 85ms failure');
  assert.equal(standbyAborted, false, 'standby fallback was preserved rather than aborted');
  assert.equal(result.outcome, 'playing');
  assert.equal(result.winner?.url, url2);
  assert.ok(audioLoads.every((request) => request.seekTime === 0));
  assert.equal(currentSound.seek(), 0.2);
  assert.equal(coordinator.getCachedVerifiedUrl('synth:3001:higher')?.url, url2);
  const url1Events = events.filter((e) => e.url === url1);
  const url2Events = events.filter((e) => e.url === url2);
  assert.ok(url1Events.length >= 1, 'failed candidate recorded loaderror');
  assert.ok(
    url1Events.every((e) => e.type === 'loaderror'),
    'failed 85ms candidate emitted neither load nor play'
  );
  assert.deepEqual(
    url2Events,
    [
      { url: url2, type: 'load' },
      { url: url2, type: 'play' }
    ],
    'confirmed standby candidate emitted load once and play once'
  );
  assert.ok(audioLoads.length >= 2);
  assert.ok(audioLoads.every((payload) => payload.confirmStartup === true));
});

test('unconfirmed progress cannot seed a resume, but an explicit seek is preserved during handoff', () => {
  for (const via of ['app', 'media-session']) {
    const sound = new NativeHowl({
      src: ['https://synthetic-cdn.invalid/unconfirmed.mp3'],
      track: { id: '3010', dt: 240_000 },
      autoplay: true,
      deferLoad: true,
      coordinatedStartup: true
    });
    sound.activateAndLoad(true);
    sound.handleNativeEvent({ type: 'timeupdate', position: 0.08 });
    assert.equal(sound.seek(), 0);
    if (via === 'app') sound.seek(31);
    else sound.handleNativeEvent({ type: 'seek', position: 31 });
    sound.handleNativeEvent({ type: 'loaderror', position: 0.085, awaitingReplacement: true });
    assert.equal(sound.seek(), 31, via);
    sound.finishFailedStartup();
  }
});

test('cancelPendingLoad remains effective while native startup confirmation is pending', () => {
  pendingCancels.length = 0;
  const howl = new NativeHowl({
    src: ['https://synthetic-cdn-a.invalid/slow-unconfirmed.mp3'],
    track: { id: '4001', name: 'CancelTrack' },
    autoplay: true,
    deferLoad: true,
    coordinatedStartup: true
  });
  howl.activateAndLoad(true);

  // While unconfirmed, loaded has not been emitted so cancelPendingLoad dispatches cleanly
  assert.equal(howl.state(), 'loading');
  assert.equal(howl.cancelPendingLoad(), true);
  assert.equal(pendingCancels.length, 1);
  assert.deepEqual(pendingCancels[0], { instanceId: howl.instanceId, songId: '4001' });
  // Duplicate cancel is ignored
  assert.equal(howl.cancelPendingLoad(), false);
});

test('a failed startup ends on exhaustion, accepts user pause and ignores stale success', () => {
  pendingCancels.length = 0;
  const create = id => {
    const sound = new NativeHowl({
      src: ['https://synthetic-cdn.invalid/track.mp3'], track: { id },
      autoplay: true, deferLoad: true, coordinatedStartup: true
    });
    sound.activateAndLoad(true);
    return sound;
  };
  const a = create('70');
  const events = [];
  for (const type of ['pause', 'play', 'load', 'loaderror']) a.on(type, () => events.push(type));
  a.handleNativeEvent({ type: 'loaderror', awaitingReplacement: true });
  assert.equal(a.awaitingReplacement, true);
  a.handleNativeEvent({ type: 'loaded', playing: true });
  a.handleNativeEvent({ type: 'play', playing: true });
  a.handleNativeEvent({ type: 'pause', playing: false });
  assert.equal(a.playing(), false);
  assert.deepEqual(events, ['loaderror', 'pause']);
  a.finishFailedStartup();
  a.finishFailedStartup();
  assert.equal(a.state(), 'unloaded');
  assert.deepEqual(pendingCancels, [{ instanceId: a.instanceId, songId: '70' }]);

  const b = create('70');
  b.handleNativeEvent({ type: 'loaderror', awaitingReplacement: true });
  const c = create('70');
  c.handleNativeEvent({ type: 'play', playing: true });
  b.finishFailedStartup();
  assert.equal(pendingCancels.length, 1);
  assert.equal(c.playing(), true);
  assert.equal(c.state(), 'loaded');
});
