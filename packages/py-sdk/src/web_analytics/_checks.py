"""What track() checks before sending: the same rules as the browser SDK, from schema/.

shared-tests/track-cases.json holds cases both SDKs run. Lengths count code points, as the
schema does; the browser SDK counts UTF-16 units, so it's stricter for text with emoji.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping
from typing import Any

from ._generated.event_schema import AnalyticsEvent
from ._warn import WarnOnce

# The same email pattern the collector uses: found anywhere in the string.
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
EVENT_NAME = re.compile(r"[a-z][a-z0-9]*(_[a-z0-9]+)+")
SNAKE_CASE = re.compile(r"[a-z][a-z0-9_]*")
SURROGATE = re.compile("[\ud800-\udfff]")

MAX_PROPERTIES = 64
MAX_STRING_LENGTH = 1024
MAX_EVENT_BYTES = 32 * 1024


def contains_email(value: str) -> bool:
    return EMAIL.search(value) is not None


def well_formed(value: str) -> str:
    """Half an emoji (a lone surrogate) replaced with U+FFFD: the collector can't parse one."""
    return SURROGATE.sub("\ufffd", value)


def track_problem(name: object, properties: object) -> str | None:
    """Why a track() call can't become a valid event, or None if it can."""
    if not isinstance(name, str) or len(name) > 64 or not EVENT_NAME.fullmatch(name):
        return (
            f"the name {_show(name)} isn't object_action in snake_case "
            "(e.g. email_send_failed), up to 64 characters"
        )
    if not isinstance(properties, Mapping):
        return "properties must be a dict"
    if len(properties) > MAX_PROPERTIES:
        return f"properties can have at most {MAX_PROPERTIES} keys"
    for key, value in properties.items():
        if not isinstance(key, str) or len(key) > 64 or not SNAKE_CASE.fullmatch(key):
            return f"the property key {_show(key)} isn't snake_case, up to 64 characters"
        problem = _value_problem(value)
        if problem:
            return f"properties.{key} {problem}"
    return None


def _value_problem(value: object) -> str | None:
    if value is None or isinstance(value, bool | int):
        return None
    if isinstance(value, float):
        # NaN and Infinity aren't JSON numbers.
        return None if math.isfinite(value) else "must be a finite number"
    if isinstance(value, str):
        return None if len(value) <= MAX_STRING_LENGTH else f"is over {MAX_STRING_LENGTH} characters"
    return "must be a str, int, float, bool or None; nested dicts and lists aren't allowed"


def _show(value: object) -> str:
    """A name or key for a warning: short, and never an email."""
    if not isinstance(value, str):
        return f"of type {type(value).__name__}"
    # Only the start is shown, so only the start is searched: the email pattern is slow on long
    # text. The extra room means an email across the 70 mark is still found.
    if contains_email(value[:300]):
        return "(which contains an email)"
    return repr(value[:70])


def target_problem(target: object) -> str | None:
    if not isinstance(target, Mapping):
        return 'target must be a dict like {"type": "delegate", "id": "d_456"}'
    kind, id_ = target.get("type"), target.get("id")
    if not isinstance(kind, str) or len(kind) > 64 or not SNAKE_CASE.fullmatch(kind):
        return "target type must be snake_case, up to 64 characters (e.g. delegate)"
    return id_problem("target id", id_)


def id_problem(field: str, value: object) -> str | None:
    if not isinstance(value, str) or not 1 <= len(value) <= 128:
        return f"{field} must be a str of 1 to 128 characters"
    if contains_email(value):
        return f"{field} contains an email; pass the app's own ID, never a name or email"
    return None


def remove_personal_data(event: AnalyticsEvent, warn_once: WarnOnce) -> None:
    """Leave out properties holding an email, as the collector would reject the event."""
    for key, value in list(event["properties"].items()):
        if isinstance(value, str) and contains_email(value):
            del event["properties"][key]
            warn_once(
                f"personal-data:{key}",
                f"properties.{key} contained an email, so {event['name']} was sent without it. "
                "Fix it where it's set.",
            )


def event_bytes(value: Any) -> int:
    """Size as the collector counts it: compact JSON, in UTF-8 bytes."""
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode())
