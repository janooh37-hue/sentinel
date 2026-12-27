"""A failed scan-inbox drain must show as a failed job in scheduler telemetry."""

from __future__ import annotations

import logging
from datetime import UTC, datetime

import pytest
from apscheduler.events import EVENT_JOB_EXECUTED, JobExecutionEvent

from app.services import scan_inbox_service, scheduler_service


@pytest.mark.parametrize(("drained", "ok"), [(None, False), (0, True), (3, True)])
def test_scan_drain_job_reports_its_outcome(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    drained: int | None,
    ok: bool,
):
    def drain_pending(_session: object) -> int:
        if drained is None:
            raise RuntimeError("synthetic drain failure")
        return drained

    monkeypatch.setattr(scan_inbox_service, "drain_pending", drain_pending)
    caplog.set_level(logging.INFO)

    result = scheduler_service._run_scan_drain()
    scheduler_service._log_job_timing(
        JobExecutionEvent(
            EVENT_JOB_EXECUTED, "scan-drain", "default", datetime.now(UTC), retval=result
        )
    )

    timing = next(r for r in caplog.records if r.msg == "scheduler_job_timing")
    assert timing.ok is ok
    assert scheduler_service.run_drain_once() == (drained or 0)
