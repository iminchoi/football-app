import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import {
  holdings,
  leagueMembers,
  leagues,
  ledgerEntries,
  playerListings,
  users,
  wallets,
} from "../src/db/schema.ts";
import type { Match, Player } from "../src/types/index.ts";
import type { AuthenticatedUser } from "../src/lib/supabase/config.ts";
import {
  handleOrdersPost,
  handlePortfolioGet,
} from "../src/lib/auth/apiAuthService.ts";
import { createOrderPriceVerifier } from "../src/lib/orders/orderPriceVerifier.ts";
import { MemoryFixturePricingInputsRepository } from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  FileLeagueRepository,
  PostgresLeagueRepository,
  type LeagueRepository,
} from "../src/lib/repositories/leagueRepository.ts";
import {
  FileLedgerRepository,
  INITIAL_SEED_CASH,
  PostgresLedgerRepository,
  type LedgerRepository,
} from "../src/lib/repositories/ledgerRepository.ts";
import {
  clearFileLeagueStoreForTesting,
  readFileLeagueStore,
  writeFileLeagueStore,
} from "../src/lib/repositories/fileLeagueStore.ts";
import { asProviderMatch } from "./support/matchPricingFixture.ts";
import { MemoryDrizzleDb } from "./support/memoryDrizzleDb.ts";

const PG_TABLES = [
  users,
  leagues,
  wallets,
  leagueMembers,
  holdings,
  ledgerEntries,
  playerListings,
];

const START_MS = Date.parse("2026-12-20T00:00:00Z");
const MID_MS = Date.parse("2026-12-25T00:00:00Z");
const END_MS = Date.parse("2026-12-30T00:00:00Z");
const CREATE_MS = Date.parse("2026-12-18T00:00:00Z");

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

interface DualPair {
  label: "postgres" | "file";
  ledgerRepo: LedgerRepository;
  leagueRepo: LeagueRepository;
  getFirstFillAt: (walletId: string) => Promise<string | null>;
  markFinalized: (leagueId: string, finalizedAtIso: string) => Promise<void>;
  cleanup: () => void;
}

function buildDualPairs(tag: string): DualPair[] {
  const mem = new MemoryDrizzleDb(PG_TABLES);
  const pgLedger = new PostgresLedgerRepository(mem.asDb());
  const pgLeague = new PostgresLeagueRepository(mem.asDb());

  const ledgerPath = path.join(os.tmpdir(), `pitchtrade-lw-orders-${tag}.json`);
  const leaguePath = `${ledgerPath}.leagues.json`;
  const cleanupFile = () => {
    FileLedgerRepository.clearMemoryForTesting(ledgerPath);
    clearFileLeagueStoreForTesting(leaguePath);
    for (const fp of [ledgerPath, leaguePath]) {
      try {
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {
        // ignore cleanup errors
      }
    }
  };
  cleanupFile();
  const fileLedger = new FileLedgerRepository({ ledgerFilePath: ledgerPath });
  const fileLeague = new FileLeagueRepository({ ledgerRepo: fileLedger });

  return [
    {
      label: "postgres",
      ledgerRepo: pgLedger,
      leagueRepo: pgLeague,
      async getFirstFillAt(walletId: string) {
        const row = mem.rows(leagueMembers).find((m) => m.walletId === walletId);
        return row?.firstFillAt instanceof Date ? row.firstFillAt.toISOString() : null;
      },
      async markFinalized(leagueId: string, finalizedAtIso: string) {
        await mem
          .asDb()
          .update(leagues)
          .set({ finalizedAt: new Date(finalizedAtIso) })
          .where(eq(leagues.id, leagueId));
      },
      cleanup: () => {},
    },
    {
      label: "file",
      ledgerRepo: fileLedger,
      leagueRepo: fileLeague,
      async getFirstFillAt(walletId: string) {
        const store = readFileLeagueStore(leaguePath);
        return store.members.find((m) => m.walletId === walletId)?.firstFillAt ?? null;
      },
      async markFinalized(leagueId: string, finalizedAtIso: string) {
        const store = readFileLeagueStore(leaguePath);
        if (store.leagues[leagueId]) {
          store.leagues[leagueId].finalizedAt = finalizedAtIso;
          writeFileLeagueStore(leaguePath, store);
        }
      },
      cleanup: cleanupFile,
    },
  ];
}

test("1. League wallet lifecycle guards: RECRUITING 422, ACTIVE fill + first_fill_at once, idempotent replay preserves first_fill_at, ENDED & finalized 422, kicked 403", async () => {
  const pairs = buildDualPairs("lifecycle");
  try {
    for (const p of pairs) {
      const created = await p.leagueRepo.createLeague({
        ownerId: "owner",
        ownerNickname: "방장",
        name: "라이프사이클 리그",
        visibility: "public",
        competitionScope: [],
        maxMembers: 10,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(MID_MS),
        endsAt: new Date(END_MS),
        nowMs: CREATE_MS,
      });
      assert.equal(created.ok, true, p.label);
      if (!created.ok) continue;

      const joined = await p.leagueRepo.joinLeague({
        userId: "member",
        nickname: "멤버",
        leagueId: created.league.id,
        nowMs: CREATE_MS + 1000,
      });
      assert.equal(joined.ok, true, p.label);
      if (!joined.ok) continue;

      const ownerWalletId = created.walletId;
      const memberWalletId = joined.walletId;

      // 1) RECRUITING (before startsAt) -> 422 ORDER_GATE_REJECTED, firstFillAt remains null
      const preStart = await p.ledgerRepo.executeOrder({
        userId: "owner",
        walletId: ownerWalletId,
        idempotencyKey: `pre-${p.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: START_MS - 1,
      });
      assert.equal(preStart.success, false, p.label);
      assert.equal(preStart.code, "ORDER_GATE_REJECTED");
      assert.equal(await p.getFirstFillAt(ownerWalletId), null);

      // 2) Failed order during ACTIVE (insufficient funds) does NOT set firstFillAt
      const failedOrder = await p.ledgerRepo.executeOrder({
        userId: "owner",
        walletId: ownerWalletId,
        idempotencyKey: `fail-${p.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 50,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: START_MS + 1_000,
      });
      assert.equal(failedOrder.success, false, p.label);
      assert.equal(failedOrder.code, "INSUFFICIENT_FUNDS");
      assert.equal(await p.getFirstFillAt(ownerWalletId), null);

      // 3) First ACTIVE fill sets firstFillAt atomically
      const firstFillMs = START_MS + 5_000;
      const fill1 = await p.ledgerRepo.executeOrder({
        userId: "owner",
        walletId: ownerWalletId,
        idempotencyKey: `fill1-${p.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 2,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: firstFillMs,
      });
      assert.equal(fill1.success, true, p.label);
      assert.equal(fill1.portfolio?.cashBalance, 80_000);
      assert.equal(
        await p.getFirstFillAt(ownerWalletId),
        new Date(firstFillMs).toISOString()
      );

      // 4) Idempotent replay at a later timestamp does NOT mutate firstFillAt
      const replay1 = await p.ledgerRepo.executeOrder({
        userId: "owner",
        walletId: ownerWalletId,
        idempotencyKey: `fill1-${p.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 2,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: firstFillMs + 60_000,
      });
      assert.equal(replay1.success, true, p.label);
      assert.equal(replay1.idempotentReplay, true);
      assert.equal(
        await p.getFirstFillAt(ownerWalletId),
        new Date(firstFillMs).toISOString()
      );

      // 5) Second genuine fill preserves the ORIGINAL firstFillAt
      const fill2 = await p.ledgerRepo.executeOrder({
        userId: "owner",
        walletId: ownerWalletId,
        idempotencyKey: `fill2-${p.label}`,
        side: "BUY",
        playerId: "p-rice",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: firstFillMs + 120_000,
      });
      assert.equal(fill2.success, true, p.label);
      assert.equal(
        await p.getFirstFillAt(ownerWalletId),
        new Date(firstFillMs).toISOString()
      );

      // 6) ENDED (now === endsAt, hard stop even while matchStatus === LIVE) -> 422
      const atEnd = await p.ledgerRepo.executeOrder({
        userId: "owner",
        walletId: ownerWalletId,
        idempotencyKey: `end-${p.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: END_MS,
      });
      assert.equal(atEnd.success, false, p.label);
      assert.equal(atEnd.code, "ORDER_GATE_REJECTED");

      // 7) Kicked member -> 403 FORBIDDEN even during ACTIVE window
      const kick = await p.leagueRepo.kickMember({
        leagueId: created.league.id,
        actorId: "owner",
        targetUserId: "member",
        nowMs: START_MS + 10_000,
      });
      assert.equal(kick.ok, true, p.label);

      const kickedOrder = await p.ledgerRepo.executeOrder({
        userId: "member",
        walletId: memberWalletId,
        idempotencyKey: `kick-order-${p.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: START_MS + 15_000,
      });
      assert.equal(kickedOrder.success, false, p.label);
      assert.equal(kickedOrder.code, "FORBIDDEN");
      assert.equal(await p.getFirstFillAt(memberWalletId), null);

      // 8) finalizedAt != null blocks orders even before endsAt -> 422
      await p.markFinalized(
        created.league.id,
        new Date(START_MS + 200_000).toISOString()
      );
      const finalizedOrder = await p.ledgerRepo.executeOrder({
        userId: "owner",
        walletId: ownerWalletId,
        idempotencyKey: `fin-${p.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: START_MS + 250_000,
      });
      assert.equal(finalizedOrder.success, false, p.label);
      assert.equal(finalizedOrder.code, "ORDER_GATE_REJECTED");
    }
  } finally {
    pairs.forEach((p) => p.cleanup());
  }
});

test("2. competition_scope enforces server-verified competition (fail-closed) and ignores spoofed client matchContext.leagueId", async () => {
  const pairs = buildDualPairs("scope");

  const bl1Match: Match = asProviderMatch({
    id: "af-90001",
    leagueId: "bl1",
    leagueName: "분데스리가",
    leagueCountry: "독일",
    kickoffTime: "22:30",
    status: "LIVE",
    minute: 40,
    homeTeam: {
      id: "bayern",
      name: "Bayern Munich",
      shortName: "BAY",
      color: "#DC052D",
      score: 1,
      lineup: [{ id: 521, name: "Harry Kane", position: "ST", shirtNumber: 9 }],
    },
    awayTeam: {
      id: "bvb",
      name: "Borussia Dortmund",
      shortName: "BVB",
      color: "#FDE100",
      score: 0,
      lineup: [],
    },
    events: [],
  });

  const eplMatch: Match = asProviderMatch({
    id: "af-90002",
    leagueId: "epl", // alias -> normalized to pl-2021
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    kickoffTime: "23:00",
    status: "LIVE",
    minute: 55,
    homeTeam: {
      id: "arsenal",
      name: "Arsenal",
      shortName: "ARS",
      color: "#EF0107",
      score: 1,
      lineup: [{ id: 1460, name: "Bukayo Saka", position: "RW", shirtNumber: 7 }],
    },
    awayTeam: {
      id: "chelsea",
      name: "Chelsea",
      shortName: "CHE",
      color: "#034694",
      score: 0,
      lineup: [],
    },
    events: [],
  });

  const makeStaticPlayer = (overrides: {
    id: string;
    name: string;
    englishName: string;
    teamId: string;
    teamName: string;
    teamShort: string;
    position: Player["position"];
    basePrice: number;
  }): Player => ({
    id: overrides.id,
    name: overrides.name,
    englishName: overrides.englishName,
    nationalTeam: "",
    matchId: "",
    teamId: overrides.teamId,
    teamName: overrides.teamName,
    teamShort: overrides.teamShort,
    teamColor: "#0F172A",
    position: overrides.position,
    backNumber: 9,
    tier: "A",
    totalShares: 1000,
    marketSupply: 1000,
    basePrice: overrides.basePrice,
    initialPrice: overrides.basePrice,
    currentPrice: overrides.basePrice,
    previousPrice: overrides.basePrice,
    priceHistory: [],
    events: [],
    lastEvent: { text: "", sentiment: "neutral", minute: 0 },
    stats: {
      rating: 7.0,
      goals: 0,
      assists: 0,
      shotsOnTarget: 0,
      keyPasses: 0,
    },
  });

  const unmatchedStaticPlayer = makeStaticPlayer({
    id: "p-unmatched",
    name: "Unmatched Star",
    englishName: "Unmatched Star",
    teamId: "unmatched-fc",
    teamName: "Unmatched FC",
    teamShort: "UNM",
    position: "ST",
    basePrice: 10_000,
  });

  const kanePlayer = makeStaticPlayer({
    id: "p-kane",
    name: "Harry Kane",
    englishName: "Harry Kane",
    teamId: "bayern",
    teamName: "Bayern Munich",
    teamShort: "BAY",
    position: "ST",
    basePrice: 15_000,
  });

  const sakaPlayer = makeStaticPlayer({
    id: "p-saka",
    name: "Bukayo Saka",
    englishName: "Bukayo Saka",
    teamId: "arsenal",
    teamName: "Arsenal",
    teamShort: "ARS",
    position: "RW",
    basePrice: 12_000,
  });

  const fixtureCache = new MemoryFixtureCacheRepository();
  await fixtureCache.setMatchesByDate({
    date: "2026-12-21",
    matches: [bl1Match, eplMatch],
    status: "LIVE",
    fetchedAtMs: START_MS + 10_000,
    ttlMs: 60 * 60_000,
  });
  await fixtureCache.updateFixtureDetail({
    fixtureId: 90001,
    update: () => bl1Match,
    fetchedAtMs: START_MS + 10_000,
    ttlMs: 60 * 60_000,
  });
  await fixtureCache.updateFixtureDetail({
    fixtureId: 90002,
    update: () => eplMatch,
    fetchedAtMs: START_MS + 10_000,
    ttlMs: 60 * 60_000,
  });

  const priceVerifier = createOrderPriceVerifier({
    pricingInputs: new MemoryFixturePricingInputsRepository(),
    fixtureCache,
    staticPlayers: [kanePlayer, sakaPlayer, unmatchedStaticPlayer],
    staticMatches: [],
    resolveKstTodayStr: () => "2026-12-21",
  });

  const sessionA = { authConfigured: true, sessionUser: USER_A };

  try {
    for (const p of pairs) {
      const created = await p.leagueRepo.createLeague({
        ownerId: USER_A.id,
        ownerNickname: USER_A.nickname,
        ownerEmail: USER_A.email,
        name: "EPL 전용 리그",
        visibility: "public",
        competitionScope: ["pl-2021"],
        maxMembers: 10,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(MID_MS),
        endsAt: new Date(END_MS),
        nowMs: CREATE_MS,
      });
      assert.equal(created.ok, true, p.label);
      if (!created.ok) continue;

      const walletId = created.walletId;

      // 1) Spoofed client matchContext claiming EPL for a Bundesliga (bl1) player -> REJECTED 422!
      const spoofedBl1 = await handleOrdersPost({
        auth: sessionA,
        repo: p.ledgerRepo,
        priceVerifier,
        nowMs: START_MS + 20_000,
        body: {
          walletId,
          idempotencyKey: `spoof-bl1-${p.label}`,
          side: "BUY",
          playerId: "p-kane",
          quantity: 1,
          matchStatus: "LIVE",
          basePrice: 15_000,
          currentPrice: 15_000,
          matchContext: {
            matchId: "af-90001",
            competition: "프리미어리그",
            leagueId: "pl-2021", // forged client field must be ignored
            homeTeam: "BAY",
            awayTeam: "BVB",
            homeScore: 1,
            awayScore: 0,
            status: "LIVE",
            kickoffTime: "22:30",
            minute: 40,
          },
        },
      });
      assert.equal(spoofedBl1.status, 422, p.label);
      assert.equal(spoofedBl1.body.code, "ORDER_GATE_REJECTED");
      assert.equal(await p.getFirstFillAt(walletId), null);

      // 2) Unmatched static player (serverMatch === null -> verifiedLeagueId === undefined) -> FAIL-CLOSED 422!
      const unmatched = await handleOrdersPost({
        auth: sessionA,
        repo: p.ledgerRepo,
        priceVerifier,
        nowMs: START_MS + 25_000,
        body: {
          walletId,
          idempotencyKey: `unmatched-${p.label}`,
          side: "BUY",
          playerId: "p-unmatched",
          quantity: 1,
          matchStatus: "UPCOMING",
          basePrice: 10_000,
          currentPrice: 10_000,
        },
      });
      assert.equal(unmatched.status, 422, p.label);
      assert.equal(unmatched.body.code, "ORDER_GATE_REJECTED");
      assert.equal(await p.getFirstFillAt(walletId), null);

      // 3) Genuine EPL player (serverMatch.leagueId = "epl" -> verifiedLeagueId = "pl-2021") -> 200!
      const allowedEpl = await handleOrdersPost({
        auth: sessionA,
        repo: p.ledgerRepo,
        priceVerifier,
        nowMs: START_MS + 30_000,
        body: {
          walletId,
          idempotencyKey: `ok-epl-${p.label}`,
          side: "BUY",
          playerId: "p-saka",
          quantity: 2,
          matchStatus: "LIVE",
          basePrice: 12_000,
          currentPrice: 12_000,
          matchContext: {
            matchId: "af-90002",
            competition: "프리미어리그",
            homeTeam: "ARS",
            awayTeam: "CHE",
            homeScore: 1,
            awayScore: 0,
            status: "LIVE",
            kickoffTime: "23:00",
            minute: 55,
          },
        },
      });
      assert.equal(allowedEpl.status, 200, p.label);
      assert.equal(
        await p.getFirstFillAt(walletId),
        new Date(START_MS + 30_000).toISOString()
      );

      const expectedTotal = Number(allowedEpl.body.totalAmount);
      assert.ok(expectedTotal > 0, p.label);

      // Portfolio API reads the league wallet accurately without touching default wallet
      const leaguePort = await handlePortfolioGet({
        auth: sessionA,
        repo: p.ledgerRepo,
        requestedWalletId: walletId,
      });
      assert.equal(leaguePort.status, 200, p.label);
      assert.equal(leaguePort.body.walletId, walletId);
      assert.equal(leaguePort.body.cashBalance, INITIAL_SEED_CASH - expectedTotal);

      const defaultPort = await handlePortfolioGet({
        auth: sessionA,
        repo: p.ledgerRepo,
      });
      assert.equal(defaultPort.status, 200, p.label);
      assert.equal(defaultPort.body.cashBalance, INITIAL_SEED_CASH);
    }
  } finally {
    pairs.forEach((p) => p.cleanup());
  }
});

test("3. FileLeagueRepository + FileLedgerRepository share globalThis state across separate instances on the same path", async () => {
  const ledgerPath = path.join(os.tmpdir(), "pitchtrade-lw-globalthis.json");
  const leaguePath = `${ledgerPath}.leagues.json`;
  const cleanup = () => {
    FileLedgerRepository.clearMemoryForTesting(ledgerPath);
    clearFileLeagueStoreForTesting(leaguePath);
    for (const fp of [ledgerPath, leaguePath]) {
      try {
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {
        // ignore
      }
    }
  };
  cleanup();

  try {
    // Simulate two separate Next.js route bundles constructing independent instances
    const bundleALedger = new FileLedgerRepository({ ledgerFilePath: ledgerPath });
    const bundleALeague = new FileLeagueRepository({ ledgerRepo: bundleALedger });

    const bundleBLedger = new FileLedgerRepository({ ledgerFilePath: ledgerPath });
    const bundleBLeague = new FileLeagueRepository({ ledgerRepo: bundleBLedger });

    const created = await bundleALeague.createLeague({
      ownerId: USER_B.id,
      ownerNickname: USER_B.nickname,
      name: "번들 공유 테스트",
      visibility: "public",
      competitionScope: [],
      maxMembers: 5,
      startsAt: new Date(START_MS),
      joinDeadline: new Date(MID_MS),
      endsAt: new Date(END_MS),
      nowMs: CREATE_MS,
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;

    // Bundle B immediately sees the league wallet and enforces guards + writes firstFillAt
    const portfolio = await bundleBLedger.getPortfolio(USER_B.id, {
      walletId: created.walletId,
    });
    assert.equal(portfolio?.cashBalance, 100_000);

    const buy = await bundleBLedger.executeOrder({
      userId: USER_B.id,
      walletId: created.walletId,
      idempotencyKey: "bundle-buy-1",
      side: "BUY",
      playerId: "p-saka",
      quantity: 1,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 10_000,
      nowMs: START_MS + 10_000,
    });
    assert.equal(buy.success, true);

    // Bundle A sees updated balance and firstFillAt
    const mine = await bundleALeague.listMyLeagues(USER_B.id, START_MS + 20_000);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].walletCashBalance, 90_000);
    assert.equal(mine[0].firstFillAt, new Date(START_MS + 10_000).toISOString());

    // Bundle B kicks doesn't affect other bundle; verify public list visible from B
    const pub = await bundleBLeague.listPublicLeagues(START_MS + 20_000);
    assert.equal(pub.length, 1);
    assert.equal(pub[0].id, created.league.id);
  } finally {
    cleanup();
  }
});
