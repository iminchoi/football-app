import assert from "node:assert/strict";
import { it } from "node:test";
import { getMatchDateRange, isInMatchDateRange } from "../src/lib/matchDateRange.ts";
import { toKstDateStr } from "../src/lib/matchSync.ts";

it("covers 60 days before and 30 days after today, across months, years, and leap days", () => {
  assert.deepEqual(getMatchDateRange("2026-12-27"), { first: "2026-10-28", last: "2027-01-26" });
  assert.deepEqual(getMatchDateRange("2028-02-10"), { first: "2027-12-12", last: "2028-03-11" });
  const dates = ["2026-10-27", "2026-10-28", "2026-12-27", "2027-01-26", "2027-01-27"];
  assert.deepEqual(
    dates.map((date) => isInMatchDateRange(date, "2026-12-27")),
    [false, true, true, true, false]
  );
});

it("counts from the date in Korea, whatever the time zone of the device", () => {
  const timeZone = process.env.TZ;
  try {
    for (const zone of ["Asia/Seoul", "America/Los_Angeles", "Pacific/Kiritimati", "UTC"]) {
      process.env.TZ = zone;
      assert.equal(toKstDateStr(new Date("2026-12-26T14:59:59.999Z")), "2026-12-26", zone);
      assert.equal(toKstDateStr(new Date("2026-12-26T15:00:00Z")), "2026-12-27", zone);
    }
  } finally {
    if (timeZone === undefined) delete process.env.TZ;
    else process.env.TZ = timeZone;
  }
});
