import Combine
import Foundation
import WatchConnectivity

/// Sends recordings in parts, including while recording. The watch keeps the whole
/// file until the iPhone confirms it has everything.
@MainActor
final class WatchOutbox: NSObject, ObservableObject {
    @Published private(set) var waiting = 0
    /// Whether the iPhone confirmed part of the current recording recently.
    @Published private(set) var phoneIsSaving = false
    let folder: URL
    /// Longer saves battery; shorter loses less if the watch is lost.
    private static let interval: TimeInterval = 5 * 60
    private let chunks: URL
    private var recording: WatchRecordingName?
    private var lastReceipt: Date?
    /// Bytes handed to the system, which may not have reached the iPhone yet.
    private var sent: [String: (end: Int, date: Date)] = [:]
    private var confirmed = UserDefaults.standard.dictionary(forKey: "confirmedBytes") as? [String: Int] ?? [:] {
        didSet { UserDefaults.standard.set(confirmed, forKey: "confirmedBytes") }
    }
    private var ticker: Task<Void, Never>?

    override init() {
        folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Outbox", isDirectory: true)
        chunks = folder.appendingPathComponent("Chunks", isDirectory: true)
        super.init()
        WCSession.default.delegate = self
        WCSession.default.activate()
        sync()
    }

    func began(_ name: WatchRecordingName) {
        recording = name
        lastReceipt = nil
        ticker = Task { [weak self] in
            while true {
                try? await Task.sleep(nanoseconds: UInt64(Self.interval * 1_000_000_000))
                guard !Task.isCancelled, let self else { return }
                self.sync()
            }
        }
    }

    func ended() {
        ticker?.cancel(); ticker = nil
        recording = nil
        sync()
    }

    /// Also picks up recordings left behind if the app ended unexpectedly.
    func sync() {
        let names = WatchRecordingName.list(in: folder)
        waiting = names.filter { $0 != recording }.count
        phoneIsSaving = lastReceipt.map { Date().timeIntervalSince($0) < Self.interval * 1.5 } ?? false
        guard WCSession.default.activationState == .activated else { return }
        for name in names {
            // The recording itself is safe on the watch, so a failure here is retried later.
            try? send(name)
        }
    }

    private func outstanding(_ name: WatchRecordingName) -> [WatchChunk] {
        WCSession.default.outstandingFileTransfers.compactMap { WatchChunk($0.file.metadata) }.filter { $0.name == name }
    }

    private func send(_ name: WatchRecordingName) throws {
        let key = name.fileName
        let ended = name != recording
        let queued = outstanding(name).map { $0.offset + $0.length }.max()
        // Start again from the confirmed point if no receipt came for sent parts.
        if queued == nil, let last = sent[key], Date().timeIntervalSince(last.date) > 600 { sent[key] = nil }
        let start = max(confirmed[key] ?? 0, sent[key]?.end ?? 0, queued ?? 0)

        let file = try FileHandle(forReadingFrom: folder.appendingPathComponent(key))
        defer { try? file.close() }
        try file.seek(toOffset: UInt64(start))
        var parts: [(offset: Int, url: URL, length: Int)] = []
        var end = start
        try FileManager.default.createDirectory(at: chunks, withIntermediateDirectories: true)
        while let data = try file.read(upToCount: 2_000_000), !data.isEmpty {
            let length = ADTS.completeLength(data)
            guard length > 0 else { break }
            let url = chunks.appendingPathComponent(UUID().uuidString)
            try data.prefix(length).write(to: url)
            parts.append((end, url, length))
            end += length
            try file.seek(toOffset: UInt64(end))
        }
        if ended && end == 0 {
            try FileManager.default.removeItem(at: folder.appendingPathComponent(key))
            return
        }
        let total = ended ? end : nil
        for part in parts {
            let chunk = WatchChunk(name: name, offset: part.offset, length: part.length, total: total)
            WCSession.default.transferFile(part.url, metadata: chunk.values)
        }
        if !parts.isEmpty {
            sent[key] = (end, Date())
        } else if ended, queued == nil, !WCSession.default.outstandingUserInfoTransfers.contains(where: { WatchChunk($0.userInfo)?.name == name }) {
            // Every part was sent while recording, so only the ending is left to tell.
            WCSession.default.transferUserInfo(WatchChunk(name: name, offset: 0, length: 0, total: end).values)
        }
    }

    private func received(_ receipt: WatchReceipt) {
        let key = receipt.name.fileName
        if receipt.name == recording { lastReceipt = Date() }
        if receipt.done && receipt.name != recording {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(key))
            confirmed[key] = nil
            sent[key] = nil
        } else if receipt.gap {
            confirmed[key] = receipt.bytes
            // Later parts already on their way would only be refused again.
            if outstanding(receipt.name).isEmpty { sent[key] = nil }
        } else if FileManager.default.fileExists(atPath: folder.appendingPathComponent(key).path) {
            confirmed[key] = max(confirmed[key] ?? 0, receipt.bytes)
        }
        // Avoid answering every receipt with another ending message.
        if receipt.gap { sync() } else {
            waiting = WatchRecordingName.list(in: folder).filter { $0 != recording }.count
            phoneIsSaving = lastReceipt != nil
        }
    }

    private func finished(_ chunk: WatchChunk?, _ url: URL, failed: Bool) {
        try? FileManager.default.removeItem(at: chunks.appendingPathComponent(url.lastPathComponent))
        // Resend from the confirmed point at the next tick, opening or reconnection.
        guard let chunk else { return }
        if failed { sent[chunk.name.fileName] = nil }
        else if chunk.total == nil, chunk.name != recording, outstanding(chunk.name).isEmpty { sync() }
    }
}

extension WatchOutbox: WCSessionDelegate {
    nonisolated func session(_ session: WCSession, activationDidCompleteWith state: WCSessionActivationState,
                             error: Error?) {
        Task { @MainActor in self.sync() }
    }
    nonisolated func session(_ session: WCSession, didFinish transfer: WCSessionFileTransfer, error: Error?) {
        let chunk = WatchChunk(transfer.file.metadata), url = transfer.file.fileURL, failed = error != nil
        Task { @MainActor in self.finished(chunk, url, failed: failed) }
    }
    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        guard let receipt = WatchReceipt(userInfo) else { return }
        Task { @MainActor in self.received(receipt) }
    }
    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        Task { @MainActor in self.sync() }
    }
}
