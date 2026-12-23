import hmac
import json
import logging
import re
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from sms_api.domain import Send, SendResult

SECRET_HEADER = "x-push-sms-api-secret"
HEALTH_PATH = "/sms-api/healthz"
SEND_PATH = "/sms-api/send"
MAX_BODY = 4096
_SEND_ID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")

HTTP_STATUS = {
    SendResult.SENT: 200,
    SendResult.INVALID_REQUEST: 400,
    SendResult.NOT_CONFIGURED: 503,
    SendResult.REJECTED: 502,
    SendResult.UNREACHABLE: 502,
    SendResult.TIMEOUT: 504,
}


def secret_ok(got: str, expected: str) -> bool:
    return bool(expected) and hmac.compare_digest(got.encode(), expected.encode())


def _payload(raw: bytes) -> tuple[str, str, str] | None:
    try:
        body = json.loads(raw)
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    to, text, send_id = body.get("to"), body.get("text"), str(body.get("id"))
    known = send_id if _SEND_ID.fullmatch(send_id) else ""
    return (to, text, known) if isinstance(to, str) and isinstance(text, str) else None


def make_server(host: str, port: int, secret: str, send: Send) -> ThreadingHTTPServer:
    class Handler(BaseHTTPRequestHandler):
        server_version = "sms-api"
        sys_version = ""

        def log_message(self, format: str, *args: object) -> None:
            return None

        def _reply(self, status: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _error(self, status: int, code: str) -> None:
            self._reply(status, {"error": {"code": code}})

        def do_GET(self) -> None:
            if self.path == HEALTH_PATH:
                self._reply(200, {"ok": True})
            else:
                self._error(404, "NOT_FOUND")

        def do_POST(self) -> None:
            if self.path != SEND_PATH:
                self._error(404, "NOT_FOUND")
                return
            if not secret_ok(self.headers.get(SECRET_HEADER, ""), secret):
                self._error(401, "UNAUTHORIZED")
                return
            length = self.headers.get("Content-Length", "")
            payload = _payload(self.rfile.read(int(length))) if length.isdigit() and 0 < int(length) <= MAX_BODY else None
            if payload is None:
                self._error(400, SendResult.INVALID_REQUEST.value)
                return
            result = send(*payload)
            if result is SendResult.SENT:
                self._reply(200, {"ok": True})
            else:
                self._error(HTTP_STATUS[result], result.value)

    class Server(ThreadingHTTPServer):
        def handle_error(self, request, client_address) -> None:
            """Type and place only: the default prints the text of the error and the caller's address."""
            kind, _, tb = sys.exc_info()
            while tb is not None and tb.tb_next is not None:
                tb = tb.tb_next
            place = f"{tb.tb_frame.f_code.co_filename.rpartition('/')[2]}:{tb.tb_lineno}" if tb else "-"
            logging.getLogger("sms-api").error("[sms-api] request failed: %s at %s", kind.__name__ if kind else "-", place)

    return Server((host, port), Handler)
