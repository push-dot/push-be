// Whether pictures are read. core-api and code-api both read this file, so it imports nothing.
// The AI service has the same rule in app/ingest/picture_from.py; db/tests/picture-reader-from-cases.json holds both to it.
// A store turns its gate on one minute early (pictureReaderDue). The reader itself turns on at 00:00 KST.

/** How early a picture is read, so a clock a few seconds ahead cannot store it unread. */
export const PICTURE_READER_LEAD_MS = 60_000;

const isDay = (day: string): boolean => {
  const time = Date.parse(`${day}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(time) && new Date(time).toISOString().startsWith(day);
};

/** 00:00 KST of a real day, or null. */
const pictureDay = (value: string | undefined): number | null => {
  const day = (value ?? "").trim();
  if (!isDay(day)) {return null;}
  const start = Date.parse(`${day}T00:00:00+09:00`);
  return Number.isNaN(start) ? null : start;
};

/** True from 00:00 KST of the day. Empty, not a date, or still ahead is false. */
export const pictureReaderOn = (value: string | undefined, now: Date = new Date()): boolean => {
  const start = pictureDay(value);
  return start !== null && now.getTime() >= start;
};

/** True from one minute before the day. */
export const pictureReaderDue = (value: string | undefined, now: Date = new Date()): boolean => {
  const start = pictureDay(value);
  return start !== null && now.getTime() >= start - PICTURE_READER_LEAD_MS;
};
