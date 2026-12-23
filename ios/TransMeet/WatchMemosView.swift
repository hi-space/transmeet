import AVFoundation
import SwiftUI

struct WatchMemosView: View {
    @ObservedObject var library: WatchMemoLibrary
    let canPlay: () -> Bool
    let close: () -> Void

    var body: some View {
        NavigationStack {
            List {
                if !OnDeviceTranscriber.isSupported {
                    Text("기기 내 받아쓰기는 iOS 26 이상을 설치한 지원 아이폰에서 사용할 수 있습니다. 녹음은 그대로 저장되고 들을 수 있습니다.")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                ForEach(library.memos) { memo in
                    NavigationLink(value: memo.id) { row(memo) }
                }
                .onDelete { offsets in
                    let removed = offsets.map { library.memos[$0] }
                    for memo in removed { library.delete(memo) }
                }
            }
            .overlay {
                if library.memos.isEmpty {
                    Text("애플워치의 TransMeet에서 녹음하면\n여기에 글로 정리됩니다.")
                        .multilineTextAlignment(.center).foregroundStyle(.secondary)
                }
            }
            .navigationTitle("워치 기록")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: String.self) { id in
                WatchMemoDetail(library: library, id: id, canPlay: canPlay)
            }
            .toolbar {
                ToolbarItem(placement: .navigationBarLeading) {
                    Picker("받아쓰기 언어", selection: $library.language) {
                        ForEach(WatchMemoLibrary.languages, id: \.0) { Text($0.1).tag($0.0) }
                    }
                }
                ToolbarItem(placement: .navigationBarTrailing) { Button("완료", action: close) }
            }
            .alert("워치 기록", isPresented: Binding(get: { library.notice != nil }, set: { if !$0 { library.notice = nil } })) {
                Button("확인") { library.notice = nil }
            } message: { Text(library.notice ?? "") }
        }
    }

    private func row(_ memo: WatchMemo) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(memo.name.startedAt.formatted(date: .abbreviated, time: .shortened)).font(.headline)
            Text(memo.preview(transcribing: library.transcribing == memo.id))
                .font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
        }
    }
}

private extension WatchMemo {
    func preview(transcribing: Bool) -> String {
        if transcribing { return "받아쓰는 중…" }
        let partial = complete ? "" : "녹음 일부만 받았습니다.\n\n"
        if let text = transcript?.text { return partial + (text.isEmpty ? "인식된 말이 없습니다." : text) }
        if let error = transcript?.error { return "받아쓰지 못했습니다. \(error)" }
        return complete ? "받아쓰기 대기 중" : "워치에서 받는 중 · 여기까지 저장됨"
    }
}

private struct WatchMemoDetail: View {
    @ObservedObject var library: WatchMemoLibrary
    let id: String
    let canPlay: () -> Bool
    @StateObject private var player = MemoPlayer()

    var body: some View {
        if let memo = library.memos.first(where: { $0.id == id }) {
            ScrollView {
                Text(memo.preview(transcribing: library.transcribing == id))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading).padding()
            }
            .navigationTitle(memo.name.startedAt.formatted(date: .abbreviated, time: .shortened))
            .toolbar {
                ToolbarItemGroup(placement: .bottomBar) {
                    Button { player.toggle(memo.audio, allowed: canPlay()) } label: {
                        Label(player.playing ? "정지" : "듣기", systemImage: player.playing ? "stop.fill" : "play.fill")
                    }
                    Spacer()
                    Button { library.transcribeNow(memo) } label: { Label(memo.transcript == nil ? "지금 받아쓰기" : "다시 받아쓰기", systemImage: "arrow.clockwise") }
                        .disabled(library.transcribing == id || !OnDeviceTranscriber.isSupported)
                    Spacer()
                    Menu {
                        if let text = memo.transcript?.text, !text.isEmpty { ShareLink("글 공유", item: text) }
                        ShareLink("녹음 공유", item: memo.audio)
                    } label: { Label("공유", systemImage: "square.and.arrow.up") }
                }
            }
            .alert("재생할 수 없습니다", isPresented: Binding(get: { player.error != nil }, set: { if !$0 { player.error = nil } })) {
                Button("확인") { player.error = nil }
            } message: { Text(player.error ?? "") }
            .onDisappear { player.stop() }
        }
    }
}

@MainActor
private final class MemoPlayer: NSObject, ObservableObject, AVAudioPlayerDelegate {
    @Published private(set) var playing = false
    @Published var error: String?
    private var player: AVAudioPlayer?

    func toggle(_ url: URL, allowed: Bool) {
        if playing { stop(); return }
        // Changing the audio session would cut off a meeting being recorded on the iPhone.
        guard allowed else { error = "아이폰에서 진행 중인 회의 녹음을 먼저 일시정지해 주세요."; return }
        do {
            try AVAudioSession.sharedInstance().setCategory(.playback)
            try AVAudioSession.sharedInstance().setActive(true)
            let player = try AVAudioPlayer(contentsOf: url)
            player.delegate = self
            guard player.play() else { throw AppRecordingError("녹음을 재생하지 못했습니다.") }
            self.player = player
            playing = true
        } catch { self.error = error.localizedDescription }
    }

    func stop() {
        guard playing else { return }
        player?.stop(); player = nil; playing = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in self.stop() }
    }
}
