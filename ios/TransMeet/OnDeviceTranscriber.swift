import AVFoundation
import Speech

/// Uses the speech model iOS keeps on the iPhone. Audio is never uploaded.
enum OnDeviceTranscriber {
    static var isSupported: Bool {
        if #available(iOS 26.0, *) { return SpeechTranscriber.isAvailable }
        return false
    }

    static func transcribe(_ url: URL, language: String) async throws -> String {
        guard #available(iOS 26.0, *), SpeechTranscriber.isAvailable else {
            throw AppRecordingError("이 아이폰은 기기 내 받아쓰기를 지원하지 않습니다.")
        }
        guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: language)) else {
            throw AppRecordingError("선택한 언어는 기기 내 받아쓰기를 지원하지 않습니다.")
        }
        let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [],
                                            attributeOptions: [.audioTimeRange])
        // The language model is downloaded once, then works offline.
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            try await request.downloadAndInstall()
        }
        let file = try AVAudioFile(forReading: url)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        return try await withTaskCancellationHandler {
            try Task.checkCancellation()
            async let segments = collect(transcriber)
            do {
                if let end = try await analyzer.analyzeSequence(from: file) {
                    try await analyzer.finalizeAndFinish(through: end)
                } else {
                    await analyzer.cancelAndFinishNow()
                }
            } catch {
                await analyzer.cancelAndFinishNow()
                throw error
            }
            let text = TranscriptSegment.paragraphs(try await segments)
            try Task.checkCancellation()
            return text
        } onCancel: {
            Task { await analyzer.cancelAndFinishNow() }
        }
    }

    @available(iOS 26.0, *)
    private static func collect(_ transcriber: SpeechTranscriber) async throws -> [TranscriptSegment] {
        var segments: [TranscriptSegment] = []
        for try await result in transcriber.results {
            // Word times show pauses that fall inside a single result.
            for run in result.text.runs {
                let range = run.audioTimeRange ?? result.range
                segments.append(TranscriptSegment(start: range.start.seconds, end: range.end.seconds,
                                                  text: String(result.text[run.range].characters)))
            }
        }
        return segments
    }
}
