import Foundation

@main
struct WatchMemoStoreTests {
    static func main() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let store = try WatchMemoStore(folder: root.appendingPathComponent("memos"))

        let older = WatchRecordingName(startedAt: Date(timeIntervalSince1970: 1_800_000_000.123))
        let newer = WatchRecordingName(startedAt: Date(timeIntervalSince1970: 1_800_000_060))
        precondition(WatchRecordingName(fileName: older.fileName) == older)
        for bad in ["", "x.aac", "../\(older.fileName)", "1_nope.aac", older.fileName + ".json", "-1_\(UUID().uuidString).aac"] {
            precondition(WatchRecordingName(fileName: bad) == nil, bad)
        }

        let source = root.appendingPathComponent("source")
        func send(_ bytes: [UInt8], _ name: WatchRecordingName, at offset: Int, total: Int? = nil) throws -> WatchReceipt {
            try Data(bytes).write(to: source)
            let chunk = WatchChunk(name: name, offset: offset, length: bytes.count, total: total)
            precondition(WatchChunk(chunk.values) == chunk)
            let receipt = try store.save(source, chunk: chunk)
            precondition(WatchReceipt(receipt.values) == receipt)
            return receipt
        }
        func receipt(_ bytes: Int, gap: Bool = false, done: Bool = false) -> WatchReceipt {
            WatchReceipt(name: older, bytes: bytes, gap: gap, done: done)
        }

        // Audio is usable on the iPhone before the recording ends.
        var got = try send([1, 2, 3], older, at: 0)
        precondition(got == receipt(3))
        precondition(store.memos()[0].bytes == 3 && !store.memos()[0].complete)
        got = try send([1, 2, 3], older, at: 0)
        precondition(got == receipt(3))
        got = try send([9], older, at: 7)
        precondition(got == receipt(3, gap: true))
        got = try send([3, 4, 5], older, at: 2)
        precondition(got == receipt(5))

        // More audio makes an early transcript stale.
        try store.setTranscript(WatchTranscript(text: "앞부분", bytes: 5), for: older)
        precondition(!store.memos()[0].needsTranscript)
        got = try send([6], older, at: 5)
        precondition(got == receipt(6) && store.memos()[0].needsTranscript)

        // An ending that arrives before the last part does not complete the recording.
        got = try store.save(nil, chunk: WatchChunk(name: older, offset: 0, length: 0, total: 7))
        precondition(got == receipt(6, gap: true))
        got = try send([7], older, at: 6)
        precondition(got == receipt(7))
        got = try store.save(nil, chunk: WatchChunk(name: older, offset: 0, length: 0, total: 7))
        precondition(got == receipt(7, done: true) && store.memos()[0].complete)
        let audio = try Data(contentsOf: store.memos()[0].audio)
        precondition(audio == Data([1, 2, 3, 4, 5, 6, 7]))

        got = try send([1, 2], newer, at: 0, total: 2)
        precondition(got.done && store.memos().map(\.name) == [newer, older])

        // Late parts and late transcripts must not bring back a deleted recording.
        try store.delete(older)
        got = try send([8], older, at: 7)
        precondition(got.done)
        try store.setTranscript(WatchTranscript(text: "늦은 결과"), for: older)
        precondition(store.memos().map(\.name) == [newer])
        let missing = WatchChunk(name: WatchRecordingName(), offset: 0, length: 1, total: 1)
        precondition((try? store.save(root.appendingPathComponent("missing"), chunk: missing)) == nil)
        precondition(store.memos().count == 1)

        // 8- and 9-byte ADTS frames, then a frame that is still being written.
        func frame(_ length: Int) -> [UInt8] {
            [0xFF, 0xF1, 0x60, UInt8(0x40 | length >> 11), UInt8(length >> 3 & 0xFF), UInt8((length & 7) << 5 | 0x1F), 0xFC]
                + [UInt8](repeating: 0, count: length - 7)
        }
        precondition(ADTS.completeLength(Data(frame(8) + frame(9))) == 17)
        precondition(ADTS.completeLength(Data(frame(8) + frame(9).dropLast())) == 8)
        precondition(ADTS.completeLength(Data(frame(8) + frame(9).prefix(3))) == 8)
        precondition(ADTS.completeLength(Data(repeating: 1, count: 20)) == 20)

        let text = TranscriptSegment.paragraphs([
            TranscriptSegment(start: 0, end: 1, text: " 첫 문장."),
            TranscriptSegment(start: 1.5, end: 2, text: " 이어서."),
            TranscriptSegment(start: 2, end: 3, text: "  "),
            TranscriptSegment(start: 4, end: 5, text: " 새 문단.")
        ])
        precondition(text == "첫 문장. 이어서.\n\n새 문단.", text)
        print("Watch names, partial delivery, gaps, repeats, deletion, ADTS frames and paragraphs passed.")
    }
}
