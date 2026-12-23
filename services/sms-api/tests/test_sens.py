import json
import unittest
import urllib.error

from sms_api.domain import SendResult
from sms_api.sens import SensKeys, keys_from_env, sens_sender

ENV = {
    "SENS_ACCESS_KEY": "access-key",
    "SENS_SECRET_KEY": "secret-key",
    "SENS_SERVICE_ID": "ncp:sms:kr:1:push",
    "SMS_FROM": "010-1234-5678",
}
KEYS = SensKeys("access-key", "secret-key", "ncp:sms:kr:1:push", "01012345678")
FIXED_SIGNATURE = "o9upB3u627uXlXWu3juvGgS7z0bwld4couRqZdaflV4="


class Recorder:
    def __init__(self, status=202, error=None):
        self.status, self.error, self.calls = status, error, []

    def __call__(self, request, timeout):
        self.calls.append((request, timeout))
        if self.error:
            raise self.error
        return self.status


def send(post, to="+821012345678", text="[Push] 인증번호 123456"):
    return sens_sender(KEYS, post, clock=lambda: 1_700_000_000)(to, text)


class SensTest(unittest.TestCase):
    def test_keys_from_env(self):
        self.assertEqual(keys_from_env(ENV), KEYS)
        self.assertIsNone(keys_from_env({**ENV, "SMS_FROM": ""}))
        self.assertIsNone(keys_from_env({**ENV, "SENS_SERVICE_ID": "a/../b"}))

    def test_signs_a_fixed_vector_and_sends_a_domestic_number(self):
        post = Recorder()
        self.assertIs(send(post), SendResult.SENT)
        request, timeout = post.calls[0]
        self.assertEqual(request.full_url, "https://sens.apigw.ntruss.com/sms/v2/services/ncp:sms:kr:1:push/messages")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(timeout, 5.0)
        self.assertEqual(request.get_header("X-ncp-apigw-timestamp"), "1700000000000")
        self.assertEqual(request.get_header("X-ncp-iam-access-key"), "access-key")
        self.assertEqual(request.get_header("X-ncp-apigw-signature-v2"), FIXED_SIGNATURE)
        body = json.loads(request.data)
        self.assertEqual(body["type"], "SMS")
        self.assertEqual(body["countryCode"], "82")
        self.assertEqual(body["from"], "01012345678")
        self.assertEqual(body["content"], "[Push] 인증번호 123456")
        self.assertEqual(body["messages"], [{"to": "01012345678"}])

    def test_maps_sens_responses(self):
        cases = [
            (Recorder(200), SendResult.REJECTED),
            (Recorder(401), SendResult.REJECTED),
            (Recorder(error=TimeoutError()), SendResult.TIMEOUT),
            (Recorder(error=urllib.error.URLError(TimeoutError())), SendResult.TIMEOUT),
            (Recorder(error=urllib.error.URLError("refused")), SendResult.UNREACHABLE),
        ]
        for post, want in cases:
            with self.subTest(want=want, status=post.status, error=post.error), self.assertLogs("sms-api", "ERROR"):
                self.assertIs(send(post), want)

    def test_refuses_without_keys_or_a_korean_number(self):
        post = Recorder()
        self.assertIs(sens_sender(None, post)("+821012345678", "hi"), SendResult.NOT_CONFIGURED)
        self.assertIs(send(post, to="+14155550123"), SendResult.INVALID_REQUEST)
        self.assertIs(send(post, text=""), SendResult.INVALID_REQUEST)
        self.assertEqual(post.calls, [])

    def test_failure_log_names_the_send_and_no_part_of_the_number_or_text(self):
        for post in (Recorder(401), Recorder(error=TimeoutError("+821012345678"))):
            with self.assertLogs("sms-api", "ERROR") as logs:
                sens_sender(KEYS, post)("+821012345678", "[Push] 123456", "send-id-1")
            line = " ".join(logs.output)
            self.assertIn("for send send-id-1", line)
            self.assertNotIn("+821", line)
            self.assertNotIn("5678", line)
            self.assertNotIn("123456", line)


if __name__ == "__main__":
    unittest.main()
