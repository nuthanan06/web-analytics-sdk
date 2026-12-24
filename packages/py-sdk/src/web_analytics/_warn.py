"""Warnings go to the "web_analytics" logger, each once, and never hold an email or a value."""

from __future__ import annotations

import logging
import threading

logger = logging.getLogger("web_analytics")

_lock = threading.Lock()
_warned_in_process: set[str] = set()


def warn_once_per_process(message: str) -> None:
    """For problems with the setup, which every Analytics() in the process would repeat."""
    with _lock:
        if message in _warned_in_process:
            return
        _warned_in_process.add(message)
    logger.warning(message)


class WarnOnce:
    """One warning per key for one Analytics instance, so a bad call in a loop warns once."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._warned: set[str] = set()

    def __call__(self, key: str, message: str) -> None:
        with self._lock:
            if key in self._warned:
                return
            self._warned.add(key)
        logger.warning(message)
