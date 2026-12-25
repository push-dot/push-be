import type { Query } from "../db.ts";
import { HttpError } from "../http.ts";
import { outside } from "../outside.ts";
import { isMadeUp, keepTestMail, keepsTestMail } from "./test-mail.ts";

export type Mail = {
  to: string;
  subject: string;
  text: string;
  html: string;
  idempotencyKey?: string;
};

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

type MailEnv = {
  EMAIL?: {
    send(message: { to: string; from: string; subject: string; text: string; html: string }): Promise<void | object>;
  };
  APP_ENV?: string;
  MAIL_FROM?: string;
  RESEND_API_KEY?: string;
  TEST_MAIL_KEEP?: string;
};

export const createMailer = (env: MailEnv, deps: { query: Query; fetch?: typeof fetch }): Mailer => ({
  send: async (mail) => {
    if (keepsTestMail(env) && isMadeUp(mail.to)) {
      await keepTestMail(deps.query, mail);
      return;
    }
    const key = (env.RESEND_API_KEY ?? "").trim();
    if (key) {
      const res = await outside(deps.fetch ?? fetch, "mail")("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "Idempotency-Key": mail.idempotencyKey ?? crypto.randomUUID(),
        },
        body: JSON.stringify({
          from: env.MAIL_FROM ?? "",
          to: mail.to,
          subject: mail.subject,
          html: mail.html,
          text: mail.text,
        }),
      });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        const name = body && typeof body === "object" && "name" in body && typeof body.name === "string" ? body.name : "unknown";
        // Only Resend's error name: its message can echo the recipient address.
        console.info(`[mail] resend status ${res.status} ${name}`);
        throw new HttpError(502, "PROVIDER_ERROR", "resend failed");
      }
      return;
    }
    if (env.EMAIL?.send) {
      await env.EMAIL.send({
        to: mail.to,
        from: env.MAIL_FROM ?? "",
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
      return;
    }
    const from = env.MAIL_FROM || "noreply@push.local";
    // The body carries live verify/reset/invite tokens and the recipient is personal data; only a development worker may print them.
    const dev = env.APP_ENV === "development";
    console.info(`[mail] ${from} -> ${dev ? `${mail.to} ${mail.subject} ${mail.text}` : "(not sent: no mail provider)"}`);
  },
});
