from __future__ import annotations

import functools
import ssl
from typing import Any

import httpx


@functools.cache
def tls_context() -> ssl.SSLContext:
    return httpx.create_ssl_context()


def open_client(transport: Any, timeout: Any) -> httpx.AsyncClient:
    if transport is None:
        return httpx.AsyncClient(timeout=timeout, verify=tls_context())
    return httpx.AsyncClient(transport=transport, timeout=timeout)
