"""web_analytics.sqlalchemy against a real SQLite engine: db_query_slow, db_query_failed, privacy,
the rate limit, stop(), instrumenting twice, threads, and never breaking a query."""

from __future__ import annotations

import json
import logging
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import sqlalchemy as sa
from sqlalchemy import event
from web_analytics import Analytics, AnalyticsEvent, _sql
from web_analytics import sqlalchemy as wa_sqlalchemy
from web_analytics._warn import WarnOnce
from web_analytics.sqlalchemy import instrument_engine
from web_analytics.testing import MemoryTransport

from .conftest import REPO, assert_matches_schema

SECRETS = ("ada@example.com", "hunter2", "987654321")


@pytest.fixture
def engine(tmp_path: Path) -> Iterator[sa.Engine]:
    """A SQLite file, so each thread gets its own connection, with a users table and sleep_ms(n), a
    SQL function that makes a query take n milliseconds."""
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'app.db'}")

    def sleep_ms(ms: int) -> int:
        time.sleep(ms / 1000)
        return ms

    @event.listens_for(engine, "connect")
    def add_sleep(dbapi_connection: Any, _: Any) -> None:
        dbapi_connection.create_function("sleep_ms", 1, sleep_ms)

    with engine.begin() as conn:
        conn.execute(sa.text("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, name TEXT)"))
        conn.execute(
            sa.text(
                "INSERT INTO users (id, email, name) "
                "VALUES (1, 'ada@example.com', 'Ada'), (2, 'g@x.test', 'G')"
            )
        )
    yield engine
    engine.dispose()


class Sent:
    def __init__(self) -> None:
        self.transport = MemoryTransport()
        self.analytics = Analytics("https://collector.test", "wk_test", transport=self.transport)

    def events(self) -> list[AnalyticsEvent]:
        """Every db_query_* event sent, each checked against schema/."""
        assert self.analytics.flush(timeout=5)
        events = [e for e in self.transport.events if e["name"].startswith("db_query")]
        for event_ in events:
            assert_matches_schema(event_)
        return events


@pytest.fixture(autouse=True)
def fresh_warnings(monkeypatch: pytest.MonkeyPatch) -> None:
    """The add-on warns once per process; each test starts as a new process would."""
    monkeypatch.setattr(wa_sqlalchemy, "_warn", WarnOnce())


@pytest.fixture
def sent() -> Sent:
    return Sent()


def run(engine: sa.Engine, sql: str, params: dict[str, Any] | None = None) -> Any:
    """Its rows, or for a statement without any, how many rows it changed."""
    with engine.begin() as conn:
        result = conn.execute(sa.text(sql), params or {})
        return result.all() if result.returns_rows else result.rowcount


class TestSlowQueries:
    def test_sends_db_query_slow_with_the_cleaned_sql_and_where_it_ran(
        self, engine: sa.Engine, sent: Sent
    ) -> None:
        instrument_engine(engine, sent.analytics, slow_ms=20)

        sql = sa.text("SELECT sleep_ms(30), name FROM users WHERE email = 'ada@example.com' AND id = :id")
        with engine.connect() as conn:
            line = sys._getframe().f_lineno + 1
            rows = conn.execute(sql, {"id": 1}).all()

        assert rows == [(30, "Ada")]
        [slow] = sent.events()
        assert slow["name"] == "db_query_slow"
        properties = dict(slow["properties"])
        duration = properties.pop("duration_ms")
        assert isinstance(duration, int) and 30 <= duration < 1000
        statement = "SELECT sleep_ms(?), name FROM users WHERE email = ? AND id = ?"
        assert properties == {
            "statement": statement,
            "statement_id": _sql.statement_id(statement),
            "operation": "select",
            "row_count": None,  # SQLite doesn't count the rows of a SELECT
            "caller": f"tests/test_sqlalchemy.py:{line}",
            "suppressed": 0,
        }

    def test_counts_the_rows_an_update_changed(self, engine: sa.Engine, sent: Sent) -> None:
        instrument_engine(engine, sent.analytics, slow_ms=20)
        assert run(engine, "UPDATE users SET name = name WHERE sleep_ms(15) > 0") == 2
        [slow] = sent.events()
        assert slow["properties"]["operation"] == "update"
        assert slow["properties"]["row_count"] == 2

    def test_a_fast_query_sends_nothing_and_isn_t_cleaned_or_looked_up(
        self, engine: sa.Engine, sent: Sent, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def never(*_: Any) -> Any:
            raise AssertionError("ran for a fast query")

        instrument_engine(engine, sent.analytics, slow_ms=10_000)
        for name in ("clean_sql", "statement_id", "caller", "operation"):
            monkeypatch.setattr(_sql, name, never)
        assert run(engine, "SELECT name FROM users WHERE id = 1") == [("Ada",)]
        assert sent.events() == []

    def test_a_query_at_exactly_slow_ms_isn_t_slow(
        self, engine: sa.Engine, sent: Sent, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        ticks = iter([100.0, 100.2, 200.0, 200.2001])  # 200 ms, then just over
        monkeypatch.setattr(wa_sqlalchemy, "perf_counter", lambda: next(ticks))
        instrument_engine(engine, sent.analytics, slow_ms=200)
        with engine.connect() as conn:
            conn.execute(sa.text("SELECT 1"))
            conn.execute(sa.text("SELECT 2"))
        assert [e["properties"]["statement"] for e in sent.events()] == ["SELECT ?"]


class TestFailedQueries:
    def test_sends_db_query_failed_and_the_app_gets_its_own_exception(
        self, engine: sa.Engine, sent: Sent
    ) -> None:
        instrument_engine(engine, sent.analytics, slow_ms=0)

        with pytest.raises(sa.exc.OperationalError) as raised:
            run(engine, "SELECT * FROM missing_table WHERE secret = 'hunter2'")

        assert "no such table: missing_table" in str(raised.value.orig)
        [failed] = sent.events()  # not also reported as slow, even with slow_ms=0
        assert failed["name"] == "db_query_failed"
        properties = dict(failed["properties"])
        assert isinstance(properties.pop("duration_ms"), int)
        assert properties == {
            "statement": "SELECT * FROM missing_table WHERE secret = ?",
            "statement_id": _sql.statement_id("SELECT * FROM missing_table WHERE secret = ?"),
            "operation": "select",
            "caller": properties["caller"],
            "suppressed": 0,
            "error_type": "OperationalError",
        }
        assert str(properties["caller"]).startswith("tests/test_sqlalchemy.py:")

    def test_a_constraint_failure_sends_its_class_name_only(self, engine: sa.Engine, sent: Sent) -> None:
        instrument_engine(engine, sent.analytics)
        with pytest.raises(sa.exc.IntegrityError):
            run(
                engine,
                "INSERT INTO users (id, email) VALUES (:id, :email)",
                {"id": 9, "email": "ada@example.com"},
            )
        [failed] = sent.events()
        assert failed["properties"]["error_type"] == "IntegrityError"
        assert failed["properties"]["operation"] == "insert"
        assert "UNIQUE" not in json.dumps(failed)


def test_never_sends_parameters_literals_or_error_messages(engine: sa.Engine, sent: Sent) -> None:
    instrument_engine(engine, sent.analytics, slow_ms=0)
    run(
        engine,
        "SELECT * FROM users WHERE email = :e OR name = 'hunter2' OR id = 987654321",
        {"e": "ada@example.com"},
    )
    run(engine, "UPDATE users SET name = :n WHERE email IN ('ada@example.com', 'hunter2')", {"n": "hunter2"})
    run(engine, "SELECT 1 /* ada@example.com */ -- hunter2")
    with pytest.raises(sa.exc.IntegrityError):
        run(engine, "INSERT INTO users (email) VALUES ('ada@example.com')")
    with engine.begin() as conn:  # executemany
        conn.execute(sa.text("INSERT INTO users (email) VALUES (:e)"), [{"e": "hunter2"}, {"e": "987654321"}])

    events = sent.events()
    assert len(events) == 5
    text = json.dumps(events)
    for secret in SECRETS:
        assert secret not in text
    assert "UNIQUE constraint" not in text
    statements = {e["properties"]["statement"] for e in events}
    assert "UPDATE users SET name = ? WHERE email IN (?)" in statements
    assert "SELECT ?" in statements


def test_sqlite_runs_double_quoted_strings_but_they_re_never_sent(engine: sa.Engine, sent: Sent) -> None:
    instrument_engine(engine, sent.analytics, slow_ms=0)
    # SQLite has no column named "ada@example.com", so it compares with that string.
    assert run(engine, 'SELECT name FROM users WHERE email = "ada@example.com"') == [("Ada",)]
    [slow] = sent.events()
    assert slow["properties"]["statement"] == "SELECT name FROM users WHERE email = ?"
    assert "ada@example.com" not in json.dumps(slow)


def test_other_databases_send_no_statement_or_statement_id(
    engine: sa.Engine, sent: Sent, monkeypatch: pytest.MonkeyPatch
) -> None:
    # MySQL's backslash escapes, # comments and "strings" aren't cleaned reliably.
    monkeypatch.setattr(engine.dialect, "name", "mysql")
    instrument_engine(engine, sent.analytics, slow_ms=0)
    for _ in range(3):
        run(engine, "SELECT name FROM users WHERE email = \"ada@example.com\" OR name = 'hunter2'")
    with pytest.raises(sa.exc.OperationalError):
        run(engine, "SELECT * FROM missing WHERE secret = 'hunter2'")

    slow, failed = sent.events()  # still rate limited: the three selects send once
    assert set(slow["properties"]) == {"operation", "duration_ms", "caller", "suppressed", "row_count"}
    assert set(failed["properties"]) == {"operation", "duration_ms", "caller", "suppressed", "error_type"}
    assert slow["properties"]["operation"] == failed["properties"]["operation"] == "select"
    text = json.dumps([slow, failed])
    assert "ada@example.com" not in text and "hunter2" not in text


@pytest.mark.parametrize("driver", ["asyncpg", "psycopg", "psycopg2"])
def test_postgres_drivers_sql_groups_whatever_the_list_length(driver: str) -> None:
    """The SQL SQLAlchemy writes for each Postgres driver: placeholders renumbered by a longer IN list
    and casts like $1::INTEGER still give one statement_id."""
    from sqlalchemy.dialects import postgresql

    dialect = getattr(postgresql, driver).dialect()
    users = sa.table("users", sa.column("id", sa.Integer), sa.column("at", sa.DateTime(timezone=True)))
    ids = set()
    for n in (1, 2, 7):
        query = sa.select(users).where(users.c.id.in_(range(n)), users.c.at.in_([None] * n), users.c.id > -1)
        sql = str(query.compile(dialect=dialect, compile_kwargs={"render_postcompile": True}))
        ids.add(_sql.statement_id(_sql.clean_sql(sql)))
    assert len(ids) == 1


class TestRateLimit:
    def test_reports_a_statement_once_a_minute_with_the_number_skipped(
        self, engine: sa.Engine, sent: Sent, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        now = [0.0]
        real = _sql.RateLimit
        monkeypatch.setattr(_sql, "RateLimit", lambda: real(clock=lambda: now[0]))
        instrument_engine(engine, sent.analytics, slow_ms=0)
        for user_id in (1, 2, 1):
            run(engine, f"SELECT name FROM users WHERE id = {user_id}")  # one statement_id
        run(engine, "SELECT email FROM users")  # another
        now[0] = 61
        run(engine, "SELECT name FROM users WHERE id = 5")

        reported = [(e["properties"]["statement"], e["properties"]["suppressed"]) for e in sent.events()]
        assert reported == [
            ("SELECT name FROM users WHERE id = ?", 0),
            ("SELECT email FROM users", 0),
            ("SELECT name FROM users WHERE id = ?", 2),
        ]


class TestStopping:
    def test_stop_removes_the_listeners(self, engine: sa.Engine, sent: Sent) -> None:
        stop = instrument_engine(engine, sent.analytics, slow_ms=0)
        [instrumentation] = wa_sqlalchemy._registry[engine]
        run(engine, "SELECT 1")
        stop()
        stop()  # a second call does nothing
        run(engine, "SELECT 2 FROM users")
        assert [e["properties"]["statement"] for e in sent.events()] == ["SELECT ?"]
        for name, listener in (
            ("before_cursor_execute", instrumentation._before),
            ("after_cursor_execute", instrumentation._after),
            ("handle_error", instrumentation._error),
        ):
            assert not event.contains(engine, name, listener)
        assert wa_sqlalchemy._registry.get(engine) == []

    def test_instrumenting_twice_reports_once_until_both_stop(self, engine: sa.Engine, sent: Sent) -> None:
        first = instrument_engine(engine, sent.analytics, slow_ms=0)
        second = instrument_engine(engine, sent.analytics, slow_ms=0)
        run(engine, "SELECT 1")
        first()
        first()  # stopping the same one twice doesn't count as the second
        run(engine, "SELECT 2 FROM users")
        second()
        run(engine, "SELECT 3 FROM users WHERE id = 1")
        assert [e["properties"]["statement"] for e in sent.events()] == ["SELECT ?", "SELECT ? FROM users"]

    def test_another_analytics_on_the_same_engine_gets_its_own_reports(
        self, engine: sa.Engine, sent: Sent
    ) -> None:
        other = Sent()
        instrument_engine(engine, sent.analytics, slow_ms=0)
        instrument_engine(engine, other.analytics, slow_ms=0)
        run(engine, "SELECT 1")
        assert len(sent.events()) == 1
        assert len(other.events()) == 1


def test_overlapping_queries_on_several_threads(engine: sa.Engine, sent: Sent) -> None:
    instrument_engine(engine, sent.analytics, slow_ms=25)
    start = threading.Barrier(8)
    errors: list[BaseException] = []

    def work(i: int) -> None:
        try:
            start.wait()
            with engine.connect() as conn:
                conn.execute(sa.text("SELECT name FROM users"))  # fast
                conn.execute(sa.text(f"SELECT sleep_ms(60) AS slow_{i}"))  # slow, a statement of its own
                conn.execute(sa.text("SELECT email FROM users"))  # fast
        except BaseException as error:
            errors.append(error)

    threads = [threading.Thread(target=work, args=(i,)) for i in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert errors == []
    events = sent.events()
    assert sorted(str(e["properties"]["statement"]) for e in events) == sorted(
        f"SELECT sleep_ms(?) AS slow_{i}" for i in range(8)
    )
    for event_ in events:
        assert 60 <= int(event_["properties"]["duration_ms"] or 0) < 2000
        assert str(event_["properties"]["caller"]).startswith("tests/test_sqlalchemy.py:")


class TestNeverBreaksTheApp:
    def test_a_track_that_raises_doesn_t_break_the_query(
        self, engine: sa.Engine, sent: Sent, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
    ) -> None:
        def broken(*_: Any, **__: Any) -> None:
            raise RuntimeError("track failed")

        monkeypatch.setattr(sent.analytics, "track", broken)
        instrument_engine(engine, sent.analytics, slow_ms=0)
        with caplog.at_level(logging.WARNING, logger="web_analytics"):
            assert run(engine, "SELECT name FROM users WHERE id = 1") == [("Ada",)]
            with pytest.raises(sa.exc.OperationalError):
                run(engine, "SELECT * FROM missing_table")
        assert "a query couldn't be reported (RuntimeError)" in caplog.text

    def test_something_that_isn_t_an_engine_is_ignored_with_a_warning(
        self, sent: Sent, caplog: pytest.LogCaptureFixture
    ) -> None:
        with caplog.at_level(logging.WARNING, logger="web_analytics"):
            stop = instrument_engine("sqlite://", sent.analytics)
        stop()
        assert "needs a SQLAlchemy Engine or AsyncEngine, not str" in caplog.text

    @pytest.mark.parametrize("slow_ms", [-1, float("nan"), "200", True])
    def test_an_unusable_slow_ms_warns_and_uses_200(
        self, engine: sa.Engine, sent: Sent, slow_ms: Any, caplog: pytest.LogCaptureFixture
    ) -> None:
        with caplog.at_level(logging.WARNING, logger="web_analytics"):
            stop = instrument_engine(engine, sent.analytics, slow_ms=slow_ms)
        assert "slow_ms must be a number of 0 or more, so 200 is used" in caplog.text
        [instrumentation] = wa_sqlalchemy._registry[engine]
        assert instrumentation.slow_ms == 200
        stop()


class TestOptionalDependency:
    def run_python(self, code: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, "-c", code],
            cwd=REPO / "packages" / "py-sdk",
            capture_output=True,
            text=True,
            timeout=30,
        )

    def test_importing_web_analytics_never_imports_sqlalchemy(self) -> None:
        result = self.run_python("import sys, web_analytics; assert 'sqlalchemy' not in sys.modules")
        assert result.returncode == 0, result.stderr

    def test_without_sqlalchemy_web_analytics_works_and_the_add_on_says_what_to_install(self) -> None:
        # sys.modules[name] = None makes "import name" fail, as if it weren't installed.
        result = self.run_python(
            "import sys; sys.modules['sqlalchemy'] = None\n"
            "from web_analytics import Analytics\n"
            "Analytics()\n"
            "try:\n"
            "    import web_analytics.sqlalchemy\n"
            "except ImportError as error:\n"
            "    print(error)\n"
        )
        assert result.returncode == 0, result.stderr
        assert 'install "web-analytics-sdk[sqlalchemy]"' in result.stdout
