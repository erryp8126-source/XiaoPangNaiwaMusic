import AVFoundation
import WebKit
import XCTest
import JavaScriptCore

private final class WebKitSandboxProbeHandler: NSObject, WKScriptMessageHandler {
    private let onMessage: (String) -> Void

    init(onMessage: @escaping (String) -> Void) {
        self.onMessage = onMessage
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        if let json = message.body as? String {
            DispatchQueue.main.async {
                self.onMessage(json)
            }
        }
    }
}

final class Batch3VerificationTests: XCTestCase {
    private var createdFilesToCleanup: [URL] = []

    override func tearDown() {
        for url in createdFilesToCleanup {
            try? FileManager.default.removeItem(at: url)
        }
        createdFilesToCleanup.removeAll()
        super.tearDown()
    }

    /// 验证 1：iOS 离线下载通过 URLSessionDownloadDelegate 实时上报递增进度（0% -> 20% -> 45% -> 80% -> 99% -> 100% / completed）
    func testDownloadProgressIncrementsInRealTimeAndCompletes() throws {
        var progressValues: [Int] = []
        var progressStatuses: [String] = []
        var completedPayload: [String: Any]?

        let manager = LocalMusicAndDownloadManager(
            portProvider: { 30488 },
            tokenProvider: { "test_token" }
        ) { channel, jsonStr in
            guard let data = jsonStr.data(using: .utf8),
                  let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                return
            }
            if channel == "music-download-progress" {
                if let p = dict["progress"] as? Int {
                    progressValues.append(p)
                }
                if let st = dict["status"] as? String {
                    progressStatuses.append(st)
                }
            } else if channel == "music-download-complete" {
                completedPayload = dict
            }
        }

        let filename = "sim_verify_progress_\(Int(Date().timeIntervalSince1970)).mp3"
        let expectedDest = manager.getDownloadDir().appendingPathComponent(filename)
        createdFilesToCleanup.append(expectedDest)

        let (session, task) = manager.registerDownloadTaskForTesting(
            songId: "sim_track_1",
            filename: filename,
            songInfo: ["id": "sim_track_1", "name": "Simulator Progress Test"]
        )

        let totalBytes: Int64 = 200_000
        for written: Int64 in [40_000, 90_000, 160_000, 200_000] {
            manager.urlSession(
                session,
                downloadTask: task,
                didWriteData: 40_000,
                totalBytesWritten: written,
                totalBytesExpectedToWrite: totalBytes
            )
        }

        let tempFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("sim_dl_tmp_\(UUID().uuidString).mp3")
        try Data(repeating: 0x5A, count: Int(totalBytes)).write(to: tempFile)
        createdFilesToCleanup.append(tempFile)

        manager.urlSession(session, downloadTask: task, didFinishDownloadingTo: tempFile)
        task.cancel()

        XCTAssertEqual(completedPayload?["success"] as? Bool, true, "Download must succeed")
        XCTAssertTrue(FileManager.default.fileExists(atPath: expectedDest.path), "Downloaded file must exist at destination")

        // 校验中间进度包含真实递增的 0%..99% 值，最后落到 100% / completed
        let intermediate = progressValues.filter { $0 > 0 && $0 < 100 }
        XCTAssertGreaterThanOrEqual(
            intermediate.count,
            3,
            "Expected >= 3 intermediate progress events (0 < p < 100), got: \(progressValues)"
        )
        for i in 1..<progressValues.count {
            XCTAssertGreaterThanOrEqual(
                progressValues[i],
                progressValues[i - 1],
                "Progress must be monotonically non-decreasing: \(progressValues)"
            )
        }
        XCTAssertEqual(progressValues.first, 0)
        XCTAssertEqual(progressValues.dropLast().last, 99, "In-flight progress must cap at 99% before file move")
        XCTAssertEqual(progressValues.last, 100, "Final progress event must be 100% after file move")
        XCTAssertEqual(progressStatuses.last, "completed")
    }

    /// 验证 1b：下载失败或超时时主动取消并上报 failed 状态
    func testDownloadFailureAndTimeoutReportsFailedStatus() {
        var sawFailedProgress = false
        var completeSuccess: Bool?

        let manager = LocalMusicAndDownloadManager(
            portProvider: { 30488 },
            tokenProvider: { "test_token" }
        ) { channel, jsonStr in
            guard let data = jsonStr.data(using: .utf8),
                  let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                return
            }
            if channel == "music-download-progress", (dict["status"] as? String) == "failed" {
                sawFailedProgress = true
            } else if channel == "music-download-complete" {
                completeSuccess = dict["success"] as? Bool
            }
        }

        let (session, task) = manager.registerDownloadTaskForTesting(
            songId: "sim_track_timeout",
            filename: "sim_verify_timeout.mp3"
        )
        let timeoutErr = NSError(domain: NSURLErrorDomain, code: NSURLErrorTimedOut, userInfo: nil)
        manager.urlSession(session, task: task, didCompleteWithError: timeoutErr)

        XCTAssertEqual(completeSuccess, false)
        XCTAssertTrue(sawFailedProgress, "Failed/timed-out download must emit status='failed'")
    }

    /// 验证 2：导入本地音频到 Documents/LocalMusic/ 后，重启（重新实例化管理器）歌曲 ID 恒定不变，且 totalFiles / supportedFiles 分开统计
    func testImportLocalAudioAndDeterministicIdAcrossRestart() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sim_import_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        createdFilesToCleanup.append(tempDir)

        let audioName = "sim_stable_id_song.mp3"
        let srcAudio = tempDir.appendingPathComponent(audioName)
        let srcLrc = tempDir.appendingPathComponent("sim_stable_id_song.lrc")
        try Data("ID3_MOCK_AUDIO_BYTES_FOR_SIMULATOR".utf8).write(to: srcAudio)
        try "[00:01.00]测试歌词".write(to: srcLrc, atomically: true, encoding: .utf8)

        let managerBeforeRestart = LocalMusicAndDownloadManager(
            portProvider: { 30488 },
            tokenProvider: { "tok1" }
        ) { _, _ in }

        let importedPaths = managerBeforeRestart.importPickedAudioUrls([srcAudio])
        XCTAssertEqual(importedPaths.count, 1, "Should import the selected audio file")

        let importedUrl = URL(fileURLWithPath: importedPaths[0])
        createdFilesToCleanup.append(importedUrl)
        createdFilesToCleanup.append(importedUrl.deletingPathExtension().appendingPathExtension("lrc"))

        XCTAssertTrue(
            importedUrl.path.contains("/LocalMusic/"),
            "Imported audio must live inside Documents/LocalMusic/, got: \(importedUrl.path)"
        )

        // 在 LocalMusic 目录放置非音频文件，验证 scanWithStats 的 totalFiles 与 supportedFiles 独立统计
        let nonAudioFile = managerBeforeRestart.getLocalMusicDir().appendingPathComponent("readme_non_audio.txt")
        try "not audio".write(to: nonAudioFile, atomically: true, encoding: .utf8)
        createdFilesToCleanup.append(nonAudioFile)

        let scanRes = managerBeforeRestart.scanWithStats(folderPath: managerBeforeRestart.getLocalMusicDir().path)
        let stats = scanRes["stats"] as? [String: Any]
        let totalFiles = stats?["totalFiles"] as? Int ?? 0
        let supportedFiles = stats?["supportedFiles"] as? Int ?? 0
        XCTAssertGreaterThanOrEqual(supportedFiles, 1)
        XCTAssertGreaterThan(
            totalFiles,
            supportedFiles,
            "totalFiles (\(totalFiles)) must strictly exceed supportedFiles (\(supportedFiles)) when non-audio files exist"
        )

        let metaBefore = managerBeforeRestart.parseMetadata(paths: [importedUrl.path], skipAssetProbe: true)
        let idBefore = metaBefore.first?["id"] as? String ?? ""
        XCTAssertTrue(idBefore.hasPrefix("local_"), "ID must have 'local_' prefix, got: \(idBefore)")
        XCTAssertEqual(idBefore.count, 22, "SHA-256 8-byte hex ID must be 6 + 16 = 22 chars, got: \(idBefore)")

        // 模拟 App 重启：使用全新 LocalMusicAndDownloadManager 实例重新解析
        let managerAfterRestart = LocalMusicAndDownloadManager(
            portProvider: { 30489 },
            tokenProvider: { "tok2" }
        ) { _, _ in }

        let metaAfter = managerAfterRestart.parseMetadata(paths: [importedUrl.path], skipAssetProbe: true)
        let idAfter = metaAfter.first?["id"] as? String ?? ""
        XCTAssertEqual(idBefore, idAfter, "Deterministic SHA-256 track ID must remain identical across App restarts")
    }

    /// 验证 3：在 iOS JavaScriptCore 引擎中执行真实 IOSJsBridge 注入脚本，确认能力标志为 false 且无效入口调用不触发误导动作
    func testIosCapabilitiesAndNoMisleadingEntries() {
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let bridge = IOSJsBridge(
            prefs: prefs,
            ncmClient: ncm,
            unblockEngine: unblock,
            httpServer: httpServer,
            audioManager: audio,
            storageManager: storage,
            onStatusBarStyle: { _ in },
            onOpenExternalUrl: { _ in },
            onShowToast: { _ in },
            onPickTextFile: { cb in cb(nil) },
            onPickLocalAudioSources: { cb in cb(["canceled": true, "filePaths": []]) },
            callbackDispatcher: { _, _, _ in }
        )

        let userScript = bridge.makeInjectionScript()
        let ctx = JSContext()!
        ctx.evaluateScript("""
        var window = this;
        window.location = { protocol: 'http:', hostname: '127.0.0.1' };
        var __postedMessages = [];
        window.webkit = {
          messageHandlers: {
            AlgerIOS: {
              postMessage: function(msg) { __postedMessages.push(msg); }
            }
          }
        };
        """)
        ctx.evaluateScript(userScript.source)

        let probe = ctx.evaluateScript("""
        (function() {
          var caps = JSON.parse(window.AlgerAndroid.getCapabilities());
          var eq1 = window.AlgerAndroid.eqSetEnabled(true);
          var eq2 = window.AlgerAndroid.eqSetBandGain(60, 3);
          var eq3 = window.AlgerAndroid.eqReset();
          var lyric = window.AlgerAndroid.setFloatingLyricEnabled(true);
          var bat = window.AlgerAndroid.requestIgnoreBatteryOptimizations();
          return JSON.stringify({
            platform: window.__ALGER_PLATFORM__,
            caps: caps,
            eq1: eq1,
            eq2: eq2,
            eq3: eq3,
            lyric: lyric,
            bat: bat,
            postedCount: __postedMessages.length
          });
        })();
        """)?.toString() ?? "{}"

        let data = probe.data(using: .utf8)!
        let dict = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        XCTAssertEqual(dict?["platform"] as? String, "ios")

        let caps = dict?["caps"] as? [String: Any]
        XCTAssertEqual(caps?["supportsEq"] as? Bool, false)
        XCTAssertEqual(caps?["supportsFloatingLyric"] as? Bool, false)
        XCTAssertEqual(caps?["supportsBatteryOptimization"] as? Bool, false)
        XCTAssertEqual(caps?["supportsAudioCache"] as? Bool, false)

        XCTAssertEqual(dict?["eq1"] as? Bool, false)
        XCTAssertEqual(dict?["eq2"] as? Bool, false)
        XCTAssertEqual(dict?["eq3"] as? Bool, false)
        XCTAssertEqual(dict?["lyric"] as? Bool, false)
        XCTAssertEqual(dict?["bat"] as? Bool, false)
        XCTAssertEqual(dict?["postedCount"] as? Int, 0, "Disabled iOS entries must not send misleading native messages")
    }

    /// 验证 4：SafeHttpGuard 在 iOS 运行时阻断回环/私网/云元数据 IP，并放行 VPN FakeIP (198.18.0.0/15) 与公网媒体地址
    func testSafeHttpGuardBlocksPrivateAndLoopbackTargets() {
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(127, 0, 0, 1))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(169, 254, 169, 254))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(10, 0, 0, 1))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(192, 168, 1, 1))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(172, 16, 0, 1))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(100, 64, 0, 1))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(192, 0, 0, 1))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(0, 0, 0, 0))
        XCTAssertFalse(SafeHttpGuard.isPublicIPv4(224, 0, 0, 1))
        XCTAssertTrue(SafeHttpGuard.isPublicIPv4(8, 8, 8, 8))
        XCTAssertTrue(SafeHttpGuard.isPublicIPv4(198, 18, 0, 1))
        XCTAssertTrue(SafeHttpGuard.isPublicIPv4(198, 19, 255, 254))

        let loopbackUrl = URL(string: "http://127.0.0.1:8080/secret")!
        XCTAssertFalse(
            SafeHttpGuard.validateUrlAndResolve(loopbackUrl, allowedSuffixes: SafeHttpGuard.audioAndProxyAllowedDomains)
        )
        XCTAssertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve(loopbackUrl))
        XCTAssertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve(URL(string: "http://169.254.169.254/latest")!))
        XCTAssertFalse(SafeHttpGuard.validatePublicHttpUrlAndResolve(URL(string: "ftp://8.8.8.8/song.mp3")!))
        XCTAssertTrue(SafeHttpGuard.validatePublicHttpUrlAndResolve(URL(string: "https://198.18.0.1/song.mp3")!))

        for blockedIpv6 in ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::127.0.0.1", "64:ff9b::127.0.0.1", "64:ff9b:1::1", "2001::1", "2002:7f00:1::", "fec0::1", "100::1"] {
            XCTAssertFalse(
                SafeHttpGuard.validatePublicHttpUrlAndResolve(URL(string: "http://[\(blockedIpv6)]:8080/secret")!),
                "Expected IPv6 SSRF target \(blockedIpv6) to be blocked"
            )
        }
        XCTAssertTrue(
            SafeHttpGuard.validatePublicHttpUrlAndResolve(URL(string: "https://[2606:4700:4700::1111]/song.mp3")!)
        )
    }

    /// 验证 5（Phase 1）：iOS 原生桥接暴露 triggerHaptic 并正确派发四类触觉反馈
    func testIosBridgeTriggerHapticBridgeAndNativeFeedback() {
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let bridge = IOSJsBridge(
            prefs: prefs,
            ncmClient: ncm,
            unblockEngine: unblock,
            httpServer: httpServer,
            audioManager: audio,
            storageManager: storage,
            onStatusBarStyle: { _ in },
            onOpenExternalUrl: { _ in },
            onShowToast: { _ in },
            onPickTextFile: { cb in cb(nil) },
            onPickLocalAudioSources: { cb in cb(["canceled": true, "filePaths": []]) },
            callbackDispatcher: { _, _, _ in }
        )

        let userScript = bridge.makeInjectionScript()
        let ctx = JSContext()!
        ctx.evaluateScript("""
        var window = this;
        window.location = { protocol: 'http:', hostname: '127.0.0.1' };
        var __postedMessages = [];
        window.webkit = {
          messageHandlers: {
            AlgerIOS: {
              postMessage: function(msg) { __postedMessages.push(msg); }
            }
          }
        };
        """)
        ctx.evaluateScript(userScript.source)

        let probe = ctx.evaluateScript("""
        (function() {
          window.AlgerAndroid.triggerHaptic('light');
          window.AlgerAndroid.triggerHaptic('medium');
          window.AlgerAndroid.triggerHaptic('selection');
          window.AlgerAndroid.triggerHaptic('success');
          return JSON.stringify(__postedMessages);
        })();
        """)?.toString() ?? "[]"

        let data = probe.data(using: .utf8)!
        let msgs = (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? []
        XCTAssertEqual(msgs.count, 4, "Should post 4 triggerHaptic bridge messages")
        let styles = msgs.compactMap { ($0["payload"] as? [String: Any])?["style"] as? String }
        XCTAssertEqual(styles, ["light", "medium", "selection", "success"])
        XCTAssertTrue(msgs.allSatisfy { ($0["method"] as? String) == "triggerHaptic" })

        // 主线程直接触发系统 FeedbackGenerator，验证无崩溃
        for style in ["light", "medium", "selection", "success", "unknown"] {
            bridge.triggerNativeHaptic(style: style)
        }
    }

    /// 验证 6（Phase 2）：iOS 离线可播 ID 集合聚合（下载索引 songId + 确定性 dl_* + 本地导入 local_*）与音量平滑配置
    func testIosPhase2OfflinePlayableIdsAndAudioEnhancement() throws {
        let manager = LocalMusicAndDownloadManager(
            portProvider: { 30488 },
            tokenProvider: { "tok" }
        ) { _, _ in }

        let dlFilename = "phase2_offline_verify_\(Int(Date().timeIntervalSince1970)).mp3"
        let expectedDest = manager.getDownloadDir().appendingPathComponent(dlFilename)
        createdFilesToCleanup.append(expectedDest)

        let (session, task) = manager.registerDownloadTaskForTesting(
            songId: "99887766",
            filename: dlFilename,
            songInfo: ["id": 99887766, "name": "Offline Verify Track"]
        )
        let tempFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("p2_tmp_\(UUID().uuidString).mp3")
        try Data(repeating: 0x33, count: 1024).write(to: tempFile)
        createdFilesToCleanup.append(tempFile)

        manager.urlSession(session, downloadTask: task, didFinishDownloadingTo: tempFile)
        task.cancel()

        let offline = manager.getOfflinePlayableIds()
        let downloadedIds = offline["downloadedIds"] ?? []
        XCTAssertTrue(downloadedIds.contains("99887766"), "Offline downloadedIds must include original NetEase songId")
        XCTAssertTrue(downloadedIds.contains(where: { $0.hasPrefix("dl_") }), "Offline downloadedIds must include deterministic dl_* ID")

        // 验证 AudioPlayerManager 音量平滑系数切换与恢复
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let exp = expectation(description: "audio enhancement applied")
        audio.setAudioEnhancement(crossfadeMs: 1500, volumeNormalization: true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
            XCTAssertEqual(audio.effectiveTargetVolume(), 0.86, accuracy: 0.01)
            audio.setAudioEnhancement(crossfadeMs: 0, volumeNormalization: false)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                XCTAssertEqual(audio.effectiveTargetVolume(), 1.0, accuracy: 0.01)
                exp.fulfill()
            }
        }
        wait(for: [exp], timeout: 2.0)
    }

    /// 验证 7：iOS 外部音频输出（耳机/蓝牙）检测逻辑与 JS 桥接注入
    func testIosExternalAudioOutputDetectionAndBridgeExposure() {
        XCTAssertFalse(IOSJsBridge.hasExternalAudioOutput([]))
        XCTAssertFalse(IOSJsBridge.hasExternalAudioOutput([.builtInSpeaker]))
        XCTAssertFalse(IOSJsBridge.hasExternalAudioOutput([.builtInReceiver]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.headphones]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.bluetoothA2DP]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.bluetoothHFP]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.bluetoothLE]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.usbAudio]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.airPlay]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.carAudio]))
        XCTAssertTrue(IOSJsBridge.hasExternalAudioOutput([.builtInSpeaker, .bluetoothA2DP]))

        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let bridge = IOSJsBridge(
            prefs: prefs,
            ncmClient: ncm,
            unblockEngine: unblock,
            httpServer: httpServer,
            audioManager: audio,
            storageManager: storage,
            onStatusBarStyle: { _ in },
            onOpenExternalUrl: { _ in },
            onShowToast: { _ in },
            onPickTextFile: { cb in cb(nil) },
            onPickLocalAudioSources: { cb in cb(["canceled": true, "filePaths": []]) },
            callbackDispatcher: { _, _, _ in }
        )

        let ctx = JSContext()!
        ctx.evaluateScript("var window = this; window.location = { protocol: 'http:', hostname: '127.0.0.1' }; window.webkit = { messageHandlers: { AlgerIOS: { postMessage: function() {} } } };")
        ctx.evaluateScript(bridge.makeInjectionScript().source)

        let res = ctx.evaluateScript("""
        (function() {
          var hasFn = typeof window.AlgerAndroid.isAudioOutputExternal === 'function';
          window.__algerUpdateIosAudioOutputExternal(true);
          var afterTrue = window.AlgerAndroid.isAudioOutputExternal();
          window.__algerUpdateIosAudioOutputExternal(false);
          var afterFalse = window.AlgerAndroid.isAudioOutputExternal();
          return JSON.stringify({ hasFn: hasFn, afterTrue: afterTrue, afterFalse: afterFalse });
        })();
        """)?.toString() ?? "{}"
        let dict = (try? JSONSerialization.jsonObject(with: Data(res.utf8))) as? [String: Any]
        XCTAssertEqual(dict?["hasFn"] as? Bool, true)
        XCTAssertEqual(dict?["afterTrue"] as? Bool, true)
        XCTAssertEqual(dict?["afterFalse"] as? Bool, false)
    }

    /// 验证 8：iOS Keychain 敏感凭据安全读写与删除（JS 桥接 + SecureKeychainStore）
    func testIosSecureSecretStoreAndBridgeRoundTrip() {
        let store = SecureKeychainStore()
        let testKey = "cloud_sync_github_token"
        _ = store.removeSecret(key: testKey)
        XCTAssertEqual(store.getSecret(key: testKey), "")
        XCTAssertTrue(store.setSecret(key: testKey, value: "ghp_unit_test_secret_123"))
        XCTAssertEqual(store.getSecret(key: testKey), "ghp_unit_test_secret_123")
        XCTAssertTrue(store.removeSecret(key: testKey))
        XCTAssertEqual(store.getSecret(key: testKey), "")

        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let bridge = IOSJsBridge(
            prefs: prefs,
            ncmClient: ncm,
            unblockEngine: unblock,
            httpServer: httpServer,
            audioManager: audio,
            storageManager: storage,
            onStatusBarStyle: { _ in },
            onOpenExternalUrl: { _ in },
            onShowToast: { _ in },
            onPickTextFile: { cb in cb(nil) },
            onPickLocalAudioSources: { cb in cb(["canceled": true, "filePaths": []]) },
            callbackDispatcher: { _, _, _ in }
        )

        let ctx = JSContext()!
        ctx.evaluateScript("""
        var window = this;
        window.location = { protocol: 'http:', hostname: '127.0.0.1' };
        var __postedSecretMsgs = [];
        window.webkit = {
          messageHandlers: {
            AlgerIOS: {
              postMessage: function(msg) { __postedSecretMsgs.push(msg); }
            }
          }
        };
        """)
        ctx.evaluateScript(bridge.makeInjectionScript().source)

        let res = ctx.evaluateScript("""
        (function() {
          var s1 = window.AlgerAndroid.secureSetSecret('cloud_sync_github_token', 'ghp_abc_999');
          var g1 = window.AlgerAndroid.secureGetSecret('cloud_sync_github_token');
          var r1 = window.AlgerAndroid.secureRemoveSecret('cloud_sync_github_token');
          var g2 = window.AlgerAndroid.secureGetSecret('cloud_sync_github_token');
          return JSON.stringify({ s1: s1, g1: g1, r1: r1, g2: g2, msgs: __postedSecretMsgs.length });
        })();
        """)?.toString() ?? "{}"
        let dict = (try? JSONSerialization.jsonObject(with: Data(res.utf8))) as? [String: Any]
        XCTAssertEqual(dict?["s1"] as? Bool, true)
        XCTAssertEqual(dict?["g1"] as? String, "ghp_abc_999")
        XCTAssertEqual(dict?["r1"] as? Bool, true)
        XCTAssertEqual(dict?["g2"] as? String, "")
        XCTAssertEqual(dict?["msgs"] as? Int, 2)
    }

    /// 验证 9：iOS WebView 导航 Fail-Closed 白名单与 IOSJsBridge 同源注入守卫
    func testIosWebViewNavigationFailClosedAndBridgeOriginGuard() {
        // 1. Fail-Closed 导航白名单验证
        XCTAssertTrue(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "http://127.0.0.1:30488/__app/index.html"), localPort: 30488))
        XCTAssertTrue(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "about:blank"), localPort: 30488))
        XCTAssertFalse(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "http://127.0.0.1:39999/other"), localPort: 30488))
        XCTAssertFalse(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "https://127.0.0.1:30488/__app/index.html"), localPort: 30488))
        XCTAssertFalse(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "http://localhost:30488/__app/index.html"), localPort: 30488))
        XCTAssertFalse(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "https://evil.example.com/"), localPort: 30488))
        XCTAssertFalse(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "file:///etc/passwd"), localPort: 30488))
        XCTAssertFalse(IOSJsBridge.isAllowedWebViewNavigationUrl(URL(string: "javascript:alert(1)"), localPort: 30488))

        // 2. 外部系统浏览器拉起约束：仅用户点击 / 新窗口的合法 http(s) 外链才允许拉起，重定向/脚本跳转与危险 scheme 一律忽略
        XCTAssertTrue(IOSJsBridge.shouldOpenExternalBrowser(for: URL(string: "https://github.com/erryp8126-source"), localPort: 30488, isLinkOrNewWindow: true))
        XCTAssertFalse(IOSJsBridge.shouldOpenExternalBrowser(for: URL(string: "https://github.com/erryp8126-source"), localPort: 30488, isLinkOrNewWindow: false))
        XCTAssertFalse(IOSJsBridge.shouldOpenExternalBrowser(for: URL(string: "file:///tmp/x"), localPort: 30488, isLinkOrNewWindow: true))
        XCTAssertFalse(IOSJsBridge.shouldOpenExternalBrowser(for: URL(string: "javascript:alert(1)"), localPort: 30488, isLinkOrNewWindow: true))
        XCTAssertFalse(IOSJsBridge.shouldOpenExternalBrowser(for: URL(string: "http://127.0.0.1:30488/__app/index.html"), localPort: 30488, isLinkOrNewWindow: true))

        // 3. 注入脚本源校验：非 http://127.0.0.1 源下绝不挂载 window.AlgerAndroid 与凭据访问方法
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let bridge = IOSJsBridge(
            prefs: prefs,
            ncmClient: ncm,
            unblockEngine: unblock,
            httpServer: httpServer,
            audioManager: audio,
            storageManager: storage,
            onStatusBarStyle: { _ in },
            onOpenExternalUrl: { _ in },
            onShowToast: { _ in },
            onPickTextFile: { cb in cb(nil) },
            onPickLocalAudioSources: { cb in cb(["canceled": true, "filePaths": []]) },
            callbackDispatcher: { _, _, _ in }
        )
        let scriptSource = bridge.makeInjectionScript().source

        for (proto, host) in [("https:", "evil.example.com"), ("about:", ""), ("http:", "localhost"), ("file:", "")] {
            let ctx = JSContext()!
            ctx.evaluateScript("var window = this; window.location = { protocol: '\(proto)', hostname: '\(host)' };")
            ctx.evaluateScript(scriptSource)
            let hasBridge = ctx.evaluateScript("typeof window.AlgerAndroid !== 'undefined'")?.toBool() ?? true
            XCTAssertFalse(hasBridge, "Bridge must NOT mount for origin \(proto)//\(host)")
        }
    }

    /// 验证 10：saveTextFile 隔离写入 Downloads/Backups/ 子目录且严格校验 .json/.txt 后缀
    func testSaveTextFileIsolatedToBackupsDirectoryAndAllowedExtensions() {
        let manager = LocalMusicAndDownloadManager(
            portProvider: { 30488 },
            tokenProvider: { "tok" }
        ) { _, _ in }

        let invalidExtRes = manager.saveTextFile(filename: "index.json.mp3", content: "{\"ok\":1}")
        XCTAssertEqual(invalidExtRes["success"] as? Bool, true)
        let invalidExtPath = invalidExtRes["path"] as? String ?? ""
        createdFilesToCleanup.append(URL(fileURLWithPath: invalidExtPath))
        XCTAssertTrue(invalidExtPath.contains("/Backups/"), "Must isolate text backups into Backups/, got: \(invalidExtPath)")
        XCTAssertTrue(invalidExtPath.hasSuffix(".mp3.json"), "Non-.json/.txt filename must have .json appended: \(invalidExtPath)")

        let txtRes = manager.saveTextFile(filename: "my_notes.txt", content: "hello")
        XCTAssertEqual(txtRes["success"] as? Bool, true)
        let txtPath = txtRes["path"] as? String ?? ""
        createdFilesToCleanup.append(URL(fileURLWithPath: txtPath))
        XCTAssertTrue(txtPath.contains("/Backups/"))
        XCTAssertTrue(txtPath.hasSuffix("/my_notes.txt"))

        let jsonRes = manager.saveTextFile(filename: "sync_backup.json", content: "{}")
        XCTAssertEqual(jsonRes["success"] as? Bool, true)
        let jsonPath = jsonRes["path"] as? String ?? ""
        createdFilesToCleanup.append(URL(fileURLWithPath: jsonPath))
        XCTAssertTrue(jsonPath.contains("/Backups/"))
        XCTAssertTrue(jsonPath.hasSuffix("/sync_backup.json"))
    }

    /// 验证 11（Batch 3 H-12）：iOS /bind/* 路由接入、B 站 / QQ 独立域名白名单、HTTPS 校验与 Cookie 解析
    func testPlatformAuthProxyRoutingAllowlistsAndParsers() {
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let server = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)

        let qqBad = server.dispatchBindForTesting(path: "/bind/qq/qr/poll", params: ["qrsig": "abc; evil=1"])
        XCTAssertEqual(qqBad.status, 200)
        XCTAssertTrue(qqBad.body.contains("\"status\":\"error\""))

        let biliMissing = server.dispatchBindForTesting(path: "/bind/bilibili/qr/poll", params: [:])
        XCTAssertEqual(biliMissing.status, 200)
        XCTAssertTrue(biliMissing.body.contains("\"status\":\"error\""))

        let unknownRoute = server.dispatchBindForTesting(path: "/bind/unknown/endpoint", params: [:])
        XCTAssertEqual(unknownRoute.status, 404)

        XCTAssertEqual(PlatformAuthProxy.computeQqPtqrToken(""), 0)
        XCTAssertGreaterThan(PlatformAuthProxy.computeQqPtqrToken("test_qrsig_value"), 0)
        XCTAssertFalse(PlatformAuthProxy.isValidQrsig(""))
        XCTAssertFalse(PlatformAuthProxy.isValidQrsig("abc; inject=1"))
        XCTAssertTrue(PlatformAuthProxy.isValidQrsig("valid_qrsig_123"))

        let waiting = PlatformAuthProxy.parseQqPtuiCB("ptuiCB('66','0','','0','二维码未失效。', '')")
        XCTAssertEqual(waiting.status, "waiting")
        let confirmed = PlatformAuthProxy.parseQqPtuiCB("ptuiCB('0','0','https://ssl.ptlogin2.qq.com/check_sig?ok=1','0','登录成功！', '小庞')")
        XCTAssertEqual(confirmed.status, "confirmed")
        XCTAssertEqual(confirmed.nickname, "小庞")

        let biliMap = PlatformAuthProxy.extractBilibiliCookieMap(
            setCookies: ["SESSDATA=s123; Path=/; HttpOnly", "bili_jct=csrf1; Path=/", "DedeUserID=9876; Path=/", "IGNORE=x"],
            redirectUrl: nil
        )
        XCTAssertEqual(biliMap["SESSDATA"], "s123")
        XCTAssertEqual(biliMap["DedeUserID"], "9876")
        XCTAssertNil(biliMap["IGNORE"])

        let qqMap = PlatformAuthProxy.extractQqCookieMap(
            setCookies: ["qm_keyst=qmk_1; Path=/", "uin=o00123456; Path=/"],
            existingCookie: "p_skey=ps_2; IGNORED=foo"
        )
        XCTAssertEqual(qqMap["qm_keyst"], "qmk_1")
        XCTAssertEqual(qqMap["p_skey"], "ps_2")
        XCTAssertNil(qqMap["IGNORED"])
        XCTAssertEqual(PlatformAuthProxy.normalizeQqUin("o00123456"), "123456")

        XCTAssertTrue(SafeHttpGuard.validateUrlSyntax(
            URL(string: "https://passport.bilibili.com/x/web")!,
            allowedSuffixes: SafeHttpGuard.bilibiliAuthAllowedDomains,
            requireHttps: true
        ))
        XCTAssertFalse(SafeHttpGuard.validateUrlSyntax(
            URL(string: "https://passport.bilibili.com/x/web")!,
            allowedSuffixes: SafeHttpGuard.qqAuthAllowedDomains,
            requireHttps: true
        ))
        XCTAssertFalse(SafeHttpGuard.validateUrlSyntax(
            URL(string: "http://ssl.ptlogin2.qq.com/check_sig")!,
            allowedSuffixes: SafeHttpGuard.qqAuthAllowedDomains,
            requireHttps: true
        ))
    }

    /// 验证 12（Batch 3 H-13 / H-14）：LocalHttpServer Header/Body 上限、Content-Length 溢出防护与 Range 解析
    func testLocalHttpServerFrameLimitsOverflowAndRangeParsing() {
        let valid = Data("GET /__alger_health HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n".utf8)
        XCTAssertEqual(LocalHttpServer.evaluateIncomingRequestFrame(buffer: valid), .complete(expectedTotal: valid.count))

        let overflow = Data("POST /login HTTP/1.1\r\nContent-Length: 9223372036854775807\r\n\r\n".utf8)
        XCTAssertEqual(LocalHttpServer.evaluateIncomingRequestFrame(buffer: overflow), .reject(status: 413, message: "Payload Too Large"))

        let negative = Data("POST /login HTTP/1.1\r\nContent-Length: -5\r\n\r\n".utf8)
        XCTAssertEqual(LocalHttpServer.evaluateIncomingRequestFrame(buffer: negative), .reject(status: 400, message: "Invalid Content-Length"))

        let chunked = Data("POST /login HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n".utf8)
        XCTAssertEqual(LocalHttpServer.evaluateIncomingRequestFrame(buffer: chunked), .reject(status: 501, message: "Transfer-Encoding Not Supported"))

        let hugeHeaders = Data(repeating: 0x41, count: LocalHttpServer.maxHeaderBytes + 64)
        XCTAssertEqual(LocalHttpServer.evaluateIncomingRequestFrame(buffer: hugeHeaders), .reject(status: 431, message: "Request Header Fields Too Large"))

        let oversizedBody = Data("POST /login HTTP/1.1\r\nContent-Length: \(LocalHttpServer.maxBodyBytes + 1)\r\n\r\n".utf8)
        XCTAssertEqual(LocalHttpServer.evaluateIncomingRequestFrame(buffer: oversizedBody), .reject(status: 413, message: "Payload Too Large"))

        XCTAssertEqual(LocalHttpServer.parseByteRange(header: "bytes=-500", totalLength: 1000), .partial(start: 500, end: 999))
        XCTAssertEqual(LocalHttpServer.parseByteRange(header: "bytes=-2000", totalLength: 1000), .partial(start: 0, end: 999))
        XCTAssertEqual(LocalHttpServer.parseByteRange(header: "bytes=100-", totalLength: 1000), .partial(start: 100, end: 999))
        XCTAssertEqual(LocalHttpServer.parseByteRange(header: "bytes=0-99", totalLength: 1000), .partial(start: 0, end: 99))
        XCTAssertEqual(LocalHttpServer.parseByteRange(header: "bytes=1000-2000", totalLength: 1000), .unsatisfiable)
        XCTAssertEqual(LocalHttpServer.parseByteRange(header: "bytes=-0", totalLength: 1000), .unsatisfiable)
        XCTAssertEqual(LocalHttpServer.parseByteRange(header: "bytes=500-100", totalLength: 1000), .unsatisfiable)
        XCTAssertEqual(LocalHttpServer.parseByteRange(header: nil, totalLength: 1000), .full)
    }

    /// 验证 13（Batch 3 H-17 / H-19 / L-03）：封面 Query 编码、ExternalPlaylistParser 切片边界与封面参数 ?/& 拼接
    func testLocalCoverUrlEncodingAndExternalPlaylistBoundary() {
        let specialPath = "/var/mobile/Documents/LocalMusic/AC+DC 100%&live.flac"
        let coverUrl = LocalMusicAndDownloadManager.buildLocalCoverUrl(path: specialPath, port: 30488, token: "tok+1=2")
        XCTAssertFalse(coverUrl.contains("+"), "Literal '+' must be percent-encoded as %2B: \(coverUrl)")
        let comps = URLComponents(string: coverUrl)
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "path" })?.value, specialPath)
        XCTAssertEqual(comps?.queryItems?.first(where: { $0.name == "token" })?.value, "tok+1=2")

        XCTAssertNil(ExternalPlaylistParser.extractJsonObjectSlice(from: "broken } before { payload"))
        XCTAssertEqual(ExternalPlaylistParser.extractJsonObjectSlice(from: "cb({\"code\":200});"), "{\"code\":200}")

        XCTAssertEqual(
            AudioPlayerManager.appendCoverSizeParam("https://p1.music.126.net/a.jpg"),
            "https://p1.music.126.net/a.jpg?param=300y300"
        )
        XCTAssertEqual(
            AudioPlayerManager.appendCoverSizeParam("https://p1.music.126.net/a.jpg?auth=xyz"),
            "https://p1.music.126.net/a.jpg?auth=xyz&param=300y300"
        )
        XCTAssertEqual(
            AudioPlayerManager.appendCoverSizeParam("https://p1.music.126.net/a.jpg?param=120y120"),
            "https://p1.music.126.net/a.jpg?param=120y120"
        )
        XCTAssertEqual(
            AudioPlayerManager.appendCoverSizeParam("http://127.0.0.1:30488/local-cover?path=a"),
            "http://127.0.0.1:30488/local-cover?path=a"
        )
    }

    /// 验证 14（Batch 3 H-22）：IOSJsBridge 在 audioLoad / audioStop / 原生推送时同步更新 _audioState 与 _activeTrack
    func testIosBridgeAudioStateAndActiveTrackSync() {
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let bridge = IOSJsBridge(
            prefs: prefs,
            ncmClient: ncm,
            unblockEngine: unblock,
            httpServer: httpServer,
            audioManager: audio,
            storageManager: storage,
            onStatusBarStyle: { _ in },
            onOpenExternalUrl: { _ in },
            onShowToast: { _ in },
            onPickTextFile: { cb in cb(nil) },
            onPickLocalAudioSources: { cb in cb(["canceled": true, "filePaths": []]) },
            callbackDispatcher: { _, _, _ in }
        )

        let ctx = JSContext()!
        ctx.evaluateScript("var window = this; window.location = { protocol: 'http:', hostname: '127.0.0.1' }; window.webkit = { messageHandlers: { AlgerIOS: { postMessage: function() {} } } };")
        ctx.evaluateScript(bridge.makeInjectionScript().source)

        let res = ctx.evaluateScript("""
        (function() {
          window.AlgerAndroid.audioLoad(JSON.stringify({
            instanceId: 7,
            songId: '12345',
            url: 'https://cdn.example.com/1.mp3',
            title: 'Test Track',
            artist: 'Tester',
            album: 'Album',
            cover: 'https://img/1.jpg',
            seekTime: 12,
            durationSec: 180,
            autoplay: true
          }));
          var afterLoadTrack = JSON.parse(window.AlgerAndroid.audioGetActiveTrack());
          var afterLoadState = JSON.parse(window.AlgerAndroid.audioGetState());
          window.__algerUpdateIosStateCache({ position: 42, playing: false });
          window.__algerUpdateIosActiveTrack({ hasActiveTrack: true, songId: '12345', position: 42, playing: false });
          var afterNativeTrack = JSON.parse(window.AlgerAndroid.audioGetActiveTrack());
          var afterNativeState = JSON.parse(window.AlgerAndroid.audioGetState());
          window.AlgerAndroid.audioStop();
          var afterStopTrack = JSON.parse(window.AlgerAndroid.audioGetActiveTrack());
          var afterStopState = JSON.parse(window.AlgerAndroid.audioGetState());
          return JSON.stringify({
            afterLoadTrack: afterLoadTrack,
            afterLoadState: afterLoadState,
            afterNativeTrack: afterNativeTrack,
            afterNativeState: afterNativeState,
            afterStopTrack: afterStopTrack,
            afterStopState: afterStopState
          });
        })();
        """)?.toString() ?? "{}"
        let dict = (try? JSONSerialization.jsonObject(with: Data(res.utf8))) as? [String: Any]
        let afterLoadTrack = dict?["afterLoadTrack"] as? [String: Any]
        let afterLoadState = dict?["afterLoadState"] as? [String: Any]
        let afterNativeTrack = dict?["afterNativeTrack"] as? [String: Any]
        let afterNativeState = dict?["afterNativeState"] as? [String: Any]
        let afterStopTrack = dict?["afterStopTrack"] as? [String: Any]
        let afterStopState = dict?["afterStopState"] as? [String: Any]

        XCTAssertEqual(afterLoadTrack?["hasActiveTrack"] as? Bool, true)
        XCTAssertEqual(afterLoadTrack?["songId"] as? String, "12345")
        XCTAssertEqual(afterLoadTrack?["playing"] as? Bool, true)
        XCTAssertEqual(afterLoadState?["position"] as? Double, 12)
        XCTAssertEqual(afterNativeTrack?["position"] as? Double, 42)
        XCTAssertEqual(afterNativeState?["playing"] as? Bool, false)
        XCTAssertEqual(afterStopTrack?["hasActiveTrack"] as? Bool, false)
        XCTAssertEqual(afterStopState?["playing"] as? Bool, false)
    }

    /// 验证 15（Item 7）：LocalHttpServer 对 LX Worker 响应下发严格 Content-Security-Policy，阻断 Worker 嵌套与网络访问
    func testLocalHttpServerWorkerCspHeaders() {
        let workerCsp = LocalHttpServer.workerCspHeaderFor(
            path: "assets/lxScriptSandbox.worker-abc123.js",
            secFetchDest: nil
        )
        XCTAssertNotNil(workerCsp)
        XCTAssertTrue(workerCsp?.contains("script-src 'self' 'unsafe-eval' blob:") == true)
        XCTAssertTrue(workerCsp?.contains("worker-src 'none'") == true)
        XCTAssertTrue(workerCsp?.contains("connect-src 'none'") == true)

        let fetchDestWorkerCsp = LocalHttpServer.workerCspHeaderFor(
            path: "assets/index-abc123.js",
            secFetchDest: "worker"
        )
        XCTAssertEqual(fetchDestWorkerCsp, LocalHttpServer.workerSandboxCsp)

        let normalScriptCsp = LocalHttpServer.workerCspHeaderFor(
            path: "assets/index-abc123.js",
            secFetchDest: "script"
        )
        XCTAssertNil(normalScriptCsp)
    }

    /// 验证 16（Item 6 追补）：planSyncHostRegistration 放行内置域并要求新增/升级自定义同步主机确认一次
    func testPlanSyncHostRegistrationRequiresConfirmForCustomHosts() {
        let builtinPlan = SafeHttpGuard.planSyncHostRegistration(
            rawUrls: ["https://pylqgtrhbrbabxrdtkyq.supabase.co", "https://dav.jianguoyun.com/dav/"],
            retainRawUrls: ["https://pylqgtrhbrbabxrdtkyq.supabase.co", "https://dav.jianguoyun.com/dav/"],
            existingConfirmedHosts: []
        )
        XCTAssertTrue(builtinPlan.pendingHosts.isEmpty)
        XCTAssertTrue(SafeHttpGuard.isAllowedSyncHost("dav.jianguoyun.com", allowedSyncHosts: []))

        let customPlan = SafeHttpGuard.planSyncHostRegistration(
            rawUrls: ["https://sync.my-nas.example/dav/"],
            retainRawUrls: ["https://sync.my-nas.example/dav/", "https://old-confirmed.example/dav/"],
            existingConfirmedHosts: ["old-confirmed.example", "removed-stale.example"]
        )
        XCTAssertEqual(customPlan.pendingHosts, ["sync.my-nas.example"])
        XCTAssertTrue(customPlan.confirmedHosts.contains("old-confirmed.example"))
        XCTAssertFalse(customPlan.confirmedHosts.contains("removed-stale.example"))
        XCTAssertFalse(customPlan.confirmedHosts.contains("sync.my-nas.example"))
        XCTAssertFalse(SafeHttpGuard.isAllowedSyncHost("sync.my-nas.example", allowedSyncHosts: customPlan.confirmedHosts))
    }

    /// 验证 17（U3）：IOSJsBridge 对 JS 声明 supportsNativeQrScanner=true 且原生扫码器可初始化
    @MainActor
    func testIosBridgeDeclaresNativeQrScannerCapabilityAndInstantiatesVc() {
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let bridge = IOSJsBridge(
            prefs: prefs,
            ncmClient: ncm,
            unblockEngine: unblock,
            httpServer: httpServer,
            audioManager: audio,
            storageManager: storage,
            onStatusBarStyle: { _ in },
            onOpenExternalUrl: { _ in },
            onShowToast: { _ in },
            onPickTextFile: { cb in cb(nil) },
            onPickLocalAudioSources: { cb in cb(["canceled": true, "filePaths": [String]()]) },
            callbackDispatcher: { _, _, _ in }
        )

        let ctx = JSContext()!
        ctx.evaluateScript("var window = this; window.location = { protocol: 'http:', hostname: '127.0.0.1' }; window.webkit = { messageHandlers: { AlgerIOS: { postMessage: function() {} } } };")
        ctx.evaluateScript(bridge.makeInjectionScript().source)

        let capStr = ctx.evaluateScript("window.AlgerAndroid.getCapabilities()")?.toString() ?? "{}"
        let caps = (try? JSONSerialization.jsonObject(with: Data(capStr.utf8))) as? [String: Any]
        XCTAssertEqual(caps?["supportsNativeQrScanner"] as? Bool, true)

        let scanner = QrScannerViewController { _ in }
        XCTAssertNotNil(scanner)
    }

    /// 验证 18（Review Item 6）：真实 Apple iOS WebKit（WKWebView）下 opaque <iframe sandbox="allow-scripts"> 的音源脚本加载、eval/new Function 与同步死循环对主页面事件循环影响
    @MainActor
    func testIosWebKitOpaqueIframeSandboxLoadingEvalAndLoopBehavior() {
        let exp = expectation(description: "iOS WebKit opaque iframe sandbox probe completes")
        var resultJson: String?

        let handler = WebKitSandboxProbeHandler { json in
            if resultJson == nil {
                resultJson = json
                exp.fulfill()
            }
        }

        let ucc = WKUserContentController()
        ucc.add(handler, name: "sandboxProbe")
        defer {
            ucc.removeScriptMessageHandler(forName: "sandboxProbe")
        }

        let config = WKWebViewConfiguration()
        config.userContentController = ucc
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 320, height: 480), configuration: config)

        let iframeSrcdoc = #"""
        <!doctype html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; connect-src 'none'; worker-src 'none'; child-src 'none'; frame-src 'none'; img-src 'none'; object-src 'none'; base-uri 'none'">
        </head>
        <body>
        <script>
        (function () {
          for (var k of ['fetch', 'XMLHttpRequest', 'Worker', 'SharedWorker', 'WebTransport']) {
            try { Object.defineProperty(globalThis, k, { configurable: false, writable: false, value: undefined }); } catch (e) {}
          }
          var inited = false;
          var reqFn = null;
          globalThis.lx = {
            EVENT_NAMES: { inited: 'inited', request: 'request' },
            on: function (ev, fn) { if (ev === 'request') reqFn = fn; },
            send: function (ev) { if (ev === 'inited') inited = true; }
          };

          async function runProbe() {
            var report = {
              iframeOrigin: String(window.origin),
              blobImportOk: false,
              evalOk: false,
              fnOk: false,
              execMethod: '',
              scriptLoaded: false,
              allAttacksBlocked: false,
              busyLoopDone: false,
              busyElapsedMs: 0,
              errors: []
            };
            var lxCode =
              "var v1 = eval('21 + 21');\n" +
              "var v2 = new Function('return 45 + 54')();\n" +
              "lx.on(lx.EVENT_NAMES.request, async function () { return { v1: v1, v2: v2 }; });\n" +
              "lx.send(lx.EVENT_NAMES.inited, { sources: {} });";

            globalThis.__lxExecStarted = false;
            var blobCode =
              "globalThis.__lxExecStarted = true;\n" +
              lxCode +
              "\nexport {};";
            var blobUrl = URL.createObjectURL(new Blob([blobCode], { type: 'text/javascript;charset=utf-8' }));
            try {
              await import(blobUrl);
              report.blobImportOk = true;
              report.execMethod = 'blob-import';
            } catch (err) {
              report.errors.push('blobImport:' + (err && err.message ? err.message : String(err)));
              if (!globalThis.__lxExecStarted) {
                var AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
                await (new AsyncFn('lx', lxCode))(globalThis.lx);
                report.execMethod = 'async-function-fallback';
              }
            } finally {
              URL.revokeObjectURL(blobUrl);
            }

            report.scriptLoaded = Boolean(inited && reqFn);
            if (reqFn) {
              var out = await reqFn();
              report.evalOk = Boolean(out && out.v1 === 42);
              report.fnOk = Boolean(out && out.v2 === 99);
            }

            var attacks = {};
            try { await fetch('https://example.com/'); attacks.fetch = 'allowed'; } catch (e) { attacks.fetch = 'blocked'; }
            try { new Worker('x.js'); attacks.worker = 'allowed'; } catch (e) { attacks.worker = 'blocked'; }
            try { new SharedWorker('x.js'); attacks.sw = 'allowed'; } catch (e) { attacks.sw = 'blocked'; }
            try { await import('https://example.com/x.js'); attacks.imp = 'allowed'; } catch (e) { attacks.imp = 'blocked'; }
            try { parent.document.title = 'pwn'; attacks.dom = 'allowed'; } catch (e) { attacks.dom = 'blocked'; }
            report.allAttacksBlocked = Object.values(attacks).every(function (v) { return v === 'blocked'; });

            // 让父页面先调度一次 20ms 定时器心跳，随后执行 500ms 同步忙等，实测单线程阻塞时长
            await new Promise(function (resolve) { setTimeout(resolve, 60); });
            var t0 = performance.now();
            while (performance.now() - t0 < 500) {}
            report.busyElapsedMs = Math.round(performance.now() - t0);
            report.busyLoopDone = report.busyElapsedMs >= 450;

            window.parent.postMessage(Object.assign({ type: '__probe_done__' }, report), '*');
          }

          runProbe().catch(function (e) {
            window.parent.postMessage({ type: '__probe_done__', fatal: String(e && e.message ? e.message : e) }, '*');
          });
        })();
        </script>
        </body>
        </html>
        """#

        guard let encodedSrcdoc = try? JSONSerialization.data(withJSONObject: [iframeSrcdoc]),
              let srcdocJsonRaw = String(data: encodedSrcdoc, encoding: .utf8) else {
            XCTFail("Failed to JSON-encode iframe srcdoc")
            return
        }
        let safeSrcdocExpr = srcdocJsonRaw.replacingOccurrences(of: "</", with: "<\\/")

        let harnessHtml = """
        <!doctype html>
        <html>
        <head><meta charset="utf-8"></head>
        <body>
        <script>
        (function () {
          var iframe = document.createElement('iframe');
          iframe.setAttribute('sandbox', 'allow-scripts');
          var lastTick = performance.now();
          var maxGapMs = 0;
          var timer = setInterval(function () {
            var now = performance.now();
            var gap = now - lastTick;
            if (gap > maxGapMs) maxGapMs = gap;
            lastTick = now;
          }, 25);

          window.addEventListener('message', function (e) {
            var d = e.data;
            if (!d || d.type !== '__probe_done__') return;
            var finalGap = performance.now() - lastTick;
            if (finalGap > maxGapMs) maxGapMs = finalGap;
            clearInterval(timer);
            d.maxParentGapMs = Math.round(maxGapMs);
            window.webkit.messageHandlers.sandboxProbe.postMessage(JSON.stringify(d));
          });

          iframe.srcdoc = (\(safeSrcdocExpr))[0];
          document.body.appendChild(iframe);
        })();
        </script>
        </body>
        </html>
        """;

        webView.loadHTMLString(harnessHtml, baseURL: URL(string: "https://pwa.xiaopang.test/"))
        wait(for: [exp], timeout: 15.0)

        let raw = resultJson ?? "{}"
        print("[WebKitOpaqueIframeProbe] \(raw)")
        let dict = (try? JSONSerialization.jsonObject(with: Data(raw.utf8))) as? [String: Any]
        XCTAssertNotNil(dict, "Expected JSON probe result from WKWebView, got: \(raw)")
        XCTAssertNil(dict?["fatal"], "Probe should not fail fatally: \(raw)")
        XCTAssertEqual(dict?["iframeOrigin"] as? String, "null")
        XCTAssertEqual(dict?["scriptLoaded"] as? Bool, true)
        XCTAssertEqual(dict?["evalOk"] as? Bool, true)
        XCTAssertEqual(dict?["fnOk"] as? Bool, true)
        XCTAssertEqual(dict?["allAttacksBlocked"] as? Bool, true)
        XCTAssertEqual(dict?["busyLoopDone"] as? Bool, true)
        let maxParentGapMs = (dict?["maxParentGapMs"] as? Int) ?? 0
        XCTAssertGreaterThanOrEqual(maxParentGapMs, 350, "Expected synchronous loop in opaque iframe to stall shared parent event loop >=350ms, got: \(maxParentGapMs)")
    }
}
