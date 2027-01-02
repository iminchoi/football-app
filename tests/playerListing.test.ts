import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ActiveMatchContext, Match } from "../src/types/index.ts";
import { computeAutoBasePrice } from "../src/lib/marketPricingSpec.ts";
import {
  buildInitialListing,
  collectListingCandidates,
  computeListingBasePrice,
  resolveProvisionalListingUpdate,
  type PlayerListingCandidate,
} from "../src/lib/playerListing.ts";
import {
  MemoryPlayerListingRepository,
  PostgresPlayerListingRepository,
  applyPlayerListings,
} from "../src/lib/repositories/playerListingRepository.ts";
import type { PitchTradeDb } from "../src/db/index.ts";
import type { playerListings } from "../src/db/schema.ts";
import { handleOrdersPost } from "../src/lib/auth/apiAuthService.ts";
import { FileLedgerRepository } from "../src/lib/repositories/ledgerRepository.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { createOrderPriceVerifier } from "../src/lib/orders/orderPriceVerifier.ts";
import { MemoryFixturePricingInputsRepository } from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { computeMatchPlayerSync } from "../src/store/slices/syncMatchPlayers.ts";

const PLAYER_ID = "af-p-4242";
const SEED = `${PLAYER_ID}-Test Winger`;

function candidate(
  clubLeagueId: string | null,
  age: number | null
): PlayerListingCandidate {
  return {
    playerId: PLAYER_ID,
    facts: { position: "RW", clubLeagueId, age, seed: SEED },
  };
}

function makeLiveApiMatch(overrides: Partial<Match> = {}): Match {
  return {
    id: "af-900001",
    leagueId: "pl-2021",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    status: "UPCOMING",
    minute: 0,
    kickoffTime: "23:00",
    isInternational: false,
    homeTeam: {
      id: "ars",
      name: "Arsenal",
      shortName: "ARS",
      color: "#EF0107",
      lineup: [{ id: PLAYER_ID, name: "Test Winger", position: "RW", shirtNumber: 11 }],
    },
    awayTeam: { id: "che", name: "Chelsea", shortName: "CHE", color: "#034694" },
    highlightText: "킥오프 23:00 (KST)",
    ...overrides,
  };
}

test("base price formula: prestige bonus only for exact PL / CL ids, never for national-team competitions", () => {
  const at = (leagueId: string) => computeAutoBasePrice("RW", leagueId, undefined, SEED);
  const neutral = at("neutral");
  assert.equal(at("pl-2021"), neutral + 800);
  assert.equal(at("cl"), neutral + 800);
  assert.equal(at("ppl"), neutral, "Primeira Liga must not match the PL bonus by substring");
  assert.equal(at("wc"), neutral);
  assert.equal(at("ec"), neutral);
  assert.equal(at("elc"), neutral);
});

test("only national-team-only listings are provisional; a missing age never is", () => {
  assert.equal(buildInitialListing(candidate(null, 25)).isProvisional, true);
  assert.equal(buildInitialListing(candidate(null, null)).isProvisional, true);
  const noAge = buildInitialListing(candidate("pl-2021", null));
  assert.equal(noAge.isProvisional, false);
  assert.equal(noAge.basePrice, computeAutoBasePrice("RW", "pl-2021", undefined, SEED));
  const wonderkid = buildInitialListing(candidate("pl-2021", 19));
  assert.equal(wonderkid.isProvisional, false);
  assert.equal(wonderkid.basePrice, computeAutoBasePrice("RW", "pl-2021", 19, SEED));
  assert.ok(wonderkid.basePrice < 5_000, "wonderkid rule applies when age came at listing");
});

test("the first club fixture finalizes a provisional listing and keeps the listing-time age", () => {
  const fromAMatch = buildInitialListing(candidate(null, 20));
  assert.equal(fromAMatch.basePrice, computeListingBasePrice(candidate(null, 20).facts));

  const clubSeen = resolveProvisionalListingUpdate(fromAMatch, candidate("pl-2021", 23));
  assert.ok(clubSeen);
  assert.equal(clubSeen.listedLeagueId, "pl-2021");
  assert.equal(clubSeen.listedAge, 20, "age from the first listing is kept");
  assert.equal(clubSeen.isProvisional, false);

  const noAgeAtListing = buildInitialListing(candidate(null, null));
  const laterAge = resolveProvisionalListingUpdate(noAgeAtListing, candidate("pd", 19));
  assert.equal(laterAge?.listedAge, null, "an age seen after listing is ignored");
  assert.equal(laterAge?.basePrice, computeAutoBasePrice("RW", "pd", undefined, SEED));

  assert.equal(
    resolveProvisionalListingUpdate(fromAMatch, candidate(null, 31)),
    null,
    "another national-team match changes nothing"
  );
  assert.equal(
    resolveProvisionalListingUpdate(clubSeen, candidate("cl", 22)),
    null,
    "a final listing never changes (transfer / birthday)"
  );
});

test("memory repository: first write wins, a filled order freezes a provisional listing", async () => {
  const repo = new MemoryPlayerListingRepository();
  const first = (await repo.ensureListings([candidate(null, null)])).get(PLAYER_ID);
  assert.ok(first?.isProvisional);

  repo.freezeListingSync(PLAYER_ID);
  const afterClub = (await repo.ensureListings([candidate("pl-2021", null)])).get(PLAYER_ID);
  assert.equal(afterClub?.basePrice, first.basePrice);
  assert.equal(afterClub?.isProvisional, false);
});

test("match lists carry the stored listing price; demo fixtures are not listed", async () => {
  const repo = new MemoryPlayerListingRepository();
  const demo = makeLiveApiMatch({ id: "m-demo" });
  const [listed, demoOut] = await applyPlayerListings([makeLiveApiMatch(), demo], repo);
  const stored = await repo.getListing(PLAYER_ID);
  assert.ok(stored);
  assert.equal(listed.homeTeam.lineup?.[0].basePrice, stored.basePrice);
  assert.equal(demoOut.homeTeam.lineup?.[0].basePrice, undefined);
  assert.equal(collectListingCandidates([demo]).length, 0);
});

test("order verifier uses the stored (frozen) listing price instead of the formula", async () => {
  const nowMs = Date.parse("2026-12-14T10:00:00Z");
  const fixtureCache = new MemoryFixtureCacheRepository();
  await fixtureCache.updateFixtureDetail({
    fixtureId: 900001,
    update: () => makeLiveApiMatch(),
    fetchedAtMs: nowMs,
    ttlMs: 300_000,
  });
  const listings = new MemoryPlayerListingRepository();
  // Listed first by a national-team match, then frozen by a fill.
  const frozen = (await listings.ensureListings([candidate(null, null)])).get(PLAYER_ID)!;
  listings.freezeListingSync(PLAYER_ID);

  const verifier = createOrderPriceVerifier({
    pricingInputs: new MemoryFixturePricingInputsRepository(),
    fixtureCache,
    playerListings: listings,
    staticPlayers: [],
    staticMatches: [],
    resolveKstTodayStr: () => "2026-12-14",
  });
  const matchContext: ActiveMatchContext = {
    matchId: "af-900001",
    competition: "프리미어리그",
    homeTeam: "ARS",
    awayTeam: "CHE",
    homeScore: 0,
    awayScore: 0,
    status: "PRE",
    kickoffTime: "23:00",
    minute: 0,
  };

  const ok = await verifier.verify({
    playerId: PLAYER_ID,
    matchStatus: "UPCOMING",
    basePrice: frozen.basePrice,
    currentPrice: frozen.basePrice,
    matchContext,
    nowMs,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.basePrice, frozen.basePrice);

  const plFormula = computeAutoBasePrice("RW", "pl-2021", undefined, SEED);
  assert.notEqual(plFormula, frozen.basePrice);
  const stale = await verifier.verify({
    playerId: PLAYER_ID,
    matchStatus: "UPCOMING",
    basePrice: plFormula,
    currentPrice: plFormula,
    matchContext,
    nowMs,
  });
  assert.equal(stale.ok, false);
  assert.equal(!stale.ok && stale.code, "PRICE_MISMATCH");
});

test("file ledger rejects a fill at a superseded base price and freezes the listing on the first fill", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-listing-"));
  const listings = new MemoryPlayerListingRepository();
  const ledger = new FileLedgerRepository({
    ledgerFilePath: path.join(dir, "ledger.json"),
    playerListings: listings,
  });
  const listing = (await listings.ensureListings([candidate(null, null)])).get(PLAYER_ID)!;
  const order = {
    userId: "listing-trader",
    side: "BUY" as const,
    playerId: PLAYER_ID,
    quantity: 1,
    matchStatus: "UPCOMING" as const,
  };

  const stale = await ledger.executeOrder({
    ...order,
    idempotencyKey: "listing-stale",
    basePrice: listing.basePrice + 500,
    currentPrice: listing.basePrice + 500,
  });
  assert.equal(stale.success, false);
  assert.equal(stale.code, "CONFLICT");
  assert.equal(listings.getListingSync(PLAYER_ID)?.isProvisional, true);

  const filled = await ledger.executeOrder({
    ...order,
    idempotencyKey: "listing-ok",
    basePrice: listing.basePrice,
    currentPrice: listing.basePrice,
  });
  assert.equal(filled.success, true);
  assert.equal(listings.getListingSync(PLAYER_ID)?.isProvisional, false);
  FileLedgerRepository.clearMemoryForTesting(path.join(dir, "ledger.json"));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an order under an alias of the player id freezes the listing and fills the holding of the player", async () => {
  const nowMs = Date.parse("2026-12-14T10:00:00Z");
  for (const alias of ["4242", "api-p-4242", PLAYER_ID]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pt-listing-"));
    const ledgerFilePath = path.join(dir, "ledger.json");
    const playerListings = new MemoryPlayerListingRepository();
    const ledger = new FileLedgerRepository({ ledgerFilePath, playerListings });
    const fixtureCache = new MemoryFixtureCacheRepository();
    await fixtureCache.updateFixtureDetail({
      fixtureId: 900001,
      update: () => makeLiveApiMatch({ leagueId: "wc", isInternational: true }),
      fetchedAtMs: nowMs,
      ttlMs: 300_000,
    });
    const { basePrice } = (await playerListings.ensureListings([candidate(null, null)])).get(PLAYER_ID)!;
    assert.equal(playerListings.getListingSync(PLAYER_ID)?.isProvisional, true);

    const { status, body } = await handleOrdersPost({
      auth: {
        authConfigured: true,
        sessionUser: { id: "alias-trader", email: "a@example.com", nickname: "a", role: "user" },
      },
      repo: ledger,
      priceVerifier: createOrderPriceVerifier({
        pricingInputs: new MemoryFixturePricingInputsRepository(),
        fixtureCache,
        playerListings,
        staticPlayers: [],
        staticMatches: [],
        resolveKstTodayStr: () => "2026-12-14",
      }),
      nowMs,
      body: {
        idempotencyKey: "alias",
        side: "BUY",
        playerId: alias,
        quantity: 1,
        matchStatus: "UPCOMING",
        basePrice,
        currentPrice: basePrice,
        matchContext: { matchId: "af-900001", status: "PRE", homeScore: 0, awayScore: 0 },
      },
    });
    assert.equal(status, 200, `${alias} ${JSON.stringify(body)}`);
    assert.equal(playerListings.getListingSync(PLAYER_ID)?.isProvisional, false, alias);
    const portfolio = await ledger.getPortfolio("alias-trader", { autoCreate: false });
    assert.deepEqual(Object.keys(portfolio?.holdings ?? {}), [PLAYER_ID], alias);
    FileLedgerRepository.clearMemoryForTesting(ledgerFilePath);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("client store lists new players at the server price and rebases them when it changes", () => {
  const withPrice = (basePrice: number): Match => {
    const m = makeLiveApiMatch();
    return {
      ...m,
      homeTeam: {
        ...m.homeTeam,
        lineup: [{ ...m.homeTeam.lineup![0], basePrice }],
      },
    };
  };
  const baseInput = {
    playerPrices: {},
    matches: [],
    todayMatches: [],
    activeMatchContext: null,
    todayStr: "2026-12-14",
  };

  const first = computeMatchPlayerSync({
    ...baseInput,
    incomingMatches: [withPrice(7_774)],
    players: [],
  });
  const listed = first?.players?.find((p) => p.id === PLAYER_ID);
  assert.equal(listed?.basePrice, 7_770);
  assert.equal(listed?.currentPrice, 7_770);

  const second = computeMatchPlayerSync({
    ...baseInput,
    incomingMatches: [withPrice(9_000)],
    players: first!.players!,
  });
  const rebased = second?.players?.find((p) => p.id === PLAYER_ID);
  assert.equal(rebased?.basePrice, 9_000);
  assert.equal(rebased?.currentPrice, 9_000);
});

test("postgres player listing repo reads before inserting, caches only final rows, picks up external updates, and caps update concurrency", async () => {
  type DbRow = typeof playerListings.$inferSelect;
  const rows = new Map<string, DbRow>();
  const counts = { select: 0, insert: 0, update: 0 };
  let activeUpdates = 0;
  let maxConcurrentUpdates = 0;
  let updateDelayMs = 0;

  const makeCandidateFor = (
    playerId: string,
    clubLeagueId: string | null,
    age: number | null
  ) => ({
    playerId,
    facts: {
      position: "RW" as const,
      clubLeagueId,
      age,
      seed: `${playerId}-Player`,
    },
  });

  const fakeDb = {
    select: () => ({
      from: () => ({
        where: async () => {
          counts.select += 1;
          return Array.from(rows.values());
        },
      }),
    }),
    insert: () => ({
      values: (values: DbRow[]) => ({
        onConflictDoNothing: async () => {
          counts.insert += 1;
          for (const v of values) {
            if (!rows.has(v.playerId)) rows.set(v.playerId, v);
          }
        },
      }),
    }),
    update: () => ({
      set: (patch: Partial<DbRow>) => ({
        where: () => ({
          returning: async () => {
            counts.update += 1;
            activeUpdates += 1;
            maxConcurrentUpdates = Math.max(maxConcurrentUpdates, activeUpdates);
            try {
              if (updateDelayMs > 0) {
                await new Promise((resolve) => setTimeout(resolve, updateDelayMs));
              }
              for (const [id, current] of rows) {
                if (current.isProvisional) {
                  const next: DbRow = { ...current, ...patch };
                  rows.set(id, next);
                  return [next];
                }
              }
              return [];
            } finally {
              activeUpdates -= 1;
            }
          },
        }),
      }),
    }),
  } as unknown as PitchTradeDb;

  const repo = new PostgresPlayerListingRepository(fakeDb);
  const nowDate = new Date(1_000_000);

  // 1. Pre-existing finalized row: SELECT only (0 inserts), then served from memory cache (0 queries).
  const initialFinal = buildInitialListing(candidate("pl-2021", 24));
  rows.set(PLAYER_ID, {
    ...initialFinal,
    createdAt: nowDate,
    updatedAt: nowDate,
  });
  const firstRead = await repo.ensureListings([candidate("pl-2021", 24)]);
  assert.equal(firstRead.get(PLAYER_ID)?.basePrice, initialFinal.basePrice);
  assert.deepEqual(counts, { select: 1, insert: 0, update: 0 });

  const cachedRead = await repo.ensureListings([candidate("pl-2021", 24)]);
  assert.equal(cachedRead.get(PLAYER_ID)?.basePrice, initialFinal.basePrice);
  assert.deepEqual(counts, { select: 1, insert: 0, update: 0 });

  // 2. Provisional row stays uncached so a freeze/update from another instance is seen immediately.
  rows.clear();
  const repo2 = new PostgresPlayerListingRepository(fakeDb);
  counts.select = 0;
  counts.insert = 0;
  counts.update = 0;

  const prov1 = await repo2.ensureListings([candidate(null, 21)]);
  assert.equal(prov1.get(PLAYER_ID)?.isProvisional, true);
  assert.deepEqual(counts, { select: 2, insert: 1, update: 0 });

  // Another server instance finalizes the provisional row with a new base price.
  const externalFinalPrice = prov1.get(PLAYER_ID)!.basePrice + 800;
  rows.set(PLAYER_ID, {
    ...rows.get(PLAYER_ID)!,
    basePrice: externalFinalPrice,
    listedLeagueId: "pl-2021",
    isProvisional: false,
  });

  const afterExternalFreeze = await repo2.ensureListings([candidate(null, 21)]);
  assert.equal(afterExternalFreeze.get(PLAYER_ID)?.basePrice, externalFinalPrice);
  assert.equal(afterExternalFreeze.get(PLAYER_ID)?.isProvisional, false);
  assert.equal(counts.select, 3);

  // Now finalized: subsequent calls hit memory cache with zero DB queries.
  const prevCounts = { ...counts };
  await repo2.ensureListings([candidate("cl", 22)]);
  assert.deepEqual(counts, prevCounts);

  // 3. Batch provisional upgrades respect concurrency limit (max 2 in flight).
  rows.clear();
  const repo3 = new PostgresPlayerListingRepository(fakeDb);
  const batchIds = Array.from({ length: 6 }, (_, i) => `af-p-batch-${i}`);
  for (const id of batchIds) {
    const prov = buildInitialListing(makeCandidateFor(id, null, 22));
    rows.set(id, { ...prov, createdAt: nowDate, updatedAt: nowDate });
  }
  activeUpdates = 0;
  maxConcurrentUpdates = 0;
  updateDelayMs = 15;
  const upgradedBatch = await repo3.ensureListings(
    batchIds.map((id) => makeCandidateFor(id, "pl-2021", 22))
  );
  assert.equal(upgradedBatch.size, batchIds.length);
  assert.equal(maxConcurrentUpdates, 2, "provisional updates must run at most 2 concurrently");
});
