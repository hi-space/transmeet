"""미팅 종료 메일 (SES v2).

SES 가 샌드박스라 수신 주소도 SES 에 인증돼 있어야 한다. 인증 요청은 REST(infra/lambda/email)가 하고,
여기서는 보내기 전에 인증 여부만 확인한다.
"""
import html
import logging
import re
from datetime import datetime, timedelta, timezone
from typing import List, Optional
from urllib.parse import urlsplit

from botocore.exceptions import ClientError

from .aws_clients import sesv2_client
from .config import config

logger = logging.getLogger(__name__)

# 메일 속 서명 URL 에 요청하는 유효 시간. 태스크 역할 임시 자격 증명으로 서명하므로 그 자격 증명이 먼저
# 만료되면 URL 도 같이 죽는다(남은 수명은 수 분~수 시간). 그래서 메일에 시간을 약속하지 않고 미팅 화면을 안내한다.
EMAIL_AUDIO_URL_EXPIRES = 6 * 3600
SUMMARY_FAILED_TEXT = "요약을 만들지 못했습니다. 미팅 화면에서 다시 시도해 주세요."

# python:3.13-slim 에는 tzdata 가 없어 zoneinfo 대신 고정 오프셋을 쓴다 (한국은 서머타임이 없다)
KST = timezone(timedelta(hours=9), "KST")


def _format_started(started_at: str) -> str:
    try:
        dt = datetime.fromisoformat(started_at.replace("Z", "+00:00"))
    except ValueError:
        return ""
    return dt.astimezone(KST).strftime("%Y-%m-%d %H:%M KST")


def _inline(text: str) -> str:
    """이스케이프한 한 줄에 **굵게** 와 <br> 만 살린다."""
    escaped = re.sub(r"&lt;br\s*/?&gt;", "<br/>", html.escape(text), flags=re.I)
    return re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", escaped)


def _cell_html(text: str) -> str:
    """표 칸의 `<br>- 항목` 을 목록으로 바꾼다. 웹의 src/lib/remarkLineBreaks.ts 와 같은 규칙."""
    lines = [line.strip() for line in re.split(r"<br\s*/?>", text, flags=re.I)]
    # 굵게가 줄을 넘어가면 줄로 자를 수 없으니 줄바꿈만 살린다.
    if len(lines) == 1 or any(line.count("**") % 2 for line in lines):
        return _inline(text)
    out: List[str] = []
    in_list = False
    for line in filter(None, lines):
        bullet = re.match(r"[-•*]\s+(.*)", line)
        if bullet:
            if not in_list:
                out.append('<ul style="margin:4px 0;padding-left:18px">')
            out.append(f"<li>{_inline(bullet.group(1))}</li>")
        else:
            if in_list:
                out.append("</ul>")
            elif out:
                out.append("<br/>")
            out.append(_inline(line))
        in_list = bool(bullet)
    if in_list:
        out.append("</ul>")
    return "".join(out)


def _table_cells(raw: str) -> tuple[List[str], bool]:
    """Split table cells without treating escaped pipes as column boundaries."""
    line = raw.strip()
    cells, current, separators = [], [], []
    index = 0
    while index < len(line):
        char = line[index]
        if char == "\\" and index + 1 < len(line) and line[index + 1] in ("|", "\\"):
            current.append(line[index + 1])
            index += 2
            continue
        if char == "|":
            cells.append("".join(current).strip())
            current = []
            separators.append(index)
        else:
            current.append(char)
        index += 1
    cells.append("".join(current).strip())
    if separators and separators[0] == 0:
        cells.pop(0)
    if separators and separators[-1] == len(line) - 1:
        cells.pop()
    return cells, bool(separators)


def _table_at(lines: List[str], start: int) -> Optional[tuple[str, int]]:
    if start + 1 >= len(lines):
        return None
    headers, header_pipe = _table_cells(lines[start])
    delimiters, delimiter_pipe = _table_cells(lines[start + 1])
    if not (header_pipe or delimiter_pipe) or not lines[start].strip() or not headers:
        return None
    if len(headers) != len(delimiters):
        return None
    if not all(re.fullmatch(r":?-+:?", cell) for cell in delimiters):
        return None
    aligns = [
        "center" if cell.startswith(":") and cell.endswith(":")
        else "right" if cell.endswith(":") else "left"
        for cell in delimiters
    ]
    cell_style = "border:1px solid #cbd5e1;padding:8px 10px;vertical-align:top;word-break:break-word;"
    out = [
        '<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;'
        'table-layout:fixed;margin:12px 0;font-size:14px">',
        "<thead><tr>",
    ]
    for cell, align in zip(headers, aligns):
        out.append(
            f'<th scope="col" style="{cell_style}background-color:#f1f5f9;text-align:{align}">'
            f"{_cell_html(cell)}</th>"
        )
    out.append("</tr></thead><tbody>")
    index = start + 2
    while index < len(lines):
        line = lines[index].strip()
        if not line or re.match(
            r"^(?:#{1,6}(?:\s|$)|[-+*]\s+|\d{1,9}[.)]\s+|>|`{3,}|~{3,}|"
            r"(?:\*\s*){3,}$|(?:-\s*){3,}$|(?:_\s*){3,}$)",
            line,
        ):
            break
        cells, _ = _table_cells(line)
        out.append("<tr>")
        for column, align in enumerate(aligns):
            cell = cells[column] if column < len(cells) else ""
            out.append(f'<td style="{cell_style}text-align:{align}">{_cell_html(cell)}</td>')
        out.append("</tr>")
        index += 1
    out.append("</tbody></table>")
    return "".join(out), index


def summary_to_html(summary: str) -> str:
    """요약 마크다운의 제목·불릿·굵게·표를 메일용 HTML로 변환한다."""
    out: List[str] = []
    in_list = False
    lines = summary.splitlines()
    index = 0
    while index < len(lines):
        table = _table_at(lines, index)
        if table:
            if in_list:
                out.append("</ul>")
                in_list = False
            rendered, index = table
            out.append(rendered)
            continue
        line = lines[index].strip()
        index += 1
        bullet = re.match(r"^[-*]\s+(.*)", line)
        if bullet:
            if not in_list:
                out.append("<ul>")
                in_list = True
            out.append(f"<li>{_inline(bullet.group(1))}</li>")
            continue
        if in_list:
            out.append("</ul>")
            in_list = False
        heading = re.match(r"^(#{1,6})\s+(.*)", line)
        if heading:
            out.append(f"<h3 style=\"margin:16px 0 6px\">{_inline(heading.group(2))}</h3>")
        elif line:
            out.append(f"<p>{_inline(line)}</p>")
    if in_list:
        out.append("</ul>")
    return "\n".join(out)


def _button(url: str, label: str, primary: bool) -> str:
    bg, fg = ("#0891b2", "#ffffff") if primary else ("#e2e8f0", "#0f172a")
    return (
        f'<a href="{html.escape(url)}" style="display:inline-block;padding:10px 16px;margin:4px 8px 4px 0;'
        f'background:{bg};color:{fg};border-radius:8px;text-decoration:none;font-weight:600">{label}</a>'
    )


def build_meeting_email(
    title: str,
    started_at: str,
    summary: Optional[str],
    audio_url: Optional[str],
    meeting_url: str,
    page_url: Optional[str] = None,
) -> dict:
    title = title or "제목 없는 미팅"
    when = _format_started(started_at)
    audio_label = "녹음 파일 다운로드"
    expiry_note = "다운로드 링크는 몇 시간 안에 만료됩니다. 만료됐으면 미팅 화면의 '녹음 파일' 버튼으로 받으세요."
    if page_url:
        try:
            parsed = urlsplit(page_url)
            if parsed.scheme not in ("https", "http") or not parsed.netloc:
                page_url = None
        except ValueError:
            page_url = None

    buttons = []
    text_links = []
    if audio_url:
        buttons.append(_button(audio_url, audio_label, primary=True))
        text_links.append(f"{audio_label}: {audio_url}")
        text_links.append(f"({expiry_note})")
    if page_url:
        buttons.append(_button(page_url, "회의 페이지 보기", primary=not audio_url))
        text_links.append(f"회의 페이지 보기: {page_url}")
    buttons.append(_button(meeting_url, "미팅 화면에서 보기", primary=not (audio_url or page_url)))
    text_links.append(f"미팅 화면에서 보기: {meeting_url}")

    summary_html = summary_to_html(summary) if summary else f"<p>{SUMMARY_FAILED_TEXT}</p>"
    note = f'<p style="color:#64748b;font-size:13px">{html.escape(expiry_note)}</p>' if audio_url else ""
    body_html = f"""<!doctype html>
<html><body style="font-family:-apple-system,'Apple SD Gothic Neo','Malgun Gothic',sans-serif;color:#0f172a;line-height:1.6;max-width:640px;margin:0 auto;padding:24px">
<h2 style="margin:0 0 4px">{html.escape(title)}</h2>
<p style="color:#64748b;margin:0 0 16px">{html.escape(when)}</p>
<div>{''.join(buttons)}</div>
{note}
<hr style="border:none;border-top:1px solid #e2e8f0;margin:20px 0">
{summary_html}
</body></html>"""

    body_text = "\n".join([
        title,
        when,
        "",
        *text_links,
        "",
        summary or SUMMARY_FAILED_TEXT,
    ])
    return {"subject": f"[TransMeet] {title} 요약", "html": body_html, "text": body_text}


async def email_verified(email: str) -> bool:
    """이 주소로 보낼 수 있는지. 샌드박스가 풀린 계정이면 수신자 인증이 필요 없다."""
    async with sesv2_client() as ses:
        try:
            if (await ses.get_account()).get("ProductionAccessEnabled"):
                return True
        except ClientError:
            logger.warning("[mail] get_account failed — assuming sandbox", exc_info=True)
        try:
            identity = await ses.get_email_identity(EmailIdentity=email)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") == "NotFoundException":
                return False
            raise
    return bool(identity.get("VerifiedForSendingStatus"))


async def send_meeting_email(to: str, mail: dict) -> None:
    async with sesv2_client() as ses:
        await ses.send_email(
            FromEmailAddress=config.MAIL_FROM,
            Destination={"ToAddresses": [to]},
            Content={"Simple": {
                "Subject": {"Data": mail["subject"], "Charset": "UTF-8"},
                "Body": {
                    "Html": {"Data": mail["html"], "Charset": "UTF-8"},
                    "Text": {"Data": mail["text"], "Charset": "UTF-8"},
                },
            }},
        )
