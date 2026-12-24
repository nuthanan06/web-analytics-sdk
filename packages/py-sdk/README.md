# web-analytics-sdk (Python)

Server SDK for outcomes only the backend knows, like an email failing in a worker. Events go to the same collector as the browser SDK's, with `source: "server"`.

## Install

```sh
uv add "web-analytics-sdk @ git+https://github.com/nuthanan06/web-analytics-sdk@py-v0.3.0#subdirectory=packages/py-sdk"
```

Python 3.11 and up. Its one dependency is `typing_extensions`.

## Use

```python
from web_analytics import Analytics

analytics = Analytics()  # reads ANALYTICS_ENDPOINT and ANALYTICS_WRITE_KEY

analytics.track(
    "email_send_failed",
    user_id="u_123",
    target={"type": "delegate", "id": "d_456"},
    properties={"error_type": "smtp_recipient_refused", "attempt": 2},
)
```

- **Settings:** `Analytics(endpoint=..., write_key=...)` takes the settings directly; arguments win over the environment. If either is missing or unusable, it logs one warning and every call does nothing, so a missing `.env` never breaks the app.
- **`track(name, *, user_id=None, target=None, properties=None)`** queues the event and returns at once; a background thread sends it. It never raises and never waits for the network. `session_id` and `page` are always `None` on server events.
- **One per process:** create one `Analytics()` when the app starts and reuse it. Each one that sends starts a background thread that runs until the process ends, so creating one per request slowly uses up memory.
- **`flush(timeout=10)`** blocks until everything tracked so far is sent, or `timeout` seconds pass, and returns whether all of it was delivered. It runs by itself when the process exits normally, but not when it's stopped by a signal like `SIGTERM` (see [Exit](#exit)).
- **`user_id`** is your app's own ID for the person, never an email. **`target`** is what was acted on: a snake_case `type` and that thing's `id`.

## What's checked

The same rules as the browser SDK, from `schema/`:

- **Dropped, with a warning:**
  - a `name` that isn't `object_action` in snake_case (`email_send_failed`, not `emailFailed` or `signup`), up to 64 characters;
  - `properties` that aren't flat: at most 64 snake_case keys, each value a `str` (up to 1,024 characters), `int`, finite `float`, `bool` or `None`;
  - an event over 32,768 bytes.
- **Sent without the bad part, with a warning:**
  - a property whose value holds an email is left out;
  - an unusable `user_id` or `target` (an email, empty, or over 128 characters) is sent as `None`.

`shared-tests/track-cases.json` holds cases both SDKs run against these rules.

## Warnings

Problems go to the `web_analytics` logger, once per kind of problem, and never include an email or a property value. Events the collector rejected are logged at `DEBUG`:

```python
import logging

logging.getLogger("web_analytics").setLevel(logging.DEBUG)
```

## Delivery

Each `Analytics()` has one background (daemon) thread, with the browser SDK's rules:

- **Batches:** sent once 20 events are waiting or the oldest has waited 5 seconds, with up to 100 events and 500 KB per request.
- **Retries:** a `5xx`, a `429` or a network error is retried with the same events, waiting 1, 2, 4, 8 then 16 seconds (plus up to a second of jitter); a `429` waits as long as its `Retry-After` says, but never less than a second or more than an hour. After six failures in a row that batch is dropped and sending goes on. A `413` splits the batch; a single event too big is dropped. A `400` is dropped, since resending can't fix it. A `401` (wrong write key) stops that `Analytics()`.
- **Memory:** at most 1,000 events wait in memory; past that the oldest are dropped, with one warning, and the next batch the collector takes reports how many (`events_dropped`). Nothing is written to disk.
- **Exit:** when the process exits normally, `flush()` runs for up to 10 seconds, so a script that tracks and ends sends its events. A signal like `SIGTERM` skips it: see below.

### Exit

Python's exit handlers don't run when a process is stopped by `SIGTERM`, which is what most hosts send on every deploy. Events still waiting (up to 5 seconds' worth) are lost then. The SDK doesn't take over signals, since they're your app's, so call `flush()` in your server's shutdown hook. For FastAPI, which Uvicorn and Gunicorn run until `SIGTERM`, use a lifespan:

```python
from contextlib import asynccontextmanager

from fastapi import FastAPI


@asynccontextmanager
async def lifespan(app: FastAPI):
    yield
    analytics.flush()


app = FastAPI(lifespan=lifespan)
```

A worker script that runs until it's stopped needs the same. By default `SIGTERM` ends it without running `finally` blocks either, so handle the signal:

```python
import signal
import sys

signal.signal(signal.SIGTERM, lambda signum, frame: sys.exit(0))  # exit normally, so flush() runs
```

### Forking servers and job queues

After a fork (gunicorn workers, RQ, Celery's prefork pool, `multiprocessing`), the child starts with an empty queue and its own thread, so events queued in the parent are sent once, by the parent. A job process that ends with `os._exit()`, as RQ's do, skips exit handlers: call `flush()` at the end of the job.

```python
def send_reminder(delegate_id: str) -> None:
    try:
        ...
    finally:
        analytics.flush()
```

On macOS, a forked child that looks up the system proxy settings crashes (a known Python-on-macOS limit, also seen with gunicorn). Set `no_proxy=*`, or `OBJC_DISABLE_INITIALIZE_FORK_SAFETY=YES`, when running forking servers locally.

## SQLAlchemy queries

An optional add-on sends an event for each query that's slow or fails. It needs SQLAlchemy 2.x, from the `sqlalchemy` extra; `import web_analytics` never imports SQLAlchemy, so apps without it don't need it.

```sh
uv add "web-analytics-sdk[sqlalchemy] @ git+https://github.com/nuthanan06/web-analytics-sdk@py-v0.3.0#subdirectory=packages/py-sdk"
```

`instrument_engine(engine, analytics, slow_ms=200)` takes an `Engine` or an `AsyncEngine` and returns a function that stops it. With FastAPI:

```python
from contextlib import asynccontextmanager

from fastapi import FastAPI
from sqlalchemy.ext.asyncio import create_async_engine
from web_analytics import Analytics
from web_analytics.sqlalchemy import instrument_engine

analytics = Analytics()
engine = create_async_engine("postgresql+asyncpg://...")


@asynccontextmanager
async def lifespan(app: FastAPI):
    stop = instrument_engine(engine, analytics, slow_ms=200)
    yield
    stop()
    analytics.flush()


app = FastAPI(lifespan=lifespan)
```

| Event | When |
| --- | --- |
| `db_query_slow` | A query succeeded but took more than `slow_ms` milliseconds |
| `db_query_failed` | A query raised. It's never also sent as slow |

| Property | Value |
| --- | --- |
| `statement` | Postgres and SQLite only: the SQL, cleaned (below) and cut to 1,024 characters |
| `statement_id` | Postgres and SQLite only: a short hash of the cleaned SQL, the same everywhere, to group by |
| `operation` | `select`, `insert`, `update`, `delete` or `other` |
| `duration_ms` | How long the query ran, in whole milliseconds |
| `row_count` | Slow only: the rows it changed, or `None` when the driver doesn't say (SQLite for a `SELECT`) |
| `error_type` | Failed only: the exception's class name, like `IntegrityError` |
| `caller` | The app code that ran it, as `app/routes/reports.py:42`, or `None` |
| `suppressed` | How many reports of this statement were skipped since the last one |

- **Never sent:** bound parameters, the database's error message, or literals in the SQL: any of them can hold user data. Comments are removed (nested ones too), string literals (`E'...'` and `$$...$$` included, and `"..."` on SQLite) and numbers become `?`, and whitespace collapses. Only the first 16 KB of a statement is cleaned, so a huge one can't slow the query down.
- **Postgres and SQLite only:** the cleaning follows their SQL. For any other database (MySQL's `\'` escapes, `#` comments and `"strings"` would get through), `statement` and `statement_id` are left out; the other properties are still sent.
- **One `statement_id` however many values:** `$1` becomes `?`, since a longer list renumbers everything after it. `IN (1, 2, 3)`, `IN (:id_1, :id_2)` and `IN ($1::INTEGER, $2::INTEGER)` become `IN (?)`, and a multi-row `VALUES (...), (...)` keeps its first row. Named placeholders (`:name`, `%(name)s`) and names are kept.
- **`duration_ms` is the time to run the query, not to fetch every row**: reading a large result afterwards isn't counted.
- **Fast queries cost almost nothing:** a clock read before and after. Cleaning, hashing and finding the caller only happen for a query that's reported.
- **At most once a minute per statement:** each statement is sent at most once a minute per event, with `suppressed` counting the ones skipped, so a slow query in a loop can't flood the queue. The last 1,000 statements are remembered.
- **Never breaks a query:** the app always gets its own result or exception. A problem in the add-on is logged once to the `web_analytics` logger.
- **Instrumenting twice** with the same `Analytics` doesn't send twice; the first call's `slow_ms` is kept, and the listeners go once every returned `stop` has been called.
- `caller` is relative to the working directory, or starts after `site-packages/`; otherwise it's the file name alone, so a home directory is never sent.

## Testing

```python
from web_analytics import Analytics
from web_analytics.testing import MemoryTransport

transport = MemoryTransport()
analytics = Analytics("https://collector.test", "wk_test", transport=transport)
analytics.track("job_finished")
assert transport.events[0]["name"] == "job_finished"
```

Pass `MemoryTransport(respond)` to answer differently, e.g. `lambda request: TransportResponse(500)`.
