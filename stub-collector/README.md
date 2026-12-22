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
| `X-Write-Key` missing or unknown | 401 |
| Body over 500 KB | 413 |
| Not valid JSON (including `NaN` or `Infinity`, which Python's `json.dumps` writes by default), not a valid `Batch` shell, or no events (unknown batch fields are ignored) | 400 |
| More than 100 events | 413 |
| Otherwise | 200, with `accepted`, `duplicates` and `rejected` |

On a 200, every event that is a JSON object with a string `event_id` is accepted for now; per-event validation comes next. An event whose `event_id` is already stored counts as a duplicate and isn't stored again. A `received_at` sent by the client is overwritten.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `STUB_WRITE_KEYS` | `wk_test` | Comma-separated write keys to accept |

In tests, call `create_app(StubConfig(...))` instead.

## Debug endpoints

| Endpoint | Does |
| --- | --- |
| `GET /debug/events` | `{"events": [...], "batches": [...]}`: stored events with `received_at`, and a summary of every batch, including `events_dropped` |
| `DELETE /debug/events` | Clears events, batches and the dedupe memory |
| `GET /healthz` | `{"ok": true}` |
