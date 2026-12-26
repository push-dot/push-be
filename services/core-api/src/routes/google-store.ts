import { maskSensitiveNumbers } from "../../../../packages/contracts/src/sensitive-numbers.ts";
import { query } from "../db.ts";
import { formatJsonTimestamp } from "../time.ts";
import type { Ctx } from "../types.ts";

export const GM_COLS = "id, user_id, external_id, thread_id, application_id, sender, subject, snippet, received_at, created_at";
export const EVENT_COLS = "id, user_id, revision, application_id, type, title, starts_at, ends_at, time_zone, source, external_id, notes, created_at, updated_at";
export type MessageMeta = { id: string; threadId: string; sender: string; subject: string; snippet: string; receivedAt: string | null };
export type GoogleEvent = { id: string; status: string; summary: string; timeZone: string; startsAt: string | null; endsAt: string | null };

/** Last occurrence wins, as the old one-row-at-a-time upserts did; one statement cannot touch a row twice. */
const lastById = <T extends { id: string }>(items: Array<T>): Array<T> => [...new Map(items.map((item) => [item.id, item])).values()];

const SYNC_SQL = `WITH msg AS (
    INSERT INTO google_messages (${GM_COLS})
    SELECT m.id, $1, m.external_id, m.thread_id, NULL, m.sender, m.subject, m.snippet, m.received_at, $2
    FROM jsonb_to_recordset($3::jsonb) AS m(id uuid, external_id text, thread_id text, sender text, subject text, snippet text, received_at timestamptz)
    ON CONFLICT (user_id, external_id) DO UPDATE SET thread_id = EXCLUDED.thread_id, sender = EXCLUDED.sender, subject = EXCLUDED.subject, snippet = EXCLUDED.snippet, received_at = EXCLUDED.received_at
  ), kept AS (
    -- Stored already, sent without a readable time: the stored time stays, and the sync has still seen the event.
    UPDATE calendar_events SET updated_at = $2 WHERE user_id = $1 AND source = 'GOOGLE'
      AND external_id IN (SELECT jsonb_array_elements_text($6::jsonb))
  ), gone AS (
    DELETE FROM calendar_events WHERE $4::boolean AND user_id = $1 AND source = 'GOOGLE' AND updated_at < $2
      AND external_id NOT IN (SELECT e.external_id FROM jsonb_to_recordset($5::jsonb) AS e(external_id text))
      AND external_id NOT IN (SELECT jsonb_array_elements_text($6::jsonb))
  )
  INSERT INTO calendar_events (${EVENT_COLS})
  SELECT e.id, $1, 1, NULL, 'CUSTOM', e.title, e.starts_at, e.ends_at, e.time_zone, 'GOOGLE', e.external_id, '', $2, $2
  FROM jsonb_to_recordset($5::jsonb) AS e(id uuid, title text, starts_at timestamptz, ends_at timestamptz, time_zone text, external_id text)
  ON CONFLICT (user_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET title = EXCLUDED.title, starts_at = EXCLUDED.starts_at, ends_at = EXCLUDED.ends_at, time_zone = EXCLUDED.time_zone, notes = '',
    revision = calendar_events.revision + CASE WHEN (calendar_events.title, calendar_events.starts_at, calendar_events.ends_at, calendar_events.time_zone)
      IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.starts_at, EXCLUDED.ends_at, EXCLUDED.time_zone) THEN 1 ELSE 0 END,
    updated_at = EXCLUDED.updated_at`;

/** Every synced message and event in one round trip instead of one per row. `whole`: stored Google events that are not in `events` go. */
export const persistSync = async (ctx: Ctx, messages: Array<MessageMeta>, events: Array<GoogleEvent>, now: string | null, whole: boolean): Promise<void> => {
  const rows = lastById(messages).map((m) => ({
    id: crypto.randomUUID(), external_id: m.id, thread_id: m.threadId, sender: m.sender, subject: maskSensitiveNumbers(m.subject), snippet: maskSensitiveNumbers(m.snippet), received_at: m.receivedAt,
  }));
  const latest = lastById(events);
  const upserts = [];
  const unread: Array<string> = [];
  for (const ev of latest) {
    if (ev.status === "cancelled") {continue;}
    if (ev.startsAt === null) {unread.push(ev.id); continue;}
    const start = Date.parse(ev.startsAt);
    upserts.push({
      id: crypto.randomUUID(), title: maskSensitiveNumbers(ev.summary), starts_at: ev.startsAt, time_zone: ev.timeZone || "UTC", external_id: ev.id,
      ends_at: ev.endsAt !== null && Date.parse(ev.endsAt) > start ? ev.endsAt : formatJsonTimestamp(new Date(start + 3_600_000)),
    });
  }
  if (unread.length > 0) {console.error(`calendar events left out, no readable time: ${unread.length}`);}
  await query(ctx.deps.query, SYNC_SQL, [ctx.user.id, now, JSON.stringify(rows), whole, JSON.stringify(upserts), JSON.stringify(unread)]);
};
