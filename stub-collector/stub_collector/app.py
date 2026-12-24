"""A stub collector that follows the collector contract, for testing the SDKs. Not for production.

Batches are kept in memory. Configuration comes from the environment (see StubConfig.from_env)
or from create_app() in tests.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, ValidationError

from .judge import Accepted, judge

MAX_BATCH_EVENTS = 100
MAX_BATCH_BYTES = 500 * 1024
VIEWER_HTML = (Path(__file__).parent / "viewer.html").read_text(encoding="utf-8")
FAULT_STATUSES = (401, 413, 429, 500)

FaultStatus = Literal[401, 413, 429, 500]


class Fault(BaseModel):
    """Makes POST /v1/batch answer with an error status instead of handling the batch."""

    model_config = ConfigDict(extra="forbid")

    status: FaultStatus
    times: int | None = Field(
        default=None, ge=1, description="How many requests to fail; None means every one."
    )
    retry_after: int = Field(default=1, ge=0, description="Seconds sent in Retry-After with a 429.")


@dataclass(frozen=True)
class StubConfig:
    write_keys: frozenset[str] = frozenset({"wk_test"})
    known_events: frozenset[str] | None = None
    """When set, events with any other name are rejected as unknown_event. None accepts every name."""
    fault: Fault | None = None

    @classmethod
    def from_env(cls) -> StubConfig:
        """STUB_WRITE_KEYS (comma-separated, default wk_test), STUB_KNOWN_EVENTS (comma-separated),
        STUB_FAULT (401, 413, 429 or 500: fail every request)."""
        keys = _split(os.environ.get("STUB_WRITE_KEYS", "wk_test"))
        known = os.environ.get("STUB_KNOWN_EVENTS")
        fault = os.environ.get("STUB_FAULT")
        return cls(
            write_keys=frozenset(keys),
            known_events=frozenset(_split(known)) if known else None,
            fault=Fault(status=int(fault)) if fault else None,
        )


class _IncomingBatch(BaseModel):
    """The batch shell. Events stay raw here so each one can be judged on its own.
    Unknown fields are ignored, as the contract requires within v1."""

    model_config = ConfigDict(extra="ignore", strict=True)

    sent_at: AwareDatetime
    events_dropped: int = Field(default=0, ge=0)
    events: list[Any] = Field(min_length=1)


@dataclass
class _State:
    events: list[dict[str, Any]] = field(default_factory=list)
    batches: list[dict[str, Any]] = field(default_factory=list)
    seen: set[str] = field(default_factory=set)
    fault: Fault | None = None

    def take_fault(self) -> Fault | None:
        fault = self.fault
        if fault and fault.times is not None:
            remaining = fault.times - 1
            self.fault = fault.model_copy(update={"times": remaining}) if remaining else None
        return fault


def create_app(config: StubConfig | None = None) -> FastAPI:
    config = config or StubConfig()
    state = _State()

    app = FastAPI(title="web-analytics stub collector", version="0.0.0")
    # The browser SDK posts cross-origin from the app under test.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["GET", "POST", "DELETE"],
        allow_headers=["Content-Type", "X-Write-Key"],
        expose_headers=["Retry-After"],
    )

    @app.post("/v1/batch")
    async def receive_batch(request: Request, fault: str | None = None) -> Response:
        # Fault order: ?fault= on this request, then POST /debug/fault, then STUB_FAULT.
        if fault is not None:
            if fault not in {str(s) for s in FAULT_STATUSES}:
                return _error(400, "bad_fault", f"fault must be one of {FAULT_STATUSES}")
            injected: Fault | None = Fault(status=int(fault))
        else:
            injected = state.take_fault() or config.fault
        if injected:
            return _fault_response(injected)

        if request.headers.get("x-write-key") not in config.write_keys:
            return _error(401, "bad_write_key", "missing or unknown X-Write-Key")

        body = await request.body()
        if len(body) > MAX_BATCH_BYTES:
            return _error(
                413, "batch_too_large", f"body is {len(body)} bytes; the limit is {MAX_BATCH_BYTES}"
            )
        try:
            # Pydantic's JSON parser accepts NaN and Infinity, which aren't JSON. A strict
            # collector would fail the whole body on one, so reject them here too, or the
            # SDKs' tests pass against the stub and lose whole batches in production.
            json.loads(body, parse_constant=_reject_constant)
        except ValueError as error:
            return _error(400, "bad_batch", f"body: {error}")
        try:
            batch = _IncomingBatch.model_validate_json(body)
        except ValidationError as error:
            first = error.errors(include_url=False)[0]
            where = ".".join(str(p) for p in first["loc"]) or "body"
            return _error(400, "bad_batch", f"{where}: {first['msg']}")
        if len(batch.events) > MAX_BATCH_EVENTS:
            return _error(
                413, "batch_too_large", f"{len(batch.events)} events; the limit is {MAX_BATCH_EVENTS}"
            )

        received_at = _now()
        accepted = duplicates = 0
        rejected: list[dict[str, Any]] = []
        for raw in batch.events:
            verdict = judge(raw, known_events=config.known_events)
            if not isinstance(verdict, Accepted):
                rejected.append(verdict.to_json())
            elif verdict.event_id in state.seen:
                duplicates += 1
            else:
                state.seen.add(verdict.event_id)
                state.events.append({**verdict.event, "received_at": received_at})
                accepted += 1

        state.batches.append(
            {
                "sent_at": batch.sent_at.isoformat(),
                "received_at": received_at,
                "events_dropped": batch.events_dropped,
                "event_count": len(batch.events),
                "accepted": accepted,
                "duplicates": duplicates,
                "rejected": len(rejected),
            }
        )
        return JSONResponse({"accepted": accepted, "duplicates": duplicates, "rejected": rejected})

    # ── Test helpers. Unauthenticated: the stub must never be deployed. ──────────────────────

    @app.get("/debug", response_class=HTMLResponse)
    async def viewer() -> HTMLResponse:
        """A page for reading /debug/events: filter, group and search, with times in Eastern."""
        return HTMLResponse(VIEWER_HTML)

    @app.get("/debug/events")
    async def list_events() -> dict[str, Any]:
        """Stored events (with received_at) and a summary of each batch received."""
        return {"events": state.events, "batches": state.batches}

    @app.delete("/debug/events", status_code=204)
    async def clear_events() -> None:
        """Forget every stored event, batch and seen event_id."""
        state.events.clear()
        state.batches.clear()
        state.seen.clear()

    @app.post("/debug/fault", status_code=204)
    async def set_fault(fault: Fault) -> None:
        """Fail the next `times` batch requests (or all of them) with `status`."""
        state.fault = fault

    @app.delete("/debug/fault", status_code=204)
    async def clear_fault() -> None:
        state.fault = None

    @app.get("/healthz")
    async def health() -> dict[str, bool]:
        return {"ok": True}

    return app


def _reject_constant(name: str) -> None:
    raise ValueError(f"{name} is not valid JSON")


def _fault_response(fault: Fault) -> Response:
    codes = {401: "bad_write_key", 413: "batch_too_large", 429: "rate_limited", 500: "internal_error"}
    response = _error(fault.status, codes[fault.status], "injected fault")
    if fault.status == 429:
        response.headers["Retry-After"] = str(fault.retry_after)
    return response


def _error(status: int, code: str, detail: str) -> JSONResponse:
    return JSONResponse({"error": code, "detail": detail}, status_code=status)


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _split(value: str) -> list[str]:
    return [part.strip() for part in value.split(",") if part.strip()]


def create_app_from_env() -> FastAPI:
    """Entry point for `uvicorn --factory stub_collector.app:create_app_from_env`."""
    return create_app(StubConfig.from_env())
