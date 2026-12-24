"""The track() cases in shared-tests/track-cases.json, which the browser SDK runs too."""

from __future__ import annotations

import json
from typing import Any

import pytest
from web_analytics import Analytics
from web_analytics.testing import MemoryTransport

from .conftest import REPO, assert_matches_schema

CASES: list[dict[str, Any]] = json.loads((REPO / "shared-tests" / "track-cases.json").read_text())["cases"]


@pytest.mark.parametrize("case", CASES, ids=[case["description"] for case in CASES])
def test_shared_case(case: dict[str, Any]) -> None:
    transport = MemoryTransport()
    analytics = Analytics("https://collector.test", "wk_test", transport=transport)
    call = case["track"]

    analytics.track(call["name"], target=call.get("target"), properties=call.get("properties"))
    analytics.flush(timeout=5)

    expected = dict(case["expect"])
    if not expected.pop("sent"):
        assert transport.events == []
        return
    [event] = transport.events
    assert_matches_schema(event)
    fields: dict[str, Any] = dict(event)
    for field, value in expected.items():
        assert fields[field] == value, field
