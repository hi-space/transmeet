"""연결이 끊긴 동안 브라우저가 보관한 녹음을 이어 붙이는 규칙 (AWS·WebSocket 과 무관한 부분).

브라우저는 녹음 조각마다 순번을 붙이고, 서버가 받았다고 확인하지 못한 조각을 재연결 뒤 `recoverAudio` 로
다시 보낸다. 끊기기 직전에 이미 받은 조각이 섞여 올 수 있어 순번으로 거르고, 남은 조각을 시간이 이어지는
구간으로 묶는다. 구간은 실시간 엔진이 아니라 파일 가져오기와 같은 배치 받아쓰기로 처리한다 — 밀린 오디오를
한꺼번에 넣으면 실시간 스트림이 따라오지 못하고 끊긴다.
"""
import asyncio
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional, Tuple

BYTES_PER_SEC = 32_000  # 16 kHz mono s16le
# 브라우저가 보관하는 상한(30분)과 같다. 넘치면 받지 않는다.
MAX_BYTES = 30 * 60 * BYTES_PER_SEC
# 모든 사용자를 합친 상한. 태스크 메모리를 지킨다.
MAX_TOTAL_BYTES = 2 * MAX_BYTES
# 한 번의 복구에서 받아쓸 구간 수. 실제 끊김은 몇 구간이고, 넘는 구간은 녹음 파일에만 남긴다.
MAX_RUNS = 20
MIN_CHUNK_BYTES = 3200  # 0.1초
# 조각이 계속 와도 이 시간이 지나면 모은 만큼 처리한다
MAX_LIFETIME_SECS = 3600.0
# 마지막 조각 뒤 이만큼 소식이 없으면(탭을 닫음, 다시 끊김) 받은 만큼만 처리한다.
IDLE_SECS = 60.0
# 순번이 이어져도 이만큼 시간이 비면 다른 구간이다 (녹음을 멈췄다 다시 시작한 경우)
MAX_HOLE = timedelta(seconds=2)
MAX_AGE_MS = 6 * 3600 * 1000
MAX_STREAMS = 200

_STREAM_ID = re.compile(r"^[0-9a-fA-F-]{8,64}$")


@dataclass
class Recovery:
    user_id: str
    meeting_id: str
    source_lang: str = "auto"
    translation_target: str = "auto"
    model_id: str = ""
    chunks: Dict[int, Tuple[datetime, bytes]] = field(default_factory=dict)
    size: int = 0
    created: float = 0.0  # event-loop 시각
    # 브라우저 시계 → 서버 시계 보정. 첫 조각에서 정하고 끝까지 같은 값을 쓴다.
    clock_offset: Optional[timedelta] = None
    idle_task: Optional[asyncio.Task] = None

    def add(self, seq: int, captured_ms: float, sent_ms: float, pcm: bytes, now: datetime) -> None:
        if self.clock_offset is None:
            self.clock_offset = now - _from_ms(sent_ms)
        self.chunks[seq] = (_from_ms(captured_ms) + self.clock_offset, pcm)
        self.size += charge(pcm)


def _from_ms(value: float) -> datetime:
    return datetime.fromtimestamp(value / 1000, tz=timezone.utc)


class HeldBytes:
    """메모리에 있는 복구 오디오의 양. 모으는 중뿐 아니라 S3 에 올릴 때까지 센다."""

    def __init__(self) -> None:
        self._by_user: Dict[str, int] = {}

    def add(self, user_id: str, size: int) -> None:
        self._by_user[user_id] = self._by_user.get(user_id, 0) + size

    def release(self, user_id: str, size: int) -> None:
        left = self._by_user.get(user_id, 0) - size
        if left > 0:
            self._by_user[user_id] = left
        else:
            self._by_user.pop(user_id, None)

    def user_full(self, user_id: str, extra: int) -> bool:
        return self._by_user.get(user_id, 0) + extra > MAX_BYTES

    def server_full(self, extra: int) -> bool:
        return sum(self._by_user.values()) + extra > MAX_TOTAL_BYTES


def charge(pcm: bytes) -> int:
    """상한에 셈하는 크기. 아주 짧은 조각을 많이 보내 개수를 늘리지 못하게 최소값을 둔다."""
    return max(len(pcm), MIN_CHUNK_BYTES)


def audio_ref(data: dict) -> Optional[Tuple[str, int]]:
    """메시지의 (녹음 ID, 순번). 순번을 보내지 않는 예전 화면이면 None."""
    stream, seq = data.get("audioStream"), data.get("audioSeq")
    if not isinstance(stream, str) or not _STREAM_ID.fullmatch(stream):
        return None
    if type(seq) is not int or seq < 0:
        return None
    return stream, seq


def capture_times(data: dict) -> Tuple[float, float]:
    """(녹음 시각, 보낸 시각) — 둘 다 브라우저 시계의 epoch ms."""
    captured, sent = data.get("capturedAt"), data.get("sentAt")
    if type(captured) not in (int, float) or type(sent) not in (int, float):
        raise ValueError("녹음 시각이 없습니다.")
    if not 0 <= sent - captured <= MAX_AGE_MS or not 0 < captured < 4e12:
        raise ValueError("녹음 시각이 올바르지 않습니다.")
    return captured, sent


def split_runs(chunks: Dict[int, Tuple[datetime, bytes]]) -> List[Tuple[datetime, bytes]]:
    """순번과 시간이 이어지는 조각끼리 묶어 [(시작 시각, PCM)] 으로 돌려준다."""
    runs: List[Tuple[datetime, bytearray]] = []
    previous: Optional[int] = None
    end: Optional[datetime] = None
    for seq in sorted(chunks):
        started, pcm = chunks[seq]
        if previous is None or seq != previous + 1 or started - end > MAX_HOLE:
            runs.append((started, bytearray()))
        runs[-1][1].extend(pcm)
        previous = seq
        end = started + timedelta(seconds=len(pcm) / BYTES_PER_SEC)
    return [(started, bytes(pcm)) for started, pcm in runs]


class ReceivedAudio:
    """실시간으로 받은 조각 순번. 연결이 아니라 프로세스에 둬야 재연결 뒤에도 중복을 거른다."""

    def __init__(self) -> None:
        self._streams: Dict[Tuple[str, str], set] = {}

    def add(self, user_id: str, stream: str, seq: int) -> None:
        key = (user_id, stream)
        seen = self._streams.pop(key, None) or set()
        seen.add(seq)
        self._streams[key] = seen  # 최근에 쓴 것이 뒤로 간다
        while len(self._streams) > MAX_STREAMS:
            self._streams.pop(next(iter(self._streams)))

    def __contains__(self, item: Tuple[str, str, int]) -> bool:
        user_id, stream, seq = item
        return seq in self._streams.get((user_id, stream), ())
