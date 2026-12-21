# Generated from schema/ by scripts/generate.mjs. Do not edit by hand.

from __future__ import annotations

from typing import Literal, NotRequired, TypeAlias, TypedDict


class Viewport(TypedDict):
    """
    The browser window's size in CSS pixels. Browser events only.
    """

    width: int
    height: int


class Traits(TypedDict):
    """
    The short allowed list of user traits from identify(). Senders send only these; receivers ignore any others.
    """

    role: NotRequired[str]


PropertyValue: TypeAlias = str | float | bool | None
"""
A single property value. No nesting.
"""


class Context(TypedDict):
    """
    Facts about where the event came from, filled by the SDK.
    """

    sdk_version: str
    """
    The sending SDK's version.
    """
    app_version: NotRequired[str]
    """
    The app's version, when the app passes one to init().
    """
    viewport: NotRequired[Viewport]
    traits: NotRequired[Traits]


Properties: TypeAlias = dict[str, PropertyValue]
"""
The event's own data: a flat object of strings, numbers, booleans or null. The app's tracking plan says what each event may hold.
"""


class AnalyticsEvent(TypedDict):
    """
    One analytics event, version 1. Every event from every app has these fields; only `properties` changes from event to event. The SDKs fill every field except `received_at`, which the collector sets on arrival. Senders send only the fields defined here. Unknown fields are allowed, not rejected: within v1, receivers ignore fields they don't know, so a newer SDK can add an optional field without its events being lost at an older collector. `properties` stays strict on its keys and value types.
    """

    event_id: str
    """
    Made by the client. The collector uses it to drop duplicates, so retries are safe.
    """
    name: str
    """
    object_action in the past tense, e.g. csv_exported. It needs at least one underscore, so signup is invalid on purpose: use signup_completed.
    """
    source: Literal['client', 'server']
    """
    Which SDK sent the event.
    """
    user_id: str | None
    """
    The app's own internal ID for the person acting, never an email. Null before identify() and for system work.
    """
    session_id: str | None
    """
    One visit. Set by the browser SDK; null on server events.
    """
    target_type: str | None
    """
    What was acted on, e.g. delegate.
    """
    target_id: str | None
    """
    The target's ID only, never a name or email.
    """
    page: str | None
    """
    The route the event happened on, e.g. /delegates. Never includes a query string or fragment.
    """
    timestamp: str
    """
    When the event happened, on the sender's clock. ISO 8601 with a time zone. Never rejected for clock skew: the collector may correct it using the batch's sent_at.
    """
    received_at: NotRequired[str]
    """
    When the collector got the event. Set by the collector; anything a sender puts here is overwritten.
    """
    schema_version: Literal[1]
    """
    The envelope's version.
    """
    context: Context
    properties: Properties
