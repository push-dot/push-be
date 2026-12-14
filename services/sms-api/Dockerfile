# The VPS SMS sender: takes an authenticated (to, text) from core and sends it through NCP SENS.
# Standard library only, so the image is the pinned Python base plus src/. Same base digest as
# services/ai; Dependabot (.github/dependabot.yml) proposes bumps.
FROM python:3.15.3-slim-trixie@sha256:b70a7fb3e60ceaf202ec9643be7d05cfddd334840ec58c54cda64242d743e41d

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app/src

WORKDIR /app
COPY src /app/src
USER 10001:10001
EXPOSE 8092
CMD ["python", "-m", "sms_api"]
