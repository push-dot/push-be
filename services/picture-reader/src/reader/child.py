"""The one model process. The server starts this and does not load a model itself."""
from __future__ import annotations

from reader import proc


def main() -> None:
    protocol = proc.open_protocol()
    from reader.answer import read_picture
    from reader.read import Reader, Refused

    reader = Reader()

    def handle(frame: bytes) -> dict:
        try:
            return read_picture(reader, frame)
        except Refused as refused:
            return {"ok": False, "why": refused.why}

    proc.ready(protocol)
    proc.serve(handle, protocol)


if __name__ == "__main__":
    main()
