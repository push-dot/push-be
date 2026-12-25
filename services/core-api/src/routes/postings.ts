import type { Ctx } from "../types.ts";
import {
  postingApplicantCounts, listApplicants, getApplicant, streamApplicationFile, patchApplicant,
} from "./posting-applicants.ts";
import { bookmarkPosting, unbookmarkPosting, applyPosting } from "./posting-apply.ts";
import { createPosting, patchPosting, closePosting, listCompanyPostings } from "./posting-edit.ts";
import { listPostings, listPostingLocations, listSkills, listPostingFacets, getPosting } from "./posting-lists.ts";

export const dispatchPostings = async (ctx: Ctx, path: string): Promise<Response | null> => {
  const method = ctx.request.method;
  if (method === "GET" && path === "/api/v1/postings") {return listPostings(ctx);}
  if (method === "POST" && path === "/api/v1/postings") {return createPosting(ctx);}
  if (method === "GET" && path === "/api/v1/postings/facets") {return listPostingFacets(ctx);}
  if (method === "GET" && path === "/api/v1/skills") {return listSkills(ctx);}
  if (method === "GET" && path === "/api/v1/postings/locations") {return listPostingLocations(ctx);}
  const bookmark = path.match(/^\/api\/v1\/postings\/([^/]+)\/bookmark$/);
  if (bookmark && method === "POST") {return bookmarkPosting(ctx, bookmark[1]);}
  if (bookmark && method === "DELETE") {return unbookmarkPosting(ctx, bookmark[1]);}
  const apply = path.match(/^\/api\/v1\/postings\/([^/]+)\/apply$/);
  if (apply && method === "POST") {return applyPosting(ctx, apply[1]);}
  if (method === "GET" && path === "/api/v1/companies/me/postings") {return listCompanyPostings(ctx);}
  const close = path.match(/^\/api\/v1\/postings\/([^/]+)\/close$/);
  if (close && method === "POST") {return closePosting(ctx, close[1]);}
  const file = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicants\/([^/]+)\/files\/([^/]+)$/);
  if (file && method === "GET") {return streamApplicationFile(ctx, file[1], file[2], file[3]);}
  const applicant = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicants\/([^/]+)$/);
  if (applicant && method === "GET") {return getApplicant(ctx, applicant[1], applicant[2]);}
  if (applicant && method === "PATCH") {return patchApplicant(ctx, applicant[1], applicant[2]);}
  const applicants = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicants$/);
  if (applicants && method === "GET") {return listApplicants(ctx, applicants[1]);}
  const counts = path.match(/^\/api\/v1\/postings\/([^/]+)\/applicant-counts$/);
  if (counts && method === "GET") {return postingApplicantCounts(ctx, counts[1]);}
  const posting = path.match(/^\/api\/v1\/postings\/([^/]+)$/);
  if (posting && method === "GET") {return getPosting(ctx, posting[1]);}
  if (posting && method === "PATCH") {return patchPosting(ctx, posting[1]);}
  return null;
};
