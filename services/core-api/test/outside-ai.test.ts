import assert from "node:assert/strict";
import { test } from "node:test";

import { scheduleChatJob } from "../src/conversations/schedule-chat-job.ts";
import { classifyWithAi } from "../src/mail-classification.ts";
import { LIMIT_MS } from "../src/outside.ts";
import { classifyEvents } from "../src/routes/event-wakeups.ts";
import { ctxWith } from "../test-support/ctx.ts";
import { faulty } from "../test-support/faulty.ts";
import type { Fault } from "../test-support/faulty.ts";

LIMIT_MS.wake = 200;
LIMIT_MS.classify = 200;

for (const fault of ["hang", "429", "503", "cut", "cut-body"] satisfies Array<Fault>) {
  test(`AI calls end when the service does this: ${fault}`, { timeout: 5000 }, async () => {
    const server = await faulty(fault);
    const ctx = ctxWith({ AI_ORIGIN: "http://ai.test" }, { fetch: server.fetch });
    try {
      await scheduleChatJob(ctx, "job");
      const mail = await classifyWithAi(ctx, [{ id: "m", sender: "s", subject: "t", snippet: "" }]);
      assert.equal(mail.size, 0);
      const event = { eventKey: "k", id: "e", service: "GMAIL" as const, eventType: "MAIL", title: "t", snippet: "", sender: "s", at: "" };
      assert.equal(await classifyEvents(ctx, "u", [event]), null);
      assert.equal(server.calls.length, 3);
    } finally {
      await server.close();
    }
  });
}
