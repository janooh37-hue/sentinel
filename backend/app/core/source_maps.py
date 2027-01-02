"""Translate a browser stack from the built JavaScript to ``frontend/src``.

The build writes ``<chunk>.js.map`` beside each hashed chunk. The maps hold
positions only, no source text, and are never served.
"""

from __future__ import annotations

import functools
import json
import re
from pathlib import Path

ASSETS_DIR = Path(__file__).resolve().parents[1] / "static" / "assets"

_FRAME = re.compile(
    r"(?:https?://[^\s/()@]+)?/assets/([\w.-]+-[\w-]{8}\.js):(\d{1,7}):(\d{1,7})", re.ASCII
)
#: A browser writes the stack, so bound the work one report can ask for.
_MAX_FRAMES = 30
_MAX_CHUNKS = 8

_VLQ = {
    char: value
    for value, char in enumerate("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
}


def _deltas(segment: str) -> list[int]:
    """Decode one base64-VLQ mapping segment."""
    out: list[int] = []
    value = shift = 0
    for char in segment:
        digit = _VLQ[char]
        value |= (digit & 31) << shift
        if digit & 32:
            shift += 5
        else:
            out.append(-(value >> 1) if value & 1 else value >> 1)
            value = shift = 0
    return out


def _source_name(path: str) -> str:
    """``src/pages/X.tsx`` for our own code, ``node_modules/<package>/…`` for a library."""
    if "node_modules/" in path:
        return "node_modules/" + path.rpartition("node_modules/")[2]
    return path.lstrip("./")


@functools.lru_cache(maxsize=128)
def _originals(
    assets: Path, chunk: str, wanted: tuple[tuple[int, int], ...]
) -> dict[tuple[int, int], str]:
    """Source ``file:line`` of each 1-based ``(line, column)`` in *chunk* that has one."""
    try:
        data = json.loads((assets / f"{chunk}.map").read_bytes())
        sources: list[str] = data["sources"]
        lines: list[str] = data["mappings"].split(";")
        last = max(line for line, _ in wanted)

        def place(source: int, line: int) -> str:
            return f"{_source_name(sources[source])}:{line + 1}"

        found: dict[tuple[int, int], str] = {}
        source = original = 0
        for number, text in enumerate(lines[:last], 1):
            columns = sorted(column for line, column in wanted if line == number)
            column = 0
            here: tuple[int, int] | None = None
            for segment in filter(None, text.split(",")):
                step = _deltas(segment)
                column += step[0]
                while columns and columns[0] - 1 < column:
                    if here:
                        found[number, columns[0]] = place(*here)
                    columns.pop(0)
                here = None
                if len(step) >= 4:
                    source += step[1]
                    original += step[2]
                    if columns:
                        here = source, original
            if here:
                found.update({(number, rest): place(*here) for rest in columns})
        return found
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        return {}  # No map for this chunk, such as one from an older release.


def translate(stack: str, assets: Path | None = None) -> tuple[str, str | None]:
    """Return *stack* with source positions, and the innermost one in our own code."""
    frames = list(_FRAME.finditer(stack))[:_MAX_FRAMES]
    wanted: dict[str, set[tuple[int, int]]] = {}
    for frame in frames:
        if frame[1] in wanted or len(wanted) < _MAX_CHUNKS:
            wanted.setdefault(frame[1], set()).add((int(frame[2]), int(frame[3])))
    found = {
        chunk: _originals(assets or ASSETS_DIR, chunk, tuple(sorted(positions)))
        for chunk, positions in wanted.items()
    }
    out: list[str] = []
    own: str | None = None
    end = 0
    for frame in frames:
        place = found.get(frame[1], {}).get((int(frame[2]), int(frame[3])))
        if place is None:
            continue
        out += (stack[end : frame.start()], place)
        end = frame.end()
        if own is None and place.startswith("src/"):
            own = place
    return "".join(out) + stack[end:], own


__all__ = ["translate"]
