"""What the SQLAlchemy add-on sends about a statement: cleaning, statement_id, operation, caller and
the rate limit. Plain functions, so these run without SQLAlchemy."""

from __future__ import annotations

import subprocess
import sys

import pytest
from web_analytics import _sql
from web_analytics._sql import RateLimit, caller, clean_sql, cut, operation, statement_id


class TestCleanSql:
    @pytest.mark.parametrize(
        ("sql", "cleaned"),
        [
            # Literals become ?
            ("SELECT * FROM users WHERE email = 'ada@example.com'", "SELECT * FROM users WHERE email = ?"),
            (
                "SELECT * FROM t WHERE a = 'it''s' AND b = E'x' AND c = N'y'",
                "SELECT * FROM t WHERE a = ? AND b = ? AND c = ?",
            ),
            ("SELECT 42, 1.5, .5, 2e10, 1.5E-3, 0xFF, -7", "SELECT ?, ?, ?, ?, ?, ?, -?"),
            ("SELECT $$secret$$, $tag$secret$tag$", "SELECT ?, ?"),
            # Postgres E'' strings take backslash escapes: \' doesn't end them
            ("SELECT E'O\\'Brien secret Smith'", "SELECT ?"),
            ("SELECT e'a\\\\' AS x, E'it''s' AS y", "SELECT ? AS x, ? AS y"),
            ("SELECT E'unterminated \\'secret", "SELECT ?"),
            ("SELECT E'ends in a backslash\\", "SELECT ?"),
            # Numbers run through _ separators, hex, octal and binary, and letters stuck to them
            ("SELECT 123_456_789, 0x1F, 0o17, 0b101, 1_000.5e-3, 12abc", "SELECT ?, ?, ?, ?, ?, ?"),
            # Comments go
            ("SELECT 1 -- ada@example.com\nFROM t", "SELECT ? FROM t"),
            ("SELECT /* ada@example.com */ 1", "SELECT ?"),
            ("SELECT /* a\nmultiline\ncomment */ 1", "SELECT ?"),
            # Postgres comments nest
            ("SELECT 1 /* a /* b */ ada lovelace */", "SELECT ?"),
            ("SELECT /* /* /* ada */ */ lovelace */ 1 FROM t", "SELECT ? FROM t"),
            ("SELECT /**/ 1, /*/ ada */ 2", "SELECT ?, ?"),
            # Whitespace collapses
            ("SELECT  a,\n\tb\r\n  FROM   t  ", "SELECT a, b FROM t"),
            # IN lists of literals or placeholders shorten
            ("WHERE id IN (1, 2, 3)", "WHERE id IN (?)"),
            ("WHERE id in ('a','b')", "WHERE id in (?)"),
            ("WHERE id IN (?, ?, ?, ?)", "WHERE id IN (?)"),
            ("WHERE id IN (:id_1, :id_2)", "WHERE id IN (?)"),
            ("WHERE id IN (%(id_1)s, %(id_2)s)", "WHERE id IN (?)"),
            ("WHERE id IN ($1, $2)", "WHERE id IN (?)"),
            # ...with the casts asyncpg and psycopg add, negative numbers, and one item
            ("WHERE id IN ($1::INTEGER, $2::INTEGER)", "WHERE id IN (?)"),
            ("WHERE id IN (%(id_1_1)s::INTEGER, %(id_1_2)s::INTEGER)", "WHERE id IN (?)"),
            ("WHERE x IN ($1::VARCHAR(255), $2::VARCHAR(255))", "WHERE x IN (?)"),
            (
                "WHERE t IN ($1::TIMESTAMP WITHOUT TIME ZONE, $2::TIMESTAMP WITHOUT TIME ZONE)",
                "WHERE t IN (?)",
            ),
            ("WHERE x IN ($1::INTEGER[], $2::INTEGER[])", "WHERE x IN (?)"),
            ("WHERE id IN (-1, 2, -3)", "WHERE id IN (?)"),
            ("WHERE id IN ($1::INTEGER)", "WHERE id IN (?)"),
            ("WHERE id IN (7)", "WHERE id IN (?)"),
            # Multi-row VALUES keeps its first row
            (
                "INSERT INTO t (a) VALUES ($1::INTEGER, $2::VARCHAR), ($3::INTEGER, $4::VARCHAR) RETURNING x",
                "INSERT INTO t (a) VALUES (?::INTEGER, ?::VARCHAR) RETURNING x",
            ),
            ("INSERT INTO t VALUES (1, 'a'), (2, 'b'), (3, now())", "INSERT INTO t VALUES (?, ?)"),
            ("insert into t values (:a_0, :b_0),(:a_1, :b_1)", "insert into t values (:a_0, :b_0)"),
            ("WHERE id IN (SELECT id FROM t)", "WHERE id IN (SELECT id FROM t)"),
            # $1 becomes ? (a longer IN list renumbers everything after it); other placeholders,
            # casts and names stay
            (
                "WHERE a = ? AND b = $1 AND c = :name AND d = %(d)s AND e = %s AND f = $12",
                "WHERE a = ? AND b = ? AND c = :name AND d = %(d)s AND e = %s AND f = ?",
            ),
            (
                "SELECT x::int, y::text FROM table_2 JOIN t3 ON t3.id2 = table_2.id",
                "SELECT x::int, y::text FROM table_2 JOIN t3 ON t3.id2 = table_2.id",
            ),
            ('SELECT "col 1", "a""b", `x2` FROM "t 2"', 'SELECT "col 1", "a""b", `x2` FROM "t 2"'),
            # Unterminated strings and comments are dropped to the end
            ("INSERT INTO t VALUES ('ada@example.com", "INSERT INTO t VALUES (?"),
            ("SELECT 1 /* ada@example.com", "SELECT ?"),
            ("SELECT $$ada@example.com", "SELECT ?"),
        ],
    )
    def test_cleans(self, sql: str, cleaned: str) -> None:
        assert clean_sql(sql) == cleaned

    def test_double_quotes_are_strings_for_sqlite(self) -> None:
        sql = 'SELECT "name" FROM users WHERE email = "ada@example.com"'
        assert clean_sql(sql) == sql  # names, in Postgres
        assert clean_sql(sql, double_quoted_strings=True) == "SELECT ? FROM users WHERE email = ?"
        assert _sql.DOUBLE_QUOTED_STRINGS == {"postgresql": False, "sqlite": True}

    @pytest.mark.parametrize(
        "variants",
        [
            [  # A longer IN list renumbers the placeholders after it
                "SELECT * FROM t WHERE id IN ($1::INTEGER) AND name = $2::VARCHAR",
                "SELECT * FROM t WHERE id IN ($1::INTEGER, $2::INTEGER) AND name = $3::VARCHAR",
                "SELECT * FROM t WHERE id IN ($1::INTEGER, $2::INTEGER, $3::INTEGER) AND name = $4::VARCHAR",
            ],
            [  # A bulk insert of any size
                "INSERT INTO t (a, b) VALUES ($1::INTEGER, $2::VARCHAR) RETURNING t.id",
                "INSERT INTO t (a, b) VALUES ($1::INTEGER, $2::VARCHAR), ($3::INTEGER, $4::VARCHAR) "
                "RETURNING t.id",
                "INSERT INTO t (a, b) VALUES "
                + ", ".join(f"(${2 * i + 1}::INTEGER, ${2 * i + 2}::VARCHAR)" for i in range(50))
                + " RETURNING t.id",
            ],
        ],
    )
    def test_one_statement_id_whatever_the_list_length(self, variants: list[str]) -> None:
        assert len({statement_id(clean_sql(sql)) for sql in variants}) == 1

    @pytest.mark.parametrize(
        ("sql", "secret"),
        [
            ("SELECT E'O\\'Brien secret Smith'", "secret"),
            ("SELECT 1 /* a /* b */ ada lovelace */", "lovelace"),
            ("SELECT 123_456_789", "456"),
        ],
    )
    def test_the_reported_leaks_are_closed(self, sql: str, secret: str) -> None:
        assert secret not in clean_sql(sql)

    @pytest.mark.parametrize(
        "sql",
        [
            "x IN (" + ", ".join(["?"] * 20_000) + ")",
            "$a$ " * 8_000,
            "/*" * 16_000,
            "'" * 50_000,
            "a" * 200_000,
            "SELECT " + "1, " * 50_000,
            "VALUES " + "(?, ?), " * 10_000,
            "x IN (" + "?, " * 20_000,  # never closed: a backtracking regex takes 2^n here
            "x IN (" + "-?::A B C(?)[], " * 3_000,
            "/* " * 5_000 + "*/ " * 5_000,
            "E'\\" * 20_000,
        ],
    )
    def test_stays_fast_on_huge_or_hostile_sql(self, sql: str) -> None:
        # In a child process: a regex that backtracks can't be interrupted, so in this process it
        # would hang the test run instead of failing it.
        code = (
            "import sys, time; from web_analytics._sql import clean_sql; sql = sys.stdin.read(); "
            "started = time.perf_counter(); clean_sql(sql); print(time.perf_counter() - started)"
        )
        try:
            result = subprocess.run(
                [sys.executable, "-c", code],
                input=sql,
                capture_output=True,
                text=True,
                timeout=10,
                check=True,
            )
        except subprocess.TimeoutExpired:
            pytest.fail("clean_sql() took over 10 seconds")
        assert float(result.stdout) < 0.1

    def test_cleans_only_the_first_16_kb(self) -> None:
        sql = "SELECT a FROM t WHERE " + "a = 1 AND " * 2_000
        assert len(sql) > _sql.MAX_INPUT_CHARS
        assert clean_sql(sql + "secret = 'x'") == clean_sql(sql)


def test_statement_id_is_short_stable_and_follows_the_cleaned_sql() -> None:
    first = statement_id(clean_sql("SELECT * FROM t WHERE id = 1"))
    assert first == statement_id(clean_sql("SELECT  *  FROM t WHERE id = 2 -- another id"))
    assert len(first) == 12 and int(first, 16) >= 0  # 12 hex characters
    assert first != statement_id(clean_sql("SELECT * FROM u WHERE id = 1"))
    # The same in every process: a fixed value, not Python's per-process hash().
    assert statement_id("SELECT ?") == "b28006e4549a"


def test_cut_keeps_the_schema_limit() -> None:
    assert cut("x" * 1024) == "x" * 1024
    assert cut("x" * 5000) == "x" * 1021 + "..."


@pytest.mark.parametrize(
    ("sql", "kind"),
    [
        ("SELECT 1", "select"),
        ("  insert into t values (?)", "insert"),
        ("UPDATE t SET a = ?", "update"),
        ("DELETE FROM t", "delete"),
        ("WITH a AS (SELECT 1), b AS (SELECT 2) DELETE FROM t", "delete"),
        ("WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n FROM r) SELECT * FROM r", "select"),
        ("(SELECT 1) UNION (SELECT 2)", "select"),
        ("CREATE TABLE t (id INTEGER)", "other"),
        ("PRAGMA foreign_keys", "other"),
        ("", "other"),
    ],
)
def test_operation(sql: str, kind: str) -> None:
    assert operation(clean_sql(sql)) == kind


def test_caller_is_this_file_and_line() -> None:
    line = sys._getframe().f_lineno + 1
    where = caller()
    assert where == f"tests/test_sql.py:{line}"


@pytest.mark.parametrize(
    ("filename", "shown"),
    [
        ("/home/ada/.venv/lib/python3.12/site-packages/app_lib/db.py", "app_lib/db.py"),
        ("/home/ada/elsewhere/secret_project/db.py", "db.py"),
    ],
)
def test_caller_paths_never_show_a_home_directory(filename: str, shown: str) -> None:
    assert _sql._short_path(filename) == shown


class TestRateLimit:
    def test_allows_one_report_a_minute_per_name_and_statement_and_counts_the_rest(self) -> None:
        now = [0.0]
        limit = RateLimit(clock=lambda: now[0])
        assert limit.allow("db_query_slow", "a") == 0
        assert limit.allow("db_query_slow", "a") is None
        assert limit.allow("db_query_slow", "a") is None
        assert limit.allow("db_query_failed", "a") == 0  # another event name
        assert limit.allow("db_query_slow", "b") == 0  # another statement
        now[0] = 59.9
        assert limit.allow("db_query_slow", "a") is None
        now[0] = 60.0
        assert limit.allow("db_query_slow", "a") == 3
        assert limit.allow("db_query_slow", "a") is None

    def test_remembers_a_bounded_number_of_statements(self) -> None:
        limit = RateLimit(size=3, clock=lambda: 0.0)
        for statement in "abcd":
            assert limit.allow("db_query_slow", statement) == 0
        assert len(limit._seen) == 3
        assert limit.allow("db_query_slow", "a") == 0  # the oldest was forgotten
        assert limit.allow("db_query_slow", "d") is None
