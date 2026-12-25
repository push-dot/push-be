"""Run by test_error_log.py in its own process: every kind of error that carries a value goes through every sink."""

import asyncio
import json
import logging
import os
import sys
import threading
import warnings
from unittest.mock import patch

import asyncpg
import httpx
from pydantic import BaseModel
from sentry_sdk.transport import Transport

from app.api.errors import DomainError
from app.observability import init_observability, shutdown_observability

VALUES = json.loads(os.environ["VALUES"])
TEXT = " / ".join(VALUES)
events = open(os.environ["EVENTS"], "w", encoding="utf-8")  # noqa: SIM115 - open for the life of the process


class Recorder(Transport):
    def capture_envelope(self, envelope) -> None:
        for item in envelope.items:
            if item.type == "event":
                events.write(json.dumps(item.payload.json, ensure_ascii=False) + "\n")
                events.flush()


class Form(BaseModel):
    age: int


def validation():
    Form.model_validate({"age": TEXT})


def database():
    error = asyncpg.UniqueViolationError(f"duplicate key value: {TEXT}")
    error.detail = f"Key (phone)=({TEXT}) already exists."
    error.sqlstate = "23505"
    raise error


def bad_json():
    json.loads("{" + TEXT)


def ai_company():
    request = httpx.Request("POST", "https://ai.example/v1")
    raise httpx.HTTPStatusError(f"answer: {TEXT}", request=request, response=httpx.Response(400, request=request, text=TEXT))


def ours():
    try:
        database()
    except asyncpg.PostgresError as err:
        raise DomainError(409, "PHONE_TAKEN", TEXT) from err


def group():
    raise ExceptionGroup(TEXT, [ValueError(TEXT)])


logging.basicConfig(level=logging.INFO, format="%(message)s")
with patch("sentry_sdk.client.make_transport", lambda options: Recorder(options)):
    init_observability("svc")
own, library = logging.getLogger("app.test"), logging.getLogger("some_library")
for fail in (validation, database, bad_json, ai_company, ours, group):
    try:
        fail()
    except Exception as err:
        own.exception("%s failed", fail.__name__)
        own.error("%s failed again: %s", fail.__name__, err)
        library.error(f"callback error: {err!r}")
        library.error("callback error: %s", err, exc_info=True)
        logging.getLogger("uvicorn.error").error("Exception in ASGI application\n", exc_info=err)


async def forgotten():
    task = asyncio.get_running_loop().create_task(asyncio.to_thread(validation))
    await asyncio.wait([task])
    del task


asyncio.run(forgotten())
warnings.warn(f"Expected int [input_value={TEXT!r}]", UserWarning, stacklevel=1)
thread = threading.Thread(target=database)
thread.start()
thread.join()
sys.stdout.flush()
if os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT"):
    shutdown_observability()
raise ValueError(TEXT)
