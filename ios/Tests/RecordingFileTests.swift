import Foundation

@main
struct RecordingFileTests {
    static func main() throws {
        let owner = UUID().uuidString
        let meeting = UUID().uuidString
        let folder = try RecordingFile.directory(owner: owner, meeting: meeting)
        defer { try? FileManager.default.removeItem(at: folder.deletingLastPathComponent()) }
        let archive = try RecordingFile(owner: owner, meeting: meeting)
        let first = Data([0x20, 0x00, 0x10, 0x00])
        let last = Data([0x40, 0x00])
        try archive.append(first)
        let checkpoint = try Data(contentsOf: archive.url)
        precondition(checkpoint.count == 48 && checkpoint[40] == 4)
        try archive.append(last)
        try archive.close()
        let audio = try Data(contentsOf: archive.url)
        precondition(String(decoding: audio.prefix(4), as: UTF8.self) == "RIFF")
        precondition(audio[4] == 42 && audio[40] == 6 && audio.suffix(from: 44) == first + last)
        let empty = try RecordingFile(owner: owner, meeting: meeting)
        try empty.close()
        precondition(!FileManager.default.fileExists(atPath: empty.url.path))
        precondition((try? RecordingFile.directory(owner: owner, meeting: "../unrelated")) == nil)
        print("WAV header checkpoints, PCM order, stop tail and empty recording cleanup passed.")
    }
}
