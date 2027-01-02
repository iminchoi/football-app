/** Which stored match data has to be requested again, and how often. Pure rules. */
import { resolveMatchClock, SUSPENDED_RAW_STATUS } from "../matchSync.ts";
import type { Match } from "../../types/index.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** How long an unfinished date list is good, by how far its date is away. */
export const DATE_LIST_TTL_MS = {
  /** Today and yesterday; for any date while details of its matches could not be loaded. */
  NEAR: 5 * MINUTE_MS,
  TOMORROW: HOUR_MS,
  FAR: 6 * HOUR_MS,
} as const;

/** How long a detail is good while its match does not run. */
export const IDLE_DETAIL_TTL_MS = {
  /** Around the kickoff, when the lineups come out, and for an interrupted or stuck match. */
  NEAR: 5 * MINUTE_MS,
  FAR: 6 * HOUR_MS,
} as const;
/** Lineups come out within the last hour or so before kickoff. */
const LINEUPS_BEFORE_KICKOFF_MS = 2 * HOUR_MS;

/**
 * With no calls left, one call is made after this time. The provider gives new calls at a
 * reset or with a larger plan, and only an answer can report them.
 */
export const QUOTA_PROBE_MS = 20 * MINUTE_MS;

/** The longest wait before a detail that could not be loaded is requested again. */
export const DETAIL_RETRY_MS = MINUTE_MS;

const BEFORE_KICKOFF_MS = MINUTE_MS;
/** A kickoff that the feed still lists as upcoming after this long was missed or called off. */
const AFTER_KICKOFF_MS = 4 * HOUR_MS;
/** A match that the feed still lists as running after this long is stuck there. */
const LONGEST_MATCH_MS = 6 * HOUR_MS;
/** Not started, and the kickoff time says nothing about when it will. */
const NOT_SCHEDULED: ReadonlySet<string> = new Set(["TBD", "PST", "CANC", "ABD"]);

/** Whether `match` has not started and will do so at its kickoff time. */
export const isScheduled = (match: Match): boolean =>
  resolveMatchClock(match).isUpcoming && !NOT_SCHEDULED.has(match.providerStatus ?? "");

/** `date` and `today` are KST dates (`YYYY-MM-DD`). */
export function getDateListTtlMs(date: string, today: string): number {
  const daysAhead = (Date.parse(date) - Date.parse(today)) / DAY_MS;
  if (Math.abs(daysAhead) >= 2) return DATE_LIST_TTL_MS.FAR;
  return daysAhead === 1 ? DATE_LIST_TTL_MS.TOMORROW : DATE_LIST_TTL_MS.NEAR;
}

/**
 * Time between two requests for a running match, by the calls left for the day; null stops
 * them. The fastest pace is a little under the browser's 20 seconds: with 20 on both sides, a
 * poll that arrives a moment early gets the old answer, and the real pace becomes 40 seconds.
 */
export function getLiveRefreshMs(remainingCalls: number | null): number | null {
  if (remainingCalls === null || remainingCalls >= 1_500) return 18_000;
  if (remainingCalls >= 500) return 35_000;
  return remainingCalls > 0 ? MINUTE_MS : null;
}

/** Whether the match may change from minute to minute: it runs, or its kickoff is around now. */
export function canChangeNow(match: Match, nowMs: number): boolean {
  const { isLive } = resolveMatchClock(match);
  const sinceKickoffMs = nowMs - Date.parse(match.utcDate ?? "");
  if (isLive) {
    // An interrupted match can stay so for hours; the date list shows when it goes on.
    return match.rawStatus !== SUSPENDED_RAW_STATUS && !(sinceKickoffMs > LONGEST_MATCH_MS);
  }
  return (
    isScheduled(match) &&
    sinceKickoffMs >= -BEFORE_KICKOFF_MS &&
    sinceKickoffMs <= AFTER_KICKOFF_MS
  );
}

/**
 * How long the detail of `match` is good, seen at `nowMs`; null for a running or finished one,
 * which has its own rules, unless it runs for longer than a match can. A match that is called
 * off, has no time yet, or never started gets no lineups, whenever its kickoff is.
 */
export function getIdleDetailTtlMs(match: Match, nowMs: number): number | null {
  const { isLive, isUpcoming } = resolveMatchClock(match);
  const sinceKickoffMs = nowMs - Date.parse(match.utcDate ?? "");
  const isTooLong = sinceKickoffMs > LONGEST_MATCH_MS;
  if (isLive && match.rawStatus === SUSPENDED_RAW_STATUS) {
    return isTooLong ? IDLE_DETAIL_TTL_MS.FAR : IDLE_DETAIL_TTL_MS.NEAR;
  }
  // Stuck in the feed, or an interrupted match that goes on the next day.
  if (isLive && isTooLong) return IDLE_DETAIL_TTL_MS.NEAR;
  if (!isUpcoming) return null;
  const isAroundKickoff =
    isScheduled(match) &&
    sinceKickoffMs >= -LINEUPS_BEFORE_KICKOFF_MS &&
    sinceKickoffMs <= AFTER_KICKOFF_MS;
  return isAroundKickoff ? IDLE_DETAIL_TTL_MS.NEAR : IDLE_DETAIL_TTL_MS.FAR;
}

/**
 * Whether the detail of a listed match can have more than the list: not while the match is
 * called off or has no time yet, nor before its lineups can be out.
 */
export function isDetailExpected(match: Match, nowMs: number): boolean {
  if (!resolveMatchClock(match).isUpcoming) return true;
  const untilKickoffMs = Date.parse(match.utcDate ?? "") - nowMs;
  return isScheduled(match) && !(untilKickoffMs > LINEUPS_BEFORE_KICKOFF_MS);
}

/** Note a failed request of `fixtureId`, and forget the ones that no longer delay anything. */
export function rememberAttempt(
  attempts: Map<number, number>,
  fixtureId: number,
  nowMs: number
): void {
  for (const [id, atMs] of attempts) {
    if (nowMs - atMs >= DETAIL_RETRY_MS) attempts.delete(id);
  }
  attempts.set(fixtureId, nowMs);
}

/**
 * API-Football ids of the matches whose details are older than `maxAgeMs`. A detail that could
 * not be loaded is tried again only after the same time (`attempts`: fixture id to time).
 */
export function listDueFixtureIds(
  matches: readonly Match[],
  nowMs: number,
  maxAgeMs: number,
  attempts: ReadonlyMap<number, number>
): number[] {
  return matches.flatMap((match) => {
    const fixtureId = Number(/^af-(\d+)$/.exec(match.id)?.[1]);
    if (!fixtureId || !canChangeNow(match, nowMs)) return [];
    const lastMs = Math.max(
      match.detailFetchedAtMs ?? -Infinity,
      attempts.get(fixtureId) ?? -Infinity
    );
    return nowMs - lastMs >= maxAgeMs ? [fixtureId] : [];
  });
}

/**
 * Whether a date list has to be requested again. With `onlyWhileActive`, an expired one is
 * still good enough while none of its matches can change and every finished one is complete.
 */
export function isListDue(
  list: { matches: readonly Match[]; expiresAtMs: number | null },
  nowMs: number,
  options: { onlyWhileActive?: boolean } = {}
): boolean {
  if (list.expiresAtMs === null || nowMs < list.expiresAtMs) return false;
  return (
    !options.onlyWhileActive ||
    list.matches.some(
      (match) =>
        canChangeNow(match, nowMs) ||
        (resolveMatchClock(match).isFinished && !match.detailFetched)
    )
  );
}
