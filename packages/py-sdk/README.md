# web-analytics-sdk (Python)

Server SDK for outcomes only the backend knows, like an email failing in a worker. Events go to the same collector as the browser SDK's, with `source: "server"`.

## Install

```sh
uv add "web-analytics-sdk @ git+https://github.com/nuthanan06/web-analytics-sdk@py-v0.1.0#subdirectory=packages/py-sdk"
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
- **`track(name, *, user_id=None, target=None, properties=None)`** sends the event right away. It never raises. `session_id` and `page` are always `None` on server events.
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

This version sends each event in its own request, on the calling thread, with a 10-second timeout. A failed send logs a warning and the event is lost. A `401` (wrong write key) stops that `Analytics()` from sending. Background sending with batching and retries is coming next.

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
