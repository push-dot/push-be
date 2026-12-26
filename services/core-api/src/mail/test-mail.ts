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

// No real number starts with +82100000.
export const isMadeUpPhone = (phone: string): boolean => /^\+82100000\d{4}$/.test(phone);

const CHECK_WEIGHTS = [1, 3, 7, 1, 3, 7, 1, 3, 5];
export const businessCheckDigit = (bNo: string): number => {
  const sum = CHECK_WEIGHTS.reduce((total, weight, i) => total + Number(bNo[i]) * weight, Math.floor((Number(bNo[8]) * 5) / 10));
  return (10 - (sum % 10)) % 10;
};

// No real number starts with 000, and none has a wrong check digit.
export const isMadeUpBusiness = (bNo: string): boolean => /^000\d{7}$/.test(bNo) && Number(bNo[9]) !== businessCheckDigit(bNo);

export const purgeTestMails = async (q: Query): Promise<void> => {
  await query(q, PURGE);
};

export const keepTestMail = async (q: Query, mail: { to: string; subject: string; text: string }): Promise<void> => {
  await purgeTestMails(q);
  await query(q, "INSERT INTO test_mails (id, address, subject, body) VALUES ($1,$2,$3,$4)",
    [crypto.randomUUID(), mail.to.trim().toLowerCase(), mail.subject, mail.text]);
};
