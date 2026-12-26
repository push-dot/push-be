/**
 * In-memory store for tests and for a worker that has no database.
 * Production uses postgres.ts against the `code` schema.
 */

import type { JsonObject } from "./http.ts";
import { isoTimestamp } from "./postgres-rows.ts";
import type { KeySource } from "./models.ts";
import type { Action, ActionStatus } from "./actions.ts";
import type { Publish, PublishStatus } from "./publish.ts";
import type {
  AttachmentMeta, CodeEvent, CodeMessage, EventKind, EventPage, MessageRole, NewSession, PluginInstall, PluginInstallEvent, Session, SessionOutcome, SessionStatus, SessionStore,
} from "./types.ts";

const keyOf = (userId: string, id: string): string => `${userId}\0${id}`;

export class MemoryStore implements SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly messages: Array<CodeMessage> = [];
  private readonly events: Array<CodeEvent> = [];
  private readonly seq = new Map<string, number>();
  private readonly installs = new Map<string, PluginInstall>();
  readonly installEvents: Array<PluginInstallEvent> = [];
  private readonly dismissals = new Set<string>();
  private readonly attachments = new Map<string, AttachmentMeta>();
  private readonly publishes = new Map<string, Publish>();
  private readonly actions: Array<Action> = [];
  /** The purge queue with each key's time. What the triggers queue has none here and is always due. */
  private readonly purges = new Map<string, string>();
  /** scope -> holder -> expiry (ms). Expired rows are dropped on the next acquire. */
  private readonly slots = new Map<string, Map<string, number>>();

  insertSession(row: NewSession): Promise<Session | null> {
    if (row.idempotencyKey) {
      const existing = [...this.sessions.values()].find((session) =>
        session.ownerUserId === row.ownerUserId && session.idempotencyKey === row.idempotencyKey);
      if (existing) {return Promise.resolve(null);}
    }
    const session: Session = {
      id: row.id,
      ownerUserId: row.ownerUserId,
      title: row.title,
      status: "idle",
      repoFullName: row.repoFullName,
      prUrl: null,
      conversationId: row.conversationId,
      approvalId: row.approvalId,
      botId: row.botId,
      model: row.model,
      keySource: row.keySource ?? "CREDITS",
      idempotencyKey: row.idempotencyKey,
      outcome: null,
      endedAt: null,
      createdAt: isoTimestamp(row.at),
      updatedAt: isoTimestamp(row.at),
    };
    this.sessions.set(session.id, session);
    return Promise.resolve(session);
  }

  findByIdempotency(userId: string, idempotencyKey: string): Promise<Session | null> {
    const found = [...this.sessions.values()].find((session) =>
      session.ownerUserId === userId && session.idempotencyKey === idempotencyKey);
    return Promise.resolve(found ?? null);
  }

  listSessions(userId: string, limit: number): Promise<Array<Session>> {
    const rows = [...this.sessions.values()]
      .filter((session) => session.ownerUserId === userId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id.localeCompare(a.id)));
    return Promise.resolve(rows.slice(0, limit));
  }

  getSession(id: string): Promise<Session | null> {
    const session = this.sessions.get(id);
    return Promise.resolve(session ? { ...session } : null);
  }

  /** Sessions with a run on the person's own key. The runs table is Core's, so a test fills this. */
  readonly ownKeySessions = new Set<string>();

  usedOwnKey(id: string): Promise<boolean> {
    return Promise.resolve(this.ownKeySessions.has(id));
  }

  deleteSession(id: string): Promise<void> {
    this.sessions.delete(id);
    const publish = this.publishes.get(id);
    if (publish?.objectKey) {this.purges.set(publish.objectKey, "");}
    this.publishes.delete(id);
    for (let i = this.actions.length - 1; i >= 0; i -= 1) {
      if (this.actions[i]?.sessionId === id) {this.actions.splice(i, 1);}
    }
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      if (this.messages[i]?.sessionId === id) {this.messages.splice(i, 1);}
    }
    for (let i = this.events.length - 1; i >= 0; i -= 1) {
      if (this.events[i]?.sessionId === id) {this.events.splice(i, 1);}
    }
    this.seq.delete(id);
    return Promise.resolve();
  }

  runningCounts(userId: string, since: string): Promise<{ mine: number; total: number }> {
    const running = [...this.sessions.values()].filter((session) => session.status === "running" && session.updatedAt > since);
    return Promise.resolve({ mine: running.filter((session) => session.ownerUserId === userId).length, total: running.length });
  }

  acquireRunSlots(holder: string, userId: string, caps: { perUser: number; total: number }, ttlMs: number): Promise<"ok" | "user" | "service"> {
    const now = Date.now();
    const mine = this.liveSlots(`code:user:${userId}`, now);
    const total = this.liveSlots("code:total", now);
    if (mine.size >= caps.perUser) {return Promise.resolve("user");}
    if (total.size >= caps.total) {return Promise.resolve("service");}
    const expiresAt = now + ttlMs;
    mine.set(holder, expiresAt);
    total.set(holder, expiresAt);
    return Promise.resolve("ok");
  }

  releaseRunSlots(holder: string, userId: string): Promise<void> {
    for (const scope of [`code:user:${userId}`, "code:total"]) {
      const rows = this.slots.get(scope);
      rows?.delete(holder);
      if (rows?.size === 0) {this.slots.delete(scope);}
    }
    return Promise.resolve();
  }

  private liveSlots(scope: string, now: number): Map<string, number> {
    let rows = this.slots.get(scope);
    if (!rows) {
      rows = new Map<string, number>();
      this.slots.set(scope, rows);
    }
    for (const [holder, expiresAt] of rows) {
      if (expiresAt <= now) {rows.delete(holder);}
    }
    return rows;
  }

  setModel(id: string, model: string, at: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.model = model;
      session.updatedAt = at;
    }
    return Promise.resolve();
  }

  setKeySource(id: string, keySource: KeySource, at: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.keySource = keySource;
      session.updatedAt = at;
    }
    return Promise.resolve();
  }

  setPrUrl(id: string, prUrl: string, at: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.prUrl = prUrl;
      session.updatedAt = at;
    }
    return Promise.resolve();
  }

  setStatus(id: string, status: SessionStatus, at: string, outcome?: SessionOutcome | null): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.status = status;
      session.updatedAt = at;
      if (outcome === null) {
        session.outcome = null;
        session.endedAt = null;
      } else if (outcome !== undefined) {
        session.outcome = outcome;
        session.endedAt = at;
      }
    }
    return Promise.resolve();
  }

  addMessage(row: { id: string; sessionId: string; role: MessageRole; body: string; at: string }): Promise<CodeMessage> {
    const message: CodeMessage = {
      id: row.id, sessionId: row.sessionId, role: row.role, body: row.body, createdAt: isoTimestamp(row.at),
    };
    this.messages.push(message);
    return Promise.resolve(message);
  }

  listMessages(sessionId: string, limit?: number): Promise<Array<CodeMessage>> {
    const rows = this.messages.filter((message) => message.sessionId === sessionId);
    if (limit === undefined) {return Promise.resolve(rows);}
    return Promise.resolve(rows.slice(-limit));
  }

  maxEventSeq(sessionId: string): Promise<number> {
    return Promise.resolve(this.seq.get(sessionId) ?? 0);
  }

  addEvent(row: { sessionId: string; kind: EventKind; payload: JsonObject; at: string }): Promise<CodeEvent> {
    const seq = (this.seq.get(row.sessionId) ?? 0) + 1;
    this.seq.set(row.sessionId, seq);
    const event: CodeEvent = {
      sessionId: row.sessionId, seq, kind: row.kind, payload: row.payload, createdAt: isoTimestamp(row.at),
    };
    this.events.push(event);
    return Promise.resolve(event);
  }

  eventsAfter(sessionId: string, seq: number, page?: EventPage): Promise<Array<CodeEvent>> {
    let rows = this.events.filter((event) => event.sessionId === sessionId && event.seq > seq);
    const before = page?.before;
    const limit = page?.limit;
    if (before !== undefined) {rows = rows.filter((event) => event.seq < before);}
    if (limit !== undefined) {rows = rows.slice(0, limit);}
    return Promise.resolve(rows);
  }

  recentEvents(sessionId: string, limit: number): Promise<Array<CodeEvent>> {
    const rows = this.events.filter((event) => event.sessionId === sessionId);
    return Promise.resolve(rows.slice(-limit));
  }

  getPublish(sessionId: string): Promise<Publish | null> {
    const found = this.publishes.get(sessionId);
    return Promise.resolve(found ? structuredClone(found) : null);
  }

  putPublish(row: Publish): Promise<void> {
    this.replacePublish(row);
    if (row.objectKey) {this.purges.delete(row.objectKey);}
    return Promise.resolve();
  }

  updatePublish(next: Publish, from: Array<PublishStatus>): Promise<boolean> {
    const current = this.publishes.get(next.sessionId);
    if (!current || current.id !== next.id || !from.includes(current.status)) {return Promise.resolve(false);}
    this.replacePublish(next);
    return Promise.resolve(true);
  }

  listActions(sessionId: string, status?: ActionStatus): Promise<Array<Action>> {
    const rows = this.actions.filter((row) => row.sessionId === sessionId && (!status || row.status === status));
    return Promise.resolve(rows.reverse().map((row) => structuredClone(row)));
  }

  getAction(sessionId: string, id: string): Promise<Action | null> {
    const found = this.actions.find((row) => row.sessionId === sessionId && row.id === id);
    return Promise.resolve(found ? structuredClone(found) : null);
  }

  insertAction(row: Action): Promise<void> {
    this.actions.push(structuredClone(row));
    return Promise.resolve();
  }

  updateAction(next: Action, from: Array<ActionStatus>): Promise<boolean> {
    const index = this.actions.findIndex((row) => row.id === next.id);
    const current = this.actions[index];
    if (!current || !from.includes(current.status)) {return Promise.resolve(false);}
    this.actions[index] = structuredClone(next);
    return Promise.resolve(true);
  }

  private replacePublish(row: Publish): void {
    const old = this.publishes.get(row.sessionId);
    if (old?.objectKey && old.objectKey !== row.objectKey) {this.purges.set(old.objectKey, "");}
    this.publishes.set(row.sessionId, structuredClone(row));
  }

  listInstalls(userId: string): Promise<Array<PluginInstall>> {
    const rows: Array<PluginInstall> = [];
    for (const row of this.installs.values()) {
      if (row.userId === userId) {rows.push({ ...row, config: { ...row.config }, grantedPermissions: [...row.grantedPermissions] });}
    }
    return Promise.resolve(rows);
  }

  getInstall(userId: string, pluginId: string): Promise<PluginInstall | null> {
    const row = this.installs.get(keyOf(userId, pluginId));
    return Promise.resolve(row ? { ...row, config: { ...row.config }, grantedPermissions: [...row.grantedPermissions] } : null);
  }

  insertInstall(row: { userId: string; pluginId: string; enabled: boolean; version: string; config: JsonObject; grantedPermissions: Array<string>; at: string }): Promise<void> {
    const key = keyOf(row.userId, row.pluginId);
    // A dismissal read earlier in the request can be stale. Check again at insert time.
    if (this.dismissals.has(key)) {return Promise.resolve();}
    if (!this.installs.has(key)) {
      this.installs.set(key, {
        userId: row.userId,
        pluginId: row.pluginId,
        enabled: row.enabled,
        version: row.version,
        config: { ...row.config },
        grantedPermissions: [...row.grantedPermissions],
        createdAt: isoTimestamp(row.at),
        updatedAt: isoTimestamp(row.at),
      });
    }
    return Promise.resolve();
  }

  setEnabled(userId: string, pluginId: string, enabled: boolean, at: string, grantedPermissions?: Array<string>): Promise<boolean> {
    const row = this.installs.get(keyOf(userId, pluginId));
    if (!row) {return Promise.resolve(false);}
    row.enabled = enabled;
    if (grantedPermissions) {row.grantedPermissions = [...grantedPermissions];}
    row.updatedAt = isoTimestamp(at);
    return Promise.resolve(true);
  }

  updateInstall(userId: string, pluginId: string, version: string, config: JsonObject, grantedPermissions: Array<string>, at: string): Promise<boolean> {
    const row = this.installs.get(keyOf(userId, pluginId));
    if (!row) {return Promise.resolve(false);}
    row.version = version;
    row.config = { ...config };
    row.grantedPermissions = [...grantedPermissions];
    row.updatedAt = isoTimestamp(at);
    return Promise.resolve(true);
  }

  removeInstall(userId: string, pluginId: string): Promise<void> {
    this.installs.delete(keyOf(userId, pluginId));
    return Promise.resolve();
  }

  recordInstallEvent(event: PluginInstallEvent): Promise<void> {
    this.installEvents.push({
      ...event,
      fromPermissions: event.fromPermissions ? [...event.fromPermissions] : null,
      toPermissions: event.toPermissions ? [...event.toPermissions] : null,
    });
    return Promise.resolve();
  }

  listDismissals(userId: string): Promise<Array<string>> {
    const prefix = `${userId}\0`;
    const ids: Array<string> = [];
    for (const item of this.dismissals) {
      if (item.startsWith(prefix)) {ids.push(item.slice(prefix.length));}
    }
    return Promise.resolve(ids);
  }

  dismiss(userId: string, pluginId: string, _at: string): Promise<void> {
    this.dismissals.add(keyOf(userId, pluginId));
    return Promise.resolve();
  }

  undismiss(userId: string, pluginId: string): Promise<void> {
    this.dismissals.delete(keyOf(userId, pluginId));
    return Promise.resolve();
  }

  insertAttachment(row: { id: string; ownerUserId: string; name: string; mediaType: string; kind: AttachmentMeta["kind"]; sizeBytes: number; objectKey: string; at: string }): Promise<AttachmentMeta> {
    const item: AttachmentMeta = {
      id: row.id, ownerUserId: row.ownerUserId, sessionId: null, messageId: null, name: row.name, mediaType: row.mediaType,
      kind: row.kind, sizeBytes: row.sizeBytes, objectKey: row.objectKey, createdAt: isoTimestamp(row.at),
    };
    this.attachments.set(row.id, item);
    this.purges.delete(row.objectKey);
    return Promise.resolve({ ...item });
  }

  private dropAttachment(id: string, item: AttachmentMeta): void {
    this.attachments.delete(id);
    this.purges.set(item.objectKey, "");
  }

  attachmentUsage(userId: string): Promise<{ files: number; bytes: number }> {
    const mine = [...this.attachments.values()].filter((item) => item.ownerUserId === userId);
    return Promise.resolve({ files: mine.length, bytes: mine.reduce((sum, item) => sum + item.sizeBytes, 0) });
  }

  deleteUnusedAttachments(userId: string, before: string): Promise<void> {
    for (const [id, item] of this.attachments) {
      if (item.ownerUserId === userId && !item.messageId && item.createdAt < before) {this.dropAttachment(id, item);}
    }
    return Promise.resolve();
  }

  findAttachments(userId: string, ids: Array<string>): Promise<Array<AttachmentMeta>> {
    return Promise.resolve(ids.flatMap((id) => {
      const item = this.attachments.get(id);
      return item?.ownerUserId === userId ? [{ ...item }] : [];
    }));
  }

  bindAttachments(sessionId: string, messageId: string, ids: Array<string>): Promise<number> {
    let bound = 0;
    for (const id of ids) {
      const item = this.attachments.get(id);
      if (item && !item.messageId) {
        item.sessionId = sessionId;
        item.messageId = messageId;
        bound += 1;
      }
    }
    return Promise.resolve(bound);
  }

  getAttachments(ids: Array<string>): Promise<Array<AttachmentMeta>> {
    return Promise.resolve(ids.flatMap((id) => {
      const item = this.attachments.get(id);
      return item ? [{ ...item }] : [];
    }));
  }

  deleteStaleAttachments(before: string): Promise<void> {
    for (const [id, item] of this.attachments) {
      if (!item.messageId && item.createdAt < before) {this.dropAttachment(id, item);}
    }
    return Promise.resolve();
  }

  queuePurge(objectKey: string, at: string): Promise<void> {
    if (!this.purges.has(objectKey)) {this.purges.set(objectKey, at);}
    return Promise.resolve();
  }

  pendingPurges(limit: number, before: string): Promise<Array<string>> {
    return Promise.resolve([...this.purges].flatMap(([key, at]) => (at < before ? [key] : [])).slice(0, limit));
  }

  clearPurges(keys: Array<string>): Promise<void> {
    for (const key of keys) {this.purges.delete(key);}
    return Promise.resolve();
  }

  sessionAttachments(sessionId: string): Promise<Array<AttachmentMeta>> {
    return Promise.resolve([...this.attachments.values()].flatMap((item) =>
      item.sessionId === sessionId && item.messageId ? [{ ...item }] : []));
  }
}
