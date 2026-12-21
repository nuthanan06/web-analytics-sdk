# web-analytics-sdk

Lightweight analytics SDKs for the browser and Python that batch, retry and deliver product events to your own collector.

Nothing is usable yet. The repo is being built in small steps; step 0 is the repo and the contract the SDKs are built against.

## The contract

Everything the SDKs and the collector agree on lives in `schema/`, the single source of truth:

- **`schema/envelope.schema.json`** is one event: the shared fields every event carries, plus a flat `properties` object.
- **`schema/collector.schema.json`** is the body of `POST {endpoint}/v1/batch` (`Batch`) and its 200 response (`BatchResponse`, with per-event `Rejection`s).
- **`schema/personal-data.json`** lists the property keys and value patterns treated as personal data. The SDKs strip matches and the collector rejects them.

Within v1, each side ignores fields it doesn't know instead of rejecting them, so a newer SDK can add an optional field without its events being lost at an older collector.

## Development

Needs Node 22+ (with npm) and [uv](https://docs.astral.sh/uv/) (uv installs the right Python itself).

```sh
npm install
npm run lint                   # eslint and prettier
```

Python code is linted with ruff (`ruff.toml`, shared by every Python project here). Development uses Python 3.12 (`.python-version`), the same as the SSICSIM backend.

Lockfiles and generated code are marked as generated in `.gitattributes`, so GitHub collapses them in diffs.
