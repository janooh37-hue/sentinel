"""Single-worker process that owns Word for every PDF operation.

COM objects (Word.Application) must live on the main thread of their STA
apartment, so every conversion runs in one long-lived worker process. One
worker serializes Word work (two Word instances never race over a document)
and lets ``word_pdf`` keep Word warm between calls.

A call that exceeds its timeout kills the worker; ``word_pdf`` binds each
Word to the worker's kill-on-close job, so its Word dies too, and the next
call builds a fresh pool. After ``IDLE_QUIT_SECONDS`` without work the
worker quits its Word.

Set GSSG_INLINE_PDF=1 to skip the process pool and run in the calling
thread — for pytest (forking inside pytest on Windows is fragile) and CI
without Word.
"""

from __future__ import annotations

import contextlib
import hashlib
import logging
import os
import subprocess
import sys
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from concurrent.futures import CancelledError, Future, ProcessPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeoutError
from concurrent.futures.process import BrokenProcessPool
from pathlib import Path
from typing import TYPE_CHECKING, Any, cast

from app.core import word_pdf

if TYPE_CHECKING:
    from app.core.signature_layout import SignatureLayout

log = logging.getLogger(__name__)

IDLE_QUIT_SECONDS = 120.0
PREWARM_TIMEOUT_SECONDS = 30.0  # a cold start takes 1-5 s

_executor: ProcessPoolExecutor | None = None
_idle_timer: threading.Timer | None = None
_lock = threading.RLock()
_hung_at_start: ProcessPoolExecutor | None = None
_active = 0  # real calls waiting for or running in the worker
_last_used = float("-inf")  # monotonic time Word was last used or asked to start

_MEASUREMENT_CACHE_MAX = 32
_measurement_cache: OrderedDict[tuple[str, str, int], SignatureLayout] = OrderedDict()


def get_executor() -> ProcessPoolExecutor:
    global _executor
    with _lock:
        if _executor is None:
            _executor = ProcessPoolExecutor(max_workers=1)
        return _executor


def _reap_wedged_pool(executor: ProcessPoolExecutor) -> None:
    """Kill the timed-out or broken worker (its Word dies with its job) and
    drop the singleton so the next call builds a fresh pool. Without this
    the single worker slot stays wedged and every later conversion times out."""
    global _executor
    with _lock:
        if _executor is executor:
            _executor = None
    for pid, proc in list((executor._processes or {}).items()):
        log.warning("Reaping wedged PDF worker pid=%s", pid)
        try:
            if sys.platform == "win32":
                subprocess.run(
                    ["taskkill", "/T", "/F", "/PID", str(pid)], check=False, capture_output=True
                )
            else:
                proc.kill()
        except Exception:
            log.exception("Failed to kill wedged PDF worker pid=%s", pid)
    executor.shutdown(wait=False, cancel_futures=True)


def _timed(
    fn: Callable[..., Any], *args: object, **kwargs: object
) -> tuple[Any, float, float, list[dict[str, Any]]]:
    """Worker side of ``run_in_worker``: run ``fn`` and report when it started
    and finished (wall clock, comparable across processes) plus the Word
    conversions it made. The worker has no log handlers; the caller logs."""
    word_pdf.take_timings()  # drop leftovers from untimed calls (idle quit)
    started = time.time()
    result = fn(*args, **kwargs)
    return result, started, time.time(), word_pdf.take_timings()


def _run_in_pool(
    fn: Callable[..., Any],
    args: tuple[object, ...],
    kwargs: dict[str, object],
    timeout: float,
    submitted: float,
) -> tuple[Any, float, float, list[dict[str, Any]]]:
    global _last_used
    executor = get_executor()
    try:
        fut = executor.submit(_timed, fn, *args, **kwargs)
    except BrokenProcessPool:  # the worker died while idle; replace it
        _reap_wedged_pool(executor)
        executor = get_executor()
        fut = executor.submit(_timed, fn, *args, **kwargs)
    try:
        try:
            timed = fut.result(timeout=timeout)
        except (BrokenProcessPool, CancelledError):
            if executor is not _hung_at_start:
                raise
            # This call only waited behind an early start that hung; run it now.
            executor = get_executor()
            timed = executor.submit(_timed, fn, *args, **kwargs).result(timeout=timeout)
    except (FutureTimeoutError, BrokenProcessPool, CancelledError):
        log.warning(
            "pdf_worker_timeout",
            extra={
                "op": fn.__name__,
                "timeout_s": timeout,
                "waited_ms": round((time.time() - submitted) * 1000, 1),
            },
        )
        _reap_wedged_pool(executor)
        raise
    _last_used = time.monotonic()
    _restart_idle_timer(executor)
    return timed


def run_in_worker[T](fn: Callable[..., T], *args: object, timeout: float, **kwargs: object) -> T:
    """Run ``fn`` in the Word worker (or inline under GSSG_INLINE_PDF=1)."""
    global _active
    submitted = time.time()
    if os.environ.get("GSSG_INLINE_PDF") == "1":
        try:
            timed = _timed(fn, *args, **kwargs)
        finally:
            word_pdf.quit_word()
    else:
        with _lock:
            _active += 1
        try:
            timed = _run_in_pool(fn, args, kwargs, timeout, submitted)
        finally:
            with _lock:
                _active -= 1
    result, started, finished, conversions = timed
    log.info(
        "pdf_worker_op",
        extra={
            "op": fn.__name__,
            "queue_ms": round((started - submitted) * 1000, 1),
            "run_ms": round((finished - started) * 1000, 1),
            "total_ms": round((time.time() - submitted) * 1000, 1),
            "conversions": conversions,
        },
    )
    return cast("T", result)


def prewarm() -> None:
    """Start Word ahead of a conversion the caller expects soon. Never waits.

    A cold start costs 1-3 s, and a third of conversions paid it. Opening a
    paper to sign it, or a form to fill in, comes well before the conversion.
    """
    global _last_used
    if sys.platform != "win32" or os.environ.get("GSSG_INLINE_PDF") == "1":
        return
    with _lock:  # a real call that starts now sees this one, or is seen here
        now = time.monotonic()
        if _active or now - _last_used < IDLE_QUIT_SECONDS / 2:
            return  # in use, still warm, or already starting
        _last_used = now
        executor = get_executor()
        try:
            started = executor.submit(word_pdf.word_version)
        except (RuntimeError, OSError):  # pool broken, or no process to spare
            log.warning("could not start Word early; the next conversion will", exc_info=True)
            return
        _restart_idle_timer(executor)

    def give_up() -> None:
        # Word hung while starting. Replace the worker, or it blocks the next paper.
        global _hung_at_start
        if not started.done():
            _hung_at_start = executor
            _reap_wedged_pool(executor)

    watchdog = threading.Timer(PREWARM_TIMEOUT_SECONDS, give_up)
    watchdog.daemon = True
    watchdog.start()

    def finished(start: Future[str]) -> None:
        watchdog.cancel()
        if not start.cancelled() and (error := start.exception()) is not None:
            log.warning("could not start Word early", exc_info=error)

    started.add_done_callback(finished)


def _restart_idle_timer(executor: ProcessPoolExecutor) -> None:
    global _idle_timer
    with _lock:
        if _idle_timer is not None:
            _idle_timer.cancel()
        _idle_timer = threading.Timer(IDLE_QUIT_SECONDS, _quit_idle_word, (executor,))
        _idle_timer.daemon = True
        _idle_timer.start()


def _quit_idle_word(executor: ProcessPoolExecutor) -> None:
    if _executor is not executor:
        return  # reaped since; its worker and Word are gone
    with contextlib.suppress(RuntimeError):  # pool shut down
        executor.submit(word_pdf.quit_word)


def _convert_in_subprocess(docx_path_str: str) -> str | None:
    path = word_pdf.convert(Path(docx_path_str))
    return str(path) if path else None


def convert_docx_to_pdf(docx_path: Path) -> Path | None:
    """Convert *docx_path* to a sibling PDF. ``None`` if Word fails; raises
    ``TimeoutError`` if Word hangs (the worker is killed and replaced)."""
    raw = run_in_worker(_convert_in_subprocess, str(docx_path), timeout=120)
    return Path(raw) if raw else None


def _measure_in_subprocess(docx_path_str: str, *, force: bool = False) -> SignatureLayout:
    """Measure once per byte-identical DOCX and Word/layout version.

    ``force`` keeps the post-move safety measurement mandatory while still
    refreshing the cached layout for a later editor open.
    """
    from app.core import signature_layout

    docx_path = Path(docx_path_str)
    with docx_path.open("rb") as source:
        source_sha256 = hashlib.file_digest(source, "sha256").hexdigest()
    key = (
        source_sha256,
        word_pdf.word_version(),
        signature_layout.SIGNATURE_LAYOUT_SCHEMA_VERSION,
    )
    if not force:
        cached = _measurement_cache.get(key)
        if cached is not None:
            _measurement_cache.move_to_end(key)
            return cached

    layout = signature_layout.measure_signature_layout(
        docx_path, converter=word_pdf.convert, source_sha256=source_sha256
    )
    _measurement_cache[key] = layout
    if len(_measurement_cache) > _MEASUREMENT_CACHE_MAX:
        _measurement_cache.popitem(last=False)
    return layout


def measure_signature_position(docx_path: Path) -> SignatureLayout:
    """Measure every marked signature's physical page/position in
    *docx_path* — see ``signature_layout.measure_signature_layout``."""
    return run_in_worker(_measure_in_subprocess, str(docx_path), timeout=180)


def _move_in_subprocess(
    source_str: str,
    destination_str: str,
    *,
    signature_id: str,
    page: int,
    x: float,
    y: float,
    layout: SignatureLayout,
    before_pdf_str: str,
    width_pt: float | None = None,
) -> tuple[SignatureLayout, str]:
    """Performs the move (and optional aspect-locked resize to *width_pt*),
    converts the result, remeasures it, and validates the remeasured result
    against the request — entirely inside the one worker, so the whole
    operation is one serialized unit against ordinary PDF conversion.
    Raises the ``signature_layout`` error taxonomy directly;
    ``ProcessPoolExecutor`` re-raises it in the calling process. Returns
    ``(after_layout, after_pdf_path_str)`` — the CLEAN converted PDF (never a
    probe-marked measurement artifact) a caller may publish."""
    from app.core import signature_layout

    source = Path(source_str)
    destination = Path(destination_str)
    signature_layout.write_signature_position(
        source,
        destination,
        signature_id=signature_id,
        page=page,
        x=x,
        y=y,
        layout=layout,
        width_pt=width_pt,
    )
    after_pdf = word_pdf.convert(destination)
    if after_pdf is None:
        raise signature_layout.SignatureRenderFailedError(
            f"Word conversion failed while publishing {destination}"
        )
    after_layout = _measure_in_subprocess(str(destination), force=True)
    signature_layout.validate_move(
        before_docx=source,
        after_docx=destination,
        before_pdf=Path(before_pdf_str),
        after_pdf=after_pdf,
        signature_id=signature_id,
        requested_page=page,
        requested_x=x,
        requested_y=y,
        layout_after=after_layout,
        requested_width_pt=width_pt,
    )
    return after_layout, str(after_pdf)


def move_signature_position(
    source: Path,
    destination: Path,
    *,
    signature_id: str,
    page: int,
    x: float,
    y: float,
    layout: SignatureLayout,
    before_pdf: Path,
    width_pt: float | None = None,
) -> tuple[SignatureLayout, Path]:
    """Move (and, with *width_pt*, resize) *signature_id*, convert,
    remeasure, and validate in one worker unit — see
    ``signature_layout.write_signature_position``/``validate_move``.
    Returns ``(after_layout, after_pdf_path)``. Raises
    the ``signature_layout`` error taxonomy on any failure; *destination* is
    left on disk for the caller to clean up on a raised error (plan §7.9
    assigns that to the caller, which knows which files it newly owns)."""
    after_layout, after_pdf_str = run_in_worker(
        _move_in_subprocess,
        str(source),
        str(destination),
        signature_id=signature_id,
        page=page,
        x=x,
        y=y,
        layout=layout,
        before_pdf_str=str(before_pdf),
        width_pt=width_pt,
        timeout=240,
    )
    return after_layout, Path(after_pdf_str)


def _background_in_subprocess(docx_path_str: str, signature_id: str) -> str:
    from app.core import signature_layout

    pdf_path = signature_layout.render_signature_free_background(
        Path(docx_path_str), signature_id=signature_id, converter=word_pdf.convert
    )
    return str(pdf_path)


def _reassign_in_subprocess(
    source_str: str,
    destination_str: str,
    *,
    signature_id: str,
    image_bytes: bytes,
    layout: SignatureLayout,
    before_pdf_str: str,
) -> tuple[SignatureLayout, str]:
    """Swaps the signature image, converts, remeasures, and validates that
    NOTHING but the target signature's image changed — same one-worker unit
    as `_move_in_subprocess`, but the target's position is expected to stay
    put (only the image changes)."""
    from app.core import signature_layout

    source = Path(source_str)
    destination = Path(destination_str)
    signature_layout.replace_signature_image(
        source, destination, signature_id=signature_id, image_bytes=image_bytes
    )
    after_pdf = word_pdf.convert(destination)
    if after_pdf is None:
        raise signature_layout.SignatureRenderFailedError(
            f"Word conversion failed while publishing {destination}"
        )
    after_layout = signature_layout.measure_signature_layout(
        destination, converter=word_pdf.convert
    )
    before_geometry = layout.drawings[signature_id]
    signature_layout.validate_move(
        before_docx=source,
        after_docx=destination,
        before_pdf=Path(before_pdf_str),
        after_pdf=after_pdf,
        signature_id=signature_id,
        requested_page=before_geometry.page,
        requested_x=before_geometry.x,
        requested_y=before_geometry.y,
        layout_after=after_layout,
    )
    return after_layout, str(after_pdf)


def reassign_signature_image(
    source: Path,
    destination: Path,
    *,
    signature_id: str,
    image_bytes: bytes,
    layout: SignatureLayout,
    before_pdf: Path,
) -> tuple[SignatureLayout, Path]:
    """Swap, convert, remeasure, and validate *signature_id*'s image in one
    worker unit — see `signature_layout.replace_signature_image`/
    `validate_move`. Returns `(after_layout, after_pdf_path)`. Raises the
    `signature_layout` error taxonomy on any failure; *destination* is left
    on disk for the caller to clean up on a raised error."""
    after_layout, after_pdf_str = run_in_worker(
        _reassign_in_subprocess,
        str(source),
        str(destination),
        signature_id=signature_id,
        image_bytes=image_bytes,
        layout=layout,
        before_pdf_str=str(before_pdf),
        timeout=240,
    )
    return after_layout, Path(after_pdf_str)


def render_signature_free_background(docx_path: Path, *, signature_id: str) -> Path:
    """Render *docx_path* with *signature_id*'s image hidden behind a
    same-extent transparent placeholder — see
    ``signature_layout.render_signature_free_background``. The returned PDF
    lives in a fresh temporary directory the CALLER owns and must clean up."""
    return Path(run_in_worker(_background_in_subprocess, str(docx_path), signature_id, timeout=180))
