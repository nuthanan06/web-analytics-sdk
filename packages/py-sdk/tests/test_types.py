from web_analytics import SCHEMA_VERSION, AnalyticsEvent, __version__


def test_package_exposes_contract_types() -> None:
    event: AnalyticsEvent = {
        "event_id": "6f1c2a8e-3b7d-4c55-9a8e-2d1f0b3c4e5a",
        "name": "email_send_failed",
        "source": "server",
        "user_id": "u_123",
        "session_id": None,
        "target_type": "delegate",
        "target_id": "d_456",
        "page": None,
        "timestamp": "2026-12-22T14:02:11Z",
        "schema_version": SCHEMA_VERSION,
        "context": {"sdk_version": __version__},
        "properties": {"error_type": "smtp_recipient_refused"},
    }
    assert event["schema_version"] == 1


def test_version_matches_pyproject() -> None:
    import tomllib
    from pathlib import Path

    pyproject = tomllib.loads((Path(__file__).parents[1] / "pyproject.toml").read_text())
    assert __version__ == pyproject["project"]["version"]
