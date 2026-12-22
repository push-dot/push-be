"""scripts/neon-backup-branch.sh against a local stand-in for the Neon API.

The stand-in follows the public API definition (neon.com/api_spec, read 2026-12-23), not a
recorded answer: no copy was made on Neon for this test.
"""

import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[3] / "scripts" / "neon-backup-branch.sh"

pytestmark = pytest.mark.skipif(
    not (shutil.which("jq") and shutil.which("curl")), reason="needs jq and curl")


def run(existing: int, keep_expiry: bool = True):
    created: list[dict] = []

    class Neon(BaseHTTPRequestHandler):
        def answer(self, body):
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            if self.path.endswith("/branches?limit=100"):
                return self.answer({"branches": [{"id": f"br-{i}"} for i in range(existing)]})
            branch = {"id": "br-new"}
            if keep_expiry:
                branch["expires_at"] = created[0]["branch"]["expires_at"]
            self.answer({"branch": branch})

        def do_POST(self):
            created.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
            self.answer({"branch": {"id": "br-new"}})

        def log_message(self, *_):
            pass

    server = HTTPServer(("127.0.0.1", 0), Neon)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        done = subprocess.run(
            [str(SCRIPT)], capture_output=True, text=True, timeout=30,
            env={"PATH": os.environ["PATH"], "NEON_API_KEY": "key-for-test", "NEON_PROJECT_ID": "p",
                 "NEON_API_URL": f"http://127.0.0.1:{server.server_port}"})
    finally:
        server.shutdown()
        server.server_close()
    assert "key-for-test" not in done.stdout + done.stderr
    return done, created


def test_a_copy_gets_an_expiry_and_it_is_read_back():
    done, created = run(existing=9)
    assert done.returncode == 0, done.stderr
    assert created[0]["branch"]["expires_at"].endswith("Z")
    assert "expires at" in done.stdout


def test_a_full_project_stops_before_anything_is_created():
    done, created = run(existing=10)
    assert done.returncode == 1
    assert created == []
    assert "no free branch place" in done.stderr


def test_a_copy_without_an_expiry_is_an_error():
    done, _ = run(existing=1, keep_expiry=False)
    assert done.returncode == 1
    assert "does not show the expiry" in done.stderr
