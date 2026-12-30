import AVFoundation
import XCTest
import JavaScriptCore

final class Batch3VerificationTests: XCTestCase {
    func testClearRecordsKeepsMusicLyricsAndBackups() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: dir.appendingPathComponent("Backups"), withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }
        let index = dir.appendingPathComponent(".index.json")
        let names = ["local.wav", "local.lrc", "Backups/copy.json"]
        for name in names { try Data(name.utf8).write(to: dir.appendingPathComponent(name)) }
        XCTAssertTrue(LocalMusicAndDownloadManager.clearRecords(in: dir, indexFile: index))
        let records = try JSONDecoder().decode([String: String].self, from: Data(contentsOf: index))
        XCTAssertEqual(records, ["local.wav": ""])
        for name in names {
            XCTAssertEqual(try Data(contentsOf: dir.appendingPathComponent(name)), Data(name.utf8))
        }
    }

    private var createdFilesToCleanup: [URL] = []

    private func writeSampleAudio(to url: URL) throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 8_000, channels: 1)!
        let wav = try AVAudioFile(forWriting: url, settings: format.settings)
        let samples = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 8_000)!
        samples.frameLength = 8_000
        for frame in 0..<8_000 {
            samples.floatChannelData![0][frame] = sin(Float(frame) * 0.25) * 0.1
        }
        try wav.write(from: samples)
    }

    func testPreviewAndDownloadValidation() throws {
        XCTAssertTrue(AudioPlayerManager.isPreviewResponse(["freeTrialInfo": ["start": 0]], expectedMs: 0, isPodcast: false))
        let preview: [String: Any] = ["time": 52_000, "freeTrialInfo": NSNull()]
        XCTAssertTrue(AudioPlayerManager.isPreviewResponse(preview, expectedMs: 270_000, isPodcast: false))
        XCTAssertFalse(AudioPlayerManager.isPreviewResponse(preview, expectedMs: 270_000, isPodcast: true))
        XCTAssertFalse(AudioPlayerManager.isPreview(actualMs: 55_000, expectedMs: 100_000, isPodcast: false))
        XCTAssertFalse(AudioPlayerManager.isPreview(actualMs: 8_000, expectedMs: 70_000, isPodcast: false))
        let url = URL(string: "https://example.org/song.mp3")!
        for status in [200, 206, 403] {
            let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)
            XCTAssertEqual(LocalMusicAndDownloadManager.acceptsResponse(response), status == 200)
        }
        let range = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Range": "bytes 0-50/100"])
        XCTAssertFalse(LocalMusicAndDownloadManager.acceptsResponse(range))
        let original = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).wav")
        try writeSampleAudio(to: original)
        createdFilesToCleanup.append(original)
        let second = LocalMusicAndDownloadManager.uniqueTarget(original)
        XCTAssertNotEqual(original, second)
        XCTAssertTrue(FileManager.default.fileExists(atPath: original.path))
    }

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

        let filename = "sim_verify_progress_\(Int(Date().timeIntervalSince1970)).wav"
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
            .appendingPathComponent("sim_dl_tmp_\(UUID().uuidString).wav")
        try writeSampleAudio(to: tempFile)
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

        let dlFilename = "phase2_offline_verify_\(Int(Date().timeIntervalSince1970)).wav"
        let expectedDest = manager.getDownloadDir().appendingPathComponent(dlFilename)
        createdFilesToCleanup.append(expectedDest)

        let (session, task) = manager.registerDownloadTaskForTesting(
            songId: "99887766",
            filename: dlFilename,
            songInfo: ["id": 99887766, "name": "Offline Verify Track"]
        )
        let tempFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("p2_tmp_\(UUID().uuidString).wav")
        try writeSampleAudio(to: tempFile)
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

    /// 验证 18（Review Item 6）：在 iOS Simulator 的 Apple JavaScriptCore 引擎中验证 eval / new Function 与 AsyncFunction 兜底路径可正常加载并调用 lx 脚本
    func testIosJavaScriptCoreSandboxEvalAndAsyncFunctionFallback() {
        let ctx = JSContext()!
        let exp = expectation(description: "JSC AsyncFunction fallback resolves")
        var didFulfill = false
        let markDone: @convention(block) () -> Void = {
            if !didFulfill {
                didFulfill = true
                exp.fulfill()
            }
        }
        ctx.setObject(markDone, forKeyedSubscript: "__markDone" as NSString)

        let probeResult = ctx.evaluateScript("""
        (function () {
          var initedPayload = null;
          var requestHandler = null;
          var lx = {
            EVENT_NAMES: { inited: 'inited', request: 'request' },
            on: function (ev, fn) {
              if (ev === 'request') requestHandler = fn;
            },
            send: function (ev, data) {
              if (ev === 'inited') initedPayload = data;
            }
          };
          globalThis.lx = lx;
          var AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
          var lxScript =
            "var v1 = eval('21 + 21');\\n" +
            "var v2 = new Function('return 45 + 54')();\\n" +
            "lx.on(lx.EVENT_NAMES.request, async function (req) { return { v1: v1, v2: v2, source: req && req.source }; });\\n" +
            "lx.send(lx.EVENT_NAMES.inited, { sources: { kw: { type: 'music' } } });";
          var fallbackRunner = new AsyncFunction('globalThisRef', 'lx', lxScript);
          globalThis.__probeOut = {
            evalDirect: eval('21 + 21'),
            fnDirect: new Function('return 45 + 54')(),
            inited: false,
            reqV1: 0,
            reqV2: 0,
            reqSource: '',
            err: ''
          };
          fallbackRunner(globalThis, lx).then(function () {
            globalThis.__probeOut.inited = Boolean(initedPayload && initedPayload.sources && initedPayload.sources.kw);
            if (!requestHandler) {
              __markDone();
              return;
            }
            Promise.resolve(requestHandler({ source: 'kw' })).then(function (res) {
              globalThis.__probeOut.reqV1 = res ? res.v1 : 0;
              globalThis.__probeOut.reqV2 = res ? res.v2 : 0;
              globalThis.__probeOut.reqSource = res && res.source ? String(res.source) : '';
              __markDone();
            }).catch(function (e) {
              globalThis.__probeOut.err = String(e && e.message ? e.message : e);
              __markDone();
            });
          }).catch(function (e) {
            globalThis.__probeOut.err = String(e && e.message ? e.message : e);
            __markDone();
          });
          return true;
        })();
        """)

        XCTAssertTrue(probeResult?.toBool() == true)
        wait(for: [exp], timeout: 5.0)

        let outJson = ctx.evaluateScript("JSON.stringify(globalThis.__probeOut)")?.toString() ?? "{}"
        let outDict = (try? JSONSerialization.jsonObject(with: Data(outJson.utf8))) as? [String: Any]
        XCTAssertEqual(outDict?["err"] as? String, "")
        XCTAssertEqual(outDict?["evalDirect"] as? Int, 42)
        XCTAssertEqual(outDict?["fnDirect"] as? Int, 99)
        XCTAssertEqual(outDict?["inited"] as? Bool, true)
        XCTAssertEqual(outDict?["reqV1"] as? Int, 42)
        XCTAssertEqual(outDict?["reqV2"] as? Int, 99)
        XCTAssertEqual(outDict?["reqSource"] as? String, "kw")
    }

    /// 验证 20：iOS 异步 Keychain 桥接返回真实结果，写入失败时严格 fail-closed 返回 "false" 且不伪造成功
    func testIosAsyncSecureSecretReturnsRealKeychainResultAndFailsClosed() {
        let store = SecureKeychainStore()
        let pendingKey = "cloud_sync_pending_migration_code"
        let quickKey = "cloud_sync_quick_code"
        _ = store.removeSecret(key: pendingKey)
        _ = store.removeSecret(key: quickKey)
        defer {
            store.testForceWriteFailure = false
            _ = store.removeSecret(key: pendingKey)
            _ = store.removeSecret(key: quickKey)
        }

        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let unblock = MusicUnblockEngine()
        let httpServer = LocalHttpServer(ncmClient: ncm, unblockEngine: unblock)
        let audio = AudioPlayerManager(ncmClient: ncm, unblockEngine: unblock, skipSystemAudioSetup: true)
        let storage = LocalMusicAndDownloadManager(portProvider: { 30488 }, tokenProvider: { "tok" }) { _, _ in }

        let lock = NSLock()
        var pendingCallbacks: [String: (Bool, String) -> Void] = [:]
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
            secureStore: store,
            callbackDispatcher: { cbId, ok, json in
                lock.lock()
                let handler = pendingCallbacks.removeValue(forKey: cbId)
                lock.unlock()
                handler?(ok, json)
            }
        )

        func invokeAndWait(id: String, action: String, payloadJson: String) -> (Bool, String) {
            let exp = expectation(description: "async-\(id)")
            var captured = (false, "")
            lock.lock()
            pendingCallbacks[id] = { ok, json in
                captured = (ok, json)
                exp.fulfill()
            }
            lock.unlock()
            bridge.handleInvokeAsync(callbackId: id, action: action, payloadJson: payloadJson)
            wait(for: [exp], timeout: 3.0)
            return captured
        }

        // 1. 正常写入 pending key + 异步回读验证一致
        let setPendingRes = invokeAndWait(
            id: "cb_set_pending_ok",
            action: "secure-set-secret",
            payloadJson: "{\"key\":\"cloud_sync_pending_migration_code\",\"value\":\"IOS8-K9M2-P4Q7-R5T6\"}"
        )
        XCTAssertTrue(setPendingRes.0)
        XCTAssertEqual(setPendingRes.1, "true")

        let getPendingRes = invokeAndWait(
            id: "cb_get_pending_ok",
            action: "secure-get-secret",
            payloadJson: "{\"key\":\"cloud_sync_pending_migration_code\"}"
        )
        XCTAssertTrue(getPendingRes.0)
        let decodedPending = (try? JSONSerialization.jsonObject(with: Data(getPendingRes.1.utf8), options: [.fragmentsAllowed])) as? String
        XCTAssertEqual(decodedPending, "IOS8-K9M2-P4Q7-R5T6")
        XCTAssertFalse(bridge.makeInjectionScript().source.contains("IOS8-K9M2-P4Q7-R5T6"),
                       "A persistent Keychain value must not be embedded in the page bootstrap")

        // 2. Keychain 写入失败时：async 接口必须真实返回 "false"，不得落盘，且能安全中止后续切换
        store.testForceWriteFailure = true
        let failSwitchRes = invokeAndWait(
            id: "cb_set_quick_fail",
            action: "secure-set-secret",
            payloadJson: "{\"key\":\"cloud_sync_quick_code\",\"value\":\"FAIL-NEW-CODE-9999\"}"
        )
        XCTAssertTrue(failSwitchRes.0)
        XCTAssertEqual(failSwitchRes.1, "false")
        XCTAssertEqual(store.getSecret(key: quickKey), "")

        // 3. 恢复 Keychain 正常写入与异步删除
        store.testForceWriteFailure = false
        let removeRes = invokeAndWait(
            id: "cb_remove_pending",
            action: "secure-remove-secret",
            payloadJson: "{\"key\":\"cloud_sync_pending_migration_code\"}"
        )
        XCTAssertTrue(removeRes.0)
        XCTAssertEqual(removeRes.1, "true")
        XCTAssertEqual(store.getSecret(key: pendingKey), "")
    }

    /// 验证：iOS 播放地址探测仅发 Range: bytes=0-1（1.8s 超时），拦截 404 / 非音频 MIME / 过短 30s 试听片段并放行完整音频
    func testPlaybackProbeSingleByteRangeRejects404NonAudioAndShortTrial() {
        var seenRequests: [(method: String, range: String?, timeout: TimeInterval)] = []
        let engine = MusicUnblockEngine(
            customProbeHandler: { req in
                seenRequests.append((
                    method: req.httpMethod ?? "",
                    range: req.value(forHTTPHeaderField: "Range"),
                    timeout: req.timeoutInterval
                ))
                let url = req.url?.absoluteString ?? ""
                if url.contains("/missing-404.mp3") {
                    return (404, ["Content-Type": "audio/mpeg"])
                }
                if url.contains("/wrong-html.mp3") {
                    return (200, ["Content-Type": "text/html; charset=utf-8", "Content-Length": "4194304"])
                }
                if url.contains("/wrong-image.mp3") {
                    return (206, ["Content-Type": "image/png", "Content-Range": "bytes 0-1/4194304"])
                }
                if url.contains("/trial-30s-320k.mp3") {
                    return (206, ["Content-Type": "audio/mpeg", "Content-Range": "bytes 0-1/1200000"])
                }
                if url.contains("/valid-4mb.mp3") {
                    return (206, ["Content-Type": "audio/mpeg", "Content-Range": "bytes 0-1/4194304"])
                }
                return nil
            }
        )

        XCTAssertEqual(MusicUnblockEngine.probeHttpTimeoutSec, 1.8, accuracy: 0.01)
        XCTAssertEqual(MusicUnblockEngine.maxConcurrentSources, 2)
        XCTAssertEqual(MusicUnblockEngine.verifiedUrlCacheTtlMs, 4 * 60 * 1000)

        XCTAssertFalse(engine.checkAudioUrlReachable("https://cdn.example.net/missing-404.mp3"))
        XCTAssertFalse(engine.checkAudioUrlReachable("https://cdn.example.net/wrong-html.mp3"))
        XCTAssertFalse(engine.checkAudioUrlReachable("https://cdn.example.net/wrong-image.mp3"))
        XCTAssertFalse(
            engine.checkAudioUrlReachable(
                "https://cdn.example.net/trial-30s-320k.mp3",
                expectedDurationMs: 240_000,
                bitrateBps: 320_000
            ),
            "30s 320kbps trial clip (1.2MB) must be rejected for a 240s track"
        )
        seenRequests.removeAll()
        XCTAssertTrue(
            engine.checkAudioUrlReachable(
                "https://cdn.example.net/valid-4mb.mp3",
                expectedDurationMs: 240_000,
                bitrateBps: 128_000
            )
        )
        XCTAssertEqual(seenRequests.count, 1, "Must send only 1 Range GET request without HEAD preflight")
        XCTAssertEqual(seenRequests.first?.method, "GET")
        XCTAssertEqual(seenRequests.first?.range, "bytes=0-1")
        XCTAssertEqual(seenRequests.first?.timeout ?? 0, 1.8, accuracy: 0.05)
    }

    /// 验证：iOS 并行竞速最多 2 路并发、慢源取消、失败自动切换下一源、以及 4 分钟短 TTL 验证缓存命中与过期
    func testPlaybackUnblockMaxTwoConcurrencyRaceFallbackAndVerifiedCache() {
        var nowMs: Int64 = 100_000_000
        let lock = NSLock()
        var active = 0
        var maxActive = 0
        var calls: [String] = []
        var slowWasCancelled = false
        let slowCancelSem = DispatchSemaphore(value: 0)

        let engine = MusicUnblockEngine(
            clockMs: {
                lock.lock()
                defer { lock.unlock() }
                return nowMs
            },
            customSourceRunner: { src, token in
                lock.lock()
                calls.append(src)
                active += 1
                if active > maxActive { maxActive = active }
                lock.unlock()
                defer {
                    lock.lock()
                    active -= 1
                    lock.unlock()
                }

                switch src {
                case "pyncmd":
                    // Simulate 404 / invalid candidate -> immediately frees slot for 3rd source ("migu")
                    Thread.sleep(forTimeInterval: 0.015)
                    return nil
                case "gdmusic":
                    // Simulate slow source that gets cancelled once "migu" wins
                    token.register {
                        lock.lock()
                        slowWasCancelled = true
                        lock.unlock()
                        slowCancelSem.signal()
                    }
                    _ = slowCancelSem.wait(timeout: .now() + 2.5)
                    if token.isCancelled { return nil }
                    return UnblockResult(url: "https://cdn.example.net/slow-gd.mp3", br: 320_000, size: 0, platform: "gdmusic")
                case "migu":
                    Thread.sleep(forTimeInterval: 0.045)
                    return UnblockResult(url: "https://cdn.example.net/fast-migu.mp3", br: 320_000, size: 4_194_304, platform: "migu")
                default:
                    return nil
                }
            }
        )

        let t0 = Date()
        let first = engine.unblock(
            songId: "186016",
            songName: "晴天",
            artists: "周杰伦",
            enabledSources: ["pyncmd", "gdmusic", "migu", "kugou"],
            expectedDurationMs: 240_000
        )
        let elapsed = Date().timeIntervalSince(t0)

        XCTAssertNotNil(first)
        XCTAssertEqual(first?.platform, "migu")
        XCTAssertEqual(first?.fromCache, false)
        XCTAssertLessThan(elapsed, 1.2, "Race must finish fast without waiting for 2.5s slow source")

        lock.lock()
        let observedMax = maxActive
        let cancelledFlag = slowWasCancelled
        let countAfterFirst = calls.count
        nowMs += 60_000
        lock.unlock()

        XCTAssertLessThanOrEqual(observedMax, 2, "Concurrency must never exceed 2")
        XCTAssertTrue(cancelledFlag, "Losing slow source must be cancelled immediately")

        // Second call within 4-minute TTL hits cache with 0 upstream calls
        let cached = engine.unblock(
            songId: "186016",
            songName: "晴天",
            artists: "周杰伦",
            enabledSources: ["pyncmd", "gdmusic", "migu", "kugou"],
            expectedDurationMs: 240_000
        )
        XCTAssertNotNil(cached)
        XCTAssertEqual(cached?.platform, "migu")
        XCTAssertEqual(cached?.fromCache, true)

        lock.lock()
        let countAfterCached = calls.count
        nowMs += MusicUnblockEngine.verifiedUrlCacheTtlMs + 1
        lock.unlock()
        XCTAssertEqual(countAfterCached, countAfterFirst, "Cache hit must make 0 upstream calls")

        // After 4-minute TTL expires, cache misses and re-resolves
        let afterExpiry = engine.unblock(
            songId: "186016",
            songName: "晴天",
            artists: "周杰伦",
            enabledSources: ["pyncmd", "gdmusic", "migu", "kugou"],
            expectedDurationMs: 240_000
        )
        XCTAssertNotNil(afterExpiry)
        XCTAssertEqual(afterExpiry?.fromCache, false)
    }

    /// 验证：iOS /music/probe 对外探测接口仅允许 HTTPS + 443，拒绝账号密码、超长 URL (>2048)、内网 IP 与敏感域名，且放行合法 HTTPS 探测
    func testMusicProbeEndpointStrictHttps443NoCredsLengthAndSsrf() {
        var probeCallCount = 0
        var seenRangeHeaders: [String?] = []
        let engine = MusicUnblockEngine(
            customProbeHandler: { req in
                probeCallCount += 1
                seenRangeHeaders.append(req.value(forHTTPHeaderField: "Range"))
                return (206, ["Content-Type": "audio/mpeg", "Content-Range": "bytes 0-1/4194304"])
            }
        )
        let prefs = AppPrefs()
        let ncm = NeteaseApiClient(prefs: prefs)
        let server = LocalHttpServer(ncmClient: ncm, unblockEngine: engine)

        let overlength = "https://cdn.example.net/" + String(repeating: "a", count: 2030) + ".mp3"
        let rejected = [
            "http://cdn.example.net/valid.mp3",
            "https://cdn.example.net:8443/valid.mp3",
            "https://cdn.example.net:8080/valid.mp3",
            "https://cdn.example.net:444/valid.mp3",
            "https://user:pass@cdn.example.net/valid.mp3",
            "https://user@cdn.example.net/valid.mp3",
            "https://:@cdn.example.net/valid.mp3",
            overlength,
            "https://demo.supabase.co/storage/a.mp3",
            "https://localhost/valid.mp3",
            "https://svc.internal/valid.mp3",
            "https://127.0.0.1/valid.mp3",
            "https://169.254.169.254/latest/meta-data/"
        ]

        for bad in rejected {
            XCTAssertNil(SafeHttpGuard.validateStrictProbeUrlSyntax(bad), "Must reject \(bad.prefix(80))")
            let res = server.dispatchProbeForTesting(params: ["url": bad, "dt": "240000", "br": "128000"])
            let json = (try? JSONSerialization.jsonObject(with: Data(res.body.utf8))) as? [String: Any]
            XCTAssertEqual(json?["ok"] as? Bool, false, "dispatchProbeForTesting must reject \(bad.prefix(80))")
        }
        XCTAssertEqual(probeCallCount, 0, "Rejected /music/probe URLs must make 0 outbound probe requests")

        for good in ["https://cdn.example.net/valid-4mb.mp3", "https://cdn.example.net:443/valid-4mb.mp3"] {
            let res = server.dispatchProbeForTesting(params: ["url": good, "dt": "240000", "br": "128000"])
            let json = (try? JSONSerialization.jsonObject(with: Data(res.body.utf8))) as? [String: Any]
            XCTAssertEqual(json?["ok"] as? Bool, true, "Valid HTTPS URL must pass /music/probe: \(good)")
        }
        XCTAssertEqual(probeCallCount, 2)
        XCTAssertEqual(seenRangeHeaders, ["bytes=0-1", "bytes=0-1"])
    }

    func testR81CrossPlatformRecordingRankingSoftPreferences() {
        struct Item {
            let id: String
            let title: String
            let artists: String
            let durationMs: Int64
            let album: String
            init(_ id: String, _ title: String, _ artists: String, _ durationMs: Int64 = 0, _ album: String = "") {
                self.id = id; self.title = title; self.artists = artists; self.durationMs = durationMs; self.album = album
            }
        }
        func rankIds(_ items: [Item], _ title: String, _ artists: String, _ exp: Int64, _ album: String = "") -> [String] {
            MusicUnblockEngine.rankCandidateInfos(
                items,
                targetTitle: title,
                targetArtists: artists,
                expectedDurationMs: exp,
                targetAlbum: album
            ) { MusicUnblockEngine.TrackCandidateInfo(title: $0.title, artists: $0.artists, durationMs: $0.durationMs, album: $0.album) }
                .map { $0.id }
        }

        let exp: Int64 = 204_093
        let bare6817 = Item("bare_6817", "星晴", "周杰伦", exp - 6_817)
        let bracket83 = Item("bracket_83", "星晴 (Remaster)", "周杰伦", exp - 83)
        XCTAssertEqual(rankIds([bare6817, bracket83], "星晴", "周杰伦", exp), ["bracket_83", "bare_6817"])
        XCTAssertEqual(rankIds([bare6817], "星晴", "周杰伦", exp), ["bare_6817"])

        let expDuet: Int64 = 232_000
        XCTAssertEqual(
            rankIds([Item("partial", "珊瑚海", "周杰伦", expDuet - 200), Item("complete", "珊瑚海", "周杰伦 / 梁心颐", expDuet - 1_500)], "珊瑚海", "周杰伦 / 梁心颐", expDuet),
            ["complete", "partial"]
        )
        XCTAssertEqual(
            rankIds([Item("guest", "晴天", "周杰伦 / 嘉宾甲", expDuet - 100), Item("solo", "晴天", "周杰伦", expDuet - 1_000)], "晴天", "周杰伦", expDuet),
            ["solo", "guest"]
        )
        XCTAssertEqual(
            rankIds([Item("alias_guest", "给我一个理由忘记", "A-Lin / 嘉宾乙", 285_000), Item("alias_exact", "给我一个理由忘记", "A-Lin", 285_000)], "给我一个理由忘记", "A-Lin", 285_000),
            ["alias_exact", "alias_guest"]
        )
        XCTAssertEqual(
            rankIds([Item("primary_guest", "给我一个理由忘记", "黄丽玲 / 嘉宾乙", 285_000), Item("primary_exact", "给我一个理由忘记", "黄丽玲", 285_000)], "给我一个理由忘记", "黄丽玲(A-Lin)", 285_000),
            ["primary_exact", "primary_guest"]
        )

        let exp2: Int64 = 229_500
        XCTAssertEqual(
            rankIds([
                Item("live_exact", "推开世界的门 (Live)", "杨乃文", exp2),
                Item("remix_exact", "推开世界的门 (Remix)", "杨乃文", exp2),
                Item("wrong_artist", "推开世界的门", "陌生歌手", exp2),
                Item("unknown_artist", "推开世界的门", "未知歌手", exp2),
                Item("missing_artist", "推开世界的门", "", exp2),
                Item("studio_unknown", "推开世界的门", "杨乃文", 0),
                Item("studio_6817", "推开世界的门", "杨乃文", exp2 - 6_817)
            ], "推开世界的门", "杨乃文", exp2),
            ["studio_6817", "studio_unknown", "missing_artist", "live_exact"]
        )

        let exp3: Int64 = 210_000
        XCTAssertEqual(
            rankIds([
                Item("unknown", "稻香", "周杰伦", 0),
                Item("ratio20", "稻香", "周杰伦", exp3 - 20_000),
                Item("tolerated", "稻香", "周杰伦", exp3 - 8_000),
                Item("trusted", "稻香", "周杰伦", exp3 - 2_000)
            ], "稻香", "周杰伦", exp3),
            ["trusted", "tolerated", "ratio20", "unknown"]
        )
        XCTAssertEqual(
            rankIds([Item("other_alb", "稻香", "周杰伦", exp3 - 1_000, "合辑精选"), Item("match_alb", "稻香", "周杰伦", exp3 - 2_000, "魔杰座")], "稻香", "周杰伦", exp3, "魔杰座"),
            ["match_alb", "other_alb"]
        )
    }
}
