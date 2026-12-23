"""Against the real stub collector, started with uv from stub-collector/."""

from __future__ import annotations

import json
import logging
import urllib.request

import pytest
from web_analytics import Analytics


def stored_events(endpoint: str) -> list[dict[str, object]]:
    with urllib.request.urlopen(f"{endpoint}/debug/events", timeout=5) as response:
        body = json.loads(response.read())
    events: list[dict[str, object]] = body["events"] if isinstance(body, dict) else body
    return events


def test_the_stub_stores_a_server_event(stub: str) -> None:
    analytics = Analytics(stub, "wk_test")
    analytics.track("email_send_failed", user_id="u_123", properties={"error_type": "smtp_refused"})
    assert analytics.flush(timeout=5)

    stored = [event for event in stored_events(stub) if event["name"] == "email_send_failed"]
    assert len(stored) == 1
    assert stored[0]["source"] == "server"
    assert stored[0]["user_id"] == "u_123"
    assert stored[0]["session_id"] is None


def test_a_wrong_write_key_stops_sending(stub: str, caplog: pytest.LogCaptureFixture) -> None:
    analytics = Analytics(stub, "wk_wrong")
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track("job_finished")
        assert not analytics.flush(timeout=5)
    assert "answered 401" in caplog.text
    assert not analytics.enabled


def test_an_unreachable_collector_never_raises(caplog: pytest.LogCaptureFixture) -> None:
    analytics = Analytics("http://127.0.0.1:9", "wk_test")
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track("job_finished")
        assert not analytics.flush(timeout=0.5)
    assert "couldn't be reached" in caplog.text
