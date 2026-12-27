"""The published OpenAPI document must describe the running app."""

from __future__ import annotations

from typing import Any

import pytest

from app.main import create_app


@pytest.fixture(scope="module")
def schema() -> dict[str, Any]:
    return create_app().openapi()


def test_notification_stream_is_an_event_stream(schema: dict[str, Any]) -> None:
    content = schema["paths"]["/api/v1/notifications/stream"]["get"]["responses"]["200"]["content"]
    assert list(content) == ["text/event-stream"]
