import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  fixturesCache,
  holdings,
  leagueMembers,
  leagues,
  ledgerEntries,
  playerListings,
  userBadges,
  users,
  wallets,
} from "../src/db/schema.ts";
import type {
  ApiLineupPlayer,
  ApiMatchEvent,
  Match,
  Player,
  TeamInfo,
} from "../src/types/index.ts";
import type { AuthenticatedUser } from "../src/lib/supabase/config.ts";
import { buildMatchPlayerSnapshotAtMinute } from "../src/lib/historicalMatchPricing.ts";
import {
  computeLeagueStandings,
  type LeagueFinalizationSummary,
  type LeagueWalletSnapshot,
} from "../src/lib/leagues.ts";
import {
  handleLeagueDetailGet,
  handleUserBadgesGet,
} from "../src/lib/leagues/leagueApiService.ts";
import {
  createLeagueValuationService,
  LeagueValuationPendingError,
  type LeagueValuationRequest,
  type LeagueValuationResult,
  type LeagueWalletValuator,
} from "../src/lib/leagues/leagueValuationService.ts";
import { createOrderPriceVerifier } from "../src/lib/orders/orderPriceVerifier.ts";
import type { PlayerListingRecord } from "../src/lib/playerListing.ts";
import type { KickoffDispatchSummary } from "../src/lib/push/kickoffNotificationService.ts";
import { handleKickoffCronRequest } from "../src/lib/push/pushApiService.ts";
import {
  clearFileLeagueStoreForTesting,
  readFileLeagueStore,
} from "../src/lib/repositories/fileLeagueStore.ts";
import {
  MemoryFixtureCacheRepository,
  PostgresFixtureCacheRepository,
  mergeCachedMatchesForValuation,
  type FixtureCacheRepository,
} from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  FileLeagueRepository,
  PostgresLeagueRepository,
  type LeagueRepository,
} from "../src/lib/repositories/leagueRepository.ts";
import {
  FileLedgerRepository,
  PostgresLedgerRepository,
  type LedgerRepository,
} from "../src/lib/repositories/ledgerRepository.ts";
import { MemoryFixturePricingInputsRepository } from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import type { PlayerListingRepository } from "../src/lib/repositories/playerListingRepository.ts";
import { asProviderMatch } from "./support/matchPricingFixture.ts";
import { MemoryDrizzleDb } from "./support/memoryDrizzleDb.ts";

// Ranking and finalization must never reach a football API.
const originalFetch = globalThis.fetch;
let blockedFetchCalls = 0;
const blockedFetch: typeof fetch = async () => {
  blockedFetchCalls += 1;
  throw new Error("External fetch is not allowed in league ranking tests");
};
globalThis.fetch = blockedFetch;
after(() => {
  globalThis.fetch = originalFetch;
  assert.equal(blockedFetchCalls, 0, "league ranking paths must not call fetch");
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const CREATE_MS = Date.parse("2026-12-18T00:00:00Z");
const START_MS = Date.parse("2026-12-19T00:00:00Z");
const END_MS = Date.parse("2026-12-20T12:00:00Z");

const LEAGUE_PG_TABLES = [
  users,
  leagues,
  wallets,
  leagueMembers,
  userBadges,
  holdings,
  ledgerEntries,
  playerListings,
];

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function lineup(...entries: Array<[number, string, string]>): ApiLineupPlayer[] {
  return entries.map(([id, name, position]) => ({ id, name, position }));
}

function team(id: string, name: string, shortName: string, players: ApiLineupPlayer[]): TeamInfo {
  return { id, name, shortName, color: "#475569", lineup: players, bench: [] };
}

const ALPHA = team("t-alpha", "Alpha FC", "ALP", lineup([101, "Alpha Striker", "ST"], [102, "Alpha Mid", "CM"]));
const BETA = team("t-beta", "Beta FC", "BET", lineup([201, "Beta Striker", "ST"], [202, "Beta Back", "CB"]));
const GAMMA = team("t-gamma", "Gamma FC", "GAM", lineup([301, "Gamma Striker", "ST"]));
const DELTA = team("t-delta", "Delta FC", "DEL", lineup([401, "Delta Striker", "ST"]));
const EPSILON = team("t-eps", "Epsilon FC", "EPS", lineup([601, "Epsilon Striker", "ST"]));

function goal(
  id: string,
  minute: number,
  playerId: number,
  playerName: string,
  teamName: string,
  detectedAt?: number
): ApiMatchEvent {
  return {
    id,
    minute,
    type: "GOAL",
    playerId: String(playerId),
    playerName,
    teamName,
    source: "REAL",
    ...(detectedAt !== undefined ? { detectedAt } : {}),
  };
}

function apiMatch(params: {
  id: string;
  kickoffMs: number;
  status: "LIVE" | "FT" | "UPCOMING";
  minute?: number;
  leagueId?: string;
  home: TeamInfo;
  away: TeamInfo;
  events?: ApiMatchEvent[];
}): Match {
  return asProviderMatch({
    id: params.id,
    utcDate: new Date(params.kickoffMs).toISOString(),
    leagueId: params.leagueId ?? "pl-2021",
    leagueName: "Premier League",
    leagueCountry: "England",
    status: params.status,
    ...(params.minute !== undefined ? { minute: params.minute } : {}),
    kickoffTime: "20:00",
    homeTeam: params.home,
    awayTeam: params.away,
    events: params.events ?? [],
    detailFetched: true,
  });
}

function fixtureIdOf(match: Match): number {
  return Number(match.id.replace(/^af-/, ""));
}

async function cacheDetails(
  cache: FixtureCacheRepository,
  matches: readonly Match[],
  fetchedAtMs: number
): Promise<void> {
  for (const match of matches) {
    await cache.updateFixtureDetail({
      fixtureId: fixtureIdOf(match),
      update: () => ({ ...match, detailFetchedAtMs: fetchedAtMs }),
      fetchedAtMs,
      ttlMs: null,
    });
  }
}

/** Listing repository with fixed base prices; `ensureListings` never creates rows. */
class FixedListingRepository implements PlayerListingRepository {
  readonly kind = "memory" as const;
  private readonly prices: Map<string, number>;

  constructor(prices: Record<string, number>) {
    this.prices = new Map(Object.entries(prices));
  }

  private record(playerId: string): PlayerListingRecord | null {
    const basePrice = this.prices.get(playerId);
    return basePrice === undefined
      ? null
      : { playerId, basePrice, listedLeagueId: "pl-2021", listedAge: null, isProvisional: false };
  }

  async ensureListings(candidates: readonly { playerId: string }[]): Promise<Map<string, PlayerListingRecord>> {
    return this.getListingsByIds(candidates.map((c) => c.playerId));
  }

  async getListing(playerId: string): Promise<PlayerListingRecord | null> {
    return this.record(playerId);
  }

  async getListingsByIds(playerIds: readonly string[]): Promise<Map<string, PlayerListingRecord>> {
    const out = new Map<string, PlayerListingRecord>();
    for (const id of playerIds) {
      const rec = this.record(id);
      if (rec) out.set(id, rec);
    }
    return out;
  }
}

const LISTINGS = new FixedListingRepository({
  "api-p-101": 10_000,
  "api-p-201": 10_000,
  "api-p-301": 10_000,
  "api-p-401": 10_000,
  "api-p-501": 12_000,
  "api-p-601": 10_000,
});

function buildValuator(cache: FixtureCacheRepository): LeagueWalletValuator {
  return createLeagueValuationService({
    fixtureCache: cache,
    playerListings: LISTINGS,
    pricingInputs: new MemoryFixturePricingInputsRepository(),
    staticPlayers: [],
    staticMatches: [],
  });
}

/** Wallet whose `avgBuyPrice` is a sentinel the valuation must never use. */
function walletOf(walletId: string, positions: Array<[string, number]>, cash = 50_000): LeagueWalletSnapshot {
  const holdingsMap: LeagueWalletSnapshot["holdings"] = {};
  for (const [playerId, quantity] of positions) {
    holdingsMap[playerId] = { playerId, quantity, avgBuyPrice: 1 };
  }
  return { walletId, userId: `${walletId}-user`, cashBalance: cash, holdings: holdingsMap };
}

function makePlayer(id: string, name: string, side: TeamInfo, basePrice = 10_000): Player {
  return {
    id,
    name,
    englishName: name,
    nationalTeam: "",
    matchId: "",
    teamId: side.id,
    teamName: side.name,
    teamShort: side.shortName,
    teamColor: side.color,
    position: "ST",
    backNumber: 9,
    tier: "B",
    totalShares: 2500,
    marketSupply: 2500,
    basePrice,
    initialPrice: basePrice,
    currentPrice: basePrice,
    previousPrice: basePrice,
    priceHistory: [],
    lastEvent: { text: "", sentiment: "neutral", minute: 0 },
    stats: { rating: 0, goals: 0, assists: 0, shotsOnTarget: 0, keyPasses: 0 },
  };
}

// ---------------------------------------------------------------------------
// League harness
// ---------------------------------------------------------------------------

interface LeagueHarness {
  label: "postgres" | "file";
  leagueRepo: LeagueRepository;
  ledgerRepo: LedgerRepository;
  mem?: MemoryDrizzleDb;
  leagueFilePath?: string;
  cleanup: () => void;
}

function buildLeagueHarnesses(tag: string): LeagueHarness[] {
  const mem = new MemoryDrizzleDb(LEAGUE_PG_TABLES);
  const ledgerPath = path.join(os.tmpdir(), `pitchtrade-league-l3-${tag}.json`);
  const leaguePath = `${ledgerPath}.leagues.json`;
  const cleanupFile = () => {
    FileLedgerRepository.clearMemoryForTesting(ledgerPath);
    clearFileLeagueStoreForTesting(leaguePath);
    for (const fp of [ledgerPath, leaguePath]) {
      try {
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {
        // ignore cleanup failures
      }
    }
  };
  cleanupFile();
  const fileLedger = new FileLedgerRepository({ ledgerFilePath: ledgerPath });
  return [
    {
      label: "postgres",
      leagueRepo: new PostgresLeagueRepository(mem.asDb()),
      ledgerRepo: new PostgresLedgerRepository(mem.asDb()),
      mem,
      cleanup: () => {},
    },
    {
      label: "file",
      leagueRepo: new FileLeagueRepository({ ledgerRepo: fileLedger }),
      ledgerRepo: fileLedger,
      leagueFilePath: leaguePath,
      cleanup: cleanupFile,
    },
  ];
}

/** Values every held share at `unitPrice` and records each call. */
class SpyValuator implements LeagueWalletValuator {
  unitPrice: number;
  liveCalls = 0;
  atCalls = 0;
  atWalletOrders: string[][] = [];
  atEndsAt: number[] = [];
  hasLiveMatch = true;

  constructor(unitPrice: number) {
    this.unitPrice = unitPrice;
  }

  private value(request: LeagueValuationRequest, live: boolean): LeagueValuationResult {
    const holdingsValueByWalletId = new Map<string, number>();
    for (const w of request.wallets) {
      let total = 0;
      for (const h of Object.values(w.holdings)) total += h.quantity * this.unitPrice;
      holdingsValueByWalletId.set(w.walletId, total);
    }
    return {
      holdingsValueByWalletId,
      priceByPlayerId: new Map(),
      hasLiveMatch: live && this.hasLiveMatch,
      unpricedPlayerIds: [],
    };
  }

  async valueWalletsLive(_nowMs: number, request: LeagueValuationRequest): Promise<LeagueValuationResult> {
    this.liveCalls += 1;
    return this.value(request, true);
  }

  async valueWalletsAt(
    endsAtMs: number,
    request: LeagueValuationRequest
  ): Promise<LeagueValuationResult> {
    this.atCalls += 1;
    this.atEndsAt.push(endsAtMs);
    this.atWalletOrders.push(request.wallets.map((w) => w.walletId));
    return this.value(request, false);
  }
}

async function buy(
  h: LeagueHarness,
  userId: string,
  walletId: string,
  quantity: number,
  nowMs: number,
  key: string
): Promise<void> {
  const res = await h.ledgerRepo.executeOrder({
    userId,
    walletId,
    idempotencyKey: `${key}-${h.label}`,
    side: "BUY",
    playerId: "api-p-101",
    quantity,
    matchStatus: "LIVE",
    basePrice: 10_000,
    currentPrice: 10_000,
    nowMs,
  });
  assert.equal(res.success, true, `${h.label} ${key}: ${res.message}`);
}

interface SeededLeague {
  leagueId: string;
  walletByUser: Map<string, string>;
}

/**
 * owner/alice/bob/carol buy at 10,000 (3, 3, 1, 5 shares) one second apart,
 * kicked buys then is kicked, idle never trades.
 */
async function seedCompetitionLeague(
  h: LeagueHarness,
  options: { visibility?: "public" | "private"; ownerId?: string } = {}
): Promise<SeededLeague> {
  const ownerId = options.ownerId ?? "owner";
  const created = await h.leagueRepo.createLeague({
    ownerId,
    ownerNickname: "방장",
    name: "L3 리그",
    visibility: options.visibility ?? "public",
    competitionScope: [],
    maxMembers: 20,
    startsAt: new Date(START_MS),
    joinDeadline: new Date(START_MS + HOUR),
    endsAt: new Date(END_MS),
    nowMs: CREATE_MS,
  });
  assert.equal(created.ok, true, h.label);
  if (!created.ok) throw new Error("league creation failed");
  const leagueId = created.league.id;
  const walletByUser = new Map<string, string>([[ownerId, created.walletId]]);
  for (const userId of ["alice", "bob", "carol", "idle", "kicked"]) {
    const joined = await h.leagueRepo.joinLeague({
      userId,
      nickname: userId,
      leagueId,
      inviteCode: created.league.inviteCode,
      nowMs: CREATE_MS + MIN,
    });
    assert.equal(joined.ok, true, `${h.label} join ${userId}`);
    if (joined.ok) walletByUser.set(userId, joined.walletId);
  }
  await buy(h, ownerId, walletByUser.get(ownerId)!, 3, START_MS + 1_000, `${leagueId}-o`);
  await buy(h, "alice", walletByUser.get("alice")!, 3, START_MS + 2_000, `${leagueId}-a`);
  await buy(h, "bob", walletByUser.get("bob")!, 1, START_MS + 3_000, `${leagueId}-b`);
  await buy(h, "carol", walletByUser.get("carol")!, 5, START_MS + 4_000, `${leagueId}-c`);
  await buy(h, "kicked", walletByUser.get("kicked")!, 1, START_MS + 5_000, `${leagueId}-k`);
  const kicked = await h.leagueRepo.kickMember({
    leagueId,
    actorId: ownerId,
    targetUserId: "kicked",
    nowMs: START_MS + 6_000,
  });
  assert.equal(kicked.ok, true, h.label);
  return { leagueId, walletByUser };
}

// ---------------------------------------------------------------------------
// 1. Cache merge
// ---------------------------------------------------------------------------

test("1. Valuation cache listing keeps FIXTURE_DETAIL ahead of a newer DATE_LIST and honors date/row bounds", async () => {
  const kickoffMs = Date.parse("2026-12-19T15:00:00Z"); // 2026-12-20 00:00 KST
  const detail = apiMatch({
    id: "af-9001",
    kickoffMs,
    status: "FT",
    home: ALPHA,
    away: BETA,
    events: [goal("g1", 20, 101, "Alpha Striker", "Alpha FC")],
  });
  const listVersion: Match = {
    ...detail,
    homeTeam: { ...ALPHA, lineup: [], bench: [] },
    awayTeam: { ...BETA, lineup: [], bench: [] },
    events: undefined,
  };
  const later = apiMatch({
    id: "af-9002",
    kickoffMs: Date.parse("2026-12-21T15:00:00Z"),
    status: "UPCOMING",
    home: GAMMA,
    away: DELTA,
  });

  const repos: Array<[string, FixtureCacheRepository]> = [
    ["memory", new MemoryFixtureCacheRepository()],
    ["postgres", new PostgresFixtureCacheRepository(new MemoryDrizzleDb([fixturesCache]).asDb())],
  ];
  for (const [label, repo] of repos) {
    const t0 = Date.parse("2026-12-20T00:00:00Z");
    await repo.updateFixtureDetail({ fixtureId: 9001, update: () => detail, fetchedAtMs: t0, ttlMs: null });
    // Newer date list without lineups or events must not hide the detail.
    await repo.setMatchesByDate({ date: "2026-12-20", matches: [listVersion], status: "FT", fetchedAtMs: t0 + HOUR, ttlMs: null });
    await repo.setMatchesByDate({ date: "2026-12-22", matches: [later], status: "PRE", fetchedAtMs: t0 + 2 * HOUR, ttlMs: HOUR });

    const bounded = await repo.listCachedMatchesForValuation!({ maxDateStr: "2026-12-20" });
    assert.deepEqual(bounded.map((m) => m.id), ["af-9001"], label);
    assert.equal(bounded[0].events?.length, 1, label);
    assert.equal(bounded[0].homeTeam.lineup?.length, 11, label);

    const unbounded = await repo.listCachedMatchesForValuation!();
    assert.deepEqual(unbounded.map((m) => m.id).sort(), ["af-9001", "af-9002"], label);

    const newestRowOnly = await repo.listCachedMatchesForValuation!({ maxDateStr: "2026-12-22", limitRows: 1 });
    assert.deepEqual(newestRowOnly.map((m) => m.id), ["af-9002"], label);
  }

  const older = { ...listVersion, minute: 10 };
  const newer = { ...listVersion, minute: 80 };
  const merged = mergeCachedMatchesForValuation([
    { kind: "DATE_LIST", fetchedAtMs: 2, matches: [newer] },
    { kind: "DATE_LIST", fetchedAtMs: 1, matches: [older] },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].minute, 80, "newest date list wins among date lists");
});

// ---------------------------------------------------------------------------
// 2. Live valuation priority
// ---------------------------------------------------------------------------

test("2. Live valuation: live quote, then latest FT close, then listing base; never avgBuyPrice", async () => {
  const NOW = Date.parse("2026-12-20T10:30:00Z");
  const cache = new MemoryFixtureCacheRepository();
  const ftMatch = apiMatch({
    id: "af-9100",
    kickoffMs: Date.parse("2026-12-19T12:00:00Z"),
    status: "FT",
    home: ALPHA,
    away: BETA,
    events: [
      goal("g-b30", 30, 201, "Beta Striker", "Beta FC"),
      goal("g-a70", 70, 101, "Alpha Striker", "Alpha FC"),
    ],
  });
  const liveMatch = apiMatch({
    id: "af-9101",
    kickoffMs: NOW - HOUR,
    status: "LIVE",
    minute: 55,
    home: ALPHA,
    away: DELTA,
    events: [goal("g-a50", 50, 101, "Alpha Striker", "Alpha FC", NOW - 5 * MIN)],
  });
  // LIVE row six hours after kickoff: stale cache of a finished fixture.
  const staleLive = apiMatch({
    id: "af-9103",
    kickoffMs: NOW - 6 * HOUR,
    status: "LIVE",
    minute: 88,
    home: EPSILON,
    away: GAMMA,
    events: [goal("g-e10", 10, 601, "Epsilon Striker", "Epsilon FC")],
  });
  await cacheDetails(cache, [ftMatch, liveMatch, staleLive], NOW);

  const valuator = buildValuator(cache);
  const wallet = walletOf("w-a", [
    ["api-p-101", 2],
    ["api-p-201", 1],
    ["api-p-501", 1],
    ["api-p-601", 1],
    ["api-p-999", 3],
  ]);
  const result = await valuator.valueWalletsLive(NOW, { wallets: [wallet] });

  const p101 = result.priceByPlayerId.get("api-p-101")!;
  assert.equal(p101.source, "LIVE_QUOTE");
  assert.equal(p101.matchId, "af-9101");
  assert.equal(p101.minute, 55);
  assert.ok(p101.price > 10_000, "scorer in the live fixture trades above base");

  const p201 = result.priceByPlayerId.get("api-p-201")!;
  assert.equal(p201.source, "FT_CLOSE");
  assert.equal(p201.matchId, "af-9100");
  assert.ok(p201.price > 10_000);

  const p501 = result.priceByPlayerId.get("api-p-501")!;
  assert.equal(p501.source, "LISTING_BASE");
  assert.equal(p501.price, 12_000);

  const p601 = result.priceByPlayerId.get("api-p-601")!;
  assert.equal(p601.source, "FT_CLOSE", "stale LIVE row past the in-play window is a close");

  const p999 = result.priceByPlayerId.get("api-p-999")!;
  assert.equal(p999.source, "UNPRICED");
  assert.deepEqual(result.unpricedPlayerIds, ["api-p-999"]);

  for (const price of result.priceByPlayerId.values()) {
    assert.notEqual(price.price, 1, `${price.playerId} must not use avgBuyPrice`);
  }
  assert.equal(
    result.holdingsValueByWalletId.get("w-a"),
    2 * p101.price + p201.price + 12_000 + p601.price
  );
  assert.equal(result.hasLiveMatch, true);

  // Same price as the order path for the live fixture (single pricing source).
  const verifier = createOrderPriceVerifier({
    pricingInputs: new MemoryFixturePricingInputsRepository(),
    fixtureCache: cache,
    playerListings: LISTINGS,
    staticPlayers: [],
    staticMatches: [],
    resolveKstTodayStr: () => "2026-12-20",
  });
  const verified = await verifier.verify({
    playerId: "api-p-101",
    matchStatus: "LIVE",
    basePrice: 10_000,
    currentPrice: p101.price,
    matchContext: {
      matchId: "af-9101",
      competition: "Premier League",
      homeTeam: "Alpha FC",
      awayTeam: "Delta FC",
      homeScore: 1,
      awayScore: 0,
      status: "LIVE",
      kickoffTime: "20:00",
      minute: 55,
    },
    nowMs: NOW,
  });
  assert.equal(verified.ok, true);
  if (verified.ok) assert.equal(verified.currentPrice, p101.price);

  // An `af-p-*` alias of the lineup id takes the canonical listing as base and
  // matches the order path's quote for that alias.
  const alias = await valuator.valueWalletsLive(NOW, {
    wallets: [walletOf("w-alias", [["af-p-101", 1]])],
  });
  const aliasPrice = alias.priceByPlayerId.get("af-p-101")!;
  assert.equal(aliasPrice.source, "LIVE_QUOTE");
  const aliasVerified = await verifier.verify({
    playerId: "af-p-101",
    matchStatus: "LIVE",
    basePrice: 10_000,
    currentPrice: aliasPrice.price,
    matchContext: {
      matchId: "af-9101",
      competition: "Premier League",
      homeTeam: "Alpha FC",
      awayTeam: "Delta FC",
      homeScore: 1,
      awayScore: 0,
      status: "LIVE",
      kickoffTime: "20:00",
      minute: 55,
    },
    nowMs: NOW,
  });
  assert.equal(aliasVerified.ok, true);
  if (aliasVerified.ok) assert.equal(aliasVerified.currentPrice, aliasPrice.price);

  // hasLiveMatch follows the league scope when no held player is live.
  const idle = walletOf("w-idle", [["api-p-501", 1]]);
  const outOfScope = await valuator.valueWalletsLive(NOW, { wallets: [idle], competitionScope: ["cl"] });
  assert.equal(outOfScope.hasLiveMatch, false);
  const inScope = await valuator.valueWalletsLive(NOW, { wallets: [idle], competitionScope: ["pl-2021"] });
  assert.equal(inScope.hasLiveMatch, true);
  const allScopes = await valuator.valueWalletsLive(NOW, { wallets: [idle] });
  assert.equal(allScopes.hasLiveMatch, true);
});

// ---------------------------------------------------------------------------
// 3. Valuation as of ends_at
// ---------------------------------------------------------------------------

test("3. ends_at valuation ignores later kickoffs and prices a running fixture at its ends_at minute", async () => {
  const E = END_MS;
  const first = goal("g-20", 20, 101, "Alpha Striker", "Alpha FC", E - 10 * MIN);
  const second = goal("g-40", 40, 101, "Alpha Striker", "Alpha FC", E + 10 * MIN);
  const runningWith = (
    events: ApiMatchEvent[],
    state: { status: "LIVE" | "FT"; minute?: number }
  ) =>
    apiMatch({ id: "af-9201", kickoffMs: E - 30 * MIN, home: ALPHA, away: BETA, events, ...state });
  // Finished by the time the lazy fallback runs.
  const running = runningWith([first, second], { status: "FT" });
  const earlier = apiMatch({
    id: "af-9200",
    kickoffMs: E - 24 * HOUR,
    status: "FT",
    home: GAMMA,
    away: BETA,
    events: [goal("g-c10", 10, 301, "Gamma Striker", "Gamma FC")],
  });
  const afterEnd = apiMatch({
    id: "af-9202",
    kickoffMs: E + 10 * MIN,
    status: "FT",
    home: GAMMA,
    away: DELTA,
    events: [
      goal("g-c5", 5, 301, "Gamma Striker", "Gamma FC"),
      goal("g-d6", 6, 401, "Delta Striker", "Delta FC"),
    ],
  });
  const cache = new MemoryFixtureCacheRepository();
  await cacheDetails(cache, [running, earlier, afterEnd], E + HOUR);
  const valuator = buildValuator(cache);
  const wallet = walletOf("w-e", [["api-p-101", 1], ["api-p-301", 1], ["api-p-401", 1]]);

  const atEnd = await valuator.valueWalletsAt(E, { wallets: [wallet] });
  const p101 = atEnd.priceByPlayerId.get("api-p-101")!;
  assert.equal(p101.source, "MATCH_AT_ENDS_AT");
  assert.equal(p101.matchId, "af-9201");
  assert.equal(p101.minute, 30);
  const p301 = atEnd.priceByPlayerId.get("api-p-301")!;
  assert.equal(p301.source, "FT_CLOSE");
  assert.equal(p301.matchId, "af-9200", "fixture kicked off after ends_at is ignored");
  const p401 = atEnd.priceByPlayerId.get("api-p-401")!;
  assert.equal(p401.source, "LISTING_BASE");
  assert.equal(p401.price, 10_000);
  assert.equal(atEnd.hasLiveMatch, false);

  // Equivalent live view at ends_at: minute 30 with only the 20' goal.
  const liveCache = new MemoryFixtureCacheRepository();
  await cacheDetails(
    liveCache,
    [runningWith([first], { status: "LIVE", minute: 30 })],
    E
  );
  const liveAtEnd = await buildValuator(liveCache).valueWalletsLive(E, { wallets: [wallet] });
  assert.equal(liveAtEnd.priceByPlayerId.get("api-p-101")!.price, p101.price);

  // After ends_at the live ranking moves on to the full-time close.
  const closeNow = await valuator.valueWalletsLive(E + 2 * HOUR, { wallets: [wallet] });
  const close101 = closeNow.priceByPlayerId.get("api-p-101")!;
  assert.equal(close101.source, "FT_CLOSE");
  assert.equal(close101.matchId, "af-9201");

  // The 40' goal has no effect at ends_at; a 25' goal counts only if detected by ends_at.
  const priceAtEndsAtWith = async (events: ApiMatchEvent[]): Promise<number> => {
    const variant = new MemoryFixtureCacheRepository();
    await cacheDetails(variant, [runningWith(events, { status: "FT" })], E + HOUR);
    const res = await buildValuator(variant).valueWalletsAt(E, { wallets: [wallet] });
    return res.priceByPlayerId.get("api-p-101")!.price;
  };
  assert.equal(await priceAtEndsAtWith([first]), p101.price);
  assert.equal(
    await priceAtEndsAtWith([first, goal("g-25-late", 25, 101, "Alpha Striker", "Alpha FC", E + 5 * MIN)]),
    p101.price
  );
  assert.ok(
    (await priceAtEndsAtWith([first, goal("g-25", 25, 101, "Alpha Striker", "Alpha FC", E - 5 * MIN)])) >
      p101.price
  );

  // Fixture still LIVE right after ends_at: provider minute moved back by the lag.
  const stillLive = new MemoryFixtureCacheRepository();
  await cacheDetails(stillLive, [runningWith([first, second], { status: "LIVE", minute: 33 })], E + 2 * MIN);
  const corrected = await buildValuator(stillLive).valueWalletsAt(E, {
    wallets: [wallet],
  });
  assert.equal(corrected.priceByPlayerId.get("api-p-101")!.minute, 31);

  // The snapshot of a running demo fixture drops events after the minute.
  const demo = { ...running, id: "m-demo", utcDate: undefined };
  const scorer = makePlayer("api-p-101", "Alpha Striker", ALPHA);
  assert.equal(buildMatchPlayerSnapshotAtMinute(demo, scorer, 90).events?.length, 2);
  const cutByMinute = buildMatchPlayerSnapshotAtMinute(demo, scorer, 30);
  assert.equal(cutByMinute.events?.length, 1);
  assert.ok((cutByMinute.priceHistory.at(-1)?.minute ?? 0) <= 30);
});

// ---------------------------------------------------------------------------
// 4. Standings rules
// ---------------------------------------------------------------------------

test("4. Standings: only filled members rank, ties go to earlier first fill then userId, kicked excluded", () => {
  const member = (
    userId: string,
    total: number,
    firstFillAt: string | null,
    kickedAt: string | null = null
  ) => ({
    userId,
    nickname: userId,
    walletId: `w-${userId}`,
    joinedAt: "2026-12-18T00:00:00.000Z",
    firstFillAt,
    kickedAt,
    isOwner: userId === "a",
    isSelf: false,
    cashBalance: 50_000,
    holdingsValue: total - 50_000,
  });
  const standings = computeLeagueStandings({
    startingBalance: 100_000,
    members: [
      member("late", 110_000, "2026-12-19T00:00:05.000Z"),
      member("early", 110_000, "2026-12-19T00:00:01.000Z"),
      member("zed", 95_000, "2026-12-19T00:00:02.000Z"),
      member("amy", 95_000, "2026-12-19T00:00:02.000Z"),
      member("top", 130_000.4, "2026-12-19T00:00:09.000Z"),
      member("idle", 100_000, null),
      member("gone", 500_000, "2026-12-19T00:00:00.000Z", "2026-12-19T01:00:00.000Z"),
    ],
  });
  assert.deepEqual(
    standings.rankings.map((e) => [e.userId, e.rank]),
    [["top", 1], ["early", 2], ["late", 3], ["amy", 4], ["zed", 5]]
  );
  assert.equal(standings.rankings[0].totalValue, 130_000);
  assert.equal(standings.rankings[0].returnPct, 30);
  assert.equal(standings.rankings[3].returnPct, -5);
  assert.deepEqual(standings.unrankedMembers.map((e) => [e.userId, e.rank]), [["idle", null]]);
  assert.deepEqual(
    standings.badgeWinners.map((w) => [w.userId, w.rank]),
    [["top", 1], ["early", 2], ["late", 3]]
  );
  assert.ok(![...standings.rankings, ...standings.unrankedMembers].some((e) => e.userId === "gone"));
  assert.ok(standings.rankings.every((e) => e.badgeRank === null));
});

// ---------------------------------------------------------------------------
// 5. Finalization: locks, stored results, idempotency
// ---------------------------------------------------------------------------

test("5. Finalization locks league then wallets ASC, stores final ranks and badges once, and ended reads never revalue", async () => {
  const harnesses = buildLeagueHarnesses("finalize");
  try {
    for (const h of harnesses) {
      const { leagueId, walletByUser } = await seedCompetitionLeague(h);
      const activeWalletIds = ["owner", "alice", "bob", "carol", "idle"]
        .map((u) => walletByUser.get(u)!)
        .sort();

      // Live ranking before ends_at: 12,000 per share.
      const liveSpy = new SpyValuator(12_000);
      const live = await h.leagueRepo.getLeagueDetail(leagueId, "owner", END_MS - MIN, liveSpy);
      assert.equal(live.ok, true, h.label);
      if (!live.ok) continue;
      assert.equal(live.league.isFinalized, false);
      assert.equal(live.league.hasLiveMatch, true);
      assert.equal(liveSpy.liveCalls, 1);
      assert.equal(liveSpy.atCalls, 0);
      assert.deepEqual(
        live.league.rankings.map((e) => [e.userId, e.rank, e.totalValue]),
        [["carol", 1, 110_000], ["owner", 2, 106_000], ["alice", 3, 106_000], ["bob", 4, 102_000]],
        h.label
      );
      assert.deepEqual(live.league.unrankedMembers.map((e) => e.userId), ["idle"]);
      assert.equal(live.league.rankingAsOf, new Date(END_MS - MIN).toISOString());

      const spy = new SpyValuator(12_000);
      const finalizeAt = END_MS + MIN;
      if (h.mem) {
        h.mem.stats.forUpdate.length = 0;
        h.mem.stats.lockedRows.length = 0;
        const summary = await h.leagueRepo.finalizeDueLeagues(spy, finalizeAt);
        assert.deepEqual(summary, { checked: 1, finalized: 1, alreadyFinalized: 0, failed: 0 });
        assert.deepEqual(h.mem.stats.forUpdate, ["leagues", "wallets"]);
        assert.deepEqual(h.mem.stats.lockedRows, [
          { table: "leagues", ids: [leagueId] },
          { table: "wallets", ids: activeWalletIds },
        ]);
        // Lazy fallback after the cron: already finalized, no second valuation.
        const lazy = await h.leagueRepo.getLeagueDetail(leagueId, "owner", finalizeAt + MIN, spy);
        assert.equal(lazy.ok, true);
      } else {
        // Cron and a lazy read race; the league lock lets exactly one finalize.
        const [summary, lazy] = await Promise.all([
          h.leagueRepo.finalizeDueLeagues(spy, finalizeAt),
          h.leagueRepo.getLeagueDetail(leagueId, "owner", finalizeAt, spy),
        ]);
        assert.equal(summary.checked, 1);
        assert.equal(summary.finalized + summary.alreadyFinalized, 1);
        assert.equal(summary.failed, 0);
        assert.equal(lazy.ok, true);
      }
      assert.equal(spy.atCalls, 1, `${h.label}: valued once`);
      assert.deepEqual(spy.atEndsAt, [END_MS]);
      assert.deepEqual(spy.atWalletOrders, [activeWalletIds]);

      const again = await h.leagueRepo.finalizeLeague(leagueId, spy, finalizeAt + 2 * MIN);
      assert.deepEqual(again, { status: "already_finalized", leagueId });
      const rerun = await h.leagueRepo.finalizeDueLeagues(spy, finalizeAt + 3 * MIN);
      assert.deepEqual(rerun, { checked: 0, finalized: 0, alreadyFinalized: 0, failed: 0 });
      assert.equal(spy.atCalls, 1);

      // Stored results.
      if (h.mem) {
        const rows = h.mem.rows(leagueMembers).filter((m) => m.leagueId === leagueId);
        const byUser = new Map(rows.map((r) => [r.userId as string, r]));
        assert.deepEqual(
          ["carol", "owner", "alice", "bob", "idle", "kicked"].map((u) => {
            const r = byUser.get(u)!;
            return [u, r.finalRank, r.finalTotalValue, r.finalReturnPct];
          }),
          [
            ["carol", 1, 110_000, 10],
            ["owner", 2, 106_000, 6],
            ["alice", 3, 106_000, 6],
            ["bob", 4, 102_000, 2],
            ["idle", null, 100_000, 0],
            ["kicked", null, null, null],
          ]
        );
        const badges = h.mem.rows(userBadges).filter((b) => b.leagueId === leagueId);
        assert.deepEqual(
          badges.map((b) => [b.userId, b.rank]).sort(),
          [["alice", 3], ["carol", 1], ["owner", 2]]
        );
        const leagueRow = h.mem.rows(leagues).find((l) => l.id === leagueId)!;
        assert.equal((leagueRow.finalizedAt as Date).toISOString(), new Date(finalizeAt).toISOString());
      } else {
        const store = readFileLeagueStore(h.leagueFilePath!);
        const byUser = new Map(store.members.filter((m) => m.leagueId === leagueId).map((m) => [m.userId, m]));
        assert.equal(byUser.get("carol")!.finalRank, 1);
        assert.equal(byUser.get("carol")!.finalTotalValue, 110_000);
        assert.equal(byUser.get("idle")!.finalRank, null);
        assert.equal(byUser.get("idle")!.finalTotalValue, 100_000);
        assert.equal(byUser.get("kicked")!.finalTotalValue, null);
        assert.deepEqual(
          store.badges.filter((b) => b.leagueId === leagueId).map((b) => [b.userId, b.rank]).sort(),
          [["alice", 3], ["carol", 1], ["owner", 2]]
        );
        assert.equal(store.leagues[leagueId].finalizedAt, new Date(finalizeAt).toISOString());
      }

      // Ended league reads stored values only, even if prices change.
      const changedPrices = new SpyValuator(50_000);
      const ended = await h.leagueRepo.getLeagueDetail(leagueId, "owner", finalizeAt + HOUR, changedPrices);
      assert.equal(ended.ok, true);
      if (!ended.ok) continue;
      assert.equal(changedPrices.liveCalls, 0);
      assert.equal(changedPrices.atCalls, 0);
      assert.equal(ended.league.isFinalized, true);
      assert.equal(ended.league.hasLiveMatch, false);
      assert.equal(ended.league.rankingAsOf, new Date(END_MS).toISOString());
      assert.deepEqual(
        ended.league.rankings.map((e) => [e.userId, e.rank, e.totalValue, e.returnPct, e.badgeRank]),
        [
          ["carol", 1, 110_000, 10, 1],
          ["owner", 2, 106_000, 6, 2],
          ["alice", 3, 106_000, 6, 3],
          ["bob", 4, 102_000, 2, null],
        ]
      );
      const carol = ended.league.rankings[0];
      assert.equal(carol.cashBalance, 50_000);
      assert.equal(carol.holdingsValue, 60_000);
      assert.deepEqual(ended.league.unrankedMembers.map((e) => e.userId), ["idle"]);
      assert.equal(ended.league.finalRank, 2, "viewer summary carries the stored rank");
      assert.equal(ended.league.badgeRank, 2);

      const mine = await h.leagueRepo.listMyLeagues("owner", finalizeAt + HOUR);
      assert.equal(mine[0].finalRank, 2);
      assert.equal(mine[0].finalTotalValue, 106_000);
      assert.equal(mine[0].badgeRank, 2);
    }
  } finally {
    for (const h of harnesses) h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 6. Access check before lazy finalization
// ---------------------------------------------------------------------------

test("6. Private ended league: logged-out (401) and non-member (403) reads never trigger finalization", async () => {
  const harnesses = buildLeagueHarnesses("security");
  try {
    for (const h of harnesses) {
      const { leagueId } = await seedCompetitionLeague(h, { visibility: "private" });
      const spy = new SpyValuator(12_000);
      const readAt = END_MS + 10 * MIN;

      const anonymous = await h.leagueRepo.getLeagueDetail(leagueId, null, readAt, spy);
      assert.equal(anonymous.ok, false);
      if (!anonymous.ok) assert.equal(anonymous.code, "AUTH_REQUIRED");

      const outsider = await h.leagueRepo.getLeagueDetail(leagueId, "stranger", readAt, spy);
      assert.equal(outsider.ok, false);
      if (!outsider.ok) assert.equal(outsider.code, "FORBIDDEN");

      const kicked = await h.leagueRepo.getLeagueDetail(leagueId, "kicked", readAt, spy);
      assert.equal(kicked.ok, false);

      const viaApi = await handleLeagueDetailGet({
        auth: { authConfigured: true, sessionUser: null },
        repo: h.leagueRepo,
        leagueId,
        valuator: spy,
        nowMs: readAt,
      });
      assert.equal(viaApi.status, 401);

      assert.equal(spy.atCalls, 0, `${h.label}: no finalization before access check`);
      assert.equal(spy.liveCalls, 0);
      const finalizedAt = h.mem
        ? h.mem.rows(leagues).find((l) => l.id === leagueId)!.finalizedAt
        : readFileLeagueStore(h.leagueFilePath!).leagues[leagueId].finalizedAt;
      assert.equal(finalizedAt, null);

      const member = await h.leagueRepo.getLeagueDetail(leagueId, "alice", readAt, spy);
      assert.equal(member.ok, true);
      if (member.ok) assert.equal(member.league.isFinalized, true);
      assert.equal(spy.atCalls, 1);
    }
  } finally {
    for (const h of harnesses) h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 7. Cron handler
// ---------------------------------------------------------------------------

test("7. Cron handler runs league finalization isolated from kickoff reminders", async (t) => {
  const kickoff: KickoffDispatchSummary = {
    fixturesChecked: 2,
    notificationsCreated: 1,
    pushesSent: 0,
    expiredSubscriptionsRemoved: 0,
  };
  const leagueSummary: LeagueFinalizationSummary = {
    checked: 1,
    finalized: 1,
    alreadyFinalized: 0,
    failed: 0,
  };
  const auth = { authorizationHeader: "Bearer cron-secret", cronSecret: "cron-secret" };

  const legacy = await handleKickoffCronRequest({ ...auth, run: async () => kickoff });
  assert.deepEqual(legacy, { status: 200, body: { success: true, ...kickoff } });

  const both = await handleKickoffCronRequest({
    ...auth,
    run: async () => kickoff,
    finalizeLeagues: async () => leagueSummary,
  });
  assert.equal(both.status, 200);
  assert.deepEqual(both.body, { success: true, ...kickoff, leagueFinalization: leagueSummary });

  const errorLog = t.mock.method(console, "error", () => {});

  let finalizeCalls = 0;
  const kickoffFails = await handleKickoffCronRequest({
    ...auth,
    run: async () => {
      throw new Error("push provider down");
    },
    finalizeLeagues: async () => {
      finalizeCalls += 1;
      return leagueSummary;
    },
  });
  assert.equal(finalizeCalls, 1, "finalization still runs when reminders fail");
  assert.equal(kickoffFails.status, 500);
  assert.equal(kickoffFails.body.success, false);
  assert.deepEqual(kickoffFails.body.failedJobs, ["kickoffNotifications"]);
  assert.deepEqual(kickoffFails.body.leagueFinalization, leagueSummary);

  const leaguesFail = await handleKickoffCronRequest({
    ...auth,
    run: async () => kickoff,
    finalizeLeagues: async () => {
      throw new Error("db down");
    },
  });
  assert.equal(leaguesFail.status, 500);
  assert.equal(leaguesFail.body.notificationsCreated, 1);
  assert.deepEqual(leaguesFail.body.failedJobs, ["leagueFinalization"]);
  assert.equal(leaguesFail.body.leagueFinalization, null);
  assert.deepEqual(
    errorLog.mock.calls.map((call) => (call.arguments[1] as Error).message),
    ["push provider down", "db down"]
  );
  errorLog.mock.restore();

  let unauthorizedCalls = 0;
  const unauthorized = await handleKickoffCronRequest({
    authorizationHeader: "Bearer wrong",
    cronSecret: "cron-secret",
    run: async () => kickoff,
    finalizeLeagues: async () => {
      unauthorizedCalls += 1;
      return leagueSummary;
    },
  });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorizedCalls, 0);

  // End to end with a repository: a failing league does not stop the others.
  const [h] = buildLeagueHarnesses("cron").filter((x) => x.label === "file");
  try {
    const { leagueId } = await seedCompetitionLeague(h);
    const spy = new SpyValuator(10_000);
    const res = await handleKickoffCronRequest({
      ...auth,
      run: async () => kickoff,
      finalizeLeagues: () => h.leagueRepo.finalizeDueLeagues(spy, END_MS + MIN),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.leagueFinalization, { checked: 1, finalized: 1, alreadyFinalized: 0, failed: 0 });
    assert.notEqual(readFileLeagueStore(h.leagueFilePath!).leagues[leagueId].finalizedAt, null);

    const brokenSpy = new SpyValuator(10_000);
    brokenSpy.valueWalletsAt = async () => {
      throw new Error("valuation failed");
    };
    const second = await seedCompetitionLeague(h, { ownerId: "owner2" });
    const failed = await h.leagueRepo.finalizeDueLeagues(brokenSpy, END_MS + 2 * MIN);
    assert.deepEqual(failed, { checked: 1, finalized: 0, alreadyFinalized: 0, failed: 1 });
    assert.equal(readFileLeagueStore(h.leagueFilePath!).leagues[second.leagueId].finalizedAt, null);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// 8. Badges API
// ---------------------------------------------------------------------------

test("8. GET /api/leagues/badges: 401 without session, 403 impersonation, own top-3 badges otherwise", async () => {
  const USER_A: AuthenticatedUser = {
    id: "1111aaaa-1111-4111-8111-111111111111",
    email: "alice@example.com",
    nickname: "앨리스",
    role: "user",
  };
  const USER_B: AuthenticatedUser = {
    id: "2222bbbb-2222-4222-8222-222222222222",
    email: "bob@example.com",
    nickname: "밥",
    role: "user",
  };
  const harnesses = buildLeagueHarnesses("badges");
  try {
    for (const h of harnesses) {
      const { leagueId } = await seedCompetitionLeague(h, { ownerId: USER_A.id });
      const finalized = await h.leagueRepo.finalizeLeague(leagueId, new SpyValuator(12_000), END_MS + MIN);
      assert.equal(finalized.status, "finalized", h.label);

      const anonymous = await handleUserBadgesGet({
        auth: { authConfigured: true, sessionUser: null },
        repo: h.leagueRepo,
      });
      assert.equal(anonymous.status, 401);

      const impersonation = await handleUserBadgesGet({
        auth: { authConfigured: true, sessionUser: USER_A },
        repo: h.leagueRepo,
        requestedUserId: USER_B.id,
      });
      assert.equal(impersonation.status, 403);

      const own = await handleUserBadgesGet({
        auth: { authConfigured: true, sessionUser: USER_A },
        repo: h.leagueRepo,
      });
      assert.equal(own.status, 200, h.label);
      assert.deepEqual(
        (own.body.badges as Array<Record<string, unknown>>).map((b) => [
          b.leagueId,
          b.leagueName,
          b.rank,
          b.endsAt,
          b.finalTotalValue,
          b.finalReturnPct,
        ]),
        [[leagueId, "L3 리그", 2, new Date(END_MS).toISOString(), 106_000, 6]]
      );

      // Demo mode: the requested user id identifies the caller.
      const demo = await handleUserBadgesGet({
        auth: { authConfigured: false, sessionUser: null },
        repo: h.leagueRepo,
        requestedUserId: "carol",
      });
      assert.equal(demo.status, 200);
      assert.deepEqual(
        (demo.body.badges as Array<Record<string, unknown>>).map((b) => b.rank),
        [1]
      );
      const demoNoUser = await handleUserBadgesGet({
        auth: { authConfigured: false, sessionUser: null },
        repo: h.leagueRepo,
      });
      assert.equal(demoNoUser.status, 401);

      const noBadge = await handleUserBadgesGet({
        auth: { authConfigured: false, sessionUser: null },
        repo: h.leagueRepo,
        requestedUserId: "bob",
      });
      assert.deepEqual(noBadge.body.badges, []);
    }
  } finally {
    for (const h of harnesses) h.cleanup();
  }
});

test("9. Detail API serves a live ranking for a running league through the injected valuator", async () => {
  const [h] = buildLeagueHarnesses("detail-api").filter((x) => x.label === "postgres");
  try {
    const { leagueId } = await seedCompetitionLeague(h);
    const spy = new SpyValuator(8_000);
    spy.hasLiveMatch = false;
    const res = await handleLeagueDetailGet({
      auth: { authConfigured: false, sessionUser: null },
      repo: h.leagueRepo,
      leagueId,
      requestedUserId: "bob",
      valuator: spy,
      nowMs: END_MS - HOUR,
    });
    assert.equal(res.status, 200);
    const league = res.body.league as {
      rankings: Array<{ userId: string; rank: number; totalValue: number; isSelf: boolean }>;
      hasLiveMatch: boolean;
      isFinalized: boolean;
    };
    assert.equal(spy.liveCalls, 1);
    assert.equal(league.isFinalized, false);
    assert.equal(league.hasLiveMatch, false);
    // 8,000 per share: bob 90k+8k, owner/alice 70k+24k, carol 50k+40k.
    assert.deepEqual(
      league.rankings.map((e) => [e.userId, e.rank, e.totalValue]),
      [["bob", 1, 98_000], ["owner", 2, 94_000], ["alice", 3, 94_000], ["carol", 4, 90_000]]
    );
    assert.equal(league.rankings.find((e) => e.isSelf)?.userId, "bob");
    assert.equal(h.mem!.rows(leagues).find((l) => l.id === leagueId)!.finalizedAt, null);
  } finally {
    h.cleanup();
  }
});

test("10. An ended league whose match is not settled waits, and its page still opens", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  class WaitingValuator extends SpyValuator {
    isWaiting = true;
    override async valueWalletsAt(endsAtMs: number, request: LeagueValuationRequest) {
      if (this.isWaiting) throw new LeagueValuationPendingError("af-77");
      return super.valueWalletsAt(endsAtMs, request);
    }
  }
  const harnesses = buildLeagueHarnesses("pending");
  try {
    for (const h of harnesses) {
      const { leagueId } = await seedCompetitionLeague(h);
      const valuator = new WaitingValuator(12_000);
      const nowMs = END_MS + MIN;
      warnings.mock.resetCalls();
      assert.deepEqual(await h.leagueRepo.finalizeDueLeagues(valuator, nowMs), {
        checked: 1,
        finalized: 0,
        alreadyFinalized: 0,
        failed: 1,
      });
      assert.match(String(warnings.mock.calls[0]?.arguments.join(" ")), /af-77/, h.label);

      const waiting = await h.leagueRepo.getLeagueDetail(leagueId, "owner", nowMs, valuator);
      assert.ok(waiting.ok, h.label);
      assert.equal(waiting.league.isFinalized, false);
      assert.equal(waiting.league.rankings[0]?.userId, "carol");
      assert.equal((await h.leagueRepo.listUserBadges("carol")).length, 0);

      valuator.isWaiting = false;
      const summary = await h.leagueRepo.finalizeDueLeagues(valuator, nowMs + 5 * MIN);
      assert.equal(summary.finalized, 1, h.label);
      const done = await h.leagueRepo.getLeagueDetail(leagueId, "owner", nowMs + 6 * MIN, valuator);
      assert.ok(done.ok && done.league.isFinalized);

      // Any other failure of the valuation is still an error.
      const broken = new SpyValuator(1);
      broken.valueWalletsAt = async () => {
        throw new Error("no database");
      };
      const other = await seedCompetitionLeague(h, { ownerId: "second-owner" });
      await assert.rejects(
        h.leagueRepo.getLeagueDetail(other.leagueId, "second-owner", nowMs, broken),
        /no database/
      );
    }
  } finally {
    for (const h of harnesses) h.cleanup();
  }
});

test("11. A waiting league is tried once more after its match was requested, and another one starts each run", async (t) => {
  t.mock.method(console, "warn", () => {});
  const settled = new Set<string>();
  class WaitingValuator extends SpyValuator {
    override async valueWalletsAt(endsAtMs: number, request: LeagueValuationRequest) {
      if (!settled.has("af-77")) throw new LeagueValuationPendingError("af-77");
      return super.valueWalletsAt(endsAtMs, request);
    }
  }
  const harnesses = buildLeagueHarnesses("pending-refresh");
  try {
    for (const h of harnesses) {
      settled.clear();
      await seedCompetitionLeague(h);
      await seedCompetitionLeague(h, { ownerId: "second-owner" });
      const valuator = new WaitingValuator(12_000);
      const nowMs = END_MS + MIN;
      const requested: string[] = [];

      // Requested, but still without a result: both leagues wait for the next run.
      const waiting = await h.leagueRepo.finalizeDueLeagues(valuator, nowMs, async (matchId) => {
        requested.push(matchId);
        return true;
      });
      assert.deepEqual(waiting, { checked: 2, finalized: 0, alreadyFinalized: 0, failed: 2 }, h.label);
      assert.deepEqual(requested, ["af-77", "af-77"], h.label);

      // A failing request stops neither the run nor the other league.
      const broken = await h.leagueRepo.finalizeDueLeagues(valuator, nowMs, async () => {
        throw new Error("no network");
      });
      assert.equal(broken.failed, 2, h.label);

      // With few requests per run, the same league must not always be the first to ask.
      const firstLeagueOf = async (atMs: number) => {
        let first: string | undefined;
        const original = h.leagueRepo.finalizeLeague.bind(h.leagueRepo);
        const spy = t.mock.method(h.leagueRepo, "finalizeLeague", async (...args: Parameters<typeof original>) => {
          first ??= args[0];
          return original(...args);
        });
        await h.leagueRepo.finalizeDueLeagues(valuator, atMs);
        spy.mock.restore();
        return first;
      };
      const firsts = [await firstLeagueOf(nowMs), await firstLeagueOf(nowMs + 5 * MIN)];
      assert.equal(new Set(firsts).size, 2, h.label);

      requested.length = 0;
      const done = await h.leagueRepo.finalizeDueLeagues(valuator, nowMs, async (matchId) => {
        requested.push(matchId);
        settled.add(matchId);
        return true;
      });
      assert.deepEqual(done, { checked: 2, finalized: 2, alreadyFinalized: 0, failed: 0 }, h.label);
      assert.deepEqual(requested, ["af-77"], `${h.label}: the second league needs no request`);
    }
  } finally {
    for (const h of harnesses) h.cleanup();
  }
});

test("12. Finalization values the wallets outside its transaction, and again after a wallet changed", async () => {
  const harnesses = buildLeagueHarnesses("valuation-connection");
  try {
    const h = harnesses[0];
    const { mem } = h;
    assert.ok(mem);
    const { leagueId, walletByUser } = await seedCompetitionLeague(h);
    const walletId = walletByUser.get("bob")!;
    // The valuation reads through the same connection pool: a transaction that waits for it
    // holds a connection, and enough of them at once leave none for the reads.
    const openTransactions: number[] = [];
    const quantities = [4, 5];
    class ChangingValuator extends SpyValuator {
      override async valueWalletsAt(endsAtMs: number, request: LeagueValuationRequest) {
        const { transactions, commits, rollbacks } = mem!.stats;
        openTransactions.push(transactions - commits - rollbacks);
        const result = await super.valueWalletsAt(endsAtMs, request);
        const quantity = quantities.shift();
        const row = mem!.rows(holdings).find((holding) => holding.walletId === walletId);
        assert.ok(row);
        if (quantity !== undefined) {
          await mem!.asDb().update(holdings).set({ quantity }).where(eq(holdings.walletId, walletId));
        }
        return result;
      }
    }
    const valuator = new ChangingValuator(12_000);
    const result = await h.leagueRepo.finalizeLeague(leagueId, valuator, END_MS + MIN);
    assert.equal(result.status, "finalized");
    assert.deepEqual(openTransactions, [0, 0, 0]);
    const bob = mem.rows(leagueMembers).find((m) => m.leagueId === leagueId && m.userId === "bob");
    assert.equal(bob?.finalTotalValue, 90_000 + 5 * 12_000, "the holdings of the last reading count");

    // Wallets that never stop changing leave the league for the next run.
    const other = await seedCompetitionLeague(h, { ownerId: "second-owner" });
    let quantity = 10;
    const restless = new SpyValuator(12_000);
    const value = restless.valueWalletsAt.bind(restless);
    restless.valueWalletsAt = async (endsAtMs, request) => {
      const valued = await value(endsAtMs, request);
      quantity += 1;
      await mem
        .asDb()
        .update(holdings)
        .set({ quantity })
        .where(eq(holdings.walletId, other.walletByUser.get("bob")!));
      return valued;
    };
    await assert.rejects(h.leagueRepo.finalizeLeague(other.leagueId, restless, END_MS + MIN));
    assert.equal(restless.atCalls, 3);
    const row = mem.rows(leagues).find(({ id }) => id === other.leagueId);
    assert.equal(row?.finalizedAt ?? null, null);
  } finally {
    for (const h of harnesses) h.cleanup();
  }
});

test("13. A league that waits for several matches asks for them in one run, each of them once", async (t) => {
  t.mock.method(console, "warn", () => {});
  const harnesses = buildLeagueHarnesses("pending-several");
  try {
    for (const h of harnesses) {
      await seedCompetitionLeague(h);
      const waitingFor = ["af-1", "af-2", "af-3"];
      const valuator = new SpyValuator(12_000);
      const value = valuator.valueWalletsAt.bind(valuator);
      valuator.valueWalletsAt = async (endsAtMs, request) => {
        if (waitingFor[0]) throw new LeagueValuationPendingError(waitingFor[0]);
        return value(endsAtMs, request);
      };
      const requested: string[] = [];
      const summary = await h.leagueRepo.finalizeDueLeagues(valuator, END_MS + MIN, async (matchId) => {
        requested.push(matchId);
        waitingFor.shift();
        return true;
      });
      assert.deepEqual(requested, ["af-1", "af-2", "af-3"], h.label);
      assert.equal(summary.finalized, 1, h.label);
    }
  } finally {
    for (const h of harnesses) h.cleanup();
  }
});
