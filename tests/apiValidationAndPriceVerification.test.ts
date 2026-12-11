import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Match, Player } from "../src/types/index.ts";
import type { AuthenticatedUser } from "../src/lib/supabase/config.ts";
import {
  parseEntityIdParam,
  parseMatchesGetQuery,
  parseOrdersGetQuery,
  parseOrdersPostBody,
  parsePortfolioGetQuery,
  parsePortfolioPostBody,
  parseSquadCommentCreateBody,
  parseSquadFeedGetQuery,
  parseSquadPostCreateBody,
} from "../src/lib/validation/apiSchemas.ts";
import {
  computeAutoBasePrice,
  createOrderPriceVerifier,
} from "../src/lib/orders/orderPriceVerifier.ts";
import {
  handleOrdersGet,
  handleOrdersPost,
  handlePortfolioGet,
  handlePortfolioPost,
  handleSquadCommentCreate,
  handleSquadPostCreate,
} from "../src/lib/auth/apiAuthService.ts";
import { FileLedgerRepository } from "../src/lib/repositories/ledgerRepository.ts";
import { FileSquadFeedRepository } from "../src/lib/repositories/squadFeedRepository.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { derivePlayerMarketData, roundToTen } from "../src/lib/priceEngine.ts";
import { getTierConfig } from "../src/utils/tier.ts";

const TEST_LEDGER_PATH = path.join(
  os.tmpdir(),
  "pitchtrade-p1-validation-ledger.json"
);
const TEST_SQUAD_PATH = path.join(
  os.tmpdir(),
  "pitchtrade-p1-validation-squad.json"
);

const TEST_USER: AuthenticatedUser = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  email: "trader@example.com",
  nickname: "트레이더",
  role: "user",
};

const TEST_ADMIN: AuthenticatedUser = {
  id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  email: "admin@example.com",
  nickname: "관리자",
  role: "admin",
};

function cleanup(): void {
  FileLedgerRepository.clearMemoryForTesting(TEST_LEDGER_PATH);
  FileSquadFeedRepository.clearMemoryForTesting(TEST_SQUAD_PATH);
  for (const fp of [TEST_LEDGER_PATH, TEST_SQUAD_PATH]) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function makeStaticPlayer(overrides: Partial<Player> = {}): Player {
  const basePrice = overrides.basePrice ?? 18_000;
  return {
    id: overrides.id ?? "p-haaland",
    name: overrides.name ?? "엘링 홀란드",
    englishName: overrides.englishName ?? "Erling Haaland",
    nationalTeam: "노르웨이",
    matchId: overrides.matchId ?? "m-mci-liv",
    teamId: "mci",
    teamName: "맨체스터 시티",
    teamShort: "MCI",
    teamColor: "#6CABDD",
    position: overrides.position ?? "ST",
    backNumber: 9,
    tier: "S",
    totalShares: 1000,
    marketSupply: 500,
    basePrice,
    openPrice: basePrice,
    initialPrice: basePrice,
    currentPrice: overrides.currentPrice ?? basePrice,
    previousPrice: basePrice,
    events: overrides.events ?? [],
    priceHistory: [{ minute: 0, timeLabel: "0'", price: basePrice }],
    lastEvent: { text: "선발 출전", sentiment: "neutral", minute: 0 },
    stats: { rating: 7.5, goals: 0, assists: 0, shotsOnTarget: 0, keyPasses: 0 },
    ...overrides,
  };
}

function makeMatch(overrides: Partial<Match> = {}): Match {
  return {
    id: overrides.id ?? "m-mci-liv",
    leagueId: overrides.leagueId ?? "pl-2021",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    status: overrides.status ?? "LIVE",
    minute: overrides.minute ?? 55,
    kickoffTime: "22:00",
    homeTeam: {
      id: "mci",
      name: "맨체스터 시티",
      shortName: "MCI",
      color: "#6CABDD",
      score: 1,
      formation: "4-3-3",
    },
    awayTeam: {
      id: "liv",
      name: "리버풀",
      shortName: "LIV",
      color: "#C8102E",
      score: 0,
      formation: "4-3-3",
    },
    highlightText: "실시간 경기 진행 중",
    ...overrides,
  };
}

test("1. Runtime API input schema validators reject malformed bodies, invalid types, and out-of-range params across all routes", () => {
  // Orders POST: non-object, bad side, float/zero/huge quantity, bad prices, bad matchContext
  assert.equal(parseOrdersPostBody(null).ok, false);
  assert.equal(parseOrdersPostBody([]).ok, false);

  const badOrder = parseOrdersPostBody({
    side: "HOLD",
    playerId: "",
    quantity: 1.5,
    matchStatus: "INVALID",
    basePrice: -100,
    currentPrice: Number.POSITIVE_INFINITY,
    matchContext: { matchId: "m-1", status: "BOGUS", homeScore: -1, awayScore: 2 },
  });
  assert.equal(badOrder.ok, false);
  if (!badOrder.ok) {
    assert.equal(badOrder.code, "INVALID_INPUT");
    assert.ok(badOrder.fieldErrors.side);
    assert.ok(badOrder.fieldErrors.playerId);
    assert.ok(badOrder.fieldErrors.quantity);
    assert.ok(badOrder.fieldErrors.matchStatus);
    assert.ok(badOrder.fieldErrors.basePrice);
    assert.ok(badOrder.fieldErrors.currentPrice);
    assert.ok(badOrder.fieldErrors["matchContext.status"]);
    assert.ok(badOrder.fieldErrors["matchContext.homeScore"]);
  }

  assert.equal(
    parseOrdersPostBody({
      side: "BUY",
      playerId: "p-haaland",
      quantity: 99_999,
      basePrice: 10_000,
      currentPrice: 10_000,
    }).ok,
    false
  );

  // Orders & Portfolio GET query limits
  assert.equal(parseOrdersGetQuery({ limit: "abc" }).ok, false);
  assert.equal(parseOrdersGetQuery({ limit: "0" }).ok, false);
  assert.equal(parseOrdersGetQuery({ limit: "500" }).ok, false);
  const okOrdersGet = parseOrdersGetQuery({ limit: "25" });
  assert.equal(okOrdersGet.ok, true);
  if (okOrdersGet.ok) assert.equal(okOrdersGet.data.limit, 25);

  assert.equal(parsePortfolioGetQuery({ limit: "-5" }).ok, false);

  // Portfolio POST body
  assert.equal(parsePortfolioPostBody({ action: "HACK_MONEY" }).ok, false);
  assert.equal(
    parsePortfolioPostBody({ action: "ADMIN_TOPUP", amount: -1000 }).ok,
    false
  );
  assert.equal(
    parsePortfolioPostBody({ action: "ADMIN_TOPUP", amount: 50_000_000 }).ok,
    false
  );
  const defaultPortfolioAction = parsePortfolioPostBody({});
  assert.equal(defaultPortfolioAction.ok, true);
  if (defaultPortfolioAction.ok) {
    assert.equal(defaultPortfolioAction.data.action, "INIT_USER");
  }

  // Squad Feed GET / POST / Comments / Entity IDs
  assert.equal(parseSquadFeedGetQuery({ limit: "999" }).ok, false);
  assert.equal(parseEntityIdParam("   ", "postId").ok, false);
  assert.equal(parseEntityIdParam("x".repeat(200), "commentId").ok, false);

  assert.equal(
    parseSquadPostCreateBody({
      title: "a".repeat(120),
      formation: "9-0-1",
      slots: "not-an-array",
    }).ok,
    false
  );
  assert.equal(
    parseSquadPostCreateBody({
      title: "정상 제목",
      formation: "4-3-3",
      slots: [{ slotIndex: 99, playerId: "p-1", playerName: "A", position: "INVALID" }],
    }).ok,
    false
  );

  assert.equal(parseSquadCommentCreateBody({ content: 12345 }).ok, false);
  assert.equal(
    parseSquadCommentCreateBody({ content: "가".repeat(301) }).ok,
    false
  );

  // Matches GET query (`date` real calendar validation & `fixtureId`)
  assert.equal(parseMatchesGetQuery({ date: "2026-02-31" }).ok, false);
  assert.equal(parseMatchesGetQuery({ date: "not-a-date" }).ok, false);
  assert.equal(parseMatchesGetQuery({ fixtureId: "af-drop-table" }).ok, false);

  const okDateQuery = parseMatchesGetQuery({ date: "2026-12-12" });
  assert.equal(okDateQuery.ok, true);
  if (okDateQuery.ok) assert.equal(okDateQuery.data.date, "2026-12-12");

  const okFixtureQuery = parseMatchesGetQuery({ fixtureId: "af-1557467" });
  assert.equal(okFixtureQuery.ok, true);
  if (okFixtureQuery.ok) {
    assert.equal(okFixtureQuery.data.numericFixtureId, 1557467);
  }
});

test("2. Service handlers preserve 401/403 auth precedence and return 400 INVALID_INPUT with fieldErrors on bad payloads", async () => {
  cleanup();
  try {
    const ledgerRepo = new FileLedgerRepository({
      ledgerFilePath: TEST_LEDGER_PATH,
    });
    const squadRepo = new FileSquadFeedRepository({
      feedFilePath: TEST_SQUAD_PATH,
      ledgerRepo,
    });

    // Unauthenticated bad payload still returns 401 first (not leaking schema details)
    const unauthBadOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: null },
      repo: ledgerRepo,
      body: { side: "BAD", quantity: -1 },
    });
    assert.equal(unauthBadOrder.status, 401);
    assert.equal(unauthBadOrder.body.code, "AUTH_REQUIRED");

    // Authenticated malformed payloads return 400 INVALID_INPUT with fieldErrors
    const authBadOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      body: { side: "BUY", playerId: "p-haaland", quantity: 0, basePrice: 1000, currentPrice: 1000 },
    });
    assert.equal(authBadOrder.status, 400);
    assert.equal(authBadOrder.body.code, "INVALID_INPUT");
    assert.ok(authBadOrder.body.fieldErrors);

    const badOrdersGet = await handleOrdersGet({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      limit: "not-a-number",
    });
    assert.equal(badOrdersGet.status, 400);
    assert.equal(badOrdersGet.body.code, "INVALID_INPUT");

    const badPortfolioGet = await handlePortfolioGet({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      limit: "9999",
    });
    assert.equal(badPortfolioGet.status, 400);

    const badPortfolioPost = await handlePortfolioPost({
      auth: { authConfigured: true, sessionUser: TEST_ADMIN },
      repo: ledgerRepo,
      body: { action: "ADMIN_TOPUP", amount: -500 },
      nodeEnv: "development",
    });
    assert.equal(badPortfolioPost.status, 400);
    assert.equal(badPortfolioPost.body.code, "INVALID_INPUT");

    const badSquadPost = await handleSquadPostCreate({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: squadRepo,
      body: { title: "테스트", formation: "1-1-8", slots: [] },
    });
    assert.equal(badSquadPost.status, 400);

    const badComment = await handleSquadCommentCreate({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: squadRepo,
      postId: "post-1",
      body: { content: "x".repeat(301) },
    });
    assert.equal(badComment.status, 400);
  } finally {
    cleanup();
  }
});

test("3. Server-side OrderPriceVerifier blocks price tampering, FT spoofing, unknown players, and enforces circuit breaker on cached fixtures", async () => {
  cleanup();
  try {
    const ledgerRepo = new FileLedgerRepository({
      ledgerFilePath: TEST_LEDGER_PATH,
    });
    const fixtureCache = new MemoryFixtureCacheRepository();

    const nowMs = 1_770_100_000_000;
    const recentGoalTs = nowMs - 10_000; // 10 seconds ago -> 30s circuit breaker active!
    const oldGoalTs = nowMs - 120_000; // 2 minutes ago -> circuit breaker clear

    // Cached LIVE API-Football fixture with a real GOAL event
    const afLiveMatch: Match = makeMatch({
      id: "af-777001",
      leagueId: "pl-2021",
      status: "LIVE",
      rawStatus: "2H",
      minute: 68,
      homeTeam: {
        id: "ars",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        score: 1,
        formation: "4-3-3",
        lineup: [
          {
            id: "af-p-9001",
            name: "Bukayo Saka",
            position: "RW",
            shirtNumber: 7,
            age: 24,
          },
        ],
      },
      awayTeam: {
        id: "che",
        name: "Chelsea",
        shortName: "CHE",
        color: "#034694",
        score: 0,
        formation: "4-2-3-1",
        lineup: [],
      },
      events: [
        {
          id: "ev-af-goal-1",
          minute: 60,
          type: "GOAL",
          playerId: "af-p-9001",
          playerName: "Bukayo Saka",
          source: "REAL",
          triggeredAt: oldGoalTs,
        },
      ],
    });

    // Cached FT API-Football fixture (must reject even if client sends matchStatus: "LIVE")
    const afFtMatch: Match = makeMatch({
      id: "af-777002",
      leagueId: "pl-2021",
      status: "FT",
      rawStatus: "FT",
      minute: 90,
      homeTeam: {
        id: "ars",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        score: 2,
        formation: "4-3-3",
        lineup: [
          {
            id: "af-p-9002",
            name: "Declan Rice",
            position: "DM",
            shirtNumber: 41,
            age: 26,
          },
        ],
      },
      awayTeam: {
        id: "che",
        name: "Chelsea",
        shortName: "CHE",
        color: "#034694",
        score: 0,
        formation: "4-2-3-1",
        lineup: [],
      },
      events: [],
    });

    // Cached UPCOMING (PRE) fixture
    const afPreMatch: Match = makeMatch({
      id: "af-777003",
      leagueId: "pl-2021",
      status: "UPCOMING",
      rawStatus: "NS",
      minute: 0,
      homeTeam: {
        id: "ars",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        formation: "4-3-3",
        lineup: [
          {
            id: "af-p-9003",
            name: "Martin Odegaard",
            position: "CAM",
            shirtNumber: 8,
            age: 27,
          },
        ],
      },
      awayTeam: {
        id: "che",
        name: "Chelsea",
        shortName: "CHE",
        color: "#034694",
        formation: "4-2-3-1",
        lineup: [],
      },
      events: [],
    });

    await fixtureCache.setFixtureDetail({
      fixtureId: 777001,
      match: afLiveMatch,
      status: "LIVE",
      fetchedAtMs: nowMs,
      ttlMs: 60_000,
    });
    await fixtureCache.setFixtureDetail({
      fixtureId: 777002,
      match: afFtMatch,
      status: "FT",
      fetchedAtMs: nowMs,
      ttlMs: null,
    });
    await fixtureCache.setFixtureDetail({
      fixtureId: 777003,
      match: afPreMatch,
      status: "PRE",
      fetchedAtMs: nowMs,
      ttlMs: 300_000,
    });

    const staticHaaland = makeStaticPlayer({
      id: "p-haaland",
      matchId: "m-mci-liv",
      basePrice: 18_000,
      currentPrice: 18_000,
    });
    const staticSimMatch = makeMatch({
      id: "m-mci-liv",
      status: "LIVE",
      minute: 55,
      // No `events` array -> simulated live demo match
    });

    const priceVerifier = createOrderPriceVerifier({
      fixtureCache,
      staticPlayers: [staticHaaland],
      staticMatches: [staticSimMatch],
      resolveKstTodayStr: () => "2026-12-12",
    });

    // Compute exact expected server price for af-p-9001 (Bukayo Saka with 1 GOAL at 60')
    const expectedSakaBase = computeAutoBasePrice(
      "RW",
      "pl-2021",
      24,
      "af-p-9001-Bukayo Saka"
    );
    const sakaTier = getTierConfig(expectedSakaBase);
    const sakaGoalImpact = Number(
      (0.085 * sakaTier.volatilityMultiplier * 100).toFixed(1)
    );
    const expectedSakaCurrent = derivePlayerMarketData({
      playerId: "af-p-9001",
      openPrice: expectedSakaBase,
      basePrice: expectedSakaBase,
      events: [
        {
          id: "ev-af-goal-1",
          playerId: "af-p-9001",
          minute: 60,
          type: "GOAL",
          description: "실경기 득점 성공",
          priceImpactPercent: sakaGoalImpact,
          source: "REAL",
          triggeredAt: oldGoalTs,
        },
      ],
      currentMinute: 68,
      matchStatus: "LIVE",
    }).currentPrice;

    // 3-a) Tampered ultra-low BUY price (10 P) on cached LIVE fixture -> 409 PRICE_MISMATCH
    const lowBuyTamper = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "af-p-9001",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: expectedSakaBase,
        currentPrice: 10,
        matchContext: {
          matchId: "af-777001",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 68,
        },
        nowMs,
      },
    });
    assert.equal(lowBuyTamper.status, 409);
    assert.equal(lowBuyTamper.body.code, "PRICE_MISMATCH");
    assert.equal(lowBuyTamper.body.executedPrice, expectedSakaCurrent);

    // 3-b) Small slippage within 2% executes strictly at AUTHORITATIVE server price (overrides client price)
    const slightDriftClientPrice = roundToTen(expectedSakaCurrent - 100);
    const validAfBuy = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "af-p-9001",
        playerName: "Bukayo Saka",
        quantity: 2,
        matchStatus: "LIVE",
        basePrice: expectedSakaBase,
        currentPrice: slightDriftClientPrice,
        matchContext: {
          matchId: "af-777001",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 68,
        },
        nowMs,
      },
    });
    assert.equal(validAfBuy.status, 200);
    assert.equal(validAfBuy.body.executedPrice, expectedSakaCurrent);
    assert.equal(validAfBuy.body.totalAmount, expectedSakaCurrent * 2);

    // 3-c) Tampered high SELL price (999,990 P) on owned player -> 409 PRICE_MISMATCH
    const highSellTamper = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "SELL",
        playerId: "af-p-9001",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: expectedSakaBase,
        currentPrice: 999_990,
        matchContext: {
          matchId: "af-777001",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 68,
        },
        nowMs,
      },
    });
    assert.equal(highSellTamper.status, 409);
    assert.equal(highSellTamper.body.code, "PRICE_MISMATCH");

    // 3-d) Spoofed matchStatus="LIVE" on a server-FT fixture -> 422 ORDER_GATE_REJECTED
    const riceBase = computeAutoBasePrice(
      "DM",
      "pl-2021",
      26,
      "af-p-9002-Declan Rice"
    );
    const ftSpoof = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "af-p-9002",
        playerName: "Declan Rice",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: riceBase,
        currentPrice: riceBase,
        matchContext: {
          matchId: "af-777002",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 2,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "22:00",
        },
        nowMs,
      },
    });
    assert.equal(ftSpoof.status, 422);
    assert.equal(ftSpoof.body.code, "ORDER_GATE_REJECTED");

    // 3-e) UPCOMING (PRE) fixture pins strictly to basePrice
    const odegaardBase = computeAutoBasePrice(
      "CAM",
      "pl-2021",
      27,
      "af-p-9003-Martin Odegaard"
    );
    const preMismatch = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "af-p-9003",
        playerName: "Martin Odegaard",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: odegaardBase,
        currentPrice: odegaardBase + 500,
        matchContext: {
          matchId: "af-777003",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 0,
          awayScore: 0,
          status: "PRE",
          kickoffTime: "23:00",
        },
        nowMs,
      },
    });
    assert.equal(preMismatch.status, 409);
    assert.equal(preMismatch.body.code, "PRICE_MISMATCH");

    const preValid = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "af-p-9003",
        playerName: "Martin Odegaard",
        quantity: 1,
        matchStatus: "UPCOMING",
        basePrice: odegaardBase,
        currentPrice: odegaardBase,
        matchContext: {
          matchId: "af-777003",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 0,
          awayScore: 0,
          status: "PRE",
          kickoffTime: "23:00",
        },
        nowMs,
      },
    });
    assert.equal(preValid.status, 200);
    assert.equal(preValid.body.executedPrice, odegaardBase);

    // 3-f) Server-side 30s circuit breaker from recent GOAL event blocks even if client omits lastMajorEventAt
    await fixtureCache.setFixtureDetail({
      fixtureId: 777001,
      match: {
        ...afLiveMatch,
        events: [
          {
            id: "ev-af-goal-recent",
            minute: 68,
            type: "GOAL",
            playerId: "af-p-9001",
            playerName: "Bukayo Saka",
            source: "REAL",
            triggeredAt: recentGoalTs,
          },
        ],
      },
      status: "LIVE",
      fetchedAtMs: nowMs,
      ttlMs: 60_000,
    });
    const cbBlocked = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "af-p-9001",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: expectedSakaBase,
        currentPrice: expectedSakaCurrent,
        // Client intentionally omits lastMajorEventAt
        matchContext: {
          matchId: "af-777001",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 68,
        },
        nowMs,
      },
    });
    assert.equal(cbBlocked.status, 422);
    assert.equal(cbBlocked.body.code, "ORDER_GATE_REJECTED");

    // 3-g) Static simulated demo match: blocks spoofed basePrice & out-of-band ±15% price, accepts valid in-band price
    const spoofedBaseDemo = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 1_000,
        currentPrice: 1_000,
        nowMs,
      },
    });
    assert.equal(spoofedBaseDemo.status, 409);
    assert.equal(spoofedBaseDemo.body.code, "PRICE_MISMATCH");

    const outOfBandDemo = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 18_000,
        currentPrice: 5_000,
        nowMs,
      },
    });
    assert.equal(outOfBandDemo.status, 409);
    assert.equal(outOfBandDemo.body.code, "PRICE_MISMATCH");

    const validInBandDemo = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 18_000,
        currentPrice: 18_900, // +5% within ±15%
        nowMs,
      },
    });
    assert.equal(validInBandDemo.status, 200);
    assert.equal(validInBandDemo.body.executedPrice, 18_900);

    // 3-h) Fabricated unknown playerId -> 422 PLAYER_NOT_FOUND
    const unknownPlayer = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      body: {
        side: "BUY",
        playerId: "p-fake-money-printer",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs,
      },
    });
    assert.equal(unknownPlayer.status, 422);
    assert.equal(unknownPlayer.body.code, "PLAYER_NOT_FOUND");
  } finally {
    cleanup();
  }
});
