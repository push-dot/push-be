// Whether terms 1.4 apply to a user. core-api (terms-versions.ts) and code-api both read this file, so it imports nothing.
// The AI service has the same rule in app/harness/personal/terms.py; db/tests/terms-1-4-cases.json holds both to it.

export type TermsEnv = { APP_ENV?: string; TERMS_1_4_PUBLISHED_ON?: string; TERMS_1_5_PUBLISHED_ON?: string };

export const TERMS_1_4 = "1.4";
export const TERMS_1_5 = "1.5";
const NOTICE_DAYS = 30;

/** Dates are Korean dates: a day starts at 00:00 KST. */
export const startOf = (day: string): number => Date.parse(`${day}T00:00:00+09:00`);
const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Below zero when a is older than b. Compared as numbers, so 1.10 is newer than 1.9. */
export const compareVersions = (a: string, b: string): number => {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  return left[0] - right[0] || left[1] - right[1];
};

export const isVersion = (version: string): boolean => /^\d{1,4}\.\d{1,4}$/.test(version);

const isDay = (day: string): boolean => {
  const time = Date.parse(`${day}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(time) && new Date(time).toISOString().startsWith(day);
};

const publicationOf = (value: string | undefined): { publishedOn: string; effectiveOn: string } | null => {
  const day = (value ?? "").trim();
  return isDay(day) ? { publishedOn: day, effectiveOn: addDays(day, NOTICE_DAYS) } : null;
};

/** The days of 1.4, or null when TERMS_1_4_PUBLISHED_ON is unset or not a date. */
export const publication14 = (env: TermsEnv): { publishedOn: string; effectiveOn: string } | null => publicationOf(env.TERMS_1_4_PUBLISHED_ON);
/** The same for 1.5 and TERMS_1_5_PUBLISHED_ON. */
export const publication15 = (env: TermsEnv): { publishedOn: string; effectiveOn: string } | null => publicationOf(env.TERMS_1_5_PUBLISHED_ON);

/**
 * True when 1.5 is published and the user agreed to it, or its effective day has started. 1.5 is the first version that
 * names the country and the time zone of a person: without it neither is kept.
 */
export const terms15Apply = (termsVersion: string | null, env: TermsEnv, now: Date): boolean => {
  const publication = publication15(env);
  if (!publication || now.getTime() < startOf(publication.publishedOn)) {return false;}
  if (termsVersion !== null && isVersion(termsVersion) && compareVersions(termsVersion, TERMS_1_5) >= 0) {return true;}
  return now.getTime() >= startOf(publication.effectiveOn);
};

/**
 * True when the user agreed to 1.4 or newer, or its effective day has started. With no date set it is true in development.
 * `termsVersion` is the stored agreement (user_consents.terms_version with age14_at set), null when there is none.
 */
export const terms14Apply = (termsVersion: string | null, env: TermsEnv, now: Date): boolean => {
  if (termsVersion !== null && isVersion(termsVersion) && compareVersions(termsVersion, TERMS_1_4) >= 0) {return true;}
  const publication = publication14(env);
  if (!publication) {return (env.APP_ENV || "production") === "development";}
  return now.getTime() >= startOf(publication.effectiveOn);
};

type TermsQuery = (text: string, params: Array<unknown>) => Promise<Array<{ terms_version?: unknown }>>;

/** The stored agreement terms14Apply takes. */
export const agreedTerms = async (query: TermsQuery, userId: string): Promise<string | null> => {
  const rows = await query("SELECT terms_version FROM user_consents WHERE user_id = $1 AND age14_at IS NOT NULL", [userId]);
  const version = rows[0]?.terms_version;
  return typeof version === "string" ? version : null;
};
