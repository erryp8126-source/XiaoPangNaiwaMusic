# R174–R176　vivo 熄屏切歌与无响应排查

2026-12-27（手机本地时间）　`verify/review-fixes-v115`　vivo V2278A / Android 13

**结果**　新包在两首已下载 WAV 的队列上完成了熄屏下一首、上一首、自然切歌、暂停、续播和快切后立即暂停。原进程保留，系统没有新增无响应、崩溃或杀进程记录。新旧两轮同时改变了代码和按键发送路径，无法单独归因。实体耳机与蓝牙车机还需分开验证。

## R174　从旧包现场判断故障类型

[上一轮现场](R173-vivo-offline-retest.md)使用 `657505fb`，熄屏后通过 `input keyevent KEYCODE_MEDIA_NEXT` 注入按键。曲目已切换，新曲进度到过 6256 ms，随后系统记录了无焦点窗口的输入超时。

| 时间 | 系统证据 |
| --- | --- |
| 19:53:11.964 | 系统开始休眠。 |
| 19:53:12.062–12.163 | MainActivity 执行暂停、失去焦点并停止。 |
| 19:53:12.588–12.657 | 屏幕关闭并显示锁屏。 |
| 19:53:21 | InputDispatcher 快照显示窗口不再可见，派发超时阈值为 8000 ms。近期有一个约 8012 ms 的按键事件，快照没有给出键码。 |
| 19:53:22.255 | `am_anr` 报告 `Application does not have a focused window`。 |
| 19:53:24.025–26.049 | 屏幕点亮，系统结束应用进程。退出原因为 6（ANR）。 |

主线程采样位于 `MessageQueue.nativePollOnce`。单次栈快照不足以判断先前是否阻塞。系统在亮屏前已报告无响应，时间线上没有证据说明播放线程死锁或主界面抢焦点。

Android 的[无焦点窗口诊断说明](https://developer.android.com/topic/performance/anrs/diagnose-and-fix-anrs)指出，按键需要目标窗口。Android 13 的 [InputShellCommand](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-13.0.0_r1/services/core/java/com/android/server/input/InputShellCommand.java#L102-L105) 经输入系统注入按键，[MediaShellCommand](https://github.com/aosp-mirror/platform_frameworks_base/blob/android-13.0.0_r1/services/core/java/com/android/server/media/MediaShellCommand.java#L110-L122) 则调用媒体服务。原测试路径可能引入了额外的焦点等待。未在用户设备上重复诱发旧的窗口超时。

### 代码修复与边界

基线 `4ba25b7`，修复提交 `f8d08624e5b8bd87adf84255f7b8071dd466858d`。

- `MainActivity` 收到新意图时仍处理小组件动作，等到真正执行 `onResume` 再进入播放前台状态。根据 [Android Activity 生命周期](https://developer.android.com/reference/android/app/Activity#onNewIntent(android.content.Intent))，新意图可能先于页面恢复到达。
- `PlaybackVisibility` 默认处于后台。每次前后台变化使旧的排队任务失效。冷启动、页面销毁和快速亮灭屏时，旧回调不会抢先消费待同步曲目。销毁旧页面只解绑它自己注册的事件接收器。
- 保留原生切歌、后台队列和媒体会话，不强行亮屏、不请求窗口焦点、不屏蔽系统错误。该修复针对可确认的生命周期时序问题，单凭旧包现场不能证明它触发了当次 ANR。

### 自动化验证

| 验证 | 结果 |
| --- | --- |
| Android 离线 `:app:testDebugUnitTest --rerun` | 本轮新生成的 45 套测试报告共 379 项，0 失败、0 跳过。其中 5 项新增测试覆盖冷启动、熄屏抢在回调前、连续前后台切换、冷重建、页面销毁。 |
| `npm run test:security` | 首轮受限网络环境 217/219，两项外部曲库用例收到双来源错误。未改代码或断言，在主机正常网络重跑 219/219，0 跳过。 |
| Vue 类型检查和 Vite 构建 | 均通过。133 个前端文件逐个核对，包内无遗漏、额外文件或内容差异。 |
| Android 离线 `:app:assembleRelease` | 通过，从本地修复提交导出源码构建。R8 映射包含本次新增的 PlaybackVisibility。 |

## R175　打包与覆盖安装

- 本地文件 `releases/小庞奶娃音乐-v1.1.5-熄屏切歌-f8d08624.apk`，8,129,191 字节。校验清单 `releases/SHA256SUMS-f8d08624.txt`。
- 包名 `com.xiaopang.naiwamusic`，1.1.5（10105），minSdk 26，targetSdk 35，通用 APK，无独立 ABI 的 .so 文件。
- 新旧 APK 签名证书 SHA-256 均为 `feb5129e24fa9cac5e325c91f0f348ecb6e8c9d70dc6e562736b6433b80134fa`。
- 20:44:22 标准覆盖安装成功，没有卸载或清数据。安装后与退出测试时均核对机内 base.apk，SHA-256 与交付文件一致，为 `c235d36c6f7652785713a26b77cbb373d1c396d6f7da8d204d2657e56c66890e`。

## R176　真机回归

冷启动系统 TotalTime 640 ms，WaitTime 646 ms。进入「我的音乐 → 已下载」核对两首本地 WAV，仅在本应用持有系统媒体按键会话、无通话、无其他音频占用时执行。初次发现已有播放时先停下并获用户确认。亮屏试跑因电脑测量脚本变量名冲突中止，已暂停播放、修正脚本并完整重跑，以下只列完成的测试。

| 场景 | 观测 |
| --- | --- |
| 亮屏退到桌面后切下一首 | 首次观测新曲播放且音频输出已启动的上界为 565 ms，进度 18 → 3080 → 6085 ms，回到前台仍为同一进程。 |
| 亮屏暂停后再次打开 | 收到新意图并恢复后，暂停位置稳定在 7461 ms，无音频输出。 |
| 熄屏下一首 | 20:49:21.163 开始休眠，21.400 主界面停止，21.777 屏灭。下一首首次观测上界 935 ms，进度 364 → 3612 → 6619 ms。发送后第 9.62 秒仍在播放。 |
| 熄屏上一首 | 首次观测上界 1125 ms，进度 259 → 6348 ms。发送后第 9.81 秒仍在播放。 |
| 熄屏自然切歌与暂停 | 未再操作就从 A 切到 B，进度 358 → 3358 ms。暂停后超过 11 秒仍停在 7786 ms。第一轮结束时进程未变，屏幕仍熄灭。 |
| 保持锁屏再续播、快切即停 | 从 7786 ms 续播，首次观测上界 328 ms。切回 A，再发下一首，108 ms 后发送暂停。约 1.7、5.8、12.3 秒三次观察均为 B、0 ms、暂停、无音频输出。 |
| 退场复核 | 设备运行时间持续递增。最后一次输入 ANR 仍为 19:53:21，窗口 ANR 仍为 19:53:22。未出现新增异常，也未观察到熄屏后主页面自行恢复。手机保持锁屏，目标应用暂停，未改变系统音量、网络或解锁设置。 |

时间上界从发送控制命令到读到曲目已变化、MediaSession 处于播放态且音频输出已启动，包含采样开销。系统位置会分段更新。没有录音或进行人耳听感测试，本轮也不衡量在线曲库起播速度。

### 后续复现方式

1. 选择至少两首本地可用曲目，核对当前设备、目标包、播放进度、应用 PID 和旧异常时间。确认无通话、无其他播放器。
2. 熄屏后确认系统 `mWakefulness=Asleep`，并从 `dumpsys media_session` 核对 `Media button session` 为目标包。若目标变更，立即停止派发。
3. 对指定设备用 `adb -s <设备> shell cmd media_session dispatch next`。上一首、暂停和继续分别用 `previous`、`pause`、`play`。熄屏测试避免通过普通窗口注入媒体键。每次检查曲目、位置、音频输出与 PID，跨过该机 8 秒超时点后再判定。
4. 复核 `dumpsys activity exit-info com.xiaopang.naiwamusic`、应用对应的系统事件及最近一次输入超时时间。对比测试前后的新增项，避免把历史记录重复计入。
5. 实体耳机或车机需另行用硬件按键测试。若实际用户场景仍可复现，保留按键方式、时间、输入焦点和对应 ANR 栈，继续定位。不要将本次两首本地样本外推到所有系统和外设。
