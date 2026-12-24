"""web_analytics.sqlalchemy with an AsyncEngine (aiosqlite): the same events, and the caller is the
app's async code even though SQLAlchemy runs the query in a greenlet."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import pytest
import sqlalchemy as sa
from sqlalchemy.ext.asyncio import create_async_engine
from web_analytics import Analytics, AnalyticsEvent
from web_analytics.sqlalchemy import instrument_engine
from web_analytics.testing import MemoryTransport

from .conftest import assert_matches_schema


def events(analytics: Analytics, transport: MemoryTransport) -> list[AnalyticsEvent]:
    assert analytics.flush(timeout=5)
    sent = [e for e in transport.events if e["name"].startswith("db_query")]
    for event in sent:
        assert_matches_schema(event)
    return sent


def test_an_async_engine_reports_slow_and_failed_queries_with_the_async_caller(tmp_path: Path) -> None:
    transport = MemoryTransport()
    analytics = Analytics("https://collector.test", "wk_test", transport=transport)
    lines: dict[str, int] = {}

    async def app() -> None:
        engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'app.db'}")
        stop = instrument_engine(engine, analytics, slow_ms=0)  # every query counts as slow
        try:
            async with engine.begin() as conn:
                lines["slow"] = sys._getframe().f_lineno + 1
                result = await conn.execute(sa.text("SELECT 'ada@example.com' AS email, :n AS n"), {"n": 7})
                assert result.all() == [("ada@example.com", 7)]
                with pytest.raises(sa.exc.OperationalError, match="no such table"):
                    lines["failed"] = sys._getframe().f_lineno + 1
                    await conn.execute(sa.text("SELECT * FROM missing WHERE secret = 'hunter2'"))
            stop()
            async with engine.connect() as conn:
                await conn.execute(sa.text("SELECT 2"))  # after stop(): not reported
        finally:
            await engine.dispose()

    asyncio.run(app())

    sent = events(analytics, transport)
    assert [(e["name"], e["properties"]["statement"], e["properties"]["caller"]) for e in sent] == [
        ("db_query_slow", "SELECT ? AS email, ? AS n", f"tests/test_sqlalchemy_async.py:{lines['slow']}"),
        (
            "db_query_failed",
            "SELECT * FROM missing WHERE secret = ?",
            f"tests/test_sqlalchemy_async.py:{lines['failed']}",
        ),
    ]
    assert sent[1]["properties"]["error_type"] == "OperationalError"
    text = json.dumps(sent)
    assert "ada@example.com" not in text and "hunter2" not in text
