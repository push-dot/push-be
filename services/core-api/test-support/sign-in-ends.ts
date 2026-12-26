// The ways core ends a person's sign-ins, each through its real route. The gateway tests use them too.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";

import { sha256Hex } from "../src/http.ts";
import { NEWEST_TERMS_VERSION } from "../src/terms-versions.ts";
import type { LiveApi } from "./live-api.ts";

/** A person who has agreed to the terms. */
export const agreedPerson = async (api: LiveApi, employer = false): Promise<string> => {
  const id = randomUUID();
  await api.run("INSERT INTO users (id, provider, provider_subject, display_name, is_employer) VALUES ($1::uuid, 'test', $1::uuid::text, '사람', $2)", [id, employer]);
  await api.run("INSERT INTO user_consents (user_id, terms_version, age14_at, service_terms_at, privacy_at) VALUES ($1,$2,now(),now(),now())", [id, NEWEST_TERMS_VERSION]);
  return id;
};

type Device = Awaited<ReturnType<LiveApi["session"]>>;
type Ending = (api: LiveApi, userId: string, device: Device) => Promise<number>;

const logout: Ending = async (api, _userId, { access, refresh }) =>
  (await api.call("POST", "/auth/logout", { token: access, body: { refreshToken: refresh } })).status;

const passwordReset: Ending = async (api, userId) => {
  const token = randomUUID();
  await api.run("INSERT INTO email_tokens (id, user_id, kind, token_hash, expires_at) VALUES ($1,$2,'RESET',$3, now() + interval '1 hour')",
    [randomUUID(), userId, await sha256Hex(token)]);
  return (await api.call("POST", "/auth/email/password-reset/confirm", { body: { token, password: "[REDACTED-SECRET-59cf1ff7]" } })).status;
};

const accountDeletion: Ending = async (api, _userId, { access }) => (await api.call("DELETE", "/me", { token: access })).status;

// Another account proves the number of this phone-only one and moves it over, which deletes this one.
const accountMerge: Ending = async (api, userId) => {
  const phone = `+8210${String(randomInt(100_000_000)).padStart(8, "0")}`;
  await api.run("UPDATE users SET phone = $2, provider = 'phone', provider_subject = $2 WHERE id = $1", [userId, phone]);
  await api.run("INSERT INTO user_identities (user_id, provider, provider_subject) VALUES ($1, 'phone', $2)", [userId, phone]);
  const other = (await api.session(await agreedPerson(api))).access;
  const codes: Array<string> = [];
  const sent = await api.call("POST", "/auth/phone/send", { token: other, body: { phone }, deps: { sms: { send: async (_to, code) => { codes.push(code); } } } });
  assert.ok(sent.status < 300, `code not sent: ${sent.status} ${sent.code}`);
  return (await api.call("POST", "/me/contact/phone", { token: other, body: { phone, code: codes[0], moveDocuments: true } })).status;
};

export const SIGN_IN_ENDS: ReadonlyArray<readonly [string, Ending]> = [
  ["a logout", logout],
  ["a password reset", passwordReset],
  ["the deletion of the account", accountDeletion],
  ["a merge into another account", accountMerge],
];
