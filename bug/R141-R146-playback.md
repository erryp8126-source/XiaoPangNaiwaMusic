# R141–R146 播放起播优化、隔离解码验证与安全收尾记录

- 分支：`verify/review-fixes-v115`（基于 `4c8000b` 演进至代码基线 `90115e74`）
- 原则：全流程仅在本地离线验证与打包，未推送远端、未连接手机/ADB（vivo 曾发生内核重启，本周期暂不连机）、未访问真实音源/账号或受保护曲目、未改动鉴权/音源解析规则/试听与版本校验/最大并发上限（2）与总搜索预算。

## 1. R141 / R141b：基准口径纠正与可追溯性（`c2c5ca6`、`41532c9`）

- **代码修正**：在 `scripts/offline-coverage-benchmark.mjs` 与 `scripts/lib/coverage-benchmark-helpers.mjs` 中补齐单槽受控可取消 `timeoutMs`（合并父 `signal`、退避响应取消并释放 timer、忽略不配合取消的晚到数据）、严格拒收无 `reader` 与空流、输出不含 URL/ID/Cookie/曲名的有界脱敏逐次 `trace`（区分 `not_started` 与 `timeout`），并阻断测试导入脚本时误触发网络。
- **旧 60 首离线只读复算（`coverage-60-v115.json`，未入库）**：
  - 首块数据成功（全样本分母）：旧串行基线 `38/60 (63.3%)` 对新 2 路竞速 `49/60 (81.7%)`；3s 内 `22/60 -> 38/60`；5s 内 `35/60 -> 45/60`。
  - 按曲目严格配对：均成功 `29/60`（均值 `2959ms -> 2259ms`）、仅旧成功 `9/60`（新策略下均为约 8s timeout）、仅新成功 `20/60`、共同失败 `2/60`。
  - 缓存复测仅覆盖尾部最多 15 首，旧 JSON 仅记 P50 `234ms` / P90 `314ms` 而未记命中成功数（不补造）。
- **口径界定（重要）**：`49/60` 对 `38/60` **仅代表旧模拟首块探测（`GET Range: bytes=0-32767` 读取首个非空块）的成功统计**，不代表真机解码出声；`GET Range: bytes=0-1` 为 2 字节探针；前后策略候选来源集合不同（新策略多含 `migu/kugou/kuwo`）；旧报告无逐次请求轨迹，**不能声称 R142/R143 修复后已恢复这 9 首或任何特定真实歌曲，也不作任何覆盖率承诺**。

## 2. R142 & R143：播放器调度最小修复与假时钟同夹具对比

### R142 首个起播明确失败后的双长槽阻塞（`4f62eab`、`38e94ef`）
- 修正 `PlaybackSourceCoordinator`：不重置 `optimisticClaimed`（保持后续候选必须经 probe 校验、防并发起播），仅在首次起播明确失败且无人启动/无已验证备用、仍有另一路独立长槽在跑、仍有后续不同服务普通候补、剩余预算充足且非手工/刷新/重试/特殊源时，允许新补普通槽走既有短槽轮换，并在到期时实时复核避免在长槽提前退出时截断唯一希望。
- 同夹具离线假时钟对比（`official` 50ms 命中后 `startPlayer` 明确失败，`pyncmd`/`migu` 慢解析，`kugou` 1.9s 可用，所有 mock 遵守 `signal` 与 `timeoutMs`，并发上限 2）：
  - **8000ms 预算**：修复前 `timeout @ 8000ms` → 修复后 `playing (kugou) @ 5150ms`
  - **10000ms 预算**：修复前 `playing (kugou) @ 9900ms` → 修复后 `playing (kugou) @ 5150ms`（`-4750ms`）
  - **12000ms 预算**：修复前 `playing (kugou) @ 9900ms` → 修复后 `playing (kugou) @ 5950ms`（`-3950ms`）

### R143 首条已通过但零进度卡住时的空闲备用位单次补查（`036fc1e`、`f02f62e`）
- 修正 `awaitPendingStartWithStandby` / `pumpWorkers`：2500ms 接管窗口到达后，在零进度、`canReplacePendingStart` 为真、首轮非手工/非刷新/非重试/非预取/非特殊源、无已验证备用且无在途解析、剩余搜索预算充足、尊重冷却且去重同服务时，仅补查一个后续普通源（慢第二路在 2500ms 后退出亦可复核一次），强制 `probeUrl` 验证，同 URL/失败不接管且不重试 `#verified`；快起播/暂停/切歌/取消/有进度时清 timer 且零额外请求。
- 同夹具离线假时钟对比（8000ms 固定预算，并发上限 2）：
  - **场景 A（`official` 50ms 卡住 + `pyncmd` 200ms 空退出 + `migu` 500ms）**：`timeout @ 8000ms` → `playing (migu) @ 3250ms`（`takeovers=1`）
  - **场景 B（普通源 `pyncmd` 验过卡住 + `migu` 300ms 空退出 + `kugou` 500ms）**：`timeout @ 8000ms` → `playing (kugou) @ 3300ms`（`takeovers=1`）
  - **场景 C（`official` 50ms 卡住 + `pyncmd` 2800ms 慢空退出 + `migu` 500ms）**：`timeout @ 8000ms` → `playing (migu) @ 3500ms`（`takeovers=1`）

## 3. R144：隔离无头 Chromium 真实解码与取消验证（纯实验，未改仓）

- 使用 `esbuild` 打包仓库真实 `playbackSourceCoordinator.ts`，在独立临时 profile、严格断外网回环且静音的本机无头 Chromium（`chrome.exe --headless=new`）中，以内存合成无版权 440Hz/660Hz PCM WAV 及 900KB 非法垃圾字节进行 6 项实测，**6/6 通过**：
  1. **S1 正常快播**：`official` 613ms，`firstChunkBytes=32768`、`playing=true`、`currentTime 0→0.0803s`、`pcmRms=0.3524`、`445Hz`、零多余补查。
  2. **S2 垃圾字节反例**：原始首块收到 `32768` 非空字节且 2 字节 Range 探针通过，但真实解码拒收（`errorCode=4`，`playing=false`，`currentTimeDelta=0`，`pcmRms=0`），证实收到字节不等同于可听。
  3. **S3 坏首源切换备用**：`official` 垃圾 WAV 解码失败后切 `migu` 254ms 真实解码 `656Hz / RMS 0.3543`（并发≤2）。
  4. **S4 取消/快切防迟到抢播**：曲目 A 在 100ms 取消、420ms 迟到返回但 `trackAStartCalled=false`；曲目 B 保持唯一音频且 `currentTime` 持续推进至 `0.5834s`（`656Hz`）。
  5. **S5 R143 模拟原生零进度→补查→浏览器解码**：2544ms 触发单次补查 `migu` → 2 字节探针通过 → 2703ms 接管 → 2807ms 浏览器真实解码 `656Hz / RMS 0.3538`。
  6. **S6 暂停/切歌守卫**：启动中暂停或切歌后等待超 2.5s，`backfillCallsAfter2500ms=0`。
- **局限**：S5 仅模拟 Android 原生零进度回调并由桌面无头 Chromium 解码，**不是 Android/vivo 真机或原生 ExoPlayer 实测**；全为合成 WAV，未访问真实音源。

## 4. R145 & R145b：安卓 QQ 官方网页登录外部跳转收紧（`9fcc50e`、`3521876`、`90115e74`）

- 在 `QqWebLoginActivity.kt` 中收敛 `shouldOverrideUrlLoading` 为统一可测策略：白名单官方 HTTPS 原样走 WebView；外部应用跳转仅限主框架；直接 scheme 固定绑包（`wtloginmqq/mqq/mqqapi/mqqopensdkapi -> com.tencent.mobileqq`、`tim -> com.tencent.tim`、`weixin -> com.tencent.mm`）；`intent:` 严格校验白名单包、非空分层 data、匹配 `data.scheme`，拦截无 data/无包/错包/MIME `type=`/`SEL`/非 `ACTION_VIEW`；统一重建干净 `ACTION_VIEW + CATEGORY_BROWSABLE + setPackage + FLAG_ACTIVITY_NEW_TASK`，绝不透传源 action/extras/flags/component/selector/回退网址、绝不降级隐式打开、不打印授权参数。
- R145b 复现并修复 `intent://login#Intent;end` 因 `#Intent;` 与 `;end` 共用分号导致的 `StringIndexOutOfBoundsException`（在 `substring` 前校验 `directiveEnd <= directiveStart` 返回 `null`）。
- **明确边界**：本项仅收紧客户端跳转安全，**不宣称已修复 QQ 上游 HTTP 403 或登录风控**；预缓存原有实时网络守卫保持未动。

## 5. 离线测试与本地验证包汇总（代码基线 `90115e74`）

### 离线测试全量结果
- 根安全与行为测试 `npm run test:security`：**203/203 通过**（0 跳过，含 `offline-coverage-benchmark.test.mjs` 9/9 及 R142/R143 回归）
- Android 单元测试 `:app:testDebugUnitTest --rerun --offline`：**42 suites / 351 tests / 351 通过**（0 失败、0 跳过，含 `QqWebLoginActivityTest` 7/7）
- 桌面单测 `npm --prefix upstream run test:desktop`：**89/89 通过**（0 跳过）
- 类型检查 `npm --prefix upstream run typecheck`：**通过**（`typecheck:node` + `typecheck:web`）
- `git diff --check 4c8000b HEAD`：**通过**

### 本地构建产物（均存 `releases/`，未入 Git、未覆盖既有旧包）
1. **Android 正式签名通用 Release APK**（R145b 隔离构建，全新前端 `vite build` 133 文件与 APK 内 `assets/www/` 133/133 SHA-256 一致）：
   - 路径：`releases/小庞奶娃音乐-v1.1.5-起播优化-90115e74.apk`
   - 字节数：`8,109,765` bytes
   - SHA-256：`438a171c785cc2f8e2922dd7d79e96023ecd2d9088605c579506327670040549`
   - 校验：`com.xiaopang.naiwamusic` / `versionCode=10105` / `versionName=1.1.5` / `universal (no native .so)`；`apksigner verify` 通过，证书 SHA-256 `feb5129e24fa9cac5e325c91f0f348ecb6e8c9d70dc6e562736b6433b80134fa` 与参考包 `ef3fc502` 一致（注：**签名校验通过仅表示包体签名有效，不等同于真机安装或实测成功**）。
2. **Windows x64 本地验证包**（R146 隔离离线构建，沿用本地缓存 `electron-v40.10.6-win32-x64.zip`，仅作本地回归验证，不作为公开分发包）：
   - 安装包：`releases/XiaoPangNaiwaMusic-v1.1.5-90115e74-win-x64-setup.exe`
     - 字节数：`117,617,054` bytes
     - SHA-256：`1be7b28a005a24931979726a0e534540216614ff8db4d2b309ce2e78be60e687`
     - 校验：PE `x86` NSIS 引导器（v1.1.5）、`7za t` 完整通过、Authenticode 状态 `NotSigned`（本地未签名）。
   - 免安装便携包：`releases/XiaoPangNaiwaMusic-v1.1.5-90115e74-win-x64-portable.zip`
     - 字节数：`156,549,848` bytes
     - SHA-256：`ce429559989ef5be92692a9cdef821057b9e433941db92e90eb01442d14d52a2`
     - 校验：95 个 ZIP 条目全量完整性通过；内含 `XiaoPangNaiwaMusic.exe`（PE `x64`、v1.1.5、未做发布者代码签名）及 `resources/app.asar`（`15a02e32...`，`out/` 135/135 与本次 `electron-vite build` 逐文件 SHA-256 一致且含 R142/R143 渲染层标记）。

## 6. 后续建议（下一阶段单独执行）

1. **真机与代表样本实测**：待 vivo 设备确认稳定并由用户决定连接后，再按真机实测流程独立验证安装、起播、切歌取消、零进度接管与 QQ 网页登录拉起行为，并用带 R141 脱敏 `trace` 的新基准收集有代表性的可对比样本。
2. **桌面依赖与运行时升级**：Electron 运行时版本升级与 Windows 正式签名发布需另立独立轮次验证，不与本轮本地回归包混用。
