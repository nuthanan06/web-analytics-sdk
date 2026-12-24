"""Analytics: track() checks an event like the browser SDK does, then sends it right away."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from datetime import UTC, datetime
from typing import TypedDict

from ._checks import (
    MAX_EVENT_BYTES,
    event_bytes,
    id_problem,
    remove_personal_data,
    target_problem,
    track_problem,
    well_formed,
)
from ._config import resolve_config
from ._generated.collector_schema import Batch
from ._generated.event_schema import AnalyticsEvent, Properties, PropertyValue
from ._transport import Transport, TransportRequest, TransportResponse, UrllibTransport
from ._version import __version__
from ._warn import WarnOnce, logger


class Target(TypedDict):
    """What was acted on: a type like "delegate" and that thing's ID, never a name or email."""

    type: str
    id: str


class Analytics:
    """Sends server events to your collector.

    Settings come from the arguments, or else from ANALYTICS_ENDPOINT and ANALYTICS_WRITE_KEY.
    If either is missing or unusable, it warns once and every call does nothing.
    """

    def __init__(
        self,
        endpoint: str | None = None,
        write_key: str | None = None,
        *,
        transport: Transport | None = None,
    ) -> None:
        self._config = resolve_config(endpoint, write_key)
        self._transport: Transport = transport or UrllibTransport()
        self._warn_once = WarnOnce()
        self._stopped = False

    @property
    def enabled(self) -> bool:
        """Whether events are being sent: the settings worked and the write key wasn't refused."""
        return self._config is not None and not self._stopped

    def track(
        self,
        name: str,
        *,
        user_id: str | None = None,
        target: Target | None = None,
        properties: Mapping[str, PropertyValue] | None = None,
    ) -> None:
        """Send one event now. Never raises: problems are logged to the "web_analytics" logger."""
        try:
            event = self._prepare(name, user_id, target, properties)
            if event is not None and self.enabled:
                self._send(event)
        except Exception as error:  # Analytics must never break the app.
            self._warn_once(
                f"unexpected:{type(error).__name__}",
                f"track() failed ({type(error).__name__}), so the event was dropped.",
            )

    def _prepare(
        self,
        name: object,
        user_id: object,
        target: object,
        properties: object,
    ) -> AnalyticsEvent | None:
        if self._config is None:
            return None
        properties = {} if properties is None else properties
        problem = track_problem(name, properties)
        if problem:
            self._warn_once(f"shape:{problem}", f"track() was dropped: {problem}.")
            return None
        assert isinstance(name, str) and isinstance(properties, Mapping)

        event: AnalyticsEvent = {
            "event_id": str(uuid.uuid4()),
            "name": name,
            "source": "server",
            "user_id": self._checked_user_id(user_id),
            "session_id": None,
            "target_type": None,
            "target_id": None,
            "page": None,
            "timestamp": _now(),
            "schema_version": 1,
            "context": {"sdk_version": __version__},
            # A copy, so changing the dict after track() can't change what's sent.
            "properties": _cleaned(properties),
        }
        if target is not None:
            problem = target_problem(target)
            if problem:
                self._warn_once("target", f"track() was sent without its target: {problem}.")
            else:
                assert isinstance(target, Mapping)
                event["target_type"] = target["type"]
                event["target_id"] = well_formed(target["id"])
        remove_personal_data(event, self._warn_once)

        size = event_bytes(event)
        if size > MAX_EVENT_BYTES:
            self._warn_once(
                f"size:{name}",
                f"{name} was dropped: it's {size} bytes, over the collector's limit of "
                f"{MAX_EVENT_BYTES}. Send fewer or shorter properties.",
            )
            return None
        return event

    def _checked_user_id(self, user_id: object) -> str | None:
        if user_id is None:
            return None
        problem = id_problem("user_id", user_id)
        if problem:
            self._warn_once("user_id", f"track() was sent without its user_id: {problem}.")
            return None
        assert isinstance(user_id, str)
        return well_formed(user_id)

    def _send(self, event: AnalyticsEvent) -> None:
        assert self._config is not None
        batch: Batch = {"sent_at": _now(), "events": [event]}
        request = TransportRequest(url=self._config.batch_url, write_key=self._config.write_key, batch=batch)
        try:
            response = self._transport.send(request)
        except Exception as error:
            self._warn_once(
                "network",
                f"the collector couldn't be reached ({type(error).__name__}), so the event was dropped.",
            )
            return
        self._handle(response, event)

    def _handle(self, response: TransportResponse, event: AnalyticsEvent) -> None:
        status = response.status
        answered = f"the collector answered {status}"
        if status == 200:
            _log_rejections(response.body, event)
        elif status == 401:
            self._stopped = True
            self._warn_once(
                "status:401",
                f"{answered} (bad write key), so this Analytics() stopped sending. Check "
                "ANALYTICS_WRITE_KEY.",
            )
        else:
            # 413 for a single event, 400, 429, 5xx and any other status: this version doesn't
            # retry, so the event is lost.
            self._warn_once(f"status:{status}", f"{answered}, so the event was dropped.")


def _cleaned(properties: Mapping[str, PropertyValue]) -> Properties:
    return {key: well_formed(value) if isinstance(value, str) else value for key, value in properties.items()}


def _now() -> str:
    """ISO 8601 in UTC, to the millisecond, like the browser SDK: 2026-12-22T14:02:11.123Z."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _log_rejections(body: object, event: AnalyticsEvent) -> None:
    """Rejected events in a 200 answer go to the debug log: the collector judged them one by one."""
    if not isinstance(body, dict) or not isinstance(body.get("rejected"), list):
        return
    for rejection in body["rejected"]:
        if isinstance(rejection, dict):
            logger.debug(
                "the collector rejected %s: %s (%s)",
                event["name"],
                rejection.get("reason"),
                rejection.get("detail"),
            )
