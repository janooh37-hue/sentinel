"""No endpoint may do blocking work on the event loop.

One such upload or broadcast freezes every other user's request until it ends.
"""

from __future__ import annotations

import ast
import inspect
import textwrap

from fastapi.routing import APIRoute

from app.main import create_app

_DB_WORK = ("_service.", "db.commit", "db.execute", "db.scalar", "db.get")
#: Streams: every tick opens its own session in a worker thread.
_EXEMPT = {"stream"}


def test_async_endpoints_do_not_call_services_directly() -> None:
    offenders: set[str] = set()
    for route in create_app().routes:
        if not isinstance(route, APIRoute) or not inspect.iscoroutinefunction(route.endpoint):
            continue
        name = route.endpoint.__name__
        if name in _EXEMPT:
            continue
        tree = ast.parse(textwrap.dedent(inspect.getsource(route.endpoint)))
        # A lambda here is the work handed to a thread.
        threaded = {
            id(n) for lam in ast.walk(tree) if isinstance(lam, ast.Lambda) for n in ast.walk(lam)
        }
        for call in ast.walk(tree):
            if id(call) in threaded:
                continue
            if isinstance(call, ast.Call):
                target = ast.unparse(call.func)
                if any(part in target + "." for part in _DB_WORK) and not target.endswith("_read"):
                    offenders.add(f"{name}: {target}")
    assert not offenders
