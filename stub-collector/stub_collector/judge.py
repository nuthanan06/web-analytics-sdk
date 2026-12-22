"""Judges each event in a batch on its own, as the collector contract requires."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError

from .generated.event_schema import AnalyticsEvent, Context, Traits, Viewport
from .personal_data import find_personal_data

MAX_EVENT_BYTES = 32 * 1024

# When one event breaks several rules, report the most basic problem first.
_REASON_BY_FIELD = {"timestamp": "bad_timestamp", "properties": "bad_property"}
_REASON_PRIORITY = ("bad_envelope", "bad_timestamp", "bad_property")

# Optional fields the schema lets senders leave out but not send as null. The generated models
# can't tell the two apart (an optional field becomes `X | None = None`), so judge checks them.
_NOT_NULLABLE = (
    ("context", "app_version"),
    ("context", "viewport"),
    ("context", "traits"),
    ("context", "traits", "role"),
)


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
    known_events: frozenset[str] | None,
) -> Accepted | Rejected:
    event_id = raw.get("event_id") if isinstance(raw, dict) else None
    event_id = event_id if isinstance(event_id, str) else None

    if not isinstance(raw, dict):
        return Rejected(None, "bad_envelope", "event is not a JSON object")

    # UTF-8 bytes of compact JSON, as the SDKs measure. json.dumps escapes non-ASCII by default,
    # which would count "é" as 6 bytes instead of 2.
    encoded = json.dumps(raw, separators=(",", ":"), ensure_ascii=False).encode()
    if len(encoded) > MAX_EVENT_BYTES:
        return Rejected(
            event_id, "bad_envelope", f"event is {len(encoded)} bytes; the limit is {MAX_EVENT_BYTES}"
        )

    try:
        # Strict JSON mode: no coercion, so a unix-number timestamp or a numeric user_id is an error.
        parsed = AnalyticsEvent.model_validate_json(encoded, strict=True)
    except ValidationError as error:
        return _rejection_from(error, event_id)

    null_field = _null_optional_field(raw)
    if null_field:
        return Rejected(event_id, "bad_envelope", f"{null_field}: must be omitted, not null")

    found = find_personal_data(raw)
    if found:
        return Rejected(event_id, "personal_data", found)

    if known_events is not None and parsed.name not in known_events:
        return Rejected(event_id, "unknown_event", f"{parsed.name} is not in the tracking plan")

    return Accepted(str(parsed.event_id), _known_fields_only(raw))


def _null_optional_field(raw: dict[str, Any]) -> str | None:
    """Return the first optional field sent as null, as a dotted path, or None."""
    for path in _NOT_NULLABLE:
        parent: Any = raw
        for key in path[:-1]:
            parent = parent.get(key) if isinstance(parent, dict) else None
        if isinstance(parent, dict) and path[-1] in parent and parent[path[-1]] is None:
            return ".".join(path)
    return None


def _known_fields_only(raw: dict[str, Any]) -> dict[str, Any]:
    """Drop fields v1 doesn't define, so nothing unchecked (personal data included) is stored.

    The event is otherwise stored exactly as sent: property values and timestamps keep their
    original form instead of Pydantic's re-serialization.
    """
    event = {key: value for key, value in raw.items() if key in AnalyticsEvent.model_fields}
    context = {key: value for key, value in raw["context"].items() if key in Context.model_fields}
    for key, model in (("viewport", Viewport), ("traits", Traits)):
        if isinstance(context.get(key), dict):
            context[key] = {k: v for k, v in context[key].items() if k in model.model_fields}
    event["context"] = context
    return event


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
