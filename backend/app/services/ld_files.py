"""Run one private, on-demand rendition in the dedicated local sandbox."""

import json
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Callable, Sequence
from concurrent.futures import Future
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path, PurePath
from threading import BoundedSemaphore, Thread
from time import monotonic
from typing import BinaryIO, Literal
from uuid import uuid4

from pydantic import SecretStr

from app.api.errors import AppError
from app.config import get_settings
from app.schemas.ld_files import ArchiveListing
from app.services.email_service import EMAIL_ATTACHMENT_ALLOWED_EXTS, EMAIL_ATTACHMENT_MAX_BYTES

MAX_INPUT = EMAIL_ATTACHMENT_MAX_BYTES
MAX_OUTPUT = 32 * 1024 * 1024
WALL_SECONDS = 33
OFFICE = {".doc", ".docx", ".ppt", ".pptx", ".odt", ".rtf"}
SHEETS = {".xls", ".xlsx", ".ods"}
ARCHIVES = {".zip", ".7z", ".rar", ".tar", ".gz", ".tgz"}
CONVERTED = {".svg", ".heic", ".eml", ".msg", ".ics", ".vcf"}
MEDIA_TYPES = {
    "pdf": "application/pdf",
    "image": "image/png",
    "text": "text/plain",
    "archive": "application/json",
    "member": "application/octet-stream",
}
_ERRORS = {
    "PREVIEW_LOCKED": (422, "This file is locked or the password did not unlock it."),
    "PREVIEW_INVALID": (422, "This file is damaged or does not match its file type."),
    "PREVIEW_UNSUPPORTED": (415, "This file or preview mode is not supported."),
    "PREVIEW_LIMIT": (413, "This file exceeds the preview limits."),
    "PREVIEW_UNAVAILABLE": (503, "Preview temporarily unavailable. Try again."),
    "PREVIEW_CHANGED": (409, "This attachment changed. Open it again."),
}
# No worker queue holding uploads or passwords. One slot per API process.
_slot = BoundedSemaphore(1)


type PreviewMode = Literal["preview", "print"]


@dataclass(frozen=True, slots=True)
class PreviewOptions:
    mode: PreviewMode = "preview"
    password: SecretStr | None = None
    member: str | None = None
    member_mode: PreviewMode | None = None
    member_password: SecretStr | None = None


@dataclass(frozen=True, slots=True)
class Rendition:
    kind: str
    body: bytes


@dataclass(frozen=True, slots=True)
class Launch:
    command: list[str]
    env: dict[str, str]
    cleanup: list[str] | None = None


def preview_error(code: str) -> AppError:
    status, message = _ERRORS[code]
    return AppError(code, message, http_status=status)


def check_size(size: int) -> None:
    if not size:
        raise preview_error("PREVIEW_INVALID")
    if not 0 < size <= MAX_INPUT:
        raise preview_error("PREVIEW_LIMIT")


def _launcher() -> Launch:
    settings = get_settings()
    if sys.platform == "win32":
        distribution = settings.preview_wsl_distro
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", distribution):
            raise preview_error("PREVIEW_UNAVAILABLE")
        env = {
            key: os.environ[key]
            for key in ("SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "USERPROFILE", "LOCALAPPDATA")
            if key in os.environ
        }
        root = env.get("SYSTEMROOT")
        if root is None:
            raise preview_error("PREVIEW_UNAVAILABLE")
        executable = Path(root) / "System32" / "wsl.exe"
        return Launch(
            [
                str(executable),
                "-d",
                distribution,
                "--cd",
                "/",
                "-u",
                "root",
                "--exec",
                "/usr/local/bin/ledger-preview",
            ],
            env,
        )

    image = settings.preview_image
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image):
        raise preview_error("PREVIEW_UNAVAILABLE")
    socket = settings.preview_docker_socket
    executable = shutil.which("docker")
    if not executable or not re.fullmatch(r"/[A-Za-z0-9_./-]+\.sock", socket):
        raise preview_error("PREVIEW_UNAVAILABLE")
    docker = [executable, "--host", f"unix://{socket}"]
    name = f"ledger-preview-{uuid4().hex}"
    return Launch(
        [
            *docker,
            "run",
            "--rm",
            "--pull=never",
            "--name",
            name,
            "--init",
            "-i",
            "--network=none",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--read-only",
            "--user=65534:65534",
            "--pids-limit=64",
            "--memory=640m",
            "--memory-swap=640m",
            "--cpus=1",
            "--tmpfs=/work:rw,nosuid,nodev,noexec,size=192m,mode=1777",
            "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777",
            "--shm-size=16m",
            "--ulimit=core=0:0",
            "--ulimit=fsize=33554432:33554432",
            "--log-driver=none",
            image,
        ],
        {"PATH": os.defpath},
        [*docker, "rm", "--force", name],
    )


def _send(pipe: BinaryIO, header: bytes, data: bytes) -> None:
    with pipe:
        try:
            pipe.write(header)
            pipe.write(data)
        except OSError:
            # The worker may fail or reject its header without reading the body.
            # The response and exit status, never this failed pipe, decide the result.
            pass


def _receive(pipe: BinaryIO, result: Future[Rendition]) -> None:
    try:
        raw = pipe.readline(512)
        if not raw.endswith(b"\n"):
            raise ValueError("missing response frame")
        frame = json.loads(raw)
        if not isinstance(frame, dict):
            raise ValueError("invalid response frame")
        if (error := frame.get("error")) is not None:
            if not isinstance(error, str) or error not in _ERRORS or pipe.read(1):
                raise ValueError("invalid error frame")
            result.set_exception(preview_error(error))
            return
        kind, size = frame.get("kind"), frame.get("size")
        if (
            not isinstance(kind, str)
            or kind not in MEDIA_TYPES
            or type(size) is not int
            or not 0 < size <= MAX_OUTPUT
        ):
            raise ValueError("invalid response frame")
        body = pipe.read(size)
        if len(body) != size or pipe.read(1):
            raise ValueError("invalid response length")
        if kind == "archive":
            ArchiveListing.model_validate_json(body)
        if (kind == "pdf" and not body.startswith(b"%PDF-")) or (
            kind == "image" and not body.startswith(b"\x89PNG\r\n\x1a\n")
        ):
            raise ValueError("unexpected response type")
        result.set_result(Rendition(kind, body))
    except (OSError, ValueError):
        result.set_exception(preview_error("PREVIEW_UNAVAILABLE"))


def _discard(command: Sequence[str], env: dict[str, str]) -> None:
    # The sandbox independently owns a shorter hard deadline.
    with suppress(OSError, subprocess.TimeoutExpired):
        subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=3,
            check=False,
            env=env,
        )


def _run(launch: Launch, header: bytes, data: bytes) -> Rendition:
    deadline = monotonic() + WALL_SECONDS
    with subprocess.Popen(
        launch.command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=launch.env,
    ) as process:
        assert process.stdin is not None and process.stdout is not None
        reply: Future[Rendition] = Future()
        writer = Thread(target=_send, args=(process.stdin, header, data), daemon=True)
        reader = Thread(target=_receive, args=(process.stdout, reply), daemon=True)
        writer.start()
        reader.start()
        try:
            result = reply.result(timeout=WALL_SECONDS)
            if process.wait(timeout=max(0, deadline - monotonic())) != 0:
                raise preview_error("PREVIEW_UNAVAILABLE")
            return result
        finally:
            if process.poll() is None:
                if launch.cleanup is not None:
                    _discard(launch.cleanup, launch.env)
                if process.poll() is None:
                    process.kill()
            writer.join(timeout=1)
            reader.join(timeout=1)


def render(
    name: str, size: int | None, read: Callable[[], bytes], options: PreviewOptions
) -> Rendition:
    if size is not None:
        check_size(size)
    ext = PurePath(name).suffix.lower()
    if (
        ext not in EMAIL_ATTACHMENT_ALLOWED_EXTS
        or len(name) > 255
        or not name
        or any(char in name for char in "\\/\x00\r\n")
        or (options.member is not None and ext not in ARCHIVES)
        or (options.member_mode is not None and options.member is None)
        or (options.member_password is not None and options.member_mode is None)
    ):
        raise preview_error("PREVIEW_UNSUPPORTED")
    if options.mode == "print":
        supported = ext in SHEETS
    else:
        supported = ext in OFFICE or ext in ARCHIVES or ext in CONVERTED
    if not supported:
        raise preview_error("PREVIEW_UNSUPPORTED")
    launch = _launcher()
    if not _slot.acquire(blocking=False):
        raise preview_error("PREVIEW_UNAVAILABLE")
    try:
        data = read()
        check_size(len(data))
        header = (
            json.dumps(
                {
                    "name": name,
                    "size": len(data),
                    "mode": options.mode,
                    "member": options.member,
                    "password": options.password.get_secret_value()
                    if options.password is not None
                    else None,
                    "member_mode": options.member_mode,
                    "member_password": (
                        options.member_password.get_secret_value()
                        if options.member_password is not None
                        else None
                    ),
                },
                ensure_ascii=False,
            ).encode("utf-8")
            + b"\n"
        )
        return _run(launch, header, data)
    except (OSError, TimeoutError, subprocess.TimeoutExpired):
        raise preview_error("PREVIEW_UNAVAILABLE") from None
    finally:
        _slot.release()
