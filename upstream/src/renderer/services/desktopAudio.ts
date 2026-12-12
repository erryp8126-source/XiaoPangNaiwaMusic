import type { Howl } from 'howler';

// Howler's idle check counts only Web Audio Howls. Our HTML5 Howls also need
// its context because desktop EQ routes their media elements through it.
export function createDesktopAudioGuard(howler: { autoSuspend: boolean; _autoSuspend?: () => void }) {
  let restoreIdle = false;
  return {
    start() {
      if (howler.autoSuspend) {
        restoreIdle = true;
        // Howler also checks this flag inside an already scheduled idle timer.
        howler.autoSuspend = false;
      }
    },
    release() {
      if (!restoreIdle) return;
      restoreIdle = false;
      howler.autoSuspend = true;
      // Restart the normal idle countdown if it elapsed while we were playing.
      howler._autoSuspend?.();
    }
  };
}

// Howler assigns src before returning the HTML5 element. Set CORS in the same
// task, before Chromium starts fetching, including when reusing a pooled element.
export function prepareDesktopAudio(sound: Howl) {
  const element = (sound as Howl & { _sounds?: { _node?: HTMLAudioElement }[] })._sounds?.[0]?._node;
  if (element && element.crossOrigin !== 'anonymous') {
    element.crossOrigin = 'anonymous';
    element.load();
  }
}
