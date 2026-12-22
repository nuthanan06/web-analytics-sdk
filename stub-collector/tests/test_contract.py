"""The stub follows the collector contract: POST /v1/batch and its responses."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient

from .conftest import BATCH, BATCH_RESPONSE, EVENT, make_batch, make_event


def test_valid_batch_gets_the_contract_response(post_batch: Callable[..., Any], client: TestClient) -> None:
    events = [make_event(), make_event(name="delegate_updated", properties={})]
    body = make_batch(events)
    BATCH.validate(body)  # the test's own fixture follows the schema

    response = post_batch(body)

    assert response.status_code == 200
    BATCH_RESPONSE.validate(response.json())
    assert response.json() == {"accepted": 2, "duplicates": 0, "rejected": []}

    stored = client.get("/debug/events").json()["events"]
    assert [e["event_id"] for e in stored] == [e["event_id"] for e in events]
    for event in stored:
        EVENT.validate(event)
        assert event["received_at"].endswith("Z")


def test_received_at_from_the_sender_is_overwritten(
    post_batch: Callable[..., Any], client: TestClient
) -> None:
    post_batch(make_batch([make_event(received_at="2000-01-01T00:00:00Z")]))
    assert client.get("/debug/events").json()["events"][0]["received_at"] != "2000-01-01T00:00:00Z"


def test_duplicate_event_ids_are_counted_not_stored(
    post_batch: Callable[..., Any], client: TestClient
) -> None:
    event = make_event()
    first = post_batch(make_batch([event, event])).json()
    again = post_batch(make_batch([event])).json()

    assert (first["accepted"], first["duplicates"]) == (1, 1)
    assert (again["accepted"], again["duplicates"]) == (0, 1)
    assert len(client.get("/debug/events").json()["events"]) == 1


def test_events_dropped_is_recorded(post_batch: Callable[..., Any], client: TestClient) -> None:
    post_batch(make_batch([make_event()], events_dropped=7))
    assert client.get("/debug/events").json()["batches"][0]["events_dropped"] == 7


# ── Whole-request errors ────────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("key", [None, "wk_wrong"])
def test_bad_write_key_is_401(post_batch: Callable[..., Any], key: str | None) -> None:
    assert post_batch(make_batch([make_event()]), key=key).status_code == 401


@pytest.mark.parametrize(
    "body",
    [
        b"{not json",
        json.dumps({"events": []}),
        json.dumps(make_batch([], sent_at="yesterday")),
        json.dumps(make_batch({"not": "a list"})),
        # Python's json.dumps writes these by default, but they aren't JSON.
        json.dumps(make_batch([make_event(properties={"n": float("nan")})])),
        json.dumps(make_batch([make_event(properties={"n": float("inf")})])),
        json.dumps(make_batch([make_event(properties={"n": float("-inf")})])),
    ],
    ids=["not json", "no sent_at", "bad sent_at", "events not a list", "NaN", "Infinity", "-Infinity"],
)
def test_invalid_batch_is_400(post_batch: Callable[..., Any], body: bytes | str) -> None:
    response = post_batch(body)
    assert response.status_code == 400
    assert response.json()["error"] == "bad_batch"


def test_more_than_100_events_is_413(post_batch: Callable[..., Any]) -> None:
    assert post_batch(make_batch([make_event() for _ in range(101)])).status_code == 413


def test_body_over_500_kb_is_413(post_batch: Callable[..., Any]) -> None:
    padding = make_event(properties={f"p{i}": "x" * 1000 for i in range(30)})
    assert post_batch(make_batch([padding] * 20)).status_code == 413


def test_empty_batch_is_400(post_batch: Callable[..., Any]) -> None:
    """A sender with nothing queued sends nothing, so an empty batch is malformed."""
    response = post_batch(make_batch([]))
    assert response.status_code == 400
    assert response.json()["error"] == "bad_batch"
