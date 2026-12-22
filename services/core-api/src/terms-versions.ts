// The one list of terms versions. termsValid, TERMS_REQUIRED, sign-ups, PUT me/consents/terms and GET /legal all read it.
// Dates are Korean dates: a version starts at 00:00 KST. 1.4 is published on TERMS_1_4_PUBLISHED_ON (YYYY-MM-DD,
// unset means not published) and takes effect 30 days later.
import type { CoreEnv } from "./types.ts";

type Release = { version: string; publishedOn: string; effectiveOn: string };

/** What a request that names no version agreed to: the client did not say it showed anything newer. */
export const TERMS_VERSION = "1.3";
/** The newest version this code knows, published or not. */
export const NEWEST_TERMS_VERSION = "1.4";
const NOTICE_DAYS = 30;
const SITE = "https://push.devcyjoon.tech";

// Published long before any agreement: these dates only have to be in the past.
// 1.2 is the 1.3 text an app build once labelled wrongly, so it lasts exactly as long as 1.1.
const FIXED: ReadonlyArray<Release> = [
  { version: "1.1", publishedOn: "2026-01-01", effectiveOn: "2026-01-01" },
  { version: "1.2", publishedOn: "2026-01-01", effectiveOn: "2026-01-01" },
  { version: "1.3", publishedOn: "2026-01-01", effectiveOn: "2027-01-20" },
];

const startOf = (day: string): number => Date.parse(`${day}T00:00:00+09:00`);
const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const releases = (env: CoreEnv): ReadonlyArray<Release> => {
  const day = (env.TERMS_1_4_PUBLISHED_ON ?? "").trim();
  // A value that is not a date counts as unset: 1.3 stays the current text, and GET /legal shows it.
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(startOf(day))) {return FIXED;}
  return [...FIXED, { version: NEWEST_TERMS_VERSION, publishedOn: day, effectiveOn: addDays(day, NOTICE_DAYS) }];
};

/** Below zero when a is older than b. Compared as numbers, so 1.10 is newer than 1.9. */
export const compareVersions = (a: string, b: string): number => {
  const [left, right] = [a, b].map((version) => version.split(".").map(Number));
  return left[0] - right[0] || left[1] - right[1];
};

const isVersion = (version: string): boolean => /^\d{1,4}\.\d{1,4}$/.test(version);

const published = (env: CoreEnv, now: Date): ReadonlyArray<Release> =>
  releases(env).filter((release) => startOf(release.publishedOn) <= now.getTime());

const newestOf = (list: ReadonlyArray<Release>): Release =>
  list.reduce((newest, release) => (compareVersions(release.version, newest.version) > 0 ? release : newest));

// The oldest version that still counts. 1.2 counts as 1.1, so the first one listed for an effective day is the minimum.
const minimumVersion = (env: CoreEnv, now: Date): string => {
  const inForce = releases(env).filter((release) => startOf(release.effectiveOn) <= now.getTime());
  const { effectiveOn } = newestOf(inForce);
  return (inForce.find((release) => release.effectiveOn === effectiveOn) ?? inForce[0]).version;
};

/** Whether a stored agreement still holds. A notice alone never invalidates it, only the effective day of a newer version. */
export const termsValid = (version: string | null, env: CoreEnv, now: Date): boolean =>
  version !== null && isVersion(version) && compareVersions(version, minimumVersion(env, now)) >= 0;

/** Whether a user can agree to this version now: published, and not already replaced. */
const termsAcceptable = (version: string, env: CoreEnv, now: Date): boolean =>
  published(env, now).some((release) => release.version === version) && termsValid(version, env, now);

/** The version an agreement is stored as: what the client says it showed, else TERMS_VERSION. Null when it cannot be agreed to now. */
export const agreedTermsVersion = (sent: unknown, env: CoreEnv, now: Date): string | null => {
  const version = sent === undefined ? TERMS_VERSION : sent;
  return typeof version === "string" && termsAcceptable(version, env, now) ? version : null;
};

/** The current documents for GET /api/v1/legal. */
export const legalDocuments = (env: CoreEnv, now: Date) => {
  const list = published(env, now);
  const current = newestOf(list);
  const document = (path: string, release: Release) =>
    ({ version: release.version, effectiveOn: release.effectiveOn, url: `${SITE}/${path}/${release.version}` });
  // The paid terms did not change in 1.4.
  const paid = FIXED.at(-1) ?? FIXED[0];
  // 1.1 has no page of its own, so 1.3 names no previous version.
  const before = list.find((release) => release.version === TERMS_VERSION);
  const previous = before && before !== current && startOf(current.effectiveOn) > now.getTime() ? {
    version: before.version,
    effectiveOn: before.effectiveOn,
    termsOfServiceUrl: `${SITE}/terms/${before.version}`,
    privacyPolicyUrl: `${SITE}/privacy/${before.version}`,
  } : null;
  return {
    version: current.version,
    effectiveOn: current.effectiveOn,
    documents: {
      termsOfService: document("terms", current),
      privacyPolicy: document("privacy", current),
      privacyConsent: document("privacy-consent", current),
      marketingConsent: document("marketing-consent", current),
      paidTerms: document("paid-terms", paid),
    },
    previous,
  };
};
