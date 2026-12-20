export const PLAYBACK_VERSION_DIFF_THRESHOLD_SEC = 10;
export const PLAYBACK_VERSION_DIFF_HINT_TEXT = '版本可能不同，歌词可微调';

export interface PlaybackVersionHintTrackLike {
  id?: string | number | null;
  source?: string | null;
  isPodcast?: boolean;
  bvid?: string | null;
  playLoading?: boolean;
  playMusicUrl?: string | null;
  dt?: number | string | null;
  duration?: number | string | null;
  song?: { duration?: number | string | null } | null;
  playbackMeta?: { sourceCategory?: string | null } | null;
}

export interface ResolvePlaybackVersionDiffHintInput {
  displayedTrack: PlaybackVersionHintTrackLike | null | undefined;
  activeAudioTrackId: string | number | null | undefined;
  activeAudioTrackSource?: string | null;
  isLoaded: boolean;
  isCurrentSound: boolean;
  measuredDurationSec: number;
}

export interface PlaybackVersionDiffHintResult {
  visible: boolean;
  diffSec: number;
  expectedDurationSec: number;
  measuredDurationSec: number;
  message: string;
}

const HIDDEN_HINT: PlaybackVersionDiffHintResult = {
  visible: false,
  diffSec: 0,
  expectedDurationSec: 0,
  measuredDurationSec: 0,
  message: ''
};

export function resolvePlaybackVersionDiffHint(
  input: ResolvePlaybackVersionDiffHintInput
): PlaybackVersionDiffHintResult {
  const track = input.displayedTrack;
  const trackId = track?.id;
  if (trackId === null || trackId === undefined) return HIDDEN_HINT;
  const idStr = String(trackId).trim();
  if (!idStr) return HIDDEN_HINT;

  if (track?.playLoading || !input.isLoaded || !input.isCurrentSound) {
    return HIDDEN_HINT;
  }

  if (input.activeAudioTrackId === null || input.activeAudioTrackId === undefined) {
    return HIDDEN_HINT;
  }
  if (String(input.activeAudioTrackId).trim() !== idStr) {
    return HIDDEN_HINT;
  }

  const displayedSource = String(track?.source ?? '').trim();
  const activeSource = String(input.activeAudioTrackSource ?? '').trim();
  if (displayedSource && activeSource && displayedSource !== activeSource) {
    return HIDDEN_HINT;
  }

  if (track?.isPodcast === true) return HIDDEN_HINT;
  if (displayedSource === 'bilibili' || Boolean(track?.bvid) || /^BV[0-9A-Za-z]+/.test(idStr)) {
    return HIDDEN_HINT;
  }

  const sourceCategory = String(track?.playbackMeta?.sourceCategory ?? '').trim();
  if (
    displayedSource === 'local' ||
    sourceCategory === 'local' ||
    sourceCategory === 'downloaded' ||
    /^local_/i.test(idStr)
  ) {
    return HIDDEN_HINT;
  }

  const playUrl = String(track?.playMusicUrl ?? '').trim();
  if (!playUrl) return HIDDEN_HINT;
  if (sourceCategory !== 'cache' && /^(?:file:|content:|\/local-file)/i.test(playUrl)) {
    return HIDDEN_HINT;
  }

  const expectedMs = Number(track?.dt ?? track?.duration ?? track?.song?.duration ?? 0);
  if (!Number.isFinite(expectedMs) || expectedMs < 1000) {
    return HIDDEN_HINT;
  }

  const measuredSec = Number(input.measuredDurationSec);
  if (!Number.isFinite(measuredSec) || measuredSec <= 0) {
    return HIDDEN_HINT;
  }

  const expectedSec = expectedMs / 1000;
  const diffSec = Math.abs(measuredSec - expectedSec);
  if (diffSec <= PLAYBACK_VERSION_DIFF_THRESHOLD_SEC) {
    return HIDDEN_HINT;
  }

  return {
    visible: true,
    diffSec,
    expectedDurationSec: expectedSec,
    measuredDurationSec: measuredSec,
    message: PLAYBACK_VERSION_DIFF_HINT_TEXT
  };
}
