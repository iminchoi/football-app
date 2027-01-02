/**
 * Fixes the pricing inputs of league fixtures before their kickoff. Run by
 * `/api/cron/kickoff-notifications` every 5 minutes: finds fixtures without stored inputs in
 * the cached date lists, asks for their lineups, and stores the rates once both are published.
 * A fixture that starts without them keeps neutral rates.
 */
import { buildFixturePricingInputs } from "./fixtureRates.ts";
import { MATCH_PRICING_CONFIG } from "./matchPricingConfig.ts";
import {
  API_FOOTBALL_BATCH_IDS_LIMIT,
  ApiFootballError,
  ApiFootballProvider,
  getApiFootballRemainingQuota,
  type ApiFootballRawFixtureItem,
} from "./providers/ApiFootballProvider.ts";
import { isScheduled } from "./providers/refreshPlan.ts";
import {
  RADAR_MIN_REMAINING_QUOTA,
  RADAR_SUPPORTED_LEAGUES,
  type SeasonFixtureRecord,
} from "./radarPercentile.ts";
import {
  getDefaultFixtureCacheRepository,
  kstDateKey,
  type FixtureCacheRepository,
} from "./repositories/fixtureCacheRepository.ts";
import {
  getDefaultFixturePricingInputsRepository,
  type FixturePricingInputsRepository,
} from "./repositories/fixturePricingInputsRepository.ts";
import {
  getDefaultPlayerSeasonStatsRepository,
  type PlayerSeasonStatsRepository,
} from "./repositories/playerSeasonStatsRepository.ts";

const MINUTE_MS = 60_000;
/** Lineups are published within the last hour before kickoff. */
const BEFORE_KICKOFF_MS = 60 * MINUTE_MS;
/** A kickoff can be late; the fixture then stays listed as not started. */
const AFTER_KICKOFF_MS = 30 * MINUTE_MS;
/** An older date list may miss moved kickoffs. */
const MAX_LIST_AGE_MS = 24 * 60 * MINUTE_MS;

export interface KickoffRatesDeps {
  fixtureCache?: FixtureCacheRepository;
  seasonStats?: PlayerSeasonStatsRepository;
  pricingInputs?: FixturePricingInputsRepository;
  provider?: Pick<ApiFootballProvider, "fetchMatchesForDate" | "fetchFixturesByIds" | "syncRemainingQuota">;
  /** Internal clock override for unit tests; never wired from HTTP requests. */
  nowMs?: number;
}

export interface KickoffRatesSummary {
  /** Fixtures around kickoff that had no stored inputs. */
  checked: number;
  /** Fixtures whose inputs this run stored. */
  stored: number;
  /** Answered requests for date lists and fixtures. */
  apiCalls: number;
}

const isQuotaStop = (err: unknown): boolean =>
  err instanceof ApiFootballError && err.code === "QUOTA_FLOOR_REACHED";

/**
 * One failing date list, call, or fixture does not stop the others; the first failure is
 * thrown at the end. Reaching the quota floor is a normal stop. Whatever is not stored is
 * tried again in the next run.
 */
export async function storeKickoffRates(
  deps: KickoffRatesDeps = {}
): Promise<KickoffRatesSummary> {
  const nowMs = deps.nowMs ?? Date.now();
  const fixtureCache = deps.fixtureCache ?? getDefaultFixtureCacheRepository();
  const seasonStats = deps.seasonStats ?? getDefaultPlayerSeasonStatsRepository();
  const pricingInputs = deps.pricingInputs ?? getDefaultFixturePricingInputsRepository();
  const provider = deps.provider ?? new ApiFootballProvider();
  const summary: KickoffRatesSummary = { checked: 0, stored: 0, apiCalls: 0 };

  // Without a completed refresh the season's records are missing, not empty.
  const runs = new Map(
    (await seasonStats.listLeagueRadarRuns())
      .filter((run) => run.lastRefreshedAt !== null)
      .map((run) => [run.apiLeagueId, run])
  );
  const leagueIds = new Set(
    RADAR_SUPPORTED_LEAGUES.filter(({ apiLeagueId }) => runs.has(apiLeagueId)).map(
      ({ canonicalLeagueId }) => canonicalLeagueId
    )
  );
  if (leagueIds.size === 0) return summary;

  const failures: unknown[] = [];
  const attempt = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (err) {
      if (!isQuotaStop(err)) failures.push(err);
    }
  };

  const due = new Set<number>();
  const collectDue = async (date: string): Promise<void> => {
    const list = await fixtureCache.getStaleMatchesByDate(date);
    let matches = list?.matches;
    const isOutdated = !list || nowMs - list.fetchedAtMs > MAX_LIST_AGE_MS;
    // Below the floor the fixtures of a new list could not be requested either.
    if (isOutdated) await provider.syncRemainingQuota();
    const remaining = getApiFootballRemainingQuota(nowMs);
    if (isOutdated && (remaining === null || remaining >= RADAR_MIN_REMAINING_QUOTA)) {
      // Lineups are requested below, and only for the fixtures that are due.
      const loaded = await provider.fetchMatchesForDate(date, { enrichTopDetailsCount: 0 });
      if (!loaded.fromCache) summary.apiCalls += 1;
      matches = loaded.matches;
    }
    for (const match of matches ?? []) {
      const fixtureId = /^af-([1-9]\d*)$/.exec(match.id)?.[1];
      const untilKickoffMs = Date.parse(match.utcDate ?? "") - nowMs;
      if (
        fixtureId &&
        leagueIds.has(match.leagueId) &&
        isScheduled(match) &&
        untilKickoffMs <= BEFORE_KICKOFF_MS &&
        untilKickoffMs >= -AFTER_KICKOFF_MS
      ) {
        due.add(Number(fixtureId));
      }
    }
  };
  // Both ends of the window, because date lists are cut at midnight in Korea.
  for (const date of new Set([
    kstDateKey(nowMs - AFTER_KICKOFF_MS),
    kstDateKey(nowMs + BEFORE_KICKOFF_MS),
  ])) {
    await attempt(() => collectDue(date));
  }

  const known = await pricingInputs.listByFixtureIds([...due], MATCH_PRICING_CONFIG.version);
  const missing = [...due].filter((id) => !known.has(id));
  summary.checked = missing.length;

  const recordsByLeague = new Map<number, Promise<SeasonFixtureRecord[]>>();
  const storeRates = async (item: ApiFootballRawFixtureItem): Promise<void> => {
    const run = runs.get(item.league?.id ?? 0);
    if (!run || run.season !== item.league?.season) return;
    // Without both lineups there is nothing to store, so the season's records are not read.
    if (!buildFixturePricingInputs(item, [], nowMs)) return;

    let reading = recordsByLeague.get(run.apiLeagueId);
    if (!reading) {
      reading = seasonStats.listSeasonFixtureRecords(run.apiLeagueId, run.season);
      recordsByLeague.set(run.apiLeagueId, reading);
    }
    const records = await reading;
    // Finished fixtures stored without records: their rates would look like a season start.
    if (records.length === 0 && run.lineupFixturesCount > 0) return;

    const inputs = buildFixturePricingInputs(item, records, nowMs);
    if (!inputs) return;
    if (await pricingInputs.insertIfAbsent(inputs)) summary.stored += 1;
  };
  for (let i = 0; i < missing.length; i += API_FOOTBALL_BATCH_IDS_LIMIT) {
    await attempt(async () => {
      const items = await provider.fetchFixturesByIds(
        missing.slice(i, i + API_FOOTBALL_BATCH_IDS_LIMIT)
      );
      summary.apiCalls += 1;
      for (const item of items) await attempt(() => storeRates(item));
    });
  }

  if (failures.length > 0) throw failures[0];
  return summary;
}
