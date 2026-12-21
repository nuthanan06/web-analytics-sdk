# web-analytics-sdk

Lightweight analytics SDKs for the browser and Python that batch, retry and deliver product events to your own collector.

Nothing is usable yet: this is step 0, the repo and the contract the SDKs are built against.

## Layout

| Path | What it is |
| --- | --- |
| `schema/` | The single source of truth: the event envelope, the collector contract, and the personal-data rules |
| `packages/js-sdk/` | Browser SDK (TypeScript) |
| `packages/py-sdk/` | Server SDK (Python) |
| `stub-collector/` | A FastAPI app that follows the collector contract, for testing the SDKs. Never deploy it |
| `scripts/generate.mjs` | Generates every package's types from `schema/` |

## The contract

- **`schema/envelope.schema.json`** is one event: the shared fields every event carries, plus a flat `properties` object.
- **`schema/collector.schema.json`** is the body of `POST {endpoint}/v1/batch` (`Batch`) and its 200 response (`BatchResponse`, with per-event `Rejection`s).
- **`schema/personal-data.json`** lists the property keys and value patterns treated as personal data. The SDKs strip matches and the collector rejects them.

From these, `pnpm generate` writes:

- TypeScript types to `packages/js-sdk/src/generated/`
- `TypedDict`s to `packages/py-sdk/src/web_analytics/_generated/`, so the server SDK needs no Pydantic
- Pydantic models to `stub-collector/stub_collector/generated/`, which the stub validates with, plus a copy of `personal-data.json`

CI fails if the generated files don't match `schema/`.

## Development

Needs Node 22+, pnpm, and [uv](https://docs.astral.sh/uv/) (uv installs the right Python itself).

```sh
pnpm install
pnpm generate                  # after any change to schema/
pnpm lint && pnpm typecheck && pnpm test     # JS SDK: eslint, prettier, tsc, vitest

# Python (stub-collector/ and packages/py-sdk/): ruff, mypy --strict, pytest
uv run ruff check . && uv run ruff format --check . && uv run mypy && uv run pytest
```

The Python SDK supports Python 3.11 and up, and CI tests 3.11 to 3.13. Development uses 3.12 (`.python-version`), the same as the SSICSIM backend.

Run the stub collector on http://127.0.0.1:8787:

```sh
cd stub-collector && uv run python -m stub_collector
```

See [`stub-collector/README.md`](stub-collector/README.md) for its configuration, debug endpoints and fault injection.
