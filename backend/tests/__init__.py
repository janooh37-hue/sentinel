"""Backend tests.

Importing the app and collecting the tests creates objects that live until the end of the
run, and the garbage collector scans them again and again: a quarter of the CPU time of a
CI shard. So it stays off until ``conftest.pytest_collection_finish`` sets them aside.
"""

import gc

gc.disable()
