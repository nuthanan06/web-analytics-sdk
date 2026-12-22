"""The stub follows the collector contract: POST /v1/batch and its responses."""

from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from stub_collector import StubConfig

from .conftest import BATCH, BATCH_RESPONSE, EVENT, WRITE_KEY, make_batch, make_event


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


def test_server_event_with_nulls_is_accepted(post_batch: Callable[..., Any]) -> None:
    event = make_event(
        source="server",
        name="email_send_failed",
        user_id=None,
        session_id=None,
        target_type=None,
        target_id=None,
        page=None,
        context={"sdk_version": "0.0.0"},
        properties={"error_type": "smtp_recipient_refused", "retry_after": None},
    )
    EVENT.validate(event)
    assert post_batch(make_batch([event])).json()["accepted"] == 1


def test_received_at_from_the_sender_is_overwritten(
    post_batch: Callable[..., Any], client: TestClient
) -> None:
    post_batch(make_batch([make_event(received_at="2000-01-01T00:00:00Z")]))
    assert client.get("/debug/events").json()["events"][0]["received_at"] != "2000-01-01T00:00:00Z"


def test_unknown_fields_are_ignored_and_not_stored(
    post_batch: Callable[..., Any], client: TestClient
) -> None:
    """A newer SDK's extra fields must not get its events rejected by an older collector."""
    event = make_event(locale="en-CA", email="ada@example.com")
    event["context"] = {**event["context"], "screen_dpi": 2, "traits": {"role": "admin", "plan": "pro"}}

    response = post_batch(make_batch([event], compression="none")).json()

    assert response == {"accepted": 1, "duplicates": 0, "rejected": []}
    stored = client.get("/debug/events").json()["events"][0]
    assert "locale" not in stored and "email" not in stored
    assert "screen_dpi" not in stored["context"]
    assert stored["context"]["traits"] == {"role": "admin"}
    EVENT.validate(stored)


def test_events_are_stored_as_sent(post_batch: Callable[..., Any], client: TestClient) -> None:
    event = make_event()
    post_batch(make_batch([event]))
    stored = client.get("/debug/events").json()["events"][0]
    assert {k: v for k, v in stored.items() if k != "received_at"} == event


def test_clock_skew_is_not_a_rejection(post_batch: Callable[..., Any]) -> None:
    """A timestamp later than sent_at means the clock moved; the collector corrects, never rejects."""
    event = make_event(timestamp="2026-12-22T15:00:00Z")
    assert post_batch(make_batch([event])).json()["accepted"] == 1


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


# ── Per-event rejections: one bad event doesn't sink the batch ──────────────────────────────

REJECTIONS: list[tuple[str, dict[str, Any], str]] = [
    ("missing field", {"event_id": None}, "bad_envelope"),
    ("unknown source", {"source": "mobile"}, "bad_envelope"),
    ("name not object_action", {"name": "Export"}, "bad_envelope"),
    ("page with query string", {"page": "/delegates?q=smith"}, "bad_envelope"),
    ("future schema version", {"schema_version": 2}, "bad_envelope"),
    ("numeric user id", {"user_id": 123}, "bad_envelope"),
    ("null app_version", {"context": {"sdk_version": "0.0.0", "app_version": None}}, "bad_envelope"),
    ("null viewport", {"context": {"sdk_version": "0.0.0", "viewport": None}}, "bad_envelope"),
    ("null traits", {"context": {"sdk_version": "0.0.0", "traits": None}}, "bad_envelope"),
    ("null traits.role", {"context": {"sdk_version": "0.0.0", "traits": {"role": None}}}, "bad_envelope"),
    ("timestamp without zone", {"timestamp": "2026-12-22T14:02:11"}, "bad_timestamp"),
    ("unix-number timestamp", {"timestamp": 1797948131}, "bad_timestamp"),
    ("nested property", {"properties": {"filters": {"status": "paid"}}}, "bad_property"),
    ("array property", {"properties": {"ids": [1, 2]}}, "bad_property"),
    ("property key not snake_case", {"properties": {"RowCount": 1}}, "bad_property"),
    ("email value", {"properties": {"recipient": "ada@example.com"}}, "personal_data"),
    ("email inside a value", {"properties": {"search_query": "invite jane.doe@uw.ca"}}, "personal_data"),
    ("email as target id", {"target_id": "ada@example.com"}, "personal_data"),
    ("email as user id", {"user_id": "ada@example.com"}, "personal_data"),
    ("email in page", {"page": "/users/ada@example.com"}, "personal_data"),
    ("percent-encoded email in page", {"page": "/users/ada%40example.com"}, "personal_data"),
]


@pytest.mark.parametrize(("case", "overrides", "reason"), REJECTIONS, ids=[r[0] for r in REJECTIONS])
def test_bad_event_is_rejected_alone(
    post_batch: Callable[..., Any], case: str, overrides: dict[str, Any], reason: str
) -> None:
    good, bad = make_event(), make_event(**overrides)
    if overrides.get("event_id", "") is None:
        del bad["event_id"]

    response = post_batch(make_batch([good, bad]))

    assert response.status_code == 200
    body = response.json()
    BATCH_RESPONSE.validate(body)
    assert body["accepted"] == 1
    assert [r["reason"] for r in body["rejected"]] == [reason], body["rejected"]
    assert body["rejected"][0]["event_id"] == bad.get("event_id")
    assert body["rejected"][0]["detail"]


def test_optional_context_fields_can_be_left_out(post_batch: Callable[..., Any]) -> None:
    """app_version, viewport, traits and traits.role may be missing, just not null."""
    events = [
        make_event(context={"sdk_version": "0.0.0"}),
        make_event(context={"sdk_version": "0.0.0", "traits": {}}),
    ]
    body = post_batch(make_batch(events)).json()
    assert body == {"accepted": 2, "duplicates": 0, "rejected": []}


def test_ordinary_properties_are_not_personal_data(post_batch: Callable[..., Any]) -> None:
    """Only email addresses are checked: key names, IDs and numbers pass."""
    properties = {
        "is_mobile": True,
        "email_verified": True,
        "phone_verified": False,
        "email_opt_in": True,
        "order_id": "12345678901234",
        "sent_ts": "1734750000",
        "day": "2026-12-22",
        "handle": "@ada",
    }
    assert post_batch(make_batch([make_event(properties=properties)])).json()["accepted"] == 1


def test_non_object_event_is_a_bad_envelope(post_batch: Callable[..., Any]) -> None:
    body = post_batch(make_batch(["csv_exported"])).json()
    assert body["rejected"] == [
        {"event_id": None, "reason": "bad_envelope", "detail": "event is not a JSON object"}
    ]


def test_oversized_event_is_a_bad_envelope(post_batch: Callable[..., Any]) -> None:
    event = make_event(properties={f"p{i}": "x" * 1000 for i in range(40)})
    body = post_batch(make_batch([event])).json()
    assert body["rejected"][0]["reason"] == "bad_envelope"
    assert "limit is 32768" in body["rejected"][0]["detail"]


def test_event_size_counts_utf8_bytes(post_batch: Callable[..., Any]) -> None:
    # 12 * 1000 "é" is 24,000 bytes of UTF-8 but 72,000 once JSON-escaped as \u00e9, so this
    # passes only if the limit counts UTF-8 bytes, as the SDKs do.
    under = make_event(properties={f"p{i}": "é" * 1000 for i in range(12)})
    over = make_event(properties={f"p{i}": "é" * 1000 for i in range(17)})
    body = post_batch(make_batch([under, over])).json()

    assert body["accepted"] == 1
    assert body["rejected"][0]["event_id"] == over["event_id"]
    assert body["rejected"][0]["reason"] == "bad_envelope"
    assert "limit is 32768" in body["rejected"][0]["detail"]


def test_unknown_event_when_a_tracking_plan_is_set(make_client: Callable[..., TestClient]) -> None:
    client = make_client(StubConfig(known_events=frozenset({"csv_exported"})))
    body = make_batch([make_event(), make_event(name="csv_exportd")])
    response = client.post("/v1/batch", json=body, headers={"X-Write-Key": WRITE_KEY}).json()

    assert response["accepted"] == 1
    assert response["rejected"][0]["reason"] == "unknown_event"
    assert response["rejected"][0]["detail"] == "csv_exportd is not in the tracking plan"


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


def test_property_rejections_name_the_key(post_batch: Callable[..., Any]) -> None:
    nested = post_batch(make_batch([make_event(properties={"filters": {"status": "paid"}})])).json()
    bad_key = post_batch(make_batch([make_event(properties={"RowCount": 1})])).json()
    long = post_batch(make_batch([make_event(properties={"note": "x" * 1025})])).json()

    assert nested["rejected"][0]["detail"].startswith("properties.filters: values must be")
    assert bad_key["rejected"][0]["detail"].startswith("properties.RowCount: keys must be snake_case")
    assert long["rejected"][0]["reason"] == "bad_property"
