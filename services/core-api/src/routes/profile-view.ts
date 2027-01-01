import { hiddenNow } from "../blocks.ts";
import { one, query } from '../db.ts';
import { FREE_MAIL } from "../free-mail.ts";
import { asBool, fieldError, jsonList } from "../http.ts";
import { ts } from "../page.ts";
import type { Ctx } from "../types.ts";
import { VERIFIED_COMPANY_NAME, liveVerificationJoin } from "./company-verification.ts";
import { textOf, dateOf, imageUrl, NOT_DELETING, senderActs } from "./recruiting-shared.ts";

export type Row = NonNullable<Awaited<ReturnType<typeof one>>>;

export const CAREER_STATUS = new Set(["satisfied", "seeking", "feedback"]);

const PROFILE_COLS = `p.user_id, u.display_name, p.avatar_key, p.headline, p.job_category, p.tenure_years, p.career_status,
  p.open_to_offers, p.intro, p.careers, p.skills, p.resume_source_id, p.updated_at`;

interface ProfileDto {
  userId: string;
  displayName: string;
  avatarUrl: ReturnType<typeof imageUrl>;
  headline: string;
  jobCategory: string | null;
  tenureYears: number | null;
  careerStatus: string | null;
  openToOffers: boolean;
  intro: string;
  careers: Array<unknown>;
  skills: Array<string>;
  followerCount: number;
  followingCount: number;
  postCount: number;
  resumeSourceId: string | null;
  contact: string | null;
  verifiedCompany: { name: string } | null;
  updatedAt: ReturnType<typeof ts>;
}

export function profileDto(row: Row, viewerId: string, viewer: ViewerCompany): ProfileDto {
  const visibility = String(row.career_status_visibility ?? "everyone");
  const following = asBool(row.following);
  const self = String(row.user_id) === viewerId;
  const showStatus = !sameCompanyHidden(row, viewerId, viewer) && (self || visibility === "everyone" || (visibility === "followers" && following));
  return {
    userId: String(row.user_id),
    displayName: String(row.display_name ?? ""),
    avatarUrl: imageUrl(row.avatar_key),
    headline: String(row.headline ?? ""),
    jobCategory: row.job_category === null || row.job_category === undefined ? null : String(row.job_category),
    tenureYears: row.tenure_years === null || row.tenure_years === undefined ? null : Number(row.tenure_years),
    careerStatus: showStatus && row.career_status !== null && row.career_status !== undefined ? String(row.career_status) : null,
    openToOffers: asBool(row.open_to_offers),
    intro: String(row.intro ?? ""),
    careers: jsonList(row.careers),
    skills: jsonList(row.skills).map(String),
    followerCount: Number(row.follower_count ?? 0),
    followingCount: Number(row.following_count ?? 0),
    postCount: Number(row.post_count ?? 0),
    resumeSourceId: row.resume_source_id === null || row.resume_source_id === undefined ? null : String(row.resume_source_id),
    contact: visibleContact(row, self, following),
    verifiedCompany: row.verified_company_name === null || row.verified_company_name === undefined ? null : { name: String(row.verified_company_name) },
    updatedAt: ts(row.updated_at),
  };
}

// Who was blocked is named, so that the block can be taken back. Nothing else of them is sent.
export const nameOnly = (dto: ProfileDto): ProfileDto => ({
  userId: dto.userId, displayName: dto.displayName, avatarUrl: dto.avatarUrl, headline: "", jobCategory: null,
  tenureYears: null, careerStatus: null, openToOffers: false, intro: "", careers: [], skills: [], followerCount: 0,
  followingCount: 0, postCount: 0, resumeSourceId: null, contact: null, verifiedCompany: null, updatedAt: ts(new Date(0)),
});

function visibleContact(row: Row, self: boolean, following: boolean): string | null {
  const value = row.contact === null || row.contact === undefined ? "" : String(row.contact);
  const visibility = String(row.contact_visibility ?? "accepted");
  const shown = self
    || visibility === "everyone"
    || (visibility === "followers" && following)
    || (visibility === "accepted" && asBool(row.offer_accepted));
  return shown ? value : null;
}

const normalizedCompany = (expr: string): string =>
  `regexp_replace(regexp_replace(lower(COALESCE(${expr}, '')), '주식회사|\\(주\\)|㈜|\\y(inc|corp|co|ltd|llc)\\y', '', 'g'), '[^0-9a-z가-힣]', '', 'g')`;

const SAME_COMPANY_AS_VIEWER = `EXISTS (
      SELECT 1 FROM company_members vm JOIN companies vc ON vc.id = vm.company_id
      WHERE vm.user_id = $1 AND (
        EXISTS (SELECT 1 FROM company_members cm WHERE cm.user_id = p.user_id AND cm.company_id = vm.company_id)
        OR (${normalizedCompany("vc.name")} <> '' AND EXISTS (
          SELECT 1 FROM jsonb_path_query(p.careers, 'lax $[*]') career
          WHERE career ->> 'endedOn' IS NULL AND ${normalizedCompany("career ->> 'company'")} = ${normalizedCompany("vc.name")}))
      ))`;

// The owner's company domain: a live company verification, else the login email domain.
const OWNER_DOMAIN = "COALESCE(pcv.email_domain, split_part(lower(COALESCE(u.email, '')), '@', 2))";

export const HIDDEN_FROM_VIEWER_COMPANY = `COALESCE(s.hide_from_current_company, false) AND (
        ($2 <> '' AND $3 = false AND ${OWNER_DOMAIN} = $2)
        OR ${SAME_COMPANY_AS_VIEWER}
      )`;

export function profileSelect(extra: string): string {
  return `SELECT ${PROFILE_COLS},
    COALESCE(s.career_status_visibility, 'everyone') AS career_status_visibility,
    COALESCE(s.profile_public, true) AS profile_public,
    COALESCE(s.hide_from_current_company, false) AS hide_from_current_company,
    ${OWNER_DOMAIN} AS email_domain,
    ${VERIFIED_COMPANY_NAME} AS verified_company_name,
    ${SAME_COMPANY_AS_VIEWER} AS same_company_as_viewer,
    EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.followee_id = p.user_id) AS following,
    (SELECT count(*)::int FROM follows f WHERE f.followee_id = p.user_id) AS follower_count,
    (SELECT count(*)::int FROM follows f WHERE f.follower_id = p.user_id) AS following_count,
    (SELECT count(*)::int FROM posts po WHERE po.user_id = p.user_id AND (po.user_id = $1 OR NOT ${hiddenNow("po")})) AS post_count,
    COALESCE(s.contact_visibility, 'accepted') AS contact_visibility,
    to_jsonb(p) ->> 'contact' AS contact,
    EXISTS (SELECT 1 FROM offers o WHERE o.status = 'ACCEPTED' AND ((o.sender_id = $1 AND o.profile_user_id = p.user_id AND ${senderActs("o")}) OR (o.profile_user_id = $1 AND o.sender_id = p.user_id))) AS offer_accepted
    ${extra}
    FROM profiles p
    JOIN users u ON u.id = p.user_id AND ${NOT_DELETING}
    LEFT JOIN user_settings s ON s.user_id = p.user_id
    ${liveVerificationJoin("p.user_id")}`;
}

type ViewerCompany = { domain: string; freeMail: boolean };

// As OWNER_DOMAIN: a personal viewer's live company verification, else the login email domain. An employer has no verification.
export const viewerCompanyOf = async (ctx: Ctx): Promise<ViewerCompany> => {
  const [verified, me] = await Promise.all([
    ctx.user.accountType === "EMPLOYER" ? null
      : one(ctx.deps.query, "SELECT email_domain FROM personal_company_verifications WHERE user_id = $1 AND expires_at > $2", [ctx.user.id, ctx.now.toISOString()]),
    one(ctx.deps.query, "SELECT email FROM users WHERE id = $1", [ctx.user.id]),
  ]);
  if (verified?.email_domain) {
    const domain = String(verified.email_domain);
    return { domain, freeMail: FREE_MAIL.has(domain) };
  }
  const email = me?.email === null || me?.email === undefined ? "" : String(me.email);
  const domain = email.includes("@") ? email.split("@")[1].toLowerCase() : "";
  return { domain, freeMail: FREE_MAIL.has(domain) };
};

const sameCompanyHidden = (row: Row, viewerId: string, viewer: ViewerCompany): boolean => {
  if (String(row.user_id) === viewerId) {return false;}
  if (!asBool(row.hide_from_current_company) && !asBool(row.hide_career_from_viewer)) {return false;}
  if (asBool(row.hide_career_from_viewer) || asBool(row.same_company_as_viewer)) {return true;}
  if (!viewer.domain || viewer.freeMail) {return false;}
  return String(row.email_domain ?? "") === viewer.domain;
};

export async function loadProfile(ctx: Ctx, userId: string): Promise<Row | null> {
  return one(ctx.deps.query,
    profileSelect(`, EXISTS (SELECT 1 FROM offers o WHERE o.sender_id = $1 AND o.profile_user_id = p.user_id AND ${senderActs("o")}) AS offered`)
      + " WHERE p.user_id = $2",
    [ctx.user.id, userId]);
}

export async function ensureProfile(ctx: Ctx): Promise<void> {
  await query(ctx.deps.query,
    "INSERT INTO profiles (user_id, created_at, updated_at) VALUES ($1,$2,$2) ON CONFLICT (user_id) DO NOTHING",
    [ctx.user.id, ctx.now.toISOString()]);
}

export const isRow = (value: unknown): value is Row => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function careersOf(value: unknown): Array<unknown> {
  if (!Array.isArray(value)) {throw fieldError("careers", "must be an array");}
  if (value.length > 30) {throw fieldError("careers", "too many items");}
  return value.map((item: unknown) => {
    if (!isRow(item)) {throw fieldError("careers", "invalid career");}
    const row = item;
    return {
      company: textOf(row.company, "careers", 1, 200),
      role: textOf(row.role, "careers", 1, 200),
      startedOn: dateOf(row.startedOn, "startedOn"),
      endedOn: dateOf(row.endedOn ?? null, "endedOn"),
      description: textOf(row.description ?? "", "careers", 0, 500),
    };
  });
}
