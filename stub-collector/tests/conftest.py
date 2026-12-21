from __future__ import annotations

import json
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from stub_collector import StubConfig, create_app

SCHEMA_DIR = Path(__file__).resolve().parents[2] / "schema"
WRITE_KEY = "wk_test"
SENT_AT = "2026-12-22T14:02:15Z"


def _contract_validator(ref: str) -> Draft202012Validator:
    """A validator for one definition, checked against the real JSON Schema files in schema/."""
    resources = []
    for path in SCHEMA_DIR.glob("*.schema.json"):
        schema = json.loads(path.read_text())
        resources.append((schema["$id"], Resource.from_contents(schema)))
    registry = Registry().with_resources(resources)
    base = "https://github.com/nuthanan06/web-analytics-sdk/schema/"
    return Draft202012Validator(
        {"$ref": base + ref},
        registry=registry,
        format_checker=Draft202012Validator.FORMAT_CHECKER,
    )


ENVELOPE = _contract_validator("envelope.schema.json")
BATCH = _contract_validator("collector.schema.json#/$defs/Batch")
BATCH_RESPONSE = _contract_validator("collector.schema.json#/$defs/BatchResponse")


def make_event(**overrides: Any) -> dict[str, Any]:
    """A valid browser event; pass fields to override them."""
    event: dict[str, Any] = {
        "event_id": str(uuid.uuid4()),
        "name": "csv_exported",
        "source": "client",
        "user_id": "8b0c9a52-5f0e-4e9b-9c39-6a1d4f0e2b11",
        "session_id": str(uuid.uuid4()),
        "target_type": "delegate",
        "target_id": "d_456",
        "page": "/delegates",
        "timestamp": "2026-12-22T14:02:11.120Z",
        "schema_version": 1,
        "context": {
            "sdk_version": "0.0.0",
            "app_version": "1.4.2",
            "viewport": {"width": 1440, "height": 900},
            "traits": {"role": "admin"},
        },
        "properties": {"row_count": 42, "format": "csv", "filtered": True, "note": None},
    }
    event.update(overrides)
    return event


def make_batch(events: Any, **overrides: Any) -> dict[str, Any]:
    return {"sent_at": SENT_AT, "events_dropped": 0, "events": events, **overrides}


@pytest.fixture
def make_client() -> Iterator[Callable[..., TestClient]]:
    clients: list[TestClient] = []

    def build(config: StubConfig | None = None) -> TestClient:
        client = TestClient(create_app(config or StubConfig()))
        clients.append(client)
        return client

    yield build
    for client in clients:
        client.close()


@pytest.fixture
def client(make_client: Callable[..., TestClient]) -> TestClient:
    return make_client()


@pytest.fixture
def post_batch(client: TestClient) -> Callable[..., Any]:
    def post(body: Any, *, key: str | None = WRITE_KEY, **kwargs: Any) -> Any:
        headers = {"X-Write-Key": key} if key else {}
        if isinstance(body, (bytes, str)):
            return client.post(
                "/v1/batch", content=body, headers={**headers, "Content-Type": "application/json"}, **kwargs
            )
        return client.post("/v1/batch", json=body, headers=headers, **kwargs)

    return post
