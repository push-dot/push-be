import type { Route, Schema } from "./shared.ts";
import {
  get, post, patch, del, ok, okPage, okList, obj, arr, str, int, bool, uuid, dateTime, date, any, nullable, ref, enumOf,
  body, pathParam, query, pageParams, noContent, binary,
} from "./shared.ts";

const jobCategory = enumOf("dev", "data", "design", "plan", "marketing", "sales", "hr", "ops");
const employmentType = enumOf("full_time", "contract", "intern", "freelance", "dispatch");
const postingStatus = enumOf("DRAFT", "OPEN", "CLOSED");
const applicationStage = enumOf("DISCOVERED", "PREPARING", "READY", "APPLIED", "SCREENING", "INTERVIEW", "OFFER", "ACCEPTED", "REJECTED", "WITHDRAWN");
const csv = (description: string): Schema => ({ type: "string", description });
const imageKey: Schema = { type: ["string", "null"], pattern: "^$|^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$", description: "Key returned by the image upload endpoint. Null or empty clears it. A key must not contain .." };
const sourceUrl: Schema = { type: ["string", "null"], format: "uri", minLength: 1, maxLength: 2000, description: "http(s) URL without credentials" };
const textList = (maxItems: number, maxLength: number): Schema => ({ type: "array", maxItems, items: { type: "string", minLength: 1, maxLength } });
const careerYears: Schema = { type: "integer", minimum: 0, maximum: 80 };
const facetItem = obj({ id: str, count: int });

const filterParams = (withLocation: boolean): Array<Schema> => [
  query("q", { type: "string", maxLength: 200 }, "Matches title or company (Hangul choseong/jamo aware)"),
  query("category", csv("Comma-separated job categories: dev, data, design, plan, marketing, sales, hr, ops")),
  query("skills", csv("Comma-separated skill names (each at most 40 characters); matches any")),
  query("careerYears", csv("Comma-separated career buckets: 0, 1-3, 4-6, 7-9, 10+")),
  ...(withLocation ? [query("location", csv("Comma-separated locations (each at most 80 characters); a region also matches its sub-areas (\"서울\" matches \"서울 강남구\")"))] : []),
  query("employmentType", csv("Comma-separated employment types: full_time, contract, intern, freelance, dispatch")),
];

const requiredQuery = (name: string, schema: Schema, description: string): Schema => ({ name, in: "query", required: true, schema, description });

const postingWriteFields = {
  title: { type: "string", minLength: 1, maxLength: 300 },
  company: { type: "string", minLength: 1, maxLength: 200, description: "Defaults to the verified company name on create" },
  jobCategory,
  careerMin: careerYears,
  careerMax: { type: ["integer", "null"], minimum: 0, maximum: 80, description: "Must be >= careerMin" },
  location: { type: "string", minLength: 1, maxLength: 80 },
  employmentType,
  description: { type: "string", minLength: 1, maxLength: 50_000 },
  skills: textList(30, 40),
  requirements: textList(50, 500),
  preferred: textList(50, 500),
  workConditions: { type: ["object", "null"], additionalProperties: true },
  imageKey,
  sourceUrl,
  deadline: nullable(date),
  status: enumOf("DRAFT", "OPEN"),
  draftSource: { ...nullable(enumOf("AGENT", "MANUAL")), description: "Who wrote the draft. Create only; null or omitted stores null. Anything else is 400." },
};

export const routes: Array<Route> = [
  get("core", "/api/v1/postings", {
    tag: "postings",
    summary: "List open postings",
    auth: "optional",
    description: "Only OPEN, not closed postings. The cursor only applies to sort=latest; deadline and popular ignore it. page.total is included.",
    params: [
      ...pageParams,
      query("sort", { type: "string", enum: ["latest", "deadline", "popular"], default: "latest" }),
      query("deadlineWithin", enumOf("7"), "Only postings whose deadline falls within the next 7 days"),
      ...filterParams(true),
    ],
    responses: { 200: okPage(ref("Posting")) },
  }),
  post("core", "/api/v1/postings", {
    tag: "postings",
    summary: "Create a posting",
    description: "Requires membership in a verified company (403 otherwise). Response includes member fields (status, applicantCount, newApplicantCount, createdBy, draftSource). 409 POSTINGS_NOT_AVAILABLE unless status is DRAFT while the server does not take open postings.",
    body: body(obj(postingWriteFields, ["title", "jobCategory", "careerMin", "location", "employmentType", "description"])),
    responses: { 201: ok(ref("PostingDetail"), "Created") },
  }),
  get("core", "/api/v1/postings/facets", {
    tag: "postings",
    summary: "Filter facet counts for open postings",
    auth: "optional",
    description: "Each facet ignores its own filter (career ignores careerYears, category ignores category, employmentType ignores employmentType, skills ignores skills); location ignores location. category and employmentType list every value including zero counts, location and skills only non-zero ones.",
    params: filterParams(true),
    responses: { 200: ok(obj({ career: arr(facetItem), category: arr(facetItem), employmentType: arr(facetItem), location: arr(facetItem), skills: arr(facetItem) })) },
  }),
  get("core", "/api/v1/skills", {
    tag: "postings",
    summary: "Search skills used by open postings",
    auth: "optional",
    description: "Skill names from open postings, matched case-insensitively as a substring of q. Names that start with q come first, then by postingCount. An empty q lists the most common skills.",
    params: [
      query("q", { type: "string", maxLength: 40 }, "Substring to match"),
      query("limit", { type: "integer", minimum: 1, maximum: 50, default: 20 }, "Maximum skills to return"),
    ],
    responses: { 200: okList(obj({ name: str, postingCount: int })) },
  }),
  get("core", "/api/v1/postings/locations", {
    tag: "postings",
    summary: "Open posting counts by location",
    auth: "optional",
    description: "level=city groups by the first whitespace-separated token of location (\"서울 강남구\" counts under \"서울\") with summed counts, ordered by count desc then name. Omitted or level=district lists each full location. Any other level is 400.",
    params: [...filterParams(false), query("level", enumOf("district", "city"), "Grouping level; default district")],
    responses: { 200: okList(obj({ location: str, count: int })) },
  }),
  get("core", "/api/v1/postings/{id}", {
    tag: "postings",
    summary: "Get a posting",
    auth: "optional",
    description: "Open postings are visible to everyone. Closed or draft postings are visible only to members of the owning company (404 otherwise). status is also sent to non-members when the column is present. newApplicantCount and createdBy are member-only, and on this route they are 0 and null because the query does not load them. A signed-in reader counts once per posting and Korean day; its author and everybody of its company never.",
    params: [pathParam("id")],
    responses: { 200: ok(ref("PostingDetail")) },
  }),
  patch("core", "/api/v1/postings/{id}", {
    tag: "postings",
    summary: "Update a posting",
    description: "Verified company members only. Optimistic concurrency via expectedRevision (409 REVISION_CONFLICT with details.currentRevision). A closed posting cannot be set back to OPEN. 409 POSTINGS_NOT_AVAILABLE when the posting would be open after the change while the server does not take open postings. The response sets bookmarked and applied to false, newApplicantCount to 0, and createdBy to null.",
    params: [pathParam("id")],
    body: body(obj({ expectedRevision: int, ...postingWriteFields }, ["expectedRevision"])),
    responses: { 200: ok(ref("PostingDetail")) },
  }),
  get("core", "/api/v1/postings/{id}/applicant-counts", {
    tag: "postings",
    summary: "Applicant counts by stage",
    auth: "optional",
    description: "Company members of the posting only; others (including guests) get 404.",
    params: [pathParam("id")],
    responses: { 200: ok(obj({ total: int, applied: int, screening: int, interview: int, offer: int, rejected: int })) },
  }),
  get("core", "/api/v1/postings/{id}/applicants", {
    tag: "postings",
    summary: "List applicants of a posting",
    description: "Company members of the posting only (404 otherwise). Ordered by appliedAt desc. No page.total. An unknown stage is an empty page, not an error.",
    params: [pathParam("id"), ...pageParams, query("stage", applicationStage, "Exact stage filter")],
    responses: { 200: okPage(ref("Applicant")) },
  }),
  get("core", "/api/v1/postings/{id}/applicants/{applicationId}", {
    tag: "postings",
    summary: "Get an applicant",
    description: "Company members of the posting only. Marks the application as seen by the company.",
    params: [pathParam("id"), pathParam("applicationId")],
    responses: { 200: ok(ref("ApplicantDetail")) },
  }),
  patch("core", "/api/v1/postings/{id}/applicants/{applicationId}", {
    tag: "postings",
    summary: "Change an applicant's stage",
    description: "Company members of the posting only. Same stage returns the application unchanged. The applicant's own notes, nextActionAt and fitScore are never included. Applications in ACCEPTED, REJECTED or WITHDRAWN return 409 INVALID_TRANSITION. Sends an APPLICATION_STAGE notification to the applicant. Optional expectedRevision gives optimistic concurrency (409 REVISION_CONFLICT with details.currentRevision). On a closed posting, including one closed while the request runs, only REJECTED is allowed (409 INVALID_TRANSITION with details.reason POSTING_CLOSED otherwise).",
    params: [pathParam("id"), pathParam("applicationId")],
    body: body(obj({ stage: enumOf("SCREENING", "INTERVIEW", "OFFER", "REJECTED"), expectedRevision: int }, ["stage"])),
    responses: { 200: ok(ref("PostingsApplicantApplication")) },
  }),
  get("core", "/api/v1/postings/{id}/applicants/{applicationId}/files/{fileId}", {
    tag: "postings",
    summary: "Download an applicant's attached file",
    description: "Company members of the posting only. Content-Type is the stored MIME type of the file; Content-Disposition is attachment.",
    params: [pathParam("id"), pathParam("applicationId"), pathParam("fileId")],
    responses: { 200: binary("application/octet-stream") },
  }),
  post("core", "/api/v1/postings/{id}/apply", {
    tag: "postings",
    summary: "Apply to a posting",
    description: "Archived documents cannot be attached: they are 404 like an unknown documentId. Open postings only; EMPLOYER accounts get 403. 409 POSTING_DEADLINE_PASSED after the last day of the deadline in Korea, unless the caller accepted an offer for this posting or already applied; nothing is stored. 409 SAMPLE_POSTING on an example posting (isSample). 409 FILE_ORIGINAL_REMOVED (details.sourceId) for a file with originalRemovedReason; 409 FILE_NOT_CHECKED (details.sourceId) while a file uploaded in the last two minutes still has textQuality UNKNOWN: try again. 403 CONTACT_REQUIRED (details.missing, a list of PHONE and EMAIL) until GET /me/contact has both a phone and an email. Creates a job, an application, document snapshots and file copies. If the caller already applied, returns the existing application with 201, or 409 APPLICATION_WITHDRAWN when the user withdrew it: nothing is stored then, companyConsent included. The same Idempotency-Key still returns its first answer. Every documentId / sourceId must belong to the caller (404 otherwise). fitScore on this response is always null. companyConsent is the user's own consent to give this application to the company: its version and the server time are stored with the application. An unknown version is 400 VALIDATION_ERROR (field companyConsent.version). 403 APPLY_CONSENT_REQUIRED (details.version is the version to ask for) when agreed is not true, or when it is missing and the server requires it. A Bot or Code request that carries it is refused with the same error.",
    params: [pathParam("id")],
    body: body(obj({ documentIds: arr(uuid), sourceIds: arr(uuid), companyConsent: obj({ agreed: bool, version: str }) }, [])),
    responses: { 201: ok(ref("Application"), "Created"), 409: { description: "POSTING_DEADLINE_PASSED, SAMPLE_POSTING, APPLICATION_WITHDRAWN, FILE_ORIGINAL_REMOVED or FILE_NOT_CHECKED" } },
  }),
  post("core", "/api/v1/postings/{id}/bookmark", {
    tag: "postings",
    summary: "Bookmark a posting",
    description: "Open postings only. Idempotent.",
    params: [pathParam("id")],
    responses: { 204: noContent },
  }),
  del("core", "/api/v1/postings/{id}/bookmark", {
    tag: "postings",
    summary: "Remove a posting bookmark",
    params: [pathParam("id")],
    responses: { 204: noContent },
  }),
  post("core", "/api/v1/postings/{id}/close", {
    tag: "postings",
    summary: "Close a posting",
    description: "Verified company members only. Sets status CLOSED and closedAt. 409 REVISION_CONFLICT when already closed or expectedRevision is stale. The response sets bookmarked and applied to false, newApplicantCount to 0, and createdBy to null.",
    params: [pathParam("id")],
    body: body(obj({ expectedRevision: int })),
    responses: { 200: ok(ref("PostingDetail")) },
  }),
  get("core", "/api/v1/companies/me/postings", {
    tag: "postings",
    summary: "List my company's postings",
    description: "All statuses unless filtered. 404 when the caller is not a company member. page.total is included.",
    params: [...pageParams, query("status", postingStatus)],
    responses: { 200: okPage(ref("PostingsCompanyPosting")) },
  }),
  get("core", "/api/v1/search", {
    tag: "postings",
    summary: "Search postings, people or posts",
    auth: "optional",
    description: "type=postings returns Posting items, type=people returns Profile items, type=posts returns Post items. people and posts require a bearer token (401 for guests). Results are ranked by relevance; page.total is included. The term is recorded for trending. sort is optional. Omitted and relevance keep that order. latest orders postings and posts by createdAt and people by updatedAt, with no relevance term. The cursor encodes sort; an omitted sort is stored as relevance, so a cursor minted before sort still continues the default page. sort=latest rejects a cursor with no sort or with relevance. sort=relevance and an omitted sort reject a cursor marked latest. latest does not continue a relevance page.",
    params: [
      requiredQuery("q", { type: "string", minLength: 1, pattern: String.raw`\S` }, "Search term. Whitespace-only is 400. No max length on this route."),
      query("type", { type: "string", enum: ["postings", "people", "posts"], default: "postings" }),
      query("sort", { type: "string", enum: ["relevance", "latest"] }, "Omitted matches relevance. Any other value, including an empty string, is 422."),
      ...pageParams,
      query("category", csv("type=people only: comma-separated job categories")),
      query("tenure", csv("type=people only: comma-separated tenure buckets: 0, 1-2, 3-5, 6-9, 10+. Legacy 0-2 is still accepted.")),
      query("status", csv("type=people only: comma-separated career statuses: satisfied, seeking, feedback")),
      query("explore", enumOf("recommended", "offers"), "type=people only"),
    ],
    responses: { 200: okPage(ref("SearchResult")) },
  }),
  get("core", "/api/v1/search/counts", {
    tag: "postings",
    summary: "Result counts per search type",
    auth: "optional",
    description: "Each count is the page.total of GET /search for that type, so it equals the full list: private profiles, the caller and non-matching hangul forms are left out. Guests get 0 for people and posts, as /search refuses them. Does not record the term. Whitespace-only q is 400. Over 200 code points is 400.",
    params: [requiredQuery("q", { type: "string", minLength: 1, maxLength: 200, pattern: String.raw`\S` }, "Search term. Whitespace-only is 400. Max 200 code points.")],
    responses: { 200: ok(obj({ postings: int, people: int, posts: int })) },
  }),
  get("core", "/api/v1/search/trending", {
    tag: "postings",
    summary: "Trending search terms and skills",
    auth: "optional",
    description: "terms: top 8 search terms of the last 7 days. skills: skill counts across open postings.",
    responses: { 200: ok(obj({ terms: arr(obj({ term: str, count: int })), skills: arr(facetItem) })) },
  }),
];

const memberFields = {
  status: postingStatus,
  applicantCount: int,
  newApplicantCount: { type: "integer", description: "Applicants the company has not opened yet" },
  createdBy: nullable(obj({ displayName: str })),
  draftSource: { ...nullable(enumOf("AGENT", "MANUAL")), description: "Who wrote the draft. Null for postings made before it was recorded, and on the update and close responses when the column is not deployed." },
};

export const schemas = {
  Posting: obj({
    id: uuid,
    company: str,
    title: str,
    jobCategory,
    imageUrl: nullable(str),
    skills: arr(str),
    careerMin: int,
    careerMax: nullable(int),
    location: str,
    employmentType,
    deadline: nullable(date),
    bookmarked: bool,
    applied: bool,
    applicationWithdrawn: { type: "boolean", description: "True when the user withdrew the application to this posting (applied stays true). Applying again answers 409 APPLICATION_WITHDRAWN: hide the apply button." },
    sourceUrl: nullable(str),
    createdAt: dateTime,
    revision: int,
    closedAt: nullable(dateTime),
    isSample: { type: "boolean", description: "True for a labelled example posting. It takes no applications: apply answers 409 SAMPLE_POSTING." },
    status: postingStatus,
  }, ["id", "company", "title", "jobCategory", "imageUrl", "skills", "careerMin", "careerMax", "location", "employmentType", "deadline", "bookmarked", "applied", "applicationWithdrawn", "sourceUrl", "createdAt", "revision", "closedAt", "isSample"]),
  PostingDetail: {
    allOf: [
      ref("Posting"),
      obj({
        description: str,
        requirements: arr(str),
        workConditions: { type: "object", additionalProperties: true },
        preferred: arr(str),
        ...memberFields,
      }, ["description", "requirements", "workConditions", "preferred", "applicantCount"]),
    ],
    description: "status is present for members, and also for non-members when the status column was selected. newApplicantCount and createdBy are member-only. Create and the company list load them. Get, update, and close return newApplicantCount 0 and createdBy null.",
  },
  PostingsCompanyPosting: {
    allOf: [ref("Posting"), obj(memberFields)],
  },
  Applicant: obj({
    applicationId: uuid,
    revision: { ...int, description: "Send as expectedRevision on PATCH /postings/{id}/applicants/{applicationId}" },
    applicant: obj({
      displayName: str,
      headline: nullable(str),
      jobCategory: nullable(str),
      tenureYears: nullable(int),
      avatarUrl: { ...nullable(str), description: "Always null: a company gets no applicant photo" },
    }),
    documents: arr(obj({ title: str, pages: nullable(int) })),
    documentKinds: { type: "array", items: enumOf("PROFILE", "PDF", "FILE"), description: "Distinct kinds in fixed order: PROFILE (a hub profile snapshot), PDF (an attached PDF), FILE (any other attached file)" },
    stage: applicationStage,
    appliedAt: dateTime,
    isNew: { type: "boolean", description: "True until any member of the company opens this applicant. Clears on the first GET of the detail." },
  }),
  PostingsApplicantApplication: obj({
    id: uuid,
    revision: int,
    jobId: uuid,
    company: str,
    title: str,
    stage: applicationStage,
    appliedAt: nullable(dateTime),
    imported: bool,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  ApplicantDetail: obj({
    application: ref("PostingsApplicantApplication"),
    documents: arr(obj({ id: uuid, title: str, content: str })),
    files: { ...arr(obj({ id: uuid, fileName: str, mimeType: str, size: int, pageCount: nullable(int) })), description: "Files attached at apply time. Download with GET postings/{id}/applicants/{applicationId}/files/{fileId}" },
    applicant: obj({
      displayName: str,
      email: { type: "string", description: "The applicant's verified contact email, else the login email, else empty" },
      phone: { ...nullable(str), description: "Always null: a company gets no applicant phone number" },
      headline: str,
      jobCategory: nullable(str),
      tenureYears: nullable(int),
      careers: arr(any),
      skills: arr(str),
      hubProfileId: { ...nullable(uuid), description: "The applicant's user id when their hub profile is public (GET /profiles/{id} works), else null" },
      profileSource: { ...enumOf("SUBMITTED", "CURRENT"), description: "SUBMITTED is the profile captured at apply time. CURRENT is the live profile, for an application with no snapshot." },
      capturedAt: { ...nullable(dateTime), description: "When the submitted profile was captured. Null when profileSource is CURRENT." },
    }),
    aiReview: { ...nullable(ref("ApplicantAiReview")), description: "The latest AI document review of this application by the company's agent, or null. It marks what to check in an interview; it never decides." },
    interviewKit: { ...nullable(ref("ApplicantInterviewKit")), description: "The latest AI interview kit for this application, or null." },
  }),
  ApplicantAiReview: obj({
    id: uuid,
    conversationId: { ...uuid, description: "The agent conversation that made it" },
    createdAt: dateTime,
    summary: str,
    matches: arr(obj({ requirement: str, status: enumOf("MET", "PARTIAL", "MISSING"), evidence: nullable(str) })),
    flags: arr(obj({ title: str, level: enumOf("CHECK", "SUPPORTED", "UNKNOWN"), reason: str, quote: nullable(str) })),
  }),
  ApplicantInterviewKit: obj({
    id: uuid,
    conversationId: uuid,
    createdAt: dateTime,
    questions: arr(obj({ text: str, verify: str, goodSignals: arr(str), cautionSignals: arr(str), fromFlag: nullable(str) })),
  }),
  SearchResult: {
    oneOf: [ref("Posting"), ref("Profile"), ref("Post")],
    description: "Posting for type=postings, Profile for type=people, Post for type=posts.",
  },
};
