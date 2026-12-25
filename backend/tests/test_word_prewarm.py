"""Starting Word early must never cost the person, or the next paper, anything."""

from __future__ import annotations

import multiprocessing
import time
from concurrent.futures import Future, ProcessPoolExecutor
from functools import partial
from types import SimpleNamespace

import pytest

from app.services import _pdf_executor


class _Pool:
    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.started: list[Future[str]] = []

    def submit(self, *_args: object) -> Future[str]:
        if self.error is not None:
            raise self.error
        self.started.append(Future())
        return self.started[-1]


@pytest.fixture()
def windows(monkeypatch: pytest.MonkeyPatch) -> list[object]:
    """Pretend to be the Windows server; returns the pools that were replaced."""
    reaped: list[object] = []
    monkeypatch.setattr(_pdf_executor.sys, "platform", "win32")
    monkeypatch.delenv("GSSG_INLINE_PDF", raising=False)
    monkeypatch.setattr(_pdf_executor, "_last_used", float("-inf"))
    monkeypatch.setattr(_pdf_executor, "_restart_idle_timer", lambda _pool: None)
    monkeypatch.setattr(_pdf_executor, "_reap_wedged_pool", reaped.append)
    return reaped


def _use(monkeypatch: pytest.MonkeyPatch, pool: _Pool) -> _Pool:
    monkeypatch.setattr(_pdf_executor, "get_executor", lambda: pool)
    return pool


def test_opening_several_papers_starts_word_once(windows, monkeypatch) -> None:
    pool = _use(monkeypatch, _Pool())
    for _ in range(3):
        _pdf_executor.prewarm()
    assert len(pool.started) == 1
    pool.started[0].set_result("16.0")


def test_a_failed_early_start_does_not_break_the_page(windows, monkeypatch) -> None:
    _use(monkeypatch, _Pool(OSError("paging file too small")))
    _pdf_executor.prewarm()


def test_word_hung_while_starting_is_replaced(windows, monkeypatch) -> None:
    timers: list[object] = []

    class Timer:
        def __init__(self, _seconds: float, fire) -> None:
            self.fire = fire
            timers.append(self)

        def start(self) -> None: ...
        def cancel(self) -> None: ...

    monkeypatch.setattr(_pdf_executor.threading, "Timer", Timer)
    pool = _use(monkeypatch, _Pool())
    _pdf_executor.prewarm()
    timers[0].fire()
    assert windows == [pool]


def test_no_early_start_while_a_paper_is_being_made(windows, monkeypatch) -> None:
    pool = _use(monkeypatch, _Pool())
    monkeypatch.setattr(_pdf_executor, "_active", 1)
    _pdf_executor.prewarm()
    assert pool.started == []


def _hang() -> None:
    time.sleep(60)


def test_a_paper_waiting_behind_a_hung_start_is_still_made(monkeypatch) -> None:
    """Real worker processes: the hung one is replaced and the paper runs after."""
    monkeypatch.setattr(  # start workers the way Windows does
        _pdf_executor,
        "ProcessPoolExecutor",
        partial(ProcessPoolExecutor, mp_context=multiprocessing.get_context("spawn")),
    )
    monkeypatch.setattr(_pdf_executor, "_executor", None)
    monkeypatch.setattr(_pdf_executor, "_last_used", float("-inf"))
    monkeypatch.setattr(_pdf_executor, "PREWARM_TIMEOUT_SECONDS", 1.0)
    monkeypatch.setattr(_pdf_executor, "_restart_idle_timer", lambda _pool: None)
    monkeypatch.setattr(_pdf_executor.word_pdf, "word_version", _hang)
    monkeypatch.delenv("GSSG_INLINE_PDF", raising=False)
    with monkeypatch.context() as start:
        start.setattr(_pdf_executor, "sys", SimpleNamespace(platform="win32"))
        _pdf_executor.prewarm()
    hung = _pdf_executor.get_executor()
    try:
        assert _pdf_executor.run_in_worker(max, 1, 2, timeout=20) == 2
        assert _pdf_executor.get_executor() is not hung
    finally:
        _pdf_executor.get_executor().shutdown(wait=True)
