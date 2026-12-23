"""Expiry-date classification shared by Vehicles and the Store."""

from __future__ import annotations

from datetime import date, timedelta


def expiry_status(expiry: date, *, today: date, notify_days: int) -> str:
    """Classify ``expiry`` as ``"expired"``, ``"due"`` or ``"valid"``.

    Expiring today is ``"due"``, not expired; ``"due"`` covers the inclusive
    ``notify_days`` window.
    """
    if expiry <= today:
        return "expired"
    if expiry <= today + timedelta(days=notify_days):
        return "due"
    return "valid"
