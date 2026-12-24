"""Tests run on small databases that are thrown away. Work the app started in the background
must be over before its database goes: SQLite crashes the whole run when a file is deleted
under a thread that still reads it. The live site never deletes its database."""
import threading
import time

import pytest


@pytest.fixture(autouse=True)
def _background_work_ends_with_its_test():
    before = set(threading.enumerate())
    yield
    end = time.monotonic() + 30
    for thread in set(threading.enumerate()) - before:
        if thread is not threading.current_thread():
            thread.join(max(0.0, end - time.monotonic()))
