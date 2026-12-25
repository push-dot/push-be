from __future__ import annotations

import asyncio
import ipaddress
import logging
import os
import re
import socket
import time
import urllib.robotparser
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from html.parser import HTMLParser
from urllib.parse import quote, urldefrag, urljoin

import httpx

try:  # Pyodide (Cloudflare Workers) ships httpx without httpcore.
    import httpcore
    from httpcore._backends.auto import AutoBackend
except ImportError:  # pragma: no cover - Workers only
    httpcore = None
    AutoBackend = None

from app.domain.validators import validate_https_url

_UA = "PushBot/1.0 (+https://push.devcyjoon.tech/bot)"
# identity: a gzip bomb can inflate one 64 KB chunk far past _MAX_BYTES.
_HEADERS = {"User-Agent": _UA, "Accept-Language": "ko,en;q=0.8", "Accept-Encoding": "identity"}
_MAX_BYTES = 1_000_000
_MAX_TEXT = 8000
_MAX_HOPS = 6
_HTTP_TIMEOUT = 15
_ROBOTS_TIMEOUT = 5
_ROBOTS_MAX_BYTES = 100_000
_ROBOTS_TTL = 3600
_SITE_PAUSE_SECONDS = 2.0
ROBOTS_REASON = (
    "이 사이트는 자동으로 읽는 것을 허용하지 않아요. "
    "공고 내용을 복사해 붙여 넣어 주세요."
)
RENDER_LIMIT_REASON = (
    "이 페이지는 브라우저로 열어야 다 읽을 수 있는데, 이번 달 브라우저 사용 시간을 다 썼어요. "
    "다음 달에 다시 열 수 있어요. 지금은 내용을 복사해 붙여 넣어 주세요."
)
# host -> monotonic time of the last page request; host -> (expires, parsed robots or None).
_last_site_request: dict[str, float] = {}
_robots_cache: dict[str, tuple[float, urllib.robotparser.RobotFileParser | None]] = {}
# httpx timeouts are per read; these cap a slow-drip server end to end.
_FETCH_DEADLINE = 25
_RENDER_DEADLINE = 60
_URL_RE = re.compile(r"https?://[^\s<>\"'\)\]]+")
# A Korean particle typed straight after a URL ("…/jobs/1을 요약해 줘") is not part of it. Only a
# real particle right after a letter or digit ends the URL: "?q=react개발자" and "/2024년" are
# values, so they stay. A Hangul segment or value ("/채용/1", "?q=개발") stays too.
# shortcut: a particle after a Hangul segment ("/채용을") stays, since a Korean word can end in that
# syllable, so such a link still asks; match by prefix in user_supplied if it bites.
_PARTICLES = ("에서", "에게", "으로", "까지", "부터", "처럼", "보다", "이랑", "한테", "이에요", "입니다",
              "은", "는", "이", "가", "을", "를", "의", "에", "로", "와", "과", "도", "만", "랑", "요",
              "을(를", "이(가", "은(는")
_COPULA = ("이고", "이라서", "이라", "이나", "인데", "인가")
# A chain is one particle or copula form, then more of them or a plain connective: "에서는", "으로만",
# "이고", "인데", "이라서". Only a chain right after a letter or digit ends the URL.
_PARTICLE_RE = re.compile(
    rf"(?<=[A-Za-z0-9])(?:{'|'.join(map(re.escape, _PARTICLES + _COPULA))})"
    rf"(?:{'|'.join(map(re.escape, _PARTICLES + _COPULA + ('고', '나', '서', '라서')))})*$")
_WS_RE = re.compile(r"\s+")
_BLOCKED_HOSTS = {"localhost", "metadata.google.internal"}
_BLOCKED_SUFFIX = (".localhost", ".internal", ".local", ".lan", ".home")
# A public IP can still be this VPS, whose other ports are internal services.
_PORTS = frozenset({80, 443})
# IPv6 ranges that carry an IPv4 target (NAT64, 6to4, v4-compatible) and that
# ``is_global`` reports as public: 64:ff9b::7f00:1 reaches 127.0.0.1 via NAT64.
_V4_EMBEDDING_NETS = tuple(ipaddress.ip_network(n) for n in (
    "::/96", "64:ff9b::/96", "64:ff9b:1::/48", "2002::/16"))
_CHROMIUM_ARGS = [
    # Chromium skips the proxy for loopback unless told otherwise.
    "--proxy-bypass-list=<-loopback>",
    # WebRTC UDP does not go through the proxy.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
]

# Each render is a Chromium process; a few concurrent jobs must not OOM the worker.
_RENDER_SLOTS = asyncio.Semaphore(2)

type IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
type HopCheck = Callable[[str], Awaitable[None]]
# Whether a redirect or a navigation may go to this URL. None follows any public URL.
type AllowHop = Callable[[str], bool] | None


@dataclass(frozen=True)
class Page:
    url: str  # where the text came from, after redirects
    text: str
    reason: str = ""  # why a page could not be read, when the site asked us not to


class LeftSite(Exception):
    """A redirect led to a URL the caller's permission does not cover. Nothing of it was read."""

    def __init__(self, to: str):
        super().__init__(to)
        self.to = to


class RobotsDisallowed(Exception):
    """robots.txt asked us not to read this URL. Nothing of it was fetched."""

    def __init__(self, url: str):
        super().__init__(url)
        self.url = url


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


async def _fetch_robots(
    client: httpx.AsyncClient, host: str
) -> urllib.robotparser.RobotFileParser | None:
    """robots.txt for one host. Missing or unreachable means allowed."""
    url = f"https://{host}/robots.txt"
    try:
        async with client.stream("GET", url, timeout=_ROBOTS_TIMEOUT) as r:
            if r.status_code != 200:
                return None
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) >= _ROBOTS_MAX_BYTES:
                    break
    except Exception:
        return None
    parser = urllib.robotparser.RobotFileParser()
    parser.set_url(url)
    try:
        parser.parse(
            bytes(buf[:_ROBOTS_MAX_BYTES]).decode("utf-8", errors="replace").splitlines()
        )
    except Exception:
        return None
    return parser


async def _robots_allows(client: httpx.AsyncClient, url: str) -> bool:
    host = _url_host(url)
    now = time.monotonic()
    cached = _robots_cache.get(host)
    if cached is not None and cached[0] > now:
        parser = cached[1]
    else:
        parser = await _fetch_robots(client, host)
        _robots_cache[host] = (now + _ROBOTS_TTL, parser)
    return parser is None or parser.can_fetch("PushBot", url)


async def _pause_site(host: str) -> None:
    # shortcut: per-process only; a shared limiter (Redis) when more than one worker fetches
    now = time.monotonic()
    last = _last_site_request.get(host)
    if last is not None:
        wait = _SITE_PAUSE_SECONDS - (now - last)
        if wait > 0:
            await asyncio.sleep(wait)
    _last_site_request[host] = time.monotonic()


class _PinnedBackend:
    """Connects only to IPs validated for the host; never re-resolves DNS."""

    def __init__(self, pins: dict[str, list[str]]):
        self._pins = pins
        self._inner = AutoBackend()

    def __getattr__(self, name: str):
        return getattr(self._inner, name)

    async def connect_tcp(self, host: str, port: int, timeout=None,
                          local_address=None, socket_options=None):
        ips = self._pins.get(host.lower())
        if not ips:
            raise httpcore.ConnectError("host was not validated: " + host)
        err: Exception | None = None
        for ip in ips:
            try:
                return await self._inner.connect_tcp(
                    ip, port, timeout, local_address, socket_options)
            except Exception as e:
                err = e
        raise err


class _PinnedTransport(httpx.AsyncBaseTransport):
    def __init__(self):
        self.pins: dict[str, list[str]] = {}
        self._pool = httpcore.AsyncConnectionPool(
            network_backend=_PinnedBackend(self.pins))

    async def handle_async_request(self, request: httpx.Request):
        from httpx._transports.default import AsyncResponseStream, map_httpcore_exceptions
        req = httpcore.Request(
            method=request.method,
            url=httpcore.URL(
                scheme=request.url.raw_scheme,
                host=request.url.raw_host,
                port=request.url.port,
                target=request.url.raw_path),
            headers=request.headers.raw,
            content=request.stream,
            extensions=request.extensions)
        with map_httpcore_exceptions():
            resp = await self._pool.handle_async_request(req)
        return httpx.Response(
            status_code=resp.status, headers=resp.headers,
            stream=AsyncResponseStream(resp.stream),
            extensions=resp.extensions)

    async def aclose(self) -> None:
        await self._pool.aclose()


async def _pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError) as exc:
        # The normal end of a tunnel: one side hung up.
        logging.getLogger(__name__).debug("tunnel side ended: %s", type(exc).__name__)
        return
    finally:
        writer.close()


def _parse_connect_target(line: bytes) -> tuple[str, int] | None:
    try:
        target = line.split()[1].decode("ascii", "replace")
        if target.startswith("["):
            host, _, port = target[1:].partition("]:")
            return host, int(port)
        host, _, port = target.rpartition(":")
        return host, int(port)
    except (IndexError, ValueError):
        return None


async def _start_egress_proxy() -> tuple[asyncio.AbstractServer, int]:
    async def handle(reader, writer):
        try:
            line = await asyncio.wait_for(reader.readline(), timeout=10)
            parsed = _parse_connect_target(line) if line.startswith(b"CONNECT ") else None
            while await reader.readline() not in (b"\r\n", b"\n", b""):
                pass
            if parsed is None:
                writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                await writer.drain()
                return
            host, port = parsed
            try:
                if port not in _PORTS:
                    raise ValueError("port not allowed")
                ips = await asyncio.to_thread(_resolve_public, host)
            except Exception:
                writer.write(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                await writer.drain()
                return
            remote = None
            for ip in ips:
                try:
                    remote = await asyncio.open_connection(ip, port)
                    break
                except OSError:
                    continue
            if remote is None:
                writer.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                await writer.drain()
                return
            writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            await writer.drain()
            r2, w2 = remote
            await asyncio.gather(_pipe(reader, w2), _pipe(r2, writer))
        except Exception as exc:
            logging.getLogger(__name__).warning("tunnel failed: %s", type(exc).__name__)
        finally:
            writer.close()

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    return server, port


def find_urls(text: str) -> list[str]:
    seen, out = set(), []
    for u in _URL_RE.findall(text or ""):
        u = _PARTICLE_RE.sub("", u.rstrip(".,;:!?"))
        if u not in seen:
            seen.add(u)
            out.append(u)
    return out


class _TextExtractor(HTMLParser):
    _SKIP = frozenset({"script", "style", "noscript", "svg"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.size = 0
        self._skipping = 0

    def handle_starttag(self, tag: str, attrs: list) -> None:
        if tag in self._SKIP:
            self._skipping += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in self._SKIP and self._skipping:
            self._skipping -= 1

    def handle_data(self, data: str) -> None:
        if not self._skipping and (words := " ".join(data.split())):
            self.parts.append(words)
            self.size += len(words) + 1


def _html_to_text(html: str, chunk: int = 65536) -> str:
    # A linear parser: the old regex strip was quadratic on unclosed tags.
    parser = _TextExtractor()
    for start in range(0, len(html), chunk):
        parser.feed(html[start:start + chunk])
        if parser.size > _MAX_TEXT:
            break
    return " ".join(parser.parts)[:_MAX_TEXT]


_MIN_TEXT = 1500


class RenderLimit(Exception):
    """The month's browser time is used up."""


async def _render_remote(url: str, allow_hop: AllowHop,
                         robots_ok: Callable[[str], Awaitable[bool]],
                         landed: list[str] | None = None) -> str:
    """The Cloudflare browser reads the page. It stays on the host we already checked, and the
    page it ended on must pass the same rules as every other hop."""
    from app.browser import worker_client

    client = worker_client.reader()
    for wait in (3, 6, 0):
        try:
            page = await client.render(url)
            break
        except worker_client.BrowserWorkerError as err:
            if err.code == "BROWSER_MONTH_LIMIT":
                raise RenderLimit from err
            if err.code != "BROWSER_BUSY" or not wait:
                raise
            await asyncio.sleep(wait)
    final = str(page.get("url") or "")
    if final != url and not ((allow_hop is None or allow_hop(final)) and await robots_ok(final)):
        return ""
    if final != url and landed is not None:
        landed.append(final)
    return _WS_RE.sub(" ", str(page.get("text") or "")).strip()[:_MAX_TEXT]


async def _render_text(url: str, allow_hop: AllowHop = None,
                       robots_ok: Callable[[str], Awaitable[bool]] | None = None,
                       landed: list[str] | None = None) -> str:
    """The local browser reads the page. An address the page itself moves on to (script, meta
    refresh, a redirect inside the browser) passes the same rules as every other hop; `landed`
    gets the one it ended on."""
    def moved(address: str) -> bool:
        return robots_ok is not None and urldefrag(address).url != urldefrag(url).url

    async def guard(route):
        req_url = route.request.url
        if not req_url.startswith(("http://", "https://")):
            await route.continue_()
            return
        leaves = allow_hop is not None and not allow_hop(req_url)
        if leaves and route.request.is_navigation_request():
            await route.abort()
            return
        try:
            await asyncio.to_thread(_assert_public_sync, req_url)
        except Exception:
            await route.abort()
            return
        request = route.request
        # The main frame only: what a frame inside the page loads does not move the page.
        if (robots_ok is not None and request.is_navigation_request()
                and request.frame.parent_frame is None and moved(req_url)
                and not await robots_ok(req_url)):
            await route.abort()
            return
        await route.continue_()

    async def arrived(final: str) -> bool:
        # The guard is not asked about a redirect the browser follows: check the last address too.
        if robots_ok is None or not final.startswith("http") or not moved(final):
            return True
        if not ((allow_hop is None or allow_hop(final)) and await robots_ok(final)):
            return False
        if landed is not None:
            landed.append(final)
        return True

    async with _RENDER_SLOTS:
        if robots_ok is None:
            return await _render_with_browser(url, guard)
        return await _render_with_browser(url, guard, arrived)


async def _render_with_browser(
        url: str, guard, arrived: Callable[[str], Awaitable[bool]] | None = None) -> str:
    from playwright.async_api import TimeoutError as PlaywrightTimeoutError
    from playwright.async_api import async_playwright

    proxy_server, proxy_port = await _start_egress_proxy()
    try:
        async with async_playwright() as p:
            args = list(_CHROMIUM_ARGS)
            if os.environ.get("PLAYWRIGHT_NO_SANDBOX") == "1":
                args += ["--no-sandbox", "--disable-dev-shm-usage"]
            launch = {"proxy": {"server": f"http://127.0.0.1:{proxy_port}"},
                      "args": args}
            browser = await p.chromium.launch(**launch)
            try:
                page = await browser.new_page(
                    user_agent=_UA, locale="ko-KR")
                await page.route("**/*", guard)
                await page.goto(url, wait_until="domcontentloaded", timeout=30000)
                try:
                    await page.wait_for_load_state("networkidle", timeout=10000)
                except PlaywrightTimeoutError:
                    logging.getLogger(__name__).info("page still loading, read as it is")
                text = await page.evaluate("document.body.innerText")
                if arrived is not None and not await arrived(page.url):
                    return ""
                return _WS_RE.sub(" ", text or "").strip()[:_MAX_TEXT]
            finally:
                await browser.close()
    finally:
        proxy_server.close()
        await proxy_server.wait_closed()


async def _read_page(client: httpx.AsyncClient, url: str,
                     check_hop: HopCheck, allow_hop: AllowHop = None) -> tuple[str, str, bool]:
    """Follow redirects, checking every hop. Returns (final url, text, is_html)."""
    for _ in range(_MAX_HOPS):
        await check_hop(url)
        await _pause_site(_url_host(url))
        async with client.stream("GET", url) as r:
            if r.is_redirect and "location" in r.headers:
                url = urljoin(url, r.headers["location"])
                if allow_hop is not None and not allow_hop(url):
                    raise LeftSite(url)
                continue
            if r.status_code != 200:
                raise ValueError("http status " + str(r.status_code))
            ct = r.headers.get("content-type", "")
            if "text/html" not in ct and "text/plain" not in ct:
                raise ValueError("unsupported content type " + ct[:100])
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) > _MAX_BYTES:
                    break
        body = _decode(bytes(buf), r.charset_encoding)
        if "text/plain" in ct:
            return url, body[:_MAX_TEXT], False
        return url, _html_to_text(body), True
    raise ValueError("too many redirects")


def _decode(data: bytes, charset: str | None) -> str:
    try:
        return data.decode(charset or "utf-8", errors="replace")
    except LookupError:  # unknown charset label from the server
        return data.decode("utf-8", errors="replace")


async def _with_render_fallback(url: str, text: str, is_html: bool,
                                render: Callable[[str], Awaitable[str]]) -> str:
    if not is_html or len(text) >= _MIN_TEXT:
        return text
    try:
        async with asyncio.timeout(_RENDER_DEADLINE):
            rendered = await render(url)
    except RenderLimit:
        raise
    except Exception:
        return text
    return rendered if len(rendered) > len(text) else text


async def fetch_page(url: str, *, allow_hop: AllowHop = None) -> Page:
    transport = _PinnedTransport()

    async with httpx.AsyncClient(transport=transport, headers=_HEADERS,
                                 timeout=_HTTP_TIMEOUT) as client:
        async def check_hop(hop: str) -> None:
            ips = await _assert_public(hop)
            transport.pins.clear()
            transport.pins[_url_host(hop)] = ips
            if not await _robots_allows(client, hop):
                raise RobotsDisallowed(hop)

        try:
            async with asyncio.timeout(_FETCH_DEADLINE):
                url, text, is_html = await _read_page(client, url, check_hop, allow_hop)
        except RobotsDisallowed as denied:
            return Page(denied.url, "", ROBOTS_REASON)
        async def robots_ok(address: str) -> bool:
            # The client reaches only a host that was checked and pinned: without this the other
            # site's robots.txt is never read, and a missing one allows.
            try:
                transport.pins[_url_host(address)] = await _assert_public(address)
            except Exception:
                return False
            return await _robots_allows(client, address)

        landed: list[str] = []

        async def render(page: str) -> str:
            # app.browser loads the harness, which imports this module.
            from app.browser import worker_client

            if worker_client.enabled():
                return await _render_remote(page, allow_hop, robots_ok, landed)
            return await _render_text(page, allow_hop, robots_ok, landed)

        try:
            read = await _with_render_fallback(url, text, is_html, render)
            # The caller links the source: the address the words came from.
            return Page(landed[-1] if landed and read != text else url, read)
        except RenderLimit:
            return Page(url, text, RENDER_LIMIT_REASON)


async def fetch_page_text(url: str) -> str:
    page = await fetch_page(url)
    return page.text or page.reason


_GH_USER_RE = re.compile(
    r"github\s*\.?\s*com/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)",
    re.I)
_GH_SKIP = {"settings", "features", "pricing", "login", "signup", "explore",
            "topics", "collections", "marketplace", "sponsors", "orgs",
            "about", "contact", "security"}


def github_usernames(text: str) -> list[str]:
    seen, out = set(), []
    for u in _GH_USER_RE.findall(text or ""):
        u = u.lower()
        if u not in seen and u not in _GH_SKIP:
            seen.add(u)
            out.append(u)
    return out


_GH_TARGET_RE = re.compile(
    r"github\s*\.?\s*com/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)"
    r"(?:/([A-Za-z0-9._-]+))?",
    re.I)
_README_LIMIT = 1500


def github_targets(text: str) -> list[tuple[str, str | None]]:
    seen, out = set(), []
    for owner, repo in _GH_TARGET_RE.findall(text or ""):
        owner = owner.lower()
        repo = repo.removesuffix(".git") or None
        if owner in _GH_SKIP or (owner, repo) in seen:
            continue
        seen.add((owner, repo))
        out.append((owner, repo))
    return out


async def _github_readme(client: httpx.AsyncClient, owner: str, repo: str) -> str:
    # raw.githubusercontent.com is outside the 60/h unauthenticated API budget.
    try:
        r = await client.get(
            f"https://raw.githubusercontent.com/{owner}/{repo}/HEAD/README.md",
            headers={"User-Agent": _UA})
    except Exception as exc:
        logging.getLogger(__name__).warning("GitHub not reached: %s", type(exc).__name__)
        return ""
    if r.status_code != 200:
        return ""
    text = r.text.strip()[:_README_LIMIT]
    return f"\n\n## {repo} README\n{text}" if text else ""


_TREE_LIMIT = 300
_FILE_LIMIT = 8000
_TREE_SKIP = ("node_modules/", "dist/", "build/", ".next/", "vendor/", "__pycache__/")
_TREE_SKIP_EXT = (".png", ".jpg", ".jpeg", ".gif", ".svg", ".ico", ".webp", ".lock", ".map",
                  ".woff", ".woff2", ".ttf", ".pdf", ".zip")


_COMMIT_FILES = 20
_PATCH_LIMIT = 1500


class GithubRateLimited(Exception):
    """GitHub refused for its rate limit, which callers must not read as "nothing there"."""


def _check_limit(r: httpx.Response) -> httpx.Response:
    if r.status_code in (403, 429) and (
            r.headers.get("x-ratelimit-remaining") == "0" or "retry-after" in r.headers):
        raise GithubRateLimited
    return r


def _github_headers() -> dict:
    """GITHUB_TOKEN, when set, lifts the shared 60/h unauthenticated REST budget to 5000/h."""
    headers = {"Accept": "application/vnd.github+json", "User-Agent": _UA}
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


async def _github_get(path: str, params: dict | None, transport) -> httpx.Response | None:
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True, transport=transport) as c:
            r = await c.get(f"https://api.github.com{path}", params=params,
                            headers=_github_headers())
    except Exception as exc:
        logging.getLogger(__name__).warning("GitHub not reached: %s", type(exc).__name__)
        return None
    return _check_limit(r)


def _commit_head(item: dict) -> dict:
    commit = item.get("commit") or {}
    author = item.get("author") or {}
    return {
        "sha": str(item.get("sha") or "")[:12],
        "date": str((commit.get("author") or {}).get("date") or "")[:10],
        "author": str(author.get("login") or (commit.get("author") or {}).get("name") or ""),
        "message": str(commit.get("message") or "").strip(),
    }


async def fetch_github_commits(owner: str, repo: str, *, author: str = "", path: str = "",
                               per_page: int = 50, transport=None) -> list[dict]:
    params = {"per_page": per_page}
    if author:
        params["author"] = author
    if path:
        params["path"] = path
    r = await _github_get(f"/repos/{owner}/{repo}/commits", params, transport)
    if r is None or r.status_code != 200:
        return []
    rows = []
    for item in r.json() or []:
        head = _commit_head(item)
        head["message"] = head["message"].splitlines()[0][:200] if head["message"] else ""
        rows.append(head)
    return rows


async def fetch_github_commit(owner: str, repo: str, sha: str, transport=None) -> dict:
    r = await _github_get(f"/repos/{owner}/{repo}/commits/{sha}", None, transport)
    if r is None or r.status_code != 200:
        return {}
    data = r.json() or {}
    head = _commit_head(data)
    head["message"] = head["message"][:1000]
    head["files"] = [
        {"path": str(item.get("filename") or ""), "additions": int(item.get("additions") or 0),
         "deletions": int(item.get("deletions") or 0), "patch": str(item.get("patch") or "")[:_PATCH_LIMIT]}
        for item in (data.get("files") or [])[:_COMMIT_FILES]
    ]
    return head


async def fetch_github_tree(owner: str, repo: str, transport=None) -> list[str]:
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True, transport=transport) as c:
            r = await c.get(
                f"https://api.github.com/repos/{owner}/{repo}/git/trees/HEAD",
                params={"recursive": "1"},
                headers=_github_headers())
    except Exception as exc:
        logging.getLogger(__name__).warning("GitHub not reached: %s", type(exc).__name__)
        return []
    if _check_limit(r).status_code != 200:
        return []
    paths = [item.get("path", "") for item in r.json().get("tree") or []
             if item.get("type") == "blob"]
    kept = [path for path in paths if path and not any(part in path for part in _TREE_SKIP)
            and not path.lower().endswith(_TREE_SKIP_EXT)]
    return kept[:_TREE_LIMIT]


async def fetch_github_file(owner: str, repo: str, path: str, transport=None, *, limit: int = _FILE_LIMIT) -> str:
    # raw.githubusercontent.com is outside the 60/h unauthenticated API budget.
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True, transport=transport) as c:
            r = await c.get(
                f"https://raw.githubusercontent.com/{owner}/{repo}/HEAD/{quote(path, safe='/')}",
                headers={"User-Agent": _UA})
    except Exception as exc:
        logging.getLogger(__name__).warning("GitHub not reached: %s", type(exc).__name__)
        return ""
    return r.text[:limit] if _check_limit(r).status_code == 200 else ""


async def fetch_github_context(username: str, transport=None, *, repos=()) -> str:
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True, transport=transport) as c:
            r = await c.get(
                f"https://api.github.com/users/{username}/repos",
                params={"per_page": 30, "sort": "pushed", "type": "owner"},
                headers=_github_headers())
            if _check_limit(r).status_code != 200:
                return ""
            listed = [repo for repo in r.json() if not repo.get("fork")]
            names = list(repos) or [repo["name"] for repo in listed[:3]]
            readmes = await asyncio.gather(*(_github_readme(c, username, n) for n in names))
    except GithubRateLimited:
        raise
    except Exception as exc:
        logging.getLogger(__name__).warning("GitHub not reached: %s", type(exc).__name__)
        return ""
    lines = []
    for repo in listed:
        desc = (repo.get("description") or "").strip()
        lang = repo.get("language") or "-"
        stars = repo.get("stargazers_count") or 0
        pushed = (repo.get("pushed_at") or "")[:10]
        line = f"- {repo['name']} | {lang} | ★{stars} | pushed {pushed}"
        if desc:
            line += f" | {desc}"
        lines.append(line)
    return f"github.com/{username} 공개 레포 ({len(lines)}개, 최근 push 순)\n" \
        + "\n".join(lines) + "".join(readmes)
