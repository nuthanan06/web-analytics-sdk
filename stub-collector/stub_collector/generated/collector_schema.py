# Generated from schema/ by scripts/generate.mjs. Do not edit by hand.

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, RootModel

from . import envelope_schema


class CollectorContract(RootModel[Any]):
    root: Annotated[Any, Field(title='CollectorContract')]
    """
    Collector contract v1: the body of POST {endpoint}/v1/batch and its 200 response. Within v1 the collector may add response fields; senders ignore fields they don't know.
    """


class RejectionReason(
    RootModel[
        Literal[
            'bad_envelope',
            'bad_timestamp',
            'personal_data',
            'unknown_event',
            'bad_property',
        ]
    ]
):
    root: Annotated[
        Literal[
            'bad_envelope',
            'bad_timestamp',
            'personal_data',
            'unknown_event',
            'bad_property',
        ],
        Field(title='RejectionReason'),
    ]


class Rejection(BaseModel):
    event_id: str | None
    """
    The rejected event's event_id, or null when it didn't have a usable one.
    """
    reason: RejectionReason
    detail: str
    """
    A human-readable explanation, for debug logs.
    """


class BatchResponse(BaseModel):
    """
    The 200 response. Each event is judged on its own, so one bad event doesn't sink the batch.
    """

    accepted: Annotated[int, Field(ge=0)]
    """
    Events stored from this batch.
    """
    duplicates: Annotated[int, Field(ge=0)]
    """
    Events skipped because their event_id was already stored.
    """
    rejected: list[Rejection]
    """
    Events the collector refused. Resending them can't fix them, so senders drop them.
    """


class Batch(BaseModel):
    """
    The request body. At most 100 events and 500 KB per request, and at most 32 KB per event.
    """

    model_config = ConfigDict(
        extra='forbid',
    )
    sent_at: AwareDatetime
    """
    The sender's clock at send time, so the collector can correct for clock skew.
    """
    events_dropped: Annotated[int | None, Field(ge=0)] = 0
    """
    Events the SDK threw away because its queue was full, since the last batch it sent.
    """
    events: Annotated[list[envelope_schema.Envelope], Field(max_length=100)]
