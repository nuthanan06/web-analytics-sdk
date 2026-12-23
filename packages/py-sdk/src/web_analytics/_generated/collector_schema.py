# Generated from schema/ by scripts/generate.mjs. Do not edit by hand.

from __future__ import annotations

from typing import Any, Literal, NotRequired, TypeAlias, TypedDict

from . import event_schema

CollectorContract: TypeAlias = Any
"""
Collector contract v1: the body of POST {endpoint}/v1/batch and its 200 response. Within v1 each side may add optional fields, and the other side ignores fields it doesn't know.
"""


RejectionReason: TypeAlias = Literal[
    'bad_envelope', 'bad_timestamp', 'personal_data', 'unknown_event', 'bad_property'
]
"""
Why an event was rejected. personal_data is the collector's safety-net check, e.g. a string value containing an email address; the tracking plan is the main protection. Senders must treat a reason they don't know like any other rejection: drop the event, and log it in debug mode.
"""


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
    The 200 response. Each event is judged on its own, so one bad event doesn't sink the batch. Every event in the batch is counted exactly once: accepted + duplicates + rejected.length equals the number of events sent.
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


class Batch(TypedDict):
    """
    The request body: 1 to 100 events and at most 500 KB per request (more is a 413). Each event is at most 32 KB; a bigger one is rejected on its own as bad_envelope.
    """

    sent_at: str
    """
    The sender's clock at send time, so the collector can correct for clock skew: corrected timestamp = received_at - (sent_at - timestamp).
    """
    events_dropped: NotRequired[int]
    """
    Events the SDK threw away because its queue was full, since the last batch the collector answered with a 200.
    """
    events: list[event_schema.AnalyticsEvent]
    """
    Never empty: a sender with nothing queued sends nothing. events_dropped rides on the next batch, and a full queue always has events to send.
    """
