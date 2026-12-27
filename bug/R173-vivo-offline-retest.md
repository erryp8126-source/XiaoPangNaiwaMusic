# R173b　vivo V2278A 本地可用音频真机复测记录

2026-12-27　分支 `verify/review-fixes-v115`　受测已安装包 `com.xiaopang.naiwamusic` `1.1.5`（`10105`，对应构建 `657505fb`）。本轮仅在单台就绪 `vivo V2278A` 真机上对已安装应用做非破坏性实测，未重装、未改动功能代码、未切换系统网络/音量/权限、未落盘任何截图或原始日志。

## 一、进退场基线与准入核验

| 检查项 | 进场观测 | 退场观测 | 判定 |
| --- | --- | --- | --- |
| 目标设备 | 单台就绪 `vivo V2278A` | 单台就绪 `vivo V2278A` | 一致在线 |
| 已安装包哈希 | `base.apk` SHA-256 `5de0dcc8bb3d48b96e421b4ad5d5e355f279fa9e03d3418a37bb67a5e0f16ccf` | 同左（`1.1.5 / 10105`） | 与 `657505fb` 完全一致 |
| `/proc/uptime` | `263565.15 s`（`boot=1`） | `264683.18 s`（`boot=1`） | 递增 `+1118.03 s`，无重启/倒退 |
| 电池温度 / 通话 | `32.8 °C` / `inCall=False` | `32.3 °C` / `inCall=False` | 正常空闲 |
| 系统播放态 | `startedAudio=[]`，`naiwaState=NONE`，`otherPlaying=[]` | `startedAudio=[]`，`naiwaState=NONE`，`otherPlaying=[]` | 进退场均无残留播放 |

## 二、已验证项与实测结果

1. **启动类型与用时复核**：
   - 旧会话反馈安装后首次冷启动已测，但未留下可核对数值，本报告不虚构冷启动耗时。
   - 本轮自前台按 `HOME` 退回桌面（`com.bbk.launcher2/.Launcher`）后执行 `am start -W -n com.xiaopang.naiwamusic/.MainActivity`，系统真实返回 `Status=ok`、`LaunchState=HOT`、`TotalTime=145 ms`、`WaitTime=150 ms`，进程 PID 保持不变，前台确认进入 `MainActivity`，`crash` 缓冲区与 `exit-info` 当时均无 `CRASH` / `ANR`。起始播放器处于空闲未播放态。

2. **「我的音乐」本地样本盘点与双入口区分**：
   - 内存 WinRT OCR 脱敏核对数量：`已下载 = 2`（均为有效本地无损 WAV，`0` 项失效）、`已缓存 = 32`、`手机音乐 = 0`、`我喜欢的歌曲 = 0`、`歌单 = 1`、`最近播放 = 48`（含带「已下载」徽标条目，亦有历史 `WebDAV` 与 `在线` 条目，测试全程避开远端条目）。
   - **两种已下载入口区别**：
     - **按歌曲 ID 查盘入口（「最近播放」带「已下载」徽标条目）**：在 `657505fb` 下历史记录已剥离设备本地路径（`playMusicUrl`），点击后由播放链路按 `songId` 查询本机下载索引命中本地文件，但当前播放队列仍为混排历史列表。
     - **文件列表直点入口（「已下载」分页条目）**：列表行本身携带有效本地文件地址且设置队列为过滤失效项后的纯本地已下载列表，不会连播到外部资源。

3. **本地可用样本起播、进度推进与路线核对**：
   - **按歌曲 ID 查盘起播（「最近播放」已下载徽标项）**：点击至 `MediaSession` 首次 `PLAYING (state=3)` 上界为 `1080 ms`（`pos=65 ms`），本包 `AudioPlaybackConfiguration` 为 `state:started`；后续间隔约 `2.18 s` 采样 `pos` 由 `65 ms`（`t1=3299 ms`）推进至 `3138 ms`（`t2=5480 ms`），`trackChanged=True`，增量日志 `neteaseApi=False`、`playerErr=False`。（注：若在混排「最近播放」队列中接近曲末不暂停，`ExoPlayer` 预取下一条离线局域网 `WebDAV` 记录时会报 `HTTP 404`；曲中暂停或使用纯本地队列无此报错。）
   - **完整缓存独立起播（「已缓存」分页首条，源自原生完整缓存 ID 集）**：首次 `PLAYING` 上界 `747 ms`（`pos=0 ms`，`audioStarted=True`）；连续两次间隔约 `2.2 s` 采样 `pos` 依次为 `0 ms → 353 ms (t1=2963 ms) → 3005 ms (t2=5167 ms)`，全程 `state=3`、`audioStarted=True`、`neteaseApi=False`、`playerErr=False`。
   - **「已下载」列表直点起播（纯本地队列第 1 首）**：首次 `PLAYING` 上界 `654 ms`（`pos=41 ms`，`audioStarted=True`）；后续 `pos` 由 `41 ms`（`t1=2868 ms`）推进至 `3108 ms`（`t2=5066 ms`），`neteaseApi=False`、`playerErr=False`。
   - **路线证据边界说明**：R8 正式签名包未在 `logcat` 输出明文 `local:///` 或 `cache-hit.naiwamusic.invalid` 地址，上述本地/缓存路线由页面可见「已下载 / 已缓存」徽标、进程增量日志零在线解析请求（`neteaseApi=False`）及零播放异常共同佐证，不作超出证据的日志命中宣称。

4. **双本地样本快切后立即暂停（防抢播 / 防自复播）**：
   - 在「已下载」第 1 首播放中点击第 2 首并于 `534 ms` 发送 `KEYCODE_MEDIA_PAUSE`，连续采样超过 `3 s`（`1396 ms`、`2630 ms`、`3853 ms`、`5186 ms`）：`hijackedOld=False`（无旧曲抢播）、`selfResumed=False`（暂停后未自行复播），4 次采样全部稳定停留在新曲 `state=2 (PAUSED)`、`pos=18 ms`、`audioStarted=False`。

5. **纯本地安全队列后台媒体键切歌**：
   - 在「已下载」2 首纯本地队列在播且系统无其他媒体播放时按 `HOME` 退至桌面，发送 `KEYCODE_MEDIA_NEXT`：切换至新曲 `PLAYING` 上界 `464 ms`、`trackChanged=True`，后台连续采样 `pos` 由 `57 ms`（`t1=2518 ms`）推进至 `3040 ms`（`t2=4530 ms`），均保持 `audioStarted=True`；执行 `am start -W` 返回前台 `MainActivity` 时 `state=3`、`pos=6063 ms` 无缝衔接，随后正常暂停。

6. **真熄屏切歌与窗口失焦 ANR 异常发现**：
   - 因进场解锁态下 `dumpsys trust` 显示 `secure=False`，在纯本地队列在播态下补测 `KEYCODE_SLEEP`（实测 `wake=Asleep`）后发送 `KEYCODE_MEDIA_NEXT`。
   - **观测结果**：真熄屏下成功完成切歌（`trackChanged=True`）且观测到新曲 `state=3`、`pos=6256 ms`、`audioStarted=True`；但在熄屏锁屏过渡期（`19:53:25.909`），`exit-info` 记录到主进程 `reason=6 (ANR)`：`Input dispatching timed out (Application does not have a focused window)`（`crash` 缓冲区为 `False`），进程退出后播放随之归零，同时设备进入 `locked=True, keyguard=True` 锁屏态。按任务边界立即停止一切手机操作，未尝试解锁或重拉应用。

## 三、未验证项与观测维度区分

- **「手机音乐」（用户本机导入普通音乐）**：机内显示 `0` 首，无合格样本；按规未执行扫描导入或联网测试。
- **物理断网与人耳听感区分**：按规未切换手机 Wi-Fi/移动网络/飞行模式，亦未修改音量或录音。本报告中的「启动」指 `am start -W` 系统时间与 `AudioPlaybackConfiguration state:started` 输出流就绪，「进度推进」指 `MediaSession PlaybackState.position` 递增，均**不等同于物理断网环境或人耳扬声器实际听感验证**。
- **原曲恢复说明**：进场时播放器本就处于空闲未播放态（底部迷你栏仅展示历史远端 `WebDAV` 条目），按「只限确认本机可用的原曲、不做网络恢复播放」规则未触碰该远端曲目，退场确认系统无任何残留播放。
