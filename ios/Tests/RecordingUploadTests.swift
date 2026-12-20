import Foundation

// From the repository root, on macOS or Linux:
// swiftc -swift-version 6 -parse-as-library ios/TransMeet/RecordingUpload.swift ios/Tests/RecordingUploadTests.swift -o /tmp/transmeet-upload-tests
// /tmp/transmeet-upload-tests
// The stand-ins below exercise the production state machine and filesystem without a live server.
final class URLSessionConfiguration {
    static var ephemeral: URLSessionConfiguration { URLSessionConfiguration() }
    var httpShouldSetCookies = true
}
final class URLSession: Sendable {
    init(configuration: URLSessionConfiguration) {}
    @MainActor func webSocketTask(with url: URL) -> URLSessionWebSocketTask {
        precondition(url.scheme == "wss" && url.host == "transmeet.hi-yoo.com")
        let socket = URLSessionWebSocketTask()
        URLSessionWebSocketTask.connections.append(socket)
        return socket
    }
    func invalidateAndCancel() {}
}
@MainActor final class URLSessionWebSocketTask {
    @MainActor static var connections: [URLSessionWebSocketTask] = []
    enum Message { case data(Data), string(String) }
    enum CloseCode: Int { case goingAway = 1001, unauthorized = 4401 }
    var closeCode = CloseCode.goingAway
    var sent: [[String: Any]] = []
    var inbox: [Message] = []
    var waiting: CheckedContinuation<Message, Error>?
    var closed = false
    func resume() {}
    @MainActor func cancel(with code: CloseCode, reason: Data?) {
        closeCode = code
        closed = true
        waiting?.resume(throwing: CancellationError())
        waiting = nil
    }
    @MainActor func receive() async throws -> Message {
        if closed { throw CancellationError() }
        if !inbox.isEmpty { return inbox.removeFirst() }
        return try await withCheckedThrowingContinuation { waiting = $0 }
    }
    @MainActor func send(_ message: Message) async throws {
        guard case let .string(str) = message else { fatalError() }
        let json = try JSONSerialization.jsonObject(with: Data(str.utf8)) as! [String: Any]
        sent.append(json)
    }
    @MainActor func reply(_ json: [String: Any]) {
        let bytes = try! JSONSerialization.data(withJSONObject: json)
        let message = Message.data(bytes)
        if let waiting {
            self.waiting = nil
            waiting.resume(returning: message)
        } else { inbox.append(message) }
    }
}

@main struct TestRunner {
    @MainActor static func eventually(_ condition: () -> Bool) async throws {
        for _ in 0..<350 {
            if condition() { return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        fatalError("await condition timed out")
    }

    @MainActor static func main() async throws {
        let mid = "local-test-\(UUID())"
        let owner = "local-test-\(UUID())"
        let support = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                   appropriateFor: nil, create: false)
        let testFolder = support.appendingPathComponent("TransMeetRecordingQueue")
            .appendingPathComponent("transmeet.hi-yoo.com".utf8.map { String(format: "%02x", $0) }.joined())
            .appendingPathComponent(owner.utf8.map { String(format: "%02x", $0) }.joined())
        defer { try? FileManager.default.removeItem(at: testFolder) }
        let token = "mock." + Data("{\"sub\":\"\(owner)\"}".utf8).base64EncodedString() + ".mock"
        var received: [String] = []
        let opts = ["sttProvider": "transcribe"]
        func client() throws -> RecordingUpload {
            try RecordingUpload(meetingID: mid, ownerID: owner, token: token, settings: opts) { received.append($0["type"] as! String) }
        }
        func checkPending(_ expected: Bool, _ meeting: String, _ user: String) throws {
            let actual = try RecordingUpload.hasPending(meetingID: meeting, ownerID: user)
            precondition(actual == expected)
        }
        try checkPending(false, mid, owner)
        let first = try client()
        let writer = try first.start()
        let socket = URLSessionWebSocketTask.connections.last!
        try await eventually { socket.sent.count == 2 }
        precondition(socket.sent[0]["action"] as? String == "auth")
        precondition(socket.sent[1]["action"] as? String == "startRecording" && socket.sent[1]["nativeProtocol"] as? Int == 1)
        let recordingID = socket.sent[1]["nativeRecordingId"] as? String ?? ""
        precondition(UUID(uuidString: recordingID) != nil)
        let pcm = Data([0x00, 0x00, 0xff, 0x7f])
        try await Task.detached { try writer(pcm, Date(timeIntervalSince1970: 1000.123)) }.value
        try checkPending(true, mid, owner)
        try checkPending(false, mid.uppercased(), owner)
        try checkPending(false, mid, owner.uppercased())
        try await Task.sleep(nanoseconds: 25_000_000)
        precondition(socket.sent.count == 2, "must gate native audio on capability ack")
        socket.reply(["type": "native_audio_ready"])
        try await eventually { socket.sent.count == 3 }
        let packet = socket.sent[2]
        precondition(packet["action"] as? String == "sendNativeAudio")
        let meta = packet["nativeChunk"] as! [String: String]
        precondition(meta["capturedAt"] == "1970-01-01T00:16:40.123Z" && UUID(uuidString: meta["id"]!) != nil)
        let wav = Data(base64Encoded: packet["audioData"] as! String)!
        precondition(wav.count == 48 && wav[44...] == pcm)
        let competing = try client()
        do { _ = try competing.start(); fatalError("second queue writer admitted") } catch {}
        socket.reply(["type": "native_audio_ack", "id": "different"])
        socket.reply(["type": "subtitle_stream", "phase": "done"])
        try await eventually { received.contains("subtitle_stream") }
        socket.cancel(with: .goingAway, reason: nil)
        try await eventually { URLSessionWebSocketTask.connections.count == 2 }
        let retried = URLSessionWebSocketTask.connections.last!
        try await eventually { retried.sent.count == 2 }
        precondition(retried.sent[1]["nativeRecordingId"] as? String == recordingID)
        retried.reply(["type": "native_audio_ready"])
        try await eventually { retried.sent.count == 3 }
        precondition(retried.sent[2]["nativeChunk"] as? [String: String] == meta)
        first.disconnect()
        do { try writer(pcm, Date()); fatalError("disconnected writer accepted") } catch {}
        try checkPending(true, mid, owner)
        let second = try client()
        let resumedWriter = try second.start()
        second.updateSettings(["sttProvider": "whisper"])
        try resumedWriter(pcm, Date(timeIntervalSince1970: 1100))
        let drained = URLSessionWebSocketTask.connections.last!
        try await eventually { drained.sent.count == 2 }
        precondition(drained.sent[1]["sttProvider"] as? String == "transcribe")
        precondition(drained.sent[1]["nativeRecordingId"] as? String == recordingID)
        let stop = Task { try await second.stop() }
        drained.reply(["type": "native_audio_ready"])
        try await eventually { drained.sent.count == 3 }
        precondition(drained.sent[2]["nativeChunk"] as? [String: String] == meta)
        precondition(drained.sent[2]["audioData"] as? String == packet["audioData"] as? String)
        drained.reply(["type": "native_audio_ack", "id": meta["id"]!])
        try await eventually { drained.sent.count == 4 }
        precondition(drained.sent[3]["action"] as? String == "startRecording" && drained.sent[3]["sttProvider"] as? String == "whisper")
        precondition(drained.sent[3]["nativeRecordingId"] as? String == recordingID)
        drained.reply(["type": "native_audio_ready"])
        try await eventually { drained.sent.count == 5 }
        let nextChunk = drained.sent[4]["nativeChunk"] as! [String: String]
        precondition(nextChunk["id"] != meta["id"])
        drained.reply(["type": "native_audio_ack", "id": nextChunk["id"]!])
        try await eventually { drained.sent.count == 6 }
        precondition(drained.sent[5]["nativeDrain"] as? Bool == true && drained.sent[5]["action"] as? String == "stopRecording")
        try checkPending(true, mid, owner)
        // A relaunched app may only have the session marker after the last audio ACK.
        second.disconnect()
        do { try await stop.value; fatalError("drain completed without server confirmation") } catch {}
        let outstandingDrain = try client()
        _ = try outstandingDrain.start()
        let markerSocket = URLSessionWebSocketTask.connections.last!
        try await eventually { markerSocket.sent.count == 2 }
        precondition(markerSocket.sent[1]["nativeRecordingId"] as? String == recordingID)
        let markerStop = Task { try await outstandingDrain.stop() }
        markerSocket.reply(["type": "native_audio_ready"])
        try await eventually { markerSocket.sent.count == 3 }
        precondition(markerSocket.sent[2]["action"] as? String == "stopRecording")
        markerSocket.reply(["type": "native_audio_stopped"])
        try await markerStop.value
        try checkPending(false, mid, owner)
        // A nonretryable server rejection must preserve later samples without a retry loop.
        let rejected = try client()
        let retainedWriter = try rejected.start()
        let rejectedSocket = URLSessionWebSocketTask.connections.last!
        try await eventually { rejectedSocket.sent.count == 2 }
        let nextRecordingID = rejectedSocket.sent[1]["nativeRecordingId"] as? String ?? ""
        precondition(UUID(uuidString: nextRecordingID) != nil && nextRecordingID != recordingID)
        rejectedSocket.reply(["type": "native_audio_error", "message": "terminal", "retryable": false])
        try await eventually { rejectedSocket.closed }
        try retainedWriter(pcm, Date(timeIntervalSince1970: 1300))
        do { try await rejected.stop(); fatalError("terminal failure suppressed") } catch {}
        try checkPending(true, mid, owner)

        // Reopening can drain the retained chunk. A 4401 for an old token may arrive
        // either before or after the replacement token is handed to the transport.
        let refreshed = try client()
        _ = try refreshed.start()
        let expired = URLSessionWebSocketTask.connections.last!
        try await eventually { expired.sent.count == 2 }
        precondition(expired.sent[1]["nativeRecordingId"] as? String == nextRecordingID)
        let previousEvents = received.count
        expired.cancel(with: .unauthorized, reason: nil)
        try await eventually { received.count > previousEvents && received.last == "native_upload_status" }
        let updatedToken = token + "2"
        refreshed.updateToken(updatedToken)
        try await eventually { URLSessionWebSocketTask.connections.last !== expired }
        let renewed = URLSessionWebSocketTask.connections.last!
        try await eventually { renewed.sent.count == 2 }
        precondition(renewed.sent[0]["token"] as? String == updatedToken)
        let latestToken = token + "3"
        refreshed.updateToken(latestToken)
        try await eventually { renewed.sent.count == 3 }
        precondition(renewed.sent[2]["action"] as? String == "refreshAuth")
        renewed.cancel(with: .unauthorized, reason: nil)
        try await eventually { URLSessionWebSocketTask.connections.last !== renewed }
        let finalSocket = URLSessionWebSocketTask.connections.last!
        try await eventually { finalSocket.sent.count == 2 }
        precondition(finalSocket.sent[0]["token"] as? String == latestToken)
        let finalStop = Task { try await refreshed.stop() }
        finalSocket.reply(["type": "native_audio_ready"])
        try await eventually { finalSocket.sent.count == 3 }
        let finalChunk = finalSocket.sent[2]["nativeChunk"] as! [String: String]
        precondition(finalChunk["capturedAt"] == "1970-01-01T00:21:40.000Z")
        finalSocket.reply(["type": "native_audio_ack", "id": finalChunk["id"]!])
        try await eventually { finalSocket.sent.count == 4 }
        finalSocket.reply(["type": "native_audio_stopped"])
        try await finalStop.value
        try checkPending(false, mid, owner)
        print("Passed native recording queue, transport, authentication recovery, and final drain checks.")
    }
}
