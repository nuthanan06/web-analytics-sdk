"""Slow and failed SQLAlchemy queries as events: db_query_slow and db_query_failed. Opt in with

    from web_analytics.sqlalchemy import instrument_engine
    stop = instrument_engine(engine, analytics, slow_ms=200)

Needs SQLAlchemy 2.x (the "sqlalchemy" extra); importing web_analytics never imports it. Bound
parameters and database error messages are never sent: only the SQL with its literals taken out.
"""

from __future__ import annotations

import math
import threading
import weakref
from collections.abc import Callable
from time import perf_counter
from typing import Any

try:
    from sqlalchemy import event
    from sqlalchemy.engine import Connection, Engine, ExceptionContext
except ImportError as error:  # pragma: no cover - depends on what's installed
    raise ImportError(
        'web_analytics.sqlalchemy needs SQLAlchemy 2.x: install "web-analytics-sdk[sqlalchemy]"'
    ) from error

from . import _sql
from ._client import Analytics
from ._generated.event_schema import PropertyValue
from ._warn import WarnOnce

__all__ = ["DEFAULT_SLOW_MS", "instrument_engine"]

DEFAULT_SLOW_MS = 200

_warn = WarnOnce()
_lock = threading.Lock()
# The instrumentations on each engine, so instrumenting it again with the same Analytics adds no
# second set of listeners.
_registry: weakref.WeakKeyDictionary[Engine, list[_Instrumentation]] = weakref.WeakKeyDictionary()


def instrument_engine(
    engine: Any, analytics: Analytics, slow_ms: float = DEFAULT_SLOW_MS
) -> Callable[[], None]:
    """Send db_query_slow for queries on `engine` that succeed but take over `slow_ms` milliseconds,
    and db_query_failed for queries that raise. Takes an Engine or an AsyncEngine. Returns a function
    that stops it. Never raises: a problem is logged once and the returned function does nothing.

    Instrumenting an engine again with the same `analytics` doesn't report twice, and keeps the first
    call's `slow_ms`; the listeners go once every returned function has been called."""
    try:
        sync_engine = getattr(engine, "sync_engine", engine)  # an AsyncEngine wraps an Engine
        if not isinstance(sync_engine, Engine):
            _warn(
                "sqlalchemy:engine",
                f"instrument_engine() needs a SQLAlchemy Engine or AsyncEngine, not "
                f"{type(engine).__name__}, so queries aren't tracked.",
            )
            return _nothing
        threshold = _checked_slow_ms(slow_ms)
        with _lock:
            instrumentations = _registry.setdefault(sync_engine, [])
            found = next((i for i in instrumentations if i.analytics is analytics), None)
            if found is None:
                found = _Instrumentation(analytics, threshold, sync_engine.dialect.name)
                found.attach(sync_engine)
                instrumentations.append(found)
            found.users += 1
        return _stopper(sync_engine, found)
    except Exception as error:
        _warn(
            f"sqlalchemy:unexpected:{type(error).__name__}",
            f"instrument_engine() failed ({type(error).__name__}), so queries aren't tracked.",
        )
        return _nothing


def _nothing() -> None:
    return None


def _checked_slow_ms(slow_ms: object) -> float:
    if isinstance(slow_ms, int | float) and not isinstance(slow_ms, bool):
        value = float(slow_ms)
        if math.isfinite(value) and value >= 0:
            return value
    _warn("sqlalchemy:slow_ms", f"slow_ms must be a number of 0 or more, so {DEFAULT_SLOW_MS} is used.")
    return float(DEFAULT_SLOW_MS)


def _stopper(engine: Engine, instrumentation: _Instrumentation) -> Callable[[], None]:
    stopped = False

    def stop() -> None:
        nonlocal stopped
        try:
            with _lock:
                if stopped:
                    return
                stopped = True
                instrumentation.users -= 1
                if instrumentation.users > 0:
                    return
                instrumentation.detach(engine)
                instrumentations = _registry.get(engine, [])
                if instrumentation in instrumentations:
                    instrumentations.remove(instrumentation)
        except Exception as error:
            _warn(f"sqlalchemy:stop:{type(error).__name__}", f"stopping failed ({type(error).__name__}).")

    return stop


class _Instrumentation:
    """One set of listeners on one engine, sending to one Analytics."""

    def __init__(self, analytics: Analytics, slow_ms: float, dialect: str) -> None:
        self.analytics = analytics
        self.slow_ms = slow_ms
        # How "..." is read in this database's SQL, or None if clean_sql() doesn't understand it
        # (MySQL, SQL Server, ...): there the statement and its hash are never sent.
        self.double_quoted_strings = _sql.DOUBLE_QUOTED_STRINGS.get(dialect)
        self.users = 0
        self.rate_limit = _sql.RateLimit()
        # Where a query's start time waits in the connection's info dict. A connection runs one
        # query at a time, and queries on other connections have their own dicts.
        self._key = ("web_analytics.query_started", id(self))

    def attach(self, engine: Engine) -> None:
        event.listen(engine, "before_cursor_execute", self._before)
        event.listen(engine, "after_cursor_execute", self._after)
        event.listen(engine, "handle_error", self._error)

    def detach(self, engine: Engine) -> None:
        event.remove(engine, "before_cursor_execute", self._before)
        event.remove(engine, "after_cursor_execute", self._after)
        event.remove(engine, "handle_error", self._error)

    # The listeners run on the app's own query path: they return nothing, swallow every error of
    # their own, and do no more than a clock read and a dict update unless a query is reported.

    def _before(self, conn: Connection, cursor: Any, statement: str, *_: Any) -> None:
        try:
            conn.info[self._key] = perf_counter()
        except Exception as error:
            self._failed(error)

    def _after(self, conn: Connection, cursor: Any, statement: str, *_: Any) -> None:
        end = perf_counter()
        try:
            started = conn.info.pop(self._key, None)
            if started is None:
                return
            duration_ms = (end - started) * 1000
            if duration_ms <= self.slow_ms:
                return
            rows = cursor.rowcount
            self._report(
                "db_query_slow",
                statement,
                duration_ms,
                {"row_count": rows if isinstance(rows, int) and rows >= 0 else None},
            )
        except Exception as error:
            self._failed(error)

    def _error(self, context: ExceptionContext) -> None:
        end = perf_counter()
        try:
            conn = context.connection
            if conn is None or context.statement is None:
                return
            started = conn.info.pop(self._key, None)
            if started is None:  # it failed before reaching the database
                return
            # The class name only: the message can hold the parameters or other user data.
            error_type = type(context.original_exception).__name__
            self._report(
                "db_query_failed", context.statement, (end - started) * 1000, {"error_type": error_type}
            )
        except Exception as error:
            self._failed(error)

    def _report(self, name: str, statement: str, duration_ms: float, extra: dict[str, PropertyValue]) -> None:
        understood = self.double_quoted_strings is not None
        # In a database clean_sql() doesn't know, "..." counts as a string: the safer guess, and right
        # for MySQL. Only the rate limit sees that cleaning.
        double_quoted_strings = self.double_quoted_strings if understood else True
        cleaned = _sql.clean_sql(statement, double_quoted_strings=bool(double_quoted_strings))
        statement_id = _sql.statement_id(cleaned)
        suppressed = self.rate_limit.allow(name, statement_id)
        if suppressed is None:
            return
        properties: dict[str, PropertyValue] = {
            # Elsewhere the cleaning can miss a literal, and a hash of one can be guessed (a known
            # query and a short secret), so neither is sent; the rate limit still uses the hash.
            **({"statement": _sql.cut(cleaned), "statement_id": statement_id} if understood else {}),
            "operation": _sql.operation(cleaned),
            "duration_ms": round(duration_ms),
            "caller": _sql.caller(),
            "suppressed": suppressed,
            **extra,
        }
        self.analytics.track(name, properties=properties)

    def _failed(self, error: Exception) -> None:
        _warn(
            f"sqlalchemy:listener:{type(error).__name__}",
            f"a query couldn't be reported ({type(error).__name__}); the query itself wasn't affected.",
        )
