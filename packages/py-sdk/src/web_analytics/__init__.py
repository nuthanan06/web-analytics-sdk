"""Server SDK for web-analytics-sdk: send outcomes only your backend knows to your own collector.

from web_analytics import Analytics

analytics = Analytics()  # reads ANALYTICS_ENDPOINT and ANALYTICS_WRITE_KEY
analytics.track("email_send_failed", user_id="u_123", properties={"error_type": "smtp_refused"})
"""

from typing import Literal

from ._client import Analytics, Target
from ._generated.collector_schema import Batch, BatchResponse, Rejection, RejectionReason
from ._generated.event_schema import AnalyticsEvent, Context, Properties, PropertyValue, Traits, Viewport
from ._transport import Transport, TransportRequest, TransportResponse
from ._version import __version__

SCHEMA_VERSION: Literal[1] = 1
"""The envelope version this SDK sends."""

__all__ = [
    "SCHEMA_VERSION",
    "Analytics",
    "AnalyticsEvent",
    "Batch",
    "BatchResponse",
    "Context",
    "Properties",
    "PropertyValue",
    "Rejection",
    "RejectionReason",
    "Target",
    "Traits",
    "Transport",
    "TransportRequest",
    "TransportResponse",
    "Viewport",
    "__version__",
]
