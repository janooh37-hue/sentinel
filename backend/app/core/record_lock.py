"""One change at a time to the files of one record.

An upload reads a record's file list, writes the file, then saves the list. Two
uploads to the same record at the same moment would each save a list without the
other's file. Uploads run on worker threads, so they take turns here per record;
uploads to different records do not wait for each other.
"""

from __future__ import annotations

import threading

# ponytail: per-process, fine for the single uvicorn worker; two records that
# share a slot merely wait for each other. Never hold two of these at once.
_SLOTS = tuple(threading.Lock() for _ in range(256))


def record_lock(kind: str, record_id: int | str) -> threading.Lock:
    """The lock for one record; hold it from reading the row until it is saved."""
    return _SLOTS[hash((kind, record_id)) % len(_SLOTS)]
