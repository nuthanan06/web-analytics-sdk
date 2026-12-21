# Generated from schema/ by scripts/generate.mjs. Do not edit by hand.

from __future__ import annotations

from typing import Any, Literal, TypeAlias

from typing_extensions import NotRequired, TypedDict

from . import envelope_schema

CollectorContract: TypeAlias = Any
"""
Collector contract v1: the body of POST {endpoint}/v1/batch and its 200 response. Within v1 the collector may add response fields; senders ignore fields they don't know.
"""


RejectionReason: TypeAlias = Literal[
    'bad_envelope', 'bad_timestamp', 'personal_data', 'unknown_event', 'bad_property'
]


class Rejection(TypedDict):
    event_id: str | None
    """
    The rejected event's event_id, or null when it didn't have a usable one.
    """
    reason: RejectionReason
    detail: str
    """
    A human-readable explanation, for debug logs.
    """


class BatchResponse(TypedDict):
    """
    The 200 response. Each event is judged on its own, so one bad event doesn't sink the batch.
    """

    accepted: int
    """
    Events stored from this batch.
    """
    duplicates: int
    """
    Events skipped because their event_id was already stored.
    """
    rejected: list[Rejection]
    """
    Events the collector refused. Resending them can't fix them, so senders drop them.
    """


class Batch(TypedDict, closed=True):
    """
    The request body. At most 100 events and 500 KB per request, and at most 32 KB per event.
    """

    sent_at: str
    """
    The sender's clock at send time, so the collector can correct for clock skew.
    """
    events_dropped: NotRequired[int]
    """
    Events the SDK threw away because its queue was full, since the last batch it sent.
    """
    events: list[envelope_schema.Envelope]
