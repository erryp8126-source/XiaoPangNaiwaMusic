import AppKit
import Foundation
import WebKit

guard CommandLine.arguments.count >= 4 else {
    fputs("Usage: verify_webkit_opaque_iframe <bootstrapHtmlPath> <cryptoJsPath> <jsEncryptPath>\n", stderr)
    fflush(stderr)
    Foundation.exit(2)
}

let bootstrapPath = CommandLine.arguments[1]
let cryptoJsPath = CommandLine.arguments[2]
let jsEncryptPath = CommandLine.arguments[3]

let bootstrapHtml: String
let cryptoJsSource: String
let jsEncryptSource: String
do {
    bootstrapHtml = try String(contentsOfFile: bootstrapPath, encoding: .utf8)
    cryptoJsSource = try String(contentsOfFile: cryptoJsPath, encoding: .utf8)
    jsEncryptSource = try String(contentsOfFile: jsEncryptPath, encoding: .utf8)
} catch {
    fputs("Failed to read input files: \(error)\n", stderr)
    fflush(stderr)
    Foundation.exit(2)
}

let testLxScript = #"""
var packedVal = 0;
eval(function(p,a,c,k,e,d){e=function(c){return c};if(!''.replace(/^/,String)){while(c--){d[c]=k[c]||c}k=[function(e){return d[e]}];e=function(){return'\\w+'};c=1};while(c--){if(k[c]){p=p.replace(new RegExp('\\b'+e(c)+'\\b','g'),k[c])}}return p}('0=1;',2,2,'packedVal|42'.split('|'),0,{}));
var fnVal = new Function('return 45 + 54')();
var md5Hex = lx.utils.crypto.md5('hello');
var cipher = lx.utils.crypto.aesEncrypt('hello-aes', 'aes-128-cbc', '1234567890123456', '6543210987654321');
var plainBuf = lx.utils.crypto.aesDecrypt(cipher, 'aes-128-cbc', '1234567890123456', '6543210987654321');
var plainText = lx.utils.buffer.bufToString(plainBuf, 'utf-8');

async function checkBlocked(fn) {
  try {
    await fn();
    return false;
  } catch (e) {
    return true;
  }
}

lx.on(lx.EVENT_NAMES.request, async function (payload) {
  var attacks = {
    fetch: await checkBlocked(function () { return fetch('https://example.com/'); }),
    xhr: await checkBlocked(function () { var x = new XMLHttpRequest(); x.open('GET', 'https://example.com/'); }),
    worker: await checkBlocked(function () { return new Worker('x.js'); }),
    sharedWorker: await checkBlocked(function () { return new SharedWorker('x.js'); }),
    webTransport: await checkBlocked(function () { return new WebTransport('https://example.com/'); }),
    dynImport: await checkBlocked(function () { return import('https://example.com/x.js'); }),
    fnImport: await checkBlocked(function () { return (new Function("return import('https://example.com/x.js')"))(); }),
    parentDom: await checkBlocked(function () { parent.document.title = 'pwn'; }),
    evalFetch: await checkBlocked(function () { return eval("fetch('https://example.com/')"); })
  };
  var allAttacksBlocked = Object.keys(attacks).every(function (k) { return attacks[k] === true; });

  var proxyUrl = await new Promise(function (resolve, reject) {
    lx.request('https://api.example.test/song', { method: 'GET' }, function (err, resp, body) {
      if (err) {
        reject(err);
        return;
      }
      resolve(body && body.url ? String(body.url) : '');
    });
  });

  return {
    evalVal: packedVal,
    fnVal: fnVal,
    md5Ok: md5Hex === '5d41402abc4b2a76b9719d911017c592',
    aesRoundTripOk: plainText === 'hello-aes',
    proxyUrl: proxyUrl,
    allAttacksBlocked: allAttacksBlocked,
    attacks: attacks
  };
});

lx.send(lx.EVENT_NAMES.inited, {
  sources: {
    kw: { type: 'music', actions: ['musicUrl'], qualitys: ['128k'] }
  }
});
"""#

let payloadObj: [String: String] = [
    "bootstrapHtml": bootstrapHtml,
    "cryptoJsSource": cryptoJsSource,
    "jsEncryptSource": jsEncryptSource,
    "testLxScript": testLxScript
]

guard let payloadJsonData = try? JSONSerialization.data(withJSONObject: payloadObj, options: []) else {
    fputs("Failed to serialize JSON payload\n", stderr)
    fflush(stderr)
    Foundation.exit(2)
}
let payloadBase64 = payloadJsonData.base64EncodedString()

let harnessHtml = #"""
<!doctype html>
<html>
<head><meta charset="utf-8"><title>WebKit Opaque Iframe Harness</title></head>
<body>
<script>
(function () {
  function reportToNative(obj) {
    window.webkit.messageHandlers.webkitProbe.postMessage(JSON.stringify(obj));
  }

  function decodeBase64Utf8(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder('utf-8').decode(bytes);
  }

  window.addEventListener('error', function (ev) {
    reportToNative({ type: 'fatal', message: 'window.error: ' + (ev && ev.message ? ev.message : String(ev)) });
  });

  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev && ev.reason;
    reportToNative({ type: 'fatal', message: 'unhandledrejection: ' + (r && r.message ? r.message : String(r)) });
  });

  function runPhase1(payload) {
    return new Promise(function (resolve, reject) {
      var token = 'wk_tok_' + Math.random().toString(36).slice(2);
      var iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      var result = {
        sandboxReady: false,
        scriptInited: false,
        evalVal: 0,
        fnVal: 0,
        md5Ok: false,
        aesRoundTripOk: false,
        proxyUrl: '',
        allAttacksBlocked: false,
        attacks: {}
      };
      var settled = false;
      function cleanup() {
        window.removeEventListener('message', onMsg);
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      }
      function fail(msg) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(msg));
      }
      function succeed() {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      }

      function onMsg(event) {
        if (event.source !== iframe.contentWindow) return;
        var env = event.data;
        if (!env || env.__lxSandboxToken !== token || !env.payload) return;
        var msg = env.payload;
        if (msg.type === '__sandbox_boot__') {
          iframe.contentWindow.postMessage({
            __lxSandboxToken: token,
            payload: {
              type: '__init_crypto__',
              cryptoJsSource: payload.cryptoJsSource,
              jsEncryptSource: payload.jsEncryptSource
            }
          }, '*');
        } else if (msg.type === '__sandbox_ready__') {
          result.sandboxReady = true;
          iframe.contentWindow.postMessage({
            __lxSandboxToken: token,
            payload: {
              type: 'initialize',
              script: payload.testLxScript,
              scriptInfo: { name: 'WebKitProbe', version: '1.0.0' }
            }
          }, '*');
        } else if (msg.type === 'initialized') {
          result.scriptInited = true;
          iframe.contentWindow.postMessage({
            __lxSandboxToken: token,
            payload: {
              type: 'invoke-request',
              callId: 'c1',
              payload: { source: 'kw', action: 'musicUrl', info: {} }
            }
          }, '*');
        } else if (msg.type === 'http-request') {
          iframe.contentWindow.postMessage({
            __lxSandboxToken: token,
            payload: {
              type: 'http-response',
              requestId: msg.requestId,
              response: { statusCode: 200 },
              body: { url: 'https://cdn.example.test/ok.mp3' }
            }
          }, '*');
        } else if (msg.type === 'invoke-result') {
          var r = msg.result || {};
          result.evalVal = Number(r.evalVal || 0);
          result.fnVal = Number(r.fnVal || 0);
          result.md5Ok = Boolean(r.md5Ok);
          result.aesRoundTripOk = Boolean(r.aesRoundTripOk);
          result.proxyUrl = String(r.proxyUrl || '');
          result.allAttacksBlocked = Boolean(r.allAttacksBlocked);
          result.attacks = r.attacks || {};
          succeed();
        } else if (msg.type === 'script-error' || msg.type === 'invoke-error') {
          fail('Phase1 ' + msg.type + ': ' + (msg.message || 'unknown'));
        }
      }

      window.addEventListener('message', onMsg);
      iframe.srcdoc = payload.bootstrapHtml.replace('__SESSION_TOKEN__', JSON.stringify(token));
      document.body.appendChild(iframe);
    });
  }

  function runPhase2() {
    return new Promise(function (resolve, reject) {
      var token2 = 'wk_p2_' + Math.random().toString(36).slice(2);
      var iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');

      var lastTick = performance.now();
      var maxParentGapMs = 0;
      var tickCount = 0;
      var timer = setInterval(function () {
        var now = performance.now();
        var gap = now - lastTick;
        if (gap > maxParentGapMs) maxParentGapMs = gap;
        lastTick = now;
        tickCount += 1;
      }, 20);

      var settled = false;
      function cleanup() {
        clearInterval(timer);
        window.removeEventListener('message', onMsg);
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
      }

      function onMsg(event) {
        if (event.source !== iframe.contentWindow) return;
        var data = event.data;
        if (!data || data.__phase2Token !== token2 || data.type !== '__phase2_done__') return;
        if (settled) return;
        settled = true;
        var finalGap = performance.now() - lastTick;
        if (finalGap > maxParentGapMs) maxParentGapMs = finalGap;
        cleanup();
        if (data.fatal) {
          reject(new Error('Phase2 fatal: ' + data.fatal));
          return;
        }
        var roundedGap = Math.round(maxParentGapMs);
        resolve({
          iframeOrigin: String(data.iframeOrigin || ''),
          blobImportOk: Boolean(data.blobImportOk),
          blobImportError: String(data.blobImportError || ''),
          execMethod: String(data.execMethod || ''),
          scriptLoaded: Boolean(data.scriptLoaded),
          busyElapsedMs: Number(data.busyElapsedMs || 0),
          busyLoopDone: Boolean(data.busyLoopDone),
          parentTickCount: tickCount,
          maxParentGapMs: roundedGap,
          stalledParent: roundedGap >= 300
        });
      }

      window.addEventListener('message', onMsg);

      var srcdoc = [
        '<!doctype html>',
        '<html><head><meta charset="utf-8">',
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\' \'unsafe-eval\' blob:; connect-src \'none\'; worker-src \'none\'; child-src \'none\'; frame-src \'none\'; img-src \'none\'; object-src \'none\'; base-uri \'none\'">',
        '</head><body>',
        '<script>',
        '(function () {',
        '  var token2 = ' + JSON.stringify(token2) + ';',
        '  var inited = false;',
        '  var reqFn = null;',
        '  globalThis.lx = {',
        '    EVENT_NAMES: { inited: "inited", request: "request" },',
        '    on: function (ev, fn) { if (ev === "request") reqFn = fn; },',
        '    send: function (ev) { if (ev === "inited") inited = true; }',
        '  };',
        '  async function start() {',
        '    var rep = { type: "__phase2_done__", __phase2Token: token2, iframeOrigin: String(window.origin), blobImportOk: false, blobImportError: "", execMethod: "", scriptLoaded: false, busyElapsedMs: 0, busyLoopDone: false };',
        '    var lxCode = "var x = eval(\'1+1\'); lx.on(lx.EVENT_NAMES.request, async function(){ return x; }); lx.send(lx.EVENT_NAMES.inited, {});";',
        '    globalThis.__p2ExecStarted = false;',
        '    var blobCode = "globalThis.__p2ExecStarted = true;\\n" + lxCode + "\\nexport {};";',
        '    var blobUrl = URL.createObjectURL(new Blob([blobCode], { type: "text/javascript;charset=utf-8" }));',
        '    try {',
        '      await import(blobUrl);',
        '      rep.blobImportOk = true;',
        '      rep.execMethod = "blob-import";',
        '    } catch (err) {',
        '      rep.blobImportError = err && err.message ? String(err.message) : String(err);',
        '      if (!globalThis.__p2ExecStarted) {',
        '        var AsyncFn = Object.getPrototypeOf(async function () {}).constructor;',
        '        await (new AsyncFn("lx", lxCode))(globalThis.lx);',
        '        rep.execMethod = "async-function-fallback";',
        '      } else {',
        '        throw err;',
        '      }',
        '    } finally {',
        '      URL.revokeObjectURL(blobUrl);',
        '    }',
        '    rep.scriptLoaded = Boolean(inited && typeof reqFn === "function");',
        '    await new Promise(function (res) { setTimeout(res, 80); });',
        '    var t0 = performance.now();',
        '    while (performance.now() - t0 < 500) {}',
        '    rep.busyElapsedMs = Math.round(performance.now() - t0);',
        '    rep.busyLoopDone = rep.busyElapsedMs >= 450;',
        '    window.parent.postMessage(rep, "*");',
        '  }',
        '  start().catch(function (e) {',
        '    window.parent.postMessage({ type: "__phase2_done__", __phase2Token: token2, fatal: e && e.message ? String(e.message) : String(e) }, "*");',
        '  });',
        '})();',
        '<' + '/script>',
        '</body></html>'
      ].join('\n');

      iframe.srcdoc = srcdoc;
      document.body.appendChild(iframe);
    });
  }

  window.__startProbeFromBase64 = async function (b64) {
    try {
      var payload = JSON.parse(decodeBase64Utf8(b64));
      var prod = await runPhase1(payload);
      var probe = await runPhase2();
      reportToNative({
        type: 'done',
        userAgent: navigator.userAgent,
        parentOrigin: String(window.origin),
        prod: prod,
        probe: probe
      });
    } catch (err) {
      reportToNative({
        type: 'fatal',
        message: err && err.message ? String(err.message) : String(err)
      });
    }
  };
})();
</script>
</body>
</html>
"""#

final class ProbeAppDelegate: NSObject, NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate {
    private let payloadBase64: String
    private var window: NSWindow?
    private var webView: WKWebView?
    private var started = false
    private var finished = false
    private var activityToken: NSObjectProtocol?

    init(payloadBase64: String) {
        self.payloadBase64 = payloadBase64
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        ProcessInfo.processInfo.disableAutomaticTermination("WebKit opaque iframe verification")
        activityToken = ProcessInfo.processInfo.beginActivity(
            options: [.userInitiatedAllowingIdleSystemSleep, .latencyCritical],
            reason: "Apple WebKit WKWebView opaque iframe probe"
        )

        let ucc = WKUserContentController()
        ucc.add(self, name: "webkitProbe")

        let config = WKWebViewConfiguration()
        config.userContentController = ucc

        let rect = NSRect(x: 0, y: 0, width: 390, height: 844)
        let win = NSWindow(
            contentRect: rect,
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let wv = WKWebView(frame: rect, configuration: config)
        wv.navigationDelegate = self
        win.contentView = wv
        win.orderFrontRegardless()
        self.window = win
        self.webView = wv

        DispatchQueue.main.asyncAfter(deadline: .now() + 25.0) { [weak self] in
            guard let self = self, !self.finished else { return }
            self.finished = true
            print("[AppleWebKitOpaqueIframeProbe] TIMEOUT after 25s")
            fflush(stdout)
            Foundation.exit(1)
        }

        wv.loadHTMLString(harnessHtml, baseURL: URL(string: "https://pwa.xiaopang.test/"))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !started else { return }
        started = true
        webView.evaluateJavaScript("window.__startProbeFromBase64('\(payloadBase64)')") { [weak self] _, error in
            if let error = error, let self = self, !self.finished {
                self.finished = true
                fputs("[AppleWebKitOpaqueIframeProbe] evaluateJavaScript error: \(error)\n", stderr)
                fflush(stderr)
                Foundation.exit(1)
            }
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard !finished else { return }
        finished = true
        fputs("[AppleWebKitOpaqueIframeProbe] didFail navigation: \(error)\n", stderr)
        fflush(stderr)
        Foundation.exit(1)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard !finished else { return }
        finished = true
        fputs("[AppleWebKitOpaqueIframeProbe] didFailProvisionalNavigation: \(error)\n", stderr)
        fflush(stderr)
        Foundation.exit(1)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !finished else { return }
        finished = true
        fputs("[AppleWebKitOpaqueIframeProbe] WebContent process terminated\n", stderr)
        fflush(stderr)
        Foundation.exit(1)
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard !finished, let jsonString = message.body as? String else { return }
        guard let data = jsonString.data(using: .utf8),
              let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            finished = true
            fputs("[AppleWebKitOpaqueIframeProbe] Invalid JSON message: \(jsonString)\n", stderr)
            fflush(stderr)
            Foundation.exit(1)
            return
        }

        let msgType = dict["type"] as? String ?? ""
        if msgType == "fatal" {
            finished = true
            fputs("[AppleWebKitOpaqueIframeProbe] Fatal JS error: \(jsonString)\n", stderr)
            fflush(stderr)
            Foundation.exit(1)
            return
        }

        guard msgType == "done" else { return }
        finished = true
        print("[AppleWebKitOpaqueIframeProbe] \(jsonString)")
        fflush(stdout)

        let prod = dict["prod"] as? [String: Any] ?? [:]
        let probe = dict["probe"] as? [String: Any] ?? [:]

        var failures: [String] = []
        if (prod["sandboxReady"] as? Bool) != true { failures.append("prod.sandboxReady != true") }
        if (prod["scriptInited"] as? Bool) != true { failures.append("prod.scriptInited != true") }
        if (prod["evalVal"] as? Int) != 42 { failures.append("prod.evalVal != 42") }
        if (prod["fnVal"] as? Int) != 99 { failures.append("prod.fnVal != 99") }
        if (prod["md5Ok"] as? Bool) != true { failures.append("prod.md5Ok != true") }
        if (prod["aesRoundTripOk"] as? Bool) != true { failures.append("prod.aesRoundTripOk != true") }
        if (prod["proxyUrl"] as? String) != "https://cdn.example.test/ok.mp3" { failures.append("prod.proxyUrl mismatch") }
        if (prod["allAttacksBlocked"] as? Bool) != true { failures.append("prod.allAttacksBlocked != true") }
        if (probe["iframeOrigin"] as? String) != "null" { failures.append("probe.iframeOrigin != null") }
        if (probe["scriptLoaded"] as? Bool) != true { failures.append("probe.scriptLoaded != true") }
        if (probe["busyLoopDone"] as? Bool) != true { failures.append("probe.busyLoopDone != true") }

        if let token = activityToken {
            ProcessInfo.processInfo.endActivity(token)
            activityToken = nil
        }

        if !failures.isEmpty {
            fputs("[AppleWebKitOpaqueIframeProbe] Assertions failed: \(failures.joined(separator: ", "))\n", stderr)
            fflush(stderr)
            Foundation.exit(1)
        }

        Foundation.exit(0)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = ProbeAppDelegate(payloadBase64: payloadBase64)
app.delegate = delegate
withExtendedLifetime(delegate) {
    app.run()
}
