"""Analytics: track() checks an event like the browser SDK does and queues it; a background thread
sends it (see _queue.py)."""

from __future__ import annotations

import atexit
import uuid
import weakref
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
from ._queue import EventQueue, SendResult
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
        self._queue = EventQueue(self._send_batch, self._warn_once)
        _live.add(self)

    @property
    def enabled(self) -> bool:
        """Whether events are being sent: the settings worked and the write key wasn't refused."""
        return self._config is not None and not self._queue.stopped

    def flush(self, timeout: float = 10) -> bool:
        """Send every event tracked so far, blocking up to `timeout` seconds. Returns whether all of
        them were delivered. Runs by itself at exit; call it at the end of a forked job, which
        exits without running exit handlers. Never raises."""
        try:
            return self._queue.flush(timeout) if self._config is not None else False
        except Exception as error:
            self._warn_once(f"unexpected:{type(error).__name__}", f"flush() failed ({type(error).__name__}).")
            return False

    def track(
        self,
        name: str,
        *,
        user_id: str | None = None,
        target: Target | None = None,
        properties: Mapping[str, PropertyValue] | None = None,
    ) -> None:
        """Queue one event; a background thread sends it. Never raises or blocks on the network:
        problems are logged to the "web_analytics" logger."""
        try:
            event = self._prepare(name, user_id, target, properties)
            if event is not None and self.enabled:
                self._queue.add(event)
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

    def _send_batch(self, batch: Batch) -> SendResult:
        """Runs on the queue's thread."""
        assert self._config is not None
        request = TransportRequest(url=self._config.batch_url, write_key=self._config.write_key, batch=batch)
        try:
            response = self._transport.send(request)
        except Exception as error:
            self._warn_once(
                "network",
                f"the collector couldn't be reached ({type(error).__name__}), "
                "so the batch will be sent again.",
            )
            return SendResult("retry")
        return self._next_step(response, batch)

    def _next_step(self, response: TransportResponse, batch: Batch) -> SendResult:
        """The browser SDK's status table (schema/README.md)."""
        status = response.status
        count = len(batch["events"])
        answered = f"the collector answered {status}"
        if status == 200:
            _log_rejections(response.body, batch)
            return SendResult("done")
        if status == 401:
            self._warn_once(
                "status:401",
                f"{answered} (bad write key), so this Analytics() stopped sending. "
                "Check ANALYTICS_WRITE_KEY.",
            )
            return SendResult("stop")
        if status == 413 and count > 1:
            return SendResult("split")
        if status == 413:
            self._warn_once("status:413", f"{answered} to a single event, so it was dropped.")
            return SendResult("done", delivered=False)
        if status == 429 or status >= 500:
            self._warn_once(f"status:{status}", f"{answered}, so the batch will be sent again.")
            # Only a 429 waits as long as Retry-After says; 5xx always backs off, and gives up.
            wait = response.retry_after if status == 429 else None
            return SendResult("retry", wait=wait)
        # 400, and any status the contract doesn't list: resending can't fix it.
        events = "1 event" if count == 1 else f"{count} events"
        self._warn_once(f"status:{status}", f"{answered}, so a batch of {events} was dropped.")
        return SendResult("done", delivered=False)


_live: weakref.WeakSet[Analytics] = weakref.WeakSet()


@atexit.register
def _flush_at_exit() -> None:
    for analytics in list(_live):
        analytics.flush()


def _cleaned(properties: Mapping[str, PropertyValue]) -> Properties:
    return {key: well_formed(value) if isinstance(value, str) else value for key, value in properties.items()}


def _now() -> str:
    """ISO 8601 in UTC, to the millisecond, like the browser SDK: 2026-12-22T14:02:11.123Z."""
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _log_rejections(body: object, batch: Batch) -> None:
    """Rejected events in a 200 answer go to the debug log: the collector judged them one by one."""
    if not isinstance(body, dict) or not isinstance(body.get("rejected"), list):
        return
    names: dict[object, str] = {event["event_id"]: event["name"] for event in batch["events"]}
    for rejection in body["rejected"]:
        if isinstance(rejection, dict):
            logger.debug(
                "the collector rejected %s: %s (%s)",
                names.get(rejection.get("event_id"), "an event"),
                rejection.get("reason"),
                rejection.get("detail"),
            )
