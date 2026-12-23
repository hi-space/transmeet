import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

let recordingServerHost = (Bundle.main.object(forInfoDictionaryKey: "TransMeetWebHost") as? String
                                  ?? "transmeet.hi-yoo.com").lowercased()

private struct UploadError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private struct AudioPart: Codable {
    let id: String
    let capturedAt: String
    let settings: Data
    let pcm: Data

    static func prepare(file: URL, meetingID: String, configured: Data?) throws -> (settings: Data, id: String, text: String?) {
        let part = try PropertyListDecoder().decode(AudioPart.self, from: Data(contentsOf: file))
        guard part.settings == configured else { return (part.settings, part.id, nil) }
        let payload: [String: Any] = [
            "action": "sendNativeAudio", "meetingId": meetingID, "audioData": part.wav().base64EncodedString(),
            "nativeChunk": ["id": part.id, "capturedAt": part.capturedAt],
        ]
        let data = try JSONSerialization.data(withJSONObject: payload, options: .withoutEscapingSlashes)
        return (part.settings, part.id, String(decoding: data, as: UTF8.self))
    }

    func wav() -> Data {
        var data = Data()
        func number<T: FixedWidthInteger>(_ value: T) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        data.append(contentsOf: "RIFF".utf8)
        number(UInt32(36 + pcm.count))
        data.append(contentsOf: "WAVEfmt ".utf8)
        number(UInt32(16))
        number(UInt16(1))  // PCM
        number(UInt16(1))  // mono
        number(UInt32(16_000))
        number(UInt32(32_000))
        number(UInt16(2))
        number(UInt16(16))
        data.append(contentsOf: "data".utf8)
        number(UInt32(pcm.count))
        data.append(pcm)
        return data
    }
}

// The audio conversion queue writes here without hopping through the main actor.
// The lock also serializes capture with settings changes, acknowledgments and sign-out.
private final class RecordingSpool: @unchecked Sendable {
    private let directory: URL
    private let lock = NSLock()
    private var settings: Data
    private var lease: Int32 = -1
    private var accepting = false
    private var files: [URL] = []
    private var head = 0
    private let clock: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter
    }()
    private var marker: URL { directory.appendingPathComponent("unfinished") }

    init(meetingID: String, ownerID: String, settings: Data) throws {
        self.settings = settings
        guard !meetingID.isEmpty, !ownerID.isEmpty else { throw UploadError("녹음 소유자와 미팅 ID가 필요합니다.") }
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                  appropriateFor: nil, create: false)
        // Hex encoding keeps distinct IDs separate on case-insensitive filesystems.
        // Split long IDs across directories below the filesystem's component limit.
        func scope(_ root: URL, _ id: String) -> URL {
            let bytes = Array(id.utf8)
            return stride(from: 0, to: bytes.count, by: 100).reduce(root) { parent, start in
                let end = min(start + 100, bytes.count)
                let hex = bytes[start..<end].map { String(format: "%02x", $0) }.joined()
                return parent.appendingPathComponent(hex + (end == bytes.count ? "" : "-"), isDirectory: true)
            }
        }
        let root = support.appendingPathComponent("TransMeetRecordingQueue", isDirectory: true)
        directory = scope(scope(scope(root, recordingServerHost), ownerID), meetingID)
    }

    deinit { release() }

    func hasPending() throws -> Bool {
        do {
            let entries = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            return entries.contains { $0.lastPathComponent == marker.lastPathComponent || $0.pathExtension == "part" }
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile { return false }
    }

    func begin() throws -> UUID {
        lock.lock(); defer { lock.unlock() }
        let fm = FileManager.default
        #if os(iOS)
        let attributes: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        #else
        let attributes: [FileAttributeKey: Any] = [:]
        #endif
        try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: attributes)
        #if os(iOS)
        var url = directory
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try url.setResourceValues(flags)
        #endif
        let fd = open(directory.appendingPathComponent("queue.lock").path, O_CREAT | O_RDWR, mode_t(0o600))
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
            close(fd)
            throw UploadError("이 미팅에 이미 녹음 전송이 진행 중입니다.")
        }
        let recordingID: UUID
        do {
            let entries = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            files = entries.filter { $0.pathExtension == "part" }.sorted { $0.lastPathComponent < $1.lastPathComponent }
            let hasMarker = entries.contains { $0.lastPathComponent == marker.lastPathComponent }
            let bytes = hasMarker ? try Data(contentsOf: marker) : Data()
            if bytes.isEmpty {
                // Also upgrades unfinished recordings created with the old empty marker.
                recordingID = UUID()
                try persist(Data(recordingID.uuidString.utf8), to: marker)
            } else if let stored = UUID(uuidString: String(decoding: bytes, as: UTF8.self)) {
                recordingID = stored
            } else { throw UploadError("기기에 저장된 녹음 세션 ID를 읽을 수 없습니다.") }
        } catch { close(fd); throw error }
        lease = fd
        head = 0
        accepting = true
        return recordingID
    }

    private func persist(_ data: Data, to url: URL) throws {
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        #else
        try data.write(to: url, options: .atomic)
        #endif
    }

    func append(_ pcm: Data, at date: Date) throws {
        lock.lock(); defer { lock.unlock() }
        guard accepting else { throw UploadError("녹음이 이미 종료되었습니다.") }
        guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= 512_000 else {
            throw UploadError("녹음 조각의 PCM 길이가 올바르지 않습니다.")
        }
        let part = AudioPart(id: UUID().uuidString, capturedAt: clock.string(from: date), settings: settings, pcm: pcm)
        let url = directory.appendingPathComponent("\(part.capturedAt)_\(part.id).part")
        let encoder = PropertyListEncoder()
        encoder.outputFormat = .binary
        try persist(try encoder.encode(part), to: url)
        if let last = files.last, head < files.count, url.lastPathComponent < last.lastPathComponent {
            // Handle device clock adjustments while a backlog exists.
            let insertion = files[head...].firstIndex { $0.lastPathComponent > url.lastPathComponent } ?? files.endIndex
            files.insert(url, at: insertion)
        } else { files.append(url) }
    }

    func firstFile() -> URL? {
        lock.lock(); defer { lock.unlock() }
        return head < files.count ? files[head] : nil
    }

    func acknowledge(_ url: URL) throws {
        lock.lock(); defer { lock.unlock() }
        guard let index = files[head...].firstIndex(of: url) else { throw UploadError("확인된 녹음 조각을 찾을 수 없습니다.") }
        try FileManager.default.removeItem(at: url)
        if index == head { head += 1 } else { files.remove(at: index) }
        if head == files.count || (head >= 256 && head > files.count / 2) {
            files.removeFirst(head)
            head = 0
        }
    }

    func changeSettings(_ data: Data) {
        lock.lock(); defer { lock.unlock() }
        settings = data
    }

    func endCapture() {
        lock.lock(); defer { lock.unlock() }
        accepting = false
    }

    func finish() throws {
        lock.lock(); defer { lock.unlock() }
        try FileManager.default.removeItem(at: marker)
    }

    func release() {
        lock.lock(); defer { lock.unlock() }
        accepting = false
        if lease >= 0 { close(lease); lease = -1 }
    }
}

@MainActor
final class RecordingUpload {
    private enum Phase {
        case idle, authenticating, configuring(Data), ready(Data?), reading, uploading(Data, URL, String), stopping
    }

    private let meetingID: String
    private let ownerID: String
    private let onEvent: ([String: Any]) -> Void
    private let spool: RecordingSpool
    private let endpoint: URL
    private var token: String
    private var settings: Data
    private var phase: Phase = .idle
    private var socket: URLSessionWebSocketTask?
    private let session: URLSession
    private var reader: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var reconnect: Task<Void, Never>?
    private var stopDeadline: Task<Void, Never>?
    private var stopWaiters: [CheckedContinuation<Void, Error>] = []
    private var retries = 0
    private var recordingID: UUID?
    private var active = false
    private var stopping = false
    private var failure: Error?
    private var needsToken = false
    private var authenticatedWith: String?
    private var connectionWarning = false

    init(meetingID: String, ownerID: String, token: String, settings: [String: Any],
         onEvent: @escaping ([String: Any]) -> Void) throws {
        guard Self.subject(of: token) == ownerID else { throw UploadError("녹음 소유자와 로그인 계정이 일치하지 않습니다.") }
        self.meetingID = meetingID
        self.ownerID = ownerID
        self.token = token
        self.onEvent = onEvent
        self.settings = try Self.encodeSettings(settings)
        spool = try RecordingSpool(meetingID: meetingID, ownerID: ownerID, settings: self.settings)
        var components = URLComponents()
        components.scheme = "wss"
        components.host = recordingServerHost
        components.path = "/ws"
        components.queryItems = [URLQueryItem(name: "meetingId", value: meetingID)]
        guard let url = components.url else { throw UploadError("미팅 주소가 올바르지 않습니다.") }
        endpoint = url
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        session = URLSession(configuration: configuration)
    }

    deinit {
        reader?.cancel()
        reconnect?.cancel()
        watchdog?.cancel()
        stopDeadline?.cancel()
        session.invalidateAndCancel()
        spool.release()
    }

    static func hasPending(meetingID: String, ownerID: String) throws -> Bool {
        try RecordingSpool(meetingID: meetingID, ownerID: ownerID, settings: Data()).hasPending()
    }

    private static func subject(of token: String) -> String? {
        // Only partitions the device queue. The server verifies the signature and meeting ownership.
        let fields = token.split(separator: ".", omittingEmptySubsequences: false)
        guard fields.count == 3 else { return nil }
        var base64 = fields[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let data = Data(base64Encoded: base64),
              let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        return json["sub"] as? String
    }

    private static func encodeSettings(_ settings: [String: Any]) throws -> Data {
        let keys = ["sttProvider", "sttStreaming", "sourceLang", "translationTarget", "modelId", "speaker", "translationTiming", "deviceTranslation"]
        return try JSONSerialization.data(withJSONObject: settings.filter { keys.contains($0.key) }, options: .sortedKeys)
    }

    func start() throws -> @Sendable (Data, Date) throws -> Void {
        if let failure { throw failure }
        guard recordingID == nil else { throw UploadError("녹음 전송이 이미 시작되었습니다.") }
        recordingID = try spool.begin()
        active = true
        connect()
        // Explicitly nonisolated factory avoids inferring @MainActor on the capture callback.
        return Self.writer(spool: spool) { [weak self] in self?.pump() }
    }

    private nonisolated static func writer(spool: RecordingSpool, wake: @escaping @MainActor @Sendable () -> Void)
        -> @Sendable (Data, Date) throws -> Void {
        { pcm, date in
            try spool.append(pcm, at: date)
            Task { @MainActor in wake() }
        }
    }

    func updateSettings(_ settings: [String: Any]) {
        do {
            self.settings = try Self.encodeSettings(settings)
            spool.changeSettings(self.settings)
        } catch { status(error.localizedDescription) }
    }

    func updateToken(_ token: String) {
        guard !token.isEmpty, token != self.token else { return }
        guard Self.subject(of: token) == ownerID else { disconnect(); return }
        self.token = token
        guard active, failure == nil else { return }
        if needsToken {
            needsToken = false
            retries = 0
            connect()
        } else if let current = socket {
            // A connection authenticating with the previous token will retry with the new one.
            if case .authenticating = phase { restart(current); return }
            send(["action": "refreshAuth", "token": token], over: current)
        }
    }

    func stop() async throws {
        if let failure { finish(failure); throw failure }
        guard active else { return }
        spool.endCapture()
        try await withCheckedThrowingContinuation { continuation in
            stopWaiters.append(continuation)
            guard !stopping else { return }
            stopping = true
            stopDeadline = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 90_000_000_000)
                guard !Task.isCancelled else { return }
                self?.finish(UploadError("전송 확인을 기다리는 시간이 초과되었습니다. 미전송 녹음은 기기에 보관했습니다."))
            }
            pump()
        }
    }

    func disconnect() {
        finish(UploadError("녹음 전송 연결을 닫았습니다."))
    }

    private func status(_ message: String) { onEvent(["type": "native_upload_status", "message": message]) }

    private func connect() {
        guard active, failure == nil, !needsToken, socket == nil else { return }
        let current = session.webSocketTask(with: endpoint)
        socket = current
        authenticatedWith = token
        phase = .authenticating
        current.resume()
        armTimeout(current)
        reader = Task { [weak self] in
            do {
                while !Task.isCancelled {
                    let message = try await current.receive()
                    guard let self, self.socket === current else { return }
                    let data: Data
                    switch message {
                    case let .string(text): data = Data(text.utf8)
                    case let .data(bytes): data = bytes
                    @unknown default: continue
                    }
                    if let payload = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
                        self.receive(payload, over: current)
                    }
                }
            } catch { self?.restart(current) }
        }
        send(["action": "auth", "token": token], over: current) { [weak self] in
            self?.phase = .ready(nil)
            self?.pump()
        }
    }

    private func configure(_ options: Data, over current: URLSessionWebSocketTask) throws {
        guard let recordingID else { throw UploadError("녹음 세션 ID가 없습니다.") }
        var packet = try JSONSerialization.jsonObject(with: options) as? [String: Any] ?? [:]
        packet["action"] = "startRecording"
        packet["meetingId"] = meetingID
        packet["nativeProtocol"] = 1
        packet["nativeRecordingId"] = recordingID.uuidString
        phase = .configuring(options)
        armTimeout(current)
        send(packet, over: current)
    }

    // Only one unacknowledged command at a time. Each response advances exactly one phase.
    private func pump() {
        guard active, failure == nil, let current = socket, case let .ready(configured) = phase else { return }
        do {
            if let file = spool.firstFile() {
                phase = .reading
                Task { [weak self, meetingID] in
                    do {
                        let part = try await Task.detached(priority: .utility) {
                            try AudioPart.prepare(file: file, meetingID: meetingID, configured: configured)
                        }.value
                        guard let self, self.socket === current else { return }
                        if let text = part.text {
                            self.phase = .uploading(part.settings, file, part.id)
                            self.armTimeout(current)
                            self.sendText(text, over: current)
                        } else { try self.configure(part.settings, over: current) }
                    } catch {
                        if self?.socket === current { self?.retainFailedUpload(error) }
                    }
                }
            } else if configured == nil {
                try configure(settings, over: current)
            } else if stopping {
                phase = .stopping
                armTimeout(current, seconds: 60)
                send(["action": "stopRecording", "nativeDrain": true, "meetingId": meetingID], over: current)
            }
        } catch { retainFailedUpload(error) }
    }

    private func receive(_ payload: [String: Any], over current: URLSessionWebSocketTask) {
        guard socket === current, let type = payload["type"] as? String else { return }
        do {
            switch type {
            case "native_audio_ready":
                guard case let .configuring(options) = phase else { return }
                watchdog?.cancel()
                phase = .ready(options)
                pump()
            case "native_audio_ack":
                guard case let .uploading(options, file, id) = phase, payload["id"] as? String == id else { return }
                try spool.acknowledge(file)
                watchdog?.cancel()
                retries = 0
                phase = .ready(options)
                if connectionWarning {
                    connectionWarning = false
                    onEvent(["type": "native_upload_status"])
                }
                pump()
            case "native_audio_stopped":
                guard case .stopping = phase else { return }
                try spool.finish()
                finish(nil)
            case "native_audio_error":
                let message = payload["message"] as? String ?? "서버에서 녹음 전송을 확인하지 못했습니다."
                if payload["retryable"] as? Bool == true { restart(current, reason: message) }
                else { retainFailedUpload(UploadError(message)) }
            case "subtitle_stream", "subtitle", "error", "stt_fallback": onEvent(payload)
            default: break
            }
        } catch { retainFailedUpload(error) }
    }

    private func send(_ payload: [String: Any], over current: URLSessionWebSocketTask,
                      after: (() -> Void)? = nil) {
        do {
            let json = try JSONSerialization.data(withJSONObject: payload)
            sendText(String(decoding: json, as: UTF8.self), over: current, after: after)
        } catch { retainFailedUpload(error) }
    }

    private func sendText(_ text: String, over current: URLSessionWebSocketTask, after: (() -> Void)? = nil) {
        Task { [weak self] in
            guard self?.socket === current else { return }
            do {
                try await current.send(.string(text))
                if self?.socket === current { after?() }
            } catch { self?.restart(current) }
        }
    }

    private func armTimeout(_ current: URLSessionWebSocketTask, seconds: UInt64 = 30) {
        watchdog?.cancel()
        watchdog = Task { [weak self] in
            try? await Task.sleep(nanoseconds: seconds * 1_000_000_000)
            guard !Task.isCancelled else { return }
            self?.restart(current, reason: "서버 전송 확인이 지연되어 다시 연결합니다.")
        }
    }

    private func closeSocket() {
        let previous = socket
        socket = nil
        authenticatedWith = nil
        phase = .idle
        watchdog?.cancel()
        reader?.cancel()
        reconnect?.cancel()
        previous?.cancel(with: .goingAway, reason: nil)
    }

    private func restart(_ current: URLSessionWebSocketTask, reason: String? = nil) {
        guard socket === current, active else { return }
        let unauthorized = current.closeCode.rawValue == 4401 && authenticatedWith == token
        closeSocket()
        connectionWarning = true
        if unauthorized {
            needsToken = true
            status("로그인 갱신을 기다립니다. 녹음은 기기에 보관합니다.")
            return
        }
        retries = min(retries + 1, 6)
        let delay = min(1 << (retries - 1), 30)
        status(reason ?? "서버 연결을 복구하는 중입니다. 녹음은 기기에 보관합니다.")
        reconnect = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000_000)
            guard !Task.isCancelled else { return }
            self?.connect()
        }
    }

    private func retainFailedUpload(_ error: Error) {
        failure = error
        closeSocket()
        status(error.localizedDescription)
        if stopping { finish(error) }  // Otherwise keep accepting microphone data until explicit stop.
    }

    private func finish(_ error: Error?) {
        active = false
        failure = error
        closeSocket()
        session.invalidateAndCancel()
        stopDeadline?.cancel()
        spool.release()
        let waiters = stopWaiters
        stopWaiters.removeAll()
        for waiter in waiters {
            if let error { waiter.resume(throwing: error) } else { waiter.resume() }
        }
    }
}
