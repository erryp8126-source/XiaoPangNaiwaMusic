// 只有同一首歌、同一个原生实例确实在播放时，才能撤销前端的超时提示。
// audioGetActiveTrack 在切歌中也可能返回 playing，因此再核对播放器快照。
export function readPlayingTrack(
  bridge: { audioGetActiveTrack?(): string; audioGetState?(): string } | undefined,
  songId: string | number | undefined
) {
  if (songId == null || !bridge?.audioGetActiveTrack || !bridge.audioGetState) return null;
  try {
    const track = JSON.parse(bridge.audioGetActiveTrack());
    if (!track?.hasActiveTrack || !track.instanceId || String(track.songId) !== String(songId)) {
      return null;
    }
    const state = JSON.parse(bridge.audioGetState());
    if (state?.playing !== true || state.instanceId !== track.instanceId) return null;
    return { ...track, playing: true, position: state.position ?? track.position };
  } catch {
    return null;
  }
}
