import Combine
import UIKit
import WatchConnectivity

/// Receives watch recordings and transcribes them one at a time.
@MainActor
final class WatchMemoLibrary: NSObject, ObservableObject {
    static let languages = [("ko-KR", "한국어"), ("en-US", "English"), ("ja-JP", "日本語")]

    @Published private(set) var memos: [WatchMemo] = []
    @Published private(set) var transcribing: String?
    @Published var notice: String?
    @Published var language = UserDefaults.standard.string(forKey: "watchMemoLanguage") ?? "ko-KR" {
        didSet { UserDefaults.standard.set(language, forKey: "watchMemoLanguage") }
    }
    /// Read by WatchConnectivity on its own queue.
    private nonisolated let store: WatchMemoStore?
    /// Recordings the user asked to transcribe before they were complete.
    private var requested: Set<String> = []
    private var work: Task<Void, Never>?
    private var background = UIBackgroundTaskIdentifier.invalid

    override init() {
        store = try? WatchMemoStore.standard()
        super.init()
        if store == nil { notice = "워치 기록을 저장할 공간을 만들 수 없습니다." }
        reload()
        if WCSession.isSupported() {
            WCSession.default.delegate = self
            WCSession.default.activate()
        }
    }

    private func reload() { memos = store?.memos() ?? [] }

    /// Waits for the whole recording, unless the watch has been silent for 20 minutes, four missed parts.
    private func isReady(_ memo: WatchMemo) -> Bool {
        memo.needsTranscript && (memo.complete || requested.contains(memo.id) || Date().timeIntervalSince(memo.updatedAt) > 1200)
    }

    func processPending() {
        reload()
        guard work == nil, OnDeviceTranscriber.isSupported, let store,
              memos.contains(where: isReady) else { return }
        background = UIApplication.shared.beginBackgroundTask(withName: "WatchTranscription") { [weak self] in
            // Unfinished recordings stay pending and resume when the app opens.
            self?.work?.cancel()
            self?.endBackground()
        }
        work = Task {
            // Oldest first, matching the order they were recorded.
            while !Task.isCancelled, let memo = memos.last(where: isReady) {
                transcribing = memo.id
                var result: WatchTranscript
                do {
                    result = WatchTranscript(text: try await OnDeviceTranscriber.transcribe(memo.audio, language: language))
                } catch {
                    // iOS may refuse the model in the background; that is not a failed recording.
                    if Task.isCancelled || UIApplication.shared.applicationState != .active { break }
                    result = WatchTranscript(error: error.localizedDescription)
                }
                result.bytes = memo.bytes
                requested.remove(memo.id)
                do { try store.setTranscript(result, for: memo.name) }
                catch { notice = error.localizedDescription; break }
                reload()
            }
            let interrupted = Task.isCancelled
            transcribing = nil
            work = nil
            endBackground()
            if interrupted, UIApplication.shared.applicationState == .active { processPending() }
        }
    }

    private func endBackground() {
        guard background != .invalid else { return }
        UIApplication.shared.endBackgroundTask(background)
        background = .invalid
    }

    func transcribeNow(_ memo: WatchMemo) {
        requested.insert(memo.id)
        do { try store?.setTranscript(nil, for: memo.name); processPending() }
        catch { notice = error.localizedDescription }
    }

    func delete(_ memo: WatchMemo) {
        do { try store?.delete(memo.name) } catch { notice = error.localizedDescription }
        reload()
    }
}

extension WatchMemoLibrary: WCSessionDelegate {
    nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
        // The system removes the received file when this method returns, so save it here.
        guard let chunk = WatchChunk(file.metadata) else { return }
        receive(chunk, from: file.fileURL, session)
    }
    /// Sent when recording ends after every part has already been sent.
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let chunk = WatchChunk(userInfo) else { return }
        receive(chunk, from: nil, session)
    }
    private nonisolated func receive(_ chunk: WatchChunk, from file: URL?, _ session: WCSession) {
        guard let store else { return }
        do {
            session.transferUserInfo(try store.save(file, chunk: chunk).values)
            Task { @MainActor in self.processPending() }
        } catch {
            // Without a receipt the watch keeps the recording and sends this part again.
            let message = error.localizedDescription
            Task { @MainActor in self.notice = "워치 녹음을 저장하지 못했습니다. \(message)" }
        }
    }
    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState,
                             error: Error?) {}
    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}
    nonisolated func sessionDidDeactivate(_ session: WCSession) { session.activate() }
}
