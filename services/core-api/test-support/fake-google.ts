import { readFileSync } from "node:fs";

import { parseJson } from "./recorder.ts";

export type FakeGoogleMessage = {
  id: string;
  threadId: string;
  sender: string;
  subject: string;
  snippet: string;
  internalDate: string;
  labels: Array<string>;
  bodyData: string;
};

export type FakeGoogleEvent = {
  id: string;
  status: string;
  summary: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
};

export type FakeGoogleFixtures = {
  profile: { emailAddress: string; historyId: string };
  messages: Array<FakeGoogleMessage>;
  calendar: { nextSyncToken: string; events: Array<FakeGoogleEvent> };
};

export type FakeGoogleRequest = { method: string; url: string; body: string };

export type FakeGoogleOptions = {
  revokeStatus?: number;
  revokeBody?: unknown;
};

export type FakeGoogle = {
  fetch: typeof fetch;
  requests: Array<FakeGoogleRequest>;
  fixtures: FakeGoogleFixtures;
  /** Tests set this to make /revoke answer another status. */
  revokeStatus: number;
  revokeBody: unknown;
};

export const loadFakeGoogleFixtures = (): FakeGoogleFixtures =>
  parseJson<FakeGoogleFixtures>(
    readFileSync(new URL("./fake-google/fixtures.json", import.meta.url), "utf8"),
  );

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

const header = (name: string, value: string) => ({ name, value });

const messageHeaders = (message: FakeGoogleMessage) => [
  header("From", message.sender),
  header("Subject", message.subject),
  header("Date", new Date(Number(message.internalDate)).toUTCString()),
];

const messageMeta = (message: FakeGoogleMessage) => ({
  id: message.id,
  threadId: message.threadId,
  snippet: message.snippet,
  internalDate: message.internalDate,
  payload: { headers: messageHeaders(message) },
});

const messageFull = (message: FakeGoogleMessage) => ({
  ...messageMeta(message),
  payload: {
    mimeType: "text/plain",
    headers: messageHeaders(message),
    body: { data: message.bodyData },
  },
});

const gmailList = (fixtures: FakeGoogleFixtures, url: URL): Response => {
  const max = Math.max(1, Math.min(100, Number(url.searchParams.get("maxResults") ?? 25)));
  const page = Math.max(0, Number(url.searchParams.get("pageToken") ?? 0));
  const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  const found = fixtures.messages.filter((message) =>
    !q || `${message.sender} ${message.subject} ${message.snippet}`.toLowerCase().includes(q));
  const slice = found.slice(page * max, page * max + max);
  const base = {
    messages: slice.map((message) => ({ id: message.id, threadId: message.threadId })),
    historyId: fixtures.profile.historyId,
  };
  const body = (page + 1) * max < found.length
    ? { ...base, nextPageToken: String(page + 1) }
    : base;
  return json(body);
};

const gmailMessage = (fixtures: FakeGoogleFixtures, id: string, url: URL): Response => {
  const message = fixtures.messages.find((item) => item.id === id);
  if (!message) {return json({ error: { code: 404, message: "not found" } }, 404);}
  return json(url.searchParams.get("format") === "full" ? messageFull(message) : messageMeta(message));
};

const calendarEvents = (fixtures: FakeGoogleFixtures, url: URL): Response => {
  const sync = url.searchParams.get("syncToken");
  if (sync && sync !== fixtures.calendar.nextSyncToken) {
    return json({ error: { code: 410, message: "sync token expired" } }, 410);
  }
  const timeMin = Date.parse(url.searchParams.get("timeMin") ?? "") || Number.NEGATIVE_INFINITY;
  const timeMax = Date.parse(url.searchParams.get("timeMax") ?? "") || Number.POSITIVE_INFINITY;
  const items = fixtures.calendar.events.filter((event) => {
    const start = Date.parse(event.start.dateTime ?? event.start.date ?? "");
    return start >= timeMin && start <= timeMax;
  });
  const max = Math.max(1, Math.min(100, Number(url.searchParams.get("maxResults") ?? 2500)));
  const page = Math.max(0, Number(url.searchParams.get("pageToken") ?? 0));
  const slice = items.slice(page * max, page * max + max);
  const more = (page + 1) * max < items.length;
  return json(more
    ? { items: slice, nextPageToken: String(page + 1) }
    : { items: slice, nextSyncToken: fixtures.calendar.nextSyncToken });
};

const fakeFetch = (fake: FakeGoogle) => async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  fake.requests.push({ method, url: url.href, body: typeof init?.body === "string" ? init.body : "" });
  if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
    return json({
      access_token: "fake-access-token",
      refresh_token: "fake-refresh-token",
      expires_in: 3600,
      scope: "gmail.readonly calendar.events",
    });
  }
  if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/revoke") {
    return json(fake.revokeBody, fake.revokeStatus);
  }
  if (url.hostname === "gmail.googleapis.com") {
    if (url.pathname === "/gmail/v1/users/me/messages") {return gmailList(fake.fixtures, url);}
    const match = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(url.pathname);
    if (match) {return gmailMessage(fake.fixtures, decodeURIComponent(match[1]), url);}
    if (url.pathname === "/gmail/v1/users/me/profile") {return json(fake.fixtures.profile);}
  }
  if (url.hostname === "www.googleapis.com" && url.pathname === "/calendar/v3/calendars/primary/events") {
    return calendarEvents(fake.fixtures, url);
  }
  return json({ error: { code: 404, message: `no fake route for ${method} ${url.href}` } }, 404);
};

/**
 * X-18: a Korean mailbox and calendar behind the same URLs the Google clients call.
 * No server, no credentials: pass `fake.fetch` as `deps.fetch` (or `fetch` in a test).
 */
export const fakeGoogle = (
  fixtures: FakeGoogleFixtures = loadFakeGoogleFixtures(),
  options: FakeGoogleOptions = {},
): FakeGoogle => {
  const fake: FakeGoogle = {
    fetch: undefined as unknown as typeof fetch,
    requests: [],
    fixtures,
    revokeStatus: options.revokeStatus ?? 200,
    revokeBody: options.revokeBody ?? {},
  };
  fake.fetch = fakeFetch(fake);
  return fake;
};