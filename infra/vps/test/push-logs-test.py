"""bin/push-logs shows event names, listed words and named numbers, and nothing a person wrote. No server needed."""
import importlib.machinery
import importlib.util
import io
import json
import os
import re
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
loader = importlib.machinery.SourceFileLoader("push_logs", str(HERE.parent / "bin" / "push-logs"))
loader_spec = importlib.util.spec_from_loader("push_logs", loader)
logs = importlib.util.module_from_spec(loader_spec)
loader.exec_module(logs)

JOB = "1b4e28ba-2fa1-41d2-883f-0016d3cca427"
PHONE, PHONE_INT, INTL, RRN, MAIL, NAME = (
    "010-1234-5678", 1012345678, 821012345678, "900101-1234567", "kim.test@example.com", "김하늘")
PRIVATE = [PHONE, "01012345678", str(PHONE_INT), str(INTL), RRN, "9001011234567", MAIL, "kim.test", NAME]
EVERY_FIELD = sorted(logs.NUMBERS | logs.FLAGS | logs.JOBS | logs.TRACES | logs.WORDS.keys())


def private_in(text):
    return [value for value in PRIVATE if value in text]


class Clean(unittest.TestCase):
    def test_a_normal_event(self):
        line = json.dumps({"event": "turn.done", "level": "info", "job_id": JOB, "user_id": JOB, "conversation_id": JOB,
                           "bot": "push", "ms": 5120, "model_calls": 2, "stages": 0, "ok": True, "trace_id": JOB})
        self.assertEqual(logs.clean(line), {
            "event": "turn.done", "level": "info", "job_id": JOB, "bot": "push", "ms": 5120, "model_calls": 2,
            "stages": 0, "ok": True, "trace_id": JOB})

    def test_a_job_line_and_a_request_line(self):
        self.assertEqual(
            logs.clean(json.dumps({"jobId": JOB, "type": "chat", "step": "failed", "trace_id": JOB, "docIds": [NAME],
                                   "latencyMs": 900})),
            {"event": "job", "jobId": JOB, "latencyMs": 900, "step": "failed", "trace_id": JOB, "type": "chat"})
        self.assertEqual(
            logs.clean(json.dumps({"event": "http_request", "requestId": f"req_{JOB}", "method": "GET",
                                   "path": f"/v1/{MAIL}", "statusCode": 500, "durationMs": 12.5})),
            {"event": "http_request", "durationMs": 12.5, "method": "GET", "requestId": f"req_{JOB}", "statusCode": 500})

    def test_a_refused_push(self):
        for event in ("push.refused", "push.undelivered"):
            line = {"event": event, "level": "warning", "code": "InvalidCredentials", "app": "push-bot"}
            self.assertEqual(logs.clean(json.dumps(line)), line)
            for field, value in (("code", "ExponentPushToken[secret]"), ("app", NAME)):
                out = logs.clean(json.dumps({**line, field: value}, ensure_ascii=False))
                self.assertEqual(out, {**{key: line[key] for key in line if key != field}, "hidden": [field]})

    def test_a_cut_card(self):
        line = {"event": "card.cut", "level": "info", "kind": "approval", "components": 412, "longest": 900,
                "depth": 6, "bytes": 812_345}
        self.assertEqual(logs.clean(json.dumps({**line, "limit": "components,bytes"})), line)
        out = logs.clean(json.dumps({**line, "kind": NAME}, ensure_ascii=False))
        self.assertEqual(out, {**{key: line[key] for key in line if key != "kind"}, "hidden": ["kind"]})

    def test_a_load_line_and_a_first_word_line(self):
        load = {"event": "worker.load", "jobs": 24, "cpuSeconds": 3.21, "seconds": 10.0, "memoryMb": 512,
                "memoryLimitMb": 1024}
        self.assertEqual(logs.clean(json.dumps(load)), load)
        first = {"event": "turn.first_word", "jobId": JOB, "botKind": "push", "queuedMs": 6,
                 "stepsMs": {"claimed": 1, "prompt_reads": 4, "first_piece_2": 5}, "totalMs": 155,
                 "dbQueriesBeforeModel": 44, "toolCalls": 1,
                 "modelConnection": "open"}
        self.assertEqual(logs.clean(json.dumps(first)), first)
        out = logs.clean(json.dumps({**first, "botKind": NAME, "memoryLimitMb": None}, ensure_ascii=False))
        self.assertEqual(out, {**{key: first[key] for key in first if key != "botKind"}, "hidden": ["botKind"]})

    def test_private_values_in_the_steps(self):
        line = {"event": "turn.first_word", "stepsMs": {PHONE: 3, "01012345678": 4, NAME: 5, "claimed": 1}}
        out = logs.clean(json.dumps(line, ensure_ascii=False))
        self.assertEqual(out, {"event": "turn.first_word", "stepsMs": {"claimed": 1}, "hidden": ["stepsMs"]})
        for value in (PHONE, PHONE_INT, INTL, -1, True, MAIL, [PHONE], {"claimed": PHONE_INT}):
            out = logs.clean(json.dumps({"event": "turn.first_word", "stepsMs": {"claimed": value}}))
            self.assertEqual(out, {"event": "turn.first_word", "hidden": ["stepsMs"]}, value)
        for steps in (PHONE, PHONE_INT, [PHONE], NAME):
            out = logs.clean(json.dumps({"event": "turn.first_word", "stepsMs": steps}, ensure_ascii=False))
            self.assertEqual(out, {"event": "turn.first_word", "hidden": ["stepsMs"]}, steps)

    def test_every_step_the_service_marks_is_listed(self):
        app = HERE.parents[2] / "services" / "ai" / "src" / "app"
        marked = {name for path in app.rglob("*.py") for name in re.findall(r"\bmark\(\"([a-z_]+)\"\)", path.read_text())}
        self.assertTrue(marked)
        self.assertLessEqual(marked, logs.STEPS)

    def test_an_operator_notice(self):
        line = {"event": "alert.sent", "alert": "db_size", "recovered": False, "discord": "failed", "mail": "off",
                "discordStatus": 429}
        self.assertEqual(logs.clean(json.dumps(line)), line)
        unanswered = {**line, "discordStatus": None}
        self.assertEqual(logs.clean(json.dumps(unanswered)), {k: v for k, v in line.items() if k != "discordStatus"})
        out = logs.clean(json.dumps({**line, "alert": MAIL, "discord": PHONE}))
        self.assertEqual(out["hidden"], ["alert", "discord"])

    def test_every_condition_of_the_alerts_is_listed(self):
        code = (HERE.parents[2] / "services" / "ai" / "src" / "app" / "queue" / "alerts.py").read_text()
        names = set(re.findall(r'"([a-z]+(?:_[a-z]+)+)"(?:\]? =|:) \(', code))
        names |= {f"ai_balance_{usd}" for usd in re.search(r"BALANCE_LIMITS_USD = \(([0-9, ]+)\)", code)[1].split(", ")}
        names |= {"alert_test", "alert_discord_failed", "alert_mail_failed"}
        self.assertEqual(names, logs.ALERTS)

    def test_private_values_in_every_field(self):
        values = [PHONE, "01012345678", PHONE_INT, INTL, float(PHONE_INT), -PHONE_INT, RRN, 9001011234567, MAIL, NAME,
                  f"chat {PHONE}", [PHONE], {"a": MAIL}, f"{JOB}{PHONE}", "0" * 21 + "01012345678"]
        for field in EVERY_FIELD:
            for value in values:
                out = logs.clean(json.dumps({"event": "task.failed", field: value}, ensure_ascii=False))
                self.assertEqual(out, {"event": "task.failed", "hidden": [field]}, (field, value))

    def test_private_values_in_names_and_unknown_fields(self):
        self.assertIsNone(logs.clean(json.dumps({"event": MAIL})))
        self.assertIsNone(logs.clean(json.dumps({"event": [PHONE]})))
        self.assertIsNone(logs.clean(json.dumps({"note": PHONE, "phone": PHONE_INT})))
        self.assertIsNone(logs.clean(json.dumps([PHONE])))
        out = logs.clean(json.dumps({"event": "turn.done", MAIL: 1, PHONE: 2, "error": NAME, "count": 3}))
        self.assertEqual(out, {"event": "turn.done", "count": 3})

    def test_exception_text(self):
        for line in (
            f"asyncpg.exceptions.UniqueViolationError: Key (email)=({MAIL}) already exists.",
            f"UniqueViolationError: {PHONE} {RRN}\nDETAIL: {NAME}",
        ):
            self.assertEqual(logs.clean(line), {"event": "exception", "error_type": "UniqueViolationError"})
        for line in (f"{NAME}Error: x", f"KimHaneulError: {PHONE}", f"DETAIL:  Key (phone)=({PHONE})", f'  raise ValueError("{RRN}")',
                     f"ValueError {MAIL}", MAIL, PHONE, "", "Traceback (most recent call last):", f'{{"event": "turn.done", {PHONE}'):
            self.assertIsNone(logs.clean(line), line)
        for message in (None, [104, 105], 5):
            self.assertIsNone(logs.clean(message))

    def test_fixed_sentences(self):
        self.assertEqual(logs.clean("no reported cost for deepseek/x, the price table is used"), {"event": "ai.cost_missing"})
        self.assertEqual(logs.clean(f"unhandled error rid=req_1 GET /x/{MAIL}\n{PHONE}"), {"event": "http.unhandled_error"})
        self.assertIsNone(logs.clean(f"dispatcher periodic task failed {PHONE}"))

    def test_the_lists_know_every_event_and_model_of_the_service(self):
        app = HERE.parents[2] / "services" / "ai" / "src" / "app"
        events = set(re.findall(r'^(?!LOGGER)[A-Z_]+ = "([a-z_]+\.[a-z_]+)"$', (app / "framework" / "log_event.py").read_text(), re.M))
        self.assertTrue(events)
        self.assertLessEqual(events, logs.EVENTS)
        models = set(re.findall(r'^    "([a-z]+/[a-z0-9.-]+)":', (app / "domain" / "entities" / "ai_usage.py").read_text(), re.M))
        self.assertTrue(models)
        self.assertLessEqual(models, logs.WORDS["model"])


class Read(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.reads = self.folder / "reads"
        self.reads.touch()
        rows = [
            ("push-ai-push-bot-1", json.dumps({"event": "turn.done", "ms": 7})),
            ("push-ai-staging-staging-push-bot-1", json.dumps({"event": "turn.done", "ms": 8})),
            ("push-ai-staging-staging-push-bot-1", f"{NAME} {PHONE} {MAIL}"),
            ("push-ai-staging-staging-push-bot-1", [1, 2]),
            ("other-1", json.dumps({"event": "turn.done", "ms": 9})),
            (PHONE, json.dumps({"event": "turn.done", "ms": 9})),
        ]
        body = "\n".join([MAIL] + [json.dumps({"__REALTIME_TIMESTAMP": "1798000000000000", "CONTAINER_NAME": name, "MESSAGE": text})
                                   for name, text in rows])
        journal = self.folder / "journalctl"
        journal.write_text(f"#!/bin/sh\ncat <<'EOF'\n{body}\nEOF\n")
        journal.chmod(0o755)
        for name, value in (("JOURNALCTL", str(journal)), ("READS", str(self.reads)), ("PRODUCTION_ON", str(self.folder / "on"))):
            self.addCleanup(setattr, logs, name, getattr(logs, name))
            setattr(logs, name, value)

    def run_it(self, command):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            try:
                code = logs.main(command)
            except SystemExit as stop:
                code = stop.code
        return code, out.getvalue(), err.getvalue()

    def test_staging_shows_only_staging_and_notes_the_read(self):
        code, out, _ = self.run_it("read staging 3600 0 check the stopped turn")
        lines = [json.loads(line) for line in out.splitlines()]
        self.assertEqual(code, 0)
        self.assertEqual(lines, [
            {"at": "2026-12-23T04:26:40Z", "service": "push-bot", "event": "turn.done", "ms": 8},
            {"shown": 1, "not_shown": {"push-bot": 2}, "journal_failed": False}])
        self.assertEqual(private_in(out), [])
        noted = [json.loads(line) for line in self.reads.read_text().splitlines()]
        self.assertEqual([noted[0]["read"], noted[0]["why"], noted[0]["to"] - noted[0]["from"]],
                         ["staging", "check the stopped turn", 3600])
        self.assertEqual([noted[1]["done"], noted[1]["shown"], noted[1]["not_shown"]], ["staging", 1, 2])
        self.assertEqual(self.run_it("reads")[1], self.reads.read_text())

    def test_production_needs_its_switch(self):
        self.assertEqual(self.run_it("read production 60 0 look at an error")[0], 2)
        self.assertEqual(self.reads.read_text(), "")
        (self.folder / "on").touch()
        self.assertIn('"ms": 7', self.run_it("read production 60 0 look at an error")[1])

    def test_no_note_no_read(self):
        logs.READS = str(self.folder / "missing" / "reads")
        with self.assertRaises(OSError):
            self.run_it("read staging 60 0 look at an error")

    def test_refused_commands(self):
        for command in ("", "sh", "read", "read staging 60 0", "read staging 60 0 why", "read staging 0 60 long enough",
                        "read staging 9999999 0 long enough", "read staging -1 0 long enough", "read staging 60 $(id) long enough",
                        "read other 60 0 long enough", "reads all", "read staging 60 0 bad\x07reason"):
            code, out, _ = self.run_it(command)
            self.assertEqual((code, out), (2, ""), command)
        self.assertEqual(self.reads.read_text(), "")

    def test_a_long_read_stops_showing_and_keeps_counting(self):
        self.addCleanup(setattr, logs, "MAX_LINES", logs.MAX_LINES)
        logs.MAX_LINES = 0
        self.assertIn('"shown": 0, "not_shown": {"push-bot": 3}', self.run_it("read staging 60 0 long enough")[1])


class ErrorLine(unittest.TestCase):
    def test_an_error_line_of_the_service_shows_type_and_code_only(self):
        line = '{"event":"error","error_type":"UniqueViolationError","code":"23505","at":["app/kim.py:1"],"caused_by":[{"error_type":"x"}]}'
        self.assertEqual(logs.clean(line), {"event": "error", "error_type": "UniqueViolationError", "code": "23505"})
        self.assertEqual(logs.clean('{"event":"error","error_type":"ValueError","code":"01012345678"}'),
                         {"event": "error", "error_type": "ValueError", "hidden": ["code"]})


if __name__ == "__main__":
    os.environ.pop("SSH_ORIGINAL_COMMAND", None)
    unittest.main()
