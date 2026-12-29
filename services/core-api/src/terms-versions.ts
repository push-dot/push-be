// The one list of terms versions. termsValid, TERMS_REQUIRED, sign-ups, PUT me/consents/terms and GET /legal all read it.
// Dates are Korean dates: a version starts at 00:00 KST. 1.4 is published on TERMS_1_4_PUBLISHED_ON (YYYY-MM-DD,
// unset means not published) and takes effect 30 days later.
import { TERMS_1_4, TERMS_1_5, compareVersions, isVersion, publication14, publication15, startOf } from "../../code-api/src/terms.ts";
import type { Lang } from "./reply-lang.ts";
import type { CoreEnv } from "./types.ts";

export { compareVersions, terms14Apply } from "../../code-api/src/terms.ts";

type Release = { version: string; publishedOn: string; effectiveOn: string };

/** What a request that names no version agreed to: the client did not say it showed anything newer. */
export const TERMS_VERSION = "1.3";
/** The version a row without the consent column counts as. */
export const NEWEST_TERMS_VERSION = TERMS_1_4;
const SITE = "https://push.devcyjoon.tech";

// Published long before any agreement: these dates only have to be in the past.
// 1.2 is the 1.3 text an app build once labelled wrongly, so it lasts exactly as long as 1.1.
const FIXED: ReadonlyArray<Release> = [
  { version: "1.1", publishedOn: "2026-01-01", effectiveOn: "2026-01-01" },
  { version: "1.2", publishedOn: "2026-01-01", effectiveOn: "2026-01-01" },
  { version: "1.3", publishedOn: "2026-01-01", effectiveOn: "2027-01-20" },
];

const releases = (env: CoreEnv): ReadonlyArray<Release> => {
  // A value that is not a date counts as unset: 1.3 stays the current text, and GET /legal shows it.
  const day = publication14(env);
  const next = publication15(env);
  return [...FIXED, ...(day ? [{ version: TERMS_1_4, ...day }] : []), ...(next ? [{ version: TERMS_1_5, ...next }] : [])];
};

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

const pageUrl = (env: CoreEnv, path: string, version: string, lang: Lang): string =>
  `${(env.LEGAL_SITE || SITE).replace(/\/+$/, "")}/${path}/${version}${lang === "en" ? "?lang=en" : ""}`;

/** The current documents for GET /api/v1/legal. */
export const legalDocuments = (env: CoreEnv, now: Date, lang: Lang) => {
  const list = published(env, now);
  const current = newestOf(list);
  const document = (path: string, release: Release) =>
    ({ version: release.version, effectiveOn: release.effectiveOn, url: pageUrl(env, path, release.version, lang) });
  // The paid terms did not change in 1.4.
  const paid = FIXED.at(-1) ?? FIXED[0];
  // The newest published version that is 1.3 or newer, is not the current one, and takes effect before it.
  // Today's day does not matter. 1.1 has no page of its own, so when none of those exists, 1.3 names no previous version.
  const earlier = list.filter((release) => release !== current && compareVersions(release.version, TERMS_VERSION) >= 0 && startOf(release.effectiveOn) < startOf(current.effectiveOn));
  const before = earlier.length > 0 ? newestOf(earlier) : list.find((release) => release.version === TERMS_VERSION);
  const previous = before && before !== current && startOf(current.effectiveOn) > now.getTime() ? {
    version: before.version,
    effectiveOn: before.effectiveOn,
    termsOfServiceUrl: pageUrl(env, "terms", before.version, lang),
    privacyPolicyUrl: pageUrl(env, "privacy", before.version, lang),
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
