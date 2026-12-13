export interface ReleaseAnnouncementItem {
  title: string;
  detail: string;
}

export interface ReleaseAnnouncementSection {
  id: string;
  title: string;
  icon: string;
  accent: 'amber' | 'sky' | 'emerald' | 'indigo';
  items: ReleaseAnnouncementItem[];
}

export interface ReleaseAnnouncement {
  id: string;
  version: string;
  date: string;
  period: string;
  title: string;
  subtitle: string;
  sections: ReleaseAnnouncementSection[];
}

export const RELEASE_ANNOUNCEMENTS: readonly ReleaseAnnouncement[] = [
  {
    id: 'v1.1.5-windows-and-download-fixes',
    version: '1.1.5',
    date: '2026-12-13',
    period: 'v1.1.5',
    title: 'Windows 桌面端上线、安全云同步与三端下载/离线播放修复',
    subtitle: '新增 Windows 桌面客户端与系统级密钥保险箱加密云同步，全面统一三端下载记录并修复登录与离线播放问题。',
    sections: [
      {
        id: 'windows-desktop-sync',
        title: 'Windows 桌面端与安全云同步',
        icon: 'ri-computer-line',
        accent: 'indigo',
        items: [
          {
            title: 'Windows 桌面端完整体验与自动更新',
            detail: '完善桌面端音频解码、本地音乐读取、系统托盘控制与桌面端 GitHub Release 版本检测，支持扫码/账号登录稳定恢复。'
          },
          {
            title: 'Electron safeStorage 加密云同步与跨端数据互通',
            detail: '引入桌面系统级密钥保险箱安全持久化云同步口令与密钥，重启免重新输口令；与手机端、网页版共享同一套加密云同步与收藏数据。'
          }
        ]
      },
      {
        id: 'cross-platform-downloads',
        title: '跨端登录、离线播放与下载中心统一',
        icon: 'ri-download-cloud-2-line',
        accent: 'sky',
        items: [
          {
            title: '三端下载记录与曲库角标统一',
            detail: '统一 Android、iOS、Windows 下载记录模型与曲库已下载角标判定，并发下载互不阻塞且支持删除文件后即时撤销状态。'
          },
          {
            title: '跨端登录会话与离线播放恢复修复',
            detail: '拦截扫码过期/旧页回填竞态，断网与切歌重试优先回退本地及已下载高质量音源，保障各端持续稳定播放。'
          }
        ]
      }
    ]
  },
  {
    id: 'v1.1.4-playback-and-favorite-stability',
    version: '1.1.4',
    date: '2026-12-11',
    period: 'v1.1.4',
    title: '播放探针提速、接口安全收紧与红心收藏稳定性修复',
    subtitle: '引入 1 字节极速验链与「先放再验」无缝切源，彻底修复红心收藏退后台/重启后丢失或跨源显示未点赞问题。',
    sections: [
      {
        id: 'playback-probe',
        title: '极速起播验证与探测安全收紧',
        icon: 'ri-flashlight-line',
        accent: 'amber',
        items: [
          {
            title: '1 字节 Range 探针与「先放再验」无缝切源',
            detail: '2 路音源并发竞速+4 分钟有效缓存复用；播放遇 404、非音频或试听片段时自动保持原播放进度切至备用可用源，无源时提供「导入本地文件」直达入口。'
          },
          {
            title: '/music/probe 探测端点安全加固',
            detail: '限流对齐严格档（30 次/分钟/IP），仅放行 HTTPS 443 且拦截超长及含账密 URL，并在 Netlify、Android、iOS 三端统一保留公网 IP 与重定向 SSRF 校验。'
          }
        ]
      },
      {
        id: 'favorite-persistence',
        title: '红心收藏持久化与跨源一致性修复',
        icon: 'ri-heart-3-line',
        accent: 'emerald',
        items: [
          {
            title: '存储配额自动回收与防旧墓碑回退',
            detail: 'WebView 存储写满时自动回收冗余缓存保护收藏列表与墓碑落盘；修复写盘受阻回退旧墓碑导致的点赞消失问题，同时精简播放历史与本地备份体积。'
          },
          {
            title: '云同步防抖、Android 挂起队列与全网跨源同曲识别',
            detail: '点赞自动防抖触发云同步，网易云风控失败明确提示；Android 通知栏/锁屏点红心支持挂起队列补齐不回弹，全端统一识别 qq/joox/migu 跨源同曲收藏态。'
          }
        ]
      }
    ]
  },
  {
    id: 'v1.1.3-catalog-and-favorite',
    version: '1.1.3',
    date: '2026-12-05',
    period: 'v1.1.3',
    title: '全网曲库聚合搜索、原唱智能排序与通知栏红心修复',
    subtitle: '大幅扩充周杰伦等热门曲库覆盖与封面秒开体验，打通通知栏/锁屏收藏及跨设备云同步。',
    sections: [
      {
        id: 'catalog-search',
        title: '全网曲库与播放体验',
        icon: 'ri-compass-discover-line',
        accent: 'amber',
        items: [
          {
            title: '新增「全网曲库」并发聚合检索与直连播放',
            detail: '并发整合咪咕、JOOX 及已绑定 QQ 音乐曲库，补齐周杰伦等港台与华语热门正版曲目，支持原曲一键直连播放与外链歌词。'
          },
          {
            title: '原唱优先排序与多版本智能去重',
            detail: '自动统一繁简中文、括号与 feat. 标记去重，命中歌手时优先展示第一歌手原唱，对合唱、Live、翻唱、伴奏、DJ 版合理降权但不误删。'
          },
          {
            title: '异常重试、5 分钟缓存与独立游标分页',
            detail: '上游波动自动退避重试，异常时明确提示「点击重试」而非误报无结果；前后端短时缓存防切页跳变，多源独立游标翻页不漏页不重复。'
          },
          {
            title: '国内高清封面自动补全与防破图兜底',
            detail: '严格校验封面地址并优先使用咪咕国内 CDN 秒开高清封面补全，优化外部图床无跨域加载与统一占位图兜底，彻底告别破图图标。'
          }
        ]
      },
      {
        id: 'favorite-sync',
        title: '通知栏红心、云同步与歌单导入',
        icon: 'ri-heart-3-line',
        accent: 'emerald',
        items: [
          {
            title: '修复通知栏与锁屏媒体卡片红心收藏',
            detail: '全网曲库曲目与未登录网易云状态在通知栏/锁屏点按爱心均可直接收藏或取消（不再拦截弹登录提示），App 内、通知栏与云同步合并后实时同步红心状态。'
          },
          {
            title: '全网曲目收藏跨设备加密云同步',
            detail: '收藏全网曲库歌曲时自动保存精简曲目快照，换机或跨端云同步恢复后歌名、歌手、封面与播放信息完整保留。'
          },
          {
            title: '繁简互通解灰与跨平台歌单导入兜底',
            detail: '备用源解灰匹配支持繁简中文互通打分；外部歌单导入在网易云无条目时自动回退全网曲库匹配，并支持保留未匹配曲目。'
          }
        ]
      }
    ]
  },
  {
    id: 'v1.1.2-playback-and-updates',
    version: '1.1.2',
    date: '2026-12-04',
    period: 'v1.1.2',
    title: '切歌提速、解封竞速、迷你歌词修复与更新提醒',
    subtitle: '全面加速锁屏与后台切歌响应，优化海外线路解封、双行歌词同步、底栏动效及应用内更新机制。',
    sections: [
      {
        id: 'playback',
        title: '播放恢复与切歌提速',
        icon: 'ri-play-circle-line',
        accent: 'amber',
        items: [
          {
            title: '锁屏切歌提速与旧连接即时取消',
            detail: '切歌时立即中断上一首的网络请求，异步派发播放状态与歌词解析，隔离旧曲进度、封面与临时缓存，显著降低切歌卡顿。'
          },
          {
            title: '海外线路解封并发竞速',
            detail: '自动注入国内节点 IP 并并发竞速拉取备用音源，过滤不适用音源，减少异常代理环境下拿到试听片段的问题。'
          },
          {
            title: '兼容弱校验网络与暂停续恢复',
            detail: '弱校验网络也能正常恢复断流，恢复中途暂停再播放可继续原进度，且断流拿到试听片段时仍可回退备用音源。'
          },
          {
            title: '后台清理缓存与切歌进度隔离',
            detail: '将残缺缓存驱逐移至后台 IO 线程避免卡顿，并隔离切歌时上一首曲目的残留进度事件。'
          }
        ]
      },
      {
        id: 'mobile',
        title: '歌词、交互与更新',
        icon: 'ri-smartphone-line',
        accent: 'sky',
        items: [
          {
            title: '修复封面/黑胶页迷你双行歌词',
            detail: '主行严格展示当前正在唱的一句，次行展示当前句翻译或下一句，不再跳过当前句。'
          },
          {
            title: '歌词微调与即时定位',
            detail: '按歌保存提前或延后时间，拖动进度条与黑胶页点按歌词均按偏移即时更新高亮。'
          },
          {
            title: 'MV 全屏优先返回',
            detail: '系统返回键在 MV 全屏时优先退出全屏，再次返回再关闭视频浮层。'
          },
          {
            title: '玻璃底栏、横拖切页与歌单按钮修复',
            detail: '横拖高亮并松手切页，迷你播控与底栏保留 12 px 间距并在省电模式下维持毛玻璃质感，修复歌单按钮文字换行。'
          },
          {
            title: '应用内更新与远程通知衔接',
            detail: '在首页静默检查新版本，支持稍后提醒或忽略版本，阅读远程通知后仍可衔接新版本提醒。'
          }
        ]
      }
    ]
  },
  {
    id: '2026-12-01-v1.1.1',
    version: '1.1.1',
    date: '2026-12-01',
    period: 'v1.1.1',
    title: '播放续播校验、移动端交互打磨与安全同步修复',
    subtitle: '提升 Android 音频与缓存可靠性，优化移动端交互细节及账号与云同步恢复体验。',
    sections: [
      {
        id: 'playback-cache',
        title: '播放拦截与断点续播',
        icon: 'ri-play-circle-line',
        accent: 'amber',
        items: [
          {
            title: '拦截 VIP 试听与校验缓存完整性',
            detail: 'Android 音频播放自动识别并拦截约 52 秒 VIP 试听片段，校验缓存完整性，避免残缺音频影响播放。'
          },
          {
            title: '断网恢复原进度续播与播客队列播放',
            detail: '支持断网恢复后从原进度继续播放，播客支持从选中的单集开始按队列连续播放。'
          }
        ]
      },
      {
        id: 'mobile-lyric-ui',
        title: '移动端交互与布局优化',
        icon: 'ri-smartphone-line',
        accent: 'sky',
        items: [
          {
            title: '歌词页「返回封面」与底栏精简',
            detail: '移动端歌词页新增「返回封面」按钮，精简底栏入口，并统一「随心听」和「我喜欢的歌曲」文案。'
          },
          {
            title: '修复 MV 返回键、控件与 Android 横屏行为',
            detail: '修复 MV 返回键处理、播放器控件响应与 Android 横屏页面布局体验。'
          }
        ]
      },
      {
        id: 'account-cloud-sync',
        title: '平台绑定与云同步修复',
        icon: 'ri-shield-check-fill',
        accent: 'indigo',
        items: [
          {
            title: '平台绑定与云同步恢复更易找到',
            detail: '优化音乐平台绑定和云同步恢复入口展示，日常切换与恢复数据更直观。'
          },
          {
            title: '修复同步口令升级待迁移状态处理',
            detail: '强化待迁移新口令与原旧口令的绑定校验与恢复清理逻辑，防止状态残留或误复用。'
          }
        ]
      }
    ]
  },
  {
    id: '2026-11-27-update',
    version: '1.1.0',
    date: '2026-11-28',
    period: '2026-11-24 ~ 2026-11-28',
    title: '近期体验与稳定性大升级',
    subtitle: '围绕「少打扰、少选择、少失败感」，汇总 2026-11-24 至 2026-11-28 的全部重点改进',
    sections: [
      {
        id: 'playback-sources',
        title: '播放与音源升级',
        icon: 'ri-music-2-fill',
        accent: 'amber',
        items: [
          {
            title: '拦截酷我 11 秒短提示音',
            detail: '提高音频大小拦截门槛至 800KB 并清理疑似试听/提示音，自动触发脏缓存驱逐与重选可用源'
          },
          {
            title: '备用源智能打分防串歌 / Live',
            detail: '综合歌名、歌手、版本标记与时长匹配打分，尽量避开串歌、Live 现场和伴奏错配，并支持代理 / FakeIP 兼容'
          },
          {
            title: '自定义 LX 音源支持',
            detail: '支持在高级设置中导入和管理自定义 LX 音源脚本，按严格 HTTPS 与公网安全策略参与音源解析'
          },
          {
            title: '切歌缓冲加载圈与封面预加载',
            detail: '切歌或重试音源时展示清晰缓冲加载圈，封面图绑定独立键值避免残留旧图，并后台预加载下一首封面'
          },
          {
            title: '播放失败统一收口与一键「搜其他版本」',
            detail: '屏蔽底层错误码并合并连续切源提示；若全部音源不可用，提示条附带「搜其他版本」快捷跳转搜索'
          },
          {
            title: '离线安静模式',
            detail: '断网时不反复弹出网络报错，顶部展示低干扰常驻轻提示，并在列表与队列中区分本地/已缓存与在线不可播曲目'
          }
        ]
      },
      {
        id: 'mobile-system',
        title: '移动端与系统级增强',
        icon: 'ri-smartphone-line',
        accent: 'sky',
        items: [
          {
            title: '锁屏 / 通知栏红心收藏与桌面歌词按钮',
            detail: 'Android 13+ 系统媒体控制卡片直接提供「红心收藏」与「桌面歌词」快捷操作，与客户端状态双向同步'
          },
          {
            title: '音频缓存上限 200MB–2GB 可配',
            detail: '可在设置中自由选择 200MB / 500MB / 1GB / 2GB 缓存上限，兼顾离线收听与机身存储空间'
          },
          {
            title: '横屏自动隐藏桌面歌词开关',
            detail: '默认保持关闭，开启后在切入横屏视频或游戏时自动暂隐悬浮歌词，切回竖屏自动恢复'
          },
          {
            title: '蓝牙耳机 / 车机重连自动续播',
            detail: '支持按需开启蓝牙音频设备重连自动续播，连上耳机或车机即可顺滑接续播放'
          }
        ]
      },
      {
        id: 'ui-ux',
        title: '界面减负与顺手操作',
        icon: 'ri-sparkling-2-fill',
        accent: 'emerald',
        items: [
          {
            title: '深色炭黑主题全面修复',
            detail: '消除异常暗色覆盖样式并统一炭黑卡片层级，改善深色模式下的文字对比度与观感'
          },
          {
            title: '省电模式（减少动态效果）',
            detail: '支持关闭黑胶持续旋转、动态背景光效与重模糊效果以节省电量，并自动尊重系统减少动效设置'
          },
          {
            title: '「我的音乐」统一入口与曲目来源标签',
            detail: '将收藏、已下载、手机音乐、最近播放与歌单聚拢于同一视图，并统一标识本地 / 已下载 / 已缓存 / 在线来源'
          },
          {
            title: '播放队列「播完当前停止」与「仅清空后续」',
            detail: '队列抽屉顶部补充定时播完暂停开关，并支持保留正在播放曲目仅清空后续队列'
          },
          {
            title: '设置页常用 / 高级分层',
            detail: '常用设置保持精简直观；LX 自定义音源、网络代理、桌面歌词细项样式与诊断工具收纳进高级设置'
          },
          {
            title: '云同步状态时间与合并前预览',
            detail: '显示上次成功同步相对时间，同步前展示新增收藏/历史/歌单摘要与可展开差异预览'
          },
          {
            title: '新用户极简 3 步引导',
            detail: '首次打开仅询问偏好主题、云同步与本地扫描（仅 Android），老用户自动跳过不打扰'
          },
          {
            title: '账号切换与退出登录增强',
            detail: '支持更顺滑地切换账号或安全退出登录，并在退出时同步清理原生会话 Cookie'
          },
          {
            title: '网易云快捷登录与 B 站 / QQ 音乐独立绑定',
            detail: '新增手机号短信验证码登录及二维码保存相册 / 一键唤起客户端；支持 B 站扫码与 QQ 音乐扫码或手动 Cookie 独立绑定、收藏夹/歌单导入与音源解析增强，解绑绝不影响网易云主账号'
          },
          {
            title: '跨平台歌单导入（分享链接 / 纯文本）',
            detail: '可在「我的音乐 → 歌单」粘贴汽水 / QQ / 酷狗 / 酷我 / 网易云分享链接或纯文本列表，并发控速防串歌匹配并预览确认，一键生成自建歌单且自动参与云同步'
          }
        ]
      },
      {
        id: 'stability-security',
        title: '稳定性与安全加固',
        icon: 'ri-shield-check-fill',
        accent: 'indigo',
        items: [
          {
            title: '音频缓存损坏自愈',
            detail: '启动检查与播放读取时自动识别并清理异常、过小或损坏缓存文件，避免长期卡死在同一脏缓存'
          },
          {
            title: '关于页一键查看 / 复制崩溃日志',
            detail: '记录最近异常闪退现场并自动脱敏 Cookie 与同步密钥，方便一键复制反馈排查问题'
          },
          {
            title: 'WebView 严格 HTTPS 与混合内容拦截',
            detail: '外部封面及媒体链接统一升级为 HTTPS，Android WebView 收紧为严格禁止 HTTP/HTTPS 混合内容'
          },
          {
            title: 'SSRF、分级限流与发布健康门禁',
            detail: '强化服务端与 LX 请求公网地址/重定向安全校验、云同步接口分级限流，以及生产发布健康检查'
          },
          {
            title: 'HTTP 301 会话核验防误退与冷启动恢复',
            detail: '遇 HTTP 301 先通过防并发会话核验确认有效态，避免网络波动或启动竞态误清空登录态；Android 冷启动优先从安全加密区恢复 Cookie，并完善多平台绑定与外链导入的 SSRF 白名单拦截与日志脱敏'
          }
        ]
      }
    ]
  }
];
