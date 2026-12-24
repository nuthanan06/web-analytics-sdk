"""Test helpers: from web_analytics.testing import MemoryTransport."""

from __future__ import annotations

import copy
from collections.abc import Callable

from ._generated.collector_schema import BatchResponse
from ._generated.event_schema import AnalyticsEvent
from ._transport import TransportRequest, TransportResponse


def accept_all(request: TransportRequest) -> TransportResponse:
    body: BatchResponse = {"accepted": len(request.batch["events"]), "duplicates": 0, "rejected": []}
    return TransportResponse(status=200, body=body)


class MemoryTransport:
    """Records every request instead of sending it. By default it answers like a collector that
    accepts everything; pass respond to answer differently, or raise to act like a network error."""

    def __init__(self, respond: Callable[[TransportRequest], TransportResponse] = accept_all) -> None:
        self.requests: list[TransportRequest] = []
        self._respond = respond

    @property
    def events(self) -> list[AnalyticsEvent]:
        """The events from every request, oldest first."""
        return [event for request in self.requests for event in request.batch["events"]]

    def send(self, request: TransportRequest) -> TransportResponse:
        self.requests.append(copy.deepcopy(request))
        return self._respond(request)
