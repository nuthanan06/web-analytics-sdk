"""Judges each event in a batch on its own, as the collector contract requires."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any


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


def judge(raw: Any) -> Accepted | Rejected:
    """Placeholder until per-event validation lands: accepts any object with a string event_id."""
    event_id = raw.get("event_id") if isinstance(raw, dict) else None
    if not isinstance(event_id, str):
        return Rejected(None, "bad_envelope", "event must be a JSON object with a string event_id")
    return Accepted(event_id, raw)
