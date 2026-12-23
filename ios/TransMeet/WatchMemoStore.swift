import Foundation

struct WatchTranscript: Codable, Equatable, Sendable {
    var text: String?
    var error: String?
    /// How much audio this result covers.
    var bytes = 0
}

struct WatchMemo: Identifiable, Equatable, Sendable {
    let name: WatchRecordingName
    let audio: URL
    let bytes: Int
    let updatedAt: Date
    /// False while the watch still has more to send.
    let complete: Bool
    let transcript: WatchTranscript?
    var needsTranscript: Bool { transcript?.bytes != bytes }
    var id: String { name.fileName }
}

struct TranscriptSegment: Sendable {
    let start: Double
    let end: Double
    let text: String

    /// Starts a new paragraph where the speaker paused.
    static func paragraphs(_ segments: [TranscriptSegment], pause: Double = 2) -> String {
        var output = ""
        var previousEnd: Double?
        for segment in segments {
            guard segment.text.contains(where: { !$0.isWhitespace }) else { output += segment.text; continue }
            if let previousEnd, segment.start - previousEnd >= pause {
                output = output.trimmingCharacters(in: .whitespacesAndNewlines) + "\n\n"
                    + segment.text.trimmingCharacters(in: .whitespacesAndNewlines)
            } else {
                output += segment.text
            }
            previousEnd = segment.end
        }
        return output.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

/// Audio grows as parts arrive from the watch. A JSON result goes stale when more audio arrives.
struct WatchMemoStore: Sendable {
    let folder: URL
    /// WatchConnectivity saves on its own queue while the screen edits on the main thread.
    private static let lock = NSLock()

    static func standard() throws -> WatchMemoStore {
        try WatchMemoStore(folder: FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                            appropriateFor: nil, create: true)
            .appendingPathComponent("WatchRecordings", isDirectory: true))
    }

    init(folder: URL) throws {
        var folder = folder
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        self.folder = folder
    }

    private func url(_ name: WatchRecordingName, _ suffix: String = "") -> URL {
        folder.appendingPathComponent(name.fileName + suffix)
    }
    private func size(_ name: WatchRecordingName) -> Int {
        ((try? FileManager.default.attributesOfItem(atPath: url(name).path))?[.size] as? NSNumber)?.intValue ?? 0
    }
    private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path) }

    /// Adds one part. Repeated or overlapping parts are harmless; a part after a gap is refused.
    func save(_ source: URL?, chunk: WatchChunk) throws -> WatchReceipt {
        Self.lock.lock(); defer { Self.lock.unlock() }
        let name = chunk.name
        if exists(url(name, ".deleted")) || exists(url(name, ".done")) {
            return WatchReceipt(name: name, bytes: max(size(name), chunk.offset + chunk.length), gap: false, done: true)
        }
        var held = size(name)
        guard chunk.offset <= held else { return WatchReceipt(name: name, bytes: held, gap: true, done: false) }
        if let source {
            let data = try Data(contentsOf: source)
            guard data.count == chunk.length else { throw CocoaError(.fileReadCorruptFile) }
            if chunk.offset + data.count > held {
                if !exists(url(name)) { try Data().write(to: url(name)) }
                let file = try FileHandle(forWritingTo: url(name))
                defer { try? file.close() }
                try file.seekToEnd()
                try file.write(contentsOf: data.dropFirst(held - chunk.offset))
                try file.synchronize()
                held = chunk.offset + data.count
            }
        }
        let done = held > 0 && held == chunk.total
        if done { try Data().write(to: url(name, ".done")) }
        return WatchReceipt(name: name, bytes: held, gap: (chunk.total ?? 0) > held && source == nil, done: done)
    }

    func memos() -> [WatchMemo] {
        WatchRecordingName.list(in: folder).reversed().map { name in
            let result = (try? Data(contentsOf: url(name, ".json")))
                .flatMap { try? JSONDecoder().decode(WatchTranscript.self, from: $0) }
            let attributes = try? FileManager.default.attributesOfItem(atPath: url(name).path)
            return WatchMemo(name: name, audio: url(name), bytes: size(name),
                             updatedAt: attributes?[.modificationDate] as? Date ?? name.startedAt,
                             complete: exists(url(name, ".done")), transcript: result)
        }
    }

    /// Passing nil puts the recording back in the queue.
    func setTranscript(_ transcript: WatchTranscript?, for name: WatchRecordingName) throws {
        Self.lock.lock(); defer { Self.lock.unlock() }
        if let transcript {
            guard exists(url(name)) else { return }
            try JSONEncoder().encode(transcript).write(to: url(name, ".json"), options: .atomic)
        } else if exists(url(name, ".json")) {
            try FileManager.default.removeItem(at: url(name, ".json"))
        }
    }

    /// Leaves a marker so parts still arriving do not bring the recording back.
    func delete(_ name: WatchRecordingName) throws {
        Self.lock.lock(); defer { Self.lock.unlock() }
        try Data().write(to: url(name, ".deleted"))
        for suffix in ["", ".json", ".done"] where exists(url(name, suffix)) {
            try FileManager.default.removeItem(at: url(name, suffix))
        }
    }
}
