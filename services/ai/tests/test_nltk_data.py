"""Splitting works from the word lists scripts/nltk_data.py put into NLTK_DATA, with no download."""

import os
import subprocess
import sys

import pytest

pytest.importorskip("llama_index.core")

# A fresh interpreter: llama_index and nltk keep what they loaded once.
SPLIT = """
import nltk

asked = []

def no_download(*args, **kwargs):
    asked.append(args)
    raise OSError("no network")

nltk.download = no_download
# Only the folder llama_index adds may answer, not a copy in the home folder.
nltk.data.path.clear()

from llama_index.core.node_parser import SentenceSplitter
from llama_index.core.utils import globals_helper

pieces = SentenceSplitter(chunk_size=40, chunk_overlap=0).split_text("This is one sentence. " * 20)
assert len(pieces) > 1 and all(piece.endswith(".") for piece in pieces), pieces
assert globals_helper.stopwords
assert not asked, asked
"""


@pytest.mark.skipif(
    not (os.environ.get("NLTK_DATA") or os.environ.get("CI")),
    reason="NLTK_DATA is not set; fill a folder with scripts/nltk_data.py",
)
def test_splitting_downloads_nothing():
    assert os.environ.get("NLTK_DATA"), "CI must fill NLTK_DATA with scripts/nltk_data.py"
    done = subprocess.run(
        [sys.executable, "-c", SPLIT], capture_output=True, text=True, timeout=120
    )
    assert done.returncode == 0, done.stdout + done.stderr
