"""The collector's personal-data safety net: an email check on string values.

The tracking plan's per-event allowlist is the main protection against personal data: a key nobody
approved is rejected whatever it's called. This only catches an approved property, like
search_query, that happens to contain an email address. Key names and phone numbers are not
checked: rules based on them stripped harmless keys like is_mobile and matched order IDs.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import unquote

# Searched anywhere in a string. ASCII classes only, so the SDKs can use the same pattern in JS.
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")

# Envelope fields that can carry an email, and what to send instead.
_FIELD_HINTS = {
    "user_id": "send the app's internal ID instead",
    "target_id": "send the app's internal ID instead",
    "page": "use an ID in the path instead, e.g. /users/u_123",
}


def find_personal_data(event: dict[str, Any]) -> str | None:
    """Return a description of the first email address found in an event, or None."""
    for key, value in event["properties"].items():
        if isinstance(value, str) and EMAIL.search(value):
            return f"properties.{key}: contains an email address"
    for field, hint in _FIELD_HINTS.items():
        value = event[field]
        if not isinstance(value, str):
            continue
        # URLs can write @ as %40, so check the page path as a browser would show it.
        if field == "page":
            value = unquote(value)
        if EMAIL.search(value):
            return f"{field}: contains an email address; {hint}"
    return None
