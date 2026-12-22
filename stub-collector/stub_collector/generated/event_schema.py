# Generated from schema/ by scripts/generate.mjs. Do not edit by hand.

from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    RootModel,
    StringConstraints,
)


class Viewport(BaseModel):
    """
    The browser window's size in CSS pixels. Browser events only.
    """

    model_config = ConfigDict(
        extra='ignore',
    )
    width: Annotated[int, Field(ge=0)]
    height: Annotated[int, Field(ge=0)]


class Traits(BaseModel):
    """
    The short allowed list of user traits from identify(). Senders send only these; receivers ignore any others.
    """

    model_config = ConfigDict(
        extra='ignore',
    )
    role: Annotated[str | None, Field(max_length=64, min_length=1)] = None


class PropertyValue1(RootModel[str]):
    root: Annotated[str, Field(max_length=1024, title='PropertyValue')]
    """
    A single property value. No nesting.
    """


class PropertyValue(RootModel[PropertyValue1 | float | bool | None]):
    root: Annotated[PropertyValue1 | float | bool | None, Field(title='PropertyValue')]
    """
    A single property value. No nesting.
    """


class Context(BaseModel):
    """
    Facts about where the event came from, filled by the SDK.
    """

    model_config = ConfigDict(
        extra='ignore',
    )
    sdk_version: Annotated[str, Field(max_length=32, min_length=1)]
    """
    The sending SDK's version.
    """
    app_version: Annotated[str | None, Field(max_length=64, min_length=1)] = None
    """
    The app's version, when the app passes one to init().
    """
    viewport: Viewport | None = None
    traits: Traits | None = None


class Properties(
    RootModel[
        dict[
            Annotated[
                str, StringConstraints(pattern=r'^[a-z][a-z0-9_]*$', max_length=64)
            ],
            PropertyValue | None,
        ]
    ]
):
    root: Annotated[
        dict[
            Annotated[
                str, StringConstraints(pattern=r'^[a-z][a-z0-9_]*$', max_length=64)
            ],
            PropertyValue | None,
        ],
        Field(max_length=64, title='Properties'),
    ]
    """
    The event's own data: a flat object of strings, numbers, booleans or null. The app's tracking plan says what each event may hold.
    """


class AnalyticsEvent(BaseModel):
    """
    One analytics event, version 1. Every event from every app has these fields; only `properties` changes from event to event. The SDKs fill every field except `received_at`, which the collector sets on arrival. Senders send only the fields defined here. Unknown fields are allowed, not rejected: within v1, receivers ignore fields they don't know, so a newer SDK can add an optional field without its events being lost at an older collector. `properties` stays strict on its keys and value types.
    """

    model_config = ConfigDict(
        extra='ignore',
    )
    event_id: UUID
    """
    Made by the client. The collector uses it to drop duplicates, so retries are safe.
    """
    name: Annotated[str, Field(max_length=64, pattern='^[a-z][a-z0-9]*(_[a-z0-9]+)+$')]
    """
    object_action in the past tense, e.g. csv_exported. It needs at least one underscore, so signup is invalid on purpose: use signup_completed.
    """
    source: Literal['client', 'server']
    """
    Which SDK sent the event.
    """
    user_id: Annotated[str | None, Field(max_length=128, min_length=1)]
    """
    The app's own internal ID for the person acting, never an email. Null before identify() and for system work.
    """
    session_id: UUID | None
    """
    One visit. Set by the browser SDK; null on server events.
    """
    target_type: Annotated[
        str | None, Field(max_length=64, pattern='^[a-z][a-z0-9_]*$')
    ]
    """
    What was acted on, e.g. delegate.
    """
    target_id: Annotated[str | None, Field(max_length=128, min_length=1)]
    """
    The target's ID only, never a name or email.
    """
    page: Annotated[str | None, Field(max_length=1024, pattern='^/[^?#]*$')]
    """
    The route the event happened on, e.g. /delegates. Never includes a query string or fragment.
    """
    timestamp: AwareDatetime
    """
    When the event happened, on the sender's clock. ISO 8601 with a time zone. Never rejected for clock skew: the collector may correct it using the batch's sent_at.
    """
    received_at: AwareDatetime | None = None
    """
    When the collector got the event. Set by the collector; anything a sender puts here is overwritten.
    """
    schema_version: Literal[1]
    """
    The envelope's version.
    """
    context: Context
    properties: Properties
