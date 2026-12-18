"""A cold interpreter must import the harness in any order.

graph.py imports personal.prompt at module load and personal/__init__ imports tools, so a tools
module importing graph closed a cycle: `import app.harness.runtime` died while pytest's collection
order hid it by importing personal first.
"""

import subprocess
import sys

import pytest


@pytest.mark.parametrize(
    "module",
    ["app.harness.graph", "app.harness.runtime", "app.harness.personal.tools"],
)
def test_cold_import(module):
    done = subprocess.run(
        [sys.executable, "-c", f"import {module}"],
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert done.returncode == 0, done.stderr
