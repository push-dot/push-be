import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { bytesToBase64, encryptAes, masterKey } from "../src/crypto.ts";
import { handle } from "../src/handler.ts";
import { retryRevocations, revokeGoogle } from "../src/oauth-revocations.ts";
import { fakeGoogle } from "../test-support/fake-google.ts";
import { USER, recorder } from "../test-support/recorder.ts";

const NOW = new Date("2026-12-22T00:00:00Z");
const MASTER = "disconnect-master-key";
const CALENDAR = "https://www.googleapis.com/auth/calendar.events.owned";

const sealedFor = async (text: string) => {
  const sealed = await encryptAes(await masterKey(MASTER), text, USER, "google");
  return { ct: bytesToBase64(sealed.ciphertext), nonce: bytesToBase64(sealed.nonce) };
};

const integrationRow = async (opts: { refresh?: boolean; expiresIn?: string | null } = {}) => {
  const access = await sealedFor("access-token");
  const refresh = opts.refresh === false ? null : await sealedFor("refresh-token");
  return {
    user_id: USER,
    access_ciphertext: access.ct,
    access_nonce: access.nonce,
    refresh_ciphertext: refresh?.ct ?? null,
    refresh_nonce: refresh?.nonce ?? null,
    token_expires_at: opts.expiresIn === undefined ? null : opts.expiresIn,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    scopes: [CALENDAR],
    calendar_sync_token: "sync-1",
  };
};

const throwingFetch: typeof fetch = async () => { throw new Error("network down"); };

const disconnect = async (opts: {
  row: Awaited<ReturnType<typeof integrationRow>> | null;
  env?: Record<string, string>;
  fetch?: typeof fetch;
}) => {
  const google = fakeGoogle(undefined, { revokeStatus: 200 });
  const { calls, query } = recorder((sql) => (sql.includes("FROM google_integrations") && opts.row ? [opts.row] : null));
  const res = await handle(new Request("https://core.example/api/v1/integrations/google", {
    method: "DELETE",
    headers: { authorization: "Bearer t" },
  }), {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: MASTER,
    ...opts.env,
  }, { query, now: () => NOW, fetch: opts.fetch ?? google.fetch });
  return { res, calls, google };
};

test("disconnect sends the refresh token in the form body, even when the access token expired", async () => {
  const row = await integrationRow({ expiresIn: "2020-01-01T00:00:00Z" });
  const { res, calls, google } = await disconnect({ row });
  assert.equal(res.status, 204);
  const revoke = google.requests.find((r) => r.url.includes("/revoke"));
  assert.ok(revoke);
  assert.equal(new URL(revoke.url).search, "");
  assert.equal(new URLSearchParams(revoke.body).get("token"), "refresh-token");
  const queued = calls.find((c) => c.sql.includes("INSERT INTO oauth_revocations"));
  assert.ok(queued);
  assert.equal(queued.params[2], row.refresh_ciphertext);
  assert.equal(queued.params[3], row.refresh_nonce);
  assert.ok(calls.some((c) => c.sql.includes("DELETE FROM google_calendar_channels")));
  assert.ok(calls.some((c) => c.sql.includes("DELETE FROM calendar_changes")));
  assert.ok(calls.some((c) => c.sql.startsWith("WITH m AS (DELETE FROM google_messages")));
  assert.ok(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"));
});

test("disconnect falls back to the access token when there is no refresh token", async () => {
  const row = await integrationRow({ refresh: false });
  const { res, calls, google } = await disconnect({ row });
  assert.equal(res.status, 204);
  const revoke = google.requests.find((r) => r.url.includes("/revoke"));
  assert.ok(revoke);
  assert.equal(new URLSearchParams(revoke.body).get("token"), "access-token");
  const queued = calls.find((c) => c.sql.includes("INSERT INTO oauth_revocations"));
  assert.ok(queued);
  assert.equal(queued.params[2], row.access_ciphertext);
  assert.equal(queued.params[3], row.access_nonce);
  assert.ok(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"));
});

test("a Google 500 keeps the queue row and still deletes the synced data", async () => {
  const row = await integrationRow();
  const google = fakeGoogle(undefined, { revokeStatus: 500 });
  const { res, calls } = await disconnect({ row, fetch: google.fetch });
  assert.equal(res.status, 204);
  assert.ok(calls.some((c) => c.sql.includes("INSERT INTO oauth_revocations")));
  assert.ok(calls.some((c) => c.sql.startsWith("WITH m AS (DELETE FROM google_messages")));
  assert.ok(calls.some((c) => c.sql.includes("DELETE FROM google_calendar_channels")));
  assert.equal(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"), false);
});

test("a thrown revoke fetch keeps the queue row and still answers 204", async () => {
  const row = await integrationRow();
  const { res, calls } = await disconnect({ row, fetch: throwingFetch });
  assert.equal(res.status, 204);
  assert.ok(calls.some((c) => c.sql.includes("INSERT INTO oauth_revocations")));
  assert.equal(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"), false);
});

test("without the encryption key the data is still deleted and the queue row is kept", async () => {
  const row = await integrationRow();
  const google = fakeGoogle();
  const { res, calls } = await disconnect({ row, env: { TOKEN_ENCRYPTION_KEY: "" }, fetch: google.fetch });
  assert.equal(res.status, 204);
  assert.equal(google.requests.filter((r) => r.url.includes("/revoke")).length, 0);
  assert.ok(calls.some((c) => c.sql.includes("INSERT INTO oauth_revocations")));
  assert.ok(calls.some((c) => c.sql.startsWith("WITH m AS (DELETE FROM google_messages")));
});

test("disconnect without a connection answers 204 without queueing", async () => {
  const { res, calls } = await disconnect({ row: null });
  assert.equal(res.status, 204);
  assert.equal(calls.some((c) => c.sql.includes("INSERT INTO oauth_revocations")), false);
});

const queuedRow = async (attempts = 0) => {
  const sealed = await sealedFor("refresh-token");
  return {
    id: "00000000-0000-4000-8000-0000000000d1",
    user_id: USER,
    provider: "google",
    token_ciphertext: sealed.ct,
    token_nonce: sealed.nonce,
    attempts,
  };
};

const retry = async (opts: {
  row: Awaited<ReturnType<typeof queuedRow>>;
  connected?: boolean;
  driveConnected?: boolean;
  google?: ReturnType<typeof fakeGoogle>;
  now?: Date;
}) => {
  const google = opts.google ?? fakeGoogle();
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM oauth_revocations")) {return [opts.row];}
    if (sql.includes("FROM google_integrations")) {return opts.connected ? [{ connected: 1 }] : null;}
    if (sql.includes("FROM google_drive_connections")) {return opts.driveConnected ? [{ connected: 1 }] : null;}
    return null;
  });
  await retryRevocations(
    { query, fetch: google.fetch },
    { APP_ENV: "production", TOKEN_ENCRYPTION_KEY: MASTER },
    opts.now ?? NOW,
  );
  return { calls, google };
};

test("a later retry revokes the queued token and removes the row", async () => {
  const { calls, google } = await retry({ row: await queuedRow() });
  const revoke = google.requests.find((r) => r.url.includes("/revoke"));
  assert.ok(revoke);
  assert.equal(new URLSearchParams(revoke.body).get("token"), "refresh-token");
  assert.ok(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"));
});

test("a 400 invalid_token answer counts as revoked", async () => {
  const google = fakeGoogle(undefined, { revokeStatus: 400, revokeBody: { error: "invalid_token" } });
  const { calls } = await retry({ row: await queuedRow(), google });
  assert.ok(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"));
});

test("a failed retry keeps the row with one more attempt", async () => {
  const google = fakeGoogle(undefined, { revokeStatus: 500 });
  const { calls } = await retry({ row: await queuedRow(3), google });
  const update = calls.find((c) => c.sql.includes("UPDATE oauth_revocations SET attempts"));
  assert.ok(update);
  assert.deepEqual(update.params.slice(0, 2), ["00000000-0000-4000-8000-0000000000d1", 4]);
  assert.equal(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"), false);
});

test("a retry waits while Calendar is connected, without spending an attempt", async () => {
  const { calls, google } = await retry({ row: await queuedRow(), connected: true });
  assert.equal(google.requests.filter((r) => r.url.includes("/revoke")).length, 0);
  assert.equal(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"), false);
  const wait = calls.find((c) => c.sql === "UPDATE oauth_revocations SET next_attempt_at = $2 WHERE id = $1");
  assert.ok(wait);
  assert.deepEqual(wait.params, ["00000000-0000-4000-8000-0000000000d1", "2026-12-22T01:00:00Z"]);
});

test("a retry waits while only Drive is connected", async () => {
  const { calls, google } = await retry({ row: await queuedRow(2), driveConnected: true });
  assert.equal(google.requests.filter((r) => r.url.includes("/revoke")).length, 0);
  assert.equal(calls.some((c) => c.sql.includes("UPDATE oauth_revocations SET attempts")), false);
  assert.ok(calls.some((c) => c.sql === "UPDATE oauth_revocations SET next_attempt_at = $2 WHERE id = $1"));
});

test("googleComplete leaves queued revocations waiting for the last disconnect", async () => {
  const { googleComplete } = await import("../src/routes/google-account.ts");
  const { seal } = await import("../src/token-seal.ts");
  const { ctxFor } = await import("../test-support/recorder.ts");
  const { createHash } = await import("node:crypto");
  const verifier = "verifier";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const key = await masterKey(MASTER);
  const sealed = await seal(key, JSON.stringify({ accessToken: "a", refreshToken: "r", scope: CALENDAR, expiresIn: 3600 }), USER, "google");
  const payload = { ciphertext: sealed.ct, nonce: sealed.nonce };
  const { calls, query } = recorder((sql) => {
    if (sql.includes("FROM integration_codes")) {
      return [{
        code: "code",
        user_id: USER,
        code_challenge: challenge,
        payload,
        expires_at: "2099-01-01T00:00:00Z",
        used_at: null,
      }];
    }
    if (sql.includes("UPDATE integration_codes SET used_at")) {return [{}];}
    return null;
  });
  const ctx = ctxFor({ query }, {
    APP_ENV: "production",
    GOOGLE_CLIENT_ID: "c",
    GOOGLE_CLIENT_SECRET: "s",
    TOKEN_ENCRYPTION_KEY: MASTER,
  }, NOW);
  ctx.request = new Request("https://core.example/api/v1/integrations/google/complete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ integrationCode: "code", codeVerifier: verifier }),
  });
  ctx.url = new URL(ctx.request.url);
  const res = await googleComplete(ctx);
  assert.equal(res.status, 200);
  assert.equal(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE user_id = $1 AND provider = 'google'"), false);
});

test("each ended Google revoke writes one line without the token", async () => {
  const info = mock.method(console, "info", () => {});
  try {
    for (const google of [
      fakeGoogle(undefined, { revokeStatus: 200 }),
      fakeGoogle(undefined, { revokeStatus: 400, revokeBody: { error: "invalid_token" } }),
    ]) {
      assert.equal(await revokeGoogle(google.fetch, "secret-token"), true);
    }
  } finally {
    info.mock.restore();
  }
  assert.deepEqual(info.mock.calls.map((call) => call.arguments), ["revoked", "already_gone"].map((answer) =>
    [JSON.stringify({ event: "revoke_ended", provider: "google", answer })]));
});

test("an unreadable Calendar token is not sent to Google and the data is still deleted", async () => {
  const row = { ...await integrationRow(), access_ciphertext: "AA==", access_nonce: "AA==", refresh_ciphertext: "AA==", refresh_nonce: "AA==" };
  const { res, calls, google } = await disconnect({ row });
  assert.equal(res.status, 204);
  assert.equal(google.requests.length, 0);
  assert.ok(calls.some((c) => c.sql.startsWith("WITH m AS (DELETE FROM google_messages")));
  assert.equal(calls.some((c) => c.sql === "DELETE FROM oauth_revocations WHERE id = $1"), false);
});
