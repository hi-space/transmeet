import SwiftUI
import UIKit
import WebKit

@MainActor
private final class RecordingMessageHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: MeetingViewController?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        guard let owner else { replyHandler(nil, "회의 화면이 닫혔습니다."); return }
        owner.handle(message, replyHandler: replyHandler)
    }
}

@MainActor
final class MeetingViewController: UIViewController, WKNavigationDelegate, WKUIDelegate {
    private let recordings: RecordingCoordinator
    private let watchMemos: WatchMemoLibrary
    private let appURL: URL = {
        var origin = URLComponents()
        origin.scheme = "https"
        origin.host = recordingServerHost
        origin.path = "/"
        return origin.url!
    }()
    private var web: WKWebView!
    private let fallback = UIStackView()
    private let retryButton = UIButton(type: .system)
    private let controls = UIStackView()
    private let libraryButton = UIButton(type: .system)
    private let watchButton = UIButton(type: .system)
    private let pauseButton = UIButton(type: .system)
    private let errorLabel = UILabel()

    init(recordings: RecordingCoordinator, watchMemos: WatchMemoLibrary) {
        self.recordings = recordings
        self.watchMemos = watchMemos
        super.init(nibName: nil, bundle: nil)
    }
    required init?(coder: NSCoder) { fatalError("Use init(recordings:watchMemos:)") }

    override func viewDidLoad() {
        super.viewDidLoad()
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        let bridge = RecordingMessageHandler()
        bridge.owner = self
        config.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "transmeetRecordingV1")
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self; web.uiDelegate = self
        view.backgroundColor = .systemBackground
        let column = UIStackView(arrangedSubviews: [controls, web])
        column.axis = .vertical; column.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(column)
        controls.axis = .horizontal; controls.distribution = .equalSpacing
        controls.isLayoutMarginsRelativeArrangement = true
        controls.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 2, leading: 16, bottom: 2, trailing: 16)
        libraryButton.setTitle("기기 녹음 파일", for: .normal)
        libraryButton.addTarget(self, action: #selector(openLibrary), for: .touchUpInside)
        watchButton.setTitle("워치 기록", for: .normal)
        watchButton.addTarget(self, action: #selector(openWatchMemos), for: .touchUpInside)
        watchButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        controls.addArrangedSubview(watchButton); controls.addArrangedSubview(libraryButton); controls.addArrangedSubview(pauseButton)
        controls.setContentHuggingPriority(.required, for: .vertical)
        libraryButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
        refreshControls()
        fallback.axis = .vertical; fallback.spacing = 16; fallback.alignment = .center
        errorLabel.textAlignment = .center; errorLabel.numberOfLines = 0
        retryButton.setTitle("다시 연결", for: .normal)
        retryButton.addTarget(self, action: #selector(loadMeeting), for: .touchUpInside)
        pauseButton.setTitle("기기 녹음 일시정지", for: .normal)
        pauseButton.addTarget(self, action: #selector(pauseOffline), for: .touchUpInside)
        for item in [errorLabel, retryButton] { fallback.addArrangedSubview(item) }
        view.addSubview(fallback); fallback.translatesAutoresizingMaskIntoConstraints = false
        let guide = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            column.leadingAnchor.constraint(equalTo: view.leadingAnchor), column.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            column.topAnchor.constraint(equalTo: guide.topAnchor), column.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
            fallback.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 20), fallback.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -20), fallback.centerYAnchor.constraint(equalTo: guide.centerYAnchor)
        ])
        recordings.send = { [weak self] detail in
            guard let self else { return }
            self.refreshControls()
            guard self.isMeetingPage(self.web.url), !self.web.isHidden,
                  self.view.window?.windowScene?.activationState == .foregroundActive else { return }
            self.web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('transmeet:native-recording', {detail})); return true;",
                                         arguments: ["detail": detail], in: nil, in: .page, completionHandler: nil)
        }
        recordings.showFiles = { [weak self] folder, openFile in
            guard let self, self.presentedViewController == nil else { throw AppRecordingError("열린 창을 먼저 닫아 주세요.") }
            let files = try RecordingFilesViewController(folder: folder, excluding: openFile)
            self.present(UINavigationController(rootViewController: files), animated: true)
        }
        loadMeeting()
    }

    private func isMeetingPage(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme == "https" && url.host == appURL.host && (url.port == nil || url.port == 443)
            && url.user == nil && url.password == nil && ["", "/", "/index.html"].contains(url.path)
    }
    @objc private func loadMeeting() {
        fallback.isHidden = true; web.isHidden = false
        var link = URLComponents(url: appURL, resolvingAgainstBaseURL: false)!
        if let id = recordings.meeting { link.queryItems = [URLQueryItem(name: "meeting", value: id)] }
        web.load(URLRequest(url: link.url!, cachePolicy: .reloadRevalidatingCacheData))
    }
    private func refreshControls() {
        libraryButton.isHidden = !recordings.hasOwner
        pauseButton.isHidden = !recordings.capturing
    }
    func returnedToMeeting() {
        refreshControls()
        guard isMeetingPage(web.url), fallback.isHidden else { return }
        web.callAsyncJavaScript("window.dispatchEvent(new Event('transmeet:native-foreground')); return true;",
                                arguments: [:], in: nil, in: .page, completionHandler: nil)
    }
    @objc private func openLibrary() {
        do { try recordings.openLibrary() } catch { showNotice(error.localizedDescription) }
    }
    @objc private func openWatchMemos() {
        guard presentedViewController == nil else { return }
        let recordings = recordings
        present(UIHostingController(rootView: WatchMemosView(
            library: watchMemos, canPlay: { !recordings.capturing },
            close: { [weak self] in self?.dismiss(animated: true) })), animated: true)
    }
    @objc private func pauseOffline() {
        guard let id = recordings.meeting else { return }
        Task { @MainActor in
            do { _ = try await recordings.handle(["action": "stop", "meetingId": id]) }
            catch { showNotice(error.localizedDescription) }
            refreshControls()
        }
    }
    private func showNotice(_ message: String) {
        guard presentedViewController == nil else { return }
        let dialog = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        dialog.addAction(UIAlertAction(title: "확인", style: .default)); present(dialog, animated: true)
    }
    fileprivate func handle(_ message: WKScriptMessage, replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == "https", origin.host == appURL.host,
              message.webView === web, isMeetingPage(web.url), isMeetingPage(message.frameInfo.request.url),
              let body = message.body as? [String: Any] else { replyHandler(nil, "허용되지 않은 녹음 요청입니다."); return }
        Task { @MainActor in
            do { let state = try await recordings.handle(body); refreshControls(); replyHandler(state, nil) }
            catch { replyHandler(nil, error.localizedDescription) }
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
        if let target = action.targetFrame, !target.isMainFrame { decisionHandler(.allow); return }
        if action.targetFrame != nil && isMeetingPage(action.request.url) { decisionHandler(.allow); return }
        decisionHandler(.cancel)
        if let url = action.request.url, ["https", "http"].contains(url.scheme ?? ""),
           action.navigationType == .linkActivated || (action.sourceFrame.isMainFrame && isMeetingPage(action.sourceFrame.request.url) && (action.targetFrame == nil || isRecordingDownload(url))) {
            UIApplication.shared.open(url)
        }
    }
    private func isRecordingDownload(_ url: URL) -> Bool {
        guard url.scheme == "https", let host = url.host, host.hasSuffix(".amazonaws.com"),
              url.path.hasSuffix("/audio.mp3"), let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        return (parts.queryItems ?? []).contains { ["x-amz-signature", "signature"].contains($0.name.lowercased()) }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { loadMeeting() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { showFailure(error) }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { showFailure(error) }
    private func showFailure(_ error: Error) {
        guard (error as NSError).code != NSURLErrorCancelled else { return }
        web.isHidden = true; fallback.isHidden = false
        errorLabel.text = "회의 화면에 연결할 수 없습니다.\n\(error.localizedDescription)"
        refreshControls()
    }
    // Web content in the app uses the native microphone exclusively.
    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable () -> Void) {
        guard frame.isMainFrame, presentedViewController == nil else { completionHandler(); return }
        let dialog = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        dialog.addAction(UIAlertAction(title: "확인", style: .default) { _ in completionHandler() }); present(dialog, animated: true)
    }
    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor @Sendable (Bool) -> Void) {
        guard frame.isMainFrame, presentedViewController == nil else { completionHandler(false); return }
        let dialog = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        dialog.addAction(UIAlertAction(title: "취소", style: .cancel) { _ in completionHandler(false) })
        dialog.addAction(UIAlertAction(title: "확인", style: .default) { _ in completionHandler(true) }); present(dialog, animated: true)
    }
}
