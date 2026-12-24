"""Background sending: batching, retries, the in-memory limit, flush(), exit and fork."""

from __future__ import annotations

import itertools
import json
import logging
import subprocess
import sys
import textwrap
import threading
import time
import urllib.request
import uuid
from collections.abc import Callable, Iterator

import pytest
from web_analytics import Analytics, TransportRequest, TransportResponse, _queue
from web_analytics.testing import MemoryTransport, accept_all

from .conftest import REPO

Respond = Callable[[TransportRequest], TransportResponse]


@pytest.fixture(autouse=True)
def fast_waits(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_queue, "BACKOFF_SECONDS", (0.01, 0.01, 0.01, 0.01, 0.01))
    monkeypatch.setattr(_queue, "JITTER_SECONDS", 0.0)
    monkeypatch.setattr(_queue, "MIN_RETRY_AFTER_SECONDS", 0.01)


def analytics_with(respond: Respond = accept_all) -> tuple[Analytics, MemoryTransport]:
    transport = MemoryTransport(respond)
    return Analytics("https://collector.test", "wk_test", transport=transport), transport


def answers(*statuses: int) -> Respond:
    """Answer with each status in turn, then 200 from then on."""
    queue = list(statuses)

    def respond(request: TransportRequest) -> TransportResponse:
        return TransportResponse(queue.pop(0)) if queue else accept_all(request)

    return respond


def wait_until(condition: Callable[[], bool], timeout: float = 5) -> None:
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.01)


class TestBatching:
    def test_sends_20_events_as_one_batch_without_a_flush(self) -> None:
        analytics, transport = analytics_with()
        for i in range(20):
            analytics.track("job_finished", properties={"i": i})
        wait_until(lambda: len(transport.requests) == 1)
        assert len(transport.requests[0].batch["events"]) == 20

    def test_sends_fewer_events_once_the_oldest_has_waited(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(_queue, "BATCH_DELAY_SECONDS", 0.1)
        analytics, transport = analytics_with()
        analytics.track("job_finished")
        assert transport.requests == []
        wait_until(lambda: len(transport.requests) == 1)

    def test_track_never_waits_for_the_network(self) -> None:
        def slow(request: TransportRequest) -> TransportResponse:
            time.sleep(0.5)
            return accept_all(request)

        analytics, _ = analytics_with(slow)
        started = time.monotonic()
        for _ in range(25):
            analytics.track("job_finished")
        assert time.monotonic() - started < 0.2
        assert analytics.flush(timeout=5)

    def test_events_keep_their_order_and_ids_across_batches(self) -> None:
        analytics, transport = analytics_with()
        for i in range(245):
            analytics.track("job_finished", properties={"i": i})
        assert analytics.flush(timeout=5)
        assert len(transport.requests) > 1
        assert [e["properties"]["i"] for e in transport.events] == list(range(245))
        assert len({e["event_id"] for e in transport.events}) == 245

    def test_a_backlog_goes_in_batches_of_up_to_100(self) -> None:
        gate = threading.Event()

        def held(request: TransportRequest) -> TransportResponse:
            gate.wait(5)
            return accept_all(request)

        analytics, transport = analytics_with(held)
        analytics.track("job_finished", properties={"i": -1})
        analytics.flush(timeout=0.05)  # starts sending it, and the collector holds the request
        for i in range(250):
            analytics.track("job_finished", properties={"i": i})
        gate.set()
        assert analytics.flush(timeout=5)

        assert [len(r.batch["events"]) for r in transport.requests] == [1, 100, 100, 50]


class TestRetries:
    @pytest.mark.parametrize("status", [429, 500, 503])
    def test_retries_the_same_batch_until_it_s_taken(self, status: int) -> None:
        analytics, transport = analytics_with(answers(status, status))
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)
        assert len(transport.requests) == 3
        assert len({r.batch["events"][0]["event_id"] for r in transport.requests}) == 1

    def test_retries_after_a_network_error(self) -> None:
        calls = 0

        def flaky(request: TransportRequest) -> TransportResponse:
            nonlocal calls
            calls += 1
            if calls == 1:
                raise TimeoutError
            return accept_all(request)

        analytics, transport = analytics_with(flaky)
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)
        assert len(transport.requests) == 2

    def test_a_429_waits_as_long_as_retry_after_says(self, monkeypatch: pytest.MonkeyPatch) -> None:
        sent_at: list[float] = []

        def limited(request: TransportRequest) -> TransportResponse:
            sent_at.append(time.monotonic())
            if len(sent_at) == 1:
                return TransportResponse(429, retry_after=0.3)
            return accept_all(request)

        analytics, _ = analytics_with(limited)
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)
        assert sent_at[1] - sent_at[0] >= 0.3

    def test_a_retry_after_of_0_still_waits(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(_queue, "MIN_RETRY_AFTER_SECONDS", 0.2)
        sent_at: list[float] = []

        def limited(request: TransportRequest) -> TransportResponse:
            sent_at.append(time.monotonic())
            return TransportResponse(429, retry_after=0) if len(sent_at) < 3 else accept_all(request)

        analytics, _ = analytics_with(limited)
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)
        assert len(sent_at) == 3
        assert all(later - earlier >= 0.2 for earlier, later in itertools.pairwise(sent_at))

    def test_a_huge_retry_after_waits_at_most_the_limit(self, monkeypatch: pytest.MonkeyPatch) -> None:
        monkeypatch.setattr(_queue, "MAX_RETRY_AFTER_SECONDS", 0.1)
        calls = 0

        def limited(request: TransportRequest) -> TransportResponse:
            nonlocal calls
            calls += 1
            return TransportResponse(429, retry_after=float("inf")) if calls == 1 else accept_all(request)

        analytics, transport = analytics_with(limited)
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)
        assert len(transport.requests) == 2

    def test_gives_up_on_a_batch_after_six_failures_and_reports_it(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        analytics, transport = analytics_with(answers(*[503] * 6))
        with caplog.at_level(logging.WARNING, logger="web_analytics"):
            analytics.track("job_finished")
            assert not analytics.flush(timeout=5)
        assert len(transport.requests) == 6
        assert "failed 6 times in a row, so a batch of 1 events was dropped" in caplog.text

        # Sending goes on, and the next batch reports the loss until the collector takes it.
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)
        assert transport.requests[-1].batch["events_dropped"] == 1
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)
        assert transport.requests[-1].batch["events_dropped"] == 0

    def test_a_413_splits_the_batch_until_it_fits(self) -> None:
        def small_only(request: TransportRequest) -> TransportResponse:
            return TransportResponse(413) if len(request.batch["events"]) > 2 else accept_all(request)

        analytics, transport = analytics_with(small_only)
        for i in range(5):
            analytics.track("job_finished", properties={"i": i})
        assert analytics.flush(timeout=5)
        delivered = [r.batch["events"] for r in transport.requests if len(r.batch["events"]) <= 2]
        assert [e["properties"]["i"] for batch in delivered for e in batch] == list(range(5))

    def test_a_401_stops_sending_and_drops_what_s_queued(self) -> None:
        analytics, transport = analytics_with(answers(401))
        for _ in range(3):
            analytics.track("job_finished")
        assert not analytics.flush(timeout=5)
        analytics.track("job_finished")
        assert not analytics.flush(timeout=5)
        assert len(transport.requests) == 1


class TestMemoryLimit:
    def test_holds_at_most_1000_events_and_reports_the_rest(self, caplog: pytest.LogCaptureFixture) -> None:
        gate = threading.Event()

        def held(request: TransportRequest) -> TransportResponse:
            gate.wait(5)
            return accept_all(request)

        analytics, transport = analytics_with(held)
        analytics.track("job_finished", properties={"i": -1})
        analytics.flush(timeout=0.05)  # starts sending it, and the collector holds the request
        with caplog.at_level(logging.WARNING, logger="web_analytics"):
            for i in range(1010):
                analytics.track("job_finished", properties={"i": i})
        gate.set()
        assert analytics.flush(timeout=5)

        assert len(transport.events) == 1000
        assert [r.batch["events_dropped"] for r in transport.requests[:3]] == [0, 11, 0]
        # The oldest waiting events went; the one being sent stayed.
        assert transport.events[0]["properties"]["i"] == -1
        assert transport.events[1]["properties"]["i"] == 11
        assert caplog.text.count("more than 1000 events are waiting") == 1


class TrackOnWarning(logging.Handler):
    """A log handler that calls track() from another thread for each SDK warning, as an app's
    "report every error" handler might while another thread holds the handler's lock. That thread
    can only finish if the warning was logged with the queue's lock free."""

    def __init__(self, analytics: Analytics) -> None:
        super().__init__(logging.WARNING)
        self.analytics = analytics
        self.blocked: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        tracker = threading.Thread(target=self.analytics.track, args=("warning_logged",), daemon=True)
        tracker.start()
        tracker.join(timeout=2)
        if tracker.is_alive():
            self.blocked.append(record.getMessage())


@pytest.fixture
def track_on_warning() -> Iterator[Callable[[Analytics], TrackOnWarning]]:
    logger = logging.getLogger("web_analytics")
    handlers: list[TrackOnWarning] = []

    def attach(analytics: Analytics) -> TrackOnWarning:
        handler = TrackOnWarning(analytics)
        logger.addHandler(handler)
        handlers.append(handler)
        return handler

    yield attach
    for handler in handlers:
        logger.removeHandler(handler)


class TestWarningsAndLogHandlers:
    def test_the_gave_up_warning_is_logged_with_the_queue_free(
        self, track_on_warning: Callable[[Analytics], TrackOnWarning]
    ) -> None:
        analytics, _ = analytics_with(answers(*[503] * 6))
        handler = track_on_warning(analytics)
        analytics.track("job_finished")
        assert not analytics.flush(timeout=5)
        assert handler.blocked == []

    def test_the_queue_full_warning_is_logged_with_the_queue_free(
        self, track_on_warning: Callable[[Analytics], TrackOnWarning]
    ) -> None:
        gate = threading.Event()

        def held(request: TransportRequest) -> TransportResponse:
            gate.wait(5)
            return accept_all(request)

        analytics, _ = analytics_with(held)
        handler = track_on_warning(analytics)
        for _ in range(1001):
            analytics.track("job_finished")
        gate.set()
        assert handler.blocked == []


class TestFlush:
    def test_is_true_with_nothing_queued(self) -> None:
        analytics, _ = analytics_with()
        assert analytics.flush()

    def test_is_false_when_the_collector_doesn_t_answer_in_time(self) -> None:
        def hung(request: TransportRequest) -> TransportResponse:
            time.sleep(1)
            return accept_all(request)

        analytics, _ = analytics_with(hung)
        analytics.track("job_finished")
        started = time.monotonic()
        assert not analytics.flush(timeout=0.2)
        assert time.monotonic() - started < 0.5

    def test_is_false_when_analytics_is_off(self) -> None:
        assert not Analytics().flush()

    def test_waits_only_for_events_tracked_before_it(self) -> None:
        analytics, _ = analytics_with()
        analytics.track("job_finished")
        assert analytics.flush(timeout=5)


def stored(endpoint: str, run: str) -> list[str]:
    """Names of the events from one test run stored at the stub."""
    with urllib.request.urlopen(f"{endpoint}/debug/events", timeout=5) as response:
        body = json.loads(response.read())
    events = body["events"] if isinstance(body, dict) else body
    return sorted(e["name"] for e in events if e["properties"].get("run") == run)


def script_env(endpoint: str, run: str) -> dict[str, str]:
    return {
        "PYTHONPATH": str(REPO / "packages" / "py-sdk" / "src"),
        "ANALYTICS_ENDPOINT": endpoint,
        "ANALYTICS_WRITE_KEY": "wk_test",
        "RUN": run,
        # macOS crashes a forked child that looks up the system's proxy settings (Objective-C
        # code); an explicit no_proxy skips that lookup. Linux doesn't need it.
        "no_proxy": "*",
    }


def run_script(code: str, endpoint: str, run: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", textwrap.dedent(code)],
        env=script_env(endpoint, run),
        capture_output=True,
        text=True,
        timeout=30,
    )


def test_a_script_that_tracks_then_exits_sends_its_events(stub: str) -> None:
    run = uuid.uuid4().hex
    result = run_script(
        """
        import os
        from web_analytics import Analytics

        analytics = Analytics()
        for _ in range(3):
            analytics.track("script_finished", properties={"run": os.environ["RUN"]})
        # No flush(): the exit handler sends them.
        """,
        stub,
        run,
    )
    assert result.returncode == 0, result.stderr
    assert stored(stub, run) == ["script_finished"] * 3


@pytest.mark.skipif(sys.platform == "win32", reason="needs SIGTERM")
def test_a_worker_stopped_by_sigterm_sends_its_events_with_the_readme_s_handler(stub: str) -> None:
    run = uuid.uuid4().hex
    code = """
        import os, signal, sys, time
        from web_analytics import Analytics

        signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(0))
        analytics = Analytics()
        for _ in range(3):
            analytics.track("worker_stopped", properties={"run": os.environ["RUN"]})
        print("ready", flush=True)
        time.sleep(30)
    """
    process = subprocess.Popen(
        [sys.executable, "-c", textwrap.dedent(code)],
        env=script_env(stub, run),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert process.stdout is not None
    assert process.stdout.readline() == "ready\n"
    process.terminate()
    assert process.wait(timeout=15) == 0
    assert stored(stub, run) == ["worker_stopped"] * 3


@pytest.mark.skipif(not hasattr(__import__("os"), "fork"), reason="needs fork()")
def test_a_forked_job_sends_its_own_events_and_not_its_parent_s(stub: str) -> None:
    run = uuid.uuid4().hex
    result = run_script(
        """
        import os, warnings
        from web_analytics import Analytics

        warnings.simplefilter("ignore", DeprecationWarning)  # fork() with a thread running
        run = os.environ["RUN"]
        analytics = Analytics()
        analytics.track("parent_started", properties={"run": run})  # queued, not sent yet

        pid = os.fork()
        if pid == 0:
            # Like an RQ job: track, flush, then leave without running exit handlers.
            analytics.track("job_completed", properties={"run": run})
            os._exit(0 if analytics.flush() else 1)

        _, status = os.waitpid(pid, 0)
        assert os.waitstatus_to_exitcode(status) == 0, "the child's flush() failed"
        analytics.track("parent_finished", properties={"run": run})
        """,
        stub,
        run,
    )
    assert result.returncode == 0, result.stderr
    assert stored(stub, run) == ["job_completed", "parent_finished", "parent_started"]


@pytest.mark.parametrize(
    ("header", "seconds"),
    [("120", 120.0), (" 7 ", 7.0), ("-3", None), ("soon", None), ("", None), (None, None)],
)
def test_parse_retry_after(header: str | None, seconds: float | None) -> None:
    from email.message import Message

    from web_analytics._transport import parse_retry_after

    headers = Message()
    if header is not None:
        headers["Retry-After"] = header
    assert parse_retry_after(headers) == seconds


def test_parse_retry_after_reads_an_http_date() -> None:
    from email.message import Message
    from email.utils import formatdate

    from web_analytics._transport import parse_retry_after

    headers = Message()
    headers["Retry-After"] = formatdate(time.time() + 60, usegmt=True)
    wait = parse_retry_after(headers)
    assert wait is not None and 55 <= wait <= 61
