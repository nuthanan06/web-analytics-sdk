"""What the SQLAlchemy add-on sends about a statement, without importing SQLAlchemy: the SQL with every
literal and comment taken out, a hash to group by, the kind of statement, the app code that ran it,
and a limit on how often each statement is reported.

None of this runs for a fast query: only for one about to be reported as slow or failed.
"""

from __future__ import annotations

import hashlib
import os
import re
import sys
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from types import FrameType
from typing import Literal

MAX_INPUT_CHARS = 16 * 1024
"""Only this much of a statement is cleaned, so a huge one can't make cleaning slow. Statements that
differ only after it share a statement_id."""
MAX_STATEMENT_CHARS = 1024
"""The schema's limit for a string property."""

# One pass over the SQL. Each alternative starts with a different character, or is tried in an order
# that settles overlaps (a word before a number, so table_2 stays whole). Unterminated strings and
# comments run to the end instead of failing, so no input makes the scan go back over itself.
_TOKEN = re.compile(
    r"""
    (?P<comment>--[^\n]*|/\*(?:.*?\*/|.*))
    |(?P<string>(?:[eEnNbBxXuU]&?)?'(?:[^']|'')*'?)
    |(?P<dollar>\$(?P<tag>[^\W\d]\w*|)\$(?:.*?\$(?P=tag)\$|.*))
    |(?P<ident>"(?:[^"]|"")*"?|`[^`]*`?)
    |(?P<cast>::)
    |(?P<placeholder>%\(\w+\)s|%s|\$\d+|:\w+|\?)
    |(?P<word>[^\W\d]\w*)
    |(?P<number>0[xX][0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)
    |(?P<space>\s+)
    |(?P<other>.)
    """,
    re.VERBOSE | re.DOTALL,
)
_PARAM = r"(?:\?|\$\d+|:\w+|%\(\w+\)s|%s)"
# IN followed by two or more literals or placeholders: lists of any length group as one statement.
_IN_LIST = re.compile(rf"\b(IN)\s*\(\s*{_PARAM}(?:\s*,\s*{_PARAM})+\s*\)", re.IGNORECASE)

Operation = Literal["select", "insert", "update", "delete", "other"]
_OPERATIONS: dict[str, Operation] = {
    "select": "select",
    "insert": "insert",
    "update": "update",
    "delete": "delete",
}


def clean_sql(sql: str) -> str:
    """The statement with comments removed, string and number literals as ?, whitespace collapsed
    and IN lists shortened to IN (?). Placeholders and names are left as they are. Not cut to
    MAX_STATEMENT_CHARS: statement_id hashes the whole of it first."""
    parts: list[str] = []
    # Every character matches some alternative (the last is any one character), so the matches
    # cover the whole text.
    for match in _TOKEN.finditer(sql[:MAX_INPUT_CHARS]):
        if match["comment"] is not None or match["space"] is not None:
            parts.append(" ")
        elif match["string"] is not None or match["dollar"] is not None or match["number"] is not None:
            parts.append("?")
        else:
            parts.append(match.group())
    collapsed = " ".join("".join(parts).split())
    return _IN_LIST.sub(r"\1 (?)", collapsed)


def statement_id(cleaned: str) -> str:
    """A short hash of the cleaned SQL, the same in every process, to group a statement's events."""
    return hashlib.blake2b(cleaned.encode(), digest_size=6).hexdigest()


def cut(cleaned: str) -> str:
    if len(cleaned) <= MAX_STATEMENT_CHARS:
        return cleaned
    return cleaned[: MAX_STATEMENT_CHARS - 3] + "..."


def operation(cleaned: str) -> Operation:
    """The kind of statement, from its first keyword: "(SELECT ...)" is a select too. After WITH, the
    first one outside the CTEs' parentheses decides."""
    depth = 0
    in_with = False
    for match in re.finditer(r"[()]|[^\W\d]\w*", cleaned[: MAX_STATEMENT_CHARS * 4]):
        token = match.group()
        if token == "(":
            depth += 1
        elif token == ")":
            depth -= 1
        elif not in_with or depth == 0:
            word = token.lower()
            if word in _OPERATIONS:
                return _OPERATIONS[word]
            if word != "with" and not in_with:
                return "other"
            in_with = True
    return "other"


# Frames from these packages are never "the app code that ran it".
_LIBRARIES = ("sqlalchemy", "web_analytics", "greenlet", "asyncio", "threading", "contextlib", "concurrent")


def caller() -> str | None:
    """path/to/file.py:42 for the first frame outside SQLAlchemy and this SDK, or None. For an
    AsyncEngine, the query runs in a greenlet, so the waiting async code's frames are searched too."""
    frame: FrameType | None = sys._getframe(1)
    found = _first_app_frame(frame)
    if found is None and "greenlet" in sys.modules:
        greenlet = sys.modules["greenlet"]
        current = greenlet.getcurrent()
        parent = getattr(current, "parent", None)
        found = _first_app_frame(getattr(parent, "gr_frame", None))
    if found is None:
        return None
    return f"{_short_path(found.f_code.co_filename)}:{found.f_lineno}"[:MAX_STATEMENT_CHARS]


def _first_app_frame(frame: FrameType | None) -> FrameType | None:
    for _ in range(200):  # a bound, in case of a very deep stack
        if frame is None:
            return None
        module = frame.f_globals.get("__name__", "")
        if not isinstance(module, str) or module.split(".")[0] not in _LIBRARIES:
            return frame
        frame = frame.f_back
    return None


def _short_path(filename: str) -> str:
    """Relative to the working directory, or from site-packages on; otherwise the file name alone, so
    a home directory (often the person's name) is never sent."""
    try:
        relative = os.path.relpath(filename)
    except ValueError:  # another drive, on Windows
        relative = filename
    if not relative.startswith(".."):
        return relative.replace(os.sep, "/")
    normalized = filename.replace(os.sep, "/")
    marker = "/site-packages/"
    if marker in normalized:
        return normalized.split(marker, 1)[1]
    return os.path.basename(filename)


class RateLimit:
    """At most one report a minute for each (event name, statement_id), counting the ones skipped.
    Remembers at most `size` statements, forgetting the least recently seen."""

    def __init__(
        self, interval: float = 60.0, size: int = 1000, clock: Callable[[], float] = time.monotonic
    ) -> None:
        self._interval = interval
        self._clock = clock
        self._size = size
        self._lock = threading.Lock()
        # key -> [when it was last reported (time.monotonic()), reports skipped since then]
        self._seen: OrderedDict[tuple[str, str], list[float]] = OrderedDict()

    def allow(self, name: str, statement: str) -> int | None:
        """The number skipped since the last report, if this one should be sent; None to skip it."""
        key = (name, statement)
        now = self._clock()
        with self._lock:
            entry = self._seen.get(key)
            if entry is not None:
                self._seen.move_to_end(key)
                if now - entry[0] < self._interval:
                    entry[1] += 1
                    return None
                suppressed = int(entry[1])
                entry[0], entry[1] = now, 0
                return suppressed
            self._seen[key] = [now, 0]
            if len(self._seen) > self._size:
                self._seen.popitem(last=False)
            return 0
