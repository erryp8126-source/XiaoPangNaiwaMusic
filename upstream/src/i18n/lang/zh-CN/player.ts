export default {
  nowPlaying: '正在播放',
  playlist: '播放列表',
  lyrics: '歌词',
  previous: '上一个',
  play: '播放',
  pause: '暂停',
  next: '下一个',
  volumeUp: '音量增加',
  volumeDown: '音量减少',
  mute: '静音',
  unmute: '取消静音',
  songNum: '歌曲总数：{num}',
  addCorrection: '提前 {num} 秒',
  subtractCorrection: '延迟 {num} 秒',
  playFailed: '当前歌曲播放失败，播放下一首',
  parseFailedPlayNext: '歌曲解析失败，播放下一首',
  consecutiveFailsError: '播放遇到错误，可能是网络波动或解析源失效，请切换播放列表或稍后重试',
  playMode: {
    sequence: '顺序播放',
    loop: '单曲循环',
    random: '随机播放'
  },
  fullscreen: {
    enter: '全屏',
    exit: '退出全屏'
  },
  close: '关闭',
  modeHint: {
    single: '单曲循环',
    list: '自动播放下一个'
  },
  lrc: {
    noLrc: '暂无歌词, 请欣赏',
    noAutoScroll: '本歌词不支持自动滚动',
    versionDiffHint: '版本可能不同，歌词可微调'
  },
  playbackFailure: {
    officialTrial: '官方源仅提供试听，备用音源暂不可用',
    accountRestricted: '当前账号暂无该曲完整播放权限，备用音源暂不可用',
    loginExpired: '官方账号登录可能已失效，请检查账号状态；备用音源暂不可用',
    officialUnavailable: '官方源暂不可用，备用音源暂不可用',
    noSource: '这首歌暂无可用音源',
    timeout: '播放加载超时，请点击重试'
  },
  reparse: {
    title: '选择解析音源',
    desc: '点击音源直接进行解析，下次播放此歌曲时将使用所选音源',
    success: '重新解析成功',
    failed: '重新解析失败',
    warning: '请选择一个音源',
    bilibiliNotSupported: 'B站视频不支持重新解析',
    processing: '解析中...',
    clear: '清除自定义音源',
    cleared: '已清除指定音源，恢复自动选择',
    switched: '已切换音源并继续播放',
    failedKeptOriginal: '切源失败，已保留原播放',
    pausedHint: '请先播放当前歌曲后再切换音源',
    unsupportedTrack: '当前曲目暂不支持可靠单曲切源',
    offlineHint: '当前处于离线状态，无法切换音源',
    androidUnsupportedHint: '当前原生内核不支持缓存隔离切源，已安全禁用',
    sourceDisabledHint: '该音源当前未启用',
    switchSource: '切换音源',
    collapseSources: '收起音源',
    restoreAuto: '恢复自动',
    restoreAutoNextPlay: '已清除本曲指定音源，本曲下次播放起恢复自动选择（不改全局设置）',
    currentPlaying: '当前播放',
    savedPreference: '已指定',
    autoMode: '自动选择',
    noEnabledSources: '暂无已启用的可切换音源',
    switchingSource: '正在验证并切换至 {source}...',
    customApiFailed: '自定义API解析失败，正在尝试使用内置音源...',
    customApiError: '自定义API请求出错，正在尝试使用内置音源...'
  },
  playBar: {
    expand: '展开歌词',
    collapse: '收起歌词',
    like: '喜欢',
    lyric: '歌词',
    noSongPlaying: '没有正在播放的歌曲',
    eq: '均衡器',
    playList: '播放列表',
    reparse: '重新解析',
    playMode: {
      sequence: '顺序播放',
      loop: '循环播放',
      random: '随机播放'
    },
    play: '开始播放',
    pause: '暂停播放',
    prev: '上一首',
    next: '下一首',
    volume: '音量',
    favorite: '已将「{name}」添加到我喜欢的歌曲',
    unFavorite: '已取消喜欢「{name}」',
    miniPlayBar: '迷你播放栏',
    playbackSpeed: '播放速度',
    advancedControls: '更多设置',
    intelligenceMode: {
      title: '网易云心动推荐',
      needCookieLogin: '可以先给歌曲点红心，或登录网易云音乐后使用心动推荐',
      noFavoritePlaylist: '未找到网易云的「我喜欢的音乐」歌单',
      noLikedSongs: '请先给几首喜欢的歌点红心',
      loading: '正在加载网易云心动推荐',
      success: '已加载 {count} 首歌曲',
      failed: '获取网易云心动推荐失败',
      error: '网易云心动推荐播放出错'
    }
  },
  eq: {
    title: '均衡器',
    reset: '重置',
    on: '开启',
    off: '关闭',
    bass: '低音',
    midrange: '中音',
    treble: '高音',
    presets: {
      flat: '平坦',
      pop: '流行',
      rock: '摇滚',
      classical: '古典',
      jazz: '爵士',
      electronic: '电子',
      hiphop: '嘻哈',
      rb: 'R&B',
      metal: '金属',
      vocal: '人声',
      dance: '舞曲',
      acoustic: '原声',
      custom: '自定义'
    }
  },
  // 播放器设置
  settings: {
    title: '播放设置',
    playbackSpeed: '播放速度'
  },
  // 定时关闭功能相关
  sleepTimer: {
    title: '定时关闭',
    cancel: '取消定时',
    timeMode: '按时间关闭',
    songsMode: '按歌曲数关闭',
    playlistEnd: '播放完列表后关闭',
    afterPlaylist: '播放完列表后关闭',
    activeUntilEnd: '播放至列表结束',
    minutes: '分钟',
    hours: '小时',
    songs: '首歌',
    set: '设置',
    timerSetSuccess: '已设置{minutes}分钟后关闭',
    songsSetSuccess: '已设置播放{songs}首歌后关闭',
    playlistEndSetSuccess: '已设置播放完列表后关闭',
    timerCancelled: '已取消定时关闭',
    timerEnded: '定时关闭已触发',
    playbackStopped: '音乐播放已停止',
    minutesRemaining: '剩余{minutes}分钟',
    songsRemaining: '剩余{count}首歌'
  },
  playList: {
    clearAll: '清空播放列表',
    alreadyEmpty: '播放列表已经为空',
    cleared: '已清空播放列表',
    empty: '播放列表为空',
    clearConfirmTitle: '清空播放列表',
    clearConfirmContent: '这将清空所有播放列表中的歌曲并停止当前播放。是否继续？'
  }
};
