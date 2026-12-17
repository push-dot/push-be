"""The in-memory R2 bucket every test gets (conftest.py). File bytes live only in R2, so a fake
source row carries an object_key: object_key(b"...") stores the bytes and returns the key."""

import hashlib

STORE: dict[str, bytes] = {}


def object_key(data: bytes | memoryview | None) -> str | None:
    if data is None:
        return None
    raw = bytes(data)
    key = "test/" + hashlib.sha256(raw).hexdigest()
    STORE[key] = raw
    return key
