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

The agent that actually edits a repo is not chosen yet. `AgentRunner` is the seam. `CODE_RUNNER=mock` (the default) emits a planning line, tokens, a tool call, a diff, and done. A prompt containing `[[wait]]` ends in `waiting_input`. `[[fail]]` ends in `failed`. `[[throw]]` (mock runner only) throws inside the run so the session stores `{ "code": "RUN_FAILED" }` and does not include the exception text.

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

`vendor/<id>/` is the snapshot (skills, hooks, agents, and the upstream LICENSE). `src/bundles/<id>.ts` is generated from it by `node scripts/bundle-plugins.mjs` and is what the Worker imports. Paths under `scripts/test` and files named `report.md` stay in the snapshot and are left out of the bundle. A plugin's `bundle.parts` is the manifest: each part is a `skill`, `hook`, `rule`, `command`, or `agent` with its real body. The mock runner keeps that object on `seen`. The SSE status lists part names, not the bodies. Disable or uninstall drops the bundle from the next run. Refresh the pin by checking out those commits and rerunning the script. `BUNDLE_FROM_VENDOR=1` regenerates the bundles from `vendor/` without copying the pin again.

### Push App tools

The personal harness tools that are already a core-api call (`_core` in `services/ai/src/app/harness/personal/tools.py`, plus `list_bookmarks`) are the tool definitions. The Python functions are LangGraph tools bound to the bot process, so this worker does not import them. It signs the same HMAC as `core_client.sign_core_request` (gateway `signInternal`) and calls `CORE_ORIGIN` as the session user. READ tools run immediately. `SAFE_WRITE` and `RISKY_WRITE` return `403 APPROVAL_REQUIRED` unless the runner passes an approval id, which is sent as `x-push-approval`. A company id is sent as `x-push-company`. The write's idempotency key is a hash of the user, tool, arguments, approval, and company, so a retry does not mint a new key.

A private `CORE` binding is the fallback when `CORE_ORIGIN` is unset. That path sends `x-push-internal-secret`, which core-api checks, because the binding skips the gateway.

Fit score, document edit, memories, and page reads stay in the Python harness. They need the model and the bot database.

The mock runner records the resolved plugins on `MockRunner.seen` and emits them as the first `status` frame (`phase: "plugins"`), including skill instructions and Push App tool names.

## Environment

Set secrets with `wrangler secret put`. Do not commit them. Local values go in `services/code-api/.dev.vars` (gitignored).

| Name | Where | What |
|---|---|---|
| `CODE_HMAC_SECRET` | gateway, core-api, code-api | HMAC for `/api/v1/code/*` and `/internal/code/sessions`. |
| `DATABASE_URL` | code-api | Neon URL. Tables live in schema `code` on the same database as core. |
| `CODE_RUNNER` | code-api | `mock` today. Anything else fails closed. |
| `INTERNAL_API_SECRET` | code-api | Same value the AI worker uses to sign act-as calls. |
| `CORE_ORIGIN` | code-api | Gateway origin the AI worker already uses. Push App tools are signed to it. |
| `CORE` | code-api binding | Optional private path to core-api when `CORE_ORIGIN` is unset. |
| `CODE` | gateway and core-api binding | Service binding to this worker (`code-api`, staging `code-api-staging`). |
| `CODE_ORIGIN` | gateway and core-api | HTTPS origin when the binding is unset. |

`CODE_RUNNER`, `APP_ENV` are vars in `wrangler.jsonc`, not secrets.

The gateway and core-api wrangler files bind `CODE`. The deploy job uploads `code-api` (staging: `code-api-staging`) before core and the gateway. Secrets come from the same GitHub environment: `DATABASE_URL`, `INTERNAL_API_SECRET`, `CODE_HMAC_SECRET`, and `vars.CORE_ORIGIN`. The deploy check fails before anything ships if any of those is missing. The same `CODE_HMAC_SECRET` is written to code-api, core-api, and the gateway.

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
- **GitHub.** `repo_full_name` and `pr_url` are columns only. Nothing mints a repo, opens a pull request, or reads `github_installations`.
- **Agent runner.** Cloudflare Sandbox, an external agent, or something else is undecided. `AgentRunner` plus the mock is the stand-in. Push App tool execution is implemented; the mock does not call it unless a runner does.
- **A2UI.** `PushCodePlan` (`code_plan`: view, copy, share, `start_code`, dismiss) and `PushCodeSession` (`code_session`: open `/code/:sessionId`) are not in the catalog. Surfaces are built in `services/ai/src/app/domain/a2ui.py`, and the gateway only draws kinds in `CARD_KINDS`. Wiring that changes the bot stream, so it is left as a TODO on `openCodeSession`. The approval response already includes `codeSession`.
- **Skill text.** pstack 0.15.51 and superpowers v6.1.1 are vendored. A newer upstream release is a new pin, not a live fetch.
- **OpenAPI.** Public routes are not in `packages/contracts` yet. `x-owner` is only `gateway`, `core`, or `ai`, and the drift test classifies a proxied response as one of those.
