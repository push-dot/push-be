import base64
import hashlib
import hmac
import json
import logging
import re
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass

from sms_api.domain import Send, SendResult

SENS_ORIGIN = "https://sens.apigw.ntruss.com"
TIMEOUT_S = 5.0
_SERVICE_ID = re.compile(r"[\w:-]+")
_KR_NUMBER = re.compile(r"\+82(\d{8,10})")

log = logging.getLogger("sms-api")

Post = Callable[[urllib.request.Request, float], int]


@dataclass(frozen=True)
class SensKeys:
    access_key: str
    secret_key: str
    service_id: str
    sender: str


def keys_from_env(env: Mapping[str, str]) -> SensKeys | None:
    access_key = env.get("SENS_ACCESS_KEY", "").strip()
    secret_key = env.get("SENS_SECRET_KEY", "").strip()
    service_id = env.get("SENS_SERVICE_ID", "").strip()
    sender = re.sub(r"\D", "", env.get("SMS_FROM", ""))
    if access_key and secret_key and _SERVICE_ID.fullmatch(service_id) and sender:
        return SensKeys(access_key, secret_key, service_id, sender)
    return None


def signature(secret_key: str, access_key: str, path: str, timestamp: str) -> str:
    message = f"POST {path}\n{timestamp}\n{access_key}".encode()
    return base64.b64encode(hmac.new(secret_key.encode(), message, hashlib.sha256).digest()).decode()


def mask(phone: str) -> str:
    return f"{phone[:4]}****{phone[-2:]}"


def urlopen_status(request: urllib.request.Request, timeout: float) -> int:
    try:
        with urllib.request.urlopen(request, timeout=timeout) as res:
            return res.status
    except urllib.error.HTTPError as error:
        return error.code


def _failure(error: OSError) -> SendResult:
    timed_out = isinstance(error, TimeoutError) or isinstance(getattr(error, "reason", None), TimeoutError)
    return SendResult.TIMEOUT if timed_out else SendResult.UNREACHABLE


def sens_sender(keys: SensKeys | None, post: Post = urlopen_status, clock: Callable[[], float] = time.time) -> Send:
    def send(to: str, text: str) -> SendResult:
        if keys is None:
            return SendResult.NOT_CONFIGURED
        number = _KR_NUMBER.fullmatch(to)
        if number is None or not text:
            return SendResult.INVALID_REQUEST
        path = f"/sms/v2/services/{keys.service_id}/messages"
        timestamp = str(int(clock() * 1000))
        body = {
            "type": "SMS",
            "contentType": "COMM",
            "countryCode": "82",
            "from": keys.sender,
            "content": text,
            "messages": [{"to": f"0{number.group(1)}"}],
        }
        request = urllib.request.Request(
            SENS_ORIGIN + path,
            data=json.dumps(body, ensure_ascii=False).encode(),
            method="POST",
            headers={
                "Content-Type": "application/json; charset=utf-8",
                "x-ncp-apigw-timestamp": timestamp,
                "x-ncp-iam-access-key": keys.access_key,
                "x-ncp-apigw-signature-v2": signature(keys.secret_key, keys.access_key, path, timestamp),
            },
        )
        try:
            status = post(request, TIMEOUT_S)
        except OSError as error:
            result = _failure(error)
            log.error("[sms-api] sens %s to %s", result.value, mask(to))
            return result
        if status != 202:
            log.error("[sms-api] sens status %s to %s", status, mask(to))
            return SendResult.REJECTED
        return SendResult.SENT

    return send
