/**
 * Electron 桌面端内容安全策略 (CSP) 构建器 (E3)
 * - 生产包禁用 script-src 'unsafe-inline' / 'unsafe-eval'、禁用 object-src 与 form-action
 * - 保留本地 local:// 音频、data:/blob: 封面与落雪 srcdoc 隔离沙箱正常运行
 */

export function buildDesktopCspHeader(options?: { devOrigin?: string }): string {
  const devOrigin = options?.devOrigin ? options.devOrigin.trim() : '';
  const devWsOrigin = devOrigin
    ? devOrigin.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:')
    : '';
  const scriptSrc = devOrigin
    ? `'self' 'unsafe-inline' ${devOrigin}`
    : `'self'`;
  const connectSrc = devOrigin
    ? `'self' local: ${devOrigin} ${devWsOrigin} http://127.0.0.1:* http://localhost:* https: http:`
    : `'self' local: http://127.0.0.1:* http://localhost:* https: http:`;

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' local: data: blob: https: http:",
    "font-src 'self' data:",
    `connect-src ${connectSrc}`,
    "worker-src 'self' blob:",
    "child-src 'self' blob:",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'"
  ].join('; ');
}
