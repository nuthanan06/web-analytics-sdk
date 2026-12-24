# Stub collector

A small FastAPI app that follows the collector contract in `schema/collector.schema.json`, for testing the SDKs. It keeps everything in memory, and its debug endpoints have no authentication. **Never deploy it.**

```sh
uv run python -m stub_collector      # http://127.0.0.1:8787 (STUB_HOST, STUB_PORT)
uv run pytest
uv run ruff check . && uv run ruff format --check . && uv run mypy
```

## `POST /v1/batch`

The checks run in this order:

| Check | Answer |
| --- | --- |
| A fault is set (see below) | that fault's status |
| `X-Write-Key` missing or unknown | 401 |
| Body over 500 KB | 413 |
| Not valid JSON (including `NaN` or `Infinity`, which Python's `json.dumps` writes by default), not a valid `Batch` shell, or no events (unknown batch fields are ignored) | 400 |
| More than 100 events | 413 |
| Otherwise | 200, with `accepted`, `duplicates` and `rejected` |

On a 200, each event is judged on its own:

| Reason | When |
| --- | --- |
| `bad_envelope` | It isn't a JSON object, is over 32 KB, or any envelope field is missing, has the wrong type, or breaks its pattern. Validation is strict, so `"123"` and `123` are different. |
| `bad_timestamp` | `timestamp` isn't an ISO 8601 string with a time zone. Clock skew is never a rejection: a real collector corrects it with `sent_at`. |
| `bad_property` | A property is nested or an array, a key isn't snake_case, a string is over 1,024 characters, or there are over 64 properties |
| `personal_data` | A string property, `user_id`, `target_id` or `page` contains an email address (`page` is URL-decoded first, so `%40` counts as `@`). This is a safety net; the tracking plan is the main protection. |
| `unknown_event` | `STUB_KNOWN_EVENTS` is set and the name isn't in it |

Fields that v1 doesn't define are ignored, not rejected, so a newer SDK's events still get through. They are also left out of what's stored, so nothing unchecked is kept. An event whose `event_id` is already stored counts as a duplicate and isn't stored again. A `received_at` sent by the client is overwritten.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `STUB_WRITE_KEYS` | `wk_test` | Comma-separated write keys to accept |
| `STUB_KNOWN_EVENTS` | unset (any name) | Comma-separated event names; any other name is rejected as `unknown_event` |
| `STUB_FAULT` | unset | `401`, `413`, `429` or `500`: answer every batch with it |

In tests, call `create_app(StubConfig(...))` instead.

## Debug endpoints

| Endpoint | Does |
| --- | --- |
| `GET /debug` | A page for reading the stored events and batches: search, filter by source or event, group by session, user, page or minute, with times in Eastern, UTC or your own zone. Updates every 2 seconds |
| `GET /debug/events` | `{"events": [...], "batches": [...]}`: stored events with `received_at`, and a summary of every batch, including `events_dropped` |
| `DELETE /debug/events` | Clears events, batches and the dedupe memory |
| `POST /debug/fault` | `{"status": 500, "times": 2}` fails the next 2 batches, then recovers. Leave out `times` to fail until cleared. A 429 sends `Retry-After: retry_after` (default 1). |
| `DELETE /debug/fault` | Clears the runtime fault |
| `GET /healthz` | `{"ok": true}` |

Faults can also be set per request with `POST /v1/batch?fault=429`. When several are set, the order is: the query flag, then `/debug/fault`, then `STUB_FAULT`.
