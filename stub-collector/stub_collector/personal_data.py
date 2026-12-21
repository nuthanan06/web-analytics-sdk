"""Personal-data rules, read from schema/personal-data.json so the SDKs and the collector share them."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# A copy of schema/personal-data.json, written by scripts/generate.mjs.
RULES_PATH = Path(__file__).resolve().parent / "generated" / "personal-data.json"


@dataclass(frozen=True)
class PersonalDataRules:
    exact_keys: frozenset[str]
    key_tokens: frozenset[str]
    email: re.Pattern[str]
    value_patterns: tuple[re.Pattern[str], ...]

    @classmethod
    def load(cls, path: Path = RULES_PATH) -> PersonalDataRules:
        raw = json.loads(path.read_text())
        patterns = {name: re.compile(p) for name, p in raw["value_patterns"].items()}
        return cls(
            exact_keys=frozenset(raw["exact_keys"]),
            key_tokens=frozenset(raw["key_tokens"]),
            email=patterns["email"],
            value_patterns=tuple(patterns.values()),
        )

    def key_is_personal(self, key: str) -> bool:
        key = key.lower()
        return key in self.exact_keys or any(t in self.key_tokens for t in key.split("_"))

    def value_is_personal(self, value: Any) -> bool:
        return isinstance(value, str) and any(p.search(value) for p in self.value_patterns)

    def find_in_event(self, event: dict[str, Any]) -> str | None:
        """Return a description of the first personal data found in an event, or None."""
        for key, value in event["properties"].items():
            if self.key_is_personal(key):
                return f"properties.{key}: key is named like personal data"
            if self.value_is_personal(value):
                return f"properties.{key}: value looks like an email or phone number"
        # IDs are free-form, so only the email check applies: long numeric IDs are common.
        for field in ("user_id", "target_id"):
            value = event[field]
            if isinstance(value, str) and self.email.search(value):
                return f"{field}: looks like an email; send the app's internal ID instead"
        return None
