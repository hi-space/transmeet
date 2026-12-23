/**
 * 서버가 받았다고 확인하지 않은 녹음 조각을 들고 있는 보관함.
 *
 * send() 가 성공해도 서버가 받았다는 뜻은 아니다 — Wi-Fi 가 조용히 끊기면 죽은 소켓에 계속 쓰게 된다.
 * 그래서 보낸 조각도 pong 의 순번으로 확인될 때까지 들고 있다가, 연결을 잃으면 다시 보낸다.
 * 이미 받은 조각이 섞여도 서버가 순번으로 거른다 (backend/app/recovery.py).
 */
export interface AudioChunk {
  seq: number
  meetingId: string
  audio: string // base64 WAV
  capturedAt: number // 조각이 시작된 시각 (epoch ms, 이 기기의 시계)
  settings: { sourceLang?: string; translationTarget?: string; modelId?: string }
}

const WAV_HEADER_BYTES = 44
const BYTES_PER_MS = 32 // 16 kHz mono 16-bit
export const MAX_HELD_MS = 30 * 60 * 1000

export function chunkDurationMs(audio: string): number {
  return Math.max(0, ((audio.length * 3) / 4 - WAV_HEADER_BYTES) / BYTES_PER_MS)
}

export class AudioBacklog {
  readonly streamId: string
  private nextSeq = 0
  private unconfirmed: AudioChunk[] = []
  private held: AudioChunk[] = []
  private inFlight = new Set<number>()
  /** 보관 상한을 넘겨 버린 적이 있다 */
  overflowed = false

  constructor(streamId: string) {
    this.streamId = streamId
  }

  create(
    meetingId: string,
    audio: string,
    settings: AudioChunk['settings'],
    now: number
  ): AudioChunk {
    return {
      seq: this.nextSeq++,
      meetingId,
      audio,
      capturedAt: now - chunkDurationMs(audio),
      settings,
    }
  }

  sent(chunk: AudioChunk): void {
    this.unconfirmed.push(chunk)
  }

  hold(chunk: AudioChunk): void {
    if (this.heldMs + chunkDurationMs(chunk.audio) > MAX_HELD_MS) {
      this.overflowed = true
      return
    }
    this.held.push(chunk)
  }

  /** 서버가 이 순번까지 처리했다 */
  confirm(seq: number): void {
    this.unconfirmed = this.unconfirmed.filter((chunk) => chunk.seq > seq)
  }

  /** 연결을 잃었다 — 확인받지 못한 조각을 다시 보낼 목록으로 옮긴다 */
  connectionLost(): void {
    this.held = [...this.unconfirmed, ...this.held].sort((a, b) => a.seq - b.seq)
    this.unconfirmed = []
    this.inFlight.clear()
  }

  /** 아직 보내지 않은 조각을 최대 limit 개 꺼낸다. ack 를 받을 때까지는 보관함에 남는다. */
  take(limit: number): AudioChunk[] {
    const chunks = this.held.filter((chunk) => !this.inFlight.has(chunk.seq)).slice(0, limit)
    chunks.forEach((chunk) => this.inFlight.add(chunk.seq))
    return chunks
  }

  /** 다시 보낸 조각을 서버가 받았다. 그 회의의 마지막 조각이었으면 회의 ID 를 돌려준다. */
  ack(seq: number): string | null {
    const chunk = this.held.find((item) => item.seq === seq)
    if (!chunk) return null
    this.held = this.held.filter((item) => item.seq !== seq)
    this.inFlight.delete(seq)
    return this.held.some((item) => item.meetingId === chunk.meetingId) ? null : chunk.meetingId
  }

  /** 서버가 지금은 받을 수 없다고 했다 — 다음 take 에서 다시 꺼낸다 */
  release(seq: number): void {
    this.inFlight.delete(seq)
  }

  get heldMs(): number {
    return this.held.reduce((total, chunk) => total + chunkDurationMs(chunk.audio), 0)
  }

  meetingIds(): string[] {
    return Array.from(new Set(this.held.map((chunk) => chunk.meetingId)))
  }
}
