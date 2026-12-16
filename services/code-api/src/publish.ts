/**
 * The publish approval gate. A run commits in the container but pushes nothing: it leaves one publish
 * per session (the diff against the base branch, and a git bundle of the new commits in R2). The user
 * approves it, which pushes the branch and opens the pull request, or discards it.
 */

import type { PublishedAs } from "./core-runs.ts";
import type { JsonObject } from "./http.ts";

export interface PublishError {
  code: string;
  message: string;
}

export type PublishStatus = "PENDING" | "PUBLISHED" | "DISCARDED" | "FAILED";

export interface PublishFile {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed";
  added: number;
  removed: number;
}

export interface Publish {
  id: string;
  sessionId: string;
  /** The run that made it. core checks the repository and opens the pull request by this id. */
  runId: string;
  status: PublishStatus;
  repo: string;
  branch: string;
  baseBranch: string;
  commitSha: string;
  title: string;
  summary: string;
  files: Array<PublishFile>;
  diff: string;
  diffTruncated: boolean;
  /** R2 key of the bundle. Null once it is published or discarded. */
  objectKey: string | null;
  prUrl: string | null;
  /** Whose token pushed it, once published. Null on rows published before this was stored: those were the app's. */
  publishedAs: PublishedAs | null;
  error: PublishError | null;
  /** Idempotency-Key of the approve that published it. */
  idempotencyKey: string | null;
  createdAt: string;
  publishedAt: string | null;
}

/** What a run hands over; the session runtime stores the bundle and the row. */
export interface PublishDraft {
  runId: string;
  repo: string;
  branch: string;
  baseBranch: string;
  commitSha: string;
  title: string;
  summary: string;
  files: Array<PublishFile>;
  diff: string;
  diffTruncated: boolean;
  bundle: Uint8Array;
}

export const MAX_DIFF = 1024 * 1024;
export const MAX_BUNDLE = 10 * 1024 * 1024;

export function publishKey(ownerUserId: string, sessionId: string, id: string): string {
  return `publishes/${ownerUserId}/${sessionId}/${id}.bundle`;
}

/** Counts every file of a unified diff while keeping only the first MAX_DIFF characters of its text. */
export class DiffTally {
  readonly files: Array<PublishFile> = [];
  diff = "";
  truncated = false;
  private current: PublishFile | null = null;
  private inHunk = false;

  add(line: string): void {
    if (line.startsWith("diff --git ")) {
      const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      this.current = { path: header?.[2] ?? line.slice(11), status: "modified", added: 0, removed: 0 };
      this.files.push(this.current);
      this.inHunk = false;
    } else if (this.current && !this.inHunk) {
      if (line.startsWith("new file mode")) {this.current.status = "added";}
      else if (line.startsWith("deleted file mode")) {this.current.status = "deleted";}
      else if (line.startsWith("rename from ")) {this.current.status = "renamed";}
      else if (line.startsWith("@@")) {this.inHunk = true;}
    } else if (this.current) {
      if (line.startsWith("+")) {this.current.added += 1;}
      else if (line.startsWith("-")) {this.current.removed += 1;}
    }
    if (this.truncated) {return;}
    if (this.diff.length + line.length + 1 > MAX_DIFF) {
      this.truncated = true;
      return;
    }
    this.diff += `${line}\n`;
  }
}

export interface PublishTotals {
  files: number;
  added: number;
  removed: number;
}

export function totalsOf(files: Array<PublishFile>): PublishTotals {
  return {
    files: files.length,
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
  };
}

function pullRequestOf(url: string | null): JsonObject | null {
  if (!url) {return null;}
  const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
  return { number: Number.isSafeInteger(number) ? number : null, url };
}

export function presentPublish(publish: Publish): JsonObject {
  return {
    id: publish.id,
    status: publish.status,
    repo: publish.repo,
    branch: publish.branch,
    baseBranch: publish.baseBranch,
    commitSha: publish.commitSha,
    title: publish.title,
    summary: publish.summary,
    files: publish.files.map((file) => ({ path: file.path, status: file.status, added: file.added, removed: file.removed })),
    totals: { ...totalsOf(publish.files) },
    diff: publish.diff,
    diffTruncated: publish.diffTruncated,
    pullRequest: publish.status === "PUBLISHED" ? pullRequestOf(publish.prUrl) : null,
    publishedAs: publish.status === "PUBLISHED" ? (publish.publishedAs ?? "app") : null,
    error: publish.error ? { code: publish.error.code, message: publish.error.message } : null,
    createdAt: publish.createdAt,
    publishedAt: publish.publishedAt,
  };
}
