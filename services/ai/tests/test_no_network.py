"""The autouse loopback guard blocks remote hosts and still allows loopback."""

import socket

import httpx
import pytest


def test_remote_socket_is_blocked():
    with pytest.raises(AssertionError, match="fake it or mark the test network"):
        socket.create_connection(("93.184.215.14", 443), timeout=1)


def test_remote_httpx_is_blocked():
    with pytest.raises((AssertionError, httpx.HTTPError)):
        httpx.get("https://example.com", timeout=1)


def test_loopback_is_allowed():
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()
    client = socket.socket()
    client.connect(listener.getsockname())
    client.close()
    listener.close()
