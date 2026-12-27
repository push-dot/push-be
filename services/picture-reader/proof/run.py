"""Runs the made-up pictures through a running container and prints numbers only.

    python proof/run.py <container name>
"""
from __future__ import annotations

import json
import re
import statistics
import subprocess
import sys
import time
from collections.abc import Callable

from made import Case, full_page, hard, left_of, packed, stays

# Sent into the container, which has no network: the body on stdin, the answers and the time on stdout.
def client(timeout: int) -> str:
    return f"""
import json, os, sys, time, urllib.request
body = sys.stdin.buffer.read()
headers = {{"content-type": "multipart/form-data; boundary=edge", "x-reader-secret": os.environ["READER_SHARED_SECRET"]}}
started = time.monotonic()
with urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:8080/read", body, headers), timeout={timeout}) as response:
    answers = json.load(response)["pictures"]
print(json.dumps({{"seconds": time.monotonic() - started, "answers": answers}}))
"""
# The most the container may have taken of its 1200 MB, and the most one request of 5 scanned pages may take of its 60 s.
MEMORY_LIMIT_MB = 1100
FIVE_PAGES_LIMIT_S = 55


def body_of(pictures: list[bytes]) -> bytes:
    head = b'--edge\r\ncontent-disposition: form-data; name="picture"; filename="a"\r\n\r\n'
    return b"".join(head + data + b"\r\n" for data in pictures) + b"--edge--\r\n"


def settled(before_procs: int, before_mem: int, after_procs: int, after_mem: int) -> bool:
    """Same process count, and memory is not another model above the earlier value."""
    if after_procs != before_procs:
        return False
    room = max(64 * 1024 * 1024, int(before_mem * 0.15))
    return after_mem <= before_mem + room


def too_much(result: dict[str, float]) -> list[str]:
    """What of the result fails the proof."""
    failed = [name for name in ("left in full", "left in part") if result[name]]
    if result["highest memory MB"] > MEMORY_LIMIT_MB:
        failed.append("highest memory MB")
    if result["seconds of 5 pages"] > FIVE_PAGES_LIMIT_S:
        failed.append("seconds of 5 pages")
    return failed


PHONE = re.compile(r"010-\d{4}-\d{4}")


def measure(cases: list[Case], ask: Callable[[bytes], tuple[float, dict]], raw: Callable[[bytes], str]) -> dict[str, float]:
    """`ask` answers one picture; `raw` is its text before any rule, to see what was refused without need."""
    counts = dict.fromkeys(("read", "refused", "refused although right", "left in full", "left in part"), 0)
    seconds = []
    # Names of made-up pictures only, never a number.
    named: dict[str, list[str]] = {"refused although right": [], "left in part": [], "left in full": []}
    for case in cases:
        took, answer = ask(case.data)
        seconds.append(took)
        if not answer["ok"]:
            counts["refused"] += 1
            text = raw(case.data)
            if all(stays(number, text) for number in case.numbers):
                counts["refused although right"] += 1
                named["refused although right"].append(case.name)
            continue
        counts["read"] += 1
        # A phone number is kept on purpose, and a made-up one can repeat six digits of another number by chance.
        shown = PHONE.sub("", answer["text"])
        for number in case.numbers:
            if left_of(number, shown) >= len(number.replace(" ", "").replace("-", "")):
                counts["left in full"] += 1
                named["left in full"].append(case.name)
            elif stays(number, shown):
                counts["left in part"] += 1
                named["left in part"].append(case.name)
    for kind, names in named.items():
        print(f"{kind}, pictures: {' '.join(sorted(set(names))) or 'none'}")
    return {**counts, "seconds middle": round(statistics.median(seconds), 2), "seconds slowest": round(max(seconds), 2)}


def process_count(container: str) -> int:
    done = subprocess.run(
        ["docker", "exec", container, "python", "-c",
         "import os; print(sum(name.isdigit() for name in os.listdir('/proc')))"],
        capture_output=True, check=True, text=True,
    )
    return int(done.stdout.strip())


def memory_current(container: str) -> int:
    done = subprocess.run(
        ["docker", "exec", container, "cat", "/sys/fs/cgroup/memory.current"],
        capture_output=True, check=True, text=True,
    )
    return int(done.stdout.strip())


def _ask(container: str, data: bytes, timeout: int) -> tuple[float, dict]:
    done = subprocess.run(
        ["docker", "exec", "-i", container, "python", "-c", client(timeout)],
        input=body_of([data]), capture_output=True, check=True,
    )
    result = json.loads(done.stdout)
    return result["seconds"], result["answers"][0]


def limit_check(container: str) -> int:
    """One picture with a tiny limit: UNSURE in time, then the process count and memory are back."""
    before_procs = process_count(container)
    before_mem = memory_current(container)
    high = before_mem
    took, answer = _ask(container, packed(full_page()), 10)
    after_procs, after_mem = before_procs, before_mem
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        after_procs = process_count(container)
        after_mem = memory_current(container)
        high = max(high, after_mem)
        if settled(before_procs, before_mem, after_procs, after_mem):
            break
        time.sleep(0.5)
    print(f"seconds slowest: {round(took, 2)}")
    print(f"highest memory MB: {round(high / 1024 / 1024)}")
    unsure = (not answer.get("ok")) and answer.get("why") == "UNSURE" and took < 5
    if not (unsure and settled(before_procs, before_mem, after_procs, after_mem)):
        print("FAILED on: limit")
        return 1
    return 0


def proof(container: str) -> int:
    from reader.read import Reader, Refused, decode

    reader = Reader()

    def send(pictures: list[bytes]) -> tuple[float, list[dict]]:
        done = subprocess.run(
            ["docker", "exec", "-i", container, "python", "-c", client(600)],
            input=body_of(pictures), capture_output=True, check=True,
        )
        result = json.loads(done.stdout)
        return result["seconds"], result["answers"]

    def ask(data: bytes) -> tuple[float, dict]:
        took, answers = send([data])
        return took, answers[0]

    def raw(data: bytes) -> str:
        try:
            return " ".join(line.text for line in reader.lines(decode(data)))
        except Refused:
            return ""

    def memory() -> int:
        peak = subprocess.run(
            ["docker", "exec", container, "cat", "/sys/fs/cgroup/memory.peak"], capture_output=True, check=True
        )
        return round(int(peak.stdout) / 1024 / 1024)

    result = measure(hard(), ask, raw)
    result["highest memory MB after the pictures"] = memory()
    page = packed(full_page())
    result["seconds of a full page"] = round(ask(page)[0], 2)
    runs = [send([page] * 5) for _ in range(3)]
    result["full pages read of 15"] = sum(answer["ok"] for _, answers in runs for answer in answers)
    result["seconds of 5 pages"] = round(max(took for took, _ in runs), 2)
    result["highest memory MB"] = memory()
    for name, value in result.items():
        print(f"{name}: {value}")
    failed = too_much(result)
    if failed:
        print(f"FAILED on: {', '.join(failed)}")
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "--limit":
        return limit_check(argv[2])
    if len(argv) == 2:
        return proof(argv[1])
    print("usage: proof/run.py <container> | proof/run.py --limit <container>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
