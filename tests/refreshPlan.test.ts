import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canChangeNow,
  getDateListTtlMs,
  getIdleDetailTtlMs,
  getLiveRefreshMs,
  isListDue,
  isDetailExpected,
  listDueFixtureIds,
  rememberAttempt,
} from "../src/lib/providers/refreshPlan.ts";
import type { Match } from "../src/types/index.ts";
import { referenceMatch } from "./support/matchPricingFixture.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 31, 20);

const at = (kickoffMs: number, overrides: Partial<Match> = {}): Match =>
  referenceMatch({
    id: "af-7",
    status: "LIVE",
    rawStatus: "2H",
    providerStatus: "2H",
    utcDate: new Date(kickoffMs).toISOString(),
    ...overrides,
  });
const upcoming = (kickoffMs: number, providerStatus = "NS") =>
  at(kickoffMs, { status: "UPCOMING", rawStatus: "SCHEDULED", providerStatus });

test("the pace follows the calls left for the day", () => {
  for (const [remaining, expected] of [
    [null, 18 * SECOND],
    [1_500, 18 * SECOND],
    [1_499, 35 * SECOND],
    [500, 35 * SECOND],
    [499, 60 * SECOND],
    [1, 60 * SECOND],
    [0, null],
  ] as const) {
    assert.equal(getLiveRefreshMs(remaining), expected, String(remaining));
  }
});

test("a list is good for longer the further its date is away", () => {
  for (const [date, expected] of [
    ["2026-11-01", 6 * HOUR],
    ["2026-12-29", 6 * HOUR],
    ["2026-12-30", 5 * MINUTE],
    ["2026-12-31", 5 * MINUTE],
    ["2027-01-01", HOUR],
    ["2027-01-02", 6 * HOUR],
    ["2027-01-30", 6 * HOUR],
  ] as const) {
    assert.equal(getDateListTtlMs(date, "2026-12-31"), expected, date);
  }
});

test("the detail of a match that does not run is good for 6 hours, near its kickoff for 5 minutes", () => {
  const interrupted = (kickoffMs: number) =>
    at(kickoffMs, { rawStatus: "SUSPENDED", providerStatus: "INT" });
  for (const [name, match, expected] of [
    ["more than 2 hours ahead", upcoming(NOW + 2 * HOUR + 1), 6 * HOUR],
    ["2 hours ahead", upcoming(NOW + 2 * HOUR), 5 * MINUTE],
    ["late", upcoming(NOW - 4 * HOUR), 5 * MINUTE],
    ["never started", upcoming(NOW - 4 * HOUR - 1), 6 * HOUR],
    ["unknown kickoff", { ...upcoming(NOW), utcDate: undefined }, 6 * HOUR],
    ...["TBD", "PST", "CANC", "ABD"].flatMap((status) =>
      [NOW - 72 * HOUR, NOW, NOW + HOUR].map(
        (kickoffMs) => [status, upcoming(kickoffMs, status), 6 * HOUR] as const
      )
    ),
    ["interrupted", interrupted(NOW - 6 * HOUR), 5 * MINUTE],
    ["interrupted for days", interrupted(NOW - 6 * HOUR - 1), 6 * HOUR],
    ["running", at(NOW - 6 * HOUR), null],
    ["running for too long", at(NOW - 6 * HOUR - 1), 5 * MINUTE],
    ["running since an unknown time", at(NOW, { utcDate: undefined }), null],
    ["finished", at(NOW - 3 * HOUR, { status: "FT", rawStatus: "FINISHED" }), null],
  ] as const) {
    assert.equal(getIdleDetailTtlMs(match, NOW), expected, name);
  }
});

test("a detail has something to show from 2 hours before the kickoff", () => {
  for (const [name, match, expected] of [
    ["more than 2 hours ahead", upcoming(NOW + 2 * HOUR + 1), false],
    ["2 hours ahead", upcoming(NOW + 2 * HOUR), true],
    ["late", upcoming(NOW - HOUR), true],
    ["never started", upcoming(NOW - 4 * HOUR - 1), true],
    ...["TBD", "PST", "CANC", "ABD"].map(
      (status) => [status, upcoming(NOW + HOUR, status), false] as const
    ),
    ["running", at(NOW - HOUR), true],
    ["abandoned", at(NOW - 9 * HOUR, { rawStatus: "SUSPENDED", providerStatus: "ABD" }), true],
    ["finished", at(NOW - 30 * HOUR, { status: "FT", rawStatus: "FINISHED" }), true],
  ] as const) {
    assert.equal(isDetailExpected(match, NOW), expected, name);
  }
});

test("a running match can change, unless it is stuck in the feed", () => {
  for (const rawStatus of ["1H", "HT", "2H", "ET", "BT", "P"]) {
    assert.equal(canChangeNow(at(NOW - HOUR, { rawStatus, providerStatus: rawStatus }), NOW), true, rawStatus);
  }
  assert.equal(canChangeNow(at(NOW - 6 * HOUR), NOW), true);
  assert.equal(canChangeNow(at(NOW - 6 * HOUR - 1), NOW), false);
  assert.equal(canChangeNow(at(NOW, { utcDate: undefined }), NOW), true, "unknown kickoff");
});

test("an interrupted or finished match does not change by the minute", () => {
  assert.equal(
    canChangeNow(at(NOW - HOUR, { rawStatus: "SUSPENDED", providerStatus: "INT" }), NOW),
    false
  );
  assert.equal(canChangeNow(at(NOW - HOUR, { status: "FT", rawStatus: "FINISHED" }), NOW), false);
});

test("an upcoming match can change from a minute before its kickoff to four hours after", () => {
  assert.equal(canChangeNow(upcoming(NOW + MINUTE), NOW), true);
  assert.equal(canChangeNow(upcoming(NOW + MINUTE + 1), NOW), false);
  assert.equal(canChangeNow(upcoming(NOW - 4 * HOUR), NOW), true);
  assert.equal(canChangeNow(upcoming(NOW - 4 * HOUR - 1), NOW), false);
  assert.equal(canChangeNow({ ...upcoming(NOW), utcDate: undefined }, NOW), false);
  for (const status of ["TBD", "PST", "CANC", "ABD"]) {
    assert.equal(canChangeNow(upcoming(NOW, status), NOW), false, status);
  }
});

test("a match is due when both its data and the last attempt are old enough", () => {
  const list = [
    { ...at(NOW - HOUR), id: "af-1", detailFetchedAtMs: NOW - 18 * SECOND },
    { ...at(NOW - HOUR), id: "af-2", detailFetchedAtMs: NOW - 18 * SECOND + 1 },
    { ...at(NOW - HOUR), id: "af-3" },
    { ...at(NOW - HOUR), id: "af-4" },
    { ...at(NOW - HOUR), id: "fd-5" },
    { ...at(NOW - HOUR, { status: "FT", rawStatus: "FINISHED" }), id: "af-6" },
  ];
  const attempts = new Map([
    [1, NOW - 20 * SECOND],
    [4, NOW - 5 * SECOND],
  ]);
  assert.deepEqual(listDueFixtureIds(list, NOW, 18 * SECOND, attempts), [1, 3]);
});

test("a list is due when it expires; the one of the previous day only while it can change", () => {
  const finished = at(NOW - 3 * HOUR, { status: "FT", rawStatus: "FINISHED", detailFetched: true });
  const running = at(NOW - HOUR);
  const postponed = upcoming(NOW - 5 * HOUR, "PST");
  const list = (matches: Match[], expiresAtMs: number | null = NOW) => ({ matches, expiresAtMs });

  assert.equal(isListDue(list([running]), NOW), true);
  assert.equal(isListDue(list([running], NOW + 1), NOW), false);
  assert.equal(isListDue(list([running], null), NOW), false, "kept for good");
  assert.equal(isListDue(list([finished, postponed]), NOW), true);

  const whileActive = { onlyWhileActive: true };
  assert.equal(isListDue(list([finished, running]), NOW, whileActive), true);
  assert.equal(isListDue(list([finished, postponed]), NOW, whileActive), false);
  assert.equal(isListDue(list([{ ...finished, detailFetched: undefined }]), NOW, whileActive), true);
});

test("forgets failed requests after a minute", () => {
  const attempts = new Map([
    [1, NOW - MINUTE],
    [2, NOW - MINUTE + 1],
    [3, NOW - 10],
  ]);
  rememberAttempt(attempts, 3, NOW);
  assert.deepEqual([...attempts], [[2, NOW - MINUTE + 1], [3, NOW]]);
  for (let id = 0; id < 5_000; id += 1) rememberAttempt(attempts, id, NOW + id * SECOND);
  assert.equal(attempts.size, 60);
});
