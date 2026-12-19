export type DownloadTab = 'downloading' | 'downloaded';

export interface DownloadTaskLike {
  status?: 'downloading' | 'completed' | 'error' | string;
}

export function hasVisibleDownloadTasks(tasks: readonly DownloadTaskLike[]): boolean {
  if (!Array.isArray(tasks)) return false;
  return tasks.some((item) => item?.status === 'downloading' || item?.status === 'error');
}

export function resolveInitialDownloadTab(tasks: readonly DownloadTaskLike[]): DownloadTab {
  return hasVisibleDownloadTasks(tasks) ? 'downloading' : 'downloaded';
}

export function createDownloadTabController(initialTasks: readonly DownloadTaskLike[] = []) {
  let tab: DownloadTab = resolveInitialDownloadTab(initialTasks);
  let manualLocked = false;

  return {
    getTab(): DownloadTab {
      return tab;
    },
    isManualLocked(): boolean {
      return manualLocked;
    },
    enter(tasks: readonly DownloadTaskLike[]): DownloadTab {
      manualLocked = false;
      tab = resolveInitialDownloadTab(tasks);
      return tab;
    },
    select(next: DownloadTab): DownloadTab {
      manualLocked = true;
      tab = next;
      return tab;
    },
    syncWithTasks(tasks: readonly DownloadTaskLike[]): DownloadTab {
      if (manualLocked) return tab;
      if (tab === 'downloaded' && hasVisibleDownloadTasks(tasks)) {
        tab = 'downloading';
      }
      return tab;
    }
  };
}

const AUDIO_EXT_RE = /\.(mp3|flac|wav|ogg|m4a|aac|opus)$/i;

export function stripAudioExtension(value: string): string {
  return String(value || '').replace(AUDIO_EXT_RE, '').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface DownloadItemDisplayInput {
  name?: string;
  filename?: string;
  displayName?: string;
  artist?: string;
  ar?: Array<{ name?: string }>;
  songInfo?: {
    name?: string;
    artist?: string;
    ar?: Array<{ name?: string }>;
  };
}

export interface DownloadItemDisplay {
  title: string;
  artist: string;
}

export function resolveDownloadItemDisplay(
  item: DownloadItemDisplayInput | null | undefined
): DownloadItemDisplay {
  if (!item) return { title: '', artist: '' };

  const rawArtists = Array.isArray(item.ar) && item.ar.length > 0
    ? item.ar
    : Array.isArray(item.songInfo?.ar) && item.songInfo.ar.length > 0
      ? item.songInfo.ar
      : [];

  const artistNames = rawArtists
    .map((entry) => String(entry?.name || '').trim())
    .filter(Boolean);

  const fallbackArtist = String(item.artist || item.songInfo?.artist || '').trim();
  const artist = artistNames.length > 0 ? artistNames.join(' / ') : fallbackArtist;

  const explicitName = String(item.name || item.songInfo?.name || '').trim();
  const cleanFilename = stripAudioExtension(item.filename || '');
  const cleanDisplayName = stripAudioExtension(item.displayName || '');

  let title = explicitName ? stripAudioExtension(explicitName) : cleanFilename || cleanDisplayName;

  if (title && artist) {
    const artistVariants = new Set<string>([artist]);
    if (artistNames.length > 1) {
      artistVariants.add(artistNames.join('/'));
      artistVariants.add(artistNames.join(', '));
      artistVariants.add(artistNames.join(','));
      artistVariants.add(artistNames.join('、'));
      artistVariants.add(artistNames.join(' '));
      artistVariants.add(artistNames.join('_'));
    }

    for (const variant of artistVariants) {
      if (!variant) continue;
      const escaped = escapeRegExp(variant);
      const suffixRe = new RegExp(`(?:\\s*[-–—_]\\s*|\\s+)${escaped}$`, 'i');
      const prefixRe = new RegExp(`^${escaped}(?:\\s*[-–—_]\\s*)`, 'i');
      if (suffixRe.test(title)) {
        const stripped = title.replace(suffixRe, '').trim();
        if (stripped) {
          title = stripped;
          break;
        }
      } else if (prefixRe.test(title)) {
        const stripped = title.replace(prefixRe, '').trim();
        if (stripped) {
          title = stripped;
          break;
        }
      }
    }
  }

  return {
    title: title || cleanFilename || cleanDisplayName,
    artist
  };
}

export type DownloadItemMenuAction = 'copy-path' | 'open-folder' | 'delete';

export interface DownloadItemMenuDescriptor {
  key: DownloadItemMenuAction;
  label: string;
  danger?: boolean;
}

export function buildDownloadItemMenuDescriptors(labels: {
  copyPath: string;
  openFolder: string;
  deleteLabel: string;
}): DownloadItemMenuDescriptor[] {
  return [
    { key: 'copy-path', label: labels.copyPath },
    { key: 'open-folder', label: labels.openFolder },
    { key: 'delete', label: labels.deleteLabel, danger: true }
  ];
}
