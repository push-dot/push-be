# The VPS SMS sender: takes an authenticated (to, text) from core and sends it through NCP SENS.
# Standard library only, so the image is the pinned Python base plus src/. Same base digest as
# services/ai; Dependabot (.github/dependabot.yml) proposes bumps.
FROM python:3.15.2-slim-trixie@sha256:08a4c22c92b79ec821a7ad49768480039ee5b7accac3955228e75366e30abc8e

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/src

WORKDIR /app
COPY src /app/src
USER 10001:10001
EXPOSE 8092
CMD ["python", "-m", "sms_api"]
