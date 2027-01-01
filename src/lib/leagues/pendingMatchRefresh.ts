import { hasPricingData } from "../matchMarket.ts";
import {
  ApiFootballProvider,
  getApiFootballRemainingQuota,
} from "../providers/ApiFootballProvider.ts";
import { RADAR_MIN_REMAINING_QUOTA } from "../radarPercentile.ts";

export const MAX_PENDING_MATCH_REQUESTS = 5;
/**
 * No request starts later than this after the first one. The kickoff rates of the same cron run
 * still follow, and a fixture that starts without them never gets them.
 */
export const MAX_PENDING_MATCH_WAIT_MS = 20_000;

/** Requests a match that a final ranking waits for; true when its new data can settle the ranking. */
export type RefreshPendingMatch = (matchId: string) => Promise<boolean>;

/**
 * For one run of the cron: asks for each API-Football match at most once, and for
 * `MAX_PENDING_MATCH_REQUESTS` in all, as long as the known remaining calls allow scheduled
 * jobs. Never throws, because the next run asks again. Stored data that is still fresh costs
 * no call and brings nothing new.
 */
export function createPendingMatchRefresher({
  provider = new ApiFootballProvider(),
  nowFn = Date.now,
}: {
  provider?: Pick<ApiFootballProvider, "fetchFixtureDetail" | "syncRemainingQuota">;
  nowFn?: () => number;
} = {}): RefreshPendingMatch {
  const requestedIds = new Set<number>();
  let startedAtMs: number | undefined;
  return async (matchId) => {
    const fixtureId = Number(/^af-([1-9]\d*)$/.exec(matchId)?.[1]);
    if (!fixtureId || requestedIds.has(fixtureId)) return false;
    if (requestedIds.size >= MAX_PENDING_MATCH_REQUESTS) return false;
    startedAtMs ??= nowFn();
    if (nowFn() - startedAtMs > MAX_PENDING_MATCH_WAIT_MS) return false;
    try {
      await provider.syncRemainingQuota();
      const remaining = getApiFootballRemainingQuota(nowFn());
      if (remaining !== null && remaining < RADAR_MIN_REMAINING_QUOTA) return false;
      requestedIds.add(fixtureId);
      const { match, fromCache } = await provider.fetchFixtureDetail(fixtureId);
      return match !== null && !fromCache && !match.unsettled && hasPricingData(match);
    } catch (err) {
      console.warn(`[leagues] ${matchId} could not be requested for a final ranking`, err);
      return false;
    }
  };
}
