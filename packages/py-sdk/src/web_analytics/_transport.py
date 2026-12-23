"""How batches reach the collector. The default sends with urllib, so there's no dependency."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Protocol

from ._generated.collector_schema import Batch

TIMEOUT_SECONDS = 10.0
"""A request is given up on after this long, so a hung collector can't hold up the app."""


@dataclass(frozen=True)
class TransportRequest:
    url: str
    """The full batch URL: {endpoint}/v1/batch."""
    write_key: str
    """Sent as the X-Write-Key header."""
    batch: Batch


@dataclass(frozen=True)
class TransportResponse:
    status: int
    body: object = None
    """The parsed JSON body, or None when there was none or it wasn't JSON."""


class Transport(Protocol):
    def send(self, request: TransportRequest) -> TransportResponse:
        """Return whatever status the collector answered, errors included. Raise only when no
        answer arrived at all: a network error or timeout."""
        ...


class UrllibTransport:
    def send(self, request: TransportRequest) -> TransportResponse:
        http_request = urllib.request.Request(
            request.url,
            data=json.dumps(request.batch, ensure_ascii=False, separators=(",", ":")).encode(),
            headers={"Content-Type": "application/json", "X-Write-Key": request.write_key},
            method="POST",
        )
        try:
            with urllib.request.urlopen(http_request, timeout=TIMEOUT_SECONDS) as response:
                return TransportResponse(status=response.status, body=_parse(response.read()))
        except urllib.error.HTTPError as error:
            # An answer, just not a 2xx one.
            with error:
                return TransportResponse(status=error.code, body=_parse(error.read()))


def _parse(body: bytes) -> object:
    try:
        return json.loads(body)
    except ValueError:
        return None
