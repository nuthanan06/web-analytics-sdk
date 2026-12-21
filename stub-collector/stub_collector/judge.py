"""Judges each event in a batch on its own, as the collector contract requires."""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from pydantic import ValidationError

from .generated.envelope_schema import Envelope
from .personal_data import PersonalDataRules

MAX_EVENT_BYTES = 32 * 1024
# An event can't happen after the batch carrying it was sent; allow for rounding.
SENT_AT_TOLERANCE = timedelta(seconds=1)

# When one event breaks several rules, report the most basic problem first.
_REASON_BY_FIELD = {"timestamp": "bad_timestamp", "properties": "bad_property"}
_REASON_PRIORITY = ("bad_envelope", "bad_timestamp", "bad_property")


@dataclass(frozen=True)
class Rejected:
    event_id: str | None
    reason: str
    detail: str

    def to_json(self) -> dict[str, Any]:
        return {"event_id": self.event_id, "reason": self.reason, "detail": self.detail}


@dataclass(frozen=True)
class Accepted:
    event_id: str
    event: dict[str, Any]


def judge(
    raw: Any,
    *,
    sent_at: datetime,
    rules: PersonalDataRules,
    known_events: frozenset[str] | None,
) -> Accepted | Rejected:
    event_id = raw.get("event_id") if isinstance(raw, dict) else None
    event_id = event_id if isinstance(event_id, str) else None

    if not isinstance(raw, dict):
        return Rejected(None, "bad_envelope", "event is not a JSON object")

    encoded = json.dumps(raw, separators=(",", ":")).encode()
    if len(encoded) > MAX_EVENT_BYTES:
        return Rejected(event_id, "bad_envelope", f"event is {len(encoded)} bytes; the limit is {MAX_EVENT_BYTES}")

    try:
        # Strict JSON mode: no coercion, so a unix-number timestamp or a numeric user_id is an error.
        envelope = Envelope.model_validate_json(encoded, strict=True)
    except ValidationError as error:
        return _rejection_from(error, event_id)

    if envelope.timestamp > sent_at + SENT_AT_TOLERANCE:
        return Rejected(event_id, "bad_timestamp", "timestamp is later than the batch's sent_at")

    found = rules.find_in_event(raw)
    if found:
        return Rejected(event_id, "personal_data", found)

    if known_events is not None and envelope.name not in known_events:
        return Rejected(event_id, "unknown_event", f"{envelope.name} is not in the tracking plan")

    return Accepted(str(envelope.event_id), raw)


def _rejection_from(error: ValidationError, event_id: str | None) -> Rejected:
    by_reason: dict[str, str] = {}
    for item in error.errors(include_url=False):
        loc = item["loc"]
        field = str(loc[0]) if loc else ""
        reason = _REASON_BY_FIELD.get(field, "bad_envelope")
        if field == "properties" and len(loc) >= 2:
            # The generated union's member names make Pydantic's own messages hard to read here.
            if len(loc) >= 3 and loc[2] == "[key]":
                message = "keys must be snake_case and at most 64 characters"
            else:
                message = "values must be a string of at most 1024 characters, a number, a boolean or null"
            by_reason.setdefault(reason, f"properties.{loc[1]}: {message}")
            continue
        where = ".".join(str(part) for part in loc) or "event"
        by_reason.setdefault(reason, f"{where}: {item['msg']}")
    reason = next(r for r in _REASON_PRIORITY if r in by_reason)
    return Rejected(event_id, reason, by_reason[reason])
