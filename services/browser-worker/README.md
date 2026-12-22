# push-be-browser-worker (N-105)

Cloudflare Workers + Browser Run (formerly Browser Rendering) worker for site automation.
It is **not** deployed by CI and is **not** in the VPS compose file. The AI worker keeps its
local Playwright backend until the flags below are set.

## What is real here

- `src/index.ts` verifies a caller HMAC and routes to one `BrowserSession` Durable Object per user.
- `src/session.ts` serializes every request for that user (J-30), reconnects to the same Browser Run
  session after a restart, saves cookies and closes idle sessions with an alarm (J-28).
- `src/driver.ts` uses `@cloudflare/playwright` (`launch`, `connect`, `browser.sessionId()`,
  `context.newCDPSession` + `Cloudflare.getLiveView`). It never sets a User-Agent.
- `src/policy.ts` blocks Google domains/cookies, foreign cookies, payment/withdrawal/account
  deletion, captcha/extra-auth solving, and reads of secret form values.
- `src/core.ts` loads/saves the encrypted site session and writes `browser_actions` through core.

- `src/render.ts` is `POST /render`: the text of one public page that needs JavaScript. It has no
  cookies, stays on the page's host and closes its browser right away. The AI service checks
  robots.txt before the call and again for the address the page ended on.
- `src/budget.ts` is the hard limit for the whole account: 8 browser hours a month and 2 browsers at
  once. A render must take a lease from it first.
- `/session/*` (site login, form filling) answers 403 unless `BROWSER_SITE_ACTIONS_ENABLED` is
  `true`. Those sessions take no lease yet: add that before switching them on.

## Deploy steps (owner/ops, not CI)

1. **Plan**: enable Browser Run on the Cloudflare account. Workers Paid is recommended; the Free
   plan is capped (10 browser-minutes/day, 1 concurrent browser). Check `limits()` before rollout.
2. **Worker**: from this directory run `npx wrangler deploy` (or `npx wrangler deploy --env staging`).
   Wrangler creates the `BrowserSession` Durable Object from `wrangler.jsonc` and binds `BROWSER`.
3. **Secrets**:
   - `npx wrangler secret put BROWSER_HMAC_SECRET` — shared with core-api and the AI worker.
   - `npx wrangler secret put INTERNAL_API_SECRET` — the same value core-api/AI already use.
4. **core-api**: set `BROWSER_WORKER_ORIGIN` (or bind the Worker as `BROWSER_WORKER`),
   `BROWSER_WORKER_HMAC_SECRET`, and optionally `BROWSER_VIEWER_ORIGIN` for absolute viewer links.
   The `BROWSER_VIEWER_SECRET` defaults to `INTERNAL_API_SECRET`.
5. **AI worker**: set `BROWSER_BACKEND=cloudflare`, `BROWSER_WORKER_ORIGIN`,
   `BROWSER_WORKER_HMAC_SECRET`. Leave `BROWSER_BACKEND` unset/`local` to keep the current
   in-process Playwright browser.
6. **Database**: apply `db/migrations/0137_browser_actions.sql` through the normal migration job.

## Local checks

```
npm test -w push-be-browser-worker
npm run typecheck -w push-be-browser-worker
```

Tests inject a fake driver and fake Durable Object storage; they do not launch a browser and do
not need a Cloudflare account. `wrangler dev` uses local Chrome for manual checks.