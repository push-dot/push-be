# code-api

Code sessions for the Push app. A user on PRO or ULTRA opens a session, sends a prompt, and a coding agent streams events back. The worker is independent of the bot on the VPS (`services/ai`): its own Worker, its own tables, reached only through the gateway.

## Architecture

```text
app  --Bearer-->  gateway  --HMAC-->  code-api Worker
                                      |-- Durable Object per session (live stream)
                                      |-- Neon schema `code` (sessions, messages, events, plugins)
                                      `-- Push App tools --HMAC--> gateway --> core-api
core-api  --HMAC-->  POST /internal/code/sessions
```

The gateway checks the access token and `users.plan`. FREE and BASIC get `403 PLAN_REQUIRED`. PRO and ULTRA are forwarded with `x-push-act-as`, `x-push-plan`, and an HMAC (`x-push-code-sig`). The worker rejects a missing or invalid signature, then reads `users.plan` again and returns `403 PLAN_REQUIRED` if the account is no longer PRO or ULTRA.

Every signed request includes `x-code-nonce` (a UUID from `crypto.randomUUID()`) in the HMAC, after the idempotency key and before the body hash. Mutating requests other than an idempotent session create must carry that header. The worker records the nonce in the `CodeNonce` Durable Object for the 60 second signature window. A second use of the same nonce is `409` with code `REPLAYED`. A missing or non-UUID nonce is `401 UNAUTHENTICATED`. `Idempotency-Key` on `POST /api/v1/code/sessions` and `POST /internal/code/sessions` is unchanged: the same key returns the same session and is not replay-tracked.

One Durable Object per session holds the in-flight run and fans the event stream out, so `GET .../stream/active` can reconnect. Events are written to Postgres before they are published. `state.waitUntil` keeps a run alive after `POST /start` has answered.

## Runs

Each message is one run of [OpenCode](https://github.com/anomalyco/opencode) (`opencode-ai`, pinned in `container/Dockerfile`) inside the session's own Cloudflare container. `CodeSession` is a container-enabled Durable Object (`containers` in `wrangler.jsonc`, `scheduling_policy: durable_object`), so one session is one sandbox. `src/agent.ts` is the runner:

1. core-api, called as the session user over the private `CORE` binding (`/api/v1/internal/code-runs`), reserves credits (plan cap: PRO 12, ULTRA 15 credits) and mints a GitHub App installation token when the session has a repository. A refused reservation (no credits, bad session) ends the run before any container work.
2. In parallel, core issues an OpenRouter key capped at that reservation (`/api/v1/internal/code-runs/{id}/key`, once per run; a second call gets 409), and the container starts and clones `repoFullName` onto `push/code-<first 8 of the session id>`. The token reaches git only as an env value of that one command, through a credential helper; no URL, file or agent process holds it. Plugins, `push-action` and attachments are placed next. The agent launches only when the key and the container are both ready. A failed key stops the container work (core has already revoked any key and released the reservation); a failed container waits for the key, then settles, which revokes it.
3. `opencode run --format json --model push/<model>` works on the prompt. Its text, tool and usage events become `token`, `tool` and `status` events on the existing stream. The repository's own `opencode.json` is ignored so it cannot reroute the model or the key.
4. Changed files are sent as `diff` events. With a repository, the runner commits but pushes nothing: the new commits are kept as a git bundle in R2 with their diff against the base branch (`publish_pending` event, `GET /api/v1/code/sessions/{id}/publish`). `POST .../publish/approve` (Idempotency-Key) pushes the session branch and opens the pull request through core; `POST .../publish/discard` drops the commits. A follow-up message starts from the unapproved commits, and continues the same OpenCode session while the container is warm.
   With a repository the agent also has `push-action` (`merge`, `issue`, `comment`) and a global `AGENTS.md` telling it so. The command only appends the proposal to `/workspace/.push/actions.jsonl`; after the agent ends, each one (scrubbed) becomes a pending action (`action_pending` event, `GET /api/v1/code/sessions/{id}/actions`). `POST .../actions/{actionId}/approve` (Idempotency-Key) has core make the GitHub call (`/api/v1/internal/code-actions`, the user's token or a scoped installation token, held only by core); `POST .../actions/{actionId}/discard` closes it. Merge is limited to the session's own pull request, squash only.
5. core settles the tokens at the model's price (`services/ai` `MODEL_MICRO_PER_1M`, mirrored in `core-api/src/code-run-prices.ts`), plus the container time at the price of the instance the run used (sent with the settle; standard-2 when none is sent), and revokes the key, whatever the run's end. A runner that dies before settling is charged from its key's own spend on the user's next run.

`POST .../stream/cancel` aborts the run: the agent process is killed, the session goes `idle`, and the tokens used so far are settled. A run stops as `failed` with `RUN_TIMEOUT` after 30 minutes and `AGENT_STALLED` after 10 minutes with no agent output. Errors carry a code (`INSUFFICIENT_CREDITS`, `GITHUB_NOT_CONNECTED`, `REPO_CHECKOUT_FAILED`, `AGENT_FAILED`, `PUSH_FAILED`, ...) and never the model key or token: every event is scrubbed of both before it is stored.

Enabled skill plugins (pstack, superpowers) are written into OpenCode's config folder in the container before each run, one folder per plugin. Push App ships bot tools that need approval cards, so the coding agent does not get them.

A worker without the `CodeSession` container (local development without the binding) ends every run with `SANDBOX_UNAVAILABLE`. Tests drive the session runtime with `test/mock-runner.ts` and the runner with a fake sandbox (`test/agent.test.ts`).

## Endpoints

All `/api/v1/code/*` routes are signed by the gateway after auth. `POST /internal/code/sessions` is signed by core-api (`audience=internal`) and is not on the public gateway.

| Method | Path | What |
|---|---|---|
| GET, POST | `/api/v1/code/sessions` | List, or create. Body: `title?`, `repoFullName?` (`owner/name`), `text?` or `prompt?` to start a run. `Idempotency-Key` replays the same session. A start that never began does not consume the key. |
| GET | `/api/v1/code/sessions/:id` | Session plus the newest messages and events. `limit` (default 50, max 100). `after` and `before` page by event seq. Another user's id is 404. |
| POST | `/api/v1/code/sessions/:id/messages/stream` | `{ "text" }` starts a run and returns `text/event-stream`. 409 `SESSION_BUSY` when one is already running. |
| GET | `/api/v1/code/sessions/:id/stream/active` | Rejoin the live run. `Last-Event-ID` skips events already seen. 409 `NO_ACTIVE_STREAM` when nothing is running. |
| POST | `/api/v1/code/sessions/:id/stream/cancel` | Abort the run. Status returns to `idle`, including when this isolate no longer holds the run. If `done`, `error`, or `waiting_input` is already stored, the response is 409 `NOT_RUNNING` and no `cancelled` event is written. |
| GET | `/api/v1/code/plugins` | Catalog plus this user's installed and enabled flags. |
| POST | `/api/v1/code/plugins/:id/install` | Install. New installs are enabled. Optional `{ "config": { ... } }`. |
| POST | `/api/v1/code/plugins/:id/uninstall` | Remove the install row. |
| POST | `/api/v1/code/plugins/:id/enable` | Turn an installed plugin on. 409 `NOT_INSTALLED` otherwise. |
| POST | `/api/v1/code/plugins/:id/disable` | Turn it off. The row stays, so it is still installed. |
| POST | `/internal/code/sessions` | core-api only. Body: `userId`, `title?`, `conversationId?`, `approvalId?`, `prompt?`. |

Session status is `idle`, `running`, `waiting_input`, `completed`, or `failed`. Stream frames are SSE: `id: <seq>` and `data: {"type":"token"|"status"|"tool"|"diff"|"done"|"error"|"cancelled", ...}`.

`start_code` on an approval card (`Code 세션에서 진행`) calls the internal route and returns `codeSession: { id, path }` where `path` is `/code/:sessionId`. The bot job is not resumed.

## Plugins

Two levels. A row in `code.plugin_installs` means installed (`plugin_id`, `enabled`, `version`, `config` jsonb, timestamps). Enable and disable flip `enabled`. Only a plugin that is installed, enabled, and meets its catalog requirements is passed into the runner.

| id | kind | default |
|---|---|---|
| `push-app` | tools | Installed and enabled for every user. Can be disabled or uninstalled. |
| `pstack` | skill | In the catalog, not installed. Install enables it and injects the vendored 0.15.51 bundle (commands, rules, agents). |
| `superpowers` | skill | Same install rule. Injects the vendored v6.1.1 bundle (skills and hooks). |

Push App is `defaultInstalled`. The first list or session inserts the row. Uninstall also writes `code.plugin_dismissals`, so the default does not come back. Install after that deletes the dismissal and inserts a new row. Adding a plugin later is a catalog entry in `src/plugins.ts`, not a migration: `plugin_id` is free text, and `config` plus `requirements` (`config`, `account`, `consent`) cover settings and account linking. A requirement that the config does not satisfy keeps the plugin out of the run.

`pstack` and `superpowers` are vendored snapshots, not fetched when a session starts.

| plugin | source | commit | license |
|---|---|---|---|
| superpowers | [obra/superpowers](https://github.com/obra/superpowers) v6.1.1 | `d884ae04edebef577e82ff7c4e143debd0bbec99` | MIT, Copyright (c) 2025 Jesse Vincent |
| pstack | [cursor/plugins](https://github.com/cursor/plugins) `pstack/` 0.15.51 | `aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb` | MIT, Copyright (c) 2026 Lauren Tan |

`vendor/<id>/` is the snapshot (skills, hooks, agents, and the upstream LICENSE). `src/bundles/<id>.ts` is generated from it by `node scripts/bundle-plugins.mjs` and is what the Worker imports. Paths under `scripts/test` and files named `report.md` stay in the snapshot and are left out of the bundle. A plugin's `bundle.parts` is the manifest: each part is a `skill`, `hook`, `rule`, `command`, or `agent` with its real body. The runner installs the parts into the container (see Runs). The SSE status lists part names, not the bodies. Disable or uninstall drops the bundle from the next run. Refresh the pin by checking out those commits and rerunning the script. `BUNDLE_FROM_VENDOR=1` regenerates the bundles from `vendor/` without copying the pin again.

### Push App tools

The personal harness tools that are already a core-api call (`_core` in `services/ai/src/app/harness/personal/tools.py`, plus `list_bookmarks`) are the tool definitions. The Python functions are LangGraph tools bound to the bot process, so this worker does not import them. It signs the same HMAC as `core_client.sign_core_request` (gateway `signInternal`) and calls `CORE_ORIGIN` as the session user. READ tools run immediately. `SAFE_WRITE` and `RISKY_WRITE` return `403 APPROVAL_REQUIRED` unless the runner passes an approval id, which is sent as `x-push-approval`. A company id is sent as `x-push-company`. The write's idempotency key is a hash of the user, tool, arguments, approval, and company, so a retry does not mint a new key.

A private `CORE` binding is the fallback when `CORE_ORIGIN` is unset. That path sends `x-push-internal-secret`, which core-api checks, because the binding skips the gateway.

Fit score, document edit, memories, and page reads stay in the Python harness. They need the model and the bot database.

The runner emits the resolved plugins as a `status` frame (`phase: "plugins"`) with part and Push App tool names.

## Environment

Set secrets with `wrangler secret put`. Do not commit them. Local values go in `services/code-api/.dev.vars` (gitignored).

| Name | Where | What |
|---|---|---|
| `CODE_HMAC_SECRET` | gateway, core-api, code-api | HMAC for `/api/v1/code/*` and `/internal/code/sessions`. |
| `DATABASE_URL` | code-api | Neon URL. Tables live in schema `code` on the same database as core. |
| `INTERNAL_API_SECRET` | code-api | Same value the AI worker uses to sign act-as calls. |
| `CORE_ORIGIN` | code-api | Gateway origin the AI worker already uses. Push App tools are signed to it. |
| `CORE` | code-api binding | Private path to core-api. Push App tools prefer it; runs require it. |
| `OPENROUTER_PROVISIONING_KEY` | core-api | OpenRouter management key that issues and revokes the per-run keys. |
| `OWN_CODE_KEYS_ENABLED` | core-api | `true` lets PRO and ULTRA users with terms 1.4 run Code on their own Anthropic or OpenAI key. Off when unset in production. |
| `CODE_KEY_MAX_CALLS` | core-api | Model calls one run on an own key may make. Default 500. |
| `CODE` | gateway and core-api binding | Service binding to this worker (`code-api`, staging `code-api-staging`). |
| `CODE_ORIGIN` | gateway and core-api | HTTPS origin when the binding is unset. |

`APP_ENV` is a var in `wrangler.jsonc`, not a secret. `CODE_INSTANCE` is an optional var: the container size `start()` asks for, `standard-1` or `standard-2` (the sizes core prices). Unset or any other value means `standard-1`; set `standard-2` for the larger size. core-api reads the same var to show the server cost, so set both alike. It is not set in `wrangler.jsonc`; to try it on staging, add it under `env.staging.vars`.

Each run logs one line `{"event":"code_run_timing","sessionId","runId","instance","coldStart","ms":{"grant","grantSteps","key","warmCheck","start","ready","clone","setup","firstOutput","agent","commit","total"}}` and stores the same `instance`, `coldStart` and `ms` as `timing` on the run's `done` or `error` event (`code.code_events.payload`). `ms` are milliseconds: `grant` from run start to core's credit reservation (and repository token); `grantSteps` core's own steps inside it (`lookup` session and installation, `stale` settling dead runs, `reserve`, `github` the repository token, minted alongside `reserve`; runs before this change also had `key` here), or `null` from an older core; `key` core issuing the OpenRouter key, which runs alongside `warmCheck` through `setup` (before this change the key was inside `grant`); `warmCheck` the probe that tells a warm container from a new one; `start` the container `start()` call; `ready` polling until it runs a command; `clone` the repository checkout (or scratch folder); `setup` from the checkout until plugins, push-action and attachments are placed (the agent then launches once `key` is also done); `firstOutput` from launching the agent to its first text or tool event; `agent` the agent process; `commit` from the agent's exit to the run's last event (diff, commit, bundle, proposed actions); `total` the whole run. Fields other than `grant`, `start`, `ready`, `clone`, `firstOutput` and `total` are newer: read them as optional. A phase the run did not reach is `null`, and `start` and `ready` are `null` when the container was warm (`coldStart: false`). Read it with `SELECT created_at, payload->'timing' FROM code.code_events WHERE kind IN ('done','error') AND payload ? 'timing' ORDER BY created_at DESC`. Deploying builds `container/Dockerfile`, so the deploy runner needs Docker.

The gateway and core-api wrangler files bind `CODE`. The deploy job uploads `code-api` (staging: `code-api-staging`) before core and the gateway. Secrets come from the same GitHub environment: `DATABASE_URL`, `INTERNAL_API_SECRET`, `CODE_HMAC_SECRET`, and `vars.CORE_ORIGIN`. The deploy check fails before anything ships if any of those is missing. The same `CODE_HMAC_SECRET` is written to code-api, core-api, and the gateway.

A run on the user's own API key has no OpenRouter key. The container gets a random token of the run, and its calls to `api.anthropic.com` and `api.openai.com` go through `OwnKeyEgress` (`src/own-key.ts`), which asks core for the key over the `CORE` binding for each call and passes only model calls of that run's model with function tools.

## Local dev

```sh
npm ci
npm test -w code-api
npm run typecheck -w code-api
cd services/code-api && npx wrangler dev
```

`wrangler dev` needs `CODE_HMAC_SECRET` and `DATABASE_URL` in `.dev.vars`. Do not point `DATABASE_URL` at production. Apply `db/migrations/0101_code_schema.sql` only to a database you own. Tests use an in-memory store and do not need Postgres.

## Open decisions

- **Database.** Schema `code` on the existing Neon database. The repo keeps every other table in `public`, but Code is a separate product and the account purge already walks every foreign key to `users`. A second database would mean a second connection and no `users` foreign key. The migration is in `db/migrations` and is not applied by this change.
- **A2UI.** `PushCodePlan` (`code_plan`: view, copy, share, `start_code`, dismiss) and `PushCodeSession` (`code_session`: open `/code/:sessionId`) are not in the catalog. Surfaces are built in `services/ai/src/app/domain/a2ui.py`, and the gateway only draws kinds in `CARD_KINDS`. Wiring that changes the bot stream, so it is left as a TODO on `openCodeSession`. The approval response already includes `codeSession`.
- **Skill text.** pstack 0.15.51 and superpowers v6.1.1 are vendored. A newer upstream release is a new pin, not a live fetch.
- **OpenAPI.** Public routes are not in `packages/contracts` yet. `x-owner` is only `gateway`, `core`, or `ai`, and the drift test classifies a proxied response as one of those.
