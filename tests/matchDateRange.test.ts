import assert from "node:assert/strict";
import { it } from "node:test";
import { getMatchDateRange, isInMatchDateRange } from "../src/lib/matchDateRange.ts";

it("covers 60 days before and 30 days after today, across months, years, and leap days", () => {
  assert.deepEqual(getMatchDateRange("2026-12-27"), { first: "2026-10-28", last: "2027-01-26" });
  assert.deepEqual(getMatchDateRange("2028-02-10"), { first: "2027-12-12", last: "2028-03-11" });
  const dates = ["2026-10-27", "2026-10-28", "2026-12-27", "2027-01-26", "2027-01-27"];
  assert.deepEqual(
    dates.map((date) => isInMatchDateRange(date, "2026-12-27")),
    [false, true, true, true, false]
  );
});
