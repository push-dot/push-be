# Rotating `DEV_AUTH_TOKEN` (staging / development)

`DEV_AUTH_TOKEN` lets push-bot and other clients call the stack as a fixed dev user when `APP_ENV=development`. It is **not** a Worker-only secret: the VPS AI services read it from `/opt/push-be-staging/.env` (or production `/opt/push-be/.env`) on every deploy.

## Procedure

1. Generate a new random token (at least 32 bytes, URL-safe). Store it only in GitHub Actions secrets for the target environment (`DEV_AUTH_TOKEN`), not in the repository.
2. Update any local or client configuration that sends `Authorization: Bearer …` with the old token (push-bot `.env.local`, E2E harnesses, etc.).
3. Run a **full develop/staging deploy** (or `push-deploy staging …` on the VPS) so the deploy job rewrites `/opt/push-be-staging/.env` and restarts **staging-push-bot**, **staging-push-agent**, workers (including **staging-notify-worker**), and related containers with the new value.
4. Confirm staging: `GET /api/v1/auth/me` with the new bearer succeeds and a transcript request does not return `401`.

## What breaks if you skip the VPS redeploy

- **Gateway/core** may already honor the new token from Worker secrets, but **push-bot on the VPS** still validates the old `DEV_AUTH_TOKEN` for transcript and internal routes.
- Symptom: chat streams return **401**, the app logs the user out, and Sentry may show auth failures on the AI service while the gateway looks healthy.

Rotating the token always requires **both** updating GitHub secrets **and** redeploying the VPS AI stack for that environment.