# R271 同步、网络与更新复核

本地分支 `verify/review-fixes-v115`，打包代码 `5b155d94`，版本保留 1.1.5。

- 修复延迟同步导致已删除歌单重新出现的问题。WebDAV 收到错误对象或无效备份时停止写回。Supabase 清理短期限流记录时保留日配额计数。
- Electron 将 LX 沙箱和主页面的加载策略分开。实测主页面保留脚本限制，隔离页初始化和消息往返通过。
- 两条请求路径均限制本地令牌的接收地址。Android 默认禁用非本机明文 HTTP，自建服务需使用 HTTPS。iOS 初始化脚本不再嵌入钥匙串明文，按键读取受主框架与本机来源校验限制。
- Android 10 及以上检查更新文件的 SHA-256、包名、版本号及签名后才保存。旧系统或缺少可用摘要时使用项目发布页。

## 本地验证

| 验证 | 结果 |
| --- | --- |
| Android testDebugUnitTest | 47 组，434 项通过，零跳过 |
| npm run test:security | 248 项通过 |
| npm --prefix upstream run test:desktop | 138 项通过 |
| 前端类型检查、Vite、Electron 构建、LX 隔离启动 | 通过 |
| Android assembleRelease | 通过。包名 com.xiaopang.naiwamusic，版本码 10105，签名与 fab7bd73 一致，无 ABI 专用库 |
| Windows x64 NSIS 与 ZIP | 安装程序未签名。已核对归档内主程序、预加载、首页和沙箱页面。最终 ZIP 与打包目录逐文件核对 SHA-256，共 110 项 |

产物及摘要见 `releases/SHA256SUMS-5b155d94.txt`。本次只做本地自动化及构建产物检查，未安装到 vivo 或替换本机应用。后续需实机验证应用内更新、同步与自建 HTTPS 服务，iOS 需用 Xcode 跑新增断言。Netlify 和 Supabase 变更未部署，日配额清理条件只做了本地模拟验证。
