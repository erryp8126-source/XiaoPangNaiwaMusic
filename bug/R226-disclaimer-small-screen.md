# R226 ·《使用须知》小屏、横屏与大字号布局修复及双端包复测

2026 年 12 月 29 日（北京时间）。本地分支 `verify/review-fixes-v115`，代码修复与打包基于 `395a7e0b08d96c7fe707b6c85496b06051e40494`（接续 [R215–R225 验收记录](R215-R225-queue-startup-delivery.md)）。

## 问题与改动

R224 在 `480 × 800 @ 240dpi`（折合 `320 × 533` CSS 像素）首帧中观察到《使用须知》操作按钮落在可见区域下方。`r226small` 在修复前对 `e8e4461d` 跑 12 组视口、语种与字号组合，7/12 未通过（`320×533 zh-CN/en-US`、`360×800 zh-CN 125%`、`640×320 zh-CN`、`844×390 zh-CN`、`568×320 ja-JP`、`360×640 ko-KR`），原因为整张卡片设置 `overflow-y-auto` 使标题和底部按钮随正文滚动，且遮罩未计入上下安全区边距。

`395a7e0b` 修改 [DisclaimerModal.vue](../upstream/src/renderer/components/common/DisclaimerModal.vue) 并新增组件回归测试 [disclaimer-modal.test.mjs](../upstream/scripts/disclaimer-modal.test.mjs)：

- 遮罩层按 `max(var(--safe-area-inset-*), env(safe-area-inset-*))` 预留上下左右安全区内边距，卡片 `max-height: 100%` 严格限制在安全区内。
- 卡片改为 `flex-col overflow-hidden`，顶部装饰条、标题与底部双按钮区 `shrink-0` 固定不滚动，仅中间正文区 `flex-1 min-h-0 overflow-y-auto overflow-x-hidden` 独立纵向滚动，文本项带 `min-w-0 break-words` 防止横向溢出。
- 双按钮统一保证 `min-height: 46px`（满足 `>= 44px` 触控高度），主按钮过渡由 `transition-all` 收窄为 `transition-transform`，避免根字号或视口切换时发生布局过渡漂移；窄屏（`<= 380px`）与矮屏横屏（`max-height: 500px` 且 `min-width: 480px`）下自动收紧间距并将横屏双按钮横向并排。

## 12 场景前后对照

从新构建的 Android 签名 APK（`assets/www`）与 Windows 免安装包（`resources/app.asar`）分别直接提取生产页面，在同一离线无界面浏览器中按 `r226small/integration.js` 的 12 组参数逐项实测，不预写且不触发同意状态（`noConsent: true`）：

| 场景 | 修复前（`e8e4461d`） | 修复后（`395a7e0b` Android / Desktop） | 按钮首屏可见与触达 | 最小按钮高 | 正文视口高 / 可滚动量 | 按钮固定 |
| --- | --- | --- | --- | ---: | ---: | --- |
| `320x533 zh-CN` | 未通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 274 / 93 px | `true` |
| `360x640 zh-CN` | 通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 322 / 0 px | `true` |
| `390x844 zh-CN` | 通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 307 / 0 px | `true` |
| `412x900 zh-CN` | 通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 307 / 0 px | `true` |
| `360x800 zh-CN 125%` | 未通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 49 px | 495 / 20 px | `true` |
| `640x320 zh-CN` | 未通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 52 px | 159 / 51 px | `true` |
| `844x390 zh-CN` | 未通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 52 px | 210 / 0 px | `true` |
| `1366x768 zh-CN` | 通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 284 / 0 px | `true` |
| `320x533 en-US` | 未通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 274 / 252 px | `true` |
| `568x320 ja-JP` | 未通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 52 px | 177 / 114 px | `true` |
| `360x640 ko-KR` | 未通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 381 / 32 px | `true` |
| `360x780 zh-Hant` | 通过 | 通过 / 通过 | `[true, true]` / `[true, true]` | 46 px | 299 / 0 px | `true` |

两端各 **12/12 全部通过**，首段与滚到底后的末段正文均在正文视口内完整可见（`first: true`、`last: true`），横向溢出均为 `0 px`，全程无脚本报错。

## 回归与本地交付包

- 自动化测试：安全与播放回归 231 项、桌面及前端组件回归 109 项（含新增 3 项须知弹窗测试），以及 `typecheck:node` / `typecheck:web` 全部通过，失败与跳过均为 0。
- 离线打包与校验：临时构建目录均已在 `finally` 清理，旧版发布包未被覆盖。

| 本机 releases 目录下的文件 | 字节 | SHA-256 |
| --- | ---: | --- |
| `小庞奶娃音乐-v1.1.5-小屏须知与起播-395a7e0b.apk` | 8,140,938 | `3fea52dee08a43413a6ad24c3f181b437d0b11889e903f9a9aa79fc58c9b57f5` |
| `XiaoPangNaiwaMusic-v1.1.5-395a7e0b-win-x64-setup.exe` | 117,631,497 | `e48fd2f87e78f0e75e2457361c59f293b1d6eec0e625294380f417d79901f922` |
| `XiaoPangNaiwaMusic-v1.1.5-395a7e0b-win-x64-portable.zip` | 156,567,702 | `4b5d7b505ca3c86446c0b29fc3d84fdc681ba719d6859f6def821aab27349076` |

- Android 包名 `com.xiaopang.naiwamusic`、版本 `1.1.5 (10105)`、v2 签名证书（`feb5129e...`）及 14 项权限与 `f206ee56` 一致，APK 内 133 个网页资源与 Vite 产物逐字节一致，无实验标记。
- Windows x64 安装包与免安装包的 `XiaoPangNaiwaMusic.exe` 及 `resources/app.asar` 载荷逐字节一致，`app.asar` 内 135 个输出文件与 `electron-vite` 构建产物完全匹配。
- 校验摘要见 `releases/SHA256SUMS-395a7e0b.txt`，原始复测数据保存在 `.codex-attachments/qa-weak-recovery/r226after/`（`integration-android.json`、`integration-desktop.json`、`apk-report.json`、`asar-check.json`），仅保存在本地，未连接真机、未推送或发版。
