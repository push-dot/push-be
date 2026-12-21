# push-be 49 items: coverage

Plan: Push Planner 2026-12-21 (tracks 1-7). Checked against develop 28d8bbf4.
Status: done / already-present (proof test only) / flag-off / blocked.

| Item | Status | Commit | Proof test |
|---|---|---|---|
| 6+ crash-reports (push-bot B3-1 relay) | done | acbbc228, 6a95ea77 | services/core-api/test/crash-reports-pg.test.ts, test/pii.test.ts |
| 1-1 M-32 N-86 H-18 Code key proxy + egress allowlist default on | done | 1-1 commit | services/code-api/test/egress-allowlist.test.ts, test/agent.test.ts |
| 1-3 C-12 document share expiry (revoke + uniform 404 already present) | done | a330a7fa | services/core-api/test/documents.test.ts, test/migration-0141.test.ts |
| 1-9 N-217 signup burst flag for review (never blocks) | done | c5e0683d | services/core-api/test/signup-risk.test.ts, signup-risk-pg.test.ts, migration-0142.test.ts |
| 1-4 N-105 browser: audit first (fail-closed), agent refused during handover, private-address navigations blocked (local gateway + Cloudflare worker) | done | 9079ccbc, 2c487ecb, 8ebb45ad (cherry-picked) | services/ai/tests/test_browser_gateway.py, services/browser-worker/test/session.test.ts, test/policy.test.ts |
| 1-7 O-142 READ_ONLY: core refuses every AI write route (403, 0 side effects) | done | 37cee473 | services/core-api/test/read-only-act-as.test.ts (table over all write routes + guard for unclassified routes) |
| 1-8 N-85 handover wait stored as BROWSER_HANDOVER operation; only its user finishes it; expiry fails it with no external write | done | 6b629e0f (cherry-picked) | services/ai/tests/test_browser_handover.py, test_queue_dispatcher.py |
| 1-2 K-07 Notion per-user OAuth, shared token removed, picked pages only, disconnect cleans sources and rag_nodes (flag stays off) | done (flag off) | 44e970a3, 3553ce44, 002f62fa | services/core-api/test/notion-disconnect-pg.test.ts, services/core-api/test/external-imports.test.ts, migration-0143.test.ts |
| 1-6 Y-09 approval runs once with the approved args: card binding + single use already present on the 8 card routes; now any AI write carrying an approval id must consume a real single-use card. Deviation: changed args are refused with 403 instead of re-run with the stored args (same safety, no silent substitution). | done | 6023e059 | services/core-api/test/approval-any-write.test.ts, internal-auth.test.ts |
| 1-5 N-77 READ_ONLY gate in core (see 1-7), audit row written before every write tool and refusal when it cannot be (AUDIT_UNAVAILABLE), one shared tool-policy table checked by Python and TypeScript vectors | done | 37cee473, 42bc85f8, ae987101 | services/ai/tests/test_harness_graph.py, services/ai/tests/test_tool_policy_vectors.py services/core-api/test/tool-policy.test.ts |
| Contracts first (table A routes as x-planned, Code routes, error.userMessage, refresh codes, 2-4 LOOP_GUARD card, 6-2 tz) | done | f9175556 | services/core-api/test/openapi-routes.test.ts, services/gateway/test/openapi-routes.test.ts, services/ai/tests/test_openapi_routes.py |
| 2-2 to-do reopen/stop/finish: done and canceled reopen to open, same status answers unchanged, user route POST /api/v1/me/tasks/{id}/status (ai) | done | ffff6e02, 3f63643f | services/ai/tests/test_bot_tasks_pg.py, services/ai/tests/test_task_status_route_pg.py |
| B4-3 every error code in packages/contracts/error-codes.json with Korean and English sentences (127 codes) | done | 828496db, 3f63643f | packages/contracts/test/error-codes.test.ts (CI lint-ts job) |
| B2-3 refresh failures answer REFRESH_EXPIRED, REFRESH_REVOKED or SESSION_REPLACED; revoke reason stored (migration 0144) | done | cff01cf6 | services/core-api/test/refresh-codes.test.ts, migration-0144.test.ts |
| B1-1 Retry-After + userMessage: gateway adds error.userMessage from error-codes.json to every error, Retry-After on 429 and on the new transient 503 TEMPORARILY_UNAVAILABLE (upstream throw or 502/503/504 page); core/ai 429s carry retryAfterSec | done | ddd0bcc8, 7d8624e1, e522e3e2 | services/gateway/test/error-envelope.test.ts, services/core-api/test/retry-after.test.ts, cov-ratelimit.test.ts, services/ai/tests/test_cov_api_middleware.py |
| 2-4 N-01 loop guard: 3rd identical read call is refused (already present), now audited (policy.loop_guard, REPEATED_CALL) and asks with a LOOP_GUARD choice card; retry_other starts a new try, stop ends (migration 0145) | done | 5ebfe0e0 | services/ai/tests/test_harness_graph.py, test_harness_runtime.py, services/core-api/test/bot-chat-pg.test.ts, migration-0145.test.ts |
| 2-3 F-30 a job's last retry answers with no tools (turn tool cap already present) | done | 04335daf | services/ai/tests/test_final_attempt.py, test_harness_graph.py |
| 2-1 B-08/B-06 one outcome enum: operations and AI jobs report outcome + endedAt; operation cancel 202 (stopped) or 200 (already ended), never 409 | done (Code sessions pending) | 2eed955c | services/ai/tests/test_operation_outcome.py, test_cov_svc_operation.py, services/core-api/test/job-status.test.ts |
