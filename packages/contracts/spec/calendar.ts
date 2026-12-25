import type { Route } from "./shared.ts";
import {
  get, post, patch, del, ref, nullable, obj, closed, arr, str, int, num, bool, uuid, dateTime, enumOf, body, ok, okPage, noContent,
  pathParam, query, pageParams,
} from "./shared.ts";
import { expectedRevision, id } from "./documents.ts";

const calendarType =enumOf("INTERVIEW", "DEADLINE", "FOLLOW_UP", "CUSTOM", "COFFEE_CHAT");
const key = pathParam("key", str);

export const routes: Array<Route> = [
  get("core", "/api/v1/experiments/{key}/assignment", {
    tag: "experiments",
    summary: "Get or create the caller's experiment assignment",
    description: "An ended experiment returns variants[0] with enrolled true and createdAt equal to the request time, and stores no row. Exclusion returns the same shape with enrolled false, also unsaved. Otherwise this gets or creates the stored assignment.",
    params: [key],
    responses: { 200: ok(obj({ experimentKey: str, variant: str, enrolled: bool, createdAt: dateTime })) },
  }),
  post("core", "/api/v1/experiments/{key}/events", {
    tag: "experiments",
    summary: "Record an experiment event",
    description: "Not stored when the caller is not enrolled (exclusion group); still returns recorded true.",
    params: [key],
    body: body(closed({ event: { type: "string", minLength: 1, maxLength: 100 } })),
    responses: { 201: ok(obj({ recorded: { type: "boolean", const: true } }), "Created") },
  }),
  get("core", "/api/v1/experiments/{key}/results", {
    tag: "experiments",
    summary: "Get exposure/conversion results per variant",
    params: [key],
    responses: {
      200: ok(obj({
        key: str,
        status: str,
        variants: arr(obj({ variant: str, exposed: int, converted: int, rate: num })),
      })),
    },
  }),
  get("core", "/api/v1/experiments/{key}/stats", {
    tag: "experiments",
    summary: "Get event counts per variant",
    params: [key],
    responses: {
      200: ok(obj({
        key: str,
        status: str,
        variants: { type: "object", description: "variant to {event: count}", additionalProperties: { type: "object", additionalProperties: int } },
      })),
    },
  }),
  get("core", "/api/v1/calendar/events", {
    tag: "calendar",
    summary: "List calendar events in a time range",
    description: "Filters by startsAt within [from, to]; range at most 366 days. Ordered by createdAt desc. A week is this range with from and to set to that week. Server order stays createdAt. The client sorts by startsAt. Badge text is client-only: DEADLINE 마감, INTERVIEW 면접, COFFEE_CHAT 커피챗, FOLLOW_UP 후속, CUSTOM 직접 추가. The subline is the client-formatted time plus location.",
    params: [
      { name: "from", in: "query", required: true, schema: dateTime },
      { name: "to", in: "query", required: true, schema: dateTime },
      query("applicationId", uuid),
      ...pageParams,
    ],
    responses: { 200: okPage(ref("CalendarEvent")) },
  }),
  post("core", "/api/v1/calendar/events", {
    tag: "calendar",
    summary: "Create a calendar event",
    body: body(obj({
      type: calendarType,
      title: { type: "string", minLength: 1, maxLength: 300 },
      startsAt: dateTime,
      endsAt: { ...dateTime, description: "Must be after startsAt" },
      timeZone: { type: "string", default: "UTC", description: "IANA time zone" },
      notes: str,
      remindAt: nullable(dateTime),
      location: nullable({ type: "string", maxLength: 200 }),
      applicationId: nullable(uuid),
    }, ["type", "title", "startsAt", "endsAt"])),
    responses: { 201: ok(ref("CalendarEvent"), "Created") },
  }),
  patch("core", "/api/v1/calendar/events/{id}", {
    tag: "calendar",
    summary: "Update a calendar event",
    description: "Null or missing fields are left unchanged.",
    params: [id],
    body: body(obj({
      expectedRevision: int,
      title: nullable({ type: "string", minLength: 1, maxLength: 300 }),
      startsAt: nullable(dateTime),
      endsAt: nullable(dateTime),
      timeZone: nullable(str),
      notes: nullable(str),
      location: nullable({ type: "string", maxLength: 200 }),
    }, ["expectedRevision"])),
    responses: { 200: ok(ref("CalendarEvent")) },
  }),
  del("core", "/api/v1/calendar/events/{id}", {
    tag: "calendar",
    summary: "Delete a calendar event",
    description: "Requires a JSON body with expectedRevision.",
    params: [id],
    body: body(expectedRevision),
    responses: { 204: noContent },
  }),
];

export const schemas = {
  CalendarEvent: obj({
    id: uuid,
    revision: int,
    applicationId: nullable(uuid),
    type: calendarType,
    title: str,
    startsAt: dateTime,
    endsAt: dateTime,
    timeZone: str,
    source: { type: "string", description: "LOCAL, GOOGLE, or POSTING. POSTING is a posting deadline the server added when the user bookmarked or applied: one DEADLINE event per posting, 23:59 on the deadline day (Asia/Seoul), removed on un-bookmark unless applied" },
    externalId: nullable(str),
    notes: str,
    remindAt: nullable(dateTime),
    location: nullable({ type: "string", maxLength: 200 }),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
};
