"""The background queue: one daemon thread per Analytics() sends events in batches, like the browser
SDK's queue. At most 1,000 events are held in memory; nothing is written to disk.

After a fork (gunicorn workers, RQ jobs, multiprocessing), the child starts with an empty queue and
starts its own thread when it first tracks: the parent's events stay the parent's to send.
"""

from __future__ import annotations

import os
import random
import threading
import time
import weakref
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Literal

from ._checks import event_bytes
from ._generated.collector_schema import Batch
from ._generated.event_schema import AnalyticsEvent

BATCH_SIZE = 20
"""Send once this many events are waiting..."""
BATCH_DELAY_SECONDS = 5.0
"""...or once the oldest has waited this long."""
MAX_BATCH_EVENTS = 100
MAX_BATCH_BYTES = 500 * 1024
MAX_QUEUED_EVENTS = 1000
BACKOFF_SECONDS: tuple[float, ...] = (1, 2, 4, 8, 16)
"""Waits between tries of a failing batch. After the last, the batch is dropped."""
JITTER_SECONDS = 1.0
"""Up to this much is added to each wait, so many processes don't retry in step."""
MIN_RETRY_AFTER_SECONDS = 1.0
MAX_RETRY_AFTER_SECONDS = 3600.0
"""A 429's Retry-After is kept to this range: 0 would retry with no pause while the collector asks
for less traffic, and a huge value would overflow the thread's wait."""


@dataclass(frozen=True)
class SendResult:
    """What to do with a batch after sending it, decided from the collector's answer."""

    action: Literal["done", "retry", "split", "stop"]
    delivered: bool = True
    """For done: whether the collector took the batch (200), or it was given up on."""
    wait: float | None = None
    """For retry: how long the collector asked to wait (Retry-After), in seconds."""


SendBatch = Callable[[Batch], SendResult]
Warn = Callable[[str, str], None]


@dataclass
class _Entry:
    event: AnalyticsEvent
    seq: int


@dataclass
class _Waiter:
    """A flush() call: done once every event up to `through` has left the queue."""

    through: int
    lost: bool = False
    done: bool = field(default=False)


_queues: weakref.WeakSet[EventQueue] = weakref.WeakSet()


def _reset_after_fork() -> None:
    for queue in list(_queues):
        queue._reset()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_after_fork)


class EventQueue:
    def __init__(self, send: SendBatch, warn: Warn) -> None:
        self._send = send
        self._warn = warn
        self._reset()
        _queues.add(self)

    def _reset(self) -> None:
        """A fresh start: on creation, and in a forked child, whose copy of the parent's locks may
        be held by a thread that doesn't exist there."""
        # Guards everything below. track(), flush() and the sender thread wait on it for changes.
        self._cond = threading.Condition()
        # Events not yet delivered, oldest first. The batch being sent stays here until it's done.
        self._entries: list[_Entry] = []
        # The number the next event gets; numbers only go up, so they give the events' order.
        self._next_seq = 0
        # Every event numbered up to this is due: send it now, without waiting for a full batch.
        self._due_through = -1
        # When the oldest event that isn't due yet was queued; it's due BATCH_DELAY_SECONDS later.
        self._first_waiting_since: float | None = None
        # How many events at the front of _entries are being sent, so the queue limit skips them.
        self._in_flight = 0
        # After a 413, the sizes of the next batches to try: the failed batch split in halves.
        self._splits: list[int] = []
        # Failed tries of the current batch in a row, for backoff and for giving up.
        self._failures = 0
        # When to try again after a failure (time.monotonic()); None when not waiting to retry.
        self._retry_at: float | None = None
        # Events lost and not yet reported: sent as events_dropped until a batch is delivered.
        self._dropped = 0
        # Whether the queue-full warning was already logged; it's logged once.
        self._warned_full = False
        # True after a 401 (wrong write key): nothing more is queued or sent.
        self._stopped = False
        # flush() calls waiting for their events to leave the queue.
        self._waiters: list[_Waiter] = []
        # The sender thread, started by the first track() or flush() that needs it.
        self._thread: threading.Thread | None = None

    @property
    def stopped(self) -> bool:
        return self._stopped

    def add(self, event: AnalyticsEvent) -> None:
        warn_full = False
        with self._cond:
            if self._stopped:
                return
            self._entries.append(_Entry(event, self._next_seq))
            self._next_seq += 1
            if self._first_waiting_since is None:
                self._first_waiting_since = time.monotonic()
            if len(self._entries) > MAX_QUEUED_EVENTS:
                # The oldest event that isn't being sent right now.
                lost = self._entries.pop(self._in_flight)
                self._lose([lost])
                if not self._warned_full:
                    self._warned_full = True
                    warn_full = True
            if len(self._entries) - self._due_count() >= BATCH_SIZE:
                self._mark_due()
            self._ensure_thread()
            self._cond.notify_all()
        # Warnings go out after the lock is released: a log handler may call track() itself.
        if warn_full:
            self._warn(
                "queue-full",
                f"more than {MAX_QUEUED_EVENTS} events are waiting, so the oldest are being "
                "dropped. The next batch the collector takes reports how many.",
            )

    def flush(self, timeout: float) -> bool:
        """Send everything queued so far, waiting up to `timeout` seconds. True if all of it was
        delivered; False if anything is still waiting, was dropped, or sending has stopped."""
        deadline = time.monotonic() + max(0.0, timeout)
        with self._cond:
            if self._stopped:
                return False
            if not self._entries:
                return True
            waiter = _Waiter(through=self._entries[-1].seq)
            self._waiters.append(waiter)
            self._mark_due()
            self._ensure_thread()
            self._cond.notify_all()
            while not waiter.done:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    self._waiters.remove(waiter)
                    return False
                self._cond.wait(remaining)
            return not waiter.lost

    # Everything below runs with self._cond held, except the send itself and warnings, since a log
    # handler that calls track() would wait for the lock while the lock waits for logging.

    def _due_count(self) -> int:
        """How many entries are already due: they're at the front."""
        return sum(1 for entry in self._entries if entry.seq <= self._due_through)

    def _mark_due(self) -> None:
        if self._entries:
            self._due_through = max(self._due_through, self._entries[-1].seq)
        self._first_waiting_since = None

    def _ensure_thread(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._thread = threading.Thread(target=self._run, name="web-analytics-sender", daemon=True)
            self._thread.start()

    def _lose(self, entries: list[_Entry]) -> None:
        """Events that won't be delivered: counted for events_dropped, and failing flush()."""
        if not entries:
            return
        self._dropped += len(entries)
        lowest = min(entry.seq for entry in entries)
        for waiter in self._waiters:
            if waiter.through >= lowest:
                waiter.lost = True

    def _settle(self) -> None:
        oldest = self._entries[0].seq if self._entries else None
        for waiter in list(self._waiters):
            if self._stopped or oldest is None or oldest > waiter.through:
                waiter.done = True
                if self._stopped and oldest is not None and oldest <= waiter.through:
                    waiter.lost = True
                self._waiters.remove(waiter)
        self._cond.notify_all()

    def _next_wait(self) -> float | None:
        """Seconds until a batch is due, 0 if one is due now, or None to wait for a change."""
        if self._stopped or not self._entries:
            return None
        now = time.monotonic()
        if self._retry_at is not None:
            return max(0.0, self._retry_at - now)
        if self._entries[0].seq <= self._due_through:
            return 0.0
        if self._first_waiting_since is not None:
            return max(0.0, self._first_waiting_since + BATCH_DELAY_SECONDS - now)
        return None

    def _run(self) -> None:
        while True:
            with self._cond:
                while True:
                    wait = self._next_wait()
                    if wait == 0.0:
                        break
                    self._settle()
                    self._cond.wait(wait)
                self._retry_at = None
                if self._entries[0].seq > self._due_through:
                    self._mark_due()  # the oldest event waited BATCH_DELAY_SECONDS
                due = [entry for entry in self._entries if entry.seq <= self._due_through]
                limit = self._splits[0] if self._splits else MAX_BATCH_EVENTS
                batch = take_batch([entry.event for entry in due[:limit]], self._dropped)
                sent = due[: len(batch["events"])]
                self._in_flight = len(sent)
            try:
                result = self._send(batch)
            except Exception:
                result = SendResult("retry")
            with self._cond:
                self._in_flight = 0
                warning = self._handle(result, sent, batch)
            # Logged before flush() callers are woken, so their warning is out when flush() returns.
            if warning is not None:
                self._warn(*warning)
            with self._cond:
                self._settle()

    def _handle(self, result: SendResult, sent: list[_Entry], batch: Batch) -> tuple[str, str] | None:
        """Update the queue for how a batch went; returns a warning to log once the lock is free."""
        if result.action == "split" and len(sent) == 1:
            result = SendResult("done", delivered=False)
        if result.action == "done":
            sent_ids = {id(entry) for entry in sent}
            self._entries = [entry for entry in self._entries if id(entry) not in sent_ids]
            if self._splits:
                self._splits.pop(0)
            self._failures = 0
            if result.delivered:
                self._dropped = max(0, self._dropped - batch.get("events_dropped", 0))
            else:
                self._lose(sent)
        elif result.action == "split":
            if self._splits:
                self._splits.pop(0)
            half = len(sent)
            self._splits[:0] = [(half + 1) // 2, half // 2]
        elif result.action == "retry":
            if result.wait is not None:
                wait = min(max(result.wait, MIN_RETRY_AFTER_SECONDS), MAX_RETRY_AFTER_SECONDS)
                self._retry_at = time.monotonic() + wait
                return None
            self._failures += 1
            if self._failures > len(BACKOFF_SECONDS):
                # A server process outlives an outage, so drop this batch and go on, rather than
                # stopping for good as a page does.
                warning = (
                    "gave-up",
                    f"the collector failed {self._failures} times in a row, so a batch of "
                    f"{len(sent)} events was dropped.",
                )
                self._failures = 0
                self._handle(SendResult("done", delivered=False), sent, batch)
                return warning
            delay = BACKOFF_SECONDS[self._failures - 1] + random.random() * JITTER_SECONDS
            self._retry_at = time.monotonic() + delay
        elif result.action == "stop":
            self._stopped = True
            self._lose(self._entries)
            self._entries = []
        return None


def take_batch(
    events: list[AnalyticsEvent], events_dropped: int = 0, max_bytes: int = MAX_BATCH_BYTES
) -> Batch:
    """The longest run from the front that fits in one request: up to 100 events and 500 KB."""
    sent_at = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    taken: list[AnalyticsEvent] = []
    size = event_bytes({"sent_at": sent_at, "events_dropped": events_dropped, "events": []})
    for event in events:
        added = event_bytes(event) + (1 if taken else 0)
        if taken and (len(taken) >= MAX_BATCH_EVENTS or size + added > max_bytes):
            break
        taken.append(event)
        size += added
    return {"sent_at": sent_at, "events_dropped": events_dropped, "events": taken}
