from __future__ import annotations

import json
import os
import re
import socket
import subprocess
import time
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import jsonschema
import pytest
from web_analytics import _client, _warn

REPO = Path(__file__).resolve().parents[3]
EVENT_SCHEMA = json.loads((REPO / "schema" / "event.schema.json").read_text())
UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")


def assert_matches_schema(event: Any) -> None:
    jsonschema.validate(event, EVENT_SCHEMA)
    assert UUID.match(event["event_id"])


@pytest.fixture(autouse=True)
def fresh_process_warnings(monkeypatch: pytest.MonkeyPatch) -> None:
    """Each test starts as a new process would: no setup warnings given yet, no settings in env."""
    monkeypatch.setattr(_warn, "_warned_in_process", set())
    monkeypatch.delenv("ANALYTICS_ENDPOINT", raising=False)
    monkeypatch.delenv("ANALYTICS_WRITE_KEY", raising=False)


@pytest.fixture(autouse=True)
def no_exit_flush_for_test_clients() -> Iterator[None]:
    """Clients a test leaves failing on purpose would hold up pytest's exit for their flush.
    The exit flush is tested in a subprocess (test_background.py)."""
    yield
    _client._live.clear()


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port: int = sock.getsockname()[1]
        return port


@pytest.fixture(scope="session")
def stub() -> Iterator[str]:
    """The stub collector, run with uv from stub-collector/. Yields its endpoint."""
    port = _free_port()
    endpoint = f"http://127.0.0.1:{port}"
    process = subprocess.Popen(
        ["uv", "run", "--locked", "--quiet", "python", "-m", "stub_collector"],
        cwd=REPO / "stub-collector",
        env={**os.environ, "STUB_PORT": str(port), "STUB_WRITE_KEYS": "wk_test"},
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    try:
        deadline = time.monotonic() + 90  # the first run also installs the stub's dependencies
        while True:
            if process.poll() is not None:
                raise RuntimeError(
                    f"the stub exited: {process.stderr.read().decode() if process.stderr else ''}"
                )
            try:
                with urllib.request.urlopen(f"{endpoint}/healthz", timeout=1):
                    break
            except OSError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(0.2)
        yield endpoint
    finally:
        process.terminate()
        process.wait(timeout=10)
