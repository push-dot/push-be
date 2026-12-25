"""Puts the NLTK word lists llama_index splits text with into <folder>: no download at run time.

Usage: python scripts/nltk_data.py <folder>, then run with NLTK_DATA=<folder>.
"""

import hashlib
import io
import shutil
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

# A commit of the gh-pages branch of nltk/nltk_data, and the sha256 of each zip at that commit.
COMMIT = "550b6625bcef1f2abff2ff770a5a0d272c9c6b2a"
PACKAGES = {
    "corpora/stopwords": "48c0e52d8b52546e827f53761fb30300c0ab94f70660d28bd65ba0a86270946b",
    "tokenizers/punkt_tab": "e57f64187974277726a3417ca6f181ec5403676c717672eef6a748a7b20e0106",
}
PAUSES = (2, 4, 8, 16)


def download(url: str) -> bytes:
    for pause in (*PAUSES, None):
        try:
            with urllib.request.urlopen(url, timeout=60) as response:
                return response.read()
        except OSError as err:
            if pause is None:
                raise
            print(f"{url}: {err}; next try in {pause}s", file=sys.stderr)
            time.sleep(pause)
    raise AssertionError("unreachable")


def install(folder: Path) -> None:
    cache = folder / "_static" / "nltk_cache"
    for package, digest in PACKAGES.items():
        target = cache / package
        if target.is_dir():
            continue
        data = download(
            f"https://raw.githubusercontent.com/nltk/nltk_data/{COMMIT}/packages/{package}.zip"
        )
        found = hashlib.sha256(data).hexdigest()
        if found != digest:
            raise SystemExit(f"{package}: sha256 {found}, expected {digest}")
        # Unpacked aside and renamed, so a folder that exists is complete.
        part = target.with_name(target.name + ".part")
        shutil.rmtree(part, ignore_errors=True)
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            archive.extractall(part)
        (part / target.name).rename(target)
        part.rmdir()
        print(f"{package}: installed")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: python scripts/nltk_data.py <folder>")
    install(Path(sys.argv[1]))
