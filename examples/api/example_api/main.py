"""A tiny API for the example app. Each route does what a real one would, then sends a server event
for the outcome only the backend knows. Run: uv run --env-file .env uvicorn example_api.main:app"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Annotated

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel
from web_analytics import Analytics

# One per process, at module level: it reads ANALYTICS_ENDPOINT and ANALYTICS_WRITE_KEY.
analytics = Analytics()


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    yield
    # Exit handlers don't run on SIGTERM, which hosts send on every deploy, so send what's left here.
    analytics.flush()


app = FastAPI(lifespan=lifespan)

# Demo accounts: username -> the app's own user ID. Every password is "demo".
USERS = {"ada": "u_ada", "grace": "u_grace"}
DELEGATES = [
    {"id": "d_1", "country": "Canada", "committee": "UNSC"},
    {"id": "d_2", "country": "Kenya", "committee": "WHO"},
    {"id": "d_3", "country": "Japan", "committee": "UNSC"},
]


def current_user(authorization: Annotated[str | None, Header()] = None) -> str:
    """The signed-in user's ID. A real app checks a session or token; the demo trusts the header."""
    user_id = (authorization or "").removeprefix("Bearer ").strip()
    if user_id not in USERS.values():
        raise HTTPException(401, "sign in first")
    return user_id


User = Annotated[str, Depends(current_user)]


class Login(BaseModel):
    username: str
    password: str


@app.post("/api/login")
def login(body: Login) -> dict[str, str]:
    user_id = USERS.get(body.username)
    if user_id is None or body.password != "demo":
        # No user_id: the person isn't known. Never send the username they typed.
        analytics.track("login_failed", properties={"reason": "bad_credentials"})
        raise HTTPException(401, "wrong username or password")
    analytics.track("login_succeeded", user_id=user_id)
    return {"user_id": user_id}


@app.get("/api/delegates")
def delegates(user_id: User) -> list[dict[str, str]]:
    return DELEGATES


@app.post("/api/export")
def export(user_id: User) -> dict[str, int]:
    analytics.track("csv_exported", user_id=user_id, properties={"row_count": len(DELEGATES)})
    return {"row_count": len(DELEGATES)}


@app.get("/api/reports/{report_id}")
def report(report_id: str, user_id: User) -> None:
    # Always fails, to show a failure the browser sees (api_request_failed) next to the cause only
    # the server knows.
    analytics.track(
        "report_generation_failed",
        user_id=user_id,
        target={"type": "report", "id": report_id},
        properties={"error_type": "query_timeout"},
    )
    raise HTTPException(500, "the report timed out")
