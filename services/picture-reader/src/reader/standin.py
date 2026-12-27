"""A child for tests. The server never starts this: picture bytes cannot ask it to sleep."""
from __future__ import annotations

import os
import signal
import sys
import time

from reader import proc


def command() -> list[str]:
    return [sys.executable, "-u", "-m", "reader.standin"]


def main() -> None:
    protocol = proc.open_protocol()
    pause = os.environ.get("STANDIN_PAUSE", "").strip()
    if pause:
        time.sleep(float(pause))
    proc.ready(protocol)

    def handle(frame: bytes) -> dict:
        sys.stderr.buffer.write(b"GOT\n")
        sys.stderr.buffer.flush()
        if frame.startswith(b"SLEEP"):
            time.sleep(3600)
        elif frame.startswith(b"BURN"):
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
            signal.signal(signal.SIGINT, signal.SIG_IGN)
            while True:
                pass
        elif frame.startswith(b"DIE"):
            os._exit(1)
        elif frame.startswith(b"SLOW"):
            time.sleep(1.0)
        return {"ok": True, "text": "ok", "maskedKinds": [], "boxes": []}

    proc.serve(handle, protocol)


if __name__ == "__main__":
    main()
