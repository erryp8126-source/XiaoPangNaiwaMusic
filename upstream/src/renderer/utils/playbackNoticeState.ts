export interface PlaybackNoticeBannerLike {
  status: string;
  message: string;
  actionLabel?: string;
}

export interface PlaybackNoticeViewModel {
  visible: boolean;
  isTimeout: boolean;
  showRetry: boolean;
  retryPrimary: boolean;
  importPrimary: boolean;
  message: string;
  importLabel: string;
}

export function resolvePlaybackNoticeModel(params: {
  trackId: string | number | undefined;
  isBuffering: boolean;
  playLoading: boolean;
  banner: PlaybackNoticeBannerLike;
}): PlaybackNoticeViewModel {
  const hasTrack = Boolean(params.trackId);
  const status = params.banner?.status || 'idle';
  const message = String(params.banner?.message || '').trim();
  const isTimeout = status === 'timeout';
  const isNoSource = status === 'no-source';
  const visible = hasTrack && !params.isBuffering && !params.playLoading && (isTimeout || isNoSource) && Boolean(message);
  const showRetry = visible && isTimeout && hasTrack;

  return {
    visible,
    isTimeout,
    showRetry,
    retryPrimary: showRetry,
    importPrimary: visible && !showRetry,
    message,
    importLabel: params.banner?.actionLabel?.trim() || '导入本地文件'
  };
}

export function createPlaybackNoticeRegistry() {
  const activeSurfaces = new Set<symbol>();

  return {
    mount(): () => void {
      const token = Symbol('playback-unavailable-notice');
      activeSurfaces.add(token);
      return () => {
        activeSurfaces.delete(token);
      };
    },
    activeSurfaceCount(): number {
      return activeSurfaces.size;
    },
    hasActiveSurface(): boolean {
      return activeSurfaces.size > 0;
    },
    shouldEmitTimeoutToast(params: {
      isOffline: boolean;
      bannerStatus: string;
      expectedTrackId: string | number | undefined;
      currentTrackId: string | number | undefined;
    }): boolean {
      if (params.isOffline) return false;
      if (activeSurfaces.size > 0) return false;
      if (params.bannerStatus !== 'timeout') return false;
      if (params.expectedTrackId === undefined || params.expectedTrackId === null) return false;
      return String(params.currentTrackId ?? '') === String(params.expectedTrackId);
    },
    shouldEmitUnavailableFallbackToast(failureCode: string | undefined): boolean {
      return failureCode !== 'timeout' && failureCode !== 'no-source';
    }
  };
}

export const playbackNoticeRegistry = createPlaybackNoticeRegistry();
