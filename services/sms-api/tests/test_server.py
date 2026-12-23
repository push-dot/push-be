import json
import threading
import unittest
import urllib.error
import urllib.request

from sms_api.domain import SendResult
from sms_api.server import make_server

SECRET = "sms-secret"


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.result = SendResult.SENT

        def send(to, text, send_id):
            self.calls.append((to, text))
            return self.result

        self.server = make_server("127.0.0.1", 0, SECRET, send)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def request(self, path, body=None, secret=SECRET, raw=None):
        headers = {"Content-Type": "application/json"}
        if secret is not None:
            headers["x-push-sms-api-secret"] = secret
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        request = urllib.request.Request(self.origin + path, data=data, headers=headers, method="POST" if data is not None else "GET")
        try:
            with urllib.request.urlopen(request, timeout=5) as res:
                return res.status, json.loads(res.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def test_health_needs_no_secret(self):
        self.assertEqual(self.request("/sms-api/healthz", secret=None), (200, {"ok": True}))

    def test_rejects_a_missing_or_wrong_secret(self):
        message = {"to": "+821012345678", "text": "hi"}
        for secret in (None, "", "wrong", SECRET + "x"):
            with self.subTest(secret=secret):
                self.assertEqual(self.request("/sms-api/send", message, secret=secret), (401, {"error": {"code": "UNAUTHORIZED"}}))
        self.assertEqual(self.calls, [])

    def test_an_empty_server_secret_rejects_everyone(self):
        self.server.shutdown()
        self.server.server_close()
        self.server = make_server("127.0.0.1", 0, "", lambda to, text: SendResult.SENT)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.assertEqual(self.request("/sms-api/send", {"to": "+821012345678", "text": "hi"}, secret="")[0], 401)

    def test_sends_and_maps_each_result(self):
        message = {"to": "+821012345678", "text": "[Push] 인증번호 123456"}
        cases = [
            (SendResult.SENT, 200, {"ok": True}),
            (SendResult.INVALID_REQUEST, 400, {"error": {"code": "INVALID_REQUEST"}}),
            (SendResult.NOT_CONFIGURED, 503, {"error": {"code": "NOT_CONFIGURED"}}),
            (SendResult.REJECTED, 502, {"error": {"code": "SENS_REJECTED"}}),
            (SendResult.UNREACHABLE, 502, {"error": {"code": "SENS_UNREACHABLE"}}),
            (SendResult.TIMEOUT, 504, {"error": {"code": "SENS_TIMEOUT"}}),
        ]
        for result, status, body in cases:
            with self.subTest(result=result):
                self.result = result
                self.assertEqual(self.request("/sms-api/send", message), (status, body))
        self.assertEqual(self.calls[0], ("+821012345678", "[Push] 인증번호 123456"))

    def test_rejects_a_malformed_body_without_sending(self):
        for raw in (b"not json", b"[]", json.dumps({"to": "+821012345678"}).encode(), json.dumps({"to": 1, "text": "hi"}).encode()):
            with self.subTest(raw=raw):
                self.assertEqual(self.request("/sms-api/send", raw=raw), (400, {"error": {"code": "INVALID_REQUEST"}}))
        self.assertEqual(self.calls, [])

    def test_unknown_paths_are_not_found(self):
        self.assertEqual(self.request("/internal/kick", {"queue": "q"})[0], 404)


if __name__ == "__main__":
    unittest.main()
