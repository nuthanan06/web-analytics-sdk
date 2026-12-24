from __future__ import annotations

import logging
import time
from datetime import datetime
from typing import Any

import pytest
from web_analytics import Analytics, TransportRequest, TransportResponse, __version__
from web_analytics.testing import MemoryTransport

from .conftest import assert_matches_schema


class FlushingAnalytics(Analytics):
    """Flushes after each track(), so a test can look at what was sent straight away."""

    def track(self, name: str, **kwargs: Any) -> None:
        super().track(name, **kwargs)
        self.flush(timeout=5)


def client(transport: MemoryTransport) -> Analytics:
    return FlushingAnalytics("https://collector.test", "wk_test", transport=transport)


def test_sends_a_server_event() -> None:
    transport = MemoryTransport()
    client(transport).track(
        "email_send_failed",
        user_id="u_123",
        target={"type": "delegate", "id": "d_456"},
        properties={"error_type": "smtp_recipient_refused", "attempt": 2},
    )

    [request] = transport.requests
    [event] = request.batch["events"]
    assert_matches_schema(event)
    assert {key: value for key, value in event.items() if key not in ("event_id", "timestamp")} == {
        "name": "email_send_failed",
        "source": "server",
        "user_id": "u_123",
        "session_id": None,
        "target_type": "delegate",
        "target_id": "d_456",
        "page": None,
        "schema_version": 1,
        "context": {"sdk_version": __version__},
        "properties": {"error_type": "smtp_recipient_refused", "attempt": 2},
    }
    assert event["timestamp"].endswith("Z")
    datetime.fromisoformat(event["timestamp"])
    datetime.fromisoformat(request.batch["sent_at"])


def test_each_event_has_its_own_id() -> None:
    transport = MemoryTransport()
    analytics = client(transport)
    analytics.track("job_finished")
    analytics.track("job_finished")
    assert len({event["event_id"] for event in transport.events}) == 2


def test_properties_are_copied() -> None:
    transport = MemoryTransport(lambda request: TransportResponse(200))
    properties: dict[str, Any] = {"count": 1}
    client(transport).track("job_finished", properties=properties)
    properties["count"] = 2
    assert transport.events[0]["properties"] == {"count": 1}


@pytest.mark.parametrize(
    "user_id",
    ["", "u" * 129, "ada@example.com", 123],
)
def test_an_unusable_user_id_is_left_out(user_id: Any, caplog: pytest.LogCaptureFixture) -> None:
    transport = MemoryTransport()
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        client(transport).track("job_finished", user_id=user_id)
    assert transport.events[0]["user_id"] is None
    assert "sent without its user_id" in caplog.text
    assert "ada@" not in caplog.text


@pytest.mark.parametrize("value", [float("nan"), float("inf"), b"bytes", {1, 2}])
def test_python_values_json_can_t_hold_drop_the_event(value: object) -> None:
    transport = MemoryTransport()
    client(transport).track("job_finished", properties={"value": value})  # type: ignore[dict-item]
    assert transport.requests == []


def test_a_non_string_key_drops_the_event() -> None:
    transport = MemoryTransport()
    client(transport).track("job_finished", properties={1: "x"})  # type: ignore[dict-item]
    assert transport.requests == []


def test_lengths_count_characters_as_the_schema_does() -> None:
    transport = MemoryTransport()
    client(transport).track("search_submitted", properties={"query": "😀" * 1024})
    assert len(transport.events) == 1


def test_never_raises_whatever_it_is_given(caplog: pytest.LogCaptureFixture) -> None:
    transport = MemoryTransport()
    analytics = client(transport)
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track(None)  # type: ignore[arg-type]
        analytics.track("job_finished", properties="nope")  # type: ignore[arg-type]
        analytics.track("job_finished", target="delegate")  # type: ignore[arg-type]
        analytics.track("job_finished", target={"type": "delegate"})  # type: ignore[arg-type]
    assert [event["target_id"] for event in transport.events] == [None, None]


def test_warns_once_per_problem(caplog: pytest.LogCaptureFixture) -> None:
    analytics = client(MemoryTransport())
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        for _ in range(5):
            analytics.track("BadName")
    assert len(caplog.records) == 1


def test_rejects_a_very_long_name_quickly(caplog: pytest.LogCaptureFixture) -> None:
    # The email search used to run on the whole name: 100,000 characters took about 10 seconds.
    analytics = client(MemoryTransport())
    started = time.perf_counter()
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track("A" * 100_000)
        analytics.track(f"{'a' * 60} ada.lovelace@example.com {'a' * 100_000}")
    assert time.perf_counter() - started < 1
    assert len(caplog.records) == 2
    assert "ada" not in caplog.text


def test_warnings_never_hold_an_email(caplog: pytest.LogCaptureFixture) -> None:
    analytics = client(MemoryTransport())
    with caplog.at_level(logging.DEBUG, logger="web_analytics"):
        analytics.track("ada@example.com")
        analytics.track("job_finished", properties={"ada@example.com": 1})
        analytics.track("job_finished", properties={"note": "ada@example.com"})
        analytics.track("job_finished", target={"type": "delegate", "id": "ada@example.com"})
    assert len(caplog.records) == 4
    assert "ada@" not in caplog.text


def test_never_raises_when_sending_fails(caplog: pytest.LogCaptureFixture) -> None:
    def fail(request: TransportRequest) -> TransportResponse:
        raise ConnectionRefusedError("refused")

    analytics = Analytics("https://collector.test", "wk_test", transport=MemoryTransport(fail))
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track("job_finished")
        assert not analytics.flush(timeout=0.2)
    assert "couldn't be reached (ConnectionRefusedError)" in caplog.text


def test_never_raises_on_an_unexpected_error(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    analytics = client(MemoryTransport())

    def broken(*args: object) -> None:
        raise RuntimeError("bug")

    monkeypatch.setattr(analytics, "_prepare", broken)
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track("job_finished")
    assert "track() failed (RuntimeError)" in caplog.text


@pytest.mark.parametrize("status", [400, 413, 418])
def test_a_status_resending_can_t_fix_drops_the_event(status: int, caplog: pytest.LogCaptureFixture) -> None:
    transport = MemoryTransport(lambda request: TransportResponse(status))
    analytics = Analytics("https://collector.test", "wk_test", transport=transport)
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track("job_finished")
        assert not analytics.flush(timeout=5)
        analytics.track("job_finished")
        assert not analytics.flush(timeout=5)
    assert len(transport.requests) == 2
    assert len(caplog.records) == 1
    assert f"the collector answered {status}" in caplog.text


def test_a_401_stops_sending(caplog: pytest.LogCaptureFixture) -> None:
    transport = MemoryTransport(lambda request: TransportResponse(401))
    analytics = client(transport)
    with caplog.at_level(logging.WARNING, logger="web_analytics"):
        analytics.track("job_finished")
        analytics.track("job_finished")
        assert not analytics.flush(timeout=1)
    assert len(transport.requests) == 1
    assert not analytics.enabled
    assert "bad write key" in caplog.text


def test_rejections_go_to_the_debug_log(caplog: pytest.LogCaptureFixture) -> None:
    def reject(request: TransportRequest) -> TransportResponse:
        event_id = request.batch["events"][0]["event_id"]
        rejection = {"event_id": event_id, "reason": "unknown_event", "detail": "not in the plan"}
        return TransportResponse(200, {"accepted": 0, "duplicates": 0, "rejected": [rejection]})

    with caplog.at_level(logging.DEBUG, logger="web_analytics"):
        client(MemoryTransport(reject)).track("job_finished")
    assert [(record.levelname, record.getMessage()) for record in caplog.records] == [
        ("DEBUG", "the collector rejected job_finished: unknown_event (not in the plan)")
    ]
