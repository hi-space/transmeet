import AVFoundation
import Darwin
import Foundation

private struct RecordingError: LocalizedError {
    let errorDescription: String?

    init(_ message: String) {
        errorDescription = message
    }
}

@MainActor
final class MeetingRecorder {
    var onStateChange: ((Bool, String?) -> Void)?
    var hasRecordingIntent: Bool { run != nil }

    private struct Run {
        let id = UUID()
        let chunkFrames: Int
        let onPCM: @Sendable (Data, Date) throws -> Void
    }

    private let session = AVAudioSession.sharedInstance()
    private var run: Run?
    private var engine: AVAudioEngine?
    private var stream: MicrophonePCMStream?
    private var inputPorts: [String] = []
    private var sessionActive = false
    private var interrupted = false
    private var observers: [NSObjectProtocol] = []
    private var engineObserver: NSObjectProtocol?

    deinit {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        if let engineObserver { NotificationCenter.default.removeObserver(engineObserver) }
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        stream?.finishAfterOwnerRelease()
        if sessionActive { try? session.setActive(false, options: .notifyOthersOnDeactivation) }
    }

    func start(chunkFrames: Int, onPCM: @escaping @Sendable (Data, Date) throws -> Void) async throws {
        guard run == nil else { throw RecordingError("이미 녹음을 시작했습니다.") }
        // The receiver accepts at most 512,000 signed PCM bytes per part.
        guard (1...256_000).contains(chunkFrames) else {
            throw RecordingError("오디오 조각 길이는 1프레임 이상 16초 이하여야 합니다.")
        }
        let request = Run(chunkFrames: chunkFrames, onPCM: onPCM)
        run = request
        do {
            let allowed = await microphonePermission()
            // Stop can cancel this request while the permission dialog is open.
            guard run?.id == request.id else { throw CancellationError() }
            guard allowed else {
                throw RecordingError("마이크 접근이 꺼져 있습니다. iOS 설정에서 TransMeet의 마이크 권한을 켜 주세요.")
            }
            observeSession(for: request.id)
            try startEngine(for: request)
        } catch {
            if run?.id == request.id { throw endRun(with: error) ?? error }
            throw error
        }
    }

    func stop() throws {
        guard run != nil else { return }
        if let error = endRun(with: nil) { throw error }
    }

    func microphonePermission() async -> Bool {
        switch session.recordPermission {
        case .granted: return true
        case .denied: return false
        case .undetermined:
            return await withCheckedContinuation { continuation in
                session.requestRecordPermission { continuation.resume(returning: $0) }
            }
        @unknown default: return false
        }
    }

    private func startEngine(for request: Run) throws {
        try session.setCategory(.playAndRecord, mode: .default, options: [.allowBluetooth, .defaultToSpeaker])
        try session.setActive(true)
        sessionActive = true
        guard session.isInputAvailable else { throw RecordingError("사용할 수 있는 마이크가 없습니다.") }

        let graph = AVAudioEngine()
        let input = graph.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw RecordingError("마이크의 오디오 형식을 확인할 수 없습니다.")
        }
        let id = request.id
        let stream = try MicrophonePCMStream(format: format, chunkFrames: request.chunkFrames,
                                             onPCM: request.onPCM) { [weak self] error in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.run?.id == id else { return }
                _ = self.endRun(with: error)
            }
        }
        self.engine = graph
        self.stream = stream
        inputPorts = session.currentRoute.inputs.map(\.uid)
        stream.installTap(on: input)
        engineObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: graph, queue: nil
        ) { [weak self, weak graph] _ in
            DispatchQueue.main.async { [weak self, weak graph] in
                guard let self, let graph, self.engine === graph else { return }
                self.recoverRoute(for: id)
            }
        }
        graph.prepare()
        try graph.start()
        onStateChange?(true, nil)
    }

    private func stopEngine() throws {
        if let engineObserver { NotificationCenter.default.removeObserver(engineObserver) }
        engineObserver = nil
        engine?.stop()
        engine?.inputNode.removeTap(onBus: 0)
        engine = nil
        let closing = stream
        stream = nil
        try closing?.finish()
    }

    private func endRun(with cause: Error?) -> Error? {
        run = nil
        interrupted = false
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers.removeAll()
        var failure = cause
        do { try stopEngine() } catch { failure = error }
        if sessionActive {
            do { try session.setActive(false, options: .notifyOthersOnDeactivation) }
            catch { if failure == nil { failure = error } }
            sessionActive = false
        }
        onStateChange?(false, failure?.localizedDescription)
        return failure
    }

    private func observeSession(for id: UUID) {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification,
                                            object: session, queue: nil) { [weak self] note in
            let type = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
            let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? NSNumber)?.uintValue ?? 0
            DispatchQueue.main.async { [weak self] in
                guard let self, let request = self.run, request.id == id, let type,
                      let kind = AVAudioSession.InterruptionType(rawValue: type) else { return }
                do {
                    switch kind {
                    case .began:
                        self.interrupted = true
                        self.sessionActive = false // iOS deactivates the session for an interruption.
                        try self.stopEngine()
                        self.onStateChange?(false, "다른 앱이 마이크를 사용해 녹음이 중단되었습니다.")
                    case .ended:
                        guard self.interrupted else { return }
                        guard AVAudioSession.InterruptionOptions(rawValue: options).contains(.shouldResume) else {
                            throw RecordingError("마이크 사용이 중단되었습니다. 녹음을 다시 시작해 주세요.")
                        }
                        self.interrupted = false
                        try self.startEngine(for: request)
                    @unknown default: break
                    }
                } catch { _ = self.endRun(with: error) }
            }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification,
                                            object: session, queue: nil) { [weak self] _ in
            DispatchQueue.main.async { [weak self] in self?.recoverRoute(for: id) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification,
                                            object: session, queue: nil) { [weak self] _ in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.run?.id == id else { return }
                _ = self.endRun(with: RecordingError("iOS 오디오 서비스가 재설정되었습니다. 녹음을 다시 시작해 주세요."))
            }
        })
    }

    private func recoverRoute(for id: UUID) {
        guard let request = run, request.id == id, !interrupted else { return }
        if let engine, let stream, engine.isRunning, session.isInputAvailable,
           inputPorts == session.currentRoute.inputs.map(\.uid),
           stream.inputFormat.isEqual(engine.inputNode.outputFormat(forBus: 0)) { return }
        do {
            try stopEngine() // Commit the old route's tail and anchor a new capture timestamp.
            guard session.isInputAvailable else {
                onStateChange?(false, "마이크 연결이 끊어졌습니다. 마이크를 연결하면 녹음을 재개합니다.")
                return
            }
            onStateChange?(false, "마이크 연결이 변경되어 녹음을 재개합니다.")
            guard run?.id == id else { return }
            try startEngine(for: request)
        } catch { _ = endRun(with: error) }
    }
}

/// One uninterrupted hardware configuration. Conversion and the throwing writer share one serial queue.
private final class MicrophonePCMStream: @unchecked Sendable {
    let inputFormat: AVAudioFormat
    private let queue = DispatchQueue(label: "transmeet.microphone.pcm", qos: .userInitiated)
    // The tap and finish use this short gate to order submissions with the final drain.
    private let gate = NSLock()
    private var accepting = true
    private let slots = DispatchSemaphore(value: 32)

    private let converter: AVAudioConverter
    private let inputSlice: AVAudioPCMBuffer
    private let output: AVAudioPCMBuffer
    private let chunkBytes: Int
    private let onPCM: @Sendable (Data, Date) throws -> Void
    private let onFailure: @Sendable (Error) -> Void
    private let wallAnchor = Date()
    private let hostAnchor = AVAudioTime.seconds(forHostTime: mach_absolute_time())
    // Everything below is confined to queue.
    private var failure: Error?
    private var pending = Data()
    private var startTime: Date?
    private var expectedSample: AVAudioFramePosition?
    private var expectedHostSeconds: TimeInterval?
    private var writtenFrames: Int64 = 0

    init(format: AVAudioFormat, chunkFrames: Int, onPCM: @escaping @Sendable (Data, Date) throws -> Void,
         onFailure: @escaping @Sendable (Error) -> Void) throws {
        guard let target = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000,
                                         channels: 1, interleaved: true),
              let converter = AVAudioConverter(from: format, to: target),
              let inputSlice = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4096),
              let output = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: 4096) else {
            throw RecordingError("마이크 오디오를 16 kHz PCM으로 변환할 수 없습니다.")
        }
        converter.downmix = true
        self.converter = converter
        inputFormat = format
        self.inputSlice = inputSlice
        self.output = output
        chunkBytes = chunkFrames * MemoryLayout<Int16>.size
        self.onPCM = onPCM
        self.onFailure = onFailure
    }

    func installTap(on input: AVAudioInputNode) {
        input.installTap(onBus: 0, bufferSize: 1024, format: inputFormat) { [weak self] buffer, when in
            self?.enqueue(buffer, at: when)
        }
    }

    private func enqueue(_ buffer: AVAudioPCMBuffer, at when: AVAudioTime) {
        guard buffer.frameLength > 0 else { return }
        gate.lock()
        defer { gate.unlock() }
        guard accepting else { return }
        // Tap buffers are owned by the engine. Move the samples out before this callback returns.
        guard slots.wait(timeout: .now()) == .success else {
            rejectFurtherInput(RecordingError("오디오를 기기에 제때 저장할 수 없어 녹음이 중단되었습니다."))
            return
        }
        guard buffer.format.isEqual(inputFormat),
              let copy = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: buffer.frameLength) else {
            slots.signal()
            rejectFurtherInput(RecordingError("마이크에서 받은 오디오를 저장할 수 없습니다."))
            return
        }
        Self.copyFrames(buffer.frameLength, from: buffer, offset: 0, to: copy)
        let arrival = Date()
        queue.async {
            defer { self.slots.signal() }
            guard self.failure == nil else { return }
            do { try self.consume(copy, at: when, arrival: arrival) }
            catch { self.recordFailure(error) }
        }
    }

    // Called with gate held. Earlier accepted buffers and their partial chunk still reach disk.
    private func rejectFurtherInput(_ reason: Error) {
        accepting = false
        queue.async {
            guard self.failure == nil else { return }
            do {
                try self.flushSegment()
                self.recordFailure(reason)
            } catch { self.recordFailure(error) }
        }
    }

    private func recordFailure(_ error: Error) {
        failure = error
        closeInput()
        onFailure(error)
    }

    private func closeInput() {
        gate.lock()
        accepting = false
        gate.unlock()
    }

    func finish() throws {
        closeInput()
        try queue.sync {
            if let failure { throw failure }
            try flushSegment()
        }
    }

    func finishAfterOwnerRelease() {
        // Deinit can run on any thread, including from inside the writer.
        closeInput()
        queue.async {
            guard self.failure == nil else { return }
            do { try self.flushSegment() } catch { self.recordFailure(error) }
        }
    }

    private func consume(_ buffer: AVAudioPCMBuffer, at when: AVAudioTime, arrival: Date) throws {
        let duration = Double(buffer.frameLength) / inputFormat.sampleRate
        let host = when.isHostTimeValid ? AVAudioTime.seconds(forHostTime: when.hostTime) : nil
        let sample = when.isSampleTimeValid ? when.sampleTime : nil
        // Keep opposite sides of a hardware gap in different chunks, even if the route stayed the same.
        let sampleGap = expectedSample.flatMap { expected in sample.map { $0 != expected } } ?? false
        let hostGap = expectedHostSeconds.flatMap { expected in host.map { abs($0 - expected) > 0.05 } } ?? false
        if sampleGap || hostGap {
            try flushSegment()
            converter.reset()
        }
        if startTime == nil {
            startTime = host.map { wallAnchor.addingTimeInterval($0 - hostAnchor) }
                ?? arrival.addingTimeInterval(-duration)
        }
        expectedSample = sample.map { $0 + Int64(buffer.frameLength) }
        expectedHostSeconds = host.map { $0 + duration }
        try convert(buffer)
    }

    private func convert(_ input: AVAudioPCMBuffer?) throws {
        var offset: AVAudioFrameCount = 0
        while true {
            output.frameLength = 0
            var error: NSError?
            let status = converter.convert(to: output, error: &error) { requested, inputStatus in
                guard let input else {
                    inputStatus.pointee = .endOfStream
                    return nil
                }
                let count = min(requested, input.frameLength - offset, self.inputSlice.frameCapacity)
                guard count > 0 else {
                    inputStatus.pointee = .noDataNow
                    return nil
                }
                Self.copyFrames(count, from: input, offset: offset, to: self.inputSlice)
                offset += count
                inputStatus.pointee = .haveData
                return self.inputSlice
            }
            if let error { throw error }
            guard status != .error else { throw RecordingError("마이크 오디오 변환에 실패했습니다.") }
            try appendOutput()
            switch status {
            case .inputRanDry, .endOfStream:
                guard input == nil || offset == input?.frameLength else {
                    throw RecordingError("마이크 오디오의 일부를 변환하지 못했습니다.")
                }
                return
            case .haveData where output.frameLength > 0: continue
            default: throw RecordingError("마이크 오디오 변환을 완료할 수 없습니다.")
            }
        }
    }

    private static func copyFrames(_ frames: AVAudioFrameCount, from source: AVAudioPCMBuffer,
                                   offset: AVAudioFrameCount, to destination: AVAudioPCMBuffer) {
        destination.frameLength = frames
        let stride = Int(source.format.streamDescription.pointee.mBytesPerFrame)
        let buffers = UnsafeMutableAudioBufferListPointer(destination.mutableAudioBufferList)
        let sources = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: source.audioBufferList))
        for i in buffers.indices {
            memcpy(buffers[i].mData!, sources[i].mData!.advanced(by: Int(offset) * stride), Int(frames) * stride)
        }
    }

    private func appendOutput() throws {
        guard output.frameLength > 0 else { return }
        guard let samples = output.int16ChannelData else { throw RecordingError("16비트 PCM 샘플을 읽을 수 없습니다.") }
        // All iOS targets store native signed Int16 samples in little-endian order.
        let bytes = UnsafeRawPointer(samples[0]).assumingMemoryBound(to: UInt8.self)
        let length = Int(output.frameLength) * MemoryLayout<Int16>.size
        var offset = 0
        while offset < length {
            let count = min(chunkBytes - pending.count, length - offset)
            pending.append(bytes.advanced(by: offset), count: count)
            offset += count
            if pending.count == chunkBytes { try writePending() }
        }
    }

    private func writePending() throws {
        guard !pending.isEmpty, let startTime else { return }
        try onPCM(pending, startTime.addingTimeInterval(Double(writtenFrames) / 16_000))
        writtenFrames += Int64(pending.count / MemoryLayout<Int16>.size)
        pending.removeAll(keepingCapacity: true)
    }

    private func flushSegment() throws {
        guard startTime != nil else { return }
        try convert(nil) // Signal end-of-input so the sample-rate converter emits its residual frames.
        try writePending()
        startTime = nil
        writtenFrames = 0
    }
}
