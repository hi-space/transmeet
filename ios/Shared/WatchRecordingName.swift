import Foundation

/// A watch recording is identified by its file name on both devices.
struct WatchRecordingName: Hashable, Sendable {
    let startedAt: Date
    let fileName: String

    init(startedAt: Date = Date(), id: UUID = UUID()) {
        let milliseconds = Int64((startedAt.timeIntervalSince1970 * 1000).rounded())
        self.startedAt = Date(timeIntervalSince1970: Double(milliseconds) / 1000)
        fileName = "\(milliseconds)_\(id.uuidString).aac"
    }

    /// Rejects anything this app did not name, including names containing a path.
    init?(fileName: String) {
        guard fileName.hasSuffix(".aac") else { return nil }
        let parts = fileName.dropLast(4).split(separator: "_", omittingEmptySubsequences: false)
        guard parts.count == 2, let milliseconds = Int64(parts[0]), milliseconds >= 0,
              let id = UUID(uuidString: String(parts[1])) else { return nil }
        self.init(startedAt: Date(timeIntervalSince1970: Double(milliseconds) / 1000), id: id)
        guard self.fileName == fileName else { return nil }
    }

    static func list(in folder: URL) -> [WatchRecordingName] {
        ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [])
            .compactMap(WatchRecordingName.init(fileName:))
            .sorted { $0.startedAt < $1.startedAt }
    }
}

/// A byte range of one recording. `total` is known once recording has ended.
struct WatchChunk: Equatable, Sendable {
    let name: WatchRecordingName
    let offset: Int
    let length: Int
    let total: Int?

    init(name: WatchRecordingName, offset: Int, length: Int, total: Int?) {
        self.name = name; self.offset = offset; self.length = length; self.total = total
    }
    init?(_ values: [String: Any]?) {
        guard let raw = values?["name"] as? String, let name = WatchRecordingName(fileName: raw),
              let offset = values?["offset"] as? Int, let length = values?["length"] as? Int,
              offset >= 0, length >= 0 else { return nil }
        self.init(name: name, offset: offset, length: length, total: values?["total"] as? Int)
    }
    var values: [String: Any] {
        var values: [String: Any] = ["name": name.fileName, "offset": offset, "length": length]
        if let total { values["total"] = total }
        return values
    }
}

/// The iPhone's reply: how much of a recording it now holds.
struct WatchReceipt: Equatable, Sendable {
    let name: WatchRecordingName
    let bytes: Int
    /// An earlier part is missing, so the watch must continue from `bytes`.
    let gap: Bool
    /// The iPhone needs nothing more from this recording.
    let done: Bool

    init(name: WatchRecordingName, bytes: Int, gap: Bool, done: Bool) {
        self.name = name; self.bytes = bytes; self.gap = gap; self.done = done
    }
    init?(_ values: [String: Any]) {
        guard let raw = values["saved"] as? String, let name = WatchRecordingName(fileName: raw),
              let bytes = values["bytes"] as? Int, let gap = values["gap"] as? Bool,
              let done = values["done"] as? Bool else { return nil }
        self.init(name: name, bytes: bytes, gap: gap, done: done)
    }
    var values: [String: Any] { ["saved": name.fileName, "bytes": bytes, "gap": gap, "done": done] }
}

enum ADTS {
    /// Length of the whole frames at the start, leaving out a frame still being written.
    static func completeLength(_ data: Data) -> Int {
        let bytes = [UInt8](data)
        var position = 0
        while position + 7 <= bytes.count {
            let length = Int(bytes[position + 3] & 3) << 11 | Int(bytes[position + 4]) << 3 | Int(bytes[position + 5]) >> 5
            // Never hold back audio because of an unexpected header.
            guard bytes[position] == 0xFF, bytes[position + 1] & 0xF0 == 0xF0, length >= 7 else { return bytes.count }
            guard position + length <= bytes.count else { break }
            position += length
        }
        return position
    }
}
