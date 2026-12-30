/**
 * 落雪音源脚本执行器传输层（仅在浏览器 / 原生 WebView 运行时动态加载）
 * - Android / iOS 原生壳：使用 Dedicated Worker（由 MainActivity / LocalHttpServer 对 Worker JS 响应下发严格 HTTP CSP）
 * - Web / PWA：使用 opaque 独立源沙箱 <iframe sandbox="allow-scripts">（origin === 'null'）+ 严格 meta CSP，
 *   并通过 blob: ESM 延迟注入完整 crypto-js / jsencrypt（与 lxCrypto.ts 100% 对等），
 *   在不放宽 CSP 与隔离的前提下完整支持 md5 / sha1 / sha256 / AES / RSA / randomBytes / Base64 / zlib。
 * - 注意：Web / PWA 端若音源脚本在同线程 opaque iframe 内陷入同步死循环（如 while(true){}），
 *   页面主线程会卡死，无法在页面内依赖定时器中断恢复；宿主会在每次执行脚本前同步写入 localStorage 哨兵，
 *   并在脚本交还控制权（exec-yielded）时清除；刷新或下次启动检测到残留哨兵时将自动停用该音源。
 */

// @ts-ignore Vite raw asset import for lazy sandbox crypto injection
import cryptoJsBundleRaw from 'crypto-js/crypto-js.js?raw';
// @ts-ignore Bypass jsencrypt exports map via relative node_modules path for single-file UMD injection
import jsEncryptBundleRaw from '../../../node_modules/jsencrypt/bin/jsencrypt.min.js?raw';

function isNativeBridgeAvailable(): boolean {
  return typeof window !== 'undefined' && (window as any).AlgerAndroid !== undefined;
}

const IFRAME_SANDBOX_BOOTSTRAP_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; connect-src 'none'; worker-src 'none'; child-src 'none'; frame-src 'none'; img-src 'none'; object-src 'none'; base-uri 'none'">
</head>
<body>
<script>
(function () {
  var sessionToken = __SESSION_TOKEN__;
  if (window.parent === window || !sessionToken) return;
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
  var cryptoInitialized = false;
  var lxCryptoApi = null;

  function postToHost(payload) {
    window.parent.postMessage({ __lxSandboxToken: sessionToken, payload: payload }, '*');
  }

  function postLog(level, args) {
    postToHost({ type: 'log', level: level, args: args });
  }

  async function loadUmdFromBlob(rawCode, exportExpr, fallbackResolve) {
    var wrapped =
      'const module = { exports: {} };\\n' +
      'const exports = module.exports;\\n' +
      'const define = undefined;\\n' +
      '(function (module, exports, define) {\\n' +
      String(rawCode || '') +
      '\\n}).call(globalThis, module, exports, define);\\n' +
      exportExpr;
    var url = URL.createObjectURL(new Blob([wrapped], { type: 'text/javascript;charset=utf-8' }));
    try {
      var mod = await import(url);
      return mod && mod.default;
    } catch (importErr) {
      if (typeof fallbackResolve !== 'function') {
        throw importErr;
      }
      var module = { exports: {} };
      var exports = module.exports;
      var fn = new Function('module', 'exports', 'define', String(rawCode || ''));
      fn.call(globalThis, module, exports, undefined);
      return fallbackResolve(module.exports);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function createLxCryptoApi(CryptoJS, JSEncrypt) {
    function bytesToWordArray(bytes) {
      var words = [];
      for (var i = 0; i < bytes.length; i += 4) {
        words.push(
          ((bytes[i] || 0) << 24) |
          ((bytes[i + 1] || 0) << 16) |
          ((bytes[i + 2] || 0) << 8) |
          (bytes[i + 3] || 0)
        );
      }
      return CryptoJS.lib.WordArray.create(words, bytes.length);
    }

    function toWordArray(input) {
      if (typeof input === 'string') return CryptoJS.enc.Utf8.parse(input);
      if (input instanceof Uint8Array) return bytesToWordArray(input);
      if (input instanceof ArrayBuffer) return bytesToWordArray(new Uint8Array(input));
      if (ArrayBuffer.isView(input)) {
        return bytesToWordArray(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
      }
      return input;
    }

    function toBytes(input) {
      if (typeof input === 'string') return new TextEncoder().encode(input);
      if (input instanceof Uint8Array) return input;
      if (input instanceof ArrayBuffer) return new Uint8Array(input);
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }

    function wordArrayToBytes(wordArray) {
      var words = Array.isArray(wordArray && wordArray.words) ? wordArray.words : [];
      var rawSigBytes = Number(wordArray && wordArray.sigBytes !== undefined ? wordArray.sigBytes : 0);
      var clampedBytes = Math.max(0, Math.min(Number.isFinite(rawSigBytes) ? rawSigBytes : 0, words.length * 4));
      var result = new Uint8Array(clampedBytes);
      for (var i = 0; i < clampedBytes; i++) {
        result[i] = (words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
      }
      return result;
    }

    function bytesToBinaryString(bytes) {
      var chunkSize = 0x8000;
      var out = '';
      for (var i = 0; i < bytes.length; i += chunkSize) {
        out += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
      }
      return out;
    }

    function bytesToHex(bytes) {
      var out = '';
      for (var i = 0; i < bytes.length; i++) {
        out += bytes[i].toString(16).padStart(2, '0');
      }
      return out;
    }

    function hexToBytes(hex) {
      var clean = hex.length % 2 === 0 ? hex : '0' + hex;
      var out = new Uint8Array(clean.length / 2);
      for (var i = 0; i < out.length; i++) {
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) & 0xff;
      }
      return out;
    }

    function getModeFromString(mode) {
      var raw = String(mode || '').trim().toLowerCase();
      var suffix = raw.indexOf('-') !== -1 ? raw.split('-').pop() || raw : raw;
      switch (suffix) {
        case 'cbc': return CryptoJS.mode.CBC;
        case 'cfb': return CryptoJS.mode.CFB;
        case 'ctr': return CryptoJS.mode.CTR;
        case 'ofb': return CryptoJS.mode.OFB;
        case 'ecb': return CryptoJS.mode.ECB;
        default: return CryptoJS.mode.CBC;
      }
    }

    return {
      md5: function (str) {
        return CryptoJS.MD5(str).toString();
      },
      sha1: function (str) {
        return CryptoJS.SHA1(str).toString();
      },
      sha256: function (str) {
        return CryptoJS.SHA256(str).toString();
      },
      randomBytes: function (size) {
        var array = new Uint8Array(Math.max(0, Number(size) || 0));
        if (array.length > 0 && globalThis.crypto && globalThis.crypto.getRandomValues) {
          globalThis.crypto.getRandomValues(array);
        }
        return bytesToHex(array);
      },
      aesEncrypt: function (buffer, mode, key, iv) {
        var wordArray = toWordArray(buffer);
        var keyWordArray = toWordArray(key);
        var modeObj = getModeFromString(mode);
        var options = { mode: modeObj, padding: CryptoJS.pad.Pkcs7 };
        if (modeObj !== CryptoJS.mode.ECB && iv !== undefined && iv !== null) {
          options.iv = toWordArray(iv);
        }
        var encrypted = CryptoJS.AES.encrypt(wordArray, keyWordArray, options);
        return wordArrayToBytes(encrypted.ciphertext);
      },
      aesDecrypt: function (buffer, mode, key, iv) {
        var ciphertext = toWordArray(buffer);
        var keyWordArray = toWordArray(key);
        var modeObj = getModeFromString(mode);
        var cipherParams = CryptoJS.lib.CipherParams.create({ ciphertext: ciphertext });
        var options = { mode: modeObj, padding: CryptoJS.pad.Pkcs7 };
        if (modeObj !== CryptoJS.mode.ECB && iv !== undefined && iv !== null) {
          options.iv = toWordArray(iv);
        }
        var decrypted = CryptoJS.AES.decrypt(cipherParams, keyWordArray, options);
        return wordArrayToBytes(decrypted);
      },
      rsaEncrypt: function (buffer, publicKey) {
        var encrypt = new JSEncrypt();
        encrypt.setPublicKey(publicKey);
        var rsaKey = encrypt.getKey && encrypt.getKey();
        if (!rsaKey || !rsaKey.n || typeof rsaKey.doPublic !== 'function') {
          throw new Error('Invalid RSA public key');
        }
        var plainBytes = toBytes(buffer);
        var modulusByteLen = (rsaKey.n.bitLength() + 7) >> 3;
        if (plainBytes.length > modulusByteLen - 11) {
          throw new Error('Message too long for RSA');
        }
        var padded = new Uint8Array(modulusByteLen);
        padded[0] = 0x00;
        padded[1] = 0x02;
        var psLen = modulusByteLen - plainBytes.length - 3;
        var randBuf = new Uint8Array(psLen);
        globalThis.crypto.getRandomValues(randBuf);
        for (var i = 0; i < psLen; i++) {
          var b = randBuf[i];
          while (b === 0) {
            var single = new Uint8Array(1);
            globalThis.crypto.getRandomValues(single);
            b = single[0];
          }
          padded[2 + i] = b;
        }
        padded[2 + psLen] = 0x00;
        padded.set(plainBytes, 3 + psLen);
        var BigIntCtor = rsaKey.n.constructor;
        var m = new BigIntCtor(bytesToHex(padded), 16);
        var c = rsaKey.doPublic(m);
        if (!c) throw new Error('RSA encryption failed');
        var cHex = String(c.toString(16)).padStart(modulusByteLen * 2, '0').slice(-(modulusByteLen * 2));
        return hexToBytes(cHex);
      },
      rsaDecrypt: function (buffer, privateKey) {
        var decrypt = new JSEncrypt();
        decrypt.setPrivateKey(privateKey);
        var rsaKey = decrypt.getKey && decrypt.getKey();
        if (!rsaKey || !rsaKey.n || !rsaKey.d || typeof rsaKey.doPrivate !== 'function') {
          throw new Error('Invalid RSA private key');
        }
        var cipherBytes = toBytes(buffer);
        var modulusByteLen = (rsaKey.n.bitLength() + 7) >> 3;
        if (cipherBytes.length === 0 || cipherBytes.length > modulusByteLen) {
          throw new Error('RSA decryption failed');
        }
        var BigIntCtor = rsaKey.n.constructor;
        var c = new BigIntCtor(bytesToHex(cipherBytes), 16);
        var m = rsaKey.doPrivate(c);
        if (!m) throw new Error('RSA decryption failed');
        var mHex = String(m.toString(16)).padStart(modulusByteLen * 2, '0').slice(-(modulusByteLen * 2));
        var padded = hexToBytes(mHex);
        if (padded.length !== modulusByteLen || padded[0] !== 0x00 || padded[1] !== 0x02) {
          throw new Error('RSA decryption failed');
        }
        var sepIdx = padded.indexOf(0x00, 2);
        if (sepIdx < 10) {
          throw new Error('RSA decryption failed');
        }
        return padded.slice(sepIdx + 1);
      },
      base64Encode: function (data) {
        return btoa(bytesToBinaryString(toBytes(data)));
      },
      base64Decode: function (str) {
        var bin = atob(String(str || ''));
        var out = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
      }
    };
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
        crypto: lxCryptoApi,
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
    globalThis.__lxScriptExecStarted = false;
    var wrapped =
      'globalThis.__lxScriptExecStarted = true;\\n' +
      'const globalThisRef = globalThis;\\nconst lx = globalThis.lx;\\n' +
      script +
      '\\nexport {};';
    var url = URL.createObjectURL(new Blob([wrapped], { type: 'text/javascript;charset=utf-8' }));
    try {
      try {
        await import(url);
      } catch (importErr) {
        if (globalThis.__lxScriptExecStarted) {
          throw importErr;
        }
        var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        var fallbackRunner = new AsyncFunction('globalThisRef', 'lx', String(script || ''));
        await fallbackRunner(globalThis, globalThis.lx);
      }
      if (!initialized) {
        throw new Error('脚本未调用 lx.send(EVENT_NAMES.inited, data)');
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  window.addEventListener('message', async function (event) {
    if (event.source !== window.parent) return;
    var env = event.data;
    if (!env || env.__lxSandboxToken !== sessionToken || !env.payload) return;
    var msg = env.payload;
    if (msg.type === '__init_crypto__') {
      if (cryptoInitialized) return;
      cryptoInitialized = true;
      try {
        var CryptoJSMod = await loadUmdFromBlob(
          msg.cryptoJsSource,
          'export default module.exports;',
          function (exp) { return exp; }
        );
        var JSEncryptMod = await loadUmdFromBlob(
          msg.jsEncryptSource,
          'const exp = module.exports; export default (exp && (exp.JSEncrypt || exp.default)) || exp || globalThis.JSEncrypt;',
          function (exp) { return (exp && (exp.JSEncrypt || exp.default)) || exp || globalThis.JSEncrypt; }
        );
        lxCryptoApi = createLxCryptoApi(CryptoJSMod, JSEncryptMod);
        postToHost({ type: '__sandbox_ready__' });
      } catch (err) {
        postToHost({ type: 'script-error', message: '沙箱加密组件加载失败: ' + (err && err.message ? err.message : String(err)) });
      }
    } else if (msg.type === 'initialize') {
      try {
        if (!lxCryptoApi) {
          throw new Error('沙箱加密模块尚未就绪');
        }
        await initScript(msg.script, msg.scriptInfo);
      } catch (err) {
        postToHost({ type: 'script-error', message: err && err.message ? err.message : String(err) });
      } finally {
        postToHost({ type: 'exec-yielded', phase: 'init' });
      }
    } else if (msg.type === 'invoke-request') {
      if (!requestHandler) {
        postToHost({ type: 'exec-yielded', phase: 'invoke', callId: msg.callId });
        postToHost({ type: 'invoke-error', callId: msg.callId, message: '脚本未注册请求处理器' });
        return;
      }
      activeCallIds.add(msg.callId);
      try {
        var handlerPromise;
        try {
          handlerPromise = requestHandler(msg.payload);
        } finally {
          postToHost({ type: 'exec-yielded', phase: 'invoke', callId: msg.callId });
        }
        var result = await handlerPromise;
        postToHost({ type: 'invoke-result', callId: msg.callId, result: result });
      } catch (err) {
        postToHost({ type: 'invoke-error', callId: msg.callId, message: err && err.message ? err.message : String(err) });
      } finally {
        activeCallIds.delete(msg.callId);
      }
    } else if (msg.type === 'http-response') {
      var cb = pendingHttpCallbacks.get(msg.requestId);
      if (!cb) {
        postToHost({ type: 'exec-yielded', phase: 'http-callback', requestId: msg.requestId });
        return;
      }
      pendingHttpCallbacks.delete(msg.requestId);
      try {
        if (msg.error) {
          cb(new Error(msg.error), null, null);
        } else {
          cb(null, msg.response, msg.body);
        }
      } finally {
        postToHost({ type: 'exec-yielded', phase: 'http-callback', requestId: msg.requestId });
      }
    }
  });

  postToHost({ type: '__sandbox_boot__' });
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
  if (window.electron) {
    // srcdoc inherits the main page CSP. A separate sandboxed document keeps
    // the main page free of inline scripts and eval. Never put the token in a request.
    iframe.src = new URL('./lx-sandbox.html#' + sessionToken, document.baseURI).href;
  } else {
    iframe.srcdoc = IFRAME_SANDBOX_BOOTSTRAP_HTML.replace(
      '__SESSION_TOKEN__',
      JSON.stringify(sessionToken)
    );
  }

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
    if (data.payload.type === '__sandbox_boot__') {
      const win = iframe.contentWindow;
      if (win) {
        win.postMessage(
          {
            __lxSandboxToken: sessionToken,
            payload: {
              type: '__init_crypto__',
              cryptoJsSource: cryptoJsBundleRaw,
              jsEncryptSource: jsEncryptBundleRaw
            }
          },
          '*'
        );
      }
      return;
    }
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

  (transport as Worker & { __isWebOpaqueIframeSandbox?: boolean }).__isWebOpaqueIframeSandbox = true;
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
