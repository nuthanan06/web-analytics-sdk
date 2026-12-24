from __future__ import annotations

import logging

import pytest
from web_analytics import Analytics
from web_analytics.testing import MemoryTransport


def sends(analytics: Analytics, transport: MemoryTransport) -> bool:
    analytics.track("job_finished")
    analytics.flush(timeout=5)
    return len(transport.events) == 1


def test_reads_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANALYTICS_ENDPOINT", "https://collector.test/")
    monkeypatch.setenv("ANALYTICS_WRITE_KEY", "wk_env")
    transport = MemoryTransport()
    analytics = Analytics(transport=transport)
    assert sends(analytics, transport)
    assert transport.requests[0].url == "https://collector.test/v1/batch"
    assert transport.requests[0].write_key == "wk_env"


def test_arguments_win_over_the_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANALYTICS_ENDPOINT", "https://env.test")
    monkeypatch.setenv("ANALYTICS_WRITE_KEY", "wk_env")
    transport = MemoryTransport()
    analytics = Analytics("https://args.test/base//", "wk_args", transport=transport)
    assert sends(analytics, transport)
    assert transport.requests[0].url == "https://args.test/base/v1/batch"
    assert transport.requests[0].write_key == "wk_args"


def test_missing_settings_warn_once_and_do_nothing(caplog: pytest.LogCaptureFixture) -> None:
    transport = MemoryTransport()
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        first = Analytics(transport=transport)
        second = Analytics(transport=transport)
        first.track("job_finished")
        second.track("job_finished")
    assert transport.requests == []
    assert not first.enabled
    assert [record.getMessage() for record in caplog.records] == [
        "endpoint is missing (set ANALYTICS_ENDPOINT or pass endpoint=); write key is missing "
        "(set ANALYTICS_WRITE_KEY or pass write_key=). Analytics is turned off."
    ]


@pytest.mark.parametrize(
    ("endpoint", "write_key", "problem"),
    [
        ("collector.test", "wk", "endpoint must be an http(s) URL"),
        ("ftp://collector.test", "wk", "endpoint must be an http(s) URL"),
        ("http://[bad", "wk", "endpoint must be an http(s) URL"),
        ("https://collector.test?x=1", "wk", "can't have a query string"),
        ("undefined", "wk", "endpoint is missing"),
        ("https://collector.test", "wk_test\n", "write key has spaces, line breaks"),
        ("https://collector.test", "  ", "write key is missing"),
    ],
)
def test_unusable_settings_turn_it_off(
    endpoint: str, write_key: str, problem: str, caplog: pytest.LogCaptureFixture
) -> None:
    transport = MemoryTransport()
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics = Analytics(endpoint, write_key, transport=transport)
    assert not sends(analytics, transport)
    assert problem in caplog.text
