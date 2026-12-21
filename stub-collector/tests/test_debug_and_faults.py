"""Test helpers: the /debug endpoints and fault injection."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from stub_collector import Fault, StubConfig

from .conftest import make_batch, make_event


def test_delete_debug_events_clears_storage_and_dedupe(
    post_batch: Callable[..., Any], client: TestClient
) -> None:
    event = make_event()
    post_batch(make_batch([event]))

    assert client.delete("/debug/events").status_code == 204
    assert client.get("/debug/events").json() == {"events": [], "batches": []}
    # The same event_id is new again after a reset.
    assert post_batch(make_batch([event])).json()["accepted"] == 1


@pytest.mark.parametrize("status", [401, 413, 429, 500])
def test_query_flag_fault(post_batch: Callable[..., Any], status: int) -> None:
    response = post_batch(make_batch([make_event()]), params={"fault": status})
    assert response.status_code == status


def test_unsupported_query_fault_is_400(post_batch: Callable[..., Any]) -> None:
    assert post_batch(make_batch([]), params={"fault": "418"}).status_code == 400


def test_429_fault_sends_retry_after(post_batch: Callable[..., Any], client: TestClient) -> None:
    client.post("/debug/fault", json={"status": 429, "retry_after": 3})
    response = post_batch(make_batch([make_event()]))
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "3"


def test_runtime_fault_fails_n_times_then_recovers(
    post_batch: Callable[..., Any], client: TestClient
) -> None:
    event = make_event()
    assert client.post("/debug/fault", json={"status": 500, "times": 2}).status_code == 204

    statuses = [post_batch(make_batch([event])).status_code for _ in range(3)]

    assert statuses == [500, 500, 200]
    # The failed attempts stored nothing, so the retry is accepted, not a duplicate.
    assert len(client.get("/debug/events").json()["events"]) == 1


def test_runtime_fault_can_be_cleared(post_batch: Callable[..., Any], client: TestClient) -> None:
    client.post("/debug/fault", json={"status": 500})
    client.delete("/debug/fault")
    assert post_batch(make_batch([])).status_code == 200


def test_env_fault_fails_every_request(make_client: Callable[..., TestClient]) -> None:
    client = make_client(StubConfig(fault=Fault(status=500)))
    statuses = [client.post("/v1/batch", json=make_batch([])).status_code for _ in range(3)]
    assert statuses == [500, 500, 500]


def test_config_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STUB_WRITE_KEYS", "wk_a, wk_b")
    monkeypatch.setenv("STUB_KNOWN_EVENTS", "csv_exported,delegate_updated")
    monkeypatch.setenv("STUB_FAULT", "429")
    config = StubConfig.from_env()
    assert config.write_keys == frozenset({"wk_a", "wk_b"})
    assert config.known_events == frozenset({"csv_exported", "delegate_updated"})
    assert config.fault == Fault(status=429)


def test_cors_preflight_allows_the_browser_sdk(client: TestClient) -> None:
    response = client.options(
        "/v1/batch",
        headers={
            "Origin": "http://localhost:3000",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-write-key",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "*"
