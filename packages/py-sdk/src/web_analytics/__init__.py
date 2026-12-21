"""Server SDK for web-analytics-sdk.

The public API (Analytics, track, flush) arrives in later steps. For now this exposes the
contract types generated from schema/.
"""

from typing import Literal

from ._generated.collector_schema import Batch, BatchResponse, Rejection, RejectionReason
from ._generated.envelope_schema import Context, Envelope, Properties, PropertyValue, Traits, Viewport

__version__ = "0.0.0"

SCHEMA_VERSION: Literal[1] = 1
"""The envelope version this SDK sends."""

__all__ = [
    "SCHEMA_VERSION",
    "Batch",
    "BatchResponse",
    "Context",
    "Envelope",
    "Properties",
    "PropertyValue",
    "Rejection",
    "RejectionReason",
    "Traits",
    "Viewport",
    "__version__",
]
