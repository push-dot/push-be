import assert from "node:assert/strict";
import { test } from "node:test";

import { clockIn, dayStart, momentOf } from "../src/zone.ts";

const SEOUL = "Asia/Seoul";
const NEW_YORK = "America/New_York";
const KOLKATA = "Asia/Kolkata";

const roundTrip = (iso: string, zone: string): void => {
  const at = new Date(iso);
  assert.equal(momentOf(clockIn(at, zone), zone).toISOString(), at.toISOString());
};

test("clockIn, momentOf and dayStart follow Seoul, New York and Kolkata", () => {
  const seoul = new Date("2027-01-11T03:15:00.000Z");
  assert.equal(clockIn(seoul, SEOUL).toISOString(), "2027-01-11T12:15:00.000Z");
  assert.equal(dayStart(seoul, SEOUL).toISOString(), "2027-01-10T15:00:00.000Z");
  roundTrip(seoul.toISOString(), SEOUL);

  const january = new Date("2027-01-11T13:15:00.000Z");
  assert.equal(clockIn(january, NEW_YORK).toISOString(), "2027-01-11T08:15:00.000Z");
  assert.equal(dayStart(january, NEW_YORK).toISOString(), "2027-01-11T05:00:00.000Z");
  roundTrip(january.toISOString(), NEW_YORK);

  const july = new Date("2027-07-11T12:15:00.000Z");
  assert.equal(clockIn(july, NEW_YORK).toISOString(), "2027-07-11T08:15:00.000Z");
  assert.equal(dayStart(july, NEW_YORK).toISOString(), "2027-07-11T04:00:00.000Z");
  roundTrip(july.toISOString(), NEW_YORK);

  const spring = new Date("2027-03-14T15:00:00.000Z");
  assert.equal(clockIn(spring, NEW_YORK).toISOString(), "2027-03-14T11:00:00.000Z");
  assert.equal(dayStart(spring, NEW_YORK).toISOString(), "2027-03-14T05:00:00.000Z");
  assert.equal(dayStart(spring, NEW_YORK, 1).toISOString(), "2027-03-15T04:00:00.000Z");
  assert.equal(dayStart(spring, NEW_YORK, 1).getTime() - dayStart(spring, NEW_YORK).getTime(), 23 * 60 * 60 * 1000);
  roundTrip(spring.toISOString(), NEW_YORK);

  const fall = new Date("2027-11-07T18:00:00.000Z");
  assert.equal(clockIn(fall, NEW_YORK).toISOString(), "2027-11-07T13:00:00.000Z");
  assert.equal(dayStart(fall, NEW_YORK).toISOString(), "2027-11-07T04:00:00.000Z");
  assert.equal(dayStart(fall, NEW_YORK, 1).toISOString(), "2027-11-08T05:00:00.000Z");
  assert.equal(dayStart(fall, NEW_YORK, 1).getTime() - dayStart(fall, NEW_YORK).getTime(), 25 * 60 * 60 * 1000);
  roundTrip(fall.toISOString(), NEW_YORK);

  const kolkata = new Date("2027-01-11T03:15:00.000Z");
  assert.equal(clockIn(kolkata, KOLKATA).toISOString(), "2027-01-11T08:45:00.000Z");
  assert.equal(dayStart(kolkata, KOLKATA).toISOString(), "2027-01-10T18:30:00.000Z");
  roundTrip(kolkata.toISOString(), KOLKATA);
});
