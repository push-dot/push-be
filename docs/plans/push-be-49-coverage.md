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
