// Compile alongside RecordingCoordinator.swift and RecordingFile.swift, outside the app target.
import Foundation

let recordingServerHost = "coordinator-test.invalid"

@MainActor final class MeetingRecorder {
    static var capturing = false
    var onStateChange: ((Bool, String?) -> Void)?
    func microphonePermission() async -> Bool { true }
    func start(chunkFrames: Int, onPCM: @escaping @Sendable (Data, Date) throws -> Void) async throws {
        Self.capturing = true
        try onPCM(Data([1, 0, 2, 0]), Date())
        onStateChange?(true, nil)
    }
    func stop() throws { Self.capturing = false; onStateChange?(false, nil) }
}

@MainActor final class RecordingUpload {
    static var pending = Set<String>()
    static var online = false
    private let id: String
    init(meetingID: String, ownerID: String, token: String, settings: [String:Any], onEvent: @escaping ([String:Any]) -> Void) throws { id = ownerID + meetingID }
    static func hasPending(meetingID: String, ownerID: String) throws -> Bool { pending.contains(ownerID + meetingID) }
    func start() throws -> @Sendable (Data, Date) throws -> Void { Self.pending.insert(id); return { _, _ in } }
    func stop() async throws {
        precondition(!MeetingRecorder.capturing, "Stop must release the microphone before waiting for the network")
        guard Self.online else { throw AppRecordingError("offline") }; Self.pending.remove(id)
    }
    func updateToken(_ token: String) {}
    func updateSettings(_ settings: [String: Any]) {}
    func disconnect() {}
}

@main struct CoordinatorTests {
    @MainActor static func main() async throws {
        let owner = UUID().uuidString
        let payload: [String:Any] = ["sub":owner, "token_use":"id", "exp":Date().timeIntervalSince1970 + 600]
        let token = "fixture." + (try JSONSerialization.data(withJSONObject: payload)).base64EncodedString() + ".test"
        let folder = try RecordingFile.directory(owner: owner, meeting: "a").deletingLastPathComponent()
        defer { try? FileManager.default.removeItem(at: folder); UserDefaults.standard.removeObject(forKey: "transmeet.recording.meetings.\(recordingServerHost).\(owner)") }
        let app = RecordingCoordinator(verifySession: { _ in })
        for id in ["a", "b"] {
            _ = try await app.handle(["action":"select", "meetingId":id, "token":token])
            _ = try await app.handle(["action":"start", "meetingId":id, "token":token])
            do { _ = try await app.handle(["action":"stop", "meetingId":id]); fatalError("Expected offline stop") }
            catch { precondition(app.snapshot["phase"] as? String == "pending") }
        }
        _ = try await app.handle(["action":"logout"])
        let denied = RecordingCoordinator(verifySession: { _ in throw AppRecordingError("unauthorized") })
        do { _ = try await denied.handle(["action":"status", "token":token]); fatalError("Unverified token opened local recordings") }
        catch { precondition(!denied.hasOwner) }
        let relaunched = RecordingCoordinator(verifySession: { _ in })
        let restored = try await relaunched.handle(["action":"status", "token":token])
        precondition(restored["meetingId"] as? String == "b")
        precondition(restored["protectedMeetingIds"] as? [String] == ["a", "b"])
        RecordingUpload.online = true
        for id in ["b", "a"] {
            _ = try await relaunched.handle(["action":"select", "meetingId":id, "token":token])
            _ = try await relaunched.handle(["action":"retry", "meetingId":id, "token":token])
        }
        precondition(RecordingUpload.pending.isEmpty)
        var wavCount = 0
        relaunched.showFiles = { folder, _ in
            let all = FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil)?.allObjects as? [URL] ?? []
            wavCount = all.filter { $0.pathExtension == "wav" }.count
        }
        try relaunched.openLibrary(); precondition(wavCount == 2)
        print("Offline native stop, multi-meeting recovery, logout, retry and archived WAV access passed.")
    }
}
