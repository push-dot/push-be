import { query } from "../db.ts";
import type { Query } from "../db.ts";

type KeepEnv = { APP_ENV?: string; TEST_MAIL_KEEP?: string };

const MADE_UP = "push-test.invalid";
const PURGE = "DELETE FROM test_mails WHERE created_at < now() - interval '1 hour'";

export const keepsTestMail = (env: KeepEnv): boolean => env.TEST_MAIL_KEEP === "true";

/** A deploy with the setting anywhere but on staging answers nothing, so it cannot pass its health check. */
export const assertTestMail = (env: KeepEnv): void => {
  if (keepsTestMail(env) && env.APP_ENV !== "development") {throw new Error("TEST_MAIL_KEEP is for staging only");}
};

export const isMadeUp = (address: string): boolean => {
  const normal = address.trim().toLowerCase();
  const domain = normal.slice(normal.lastIndexOf("@") + 1);
  return normal.includes("@") && (domain === MADE_UP || domain.endsWith(`.${MADE_UP}`));
};

export const purgeTestMails = async (q: Query): Promise<void> => {
  await query(q, PURGE);
};

export const keepTestMail = async (q: Query, mail: { to: string; subject: string; text: string }): Promise<void> => {
  await purgeTestMails(q);
  await query(q, "INSERT INTO test_mails (id, address, subject, body) VALUES ($1,$2,$3,$4)",
    [crypto.randomUUID(), mail.to.trim().toLowerCase(), mail.subject, mail.text]);
};
