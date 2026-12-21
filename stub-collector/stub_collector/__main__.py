"""Run the stub collector: `uv run python -m stub_collector` (STUB_PORT, default 8787)."""

import os

import uvicorn


def main() -> None:
    uvicorn.run(
        "stub_collector.app:create_app_from_env",
        factory=True,
        host=os.environ.get("STUB_HOST", "127.0.0.1"),
        port=int(os.environ.get("STUB_PORT", "8787")),
    )


if __name__ == "__main__":
    main()
