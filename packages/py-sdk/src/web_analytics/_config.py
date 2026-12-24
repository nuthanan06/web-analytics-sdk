"""Settings from Analytics() arguments, or else from ANALYTICS_ENDPOINT and ANALYTICS_WRITE_KEY."""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from urllib.parse import urlsplit

from ._warn import warn_once_per_process

ENDPOINT_VARIABLE = "ANALYTICS_ENDPOINT"
WRITE_KEY_VARIABLE = "ANALYTICS_WRITE_KEY"


@dataclass(frozen=True)
class Config:
    batch_url: str
    """Where batches go: {endpoint}/v1/batch."""
    write_key: str


def resolve_config(endpoint: str | None, write_key: str | None) -> Config | None:
    """The checked settings, or None (after one warning) when analytics can't work with them."""
    endpoint = endpoint if not _missing(endpoint) else os.environ.get(ENDPOINT_VARIABLE)
    write_key = write_key if not _missing(write_key) else os.environ.get(WRITE_KEY_VARIABLE)
    batch_url, endpoint_problem = _batch_url(endpoint)
    problems = [p for p in (endpoint_problem, _write_key_problem(write_key)) if p]
    if problems or batch_url is None or write_key is None:
        warn_once_per_process(f"{'; '.join(problems)}. Analytics is turned off.")
        return None
    return Config(batch_url=batch_url, write_key=write_key)


def _missing(value: object) -> bool:
    """Missing, including the ways an unset variable shows up: None, "", "None" or "undefined"."""
    return value is None or (isinstance(value, str) and value.strip() in ("", "None", "null", "undefined"))


def _batch_url(endpoint: object) -> tuple[str | None, str | None]:
    """The batch URL and None, or None and what's wrong with the endpoint."""
    if _missing(endpoint):
        return None, f"endpoint is missing (set {ENDPOINT_VARIABLE} or pass endpoint=)"
    try:
        url = urlsplit(endpoint) if isinstance(endpoint, str) else None
    except ValueError:  # e.g. an unclosed [ in the host
        url = None
    if url is None or url.scheme not in ("http", "https") or not url.netloc:
        return None, "endpoint must be an http(s) URL like https://collector.example.com"
    if url.query or url.fragment:
        return None, "endpoint can't have a query string or fragment, because /v1/batch is added to it"
    return f"{url.scheme}://{url.netloc}{url.path.rstrip('/')}/v1/batch", None


def _write_key_problem(write_key: object) -> str | None:
    if _missing(write_key):
        return f"write key is missing (set {WRITE_KEY_VARIABLE} or pass write_key=)"
    # A header can't carry spaces or line breaks; a key copied into .env often ends in one.
    if not isinstance(write_key, str) or not re.fullmatch(r"[\x21-\x7e]+", write_key):
        return "write key has spaces, line breaks or other characters a header can't carry"
    return None
