import assert from "node:assert/strict";
import { test } from "node:test";

import { LIMIT_MS } from "../src/outside.ts";
import { sendMailCode } from "../src/routes/mail-code.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.mail = 200;

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`a code mail can be asked for again when Resend does this: ${fault}`, { timeout: 5000 }, async (t) => {
    const server = await faulty(fault);
    t.after(server.close);
    let sentAt = "";
    const ctx = ctxWith({ RESEND_API_KEY: "k" }, {
      fetch: server.fetch,
      query: async (text, values) => {
        if (text.startsWith("INSERT INTO contact_email_codes")) {sentAt = String(values?.[5]);}
        if (text.startsWith("UPDATE contact_email_codes SET sent_at")) {sentAt = String(values?.[1]);}
        return { rows: text.startsWith("SELECT sent_at FROM contact_email_codes") && sentAt ? [{ sent_at: sentAt }] : [], rowCount: 0 };
      },
    });
    const send = () => sendMailCode(ctx, "CONTACT", "a@test.invalid", "s");
    await assert.rejects(send, { status: 502, code: "PROVIDER_ERROR" });
    await assert.rejects(send, { status: 502, code: "PROVIDER_ERROR" });
  });
}
