import Foundation

struct AppRecordingError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// One playable PCM WAV per start/pause. Only the serial capture writer appends.
final class RecordingFile: @unchecked Sendable {
    let url: URL
    private let file: FileHandle
    private var byteCount: UInt32 = 0

    static func directory(owner: String, meeting: String) throws -> URL {
        for component in [owner, meeting] {
            guard !component.isEmpty, component.utf8.count <= 128,
                  component.utf8.allSatisfy({ (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95 })
            else { throw AppRecordingError("녹음 계정 또는 회의를 확인할 수 없습니다.") }
        }
        return try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                           appropriateFor: nil, create: true)
            .appendingPathComponent("Recordings", isDirectory: true)
            .appendingPathComponent(Bundle.main.object(forInfoDictionaryKey: "TransMeetWebHost") as? String ?? "transmeet.hi-yoo.com", isDirectory: true)
            .appendingPathComponent(owner, isDirectory: true).appendingPathComponent(meeting, isDirectory: true)
    }

    init(owner: String, meeting: String) throws {
        var folder = try Self.directory(owner: owner, meeting: meeting)
        let fm = FileManager.default
        #if os(iOS)
        let attributes = [FileAttributeKey.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        #else
        let attributes: [FileAttributeKey: Any] = [:]
        #endif
        try fm.createDirectory(at: folder, withIntermediateDirectories: true, attributes: attributes)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        url = folder.appendingPathComponent("TransMeet-\(stamp)-\(UUID().uuidString.prefix(8)).wav")
        guard fm.createFile(atPath: url.path, contents: Self.header(0), attributes: attributes) else {
            throw AppRecordingError("아이폰에 녹음 파일을 만들 수 없습니다.")
        }
        file = try FileHandle(forWritingTo: url)
    }

    private static func header(_ count: UInt32) -> Data {
        var bytes = Data()
        func text(_ s: String) { bytes.append(contentsOf: s.utf8) }
        func number<T: FixedWidthInteger>(_ n: T) {
            var value = n.littleEndian
            withUnsafeBytes(of: &value) { bytes.append(contentsOf: $0) }
        }
        text("RIFF"); number(count + 36); text("WAVEfmt "); number(UInt32(16))
        number(UInt16(1)); number(UInt16(1)); number(UInt32(16_000)); number(UInt32(32_000))
        number(UInt16(2)); number(UInt16(16)); text("data"); number(count)
        return bytes
    }

    func append(_ pcm: Data) throws {
        guard pcm.count % 2 == 0, UInt64(byteCount) + UInt64(pcm.count) <= UInt64(UInt32.max) - 36 else {
            throw AppRecordingError("녹음 파일의 최대 크기에 도달했습니다. 새 녹음을 시작해 주세요.")
        }
        try file.seek(toOffset: 44 + UInt64(byteCount))
        try file.write(contentsOf: pcm)
        byteCount += UInt32(pcm.count)
        // Checkpoint the header so a completed chunk survives an unexpected app exit.
        try file.seek(toOffset: 0)
        try file.write(contentsOf: Self.header(byteCount))
        try file.synchronize()
    }

    func close() throws {
        try file.close()
        if byteCount == 0 { try FileManager.default.removeItem(at: url) }
    }
}
