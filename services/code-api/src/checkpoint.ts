/**
 * Mid-run checkpoints: the run's uncommitted work, kept so a dead container, a timeout or a cancel does not
 * lose it. A checkpoint is one commit of the working tree (.gitignore'd files stay out) made with a
 * temporary index, so the agent's branch, index and files are untouched. It is bundled and stored as the
 * session's single checkpoint object; the next run restores it as uncommitted changes, and a completed run
 * clears it.
 */

import { checkpointKey } from "./blobs.ts";
import type { BlobBucket } from "./blobs.ts";
import type { CheckpointStore } from "./runner.ts";

/** Tool names that can change files. */
const CHANGING_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch", "apply_patch", "multiedit", "bash"]);

export function changesFiles(toolName: unknown): boolean {
  return typeof toolName === "string" && CHANGING_TOOLS.has(toolName);
}

export interface CheckpointTiming {
  /** The least time between two checkpoints. */
  debounceMs: number;
  /** A checkpoint is taken at least this often while anything changed. */
  everyMs: number;
}

export const DEFAULT_CHECKPOINT_TIMING: CheckpointTiming = { debounceMs: 30_000, everyMs: 180_000 };

/**
 * Schedules `take`: after a file-changing tool event, at most once per debounceMs, and at least every everyMs
 * while something changed. One runs at a time; `note` never waits for it. A failure only logs.
 */
export class Checkpointer {
  private dirty = false;
  private running: Promise<void> | null = null;
  private last = Number.NEGATIVE_INFINITY;
  private later: ReturnType<typeof setTimeout> | null = null;
  private readonly every: ReturnType<typeof setInterval>;
  private stopped = false;

  private readonly take: () => Promise<void>;
  private readonly timing: CheckpointTiming;
  private readonly now: () => number;
  private readonly aborted: () => boolean;

  constructor(take: () => Promise<void>, timing: CheckpointTiming, now: () => number, aborted: () => boolean) {
    this.take = take;
    this.timing = timing;
    this.now = now;
    this.aborted = aborted;
    this.every = setInterval(() => { this.fire(); }, timing.everyMs);
  }

  /** A tool that can change files finished. */
  note(): void {
    this.dirty = true;
    this.fire();
  }

  private fire(): void {
    if (this.stopped || !this.dirty || this.running) {return;}
    const wait = this.last + this.timing.debounceMs - this.now();
    if (wait > 0) {
      this.later ??= setTimeout(() => { this.later = null; this.fire(); }, wait);
      return;
    }
    this.dirty = false;
    this.last = this.now();
    this.running = this.take()
      .catch((error: unknown) => {
        if (this.aborted()) {return;}
        const code = error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error";
        console.error(`code checkpoint failed: ${code}`);
      })
      .finally(() => {
        this.running = null;
        this.fire();
      });
  }

  /** No more checkpoints; waits for the one in flight. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.every);
    if (this.later) {clearTimeout(this.later);}
    await this.running;
  }
}

/** The session's checkpoint in the ATTACHMENTS bucket. */
export function bucketCheckpoint(bucket: BlobBucket, sessionId: string, now: () => Date): CheckpointStore {
  const key = checkpointKey(sessionId);
  return {
    async get() {
      const object = await bucket.get(key);
      const parent = object?.customMetadata?.parent;
      if (!object || !parent) {return null;}
      return { bytes: new Uint8Array(await object.arrayBuffer()), parent, createdAt: object.customMetadata?.createdAt ?? "" };
    },
    async put(bytes, meta) {
      await bucket.put(key, bytes, {
        httpMetadata: { contentType: "application/x-git-bundle" },
        customMetadata: { parent: meta.parent, createdAt: now().toISOString() },
      });
    },
    async clear() {
      await bucket.delete(key);
    },
  };
}
