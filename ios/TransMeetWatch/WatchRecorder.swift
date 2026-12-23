import AVFoundation
import Combine
import WatchKit

@MainActor
final class WatchRecorder: NSObject, ObservableObject {
    @Published private(set) var startedAt: Date?
    @Published private(set) var starting = false
    @Published private(set) var message: String?
    let outbox = WatchOutbox()
    private var recorder: AVAudioRecorder?

    override init() {
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(interrupted), name: AVAudioSession.interruptionNotification, object: nil)
        center.addObserver(self, selector: #selector(audioReset), name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
    }

    func toggle() {
        if recorder != nil { finish(nil); return }
        guard !starting else { return }
        starting = true
        message = nil
        Task {
            defer { starting = false }
            guard await AVAudioApplication.requestRecordPermission() else {
                message = "워치 설정에서 마이크 접근을 허용해 주세요."
                return
            }
            do { try begin() } catch {
                try? AVAudioSession.sharedInstance().setActive(false)
                message = "녹음을 시작하지 못했습니다. \(error.localizedDescription)"
                WKInterfaceDevice.current().play(.failure)
            }
        }
    }

    private func begin() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .default)
        try session.setActive(true)
        try FileManager.default.createDirectory(at: outbox.folder, withIntermediateDirectories: true)
        let name = WatchRecordingName()
        // ADTS frames stay readable even if the app ends before the file is closed.
        // The type is "adts"; watchOS has no AudioToolbox module to name it.
        let recorder = try AVAudioRecorder(url: outbox.folder.appendingPathComponent(name.fileName), settings: [
            AVAudioFileTypeKey: 0x6164_7473,
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: 32_000
        ])
        recorder.delegate = self
        guard recorder.record() else {
            recorder.deleteRecording()
            throw NSError(domain: "WatchRecorder", code: 1, userInfo: [NSLocalizedDescriptionKey: "마이크를 사용할 수 없습니다."])
        }
        self.recorder = recorder
        outbox.began(name)
        startedAt = name.startedAt
        WKInterfaceDevice.current().play(.start)
    }

    private func finish(_ reason: String?) {
        guard let recorder else { return }
        self.recorder = nil
        startedAt = nil
        recorder.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        message = reason
        WKInterfaceDevice.current().play(reason == nil ? .stop : .failure)
        outbox.ended()
    }

    // watchOS does not let an app restart recording from the background, so save what was captured.
    @objc private nonisolated func interrupted(_ notification: Notification) {
        guard let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              AVAudioSession.InterruptionType(rawValue: raw) == .began else { return }
        Task { @MainActor in self.finish("전화나 다른 앱 때문에 녹음이 멈췄습니다. 여기까지는 저장했습니다.") }
    }
    @objc private nonisolated func audioReset(_ notification: Notification) {
        Task { @MainActor in self.finish("오디오 오류로 녹음이 멈췄습니다. 여기까지는 저장했습니다.") }
    }
}

extension WatchRecorder: AVAudioRecorderDelegate {
    nonisolated func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        let url = recorder.url
        Task { @MainActor in
            // A normal stop has already cleared the recorder.
            guard self.recorder?.url == url else { return }
            self.finish("녹음이 예기치 않게 멈췄습니다. 여기까지는 저장했습니다.")
        }
    }
}
