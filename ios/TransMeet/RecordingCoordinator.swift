import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// Owned by the application, independent of WKWebView and its rendering process.
@MainActor
final class RecordingCoordinator {
    private let recorder = MeetingRecorder()
    private var file: RecordingFile?
    private var upload: RecordingUpload?
    private var owner: String?
    private(set) var meeting: String?
    private var phase = "idle"
    private var message: String?
    private var busy = false
    private let verifySession: (String) async throws -> Void
    private var verifiedToken: String?
    private var verifying: (token: String, task: Task<Void, Error>)?
    var send: (([String: Any]) -> Void)?
    var showFiles: ((URL, URL?) throws -> Void)?
    var hasOwner: Bool { owner != nil }
    var capturing: Bool { ["recording", "interrupted"].contains(phase) }
    private var protectedMeetings: [String] {
        guard let owner else { return [] }
        return UserDefaults.standard.stringArray(forKey: recoveryKey(owner)) ?? []
    }
    var snapshot: [String: Any] {
        var value: [String: Any] = ["phase": phase, "meetingId": meeting as Any? ?? NSNull(),
                                    "protectedMeetingIds": protectedMeetings]
        if let message { value["message"] = message }
        return value
    }

    init(verifySession: @escaping (String) async throws -> Void = RecordingCoordinator.checkAccount) {
        self.verifySession = verifySession
        recorder.onStateChange = { [weak self] running, reason in
            guard let self, self.file != nil, self.phase != "uploading" else { return }
            if running { self.update("recording") }
            else if let reason { self.update("interrupted", reason) }
        }
    }

    // A locally decoded JWT alone cannot authorize access to recordings retained after logout.
    nonisolated static func checkAccount(_ token: String) async throws {
        guard let base = Bundle.main.object(forInfoDictionaryKey: "TransMeetAPIBase") as? String,
              let url = URL(string: base), url.scheme == "https", url.host != nil else {
            throw AppRecordingError("앱의 로그인 서버 설정을 확인해 주세요.")
        }
        var request = URLRequest(url: url.appendingPathComponent("me/summary-templates"),
                                 cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.setValue(token, forHTTPHeaderField: "Authorization")
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let body = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              body["templates"] is [Any] else { throw AppRecordingError("녹음 계정을 확인할 수 없습니다.") }
    }
    private func verify(_ token: String) async throws {
        guard verifiedToken != token else { return }
        if verifying?.token != token {
            verifying?.task.cancel()
            verifying = (token, Task { try await verifySession(token) })
        }
        guard let check = verifying else { throw CancellationError() }
        do { try await check.task.value }
        catch {
            if verifying?.token == token { verifying = nil }
            throw error
        }
        if verifiedToken == token { return }
        guard verifying?.token == token else { throw CancellationError() }
        verifiedToken = token
        verifying = nil
    }

    private func update(_ value: String, _ reason: String? = nil) {
        phase = value; message = reason
        send?(["state": snapshot])
    }
    private func recoveryKey(_ id: String) -> String { "transmeet.recording.meetings.\(recordingServerHost).\(id)" }
    private func remember(_ id: String, for owner: String) {
        UserDefaults.standard.set(protectedMeetings.filter { $0 != id } + [id], forKey: recoveryKey(owner))
    }
    private func clearSession() {
        upload?.disconnect(); upload = nil
        if let owner, let meeting {
            UserDefaults.standard.set(protectedMeetings.filter { $0 != meeting }, forKey: recoveryKey(owner))
        }
        meeting = nil; update("idle")
    }
    private func closeCapture() throws {
        defer { file = nil }
        do { try recorder.stop() }
        catch { try? file?.close(); throw error }
        try file?.close()
    }

    // The trusted main document supplies its Cognito session. The server validates
    // the signature and meeting ownership. The subject also namespaces files locally.
    private func bind(_ token: String) throws -> String {
        let fields = token.components(separatedBy: ".")
        guard fields.count == 3 else { throw AppRecordingError("로그인이 필요합니다.") }
        var payload = fields[1].replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        guard let bytes = Data(base64Encoded: payload), let claims = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
              claims["token_use"] as? String == "id", let subject = claims["sub"] as? String,
              let exp = claims["exp"] as? NSNumber, exp.doubleValue > Date().timeIntervalSince1970 else {
            throw AppRecordingError("로그인 시간이 만료되었습니다. 다시 로그인해 주세요.")
        }
        if owner != subject {
            guard !busy else { throw AppRecordingError("이전 계정의 녹음을 정리하고 있습니다.") }
            try signOut()
            owner = subject
            let unfinished = try protectedMeetings.filter { try RecordingUpload.hasPending(meetingID: $0, ownerID: subject) }
            UserDefaults.standard.set(unfinished, forKey: recoveryKey(subject))
            if let last = unfinished.last {
                meeting = last; update("pending", "아이폰에 전송할 녹음이 남아 있습니다.")
            }
        }
        upload?.updateToken(token)
        return subject
    }
    private func signOut() throws {
        defer { upload?.disconnect(); upload = nil; meeting = nil; owner = nil; update("idle") }
        try closeCapture()
    }

    func handle(_ body: [String: Any]) async throws -> [String: Any] {
        guard let action = body["action"] as? String else { throw AppRecordingError("지원하지 않는 녹음 요청입니다.") }
        if action == "logout" {
            guard !busy else { throw AppRecordingError("녹음 처리가 끝난 뒤 로그아웃해 주세요.") }
            verifying?.task.cancel(); verifying = nil; verifiedToken = nil
            try signOut(); return snapshot
        }
        let token = body["token"] as? String ?? ""
        let subject: String
        if action == "stop", let boundOwner = owner {
            subject = boundOwner
        } else {
            guard !token.isEmpty else { throw AppRecordingError("로그인이 필요합니다.") }
            try await verify(token)
            subject = try bind(token)
        }
        if action == "status" { return snapshot }
        guard let id = body["meetingId"] as? String else { throw AppRecordingError("회의를 선택해 주세요.") }
        _ = try RecordingFile.directory(owner: subject, meeting: id)
        if action == "select" {
            if !busy && (phase == "idle" || phase == "pending") && meeting != id {
                if try RecordingUpload.hasPending(meetingID: id, ownerID: subject) {
                    meeting = id; update("pending", "이 회의에 전송할 녹음이 있습니다.")
                } else {
                    meeting = nil; update("idle")
                }
            }
            return snapshot
        }
        guard meeting == nil || meeting == id else { throw AppRecordingError("다른 회의의 녹음이 진행 중입니다.") }
        let settings = body["settings"] as? [String: Any] ?? [:]
        if action == "settings" { upload?.updateSettings(settings); return snapshot }
        guard !busy else { throw AppRecordingError("녹음 요청을 처리하고 있습니다.") }
        busy = true; defer { busy = false }
        switch action {
        case "start":
            guard phase == "idle" else { throw AppRecordingError("기존 녹음을 먼저 마쳐 주세요.") }
            meeting = id; update("starting")
            do {
                guard await recorder.microphonePermission() else {
                    throw AppRecordingError("iOS 설정에서 TransMeet의 마이크 접근을 켜 주세요.")
                }
                let archive = try RecordingFile(owner: subject, meeting: id)
                file = archive
                remember(id, for: subject)
                let writer = try makeUpload(id, subject, token, settings).start()
                let ms = min(10_000, max(160, settings["chunkMs"] as? Int ?? 1000))
                try await recorder.start(chunkFrames: ms * 16) { data, date in
                    try archive.append(data)
                    try writer(data, date)
                }
            } catch {
                try? closeCapture()
                // Preserve earlier data even when a later start fails.
                upload?.disconnect(); upload = nil
                if (try? RecordingUpload.hasPending(meetingID: id, ownerID: subject)) == true {
                    update("pending", error.localizedDescription)
                } else { clearSession() }
                throw error
            }
        case "stop", "retry":
            guard meeting == id else { throw AppRecordingError("이 회의에 진행 중인 녹음이 없습니다.") }
            update("uploading", "녹음 파일을 저장하고 전송하는 중입니다.")
            do {
                try closeCapture()
                if upload == nil { _ = try makeUpload(id, subject, token, settings).start() }
                try await upload?.stop()
                clearSession()
            } catch {
                upload?.disconnect(); upload = nil
                update("pending", "기기 녹음 파일을 확인한 뒤 전송을 재시도해 주세요. \(error.localizedDescription)")
                throw error
            }
        default: throw AppRecordingError("지원하지 않는 녹음 요청입니다.")
        }
        return snapshot
    }
    private func makeUpload(_ id: String, _ subject: String, _ token: String, _ settings: [String: Any]) throws -> RecordingUpload {
        let transport = try RecordingUpload(meetingID: id, ownerID: subject, token: token, settings: settings) { [weak self] event in
            guard let self, self.meeting == id, self.owner == subject else { return }
            if event["type"] as? String == "native_upload_status" {
                if ["recording", "uploading"].contains(self.phase) { self.update(self.phase, event["message"] as? String) }
            } else { self.send?(["meetingId": id, "event": event]) }
        }
        upload = transport; return transport
    }

    func openLibrary() throws {
        guard let owner else { throw AppRecordingError("녹음 계정으로 로그인해 주세요.") }
        let folder = try RecordingFile.directory(owner: owner, meeting: "library").deletingLastPathComponent()
        try showFiles?(folder, file?.url)
    }
}
