"""Stub collector for testing the web-analytics SDKs. Not for production."""

from .app import StubConfig, create_app, create_app_from_env

__all__ = ["StubConfig", "create_app", "create_app_from_env"]
