import AVFoundation
import Foundation

/// Runs the app's transcription on a Mac with real speech. See ci/mac-checks.sh.
@main
struct OnDeviceTranscriberCheck {
    static func main() async throws {
        if CommandLine.arguments[1] == "--file" {
            let url = URL(fileURLWithPath: CommandLine.arguments[2])
            let audio = try Data(contentsOf: url)
            precondition(ADTS.completeLength(audio) == audio.count && audio.first == 0xFF, "not whole ADTS frames")
            print(try await OnDeviceTranscriber.transcribe(url, language: "ko-KR"))
            return
        }
        let speech = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[1]))
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let recording = folder.appendingPathComponent("recording.aac")

        // Same encoding as the watch, checking that parts can be cut while the file is still open.
        var writer: AVAudioFile? = try AVAudioFile(forWriting: recording, settings: [
            AVAudioFileTypeKey: Int(kAudioFileAAC_ADTSType), AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000
        ])
        let converter = AVAudioConverter(from: speech.processingFormat, to: writer!.processingFormat)!
        var parts = Data()
        var growth: [Int] = []
        var ended = false
        while !ended {
            let output = AVAudioPCMBuffer(pcmFormat: writer!.processingFormat, frameCapacity: 16_000)!
            var failure: NSError?
            let status = converter.convert(to: output, error: &failure) { _, state in
                let input = AVAudioPCMBuffer(pcmFormat: speech.processingFormat, frameCapacity: 8_192)!
                try? speech.read(into: input)
                state.pointee = input.frameLength > 0 ? .haveData : .endOfStream
                return input.frameLength > 0 ? input : nil
            }
            if let failure { throw failure }
            if output.frameLength > 0 { try writer!.write(from: output) }
            ended = status == .endOfStream
            let fresh = try Data(contentsOf: recording).dropFirst(parts.count)
            parts.append(fresh.prefix(ADTS.completeLength(Data(fresh))))
            growth.append(parts.count)
        }
        writer = nil
        let whole = try Data(contentsOf: recording)
        parts.append(whole.dropFirst(parts.count))
        print("sizes while recording:", growth, "final:", whole.count, "first bytes:", whole.prefix(7).map { String($0, radix: 16) })
        precondition(parts == whole, "bytes already sent were rewritten")
        precondition(ADTS.completeLength(whole) == whole.count)
        precondition(whole[0] == 0xFF && whole[1] & 0xF0 == 0xF0, "not an ADTS file")

        print("transcription supported:", OnDeviceTranscriber.isSupported)
        let text = try await OnDeviceTranscriber.transcribe(recording, language: "ko-KR")
        print("whole recording:\n\(text)\n")
        precondition(text.contains("회의") && text.contains("보고서"), "speech was not recognised")
        precondition(text.contains("\n\n"), "the four-second pause did not start a paragraph")

        // What the iPhone holds if the watch is lost part way through.
        let half = folder.appendingPathComponent("half.aac")
        let cut = ADTS.completeLength(whole.prefix(whole.count / 2))
        try whole.prefix(cut).write(to: half)
        let partial = try await OnDeviceTranscriber.transcribe(half, language: "ko-KR")
        print("first half:\n\(partial)\n")
        precondition(partial.contains("회의") && !partial.contains("보고서"))
        print("On-device transcription checks passed.")
    }
}
