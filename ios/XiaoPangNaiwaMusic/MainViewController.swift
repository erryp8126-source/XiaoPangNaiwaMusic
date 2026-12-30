import AVFoundation
import Network
import UIKit
import WebKit
import UniformTypeIdentifiers

/// iOS 主容器页面：全屏 Edge-to-Edge WKWebView + 状态栏联动 + 安全区注入 + 文件选择器
final class MainViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, UIDocumentPickerDelegate {
    private enum ActiveDocumentPicker {
        case textFile(([String: Any]?) -> Void)
        case localAudioSources(([String: Any]) -> Void)
    }

    private let services: AppServices
    private var webView: WKWebView!
    private var jsBridge: IOSJsBridge!
    private var isDarkStatusBar: Bool = false
    private var activeDocumentPicker: ActiveDocumentPicker?
    private var audioRouteObserver: NSObjectProtocol?
    private var pathMonitor: NWPathMonitor?
    private let pathMonitorQueue = DispatchQueue(label: "com.xiaopang.naiwamusic.network.monitor")
    private var isNetworkOnline: Bool = true
    private var foregroundNetworkObserver: NSObjectProtocol?
    private var needsRecoveryAfterProcessTermination: Bool = false

    deinit {
        if let observer = audioRouteObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        if let observer = foregroundNetworkObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        pathMonitor?.cancel()
        pathMonitor = nil
    }

    init(services: AppServices) {
        self.services = services
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        return isDarkStatusBar ? .lightContent : .darkContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 246 / 255.0, green: 250 / 255.0, blue: 253 / 255.0, alpha: 1.0)
        // 确保本地服务端口与随机 Token 在 WKWebView 注入桥接脚本前已完全就绪，避免首屏 401
        services.httpServer.ensureAlive()
        setupWebView()
        wireNativeEvents()
        loadLocalApp()
    }

    override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        injectSafeAreaCssVars()
    }

    private func setupWebView() {
        let userContentController = WKUserContentController()
        jsBridge = IOSJsBridge(
            prefs: services.prefs,
            ncmClient: services.ncmClient,
            unblockEngine: services.unblockEngine,
            httpServer: services.httpServer,
            audioManager: services.audioManager,
            storageManager: services.storageManager,
            onStatusBarStyle: { [weak self] isDark in
                self?.applyStatusBarStyle(isDark: isDark)
            },
            onOpenExternalUrl: { [weak self] urlStr in
                guard let self = self,
                      let url = URL(string: urlStr.trimmingCharacters(in: .whitespacesAndNewlines)),
                      IOSJsBridge.shouldOpenExternalBrowser(
                          for: url,
                          localPort: self.services.httpServer.port,
                          isLinkOrNewWindow: true
                      ) else { return }
                UIApplication.shared.open(url)
            },
            onShowToast: { [weak self] msg in
                self?.showToast(msg)
            },
            onPickTextFile: { [weak self] cb in
                self?.presentFilePicker(completion: cb)
            },
            onPickLocalAudioSources: { [weak self] cb in
                self?.presentLocalAudioPicker(completion: cb)
            },
            onShareOrSaveImage: { [weak self] filename, pngData, cb in
                self?.presentShareSheetForImage(filename: filename, data: pngData, completion: cb)
            },
            onConfirmSyncHosts: { [weak self] hosts, cb in
                self?.presentSyncHostConfirmDialog(hosts: hosts, completion: cb)
            },
            onScanQrCode: { [weak self] cb in
                self?.presentQrScanner(completion: cb)
            },
            onRefreshUserScripts: { [weak self] in
                self?.refreshInjectedUserScripts()
            },
            onAudioCacheSync: { [weak self] in
                self?.syncAudioCacheToJs()
            },
            callbackDispatcher: { [weak self] callbackId, success, resultJson in
                self?.dispatchAsyncCallbackToJs(callbackId: callbackId, success: success, resultJson: resultJson)
            }
        )

        userContentController.addUserScript(jsBridge.makeInjectionScript())
        userContentController.add(jsBridge, name: "AlgerIOS")

        let config = WKWebViewConfiguration()
        config.userContentController = userContentController
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.preferences.javaScriptCanOpenWindowsAutomatically = true

        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.isOpaque = false
        webView.backgroundColor = view.backgroundColor
        webView.scrollView.backgroundColor = view.backgroundColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.scrollView.bounces = false
        webView.allowsBackForwardNavigationGestures = false
        let appVer = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "5.1.3"
        webView.customUserAgent =
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) AlgerAndroid/\(appVer) AlgerIOS/\(appVer) Mobile Safari/604.1"

        view.addSubview(webView)
    }

    private func wireNativeEvents() {
        services.audioManager.eventEmitter = { [weak self] channel, payloadJson in
            self?.pushEventToJs(channel: channel, payloadJson: payloadJson)
        }
        services.onStorageEvent = { [weak self] channel, payloadJson in
            self?.pushEventToJs(channel: channel, payloadJson: payloadJson)
        }
        audioRouteObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.syncAudioOutputExternalState()
        }

        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let online = (path.status == .satisfied)
            DispatchQueue.main.async {
                self?.isNetworkOnline = online
                self?.syncNetworkStatusToJs(online: online)
            }
        }
        monitor.start(queue: pathMonitorQueue)
        pathMonitor = monitor

        foregroundNetworkObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            let online = self.pathMonitor.map { $0.currentPath.status == .satisfied } ?? self.isNetworkOnline
            self.isNetworkOnline = online
            self.syncNetworkStatusToJs(online: online)
        }
    }

    private func syncNetworkStatusToJs(online: Bool) {
        guard webView != nil else { return }
        pushEventToJs(channel: "network-status-changed", payloadJson: "{\"online\":\(online ? "true" : "false")}")
    }

    private func syncAudioOutputExternalState() {
        guard webView != nil, jsBridge != nil else { return }
        let isExt = jsBridge.isAudioOutputExternal()
        let js = "window.__algerUpdateIosAudioOutputExternal && window.__algerUpdateIosAudioOutputExternal(\(isExt ? "true" : "false"));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func refreshInjectedUserScripts() {
        guard webView != nil, jsBridge != nil else { return }
        let ucc = webView.configuration.userContentController
        ucc.removeAllUserScripts()
        ucc.addUserScript(jsBridge.makeInjectionScript())
    }

    private func syncAudioCacheToJs() {
        guard webView != nil else { return }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let wv = self.webView else { return }
            let stateJson = self.services.audioManager.getStateJson()
            let trackJson = self.services.audioManager.getActiveTrackJson()
            let js =
                "window.__algerUpdateIosStateCache && window.__algerUpdateIosStateCache(\(stateJson));" +
                "window.__algerUpdateIosActiveTrack && window.__algerUpdateIosActiveTrack(\(trackJson));"
            wv.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func loadLocalApp() {
        if !services.httpServer.isRunning {
            services.httpServer.ensureAlive()
        }
        guard services.httpServer.isRunning, !services.httpServer.authToken.isEmpty else {
            showToast("本地播放服务启动失败，请重启应用重试")
            return
        }
        refreshInjectedUserScripts()
        let port = services.httpServer.port
        let ver = (Bundle.main.infoDictionary?["CFBundleVersion"] as? String) ?? "1"
        if let url = URL(string: "http://127.0.0.1:\(port)/__app/index.html?v=\(ver)") {
            var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            req.cachePolicy = .reloadIgnoringLocalCacheData
            webView.load(req)
        }
    }

    func reloadIfBlank() {
        guard webView != nil else { return }
        if needsRecoveryAfterProcessTermination || webView.url == nil {
            needsRecoveryAfterProcessTermination = false
            loadLocalApp()
            return
        }
        webView.evaluateJavaScript("document.body ? document.body.childElementCount : 0") { [weak self] result, error in
            guard let self = self else { return }
            let count = (result as? NSNumber)?.intValue ?? 0
            if error != nil || count == 0 {
                self.loadLocalApp()
            }
        }
    }

    private func applyStatusBarStyle(isDark: Bool) {
        isDarkStatusBar = isDark
        let bg = isDark
            ? UIColor(red: 9 / 255.0, green: 9 / 255.0, blue: 11 / 255.0, alpha: 1.0)
            : UIColor(red: 246 / 255.0, green: 250 / 255.0, blue: 253 / 255.0, alpha: 1.0)
        view.backgroundColor = bg
        webView.backgroundColor = bg
        webView.scrollView.backgroundColor = bg
        setNeedsStatusBarAppearanceUpdate()
    }

    private func injectSafeAreaCssVars() {
        guard webView != nil else { return }
        let top = Int(view.safeAreaInsets.top)
        let bottom = Int(view.safeAreaInsets.bottom)
        let js = """
        (function() {
          document.documentElement.style.setProperty('--safe-area-inset-top', '\(top)px');
          document.documentElement.style.setProperty('--safe-area-inset-bottom', '\(bottom)px');
        })();
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        guard webView === self.webView, prompt == "naiwa.readSecret", let key = defaultText else {
            completionHandler(nil)
            return
        }
        completionHandler(jsBridge.readSecretForMainFrame(key, frame: frame))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        needsRecoveryAfterProcessTermination = false
        injectSafeAreaCssVars()
        syncAudioOutputExternalState()
        syncAudioCacheToJs()
        let online = pathMonitor.map { $0.currentPath.status == .satisfied } ?? isNetworkOnline
        isNetworkOnline = online
        syncNetworkStatusToJs(online: online)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        let localPort = services.httpServer.port
        let url = navigationAction.request.url
        if IOSJsBridge.isAllowedWebViewNavigationUrl(url, localPort: localPort) {
            if navigationAction.targetFrame?.isMainFrame != false && url?.absoluteString != "about:blank" {
                refreshInjectedUserScripts()
            }
            decisionHandler(.allow)
            return
        }
        let isLinkOrNewWindow =
            navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil
        if let targetUrl = url,
           IOSJsBridge.shouldOpenExternalBrowser(
               for: targetUrl,
               localPort: localPort,
               isLinkOrNewWindow: isLinkOrNewWindow
           ) {
            UIApplication.shared.open(targetUrl)
        }
        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           IOSJsBridge.shouldOpenExternalBrowser(
               for: url,
               localPort: services.httpServer.port,
               isLinkOrNewWindow: true
           ) {
            UIApplication.shared.open(url)
        }
        return nil
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        needsRecoveryAfterProcessTermination = true
        services.httpServer.ensureAlive()
        refreshInjectedUserScripts()
        if UIApplication.shared.applicationState == .active {
            needsRecoveryAfterProcessTermination = false
            loadLocalApp()
        }
    }

    // MARK: - Native -> JS Dispatchers

    private func dispatchAsyncCallbackToJs(callbackId: String, success: Bool, resultJson: String) {
        let qId = jsQuote(callbackId)
        let qRes = jsQuote(resultJson)
        let js = "window.__algerNativeCallback && window.__algerNativeCallback(\(qId), \(success ? "true" : "false"), \(qRes));"
        DispatchQueue.main.async { [weak self] in
            self?.webView?.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func pushEventToJs(channel: String, payloadJson: String) {
        let qCh = jsQuote(channel)
        let qPayload = jsQuote(payloadJson)
        DispatchQueue.main.async { [weak self] in
            guard let self = self, let wv = self.webView else { return }
            var prefixJs = ""
            if channel == "audio-event" {
                let stateJson = self.services.audioManager.getStateJson()
                let trackJson = self.services.audioManager.getActiveTrackJson()
                prefixJs =
                    "window.__algerUpdateIosStateCache && window.__algerUpdateIosStateCache(\(stateJson));" +
                    "window.__algerUpdateIosActiveTrack && window.__algerUpdateIosActiveTrack(\(trackJson));"
            }
            let js = "\(prefixJs)window.__algerNativeEvent && window.__algerNativeEvent(\(qCh), \(qPayload));"
            wv.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func jsQuote(_ str: String) -> String {
        guard let d = try? JSONSerialization.data(withJSONObject: [str]),
              let arr = String(data: d, encoding: .utf8),
              arr.count >= 2 else { return "\"\"" }
        return String(arr.dropFirst().dropLast())
    }

    // MARK: - Document Picker (.js / .json 音源插件导入 & 本地音乐导入)

    private func cancelActiveDocumentPickerIfNeeded() {
        guard let pending = activeDocumentPicker else { return }
        activeDocumentPicker = nil
        switch pending {
        case .textFile(let cb):
            cb(nil)
        case .localAudioSources(let cb):
            cb(["canceled": true, "filePaths": []])
        }
    }

    private func presentFilePicker(completion: @escaping ([String: Any]?) -> Void) {
        cancelActiveDocumentPickerIfNeeded()
        activeDocumentPicker = .textFile(completion)
        let types: [UTType] = [.plainText, .json, .javaScript, .data]
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: true)
        picker.delegate = self
        picker.allowsMultipleSelection = false
        present(picker, animated: true)
    }

    private func presentLocalAudioPicker(completion: @escaping ([String: Any]) -> Void) {
        cancelActiveDocumentPickerIfNeeded()
        activeDocumentPicker = .localAudioSources(completion)
        let types: [UTType] = [.audio, .folder]
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: false)
        picker.delegate = self
        picker.allowsMultipleSelection = true
        present(picker, animated: true)
    }

    private func presentShareSheetForImage(
        filename: String,
        data: Data,
        completion: @escaping ([String: Any]) -> Void
    ) {
        let safeBase = filename.replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: ":", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = safeBase.lowercased().hasSuffix(".png")
            ? safeBase
            : (safeBase.isEmpty ? "xiaopang-listening-report.png" : "\(safeBase).png")
        let tempUrl = FileManager.default.temporaryDirectory.appendingPathComponent(finalName)
        do {
            try data.write(to: tempUrl, options: .atomic)
        } catch {
            completion(["success": false, "error": error.localizedDescription])
            return
        }

        var items: [Any] = [tempUrl]
        if let image = UIImage(data: data) {
            items = [image, tempUrl]
        }
        let activityVC = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let popover = activityVC.popoverPresentationController {
            popover.sourceView = view
            popover.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        activityVC.completionWithItemsHandler = { _, completed, _, err in
            if let err = err {
                completion(["success": false, "error": err.localizedDescription])
            } else {
                completion(["success": true, "shared": completed, "path": tempUrl.path])
            }
        }
        present(activityVC, animated: true)
    }

    private func presentSyncHostConfirmDialog(hosts: [String], completion: @escaping (Bool) -> Void) {
        guard !hosts.isEmpty else {
            completion(false)
            return
        }
        let hostLines = hosts.map { "• \($0)" }.joined(separator: "\n")
        let alert = UIAlertController(
            title: "确认允许自建同步服务器",
            message: "即将允许应用通过 HTTPS 连接以下自建同步服务器主机：\n\n\(hostLines)\n\n请确认上述地址为您本人所有或完全可信。",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: "拒绝", style: .cancel) { _ in
            completion(false)
        })
        alert.addAction(UIAlertAction(title: "允许连接", style: .default) { _ in
            completion(true)
        })
        var presenter: UIViewController = self
        while let presented = presenter.presentedViewController {
            presenter = presented
        }
        presenter.present(alert, animated: true)
    }

    private func presentQrScanner(completion: @escaping ([String: Any]) -> Void) {
        let scanner = QrScannerViewController(completion: completion)
        scanner.modalPresentationStyle = .fullScreen
        var presenter: UIViewController = self
        while let presented = presenter.presentedViewController {
            presenter = presented
        }
        presenter.present(scanner, animated: true)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let mode = activeDocumentPicker else { return }
        activeDocumentPicker = nil

        switch mode {
        case .textFile(let cb):
            guard let url = urls.first,
                  let content = try? String(contentsOf: url, encoding: .utf8) else {
                cb(nil)
                return
            }
            cb(["name": url.lastPathComponent, "content": content])

        case .localAudioSources(let cb):
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self = self else {
                    cb(["canceled": true, "filePaths": []])
                    return
                }
                let imported = self.services.storageManager.importPickedAudioUrls(urls)
                let localMusicDir = self.services.storageManager.getLocalMusicDir().path
                DispatchQueue.main.async {
                    if imported.isEmpty {
                        self.showToast("未在所选内容中找到支持的音频文件")
                    } else {
                        self.showToast("已导入 \(imported.count) 首本地歌曲")
                    }
                    cb([
                        "canceled": false,
                        "filePaths": [localMusicDir],
                        "importedCount": imported.count
                    ])
                }
            }
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        cancelActiveDocumentPickerIfNeeded()
    }

    // MARK: - Lightweight Native Toast

    private func showToast(_ text: String) {
        guard !text.isEmpty else { return }
        let label = UILabel()
        label.text = "  \(text)  "
        label.textColor = .white
        label.font = UIFont.systemFont(ofSize: 13.5, weight: .semibold)
        label.backgroundColor = UIColor(red: 17 / 255.0, green: 24 / 255.0, blue: 39 / 255.0, alpha: 0.92)
        label.textAlignment = .center
        label.numberOfLines = 2
        label.layer.cornerRadius = 18
        label.clipsToBounds = true
        label.alpha = 0
        label.translatesAutoresizingMaskIntoConstraints = false

        view.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            label.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -92),
            label.widthAnchor.constraint(lessThanOrEqualTo: view.widthAnchor, multiplier: 0.85),
            label.heightAnchor.constraint(greaterThanOrEqualToConstant: 36)
        ])

        UIView.animate(withDuration: 0.22, animations: {
            label.alpha = 1
        }) { _ in
            UIView.animate(withDuration: 0.25, delay: 1.8, options: [], animations: {
                label.alpha = 0
            }) { _ in
                label.removeFromSuperview()
            }
        }
    }
}
