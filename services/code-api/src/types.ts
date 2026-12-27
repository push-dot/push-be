import type { Action, ActionStatus } from "./actions.ts";
import type { BlobBucket } from "./blobs.ts";
import type { JsonObject } from "./http.ts";
import type { KeySource } from "./models.ts";
import type { Publish, PublishStatus } from "./publish.ts";

export type SessionStatus = "idle" | "running" | "waiting_input" | "completed" | "failed";

export type SessionOutcome = "succeeded" | "interrupted" | "cancelled" | "failed";

export type EventKind = "token" | "status" | "tool" | "diff" | "done" | "error" | "cancelled" | "publish_pending" | "action_pending";

export type MessageRole = "user" | "assistant" | "system";

export interface Session {
  id: string;
  ownerUserId: string;
  title: string;
  status: SessionStatus;
  repoFullName: string | null;
  prUrl: string | null;
  conversationId: string | null;
  approvalId: string | null;
  botId: string | null;
  /** Model the session runs on. Null for sessions made before models were stored. */
  model: string | null;
  /** What pays for the model of the next run. */
  keySource: KeySource;
  idempotencyKey: string | null;
  /** How the last run ended. Null when it never ran or while a run is going. */
  outcome: SessionOutcome | null;
  /** When the last run ended. Null when it never ran or while a run is going. */
  endedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewSession {
  id: string;
  ownerUserId: string;
  title: string;
  repoFullName: string | null;
  conversationId: string | null;
  approvalId: string | null;
  botId: string | null;
  model: string | null;
  /** Default CREDITS. */
  keySource?: KeySource;
  idempotencyKey: string | null;
  at: string;
}

export interface CodeMessage {
  id: string;
  sessionId: string;
  role: MessageRole;
  body: string;
  createdAt: string;
}

export interface CodeEvent {
  sessionId: string;
  seq: number;
  kind: EventKind;
  payload: JsonObject;
  createdAt: string;
}

export interface PluginInstall {
  userId: string;
  pluginId: string;
  enabled: boolean;
  version: string;
  config: JsonObject;
  grantedPermissions: Array<string>;
  createdAt: string;
  updatedAt: string;
}

type PluginInstallAction = "install" | "uninstall" | "enable" | "disable";

export interface PluginInstallEvent {
  userId: string;
  pluginId: string;
  action: PluginInstallAction;
  fromVersion: string | null;
  toVersion: string | null;
  fromPermissions: Array<string> | null;
  toPermissions: Array<string> | null;
  at: string;
}

export interface AttachmentMeta {
  id: string;
  ownerUserId: string;
  /** Set when a message used it. */
  sessionId: string | null;
  messageId: string | null;
  name: string;
  mediaType: string;
  kind: "image" | "pdf" | "text";
  sizeBytes: number;
  /** R2 key of the bytes (blobs.ts attachmentKey). */
  objectKey: string;
  createdAt: string;
}

export interface AttachmentFile extends AttachmentMeta {
  content: Uint8Array;
}

export interface EventPage {
  before?: number;
  limit?: number;
}

export interface SessionStore {
  insertSession(row: NewSession): Promise<Session | null>;
  findByIdempotency(userId: string, key: string): Promise<Session | null>;
  listSessions(userId: string, limit: number): Promise<Array<Session>>;
  getSession(id: string): Promise<Session | null>;
  /** True when a run of this session used the person's own API key. */
  usedOwnKey(id: string): Promise<boolean>;
  /** Removes the session. Messages and events go with it. Used when a start never begins. */
  deleteSession(id: string): Promise<void>;
  /** `undefined` leaves outcome/endedAt untouched, `null` clears both, a value sets them at `at`. */
  setStatus(id: string, status: SessionStatus, at: string, outcome?: SessionOutcome | null): Promise<void>;
  /** Sessions running now, for this user and for everyone. Ones last touched before `since` are ignored: their run died. */
  runningCounts(userId: string, since: string): Promise<{ mine: number; total: number }>;
  /** Takes this run's per-user and service slots, or names the cap that is full. */
  acquireRunSlots(holder: string, userId: string, caps: { perUser: number; total: number }, ttlMs: number): Promise<"ok" | "user" | "service">;
  /** Gives back both of this run's slots. Missing rows are fine: they expire on their own. */
  releaseRunSlots(holder: string, userId: string): Promise<void>;
  setModel(id: string, model: string, at: string): Promise<void>;
  setKeySource(id: string, keySource: KeySource, at: string): Promise<void>;
  setPrUrl(id: string, prUrl: string, at: string): Promise<void>;
  addMessage(row: { id: string; sessionId: string; role: MessageRole; body: string; at: string }): Promise<CodeMessage>;
  /** Without a limit, every message. With a limit, the newest rows, oldest first. */
  listMessages(sessionId: string, limit?: number): Promise<Array<CodeMessage>>;
  /** Highest event seq for the session, or 0 when it has none. */
  maxEventSeq(sessionId: string): Promise<number>;
  addEvent(row: { sessionId: string; kind: EventKind; payload: JsonObject; at: string }): Promise<CodeEvent>;
  eventsAfter(sessionId: string, seq: number, page?: EventPage): Promise<Array<CodeEvent>>;
  /** Newest `limit` events, oldest first. */
  recentEvents(sessionId: string, limit: number): Promise<Array<CodeEvent>>;
  insertAttachment(row: { id: string; ownerUserId: string; name: string; mediaType: string; kind: AttachmentMeta["kind"]; sizeBytes: number; objectKey: string; at: string }): Promise<AttachmentMeta>;
  /** Count and bytes of everything the user has uploaded. */
  attachmentUsage(userId: string): Promise<{ files: number; bytes: number }>;
  /** Removes the user's uploads that no message used and that are older than `before`. */
  deleteUnusedAttachments(userId: string, before: string): Promise<void>;
  /** The user's attachments among `ids`, without their content. */
  findAttachments(userId: string, ids: Array<string>): Promise<Array<AttachmentMeta>>;
  /** Ties unused attachments to a message. Returns how many it tied. */
  bindAttachments(sessionId: string, messageId: string, ids: Array<string>): Promise<number>;
  /** The attachments named by `ids`, in that order. */
  getAttachments(ids: Array<string>): Promise<Array<AttachmentMeta>>;
  /** Removes every user's uploads that no message used and that are older than `before`. */
  deleteStaleAttachments(before: string): Promise<void>;
  /** Names an object before it is written, so one whose row never follows is deleted. `insertAttachment` takes it off. */
  queuePurge(objectKey: string, at: string): Promise<void>;
  /**
   * Object keys whose R2 objects still have to be removed, queued before `before`: a younger one may belong to an
   * upload still on its way.
   */
  pendingPurges(limit: number, before: string): Promise<Array<string>>;
  clearPurges(keys: Array<string>): Promise<void>;
  /** Every attachment a message of this session used. */
  sessionAttachments(sessionId: string): Promise<Array<AttachmentMeta>>;
  /** The session's publish (the latest one a run left), or null. */
  getPublish(sessionId: string): Promise<Publish | null>;
  /** Stores a run's publish, replacing the session's previous one. */
  putPublish(row: Publish): Promise<void>;
  /** Writes `next` over the row with its id while its status is one of `from`. False when it was not. */
  updatePublish(next: Publish, from: Array<PublishStatus>): Promise<boolean>;
  /** The session's actions, newest first, optionally only those with this status. */
  listActions(sessionId: string, status?: ActionStatus): Promise<Array<Action>>;
  /** The action with this id in this session, or null. */
  getAction(sessionId: string, id: string): Promise<Action | null>;
  insertAction(row: Action): Promise<void>;
  /** Writes `next` over the row with its id while its status is one of `from`. False when it was not. */
  updateAction(next: Action, from: Array<ActionStatus>): Promise<boolean>;
  listInstalls(userId: string): Promise<Array<PluginInstall>>;
  getInstall(userId: string, pluginId: string): Promise<PluginInstall | null>;
  insertInstall(row: { userId: string; pluginId: string; enabled: boolean; version: string; config: JsonObject; grantedPermissions: Array<string>; at: string }): Promise<void>;
  /** Enable also stores the granted permissions (re-approval). Disable leaves them alone. */
  setEnabled(userId: string, pluginId: string, enabled: boolean, at: string, grantedPermissions?: Array<string>): Promise<boolean>;
  /** Updates version, config, and granted permissions. Leaves enabled as the user set it. */
  updateInstall(userId: string, pluginId: string, version: string, config: JsonObject, grantedPermissions: Array<string>, at: string): Promise<boolean>;
  removeInstall(userId: string, pluginId: string): Promise<void>;
  recordInstallEvent(event: PluginInstallEvent): Promise<void>;
  listDismissals(userId: string): Promise<Array<string>>;
  dismiss(userId: string, pluginId: string, at: string): Promise<void>;
  undismiss(userId: string, pluginId: string): Promise<void>;
}

export interface SessionNamespace {
  idFromName(name: string): { toString(): string };
  get(id: { toString(): string }): { fetch(input: Request): Promise<Response> };
}

export interface CodeEnv {
  DATABASE_URL?: string;
  CODE_HMAC_SECRET?: string;
  /** Same secret the AI worker uses to sign act-as calls to the gateway. */
  INTERNAL_API_SECRET?: string;
  /** Gateway origin. Push App tools are HMAC-signed to it, the same path core_client.py uses. */
  CORE_ORIGIN?: string;
  /** A Korean day, YYYY-MM-DD. From one minute before that day an attached picture is read before it is kept. Empty or not a date: kept without a read. */
  PICTURE_READER_FROM?: string;
  /** Private binding to core-api. Used before CORE_ORIGIN when both are set. Sends x-push-internal-secret. */
  CORE?: { fetch(input: Request): Promise<Response> };
  CODE_SESSIONS?: SessionNamespace;
  /** One object, named "replay", holding nonces for the signature window. */
  CODE_NONCES?: SessionNamespace;
  APP_ENV?: string;
  /** "true" turns Code on outside development (plan.ts codeOff). */
  CODE_ENABLED?: string;
  /** "closed" (staging): a machine starts only until CODE_MACHINES_UNTIL (plan.ts machinesOff). */
  CODE_MACHINES?: string;
  /** ISO time; read only when CODE_MACHINES is "closed". */
  CODE_MACHINES_UNTIL?: string;
  /** Korean date (YYYY-MM-DD) terms 1.4 is published on (terms.ts). Unset: not published. */
  TERMS_1_4_PUBLISHED_ON?: string;
  /** Most Code runs one user may have running at once. Default 2. */
  CODE_MAX_RUNS_PER_USER?: string;
  /** Most Code runs running at once across the account. Default 25. */
  CODE_MAX_RUNS_TOTAL?: string;
  /** Container size of a Code session (sandbox.ts instanceOf): "standard-1" or "standard-2". Default "standard-1". */
  CODE_INSTANCE?: string;
  /** Milliseconds a session's container sleeps after its last request (sandbox.ts idleMsOf): 300000 to 600000, clamped. Default 600000. */
  CODE_IDLE_MS?: string;
  /** On by default: the container's openrouter.ai requests go through the Worker, which adds the run's key (egress.ts). "0" turns it off (local dev only). */
  CODE_KEY_PROXY?: string;
  /** On by default: the container has no internet. Its HTTPS goes through the EgressGate, which lets only the hosts in egress.ts EGRESS_ALLOWLIST out. "0" turns it off (local dev only). Needs the key proxy. */
  CODE_EGRESS_ALLOWLIST?: string;
  /** R2 bucket holding Code attachment bytes. */
  ATTACHMENTS?: BlobBucket;
}
