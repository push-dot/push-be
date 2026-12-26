"""Runs the made-up pictures through a running container and prints numbers only.

    python proof/run.py <container name>
"""
from __future__ import annotations

import json
import statistics
import subprocess
import sys
from collections.abc import Callable

from made import Case, hard, left_of, stays

# Sent into the container, which has no network: one picture on stdin, the answer and the time on stdout.
CLIENT = """
import json, os, sys, time, urllib.request
body = (b'--edge\\r\\ncontent-disposition: form-data; name="picture"; filename="a"\\r\\n\\r\\n'
        + sys.stdin.buffer.read() + b'\\r\\n--edge--\\r\\n')
headers = {"content-type": "multipart/form-data; boundary=edge", "x-reader-secret": os.environ["READER_SHARED_SECRET"]}
started = time.monotonic()
with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8080/read", body, headers), timeout=120) as response:
    answer = json.load(response)["pictures"][0]
print(json.dumps({"seconds": time.monotonic() - started, "answer": answer}))
"""


def measure(cases: list[Case], ask: Callable[[bytes], tuple[float, dict]], raw: Callable[[bytes], str]) -> dict[str, float]:
    """`ask` answers one picture; `raw` is its text before any rule, to see what was refused without need."""
    counts = dict.fromkeys(("read", "refused", "refused although right", "left in full", "left in part"), 0)
    seconds = []
    for case in cases:
        took, answer = ask(case.data)
        seconds.append(took)
        if not answer["ok"]:
            counts["refused"] += 1
            text = raw(case.data)
            counts["refused although right"] += all(stays(number, text) for number in case.numbers)
            continue
        counts["read"] += 1
        for number in case.numbers:
            if left_of(number, answer["text"]) >= len(number.replace(" ", "").replace("-", "")):
                counts["left in full"] += 1
            elif stays(number, answer["text"]):
                counts["left in part"] += 1
    return {**counts, "seconds middle": round(statistics.median(seconds), 2), "seconds slowest": round(max(seconds), 2)}


def main(container: str) -> int:
    from reader.read import Reader, Refused, decode

    reader = Reader()

    def ask(data: bytes) -> tuple[float, dict]:
        done = subprocess.run(
            ["docker", "exec", "-i", container, "python", "-c", CLIENT], input=data, capture_output=True, check=True
        )
        result = json.loads(done.stdout)
        return result["seconds"], result["answer"]

    def raw(data: bytes) -> str:
        try:
            return " ".join(line.text for line in reader.lines(decode(data)))
        except Refused:
            return ""

    result = measure(hard(), ask, raw)
    peak = subprocess.run(
        ["docker", "exec", container, "cat", "/sys/fs/cgroup/memory.peak"], capture_output=True, check=True
    )
    result["highest memory MB"] = round(int(peak.stdout) / 1024 / 1024)
    for name, value in result.items():
        print(f"{name}: {value}")
    return 1 if result["left in full"] or result["left in part"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
