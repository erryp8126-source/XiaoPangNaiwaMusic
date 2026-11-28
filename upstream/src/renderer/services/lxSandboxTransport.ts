/**
 * 落雪音源脚本执行器传输层（仅在浏览器 / 原生 WebView 运行时动态加载）
 * - Android / iOS 原生壳：使用 Dedicated Worker（由 MainActivity / LocalHttpServer 对 Worker JS 响应下发严格 HTTP CSP）
 * - Web / PWA：使用 opaque 独立源沙箱 <iframe sandbox="allow-scripts">（origin === 'null'）+ 严格 meta CSP，
 *   无需依赖宿主机 HTTP 响应头即可彻底阻断动态 import() 外连、fetch/XHR/WebSocket/WebTransport 与嵌套 Worker
 */

function isNativeBridgeAvailable(): boolean {
  return typeof window !== 'undefined' && (window as any).AlgerAndroid !== undefined;
}

const IFRAME_SANDBOX_BOOTSTRAP_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' blob:; connect-src 'none'; worker-src 'none'; child-src 'none'; frame-src 'none'; img-src 'none'; object-src 'none'; base-uri 'none'">
</head>
<body>
<script type="module">
(function () {
  var sessionToken = __SESSION_TOKEN__;
  var BLOCKED_GLOBALS = [
    'fetch',
    'XMLHttpRequest',
    'WebSocket',
    'EventSource',
    'indexedDB',
    'caches',
    'BroadcastChannel',
    'importScripts',
    'Worker',
    'SharedWorker',
    'WebTransport',
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'FileReaderSync',
    'openDatabase',
    'ServiceWorkerRegistration',
    'open',
    'top',
    'opener',
    'frames'
  ];
  var BLOCKED_NAVIGATOR_KEYS = [
    'sendBeacon',
    'serviceWorker',
    'storage',
    'clipboard',
    'credentials',
    'mediaDevices',
    'geolocation'
  ];

  function lockDownObjectKeys(root, keys) {
    if (!root || typeof root !== 'object') return;
    var chain = [];
    var cur = root;
    while (cur && cur !== Object.prototype) {
      chain.push(cur);
      cur = Object.getPrototypeOf(cur);
    }
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      for (var j = 0; j < chain.length; j++) {
        var obj = chain[j];
        var desc = Object.getOwnPropertyDescriptor(obj, key);
        if (obj !== root && !desc) continue;
        if (desc && desc.configurable === false && desc.writable === false && desc.value === undefined) continue;
        try {
          Object.defineProperty(obj, key, {
            configurable: false,
            writable: false,
            value: undefined
          });
        } catch (e) {}
      }
    }
  }

  lockDownObjectKeys(globalThis, BLOCKED_GLOBALS);
  if (typeof navigator === 'object' && navigator) {
    lockDownObjectKeys(navigator, BLOCKED_NAVIGATOR_KEYS);
  }

  var requestHandler = null;
  var initialized = false;
  var requestCounter = 0;
  var activeCallIds = new Set();
  var pendingHttpCallbacks = new Map();

  function postToHost(payload) {
    window.parent.postMessage({ __lxSandboxToken: sessionToken, payload: payload }, '*');
  }

  function postLog(level, args) {
    postToHost({ type: 'log', level: level, args: args });
  }

  function createLxApi(scriptInfo) {
    return {
      version: '2.8.0',
      env: 'desktop',
      appInfo: { version: '2.8.0', versionNum: 208, locale: 'zh-cn' },
      currentScriptInfo: scriptInfo,
      EVENT_NAMES: { inited: 'inited', request: 'request', updateAlert: 'updateAlert' },
      on: function (eventName, handler) {
        if (eventName === 'request') requestHandler = handler;
      },
      send: function (eventName, data) {
        if (eventName === 'inited') {
          initialized = true;
          postToHost({ type: 'initialized', data: data });
        } else if (eventName === 'updateAlert') {
          postLog('info', ['[LxScript][updateAlert]', data]);
        }
      },
      request: function (url, options, callback) {
        var requestId = 'wreq_' + Date.now() + '_' + requestCounter++;
        var ownerCallId = activeCallIds.size === 1 ? Array.from(activeCallIds)[0] : undefined;
        pendingHttpCallbacks.set(requestId, callback);
        postToHost({ type: 'http-request', requestId: requestId, callId: ownerCallId, url: url, options: options });
        return function () {
          pendingHttpCallbacks.delete(requestId);
        };
      },
      utils: {
        buffer: {
          from: function (data) {
            return typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
          },
          bufToString: function (buf, encoding) {
            return new TextDecoder(encoding || 'utf-8').decode(buf);
          }
        },
        crypto: {
          randomBytes: function (size) {
            var bytes = new Uint8Array(Math.max(0, Number(size) || 0));
            if (bytes.length > 0 && globalThis.crypto && globalThis.crypto.getRandomValues) {
              globalThis.crypto.getRandomValues(bytes);
            }
            return bytes;
          },
          base64Encode: function (buf) {
            var arr = typeof buf === 'string' ? new TextEncoder().encode(buf) : new Uint8Array(buf);
            var bin = '';
            for (var i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
            return btoa(bin);
          },
          base64Decode: function (str) {
            var bin = atob(String(str || ''));
            var out = new Uint8Array(bin.length);
            for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
            return out;
          }
        },
        zlib: {
          inflate: async function (buffer) {
            try {
              var ds = new DecompressionStream('deflate');
              var w = ds.writable.getWriter();
              w.write(buffer);
              w.close();
              var reader = ds.readable.getReader();
              var chunks = [];
              while (true) {
                var r = await reader.read();
                if (r.done) break;
                if (r.value) chunks.push(r.value);
              }
              var total = chunks.reduce(function (a, c) { return a + c.length; }, 0);
              var res = new Uint8Array(total);
              var off = 0;
              for (var i = 0; i < chunks.length; i++) { res.set(chunks[i], off); off += chunks[i].length; }
              return res.buffer;
            } catch (e) {
              return buffer;
            }
          },
          deflate: async function (buffer) {
            try {
              var cs = new CompressionStream('deflate');
              var w = cs.writable.getWriter();
              w.write(buffer);
              w.close();
              var reader = cs.readable.getReader();
              var chunks = [];
              while (true) {
                var r = await reader.read();
                if (r.done) break;
                if (r.value) chunks.push(r.value);
              }
              var total = chunks.reduce(function (a, c) { return a + c.length; }, 0);
              var res = new Uint8Array(total);
              var off = 0;
              for (var i = 0; i < chunks.length; i++) { res.set(chunks[i], off); off += chunks[i].length; }
              return res.buffer;
            } catch (e) {
              return buffer;
            }
          }
        }
      }
    };
  }

  function resetState() {
    requestHandler = null;
    initialized = false;
    pendingHttpCallbacks.clear();
    activeCallIds.clear();
    requestCounter = 0;
  }

  async function initScript(script, scriptInfo) {
    resetState();
    lockDownObjectKeys(globalThis, BLOCKED_GLOBALS);
    if (typeof navigator === 'object' && navigator) {
      lockDownObjectKeys(navigator, BLOCKED_NAVIGATOR_KEYS);
    }
    globalThis.lx = createLxApi(scriptInfo);
    var wrapped = 'const globalThisRef = globalThis;\\nconst lx = globalThis.lx;\\n' + script + '\\nexport {};';
    var url = URL.createObjectURL(new Blob([wrapped], { type: 'text/javascript;charset=utf-8' }));
    try {
      await import(url);
      if (!initialized) {
        throw new Error('脚本未调用 lx.send(EVENT_NAMES.inited, data)');
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  window.addEventListener('message', async function (event) {
    var env = event.data;
    if (!env || env.__lxSandboxToken !== sessionToken || !env.payload) return;
    var msg = env.payload;
    if (msg.type === 'initialize') {
      try {
        await initScript(msg.script, msg.scriptInfo);
      } catch (err) {
        postToHost({ type: 'script-error', message: err && err.message ? err.message : String(err) });
      }
    } else if (msg.type === 'invoke-request') {
      if (!requestHandler) {
        postToHost({ type: 'invoke-error', callId: msg.callId, message: '脚本未注册请求处理器' });
        return;
      }
      activeCallIds.add(msg.callId);
      try {
        var result = await requestHandler(msg.payload);
        postToHost({ type: 'invoke-result', callId: msg.callId, result: result });
      } catch (err) {
        postToHost({ type: 'invoke-error', callId: msg.callId, message: err && err.message ? err.message : String(err) });
      } finally {
        activeCallIds.delete(msg.callId);
      }
    } else if (msg.type === 'http-response') {
      var cb = pendingHttpCallbacks.get(msg.requestId);
      if (!cb) return;
      pendingHttpCallbacks.delete(msg.requestId);
      if (msg.error) {
        cb(new Error(msg.error), null, null);
      } else {
        cb(null, msg.response, msg.body);
      }
    }
  });

  postToHost({ type: '__sandbox_ready__' });
})();
</script>
</body>
</html>`;

function generateSessionToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createOpaqueIframeSandboxTransport(): Worker {
  const sessionToken = generateSessionToken();
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;';
  iframe.srcdoc = IFRAME_SANDBOX_BOOTSTRAP_HTML.replace(
    '__SESSION_TOKEN__',
    JSON.stringify(sessionToken)
  );

  let ready = false;
  let terminated = false;
  const queuedMessages: any[] = [];

  const transport: any = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    postMessage(msg: any) {
      if (terminated) return;
      if (!ready || !iframe.contentWindow) {
        queuedMessages.push(msg);
        return;
      }
      iframe.contentWindow.postMessage({ __lxSandboxToken: sessionToken, payload: msg }, '*');
    },
    terminate() {
      if (terminated) return;
      terminated = true;
      queuedMessages.length = 0;
      window.removeEventListener('message', handleWindowMessage);
      iframe.remove();
    }
  };

  const handleWindowMessage = (event: MessageEvent) => {
    if (terminated || event.source !== iframe.contentWindow) return;
    const data = event.data;
    if (!data || data.__lxSandboxToken !== sessionToken || !data.payload) return;
    if (data.payload.type === '__sandbox_ready__') {
      ready = true;
      const win = iframe.contentWindow;
      if (win) {
        while (queuedMessages.length > 0) {
          const next = queuedMessages.shift();
          win.postMessage({ __lxSandboxToken: sessionToken, payload: next }, '*');
        }
      }
      return;
    }
    if (typeof transport.onmessage === 'function') {
      transport.onmessage({ data: data.payload } as MessageEvent);
    }
  };

  window.addEventListener('message', handleWindowMessage);
  (document.body || document.documentElement).appendChild(iframe);
  return transport as Worker;
}

export function createLxSandboxTransport(): Worker {
  if (isNativeBridgeAvailable()) {
    return new Worker(new URL('./workers/lxScriptSandbox.worker.ts', import.meta.url), {
      type: 'module'
    });
  }
  return createOpaqueIframeSandboxTransport();
}
