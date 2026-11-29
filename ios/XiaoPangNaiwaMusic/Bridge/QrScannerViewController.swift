import AVFoundation
import Foundation
import UIKit

/// 线程安全的相机采集会话容器（不继承 @MainActor，可在 deinit 与异步队列中安全启停）
private final class CaptureSessionHolder {
    private let lock = NSLock()
    let sessionQueue = DispatchQueue(label: "com.xiaopang.naiwamusic.ios.qrscanner")
    private var session: AVCaptureSession?

    func setAndStart(_ captureSession: AVCaptureSession) {
        lock.lock()
        let prev = session
        session = captureSession
        lock.unlock()

        if let prev = prev, prev !== captureSession {
            sessionQueue.async {
                if prev.isRunning {
                    prev.stopRunning()
                }
            }
        }
        sessionQueue.async {
            if !captureSession.isRunning {
                captureSession.startRunning()
            }
        }
    }

    func stop() {
        lock.lock()
        let active = session
        session = nil
        lock.unlock()

        if let active = active {
            sessionQueue.async {
                if active.isRunning {
                    active.stopRunning()
                }
            }
        }
    }
}

/// 原生相机扫码控制器（仅基于 AVFoundation 本地识别同步口令 QR 码，不访问网络）
final class QrScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let completion: ([String: Any]) -> Void
    private let sessionHolder = CaptureSessionHolder()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var hasCompleted = false

    private let statusLabel = UILabel()

    init(completion: @escaping ([String: Any]) -> Void) {
        self.completion = completion
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        setupOverlay()
        requestAndStartCamera()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        sessionHolder.stop()
        if isBeingDismissed && !hasCompleted {
            finish(with: ["canceled": true])
        }
    }

    deinit {
        sessionHolder.stop()
    }

    private func setupOverlay() {
        let cancelBtn = UIButton(type: .system)
        cancelBtn.setTitle("取消", for: .normal)
        cancelBtn.setTitleColor(.white, for: .normal)
        cancelBtn.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
        cancelBtn.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        cancelBtn.layer.cornerRadius = 18
        cancelBtn.translatesAutoresizingMaskIntoConstraints = false
        cancelBtn.addTarget(self, action: #selector(handleCancelTapped), for: .touchUpInside)

        let titleLabel = UILabel()
        titleLabel.text = "扫描同步口令二维码"
        titleLabel.textColor = .white
        titleLabel.font = UIFont.systemFont(ofSize: 18, weight: .bold)
        titleLabel.textAlignment = .center
        titleLabel.translatesAutoresizingMaskIntoConstraints = false

        let frameView = UIView()
        frameView.layer.borderColor = UIColor(red: 0.35, green: 0.68, blue: 1.0, alpha: 0.95).cgColor
        frameView.layer.borderWidth = 2.5
        frameView.layer.cornerRadius = 18
        frameView.backgroundColor = .clear
        frameView.isUserInteractionEnabled = false
        frameView.translatesAutoresizingMaskIntoConstraints = false

        statusLabel.text = "请对准仅包含 XPNW-SYNC:v1: 口令的二维码"
        statusLabel.textColor = UIColor(white: 0.9, alpha: 1.0)
        statusLabel.font = UIFont.systemFont(ofSize: 13.5, weight: .medium)
        statusLabel.textAlignment = .center
        statusLabel.numberOfLines = 2
        statusLabel.translatesAutoresizingMaskIntoConstraints = false

        view.addSubview(frameView)
        view.addSubview(titleLabel)
        view.addSubview(statusLabel)
        view.addSubview(cancelBtn)

        NSLayoutConstraint.activate([
            cancelBtn.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 16),
            cancelBtn.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            cancelBtn.widthAnchor.constraint(greaterThanOrEqualToConstant: 72),
            cancelBtn.heightAnchor.constraint(equalToConstant: 36),

            titleLabel.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 72),
            titleLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            titleLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),

            frameView.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            frameView.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -16),
            frameView.widthAnchor.constraint(equalToConstant: 240),
            frameView.heightAnchor.constraint(equalToConstant: 240),

            statusLabel.topAnchor.constraint(equalTo: frameView.bottomAnchor, constant: 22),
            statusLabel.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 28),
            statusLabel.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -28)
        ])
    }

    @objc private func handleCancelTapped() {
        finishAndDismiss(result: ["canceled": true])
    }

    private func requestAndStartCamera() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            configureCaptureSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    if granted {
                        self.configureCaptureSession()
                    } else {
                        self.finishAndDismiss(result: [
                            "canceled": false,
                            "error": "未获得相机权限，请在系统设置中开启相机权限后重试，或直接手动粘贴口令"
                        ])
                    }
                }
            }
        case .denied, .restricted:
            finishAndDismiss(result: [
                "canceled": false,
                "error": "未获得相机权限，请在 iOS 设置 -> 小庞奶娃音乐 中开启相机访问"
            ])
        @unknown default:
            finishAndDismiss(result: [
                "canceled": false,
                "error": "当前设备不支持相机访问"
            ])
        }
    }

    private func configureCaptureSession() {
        let holder = sessionHolder
        holder.sessionQueue.async { [weak self] in
            let session = AVCaptureSession()
            guard let videoDevice = AVCaptureDevice.default(for: .video),
                  let videoInput = try? AVCaptureDeviceInput(device: videoDevice),
                  session.canAddInput(videoInput) else {
                DispatchQueue.main.async {
                    self?.finishAndDismiss(result: [
                        "canceled": false,
                        "error": "当前设备未检测到可用摄像头，请使用手动输入/粘贴"
                    ])
                }
                return
            }
            session.addInput(videoInput)

            let metadataOutput = AVCaptureMetadataOutput()
            guard session.canAddOutput(metadataOutput) else {
                DispatchQueue.main.async {
                    self?.finishAndDismiss(result: [
                        "canceled": false,
                        "error": "无法初始化二维码扫描器"
                    ])
                }
                return
            }
            session.addOutput(metadataOutput)
            metadataOutput.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
            if metadataOutput.availableMetadataObjectTypes.contains(.qr) {
                metadataOutput.metadataObjectTypes = [.qr]
            }

            DispatchQueue.main.async { [weak self] in
                guard let self = self, !self.hasCompleted else { return }
                let preview = AVCaptureVideoPreviewLayer(session: session)
                preview.videoGravity = .resizeAspectFill
                preview.frame = self.view.bounds
                self.view.layer.insertSublayer(preview, at: 0)
                self.previewLayer = preview
                self.sessionHolder.setAndStart(session)
            }
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        for obj in metadataObjects {
            if let readable = obj as? AVMetadataMachineReadableCodeObject,
               readable.type == .qr,
               let value = readable.stringValue,
               !value.isEmpty {
                DispatchQueue.main.async { [weak self] in
                    self?.finishAndDismiss(result: ["canceled": false, "text": value])
                }
                return
            }
        }
    }

    private func finish(with result: [String: Any]) {
        guard !hasCompleted else { return }
        hasCompleted = true
        sessionHolder.stop()
        completion(result)
    }

    private func finishAndDismiss(result: [String: Any]) {
        guard !hasCompleted else { return }
        hasCompleted = true
        sessionHolder.stop()
        let cb = completion
        if presentingViewController != nil {
            dismiss(animated: true) {
                cb(result)
            }
        } else {
            cb(result)
        }
    }
}
