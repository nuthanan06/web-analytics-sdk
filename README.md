# web-analytics-sdk

Lightweight analytics SDKs for the browser and Python that batch, retry and deliver product events to your own collector.

- **Browser SDK** ([`packages/js-sdk`](packages/js-sdk/README.md)): `track()`, `identify()`, automatic page views, failed and slow requests, JavaScript errors and rage clicks, TanStack Query timings. It batches, retries, sends what's left as the page closes, and saves anything unsent for the next page load.
- **Python SDK** ([`packages/py-sdk`](packages/py-sdk/README.md)): `track()` for outcomes only the server knows, sent from a background thread with the same batching and retries. Safe in forking servers and job queues.
- **One contract** ([`schema/`](schema/README.md)): both SDKs send the same event to `POST /v1/batch`, apply the same rules (shared cases in `shared-tests/`) and never send an email.
- **A stub collector** ([`stub-collector/`](stub-collector/README.md)) for development and tests, and an **example app** ([`examples/`](examples/README.md)): a Next.js app and FastAPI backend whose events a Playwright test checks in CI.

To see it working, follow [`examples/README.md`](examples/README.md).

## Layout

| Path | What it is |
| --- | --- |
| `schema/` | The single source of truth: the event, the collector contract and their documentation |
| `packages/js-sdk/` | Browser SDK (TypeScript) |
| `packages/py-sdk/` | Server SDK (Python) |
| `examples/` | A Next.js app and FastAPI backend using both SDKs, sending to the stub |
| `stub-collector/` | A FastAPI app that follows the collector contract, for testing the SDKs. Never deploy it |
| `scripts/generate.mjs` | Generates every package's types from `schema/` |

## The contract

Everything the SDKs and the collector agree on lives in `schema/`, the single source of truth:

- **`schema/event.schema.json`** is one event: the shared fields every event carries, plus a flat `properties` object.
- **`schema/collector.schema.json`** is the body of `POST {endpoint}/v1/batch` (`Batch`) and its 200 response (`BatchResponse`, with per-event `Rejection`s).

From these, `npm run generate` writes:

- TypeScript types to `packages/js-sdk/src/generated/`
- `TypedDict`s to `packages/py-sdk/src/web_analytics/_generated/`, so the server SDK needs no Pydantic
- Pydantic models to `stub-collector/stub_collector/generated/`, which the stub validates with

CI fails if the generated files don't match `schema/`.

[`schema/README.md`](schema/README.md) covers what the schemas can't express: what senders do with each status, retries, and the rules worth knowing.

Within v1, each side ignores fields it doesn't know instead of rejecting them, so a newer SDK can add an optional field without its events being lost at an older collector.

## Development

Needs Node 22+ (with npm) and [uv](https://docs.astral.sh/uv/) (uv installs the right Python itself).

```sh
npm install
npm run generate               # after any change to schema/
npm run lint && npm run typecheck && npm test   # JS SDK: eslint, prettier, tsc, vitest
npm run test:schema            # compile schema/ with Ajv (strict) and check sample events

# Python (stub-collector/ and packages/py-sdk/): ruff, mypy --strict, pytest
uv run ruff check . && uv run ruff format --check . && uv run mypy && uv run pytest
```

Python code is linted with ruff (`ruff.toml`, shared by every Python project here). The Python SDK supports Python 3.11 and up, and CI tests 3.11 to 3.13. Development uses 3.12 (`.python-version`), the same as the SSICSIM backend.

Lockfiles and generated code are marked as generated in `.gitattributes`, so GitHub collapses them in diffs.

Run the stub collector on http://127.0.0.1:8787:

```sh
cd stub-collector && uv run python -m stub_collector
```

See [`stub-collector/README.md`](stub-collector/README.md) for its configuration, debug endpoints and fault injection.

## Releasing

Each SDK is released on its own, when its version changes on main. Once CI passes there, the Release workflow tags the commit and publishes a GitHub release with notes generated from the PRs merged since that SDK's last release. Merges that don't change a version don't release anything.

| SDK | Change together (a test fails if they differ) | Tag |
| --- | --- | --- |
| Browser | `version` in `packages/js-sdk/package.json` and `SDK_VERSION` in `packages/js-sdk/src/version.ts` | `v<version>` |
| Python | `version` in `packages/py-sdk/pyproject.toml` (then run `uv lock`) and `__version__` in `packages/py-sdk/src/web_analytics/_version.py` | `py-v<version>` |

`shared-tests/track-cases.json` holds `track()` cases both SDKs run, so a rule changed in one SDK and not the other fails a test.
