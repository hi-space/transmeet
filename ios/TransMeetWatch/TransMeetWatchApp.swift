import SwiftUI

@main
struct TransMeetWatchApp: App {
    @StateObject private var recorder = WatchRecorder()
    var body: some Scene {
        WindowGroup { RecordView(recorder: recorder, outbox: recorder.outbox) }
    }
}

struct RecordView: View {
    @ObservedObject var recorder: WatchRecorder
    @ObservedObject var outbox: WatchOutbox
    @Environment(\.scenePhase) private var phase

    var body: some View {
        ScrollView {
            VStack(spacing: 10) {
                Button(action: recorder.toggle) {
                    Image(systemName: recorder.startedAt == nil ? "mic.fill" : "stop.fill")
                        .font(.system(size: 34))
                        .frame(width: 88, height: 88)
                        .background(Circle().fill(.red))
                        .foregroundStyle(.white)
                }
                .buttonStyle(.plain)
                .disabled(recorder.starting)
                .accessibilityLabel(recorder.startedAt == nil ? "녹음 시작" : "녹음 끝내기")
                if let start = recorder.startedAt {
                    Text(start, style: .timer).font(.title3.monospacedDigit()).multilineTextAlignment(.center)
                    Text(outbox.phoneIsSaving ? "아이폰에도 저장되는 중" : "워치에 저장하는 중")
                        .font(.footnote).foregroundStyle(.secondary)
                } else {
                    Text("눌러서 녹음").font(.headline)
                }
                if let message = recorder.message {
                    Text(message).font(.footnote).foregroundStyle(.orange).multilineTextAlignment(.center)
                }
                if outbox.waiting > 0 {
                    Text("아이폰으로 보낼 녹음 \(outbox.waiting)개").font(.footnote).foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity)
        }
        .onChange(of: phase) { _, new in if new == .active { outbox.sync() } }
    }
}
