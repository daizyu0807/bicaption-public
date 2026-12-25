"""Bounded diagnostic trace log. electron/trace-log.ts writes the same file with the same rules; keep them in step.

Errors and diagnostics are recorded as they are. Recognised, translated and pasted text is left out unless
BICAPTION_TRACE_CONTENT=1; that is decided where each message is built, never by filtering lines here.
Writing never raises and never waits: tracing must not disturb the live pipeline.
"""

from __future__ import annotations

import json
import os
import re
import time

TRACE_MAX_BYTES = 10 * 1024 * 1024
TRACE_KEEP_FILES = 3
TRACE_MAX_ENTRY_BYTES = 64 * 1024
TRACE_LINE_CHARS = 500
TRACE_CONTENT_LINE_CHARS = 4000
_STALE_LOCK_SECONDS = 10.0
# path -> [size at the last stat, bytes this process has written since]
_sizes: dict[str, list[int]] = {}


def trace_content_enabled() -> bool:
    return os.environ.get("BICAPTION_TRACE_CONTENT", "").strip() == "1"


def private_text(text: str, limit: int = 120) -> str:
    """The text itself in content-debug mode, otherwise only its length."""
    if trace_content_enabled():
        return repr(text[:limit])
    return f"<{len(text)} chars>"


def private_texts(texts: list) -> str:
    if trace_content_enabled():
        return repr(texts)
    return f"<{len(texts)} items, {sum(len(text or '') for text in texts)} chars>"


def describe_error_body(body: str) -> str:
    """A cloud API's error response may echo the input, so only its error type and code are kept."""
    if trace_content_enabled():
        return body[:400]
    fields = []
    try:
        error = json.loads(body)["error"]
        for key in ("type", "code"):
            value = str(error.get(key) or "")
            if re.fullmatch(r"[\w.-]{1,64}", value):
                fields.append(f"{key}={value}")
    except (ValueError, TypeError, KeyError, AttributeError):
        pass
    return " ".join([*fields, f"body=<{len(body)} chars>"])


def _split_name(path: str) -> tuple[str, str]:
    stem, extension = os.path.splitext(path)
    return stem, extension or ".log"


def rotated_path(path: str, index: int) -> str:
    stem, extension = _split_name(path)
    return f"{stem}.{index}{extension}"


def _size(path: str) -> int:
    try:
        return os.path.getsize(path)
    except OSError:
        return 0


def _keep_as_legacy(path: str) -> None:
    """An oversized file from before rotation is set aside once and never deleted automatically."""
    stem, extension = _split_name(path)
    stamp = time.strftime("%Y%m%d")
    target = f"{stem}.legacy-{stamp}{extension}"
    counter = 2
    while os.path.exists(target):
        target = f"{stem}.legacy-{stamp}-{counter}{extension}"
        counter += 1
    os.rename(path, target)


def _rotate(path: str, keep: int) -> None:
    # Move the live file aside first, so others start a new one at once while the older files are shifted.
    # A file left aside by a crash is filed by the next rotation.
    aside = path + ".rotating"
    if not os.path.exists(aside):
        os.replace(path, aside)
    for index in range(keep, 1, -1):
        source = rotated_path(path, index - 1)
        if os.path.exists(source):
            os.replace(source, rotated_path(path, index))
    os.replace(aside, rotated_path(path, 1))


def _make_room(path: str, incoming: int, max_bytes: int, keep: int) -> None:
    # Rotate a little early: other processes add lines this one has not counted yet. Each of them re-reads the size
    # after writing max_bytes // 80, so three writers stay within the margin.
    full = max_bytes - max_bytes // 20
    state = _sizes.get(path)
    if state is not None:
        if state[1] + incoming <= max_bytes // 80 and state[0] + state[1] + incoming <= full:
            state[1] += incoming
            return
        size = _size(path)
        if size + incoming <= full:
            _sizes[path] = [size, incoming]
            return
    lock = path + ".lock"
    try:
        os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY))
    except FileExistsError:
        # Someone else is rotating: skip it, never wait. A lock left by a crash expires.
        if abs(time.time() - os.path.getmtime(lock)) > _STALE_LOCK_SECONDS:
            os.unlink(lock)
        return
    try:
        marker = path + ".rotation-v1"
        size = _size(path)
        # This writer never leaves a file far over the limit, so such a file predates rotation.
        if size > max_bytes and (not os.path.exists(marker) or size > 2 * max_bytes):
            _keep_as_legacy(path)
        elif size and size + incoming > full:
            _rotate(path, keep)
        if not os.path.exists(marker):
            with open(marker, "w", encoding="utf-8"):
                pass
        _sizes[path] = [_size(path), incoming]
    finally:
        try:
            os.unlink(lock)
        except OSError:
            pass


def _clip(line: str) -> str:
    limit = TRACE_CONTENT_LINE_CHARS if trace_content_enabled() else TRACE_LINE_CHARS
    if len(line) <= limit:
        return line
    return "\n".join(part if len(part) <= limit else part[:limit] + "..." for part in line.split("\n"))


def _write(path: str, data: bytes) -> None:
    # O_APPEND and a single write keep each entry whole when several processes share the file.
    descriptor = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        view = memoryview(data)
        while view:
            view = view[os.write(descriptor, view):]
    finally:
        os.close(descriptor)


def append_trace(path: str, line: str, max_bytes: int = TRACE_MAX_BYTES, keep: int = TRACE_KEEP_FILES) -> None:
    try:
        data = _clip(line).encode("utf-8", errors="replace")
        limit = min(TRACE_MAX_ENTRY_BYTES, max_bytes)
        if len(data) >= limit:
            data = data[: limit - 1].decode("utf-8", errors="ignore").encode("utf-8")
        data += b"\n"
        try:
            _make_room(path, len(data), max_bytes, keep)
        except Exception:
            pass  # A failed rotation must not lose the line.
        try:
            _write(path, data)
        except FileNotFoundError:
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
            _write(path, data)
    except Exception:
        return
