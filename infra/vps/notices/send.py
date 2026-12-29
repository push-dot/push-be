"""Runs one notice action from run.json (see .github/workflows/notice.yml). Standard library only; psql reads the addresses for mail-only.

The log of the workflow is public: no action prints a count of accounts, devices or mails, or an answer body.
"""
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

RESEND_BATCH = "https://api.resend.com/emails/batch"
RESEND_ONE = "https://api.resend.com/emails"
BATCH = 100
# Same audience as the notice tool (_NOTICE_USERS): every live account, here every one with an address.
# Resend rejects a whole batch over one reserved test address.
_EMAILS = ("SELECT DISTINCT lower(btrim(email)) FROM users "
           "WHERE deletion_requested_at IS NULL AND email IS NOT NULL AND btrim(email) LIKE '%_@_%' "
           "AND lower(btrim(email)) !~ '@(.+\\.)?(example\\.(com|org|net)|test|invalid|localhost)$'")
_MONTHS = ("January", "February", "March", "April", "May", "June",
           "July", "August", "September", "October", "November", "December")


def email_sql(condition: str) -> str:
    return _EMAILS + condition + " ORDER BY 1"


EMAILS = email_sql("")


def post(url: str, body: object, token: str, idem: str | None = None) -> tuple[int, dict]:
    headers = {"authorization": f"Bearer {token}", "content-type": "application/json", "user-agent": "push-notice/1"}
    if idem:
        headers["idempotency-key"] = idem
    req = urllib.request.Request(url, json.dumps(body).encode(), headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read() or b"{}")


def korean_day(iso: str) -> str:
    year, month, day = (int(part) for part in iso.split("-"))
    return f"{year}년 {month}월 {day}일"


def english_day(iso: str) -> str:
    year, month, day = (int(part) for part in iso.split("-"))
    return f"{_MONTHS[month - 1]} {day}, {year}"


def filled(mail: dict, day: str) -> dict:
    return {field: mail[field].replace("{effectiveOn}", day) for field in ("subject", "text", "html")}


def addresses(condition: str = "") -> list[str]:
    out = subprocess.run(["psql", os.environ["DATABASE_URL"], "-At", "-v", "ON_ERROR_STOP=1",
                          "-c", "SET default_transaction_read_only = on",
                          "-c", EMAILS if not condition else email_sql(condition)],
                         check=True, capture_output=True, text=True).stdout
    return [line for line in out.splitlines() if line and line != "SET"]


def mail_all(key: str, mail: dict, emails: list[str], part: str = "-mail2-") -> None:
    for start in range(0, len(emails), BATCH):
        batch = [{"from": os.environ["MAIL_FROM"], "to": [to], **mail} for to in emails[start:start + BATCH]]
        status, _ = post(RESEND_BATCH, batch, os.environ["RESEND_API_KEY"], f"{key}{part}{start}")
        if status >= 300:
            sys.exit(f"resend batch {start}: {status}")


def main(run_path: str) -> None:
    run = json.loads(Path(run_path).read_text())
    notice = json.loads((Path(run_path).parent / run["notice"]).read_text())
    action = run["action"]
    admin = f"https://{os.environ['DISPATCH_HOST']}/admin/notices"
    if action == "test-mail":
        mail = filled(notice["mail"], "(시행일)")
        status, body = post(RESEND_ONE, {"from": os.environ["MAIL_FROM"], "to": [run["to"]], "subject": run.get("subject") or mail["subject"],
                                         "text": mail["text"], "html": mail["html"]}, os.environ["RESEND_API_KEY"])
        print(json.dumps({"status": status, "id": body.get("id"), "error": body.get("message")}))
        sys.exit(0 if status < 300 else 1)
    if action == "dry-run":
        status, body = post(admin, {**notice, "dryRun": True}, os.environ["ADMIN_TOKEN"])
        data = body.get("data") or {}
        print(json.dumps({"status": status, **{field: data.get(field) for field in ("key", "effectiveOn", "title")}}, ensure_ascii=False))
        sys.exit(0 if status < 300 else 1)
    if action == "mail-only":
        # The in-app part went out before (409 ALREADY_SENT now); the effective day is the one it answered.
        day = run["effectiveOn"]
        if notice.get("en"):
            korean = addresses(" AND coalesce(locale, 'ko') NOT LIKE 'en%'")
            taken = set(korean)
            english = [item for item in addresses(" AND coalesce(locale, 'ko') LIKE 'en%'") if item not in taken]
            mail_all(notice["key"], filled(notice["mail"], korean_day(day)), korean, "-mail2-")
            mail_all(notice["key"], filled(notice["en"]["mail"], english_day(day)), english, "-mail2-en-")
        else:
            mail_all(notice["key"], filled(notice["mail"], korean_day(day)), addresses())
        print(json.dumps({"done": True}))
        return
    if action != "send":
        sys.exit(f"unknown action {action}")
    # The server sends the in-app notice, the push and the mail to every account.
    status, _ = post(admin, {**notice, "dryRun": False}, os.environ["ADMIN_TOKEN"])
    print(json.dumps({"status": status}))
    if status >= 300:
        sys.exit(1)


if __name__ == "__main__":
    main(sys.argv[1])
