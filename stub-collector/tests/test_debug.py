"""Test helpers and HTTP plumbing: the /debug endpoints, configuration and CORS."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from stub_collector import StubConfig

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


def test_debug_page_reads_the_stored_events(client: TestClient) -> None:
    response = client.get("/debug")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/html")
    assert 'fetch("/debug/events"' in response.text
    # Event data comes from the app under test, so the page never parses it as HTML.
    assert "innerHTML" not in response.text.replace("never innerHTML", "")


def test_config_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("STUB_WRITE_KEYS", "wk_a, wk_b")
    monkeypatch.setenv("STUB_KNOWN_EVENTS", "csv_exported,delegate_updated")
    config = StubConfig.from_env()
    assert config.write_keys == frozenset({"wk_a", "wk_b"})
    assert config.known_events == frozenset({"csv_exported", "delegate_updated"})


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
