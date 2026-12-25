"""Which address may be read: a public HTTPS host, checked before every hop."""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from collections.abc import Awaitable, Callable

import httpx

from app.domain.validators import validate_https_url

_BLOCKED_HOSTS = {"localhost", "metadata.google.internal"}
_BLOCKED_SUFFIX = (".localhost", ".internal", ".local", ".lan", ".home")
# A public IP can still be this VPS, whose other ports are internal services.
_PORTS = frozenset({80, 443})
# IPv6 ranges that carry an IPv4 target (NAT64, 6to4, v4-compatible) and that
# ``is_global`` reports as public: 64:ff9b::7f00:1 reaches 127.0.0.1 via NAT64.
_V4_EMBEDDING_NETS = tuple(ipaddress.ip_network(n) for n in (
    "::/96", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16"))


type IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address


type HopCheck = Callable[[str], Awaitable[None]]


# Whether a redirect or a navigation may go to this URL. None follows any public URL.
type AllowHop = Callable[[str], bool] | None


def _is_public(ip: IPAddress) -> bool:
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        elif any(ip in net for net in _V4_EMBEDDING_NETS):
            return False
    return ip.is_global and not ip.is_multicast


is_public_ip = _is_public


def _url_host(url: str) -> str:
    """The IDNA-encoded host httpx and httpcore connect to."""
    try:
        return httpx.URL(url).raw_host.decode("ascii").lower()
    except (httpx.InvalidURL, UnicodeError) as e:
        raise ValueError("invalid url") from e


def _reject_blocked_name(host: str) -> None:
    if host in _BLOCKED_HOSTS or host.endswith(_BLOCKED_SUFFIX):
        raise ValueError("host not allowed")


def _resolve_public(host: str) -> list[str]:
    host = host.lower()
    _reject_blocked_name(host)
    try:
        ips = {ipaddress.ip_address(host)}
    except ValueError:
        try:
            infos = socket.getaddrinfo(host, None)
        except socket.gaierror:
            raise ValueError("cannot resolve host") from None
        ips = {ipaddress.ip_address(i[4][0]) for i in infos}
    if not all(_is_public(ip) for ip in ips):
        raise ValueError("host resolves to a private address")
    return [str(ip) for ip in ips]


def _assert_public_sync(url: str) -> list[str]:
    validate_https_url(url)
    host = _url_host(url)
    if httpx.URL(url).port not in (None, *_PORTS):
        raise ValueError("port not allowed")
    return _resolve_public(host)


async def _assert_public(url: str) -> list[str]:
    return await asyncio.to_thread(_assert_public_sync, url)
