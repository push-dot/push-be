# Build from the repository root: docker build -f services/picture-reader/Dockerfile .
# The base of services/ai/Dockerfile is Python 3.15, for which onnxruntime 1.32.0 has no wheel.
# Base images are pinned by digest; Dependabot (.github/dependabot.yml) proposes bumps.
FROM python:3.14-slim-trixie@sha256:6d1ef73b35eb9aa9e2e268517bc82e2e8ec7a74dbac397b46c70b020331084d0

COPY --from=ghcr.io/astral-sh/uv:0.13.17@sha256:8378047194bd6f361220fb1a9af9cebb3f348ae967f2c7d5997d47fc3dd64fe9 \
    /uv /usr/local/bin/uv

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/src \
    PATH=/opt/venv/bin:$PATH \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_NO_CACHE=1 \
    PORT=8080

WORKDIR /app

# opencv links glib.
COPY services/picture-reader/pyproject.toml services/picture-reader/uv.lock ./
RUN apt-get update && apt-get install -y --no-install-recommends libglib2.0-0t64 \
    && rm -rf /var/lib/apt/lists/* \
    && uv sync --locked --no-dev --no-install-project \
    && useradd --uid 10001 --create-home --shell /usr/sbin/nologin app

COPY services/picture-reader/src ./src
COPY services/ai/src/app/domain/sensitive_numbers.py services/ai/src/app/domain/sensitive_fold.py ./src/app/domain/
# The first read fetches the models, so that none is fetched at run time. Unused ones go, the rest is checked.
COPY services/picture-reader/models.sha256 ./
RUN python -c "from PIL import Image, ImageDraw, ImageFont; from reader.read import Reader; \
im = Image.new('RGB', (400, 100), 'white'); \
ImageDraw.Draw(im).text((20, 20), 'abc 123', fill='black', font=ImageFont.load_default(48)); \
assert Reader().lines(im)" \
    && cd /opt/venv/lib/python3.14/site-packages/rapidocr/models \
    && rm PP-OCRv6_rec_small.onnx \
    && sha256sum -c /app/models.sha256

USER 10001
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health')"

CMD ["python", "-m", "reader.app"]
