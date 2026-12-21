"""Fault injection: making POST /v1/batch fail on demand, for testing the SDKs' retries."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from stub_collector import Fault, StubConfig

from .conftest import make_batch, make_event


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
    assert post_batch(make_batch([make_event()])).status_code == 200


def test_env_fault_fails_every_request(make_client: Callable[..., TestClient]) -> None:
    client = make_client(StubConfig(fault=Fault(status=500)))
    statuses = [client.post("/v1/batch", json=make_batch([])).status_code for _ in range(3)]
    assert statuses == [500, 500, 500]


def test_fault_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STUB_FAULT", "429")
    assert StubConfig.from_env().fault == Fault(status=429)
