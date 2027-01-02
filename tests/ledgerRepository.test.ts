import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  holdings,
  leagueMembers,
  leagues,
  ledgerEntries,
  playerListings,
  users,
  wallets,
} from "../src/db/schema.ts";
import {
  clearFileLeagueStoreForTesting,
  writeFileLeagueStore,
} from "../src/lib/repositories/fileLeagueStore.ts";
import {
  FileLedgerRepository,
  INITIAL_SEED_CASH,
  PostgresLedgerRepository,
  WalletAccessError,
  clearDefaultLedgerRepositoryForTesting,
  getDefaultLedgerRepository,
} from "../src/lib/repositories/ledgerRepository.ts";
import { SimulatedEventsProvider } from "../src/lib/providers/index.ts";
import { WEIGHTS } from "../src/lib/weights.ts";
import type { ActiveMatchContext } from "../src/types/index.ts";
import { MemoryDrizzleDb, type MemoryRow } from "./support/memoryDrizzleDb.ts";

const TEST_TRADE_LEDGER_PATH = path.join(
  os.tmpdir(),
  "pitchtrade-test-trade-ledger.json"
);

const SAMPLE_MATCH_CTX: ActiveMatchContext = {
  matchId: "af-1559001",
  competition: "프리미어리그",
  homeTeam: "TOT",
  awayTeam: "ARS",
  homeScore: 1,
  awayScore: 1,
  status: "LIVE",
  kickoffTime: "23:30",
  minute: 58,
};

function cleanupTestLedgerFile(filePath: string): void {
  FileLedgerRepository.clearMemoryForTesting(filePath);
  const leaguePath = `${filePath}.leagues.json`;
  clearFileLeagueStoreForTesting(leaguePath);
  for (const fp of [filePath, leaguePath]) {
    try {
      if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
      }
    } catch {
      // Ignore cleanup errors in read-only environments
    }
  }
}

test("1. BUY execution deducts cash, computes weighted average price, upserts holdings, and appends immutable ledger entries", async () => {
  cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  try {
    const repo = new FileLedgerRepository({
      ledgerFilePath: TEST_TRADE_LEDGER_PATH,
    });

    const initialPortfolio = await repo.getPortfolio("TraderOne", {
      nickname: "트레이더1",
    });
    assert.ok(initialPortfolio);
    assert.equal(initialPortfolio.cashBalance, INITIAL_SEED_CASH);
    assert.deepEqual(initialPortfolio.holdings, {});
    assert.equal(initialPortfolio.entries.length, 0);

    // 1st BUY: 2 shares @ 10,000 P -> 20,000 P
    const buy1 = await repo.executeOrder({
      userId: "TraderOne",
      nickname: "트레이더1",
      side: "BUY",
      playerId: "p-son",
      playerName: "Heung-Min Son",
      teamShort: "TOT",
      quantity: 2,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 10_000,
      matchContext: SAMPLE_MATCH_CTX,
      nowMs: 1_760_000_001_000,
    });

    assert.equal(buy1.success, true);
    assert.equal(buy1.executedPrice, 10_000);
    assert.equal(buy1.totalAmount, 20_000);
    assert.equal(buy1.portfolio?.cashBalance, 80_000);
    assert.equal(buy1.portfolio?.holdings["p-son"]?.quantity, 2);
    assert.equal(buy1.portfolio?.holdings["p-son"]?.avgBuyPrice, 10_000);
    assert.equal(
      buy1.portfolio?.holdings["p-son"]?.matchContext?.matchId,
      "af-1559001"
    );
    assert.equal(buy1.portfolio?.entries.length, 1);
    assert.equal(buy1.entry?.side, "BUY");
    assert.equal(buy1.entry?.totalAmount, 20_000);

    // 2nd BUY: 3 shares @ 11,000 P -> 33,000 P; weighted avg = (20,000 + 33,000) / 5 = 10,600 P
    const buy2 = await repo.executeOrder({
      userId: "TraderOne",
      side: "BUY",
      playerId: "p-son",
      playerName: "Heung-Min Son",
      teamShort: "TOT",
      quantity: 3,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 11_000,
      matchContext: SAMPLE_MATCH_CTX,
      nowMs: 1_760_000_002_000,
    });

    assert.equal(buy2.success, true);
    assert.equal(buy2.portfolio?.cashBalance, 47_000);
    assert.equal(buy2.portfolio?.holdings["p-son"]?.quantity, 5);
    assert.equal(buy2.portfolio?.holdings["p-son"]?.avgBuyPrice, 10_600);
    assert.equal(buy2.portfolio?.entries.length, 2);
    // Append-only check: original first entry remains intact
    assert.equal(buy2.portfolio?.entries[1]?.id, buy1.entry?.id);
    assert.equal(buy2.portfolio?.entries[1]?.unitPrice, 10_000);
  } finally {
    cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  }
});

test("2. SELL execution credits cash, handles partial/full sell cleanly, and rejects overselling", async () => {
  cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  try {
    const repo = new FileLedgerRepository({
      ledgerFilePath: TEST_TRADE_LEDGER_PATH,
    });

    // Seed: buy 5 shares @ 10,600 P average (2 @ 10,000 + 3 @ 11,000)
    await repo.executeOrder({
      userId: "seller-user",
      side: "BUY",
      playerId: "p-saka",
      playerName: "Bukayo Saka",
      quantity: 2,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 10_000,
      nowMs: 1_760_000_010_000,
    });
    await repo.executeOrder({
      userId: "seller-user",
      side: "BUY",
      playerId: "p-saka",
      playerName: "Bukayo Saka",
      quantity: 3,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 11_000,
      nowMs: 1_760_000_011_000,
    });

    // Partial SELL: 2 shares @ 11,200 P (+22,400 P; realizedPnL = +1,200 P)
    const partialSell = await repo.executeOrder({
      userId: "seller-user",
      side: "SELL",
      playerId: "p-saka",
      playerName: "Bukayo Saka",
      quantity: 2,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 11_200,
      nowMs: 1_760_000_012_000,
    });

    assert.equal(partialSell.success, true);
    assert.equal(partialSell.totalAmount, 22_400);
    assert.equal(partialSell.realizedPnL, 1_200);
    assert.equal(partialSell.portfolio?.cashBalance, 69_400);
    assert.equal(partialSell.portfolio?.holdings["p-saka"]?.quantity, 3);
    assert.equal(partialSell.portfolio?.holdings["p-saka"]?.avgBuyPrice, 10_600);
    assert.equal(partialSell.portfolio?.entries.length, 3);

    // Oversell attempt: 4 shares when only 3 held -> rejected with zero mutation
    const oversell = await repo.executeOrder({
      userId: "seller-user",
      side: "SELL",
      playerId: "p-saka",
      quantity: 4,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 11_200,
      nowMs: 1_760_000_013_000,
    });
    assert.equal(oversell.success, false);
    assert.equal(oversell.code, "INSUFFICIENT_HOLDINGS");
    assert.match(oversell.message, /보유 수량이 부족/);

    const afterRejected = await repo.getPortfolio("seller-user");
    assert.equal(afterRejected?.cashBalance, 69_400);
    assert.equal(afterRejected?.holdings["p-saka"]?.quantity, 3);
    assert.equal(afterRejected?.entries.length, 3);

    // Full SELL: remaining 3 shares @ 10,000 P (+30,000 P; realizedPnL = -1,800 P; holding removed)
    const fullSell = await repo.executeOrder({
      userId: "seller-user",
      side: "SELL",
      playerId: "p-saka",
      quantity: 3,
      matchStatus: "LIVE",
      basePrice: 10_000,
      currentPrice: 10_000,
      nowMs: 1_760_000_014_000,
    });
    assert.equal(fullSell.success, true);
    assert.equal(fullSell.totalAmount, 30_000);
    assert.equal(fullSell.realizedPnL, -1_800);
    assert.equal(fullSell.portfolio?.cashBalance, 99_400);
    assert.equal(fullSell.portfolio?.holdings["p-saka"], undefined);
    assert.equal(fullSell.portfolio?.entries.length, 4);
  } finally {
    cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  }
});

test("3. Insufficient funds and orderGate rejections (upper and lower price limit, FT, 30s circuit breaker) roll back with zero state mutation", async () => {
  cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  try {
    const repo = new FileLedgerRepository({
      ledgerFilePath: TEST_TRADE_LEDGER_PATH,
    });

    const basePrice = 10_000;
    const capPrice = Math.round((basePrice * (1 + WEIGHTS.CAP_LIMIT)) / 10) * 10; // 13,000
    const floorPrice = Math.round((basePrice * (1 - WEIGHTS.CAP_LIMIT)) / 10) * 10; // 7,000

    // Seed 2 shares so we can also test SELL orderGate rejections
    const seed = await repo.executeOrder({
      userId: "guard-user",
      side: "BUY",
      playerId: "p-haaland",
      quantity: 2,
      matchStatus: "LIVE",
      basePrice,
      currentPrice: basePrice,
      nowMs: 1_760_000_100_000,
    });
    assert.equal(seed.success, true);
    // Remaining cash: 80,000 P, holding: 2 shares, entries: 1

    // 3-a) Insufficient funds BUY (9 * 10,000 = 90,000 > 80,000)
    const noCash = await repo.executeOrder({
      userId: "guard-user",
      side: "BUY",
      playerId: "p-haaland",
      quantity: 9,
      matchStatus: "LIVE",
      basePrice,
      currentPrice: basePrice,
      nowMs: 1_760_000_101_000,
    });
    assert.equal(noCash.success, false);
    assert.equal(noCash.code, "INSUFFICIENT_FUNDS");

    // 3-b) Upper limit BUY blocked
    const upperCap = await repo.executeOrder({
      userId: "guard-user",
      side: "BUY",
      playerId: "p-haaland",
      quantity: 1,
      matchStatus: "LIVE",
      basePrice,
      currentPrice: capPrice,
      nowMs: 1_760_000_102_000,
    });
    assert.equal(upperCap.success, false);
    assert.equal(upperCap.code, "ORDER_GATE_REJECTED");
    assert.match(upperCap.message, /상한가/);

    // 3-c) Lower limit SELL blocked
    const lowerFloor = await repo.executeOrder({
      userId: "guard-user",
      side: "SELL",
      playerId: "p-haaland",
      quantity: 1,
      matchStatus: "LIVE",
      basePrice,
      currentPrice: floorPrice,
      nowMs: 1_760_000_103_000,
    });
    assert.equal(lowerFloor.success, false);
    assert.equal(lowerFloor.code, "ORDER_GATE_REJECTED");
    assert.match(lowerFloor.message, /하한가/);

    // 3-c2) A player who has left the pitch: only sales, also at the lower limit
    const finalBuy = await repo.executeOrder({
      userId: "guard-user",
      side: "BUY",
      playerId: "p-haaland",
      quantity: 20,
      matchStatus: "LIVE",
      basePrice,
      currentPrice: basePrice,
      isPriceFinal: true,
      nowMs: 1_760_000_103_200,
    });
    assert.equal(finalBuy.success, false);
    assert.equal(finalBuy.code, "ORDER_GATE_REJECTED");
    assert.match(finalBuy.message, /매도만/);
    for (const isPriceFinal of [false, true]) {
      const sale = {
        userId: "final-user",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE" as const,
        basePrice,
        currentPrice: floorPrice,
        nowMs: 1_760_000_103_400,
      };
      if (!isPriceFinal) await repo.executeOrder({ ...sale, side: "BUY" });
      const sold = await repo.executeOrder({ ...sale, side: "SELL", isPriceFinal });
      assert.equal(sold.success, isPriceFinal, sold.message);
      assert.equal(sold.executedPrice, floorPrice);
    }

    // 3-d) Finished match (FT) BUY & SELL blocked
    const ftBuy = await repo.executeOrder({
      userId: "guard-user",
      side: "BUY",
      playerId: "p-haaland",
      quantity: 1,
      matchStatus: "FT",
      basePrice,
      currentPrice: basePrice,
      nowMs: 1_760_000_104_000,
    });
    assert.equal(ftBuy.success, false);
    assert.equal(ftBuy.code, "ORDER_GATE_REJECTED");

    // 3-e) 30s Circuit Breaker active
    const majorEventAt = 1_760_000_200_000;
    const cbLocked = await repo.executeOrder({
      userId: "guard-user",
      side: "SELL",
      playerId: "p-haaland",
      quantity: 1,
      matchStatus: "LIVE",
      basePrice,
      currentPrice: basePrice,
      lastMajorEventAt: majorEventAt,
      nowMs: majorEventAt + 10_000,
    });
    assert.equal(cbLocked.success, false);
    assert.equal(cbLocked.code, "ORDER_GATE_REJECTED");
    assert.match(cbLocked.message, /서킷 브레이커/);

    // Verify ZERO mutation across cash, holdings, and ledger entries
    const finalSnapshot = await repo.getPortfolio("guard-user");
    assert.equal(finalSnapshot?.cashBalance, 80_000);
    assert.equal(finalSnapshot?.holdings["p-haaland"]?.quantity, 2);
    assert.equal(finalSnapshot?.entries.length, 1);
  } finally {
    cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  }
});

test("4. Concurrent rapid BUY/SELL bursts are serialized and never cause negative cash or overselling", async () => {
  cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  try {
    const repo = new FileLedgerRepository({
      ledgerFilePath: TEST_TRADE_LEDGER_PATH,
    });

    // 5 concurrent BUYs of 30,000 P each against 100,000 P seed -> exactly 3 fill, 2 reject
    const buyResults = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        repo.executeOrder({
          userId: "burst-user",
          side: "BUY",
          playerId: "p-salah",
          quantity: 3,
          matchStatus: "LIVE",
          basePrice: 10_000,
          currentPrice: 10_000,
          nowMs: 1_760_000_300_000 + idx,
        })
      )
    );

    const buySuccesses = buyResults.filter((r) => r.success);
    const buyFailures = buyResults.filter((r) => !r.success);
    assert.equal(buySuccesses.length, 3);
    assert.equal(buyFailures.length, 2);
    assert.ok(buyFailures.every((r) => r.code === "INSUFFICIENT_FUNDS"));

    const midPortfolio = await repo.getPortfolio("burst-user");
    assert.equal(midPortfolio?.cashBalance, 10_000);
    assert.equal(midPortfolio?.holdings["p-salah"]?.quantity, 9);
    assert.equal(midPortfolio?.entries.length, 3);

    // 4 concurrent SELLs of 4 shares each against 9 held -> exactly 2 fill (8 sold), 2 reject
    const sellResults = await Promise.all(
      Array.from({ length: 4 }, (_, idx) =>
        repo.executeOrder({
          userId: "burst-user",
          side: "SELL",
          playerId: "p-salah",
          quantity: 4,
          matchStatus: "LIVE",
          basePrice: 10_000,
          currentPrice: 10_500,
          nowMs: 1_760_000_400_000 + idx,
        })
      )
    );

    assert.equal(sellResults.filter((r) => r.success).length, 2);
    assert.equal(
      sellResults.filter((r) => !r.success && r.code === "INSUFFICIENT_HOLDINGS")
        .length,
      2
    );

    const finalPortfolio = await repo.getPortfolio("burst-user");
    assert.equal(finalPortfolio?.holdings["p-salah"]?.quantity, 1);
    assert.equal(finalPortfolio?.cashBalance, 10_000 + 8 * 10_500);
    assert.equal(finalPortfolio?.entries.length, 5);
  } finally {
    cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  }
});

test("5. Unset DATABASE_URL safely falls back to local file ledger without disturbing SimulatedEventsProvider .cache/ledger.json", async () => {
  const prevDbUrl = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);

  const simLedgerPath = path.join(process.cwd(), ".cache", "ledger.json");
  const simBefore = fs.existsSync(simLedgerPath)
    ? fs.readFileSync(simLedgerPath, "utf8")
    : null;

  try {
    const defaultRepo = getDefaultLedgerRepository(undefined);
    assert.equal(defaultRepo.kind, "file");

    // Verify isolated disk persistence & cold reload using FileLedgerRepository
    const writer = new FileLedgerRepository({
      ledgerFilePath: TEST_TRADE_LEDGER_PATH,
    });
    const orderRes = await writer.executeOrder({
      userId: "persist-user",
      nickname: "영속유저",
      side: "BUY",
      playerId: "p-kane",
      playerName: "Harry Kane",
      quantity: 2,
      matchStatus: "UPCOMING",
      basePrice: 12_000,
      currentPrice: 12_000,
      nowMs: 1_760_000_500_000,
    });
    assert.equal(orderRes.success, true);

    // Clear in-memory mirror to simulate cold server restart and reload directly from disk JSON
    assert.equal(fs.existsSync(TEST_TRADE_LEDGER_PATH), true);
    FileLedgerRepository.clearMemoryForTesting(TEST_TRADE_LEDGER_PATH);
    const reader = new FileLedgerRepository({
      ledgerFilePath: TEST_TRADE_LEDGER_PATH,
    });
    const restored = await reader.getPortfolio("persist-user", {
      autoCreate: false,
    });
    assert.ok(restored);
    assert.equal(restored.cashBalance, INITIAL_SEED_CASH - 24_000);
    assert.equal(restored.holdings["p-kane"]?.quantity, 2);
    assert.equal(restored.entries.length, 1);

    // Calling ensureUser on an existing user must never overwrite their balance back to 100,000 P
    const ensuredAgain = await reader.ensureUser({
      userId: "persist-user",
      nickname: "영속유저",
    });
    assert.equal(ensuredAgain.cashBalance, INITIAL_SEED_CASH - 24_000);

    // Verify adjustCash & resetUser helpers work cleanly on the repository
    const toppedUp = await reader.adjustCash({
      userId: "persist-user",
      delta: 50_000,
    });
    assert.equal(toppedUp.cashBalance, INITIAL_SEED_CASH - 24_000 + 50_000);

    const resetPortfolio = await reader.resetUser({
      userId: "persist-user",
      initialCash: INITIAL_SEED_CASH,
    });
    assert.equal(resetPortfolio.cashBalance, INITIAL_SEED_CASH);
    assert.deepEqual(resetPortfolio.holdings, {});
    assert.equal(resetPortfolio.entries.length, 0);

    // Confirm SimulatedEventsProvider .cache/ledger.json policy remains completely intact
    const simProvider = new SimulatedEventsProvider();
    const simLedger = simProvider.readLedger();
    assert.equal(simLedger.version, 1);
    assert.equal(typeof simLedger.entries, "object");
    if (simBefore !== null) {
      assert.equal(fs.readFileSync(simLedgerPath, "utf8"), simBefore);
    }
  } finally {
    cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
    clearDefaultLedgerRepositoryForTesting();
    if (prevDbUrl !== undefined) {
      process.env.DATABASE_URL = prevDbUrl;
    }
  }
});


const PG_LEDGER_TABLES = [
  users,
  leagues,
  wallets,
  leagueMembers,
  holdings,
  ledgerEntries,
  playerListings,
];
const SEED_LEAGUE_ID = "lg-test-1";

function seedLeague(mem: MemoryDrizzleDb, ownerId: string): void {
  const startsAt = new Date("2025-10-01T00:00:00Z");
  mem.seed(leagues, [
    {
      id: SEED_LEAGUE_ID,
      name: "테스트 리그",
      ownerId,
      inviteCode: "ABC234",
      visibility: "private",
      startsAt,
      joinDeadline: startsAt,
      endsAt: new Date("2026-12-31T00:00:00Z"),
    },
  ]);
}

function seedLeagueWallet(
  mem: MemoryDrizzleDb,
  userId: string,
  walletId: string,
  cashBalance = INITIAL_SEED_CASH
): void {
  mem.seed(wallets, [
    { id: walletId, userId, type: "league", leagueId: SEED_LEAGUE_ID, cashBalance },
  ]);
  mem.seed(leagueMembers, [
    { leagueId: SEED_LEAGUE_ID, userId, walletId },
  ]);
}

function pgWallet(mem: MemoryDrizzleDb, walletId: string): MemoryRow | undefined {
  return mem.rows(wallets).find((w) => w.id === walletId);
}

function pgHoldingQty(
  mem: MemoryDrizzleDb,
  walletId: string,
  playerId: string
): number | undefined {
  const row = mem
    .rows(holdings)
    .find((h) => h.walletId === walletId && h.playerId === playerId);
  return row === undefined ? undefined : Number(row.quantity);
}

function liveBuy(
  userId: string,
  playerId: string,
  quantity: number,
  nowMs: number,
  extra: { walletId?: string; idempotencyKey?: string; currentPrice?: number } = {}
) {
  return {
    userId,
    side: "BUY" as const,
    playerId,
    quantity,
    matchStatus: "LIVE" as const,
    basePrice: 10_000,
    currentPrice: extra.currentPrice ?? 10_000,
    nowMs,
    ...(extra.walletId !== undefined ? { walletId: extra.walletId } : {}),
    ...(extra.idempotencyKey !== undefined ? { idempotencyKey: extra.idempotencyKey } : {}),
  };
}

test("6. PostgresLedgerRepository enforces db.transaction + FOR UPDATE locks and rolls back atomically on orderGate/balance errors", async () => {
  const mem = new MemoryDrizzleDb(PG_LEDGER_TABLES);
  const pgRepo = new PostgresLedgerRepository(mem.asDb());

  const profile = await pgRepo.ensureUser({ userId: "pg-trader", nickname: "PG트레이더" });
  const walletId = profile.defaultWalletId ?? "";
  assert.ok(walletId);
  assert.equal(profile.cashBalance, INITIAL_SEED_CASH);
  const cash = () => Number(pgWallet(mem, walletId)?.cashBalance);
  const qty = () => pgHoldingQty(mem, walletId, "af-p-1002");
  const entryCount = () => mem.rows(ledgerEntries).length;

  // 1) Valid BUY commits inside one transaction, locking wallet + holding + listing rows
  const okBuy = await pgRepo.executeOrder({
    ...liveBuy("pg-trader", "af-p-1002", 3, 1_760_000_600_000),
    nickname: "PG트레이더",
    playerName: "Bukayo Saka",
  });

  assert.equal(okBuy.success, true);
  assert.equal(mem.stats.transactions, 1);
  assert.equal(mem.stats.commits, 1);
  assert.equal(mem.stats.rollbacks, 0);
  assert.deepEqual(mem.stats.forUpdate, ["wallets", "holdings", "player_listings"]);
  assert.equal(cash(), 70_000);
  assert.equal(qty(), 3);
  assert.equal(entryCount(), 1);
  assert.equal(okBuy.portfolio?.walletId, walletId);
  assert.equal(okBuy.entry?.walletId, walletId);
  // Balances live only in `wallets`; `users` rows carry no cash
  assert.equal("cashBalance" in mem.rows(users)[0], false);

  // 2) Rejected BUY (upper price limit) throws inside tx -> ROLLBACK with zero committed changes
  const capFail = await pgRepo.executeOrder(
    liveBuy("pg-trader", "af-p-1002", 1, 1_760_000_601_000, { currentPrice: 13_000 })
  );
  assert.equal(capFail.success, false);
  assert.equal(capFail.code, "ORDER_GATE_REJECTED");
  assert.equal(mem.stats.rollbacks, 1);
  assert.equal(mem.stats.commits, 1);
  assert.equal(cash(), 70_000);
  assert.equal(qty(), 3);
  assert.equal(entryCount(), 1);

  // 3) Rejected BUY (insufficient cash: 8 * 10,000 = 80,000 > 70,000) -> ROLLBACK
  const cashFail = await pgRepo.executeOrder(
    liveBuy("pg-trader", "af-p-1002", 8, 1_760_000_602_000)
  );
  assert.equal(cashFail.success, false);
  assert.equal(cashFail.code, "INSUFFICIENT_FUNDS");
  assert.equal(mem.stats.rollbacks, 2);
  assert.equal(cash(), 70_000);
  assert.equal(entryCount(), 1);

  // 3b) Rejected SELL (selling 5 when only 3 owned) -> ROLLBACK
  const oversellFail = await pgRepo.executeOrder({
    userId: "pg-trader",
    idempotencyKey: "pg-oversell-fail",
    side: "SELL",
    playerId: "af-p-1002",
    quantity: 5,
    matchStatus: "LIVE",
    basePrice: 10_000,
    currentPrice: 10_000,
    nowMs: 1_760_000_602_500,
  });
  assert.equal(oversellFail.success, false);
  assert.equal(oversellFail.code, "INSUFFICIENT_HOLDINGS");
  assert.equal(mem.stats.rollbacks, 3);
  assert.equal(cash(), 70_000);
  assert.equal(qty(), 3);
  assert.equal(entryCount(), 1);

  // 3c) A player who has left the pitch: BUY is refused for that reason even without enough cash
  const finalBuy = await pgRepo.executeOrder({
    ...liveBuy("pg-trader", "af-p-1002", 8, 1_760_000_602_700),
    isPriceFinal: true,
  });
  assert.equal(finalBuy.code, "ORDER_GATE_REJECTED");
  assert.equal(mem.stats.rollbacks, 4);
  assert.equal(entryCount(), 1);

  // 4) Full SELL (3 shares @ 11,000 P) with idempotencyKey commits once
  const fullSellInput = {
    userId: "pg-trader",
    idempotencyKey: "pg-full-sell-001",
    side: "SELL" as const,
    playerId: "af-p-1002",
    quantity: 3,
    matchStatus: "LIVE" as const,
    basePrice: 10_000,
    currentPrice: 11_000,
    nowMs: 1_760_000_603_000,
  };
  const fullSell = await pgRepo.executeOrder(fullSellInput);
  assert.equal(fullSell.success, true);
  assert.equal(fullSell.realizedPnL, 3_000);
  assert.equal(mem.stats.commits, 2);
  assert.equal(cash(), 103_000);
  assert.equal(qty(), undefined);
  assert.equal(entryCount(), 2);

  // 5) Replaying the identical idempotencyKey returns the existing entry with no duplicate credit
  const replaySell = await pgRepo.executeOrder({ ...fullSellInput, nowMs: 1_760_000_604_000 });
  assert.equal(replaySell.success, true);
  assert.equal(replaySell.idempotentReplay, true);
  assert.equal(replaySell.entry?.id, fullSell.entry?.id);
  assert.equal(cash(), 103_000);
  assert.equal(entryCount(), 2);

  // 6) Reusing the same idempotencyKey with a different payload rejects with CONFLICT
  const conflictIdem = await pgRepo.executeOrder(
    liveBuy("pg-trader", "af-p-1002", 1, 1_760_000_605_000, {
      idempotencyKey: "pg-full-sell-001",
    })
  );
  assert.equal(conflictIdem.success, false);
  assert.equal(conflictIdem.code, "CONFLICT");
  assert.equal(cash(), 103_000);
  assert.equal(entryCount(), 2);
});

test("7. PostgresLedgerRepository keeps default and league wallets isolated and rejects foreign or missing wallets", async () => {
  const mem = new MemoryDrizzleDb(PG_LEDGER_TABLES);
  const pgRepo = new PostgresLedgerRepository(mem.asDb());

  const alice = await pgRepo.ensureUser({ userId: "alice" });
  await pgRepo.ensureUser({ userId: "bob" });
  const aliceDefault = alice.defaultWalletId ?? "";
  seedLeague(mem, "alice");
  seedLeagueWallet(mem, "alice", "w-alice-league", 50_000);

  // Repeated ensureUser keeps exactly one default wallet
  const again = await pgRepo.ensureUser({ userId: "alice" });
  assert.equal(again.defaultWalletId, aliceDefault);
  assert.equal(
    mem.rows(wallets).filter((w) => w.userId === "alice" && w.type === "default").length,
    1
  );

  // League BUY moves only the league wallet; the profile still reports the default wallet
  const leagueBuy = await pgRepo.executeOrder(
    liveBuy("alice", "p-saka", 2, 1_760_001_000_000, { walletId: "w-alice-league" })
  );
  assert.equal(leagueBuy.success, true);
  assert.equal(leagueBuy.portfolio?.walletId, "w-alice-league");
  assert.equal(leagueBuy.portfolio?.cashBalance, 30_000);
  assert.equal(leagueBuy.portfolio?.user.cashBalance, INITIAL_SEED_CASH);
  assert.equal(leagueBuy.portfolio?.user.defaultWalletId, aliceDefault);
  assert.equal(leagueBuy.entry?.walletId, "w-alice-league");
  assert.equal(Number(pgWallet(mem, aliceDefault)?.cashBalance), INITIAL_SEED_CASH);
  assert.deepEqual(mem.stats.forUpdate, ["wallets", "holdings", "player_listings"]);

  // The same player bought in the default wallet is a separate (wallet, player) row
  const defaultBuy = await pgRepo.executeOrder(liveBuy("alice", "p-saka", 1, 1_760_001_001_000));
  assert.equal(defaultBuy.success, true);
  assert.equal(pgHoldingQty(mem, "w-alice-league", "p-saka"), 2);
  assert.equal(pgHoldingQty(mem, aliceDefault, "p-saka"), 1);
  assert.equal(Number(pgWallet(mem, aliceDefault)?.cashBalance), 90_000);
  assert.equal(Number(pgWallet(mem, "w-alice-league")?.cashBalance), 30_000);

  const defaultView = await pgRepo.getPortfolio("alice");
  assert.equal(defaultView?.walletId, aliceDefault);
  assert.equal(defaultView?.holdings["p-saka"]?.quantity, 1);
  assert.equal(defaultView?.entries.length, 1);
  const leagueView = await pgRepo.getPortfolio("alice", { walletId: "w-alice-league" });
  assert.equal(leagueView?.walletId, "w-alice-league");
  assert.equal(leagueView?.cashBalance, 30_000);
  assert.equal(leagueView?.user.cashBalance, 90_000);
  assert.equal(leagueView?.holdings["p-saka"]?.quantity, 2);
  assert.equal(leagueView?.entries.length, 1);
  assert.equal(leagueView?.entries[0].walletId, "w-alice-league");

  // Another user's wallet is FORBIDDEN and an unknown wallet is NOT_FOUND, with nothing committed
  const before = { wallets: mem.rows(wallets), entries: mem.rows(ledgerEntries).length };
  const foreign = await pgRepo.executeOrder(
    liveBuy("bob", "p-saka", 1, 1_760_001_002_000, { walletId: "w-alice-league" })
  );
  assert.equal(foreign.success, false);
  assert.equal(foreign.code, "FORBIDDEN");
  const missing = await pgRepo.executeOrder(
    liveBuy("bob", "p-saka", 1, 1_760_001_003_000, { walletId: "w-does-not-exist" })
  );
  assert.equal(missing.success, false);
  assert.equal(missing.code, "NOT_FOUND");
  assert.deepEqual(mem.rows(wallets), before.wallets);
  assert.equal(mem.rows(ledgerEntries).length, before.entries);

  await assert.rejects(
    pgRepo.getPortfolio("bob", { walletId: "w-alice-league" }),
    (err: unknown) => err instanceof WalletAccessError && err.code === "FORBIDDEN"
  );
  await assert.rejects(
    pgRepo.getPortfolio("bob", { walletId: "w-does-not-exist" }),
    (err: unknown) => err instanceof WalletAccessError && err.code === "NOT_FOUND"
  );
});

test("8. PostgresLedgerRepository idempotency keys replay only on the wallet that used them", async () => {
  const mem = new MemoryDrizzleDb(PG_LEDGER_TABLES);
  const pgRepo = new PostgresLedgerRepository(mem.asDb());

  const alice = await pgRepo.ensureUser({ userId: "alice" });
  await pgRepo.ensureUser({ userId: "bob" });
  const aliceDefault = alice.defaultWalletId ?? "";
  seedLeague(mem, "alice");
  seedLeagueWallet(mem, "alice", "w-alice-league");

  const first = await pgRepo.executeOrder(
    liveBuy("alice", "p-rice", 1, 1_760_002_000_000, { idempotencyKey: "k-1" })
  );
  assert.equal(first.success, true);
  const lookup = { userId: "alice", idempotencyKey: "k-1", playerId: "p-rice", side: "BUY" as const, quantity: 1 };

  // Omitted walletId and the explicit default wallet both replay
  const omitted = await pgRepo.findOrderByIdempotencyKey(lookup);
  assert.equal(omitted?.success, true);
  assert.equal(omitted?.idempotentReplay, true);
  assert.equal(omitted?.entry?.id, first.entry?.id);
  const explicitDefault = await pgRepo.findOrderByIdempotencyKey({ ...lookup, walletId: aliceDefault });
  assert.equal(explicitDefault?.success, true);
  assert.equal(explicitDefault?.portfolio?.walletId, aliceDefault);

  // The same key on another own wallet is a conflict; a foreign wallet is rejected first
  const otherWallet = await pgRepo.findOrderByIdempotencyKey({ ...lookup, walletId: "w-alice-league" });
  assert.equal(otherWallet?.success, false);
  assert.equal(otherWallet?.code, "CONFLICT");
  const foreign = await pgRepo.findOrderByIdempotencyKey({ ...lookup, userId: "bob", walletId: "w-alice-league" });
  assert.equal(foreign?.code, "FORBIDDEN");
  const missing = await pgRepo.findOrderByIdempotencyKey({ ...lookup, userId: "bob", walletId: "w-nope" });
  assert.equal(missing?.code, "NOT_FOUND");
  assert.equal(await pgRepo.findOrderByIdempotencyKey({ ...lookup, userId: "bob" }), null);

  // executeOrder applies the same rule inside the locked transaction
  const leagueReuse = await pgRepo.executeOrder(
    liveBuy("alice", "p-rice", 1, 1_760_002_001_000, { idempotencyKey: "k-1", walletId: "w-alice-league" })
  );
  assert.equal(leagueReuse.success, false);
  assert.equal(leagueReuse.code, "CONFLICT");
  assert.equal(Number(pgWallet(mem, "w-alice-league")?.cashBalance), INITIAL_SEED_CASH);
  const defaultReplay = await pgRepo.executeOrder(
    liveBuy("alice", "p-rice", 1, 1_760_002_002_000, { idempotencyKey: "k-1", walletId: aliceDefault })
  );
  assert.equal(defaultReplay.success, true);
  assert.equal(defaultReplay.idempotentReplay, true);
  assert.equal(mem.rows(ledgerEntries).length, 1);
  assert.equal(Number(pgWallet(mem, aliceDefault)?.cashBalance), 90_000);
});

test("9. PostgresLedgerRepository adjustCash and resetUser change the default wallet only", async () => {
  const mem = new MemoryDrizzleDb(PG_LEDGER_TABLES);
  const pgRepo = new PostgresLedgerRepository(mem.asDb());

  const alice = await pgRepo.ensureUser({ userId: "alice" });
  const aliceDefault = alice.defaultWalletId ?? "";
  seedLeague(mem, "alice");
  seedLeagueWallet(mem, "alice", "w-alice-league");
  assert.equal((await pgRepo.executeOrder(liveBuy("alice", "p-odegaard", 2, 1_760_003_000_000))).success, true);
  assert.equal(
    (await pgRepo.executeOrder(
      liveBuy("alice", "p-odegaard", 3, 1_760_003_001_000, { walletId: "w-alice-league" })
    )).success,
    true
  );

  const topped = await pgRepo.adjustCash({ userId: "alice", delta: 5_000 });
  assert.equal(topped.cashBalance, 85_000);
  assert.equal(topped.defaultWalletId, aliceDefault);
  assert.equal(Number(pgWallet(mem, "w-alice-league")?.cashBalance), 70_000);

  const reset = await pgRepo.resetUser({ userId: "alice" });
  assert.equal(reset.walletId, aliceDefault);
  assert.equal(reset.cashBalance, INITIAL_SEED_CASH);
  assert.deepEqual(reset.holdings, {});
  assert.equal(pgHoldingQty(mem, aliceDefault, "p-odegaard"), undefined);
  assert.equal(pgHoldingQty(mem, "w-alice-league", "p-odegaard"), 3);
  assert.equal(Number(pgWallet(mem, "w-alice-league")?.cashBalance), 70_000);
  assert.deepEqual(
    mem.rows(ledgerEntries).map((e) => e.walletId),
    ["w-alice-league"]
  );
  // Balances live only in `wallets`; `users` rows carry no cash
  assert.equal("cashBalance" in mem.rows(users)[0], false);
});

function seedFileLeagueWallet(filePath: string, userId: string, walletId: string, cashBalance: number): void {
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
    wallets: Record<string, unknown>;
  };
  raw.wallets[walletId] = {
    id: walletId,
    userId,
    type: "league",
    leagueId: SEED_LEAGUE_ID,
    cashBalance,
    createdAt: new Date().toISOString(),
    holdings: {},
    entries: [],
  };
  fs.writeFileSync(filePath, JSON.stringify(raw), "utf8");
  FileLedgerRepository.clearMemoryForTesting(filePath);
  const leaguePath = `${filePath}.leagues.json`;
  writeFileLeagueStore(leaguePath, {
    version: 1,
    nextMemberId: 2,
    leagues: {
      [SEED_LEAGUE_ID]: {
        id: SEED_LEAGUE_ID,
        name: "테스트 리그",
        ownerId: userId,
        inviteCode: "ABC234",
        visibility: "private",
        competitionScope: [],
        startingBalance: INITIAL_SEED_CASH,
        maxMembers: 50,
        startsAt: "2025-10-01T00:00:00.000Z",
        joinDeadline: "2025-10-01T00:00:00.000Z",
        endsAt: "2026-12-31T00:00:00.000Z",
        finalizedAt: null,
        createdAt: "2025-10-01T00:00:00.000Z",
      },
    },
    members: [
      {
        id: 1,
        leagueId: SEED_LEAGUE_ID,
        userId,
        walletId,
        joinedAt: "2025-10-01T00:00:00.000Z",
        kickedAt: null,
        firstFillAt: null,
        finalRank: null,
        finalTotalValue: null,
        finalReturnPct: null,
      },
    ],
  });
}

test("10. FileLedgerRepository mirrors wallet isolation, ownership, idempotency, and default-only admin rules", async () => {
  cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  try {
    const repo = new FileLedgerRepository({ ledgerFilePath: TEST_TRADE_LEDGER_PATH });
    const alice = await repo.ensureUser({ userId: "alice" });
    await repo.ensureUser({ userId: "bob" });
    const aliceDefault = alice.defaultWalletId ?? "";
    assert.ok(aliceDefault);
    seedFileLeagueWallet(TEST_TRADE_LEDGER_PATH, "alice", "w-alice-league", 50_000);

    const leagueBuy = await repo.executeOrder(
      liveBuy("alice", "p-saka", 2, 1_760_004_000_000, { walletId: "w-alice-league", idempotencyKey: "fk-1" })
    );
    assert.equal(leagueBuy.success, true);
    assert.equal(leagueBuy.portfolio?.walletId, "w-alice-league");
    assert.equal(leagueBuy.portfolio?.cashBalance, 30_000);
    assert.equal(leagueBuy.portfolio?.user.cashBalance, INITIAL_SEED_CASH);
    assert.equal(leagueBuy.entry?.walletId, "w-alice-league");

    const defaultView = await repo.getPortfolio("alice");
    assert.equal(defaultView?.walletId, aliceDefault);
    assert.deepEqual(defaultView?.holdings, {});
    assert.equal(defaultView?.cashBalance, INITIAL_SEED_CASH);

    // Ownership and existence checks
    const foreign = await repo.executeOrder(
      liveBuy("bob", "p-saka", 1, 1_760_004_001_000, { walletId: "w-alice-league" })
    );
    assert.equal(foreign.code, "FORBIDDEN");
    const missing = await repo.executeOrder(
      liveBuy("bob", "p-saka", 1, 1_760_004_002_000, { walletId: "w-nope" })
    );
    assert.equal(missing.code, "NOT_FOUND");
    await assert.rejects(
      repo.getPortfolio("bob", { walletId: "w-alice-league" }),
      (err: unknown) => err instanceof WalletAccessError && err.code === "FORBIDDEN"
    );
    await assert.rejects(
      repo.getPortfolio("alice", { walletId: "w-nope" }),
      (err: unknown) => err instanceof WalletAccessError && err.code === "NOT_FOUND"
    );

    // Idempotency: same wallet replays, another own wallet conflicts, a foreign wallet is rejected
    const lookup = { userId: "alice", idempotencyKey: "fk-1", playerId: "p-saka", side: "BUY" as const, quantity: 2 };
    const replay = await repo.findOrderByIdempotencyKey({ ...lookup, walletId: "w-alice-league" });
    assert.equal(replay?.success, true);
    assert.equal(replay?.idempotentReplay, true);
    assert.equal((await repo.findOrderByIdempotencyKey(lookup))?.code, "CONFLICT");
    assert.equal(
      (await repo.findOrderByIdempotencyKey({ ...lookup, walletId: aliceDefault }))?.code,
      "CONFLICT"
    );
    assert.equal(
      (await repo.findOrderByIdempotencyKey({ ...lookup, userId: "bob", walletId: "w-alice-league" }))?.code,
      "FORBIDDEN"
    );
    const defaultReuse = await repo.executeOrder(
      liveBuy("alice", "p-saka", 2, 1_760_004_003_000, { idempotencyKey: "fk-1" })
    );
    assert.equal(defaultReuse.code, "CONFLICT");

    // adjustCash and resetUser leave the league wallet alone
    assert.equal((await repo.executeOrder(liveBuy("alice", "p-rice", 1, 1_760_004_004_000))).success, true);
    const topped = await repo.adjustCash({ userId: "alice", delta: 5_000 });
    assert.equal(topped.cashBalance, 95_000);
    const reset = await repo.resetUser({ userId: "alice" });
    assert.equal(reset.walletId, aliceDefault);
    assert.equal(reset.cashBalance, INITIAL_SEED_CASH);
    assert.deepEqual(reset.holdings, {});
    const leagueAfter = await repo.getPortfolio("alice", { walletId: "w-alice-league" });
    assert.equal(leagueAfter?.cashBalance, 30_000);
    assert.equal(leagueAfter?.holdings["p-saka"]?.quantity, 2);
    assert.equal(leagueAfter?.entries.length, 1);
  } finally {
    cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  }
});

test("11. FileLedgerRepository upgrades a version 1 ledger file into default wallets without losing data", async () => {
  cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  try {
    const legacyHolding = {
      playerId: "p-kane",
      quantity: 2,
      avgBuyPrice: 12_000,
      matchContext: SAMPLE_MATCH_CTX,
    };
    const legacyEntry = {
      id: "le-1760000000000-abcd1234",
      userId: "legacy-user",
      playerId: "p-kane",
      side: "BUY",
      quantity: 2,
      unitPrice: 12_000,
      totalAmount: 24_000,
      idempotencyKey: "legacy-key",
      createdAt: "2025-10-09T08:53:20.000Z",
      playerName: "Harry Kane",
      balanceAfter: 76_000,
    };
    const v1 = {
      version: 1,
      entries: { "sim-1": { kept: true } },
      tradeAccounts: {
        "legacy-user": {
          user: {
            id: "legacy-user",
            email: "legacy@example.com",
            nickname: "레거시",
            cashBalance: 76_000,
            createdAt: "2025-10-01T00:00:00.000Z",
          },
          holdings: { "p-kane": legacyHolding },
          entries: [legacyEntry],
        },
      },
    };
    fs.writeFileSync(TEST_TRADE_LEDGER_PATH, JSON.stringify(v1), "utf8");

    const repo = new FileLedgerRepository({ ledgerFilePath: TEST_TRADE_LEDGER_PATH });
    const portfolio = await repo.getPortfolio("legacy-user", { autoCreate: false });
    assert.ok(portfolio);
    const walletId = portfolio.walletId;
    assert.match(walletId, /^w-/);
    assert.equal(portfolio.user.defaultWalletId, walletId);
    assert.equal(portfolio.user.email, "legacy@example.com");
    assert.equal(portfolio.user.nickname, "레거시");
    assert.equal(portfolio.user.createdAt, "2025-10-01T00:00:00.000Z");
    assert.equal(portfolio.cashBalance, 76_000);
    assert.equal(portfolio.user.cashBalance, 76_000);
    assert.deepEqual(portfolio.holdings, { "p-kane": legacyHolding });
    assert.deepEqual(portfolio.entries, [{ ...legacyEntry, walletId }]);

    // The upgrade is written back once, keeping the account's user record and other top-level data
    const disk = JSON.parse(fs.readFileSync(TEST_TRADE_LEDGER_PATH, "utf8"));
    assert.equal(disk.version, 2);
    assert.deepEqual(disk.entries, { "sim-1": { kept: true } });
    assert.equal(disk.tradeAccounts["legacy-user"].user.email, "legacy@example.com");
    assert.equal(disk.tradeAccounts["legacy-user"].defaultWalletId, walletId);
    assert.equal(disk.wallets[walletId].cashBalance, 76_000);

    // A cold restart reads the same wallet id, and the legacy idempotency key still replays
    FileLedgerRepository.clearMemoryForTesting(TEST_TRADE_LEDGER_PATH);
    const reader = new FileLedgerRepository({ ledgerFilePath: TEST_TRADE_LEDGER_PATH });
    const reloaded = await reader.getPortfolio("legacy-user", { autoCreate: false });
    assert.equal(reloaded?.walletId, walletId);
    const replay = await reader.findOrderByIdempotencyKey({
      userId: "legacy-user",
      idempotencyKey: "legacy-key",
      playerId: "p-kane",
      side: "BUY",
      quantity: 2,
    });
    assert.equal(replay?.success, true);
    assert.equal(replay?.idempotentReplay, true);
    assert.equal(replay?.entry?.walletId, walletId);
  } finally {
    cleanupTestLedgerFile(TEST_TRADE_LEDGER_PATH);
  }
});
