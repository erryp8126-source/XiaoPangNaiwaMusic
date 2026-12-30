import AVFoundation
import Foundation
import UIKit
import WebKit

/// iOS WKWebView <-> Swift 桥接层
/// 在文档启动前注入与 Android 完全一致的 window.AlgerAndroid 接口，使前后端双端 100% 同源共享
final class IOSJsBridge: NSObject, WKScriptMessageHandler {
    private static let defaultKnownSecretKeys: [String] = [
        "cloud_sync_github_token",
        "cloud_sync_webdav_password",
        "cloud_sync_quick_code",
        "cloud_sync_pending_migration_code",
        "netease_auth_cookie",
        "bilibili_auth_cookie",
        "qqmusic_auth_cookie"
    ]

    private let prefs: AppPrefs
    private let ncmClient: NeteaseApiClient
    private let unblockEngine: MusicUnblockEngine
    private let httpServer: LocalHttpServer
    private let audioManager: AudioPlayerManager
    private let storageManager: LocalMusicAndDownloadManager
    private let secureStore: SecureKeychainStore

    private let onStatusBarStyle: (Bool) -> Void
    private let onOpenExternalUrl: (String) -> Void
    private let onShowToast: (String) -> Void
    private let onPickTextFile: (@escaping ([String: Any]?) -> Void) -> Void
    private let onPickLocalAudioSources: (@escaping ([String: Any]) -> Void) -> Void
    private let onShareOrSaveImage: (String, Data, @escaping ([String: Any]) -> Void) -> Void
    private let onConfirmSyncHosts: ([String], @escaping (Bool) -> Void) -> Void
    private let onScanQrCode: (@escaping ([String: Any]) -> Void) -> Void
    private let onRefreshUserScripts: (() -> Void)?
    private let onAudioCacheSync: (() -> Void)?
    private let callbackDispatcher: (String, Bool, String) -> Void

    private let asyncQueue = DispatchQueue(label: "com.xiaopang.naiwamusic.ios.bridge", attributes: .concurrent)

    init(
        prefs: AppPrefs,
        ncmClient: NeteaseApiClient,
        unblockEngine: MusicUnblockEngine,
        httpServer: LocalHttpServer,
        audioManager: AudioPlayerManager,
        storageManager: LocalMusicAndDownloadManager,
        onStatusBarStyle: @escaping (Bool) -> Void,
        onOpenExternalUrl: @escaping (String) -> Void,
        onShowToast: @escaping (String) -> Void,
        onPickTextFile: @escaping (@escaping ([String: Any]?) -> Void) -> Void,
        onPickLocalAudioSources: @escaping (@escaping ([String: Any]) -> Void) -> Void,
        onShareOrSaveImage: @escaping (String, Data, @escaping ([String: Any]) -> Void) -> Void = { _, _, cb in
            cb(["success": false, "error": "Unsupported"])
        },
        onConfirmSyncHosts: @escaping ([String], @escaping (Bool) -> Void) -> Void = { _, cb in
            cb(false)
        },
        onScanQrCode: @escaping (@escaping ([String: Any]) -> Void) -> Void = { cb in
            cb(["canceled": true, "error": "Unsupported"])
        },
        onRefreshUserScripts: (() -> Void)? = nil,
        onAudioCacheSync: (() -> Void)? = nil,
        secureStore: SecureKeychainStore = SecureKeychainStore(),
        callbackDispatcher: @escaping (String, Bool, String) -> Void
    ) {
        self.prefs = prefs
        self.ncmClient = ncmClient
        self.unblockEngine = unblockEngine
        self.httpServer = httpServer
        self.audioManager = audioManager
        self.storageManager = storageManager
        self.secureStore = secureStore
        self.onStatusBarStyle = onStatusBarStyle
        self.onOpenExternalUrl = onOpenExternalUrl
        self.onShowToast = onShowToast
        self.onPickTextFile = onPickTextFile
        self.onPickLocalAudioSources = onPickLocalAudioSources
        self.onShareOrSaveImage = onShareOrSaveImage
        self.onConfirmSyncHosts = onConfirmSyncHosts
        self.onScanQrCode = onScanQrCode
        self.onRefreshUserScripts = onRefreshUserScripts
        self.onAudioCacheSync = onAudioCacheSync
        self.callbackDispatcher = callbackDispatcher
        super.init()
    }

    func makeInjectionScript() -> WKUserScript {
        let cfg = prefs.getServerConfig(localPort: httpServer.port, localToken: httpServer.authToken)
        let cfgData = (try? JSONEncoder().encode(cfg)) ?? Data("{}".utf8)
        let cfgJson = String(data: cfgData, encoding: .utf8) ?? "{}"

        let statusDict: [String: Any] = [
            "running": httpServer.isRunning,
            "port": httpServer.port,
            "hasAnonToken": ncmClient.hasAnonymousToken()
        ]
        let statusData = (try? JSONSerialization.data(withJSONObject: statusDict)) ?? Data("{}".utf8)
        let statusJson = String(data: statusData, encoding: .utf8) ?? "{}"
        let audioStateJson = audioManager.getStateJson()
        let activeTrackJson = audioManager.getActiveTrackJson()
        let initialExternalAudio = isAudioOutputExternal() ? "true" : "false"

        let js = """
        (function() {
          if (!window.location) return;
          if (window.location.protocol !== 'http:' || window.location.hostname !== '127.0.0.1') return;
          if (String(window.location.port || '') !== '\(httpServer.port)') return;
          if (window.AlgerAndroid) return;
          window.__ALGER_PLATFORM__ = 'ios';
          var _capabilities = {
            supportsEq: false,
            supportsFloatingLyric: false,
            supportsBatteryOptimization: false,
            supportsAudioCache: false,
            supportsNativeQrScanner: true
          };
          window.__ALGER_CAPABILITIES__ = _capabilities;
          var _serverCfg = \(cfgJson);
          var _localStatus = \(statusJson);
          var _audioState = \(audioStateJson);
          var _activeTrack = \(activeTrackJson);
          var _audioOutputExternal = \(initialExternalAudio);
          // Never serialize Keychain contents into a document-start script.
          var _secureSecrets = Object.create(null);
          var readNativeSecret = window.prompt && window.prompt.bind(window);

          function post(method, payload) {
            try {
              window.webkit.messageHandlers.AlgerIOS.postMessage({ method: method, payload: payload });
            } catch (e) {
              console.error('[AlgerIOS] postMessage error:', method, e);
            }
          }

          window.AlgerAndroid = {
            getCapabilities: function() {
              return JSON.stringify(_capabilities);
            },
            getServerConfig: function() {
              return JSON.stringify(_serverCfg);
            },
            setServerConfig: function(jsonStr) {
              try {
                var parsed = JSON.parse(jsonStr);
                _serverCfg = Object.assign({}, _serverCfg, parsed, { localPort: _localStatus.port, localToken: _serverCfg.localToken, floatingLyricEnabled: false });
              } catch (e) {}
              post('setServerConfig', { json: jsonStr });
              return JSON.stringify(_serverCfg);
            },
            getLocalServerStatus: function() {
              return JSON.stringify(_localStatus);
            },
            invokeAsync: function(callbackId, action, payloadJson) {
              post('invokeAsync', { callbackId: callbackId, action: action, payloadJson: payloadJson });
            },
            audioLoad: function(payloadJson) {
              try {
                var parsed = JSON.parse(payloadJson || '{}');
                if (parsed && typeof parsed === 'object') {
                  var hasId = parsed.songId !== undefined && parsed.songId !== null && String(parsed.songId) !== '';
                  var hasUrl = typeof parsed.url === 'string' && parsed.url.length > 0;
                  if (hasId && hasUrl) {
                    _activeTrack = {
                      hasActiveTrack: true,
                      instanceId: Number(parsed.instanceId) || 0,
                      index: _activeTrack && typeof _activeTrack.index === 'number' ? _activeTrack.index : 0,
                      songId: String(parsed.songId),
                      url: String(parsed.url),
                      title: String(parsed.title || '未知歌曲'),
                      artist: String(parsed.artist || ''),
                      album: String(parsed.album || ''),
                      cover: String(parsed.cover || ''),
                      position: Number(parsed.seekTime) || 0,
                      duration: Number(parsed.durationSec) || 0,
                      playing: Boolean(parsed.autoplay),
                      isFm: Boolean(_activeTrack && _activeTrack.isFm)
                    };
                  }
                  _audioState = {
                    instanceId: Number(parsed.instanceId) || (_audioState && _audioState.instanceId) || 0,
                    position: Number(parsed.seekTime) || 0,
                    duration: Number(parsed.durationSec) || (_audioState && _audioState.duration) || 0,
                    playing: Boolean(parsed.autoplay)
                  };
                }
              } catch (e) {}
              post('audioLoad', { json: payloadJson });
            },
            audioPlay: function() {
              _audioState.playing = true;
              if (_activeTrack && _activeTrack.hasActiveTrack) _activeTrack.playing = true;
              post('audioPlay', {});
            },
            audioPause: function() {
              _audioState.playing = false;
              if (_activeTrack && _activeTrack.hasActiveTrack) _activeTrack.playing = false;
              post('audioPause', {});
            },
            audioStop: function() {
              _activeTrack = { hasActiveTrack: false };
              _audioState = {
                instanceId: (_audioState && _audioState.instanceId) || 0,
                position: 0,
                duration: (_audioState && _audioState.duration) || 0,
                playing: false
              };
              post('audioStop', {});
            },
            audioSeek: function(posSec) {
              post('audioSeek', { position: Number(posSec) || 0 });
            },
            audioSetVolume: function(vol) {
              post('audioSetVolume', { volume: Number(vol) });
            },
            audioSetRate: function(rate) {
              post('audioSetRate', { rate: Number(rate) || 1.0 });
            },
            audioGetState: function() {
              return JSON.stringify(_audioState);
            },
            audioGetActiveTrack: function() {
              return JSON.stringify(_activeTrack);
            },
            audioSyncQueue: function(queueJson) {
              post('audioSyncQueue', { json: queueJson });
            },
            audioSetAudioEnhancement: function(configJson) {
              post('audioSetAudioEnhancement', { json: configJson });
            },
            // iOS AVPlayer 未接入 AVAudioEngine + AVAudioUnitEQ，能力标志 supportsEq=false，前端应隐藏或置灰入口
            eqSetEnabled: function(_enabled) { return false; },
            eqSetBandGain: function(_freqHz, _gainDb) { return false; },
            eqReset: function() { return false; },
            // iOS 系统不支持全局悬浮窗桌面歌词（supportsFloatingLyric=false）
            setFloatingLyricEnabled: function(_enabled) { return false; },
            isFloatingLyricEnabled: function() { return false; },
            updateFloatingLyric: function() {},
            setStatusBarStyle: function(isDark) {
              post('setStatusBarStyle', { isDark: Boolean(isDark) });
            },
            // iOS 后台播放由 AVAudioSession 托管，无 Android 电池优化白名单概念（supportsBatteryOptimization=false）
            isIgnoringBatteryOptimizations: function() { return true; },
            requestIgnoreBatteryOptimizations: function() { return false; },
            openExternalUrl: function(url) {
              post('openExternalUrl', { url: String(url || '') });
            },
            showToast: function(msg) {
              post('showToast', { msg: String(msg || '') });
            },
            triggerHaptic: function(style) {
              post('triggerHaptic', { style: String(style || 'light') });
            },
            isAudioOutputExternal: function() {
              return Boolean(_audioOutputExternal);
            },
            secureSetSecret: function(key, value) {
              var k = String(key || '');
              var v = String(value || '');
              if (!k) return false;
              if (v) {
                _secureSecrets[k] = v;
              } else {
                delete _secureSecrets[k];
              }
              post('secureSetSecret', { key: k, value: v });
              return true;
            },
            secureGetSecret: function(key) {
              var k = String(key || '');
              if (!k) return '';
              if (Object.prototype.hasOwnProperty.call(_secureSecrets, k)) return _secureSecrets[k];
              return readNativeSecret ? String(readNativeSecret('naiwa.readSecret', k) || '') : '';
            },
            secureRemoveSecret: function(key) {
              var k = String(key || '');
              if (!k) return false;
              _secureSecrets[k] = '';
              post('secureRemoveSecret', { key: k });
              return true;
            },
            clearNeteaseCookies: function() {
              post('clearNeteaseCookies', {});
              return true;
            }
          };

          window.__algerUpdateIosStateCache = function(stateObj) {
            if (stateObj && typeof stateObj === 'object') _audioState = Object.assign(_audioState, stateObj);
          };
          window.__algerUpdateIosActiveTrack = function(trackObj) {
            if (trackObj && typeof trackObj === 'object') {
              _activeTrack = Object.assign({}, trackObj);
            }
          };
          window.__algerUpdateIosAudioOutputExternal = function(isExternal) {
            _audioOutputExternal = Boolean(isExternal);
          };
          window.__algerSyncIosSecretCache = function(key, value) {
            var k = String(key || '');
            if (!k) return;
            var v = String(value || '');
            if (v) {
              _secureSecrets[k] = v;
            } else {
              delete _secureSecrets[k];
            }
          };
        })();
        """

        return WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true)
    }

    internal static func isTrustedScriptMessageOrigin(
        isMainFrame: Bool,
        protocol scheme: String,
        host: String,
        port: Int,
        expectedPort: Int
    ) -> Bool {
        guard isMainFrame, expectedPort > 0 else { return false }
        return scheme.lowercased() == "http" && host == "127.0.0.1" && port == expectedPort
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        guard Self.isTrustedScriptMessageOrigin(
            isMainFrame: message.frameInfo.isMainFrame,
            protocol: origin.protocol,
            host: origin.host,
            port: origin.port,
            expectedPort: httpServer.port
        ) else { return }
        guard let body = message.body as? [String: Any],
              let method = body["method"] as? String else { return }
        let payload = (body["payload"] as? [String: Any]) ?? [:]

        switch method {
        case "setServerConfig":
            if let json = payload["json"] as? String {
                _ = prefs.saveServerConfigFromJson(json, localPort: httpServer.port, localToken: httpServer.authToken)
                notifyRefreshUserScripts()
            }
        case "invokeAsync":
            let callbackId = (payload["callbackId"] as? String) ?? ""
            let action = (payload["action"] as? String) ?? ""
            let payloadJson = (payload["payloadJson"] as? String) ?? "{}"
            handleInvokeAsync(callbackId: callbackId, action: action, payloadJson: payloadJson)
        case "audioLoad":
            if let json = payload["json"] as? String,
               let obj = parseJsonDict(json) {
                audioManager.loadAndPrepare(payload: obj)
                notifyAudioCacheSync()
            }
        case "audioPlay":
            audioManager.play()
        case "audioPause":
            audioManager.pause()
        case "audioStop":
            audioManager.stop()
            notifyAudioCacheSync()
        case "audioSeek":
            let pos = (payload["position"] as? Double) ?? 0
            audioManager.seekTo(seconds: pos)
        case "audioSetVolume":
            let vol = Float((payload["volume"] as? Double) ?? 1.0)
            audioManager.setVolume(vol)
        case "audioSetRate":
            let rate = Float((payload["rate"] as? Double) ?? 1.0)
            audioManager.setPlaybackRate(rate)
        case "audioSyncQueue":
            if let json = payload["json"] as? String,
               let obj = parseJsonDict(json) {
                audioManager.syncQueue(payload: obj)
            }
        case "audioSetAudioEnhancement":
            if let json = payload["json"] as? String,
               let obj = parseJsonDict(json) {
                let fadeMs = (obj["crossfadeMs"] as? Double) ?? Double((obj["crossfadeMs"] as? Int) ?? 0)
                let norm = (obj["volumeNormalization"] as? Bool) ?? false
                audioManager.setAudioEnhancement(crossfadeMs: fadeMs, volumeNormalization: norm)
            }
        case "setStatusBarStyle":
            let isDark = (payload["isDark"] as? Bool) ?? false
            DispatchQueue.main.async { self.onStatusBarStyle(isDark) }
        case "openExternalUrl":
            if let url = payload["url"] as? String {
                DispatchQueue.main.async { self.onOpenExternalUrl(url) }
            }
        case "showToast":
            if let msg = payload["msg"] as? String {
                DispatchQueue.main.async { self.onShowToast(msg) }
            }
        case "triggerHaptic":
            let style = (payload["style"] as? String) ?? "light"
            triggerNativeHaptic(style: style)
        case "secureSetSecret":
            let key = (payload["key"] as? String) ?? ""
            let value = (payload["value"] as? String) ?? ""
            guard Self.defaultKnownSecretKeys.contains(key) else { return }
            _ = secureStore.setSecret(key: key, value: value)
            notifyRefreshUserScripts()
        case "secureRemoveSecret":
            let key = (payload["key"] as? String) ?? ""
            guard Self.defaultKnownSecretKeys.contains(key) else { return }
            _ = secureStore.removeSecret(key: key)
            notifyRefreshUserScripts()
        case "clearNeteaseCookies":
            clearNativeNeteaseCookies { [weak self] in
                self?.notifyRefreshUserScripts()
            }
        default:
            break
        }
    }

    internal static func isAllowedWebViewNavigationUrl(_ url: URL?, localPort: Int) -> Bool {
        guard let url = url else { return false }
        if url.absoluteString == "about:blank" {
            return true
        }
        guard localPort > 0 else { return false }
        return url.scheme?.lowercased() == "http"
            && url.host == "127.0.0.1"
            && url.port == localPort
    }

    internal static func shouldOpenExternalBrowser(
        for url: URL?,
        localPort: Int,
        isLinkOrNewWindow: Bool
    ) -> Bool {
        guard isLinkOrNewWindow, let url = url else { return false }
        if isAllowedWebViewNavigationUrl(url, localPort: localPort) {
            return false
        }
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return false
        }
        return !(url.host ?? "").isEmpty
    }

    internal func isAudioOutputExternal() -> Bool {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        return IOSJsBridge.hasExternalAudioOutput(outputs.map { $0.portType })
    }

    internal static func hasExternalAudioOutput(_ portTypes: [AVAudioSession.Port]) -> Bool {
        let externalPorts: Set<AVAudioSession.Port> = [
            .headphones,
            .bluetoothA2DP,
            .bluetoothHFP,
            .bluetoothLE,
            .usbAudio,
            .lineOut,
            .carAudio,
            .airPlay,
            .HDMI
        ]
        return portTypes.contains { externalPorts.contains($0) }
    }

    internal func triggerNativeHaptic(style: String) {
        let normalized = style.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let execute = {
            switch normalized {
            case "medium":
                let generator = UIImpactFeedbackGenerator(style: .medium)
                generator.prepare()
                generator.impactOccurred()
            case "selection":
                let generator = UISelectionFeedbackGenerator()
                generator.prepare()
                generator.selectionChanged()
            case "success":
                let generator = UINotificationFeedbackGenerator()
                generator.prepare()
                generator.notificationOccurred(.success)
            default:
                let generator = UIImpactFeedbackGenerator(style: .light)
                generator.prepare()
                generator.impactOccurred()
            }
        }
        if Thread.isMainThread {
            execute()
        } else {
            DispatchQueue.main.async(execute: execute)
        }
    }

    func handleInvokeAsync(callbackId: String, action: String, payloadJson: String) {
        let payload = parseJsonDict(payloadJson) ?? [:]

        asyncQueue.async { [weak self] in
            guard let self = self else { return }
            switch action {
            case "unblock-music":
                self.handleUnblockMusic(callbackId: callbackId, payload: payload)
            case "http-request":
                self.handleHttpRequest(callbackId: callbackId, payload: payload)
            case "set-sync-hosts":
                self.handleSetSyncHosts(callbackId: callbackId, payload: payload)
            case "scan-local-music":
                let folderPath = payload["folderPath"] as? String
                let res = self.storageManager.scanWithStats(folderPath: folderPath)
                self.callbackDispatcher(callbackId, true, self.jsonString(res))
            case "parse-local-music-metadata":
                let paths = (payload["filePaths"] as? [String]) ?? []
                let metas = self.storageManager.parseMetadata(paths: paths)
                self.callbackDispatcher(callbackId, true, self.jsonString(metas))
            case "download-music":
                let queued = self.storageManager.enqueueDownload(payload)
                self.callbackDispatcher(callbackId, true, self.jsonString(["queued": queued]))
            case "get-downloaded-music":
                if let list = self.storageManager.getDownloadedList() {
                    self.callbackDispatcher(callbackId, true, self.jsonString(list))
                } else {
                    self.callbackDispatcher(callbackId, false, self.jsonString(["error": "读取下载目录失败"]))
                }
            case "check-file-exists":
                let path = (payload["path"] as? String) ?? ""
                self.callbackDispatcher(callbackId, true, self.storageManager.checkFileExists(path) ? "true" : "false")
            case "delete-downloaded-music":
                let path = (payload["path"] as? String) ?? ""
                self.callbackDispatcher(callbackId, true, self.storageManager.deleteDownloaded(path) ? "true" : "false")
            case "clear-downloaded-music":
                self.callbackDispatcher(callbackId, true, self.storageManager.clearDownloaded() ? "true" : "false")
            case "save-lyric-file":
                let fn = (payload["filename"] as? String) ?? "lyric"
                let content = (payload["lrcContent"] as? String) ?? ""
                let res = self.storageManager.saveLyricFile(filename: fn, lrcContent: content)
                self.callbackDispatcher(callbackId, true, self.jsonString(res))
            case "save-text-file":
                let fn = (payload["filename"] as? String) ?? "xiaopang-music-backup.json"
                let content = (payload["content"] as? String) ?? ""
                let res = self.storageManager.saveTextFile(filename: fn, content: content)
                self.callbackDispatcher(callbackId, true, self.jsonString(res))
            case "save-image-file":
                let fn = (payload["filename"] as? String) ?? "xiaopang-listening-report.png"
                let rawDataUrl = (payload["dataUrl"] as? String) ?? ""
                let base64Part: String
                if let range = rawDataUrl.range(of: "base64,") {
                    base64Part = String(rawDataUrl[range.upperBound...])
                } else {
                    base64Part = rawDataUrl
                }
                guard let pngData = Data(base64Encoded: base64Part, options: .ignoreUnknownCharacters),
                      !pngData.isEmpty,
                      pngData.count <= 12 * 1024 * 1024 else {
                    self.callbackDispatcher(callbackId, true, self.jsonString(["success": false, "error": "无效的图片数据"]))
                    return
                }
                DispatchQueue.main.async {
                    self.onShareOrSaveImage(fn, pngData) { result in
                        self.callbackDispatcher(callbackId, true, self.jsonString(result))
                    }
                }
            case "get-offline-playable-ids":
                let offline = self.storageManager.getOfflinePlayableIds()
                self.callbackDispatcher(callbackId, true, self.jsonString(offline))
            case "is-audio-output-external":
                self.callbackDispatcher(callbackId, true, self.isAudioOutputExternal() ? "true" : "false")
            case "secure-set-secret":
                let sKey = (payload["key"] as? String) ?? ""
                let sVal = (payload["value"] as? String) ?? ""
                let ok = Self.defaultKnownSecretKeys.contains(sKey) && self.secureStore.setSecret(key: sKey, value: sVal)
                if ok {
                    self.notifyRefreshUserScripts()
                }
                self.callbackDispatcher(callbackId, true, ok ? "true" : "false")
            case "secure-get-secret":
                let sKey = (payload["key"] as? String) ?? ""
                let sVal = Self.defaultKnownSecretKeys.contains(sKey) ? self.secureStore.getSecret(key: sKey) : ""
                self.callbackDispatcher(callbackId, true, self.jsonQuote(sVal))
            case "secure-remove-secret":
                let sKey = (payload["key"] as? String) ?? ""
                let ok = Self.defaultKnownSecretKeys.contains(sKey) && self.secureStore.removeSecret(key: sKey)
                if ok {
                    self.notifyRefreshUserScripts()
                }
                self.callbackDispatcher(callbackId, true, ok ? "true" : "false")
            case "get-downloads-path":
                self.callbackDispatcher(callbackId, true, self.jsonQuote(self.storageManager.getDownloadDir().path))
            case "get-listening-stats":
                self.callbackDispatcher(callbackId, true, ListeningStatsTracker.shared.getStatsJson())
            case "reset-listening-stats":
                let ok = ListeningStatsTracker.shared.resetStats()
                self.callbackDispatcher(callbackId, true, ok ? "true" : "false")
            case "merge-listening-stats":
                let incomingStr: String
                if let s = payload["stats"] as? String {
                    incomingStr = s
                } else if let obj = payload["stats"], JSONSerialization.isValidJSONObject(obj) {
                    incomingStr = self.jsonString(obj)
                } else {
                    incomingStr = "{}"
                }
                let merged = ListeningStatsTracker.shared.mergeStatsJson(incomingStr)
                self.callbackDispatcher(callbackId, true, merged)
            case "select-local-music-source":
                DispatchQueue.main.async {
                    self.onPickLocalAudioSources { result in
                        self.callbackDispatcher(callbackId, true, self.jsonString(result))
                    }
                }
            case "pick-text-file":
                DispatchQueue.main.async {
                    self.onPickTextFile { result in
                        if let r = result {
                            self.callbackDispatcher(callbackId, true, self.jsonString(r))
                        } else {
                            self.callbackDispatcher(callbackId, true, "null")
                        }
                    }
                }
            case "scan-qr-code":
                DispatchQueue.main.async {
                    self.onScanQrCode { result in
                        self.callbackDispatcher(callbackId, true, self.jsonString(result))
                    }
                }
            case "clear-netease-cookies":
                self.clearNativeNeteaseCookies { [weak self] in
                    self?.notifyRefreshUserScripts()
                    self?.callbackDispatcher(callbackId, true, "true")
                }
            default:
                self.callbackDispatcher(callbackId, true, "null")
            }
        }
    }

    internal func clearNativeNeteaseCookies(completion: (() -> Void)? = nil) {
        audioManager.clearNativeUserCookie()
        if let sharedCookies = HTTPCookieStorage.shared.cookies {
            for cookie in sharedCookies {
                let domain = cookie.domain.lowercased()
                if domain.contains("127.0.0.1") || domain.contains("localhost") || domain.contains("163.com") || domain.contains("netease") {
                    HTTPCookieStorage.shared.deleteCookie(cookie)
                }
            }
        }
        DispatchQueue.main.async {
            let cookieStore = WKWebsiteDataStore.default().httpCookieStore
            cookieStore.getAllCookies { cookies in
                guard !cookies.isEmpty else {
                    completion?()
                    return
                }
                let group = DispatchGroup()
                for cookie in cookies {
                    group.enter()
                    cookieStore.delete(cookie) {
                        group.leave()
                    }
                }
                group.notify(queue: .main) {
                    completion?()
                }
            }
        }
    }

    private func handleUnblockMusic(callbackId: String, payload: [String: Any]) {
        let songId = "\(payload["id"] ?? "")"
        let songData = payload["songData"] as? [String: Any]
        let songName = (songData?["name"] as? String) ?? ""
        var artistNames = [String]()
        let arList = (songData?["ar"] as? [[String: Any]]) ?? (songData?["artists"] as? [[String: Any]]) ?? []
        for item in arList {
            if let name = item["name"] as? String, !name.isEmpty {
                artistNames.append(name)
            }
        }
        let artists = artistNames.joined(separator: " ")
        let expectedDurationMs = (songData?["dt"] as? NSNumber)?.int64Value
            ?? (songData?["duration"] as? NSNumber)?.int64Value
            ?? 0
        let sources = (payload["enabledSources"] as? [String]) ?? ["pyncmd", "gdmusic", "migu", "kugou", "kuwo"]

        if let res = unblockEngine.unblock(
            songId: songId,
            songName: songName,
            artists: artists,
            enabledSources: sources,
            expectedDurationMs: expectedDurationMs
        ) {
            let wrapped: [String: Any] = [
                "data": [
                    "data": [
                        "url": res.url,
                        "br": res.br,
                        "size": res.size,
                        "platform": res.platform,
                        "gain": 0
                    ],
                    "params": ["id": Int64(songId) ?? 0, "type": "song"]
                ]
            ]
            callbackDispatcher(callbackId, true, jsonString(wrapped))
        } else {
            callbackDispatcher(callbackId, false, jsonString(["error": "多音源解析未找到可用链接"]))
        }
    }

    private func handleSetSyncHosts(callbackId: String, payload: [String: Any]) {
        let urls = (payload["urls"] as? [String]) ?? []
        let retainUrls = payload["retainUrls"] as? [String]
        let interactive = (payload["interactive"] as? Bool) ?? false

        let plan = SafeHttpGuard.planSyncHostRegistration(
            rawUrls: urls,
            retainRawUrls: retainUrls,
            existingConfirmedHosts: prefs.getSavedSyncHosts()
        )
        prefs.setSavedSyncHosts(plan.confirmedHosts)

        if plan.pendingHosts.isEmpty {
            let res: [String: Any] = [
                "ok": true,
                "status": "approved",
                "confirmedHosts": Array(plan.confirmedHosts).sorted(),
                "pendingHosts": [String](),
                "rejectedUrls": plan.rejectedUrls
            ]
            callbackDispatcher(callbackId, true, jsonString(res))
            return
        }

        if !interactive {
            let res: [String: Any] = [
                "ok": false,
                "status": "pending_confirmation",
                "confirmedHosts": Array(plan.confirmedHosts).sorted(),
                "pendingHosts": plan.pendingHosts,
                "rejectedUrls": plan.rejectedUrls
            ]
            callbackDispatcher(callbackId, true, jsonString(res))
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.onConfirmSyncHosts(plan.pendingHosts) { approved in
                if approved {
                    let nextHosts = plan.confirmedHosts.union(plan.pendingHosts)
                    self.prefs.setSavedSyncHosts(nextHosts)
                    let persisted = self.prefs.getSavedSyncHosts()
                    let allSaved = plan.pendingHosts.allSatisfy { persisted.contains($0) }
                    let res: [String: Any] = [
                        "ok": allSaved,
                        "status": allSaved ? "approved" : "pending_confirmation",
                        "confirmedHosts": Array(persisted).sorted(),
                        "pendingHosts": plan.pendingHosts.filter { !persisted.contains($0) },
                        "rejectedUrls": plan.rejectedUrls
                    ]
                    self.callbackDispatcher(callbackId, true, self.jsonString(res))
                } else {
                    let res: [String: Any] = [
                        "ok": false,
                        "status": "rejected",
                        "confirmedHosts": Array(plan.confirmedHosts).sorted(),
                        "pendingHosts": plan.pendingHosts,
                        "rejectedUrls": plan.rejectedUrls
                    ]
                    self.callbackDispatcher(callbackId, true, self.jsonString(res))
                }
            }
        }
    }

    private func handleHttpRequest(callbackId: String, payload: [String: Any]) {
        guard let url = payload["url"] as? String, !url.isEmpty else {
            callbackDispatcher(callbackId, false, jsonString(["error": "Missing URL"]))
            return
        }
        let method = (payload["method"] as? String) ?? "GET"
        let timeout = (payload["timeout"] as? Double) ?? 15000
        let requestScope = (payload["scope"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let isCustomLx = (requestScope == "lx")
        let isSyncRequest = (requestScope == "sync")
        guard isCustomLx || isSyncRequest else {
            callbackDispatcher(callbackId, true, jsonString([
                "statusCode": 403,
                "headers": [String: String](),
                "body": "Blocked HTTP proxy request: explicit scope (lx or sync) is required",
                "finalUrl": url
            ]))
            return
        }
        var headers = [String: String]()
        if let rawH = payload["headers"] as? [String: Any] {
            for (k, v) in rawH where !(v is NSNull) {
                headers[k] = "\(v)"
            }
        }
        var bodyStr: String?
        if let rawBody = payload["body"], !(rawBody is NSNull) {
            if let s = rawBody as? String {
                bodyStr = s
            } else if JSONSerialization.isValidJSONObject(rawBody) {
                bodyStr = jsonString(rawBody)
            }
        }
        var formMap: [String: String]?
        if let rawForm = payload["form"] as? [String: Any] {
            var fm = [String: String]()
            for (k, v) in rawForm where !(v is NSNull) {
                fm[k] = "\(v)"
            }
            formMap = fm
        }

        let resp = unblockEngine.proxyHttpRequest(
            url: url,
            method: method,
            headers: headers,
            body: bodyStr,
            form: formMap,
            timeoutMs: timeout,
            isCustomLx: isCustomLx,
            isSyncRequest: isSyncRequest
        )
        callbackDispatcher(callbackId, true, jsonString(resp))
    }

    func readSecretForMainFrame(_ key: String, frame: WKFrameInfo) -> String? {
        let origin = frame.securityOrigin
        guard Self.defaultKnownSecretKeys.contains(key),
              Self.isTrustedScriptMessageOrigin(isMainFrame: frame.isMainFrame, protocol: origin.protocol,
                 host: origin.host, port: origin.port, expectedPort: httpServer.port) else { return nil }
        return secureStore.getSecret(key: key)
    }

    private func notifyRefreshUserScripts() {
        guard let handler = onRefreshUserScripts else { return }
        if Thread.isMainThread {
            handler()
        } else {
            DispatchQueue.main.async(execute: handler)
        }
    }

    private func notifyAudioCacheSync() {
        guard let handler = onAudioCacheSync else { return }
        if Thread.isMainThread {
            handler()
        } else {
            DispatchQueue.main.async(execute: handler)
        }
    }

    private func parseJsonDict(_ text: String) -> [String: Any]? {
        guard let d = text.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }

    private func jsonString(_ obj: Any) -> String {
        guard JSONSerialization.isValidJSONObject(obj),
              let d = try? JSONSerialization.data(withJSONObject: obj),
              let s = String(data: d, encoding: .utf8) else {
            return "{}"
        }
        return s
    }

    private func jsonQuote(_ str: String) -> String {
        guard let d = try? JSONSerialization.data(withJSONObject: [str]),
              let arr = String(data: d, encoding: .utf8),
              arr.count >= 2 else { return "\"\"" }
        return String(arr.dropFirst().dropLast())
    }
}
