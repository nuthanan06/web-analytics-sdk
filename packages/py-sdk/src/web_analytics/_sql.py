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

DOUBLE_QUOTED_STRINGS: dict[str, bool] = {"postgresql": False, "sqlite": True}
"""The databases (SQLAlchemy dialect names) whose SQL clean_sql() understands, and whether "..." can
be a string there: SQLite runs WHERE email = "ada@example.com" as a string when no column has that
name. Others, like MySQL with its backslash escapes and # comments, aren't cleaned reliably."""

# One pass over the SQL. Each alternative starts with a different character, or is tried in an order
# that settles overlaps (a word before a number, so table_2 stays whole; an E'' string before a
# plain one). Unterminated strings and comments run to the end instead of failing, so no input makes
# the scan go back over itself.
_TOKEN = re.compile(
    r"""
    (?P<comment>--[^\n]*)
    |(?P<block>/\*)
    |(?P<estring>[eE]'(?:[^'\\]|\\.|'')*(?:'|\\?\Z))
    |(?P<string>(?:[nNbBxXuU]&?)?'(?:[^']|'')*'?)
    |(?P<dollar>\$(?P<tag>[^\W\d]\w*|)\$(?:.*?\$(?P=tag)\$|.*))
    |(?P<quoted>"(?:[^"]|"")*"?)
    |(?P<ident>`[^`]*`?)
    |(?P<cast>::)
    |(?P<numbered>\$\d+)
    |(?P<placeholder>%\(\w+\)s|%s|:\w+|\?)
    |(?P<word>[^\W\d]\w*)
    |(?P<number>\.?\d(?:[eE][+-]\d|[\w.])*)
    |(?P<space>\s+)
    |(?P<other>.)
    """,
    re.VERBOSE | re.DOTALL,
)
# Postgres comments nest: /* a /* b */ c */ is one comment. Counted, since a regex can't. SQLite's
# don't, so there a little real SQL after an inner /* can go too: never more than is safe.
_COMMENT_EDGE = re.compile(r"/\*|\*/")

# After cleaning, $1 is already ?. A list item is a placeholder, maybe negative, maybe cast the way
# SQLAlchemy's asyncpg and psycopg drivers write it: ?::INTEGER, ?::VARCHAR(?), ?::TIMESTAMP WITH TIME
# ZONE, ?::INTEGER[].
_PARAM = r"(?:\?|:\w+|%\(\w+\)s|%s)"
_TYPE = r"[^\W\d]\w*(?:\s+[^\W\d]\w*)*(?:\s*\([^()]*\))?(?:\s*\[\s*\])*"
_ITEM = rf"-?\s*{_PARAM}(?:\s*::\s*{_TYPE})?"
# IN with a list of them, of any length, groups as one statement: IN (?). Each item is matched
# atomically, (?>...), and the list possessively, *+: never retried another way, so an unclosed list
# fails in linear time. With backtracking, the spaces around each comma could be split two ways per
# item, 2^n tries.
_IN_LIST = re.compile(rf"\b(IN)\s*\(\s*(?>{_ITEM})(?:\s*,\s*(?>{_ITEM}))*+\s*\)", re.IGNORECASE)
# A multi-row VALUES (bulk inserts) keeps only its first row, so any number of rows groups as one.
_ROW = r"\((?:[^()]|\([^()]*\))*\)"
_VALUES = re.compile(rf"\b(VALUES\s*(?>{_ROW}))(?:\s*,\s*(?>{_ROW}))++", re.IGNORECASE)

Operation = Literal["select", "insert", "update", "delete", "other"]
_OPERATIONS: dict[str, Operation] = {
    "select": "select",
    "insert": "insert",
    "update": "update",
    "delete": "delete",
}


def clean_sql(sql: str, *, double_quoted_strings: bool = False) -> str:
    """The statement with comments removed, string and number literals and $1-style placeholders as
    ?, whitespace collapsed, IN lists shortened to IN (?) and VALUES to its first row. Names and
    other placeholders are left as they are; "..." too, unless `double_quoted_strings` (SQLite).
    Not cut to MAX_STATEMENT_CHARS: statement_id hashes the whole of it first."""
    text = sql[:MAX_INPUT_CHARS]
    parts: list[str] = []
    position = 0
    # Every character matches some alternative (the last is any one character), so the loop always
    # moves on.
    while position < len(text):
        match = _TOKEN.match(text, position)
        assert match is not None
        kind = match.lastgroup
        position = match.end()
        if kind == "block":
            position = _comment_end(text, position)
            parts.append(" ")
        elif kind in ("comment", "space"):
            parts.append(" ")
        elif kind in ("estring", "string", "dollar", "number", "numbered") or (
            kind == "quoted" and double_quoted_strings
        ):
            parts.append("?")
        else:
            parts.append(match.group())
    collapsed = " ".join("".join(parts).split())
    return _VALUES.sub(r"\1", _IN_LIST.sub(r"\1 (?)", collapsed))


def _comment_end(text: str, start: int) -> int:
    """Where the /* comment whose inside starts at `start` ends, counting nested ones; the end of the
    text if it never does."""
    depth = 1
    for edge in _COMMENT_EDGE.finditer(text, start):
        depth += 1 if edge.group() == "/*" else -1
        if depth == 0:
            return edge.end()
    return len(text)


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
