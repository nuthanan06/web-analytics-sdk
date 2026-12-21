"""Stub collector for testing the web-analytics SDKs. Not for production."""

from .app import Fault, StubConfig, create_app, create_app_from_env

__all__ = ["Fault", "StubConfig", "create_app", "create_app_from_env"]
