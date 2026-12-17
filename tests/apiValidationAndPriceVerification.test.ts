import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Match, Player } from "../src/types/index.ts";
import type { AuthenticatedUser } from "../src/lib/supabase/config.ts";
import {
  MAX_ID_LENGTH,
  createOrderSchema,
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
import {
  clearDefaultFixtureCacheRepositoryForTesting,
  getDefaultFixtureCacheRepository,
  MemoryFixtureCacheRepository,
} from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  ApiFootballProvider,
  type ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { buildTeamLineupForMatch } from "../src/lib/lineupBuilder.ts";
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
  ApiFootballProvider.clearCachesForTesting();
  clearDefaultFixtureCacheRepositoryForTesting();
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
    nationalTeam: overrides.nationalTeam ?? "노르웨이",
    matchId: overrides.matchId ?? "m-mci-liv",
    teamId: overrides.teamId ?? "mci",
    teamName: overrides.teamName ?? "맨체스터 시티",
    teamShort: overrides.teamShort ?? "MCI",
    teamColor: overrides.teamColor ?? "#6CABDD",
    position: overrides.position ?? "ST",
    backNumber: overrides.backNumber ?? 9,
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

test("1. Runtime API input schema validators reject malformed bodies, strip client nowMs, and validate all route params", () => {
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

  // Client-supplied nowMs (including 1e20) is ignored and never exposed in parsed output
  // Missing idempotencyKey fails with 400 INVALID_INPUT via createOrderSchema
  const missingIdem = createOrderSchema.safeParse({
    side: "BUY",
    playerId: "p-haaland",
    quantity: 1,
    basePrice: 18_000,
    currentPrice: 18_000,
  });
  assert.equal(missingIdem.ok, false);
  if (!missingIdem.ok) {
    assert.equal(missingIdem.code, "INVALID_INPUT");
    assert.ok(missingIdem.fieldErrors.idempotencyKey);
  }

  // matchContext.matchId invalid type/length preserves actual error instead of overwriting with missing-ID message
  const badMatchIdType = createOrderSchema.safeParse({
    idempotencyKey: "schema-bad-matchid-type",
    side: "BUY",
    playerId: "p-haaland",
    quantity: 1,
    basePrice: 18_000,
    currentPrice: 18_000,
    matchContext: {
      matchId: 12345,
      status: "LIVE",
      homeScore: 0,
      awayScore: 0,
    },
  });
  assert.equal(badMatchIdType.ok, false);
  if (!badMatchIdType.ok) {
    assert.match(badMatchIdType.fieldErrors["matchContext.matchId"] ?? "", /문자열/);
  }

  const orderWithNowMs = parseOrdersPostBody({
    idempotencyKey: "schema-nowms-1",
    side: "BUY",
    playerId: "p-haaland",
    quantity: 1,
    basePrice: 18_000,
    currentPrice: 18_000,
    nowMs: 1e20,
  });
  assert.equal(orderWithNowMs.ok, true);
  if (orderWithNowMs.ok) {
    assert.equal("nowMs" in orderWithNowMs.data, false);
    assert.equal(orderWithNowMs.data.idempotencyKey, "schema-nowms-1");
  }

  assert.equal(
    parseOrdersPostBody({
      idempotencyKey: "schema-qty-overflow",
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

test("1b. walletId is an optional, trimmed, length-bounded string on order and portfolio inputs", () => {
  const baseOrder = {
    idempotencyKey: "schema-wallet-1",
    side: "BUY",
    playerId: "p-haaland",
    quantity: 1,
    basePrice: 18_000,
    currentPrice: 18_000,
  };
  const tooLong = `w-${"x".repeat(MAX_ID_LENGTH)}`;

  const omitted = parseOrdersPostBody(baseOrder);
  assert.equal(omitted.ok, true);
  if (omitted.ok) assert.equal(omitted.data.walletId, undefined);

  const valid = parseOrdersPostBody({ ...baseOrder, walletId: "  w-league-1  " });
  assert.equal(valid.ok, true);
  if (valid.ok) assert.equal(valid.data.walletId, "w-league-1");

  for (const walletId of [tooLong, 42, { id: "w-1" }, ["w-1"]]) {
    const rejected = parseOrdersPostBody({ ...baseOrder, walletId });
    assert.equal(rejected.ok, false, `POST walletId ${JSON.stringify(walletId)}`);
    if (!rejected.ok) {
      assert.equal(rejected.code, "INVALID_INPUT");
      assert.ok(rejected.fieldErrors.walletId);
    }
  }

  for (const parse of [parseOrdersGetQuery, parsePortfolioGetQuery]) {
    const ok = parse({ walletId: "w-league-1" });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.data.walletId, "w-league-1");
    const none = parse({ walletId: null });
    assert.equal(none.ok, true);
    if (none.ok) assert.equal(none.data.walletId, undefined);
    for (const walletId of [tooLong, 7]) {
      const rejected = parse({ walletId });
      assert.equal(rejected.ok, false);
      if (!rejected.ok) assert.ok(rejected.fieldErrors.walletId);
    }
  }
});

test("2. Service handlers enforce 401 AUTH_REQUIRED strictly BEFORE query/body validation and return 400 INVALID_INPUT for authenticated bad payloads", async () => {
  cleanup();
  try {
    const ledgerRepo = new FileLedgerRepository({
      ledgerFilePath: TEST_LEDGER_PATH,
    });
    const squadRepo = new FileSquadFeedRepository({
      feedFilePath: TEST_SQUAD_PATH,
      ledgerRepo,
    });

    // Unauthenticated requests with malformed GET queries or non-object POST bodies MUST return 401 first
    const unauthBadGetOrders = await handleOrdersGet({
      auth: { authConfigured: true, sessionUser: null },
      repo: ledgerRepo,
      limit: "abc",
    });
    assert.equal(unauthBadGetOrders.status, 401);
    assert.equal(unauthBadGetOrders.body.code, "AUTH_REQUIRED");

    const unauthBadGetPortfolio = await handlePortfolioGet({
      auth: { authConfigured: true, sessionUser: null },
      repo: ledgerRepo,
      limit: "9999",
    });
    assert.equal(unauthBadGetPortfolio.status, 401);
    assert.equal(unauthBadGetPortfolio.body.code, "AUTH_REQUIRED");

    const unauthArrayOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: null },
      repo: ledgerRepo,
      body: [],
    });
    assert.equal(unauthArrayOrder.status, 401);
    assert.equal(unauthArrayOrder.body.code, "AUTH_REQUIRED");

    const unauthNullPortfolio = await handlePortfolioPost({
      auth: { authConfigured: true, sessionUser: null },
      repo: ledgerRepo,
      body: null,
    });
    assert.equal(unauthNullPortfolio.status, 401);

    const unauthArraySquad = await handleSquadPostCreate({
      auth: { authConfigured: true, sessionUser: null },
      repo: squadRepo,
      body: [],
    });
    assert.equal(unauthArraySquad.status, 401);

    const unauthNullComment = await handleSquadCommentCreate({
      auth: { authConfigured: true, sessionUser: null },
      repo: squadRepo,
      postId: "post-1",
      body: null,
    });
    assert.equal(unauthNullComment.status, 401);

    // Authenticated malformed payloads return 400 INVALID_INPUT with fieldErrors
    const authBadOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      body: {
        side: "BUY",
        playerId: "p-haaland",
        quantity: 0,
        basePrice: 1000,
        currentPrice: 1000,
      },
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

test("3. OrderPriceVerifier blocks client nowMs bypass, cross-match FT spoofing, ±15% Branch B arbitrage, and supports pitch-* & dual-eligibility players", async () => {
  cleanup();
  try {
    const ledgerRepo = new FileLedgerRepository({
      ledgerFilePath: TEST_LEDGER_PATH,
    });
    const fixtureCache = new MemoryFixtureCacheRepository();
    const nowMs = 1_770_100_000_000;

    // 1) Static FT match (PSG vs BAR) with Lee Kang-in (p-lee)
    const psgBarFtMatch: Match = makeMatch({
      id: "m-psg-bar",
      leagueId: "cl",
      status: "FT",
      rawStatus: "FINISHED",
      minute: 90,
      homeTeam: {
        id: "psg",
        name: "파리 생제르맹",
        shortName: "PSG",
        color: "#004170",
        score: 2,
        formation: "4-3-3",
      },
      awayTeam: {
        id: "bar",
        name: "바르셀로나",
        shortName: "BAR",
        color: "#A50044",
        score: 1,
        formation: "4-3-3",
      },
    });

    // 2) Static LIVE simulated match without explicit lineup (TOT vs ARS) -> generates pitch-* players
    const totArsLiveMatch: Match = makeMatch({
      id: "m-tot-ars",
      leagueId: "epl",
      status: "LIVE",
      minute: 64,
      homeTeam: {
        id: "tot",
        name: "토트넘",
        shortName: "TOT",
        color: "#132257",
        score: 1,
        formation: "4-3-3",
      },
      awayTeam: {
        id: "ars",
        name: "아스날",
        shortName: "ARS",
        color: "#EF0107",
        score: 1,
        formation: "4-2-3-1",
      },
    });

    // 3) Static A-Match LIVE with explicit lineup + events (KOR vs JPN) sharing p-son (whose club matchId is m-tot-ars)
    const korJpnLiveMatch: Match = makeMatch({
      id: "m-kor-jpn",
      leagueId: "amatch",
      isInternational: true,
      status: "LIVE",
      minute: 62,
      homeTeam: {
        id: "kor",
        name: "대한민국",
        shortName: "KOR",
        color: "#E6002D",
        score: 2,
        formation: "4-2-3-1",
        lineup: [
          { id: "p-son", name: "손흥민", position: "LAM", shirtNumber: 7 },
        ],
      },
      awayTeam: {
        id: "jpn",
        name: "일본",
        shortName: "JPN",
        color: "#00005B",
        score: 1,
        formation: "4-2-3-1",
        lineup: [],
      },
      events: [
        {
          id: "ev-kj-g1",
          minute: 27,
          type: "GOAL",
          playerId: "p-son",
          playerName: "손흥민",
          source: "REAL",
        },
      ],
    });

    const pLee = makeStaticPlayer({
      id: "p-lee",
      name: "이강인",
      englishName: "Kang-In Lee",
      nationalTeam: "대한민국",
      matchId: "m-psg-bar",
      teamId: "psg",
      teamName: "파리 생제르맹",
      teamShort: "PSG",
      position: "RAM",
      basePrice: 12_000,
      currentPrice: 12_000,
    });

    const pSonSeedEvent = {
      id: "ev-son-seed",
      playerId: "p-son",
      minute: 12,
      type: "KEY_PLAY" as const,
      description: "측면 돌파",
      priceImpactPercent: 2.5,
      source: "REAL" as const,
    };
    const pSonDerivedInitial = derivePlayerMarketData({
      playerId: "p-son",
      openPrice: 15_000,
      basePrice: 15_000,
      events: [pSonSeedEvent],
      currentMinute: 64,
      matchStatus: "LIVE",
    });
    const pSon = makeStaticPlayer({
      id: "p-son",
      name: "손흥민",
      englishName: "Heung-Min Son",
      nationalTeam: "대한민국",
      matchId: "m-tot-ars",
      teamId: "tot",
      teamName: "토트넘",
      teamShort: "TOT",
      position: "LW",
      basePrice: 15_000,
      currentPrice: pSonDerivedInitial.currentPrice,
      events: [pSonSeedEvent],
    });

    const pHaaland = makeStaticPlayer({
      id: "p-haaland",
      matchId: "m-mci-liv",
      basePrice: 18_000,
      currentPrice: 18_000,
    });
    const mciLivMatch = makeMatch({ id: "m-mci-liv", status: "LIVE", minute: 55 });

    // Cached API-Football fixture from 5 days ago (outside ±1 day window) to test listRecentCachedMatches
    const oldDateAfMatch: Match = makeMatch({
      id: "af-888001",
      leagueId: "pl-2021",
      status: "LIVE",
      minute: 40,
      homeTeam: {
        id: "ars",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        score: 0,
        formation: "4-3-3",
        lineup: [
          { id: "af-p-8801", name: "William Saliba", position: "CB", shirtNumber: 2, age: 25 },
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
    await fixtureCache.setMatchesByDate({
      date: "2026-12-05",
      matches: [oldDateAfMatch],
      status: "LIVE",
      fetchedAtMs: nowMs - 10_000,
      ttlMs: 60_000,
    });

    const staticPlayers = [pLee, pSon, pHaaland];
    const staticMatches = [psgBarFtMatch, totArsLiveMatch, korJpnLiveMatch, mciLivMatch];

    const priceVerifier = createOrderPriceVerifier({
      fixtureCache,
      staticPlayers,
      staticMatches,
      resolveKstTodayStr: () => "2026-12-12",
    });

    // 3-a) FT Spoof Attack: p-lee (m-psg-bar FT) sends unrelated LIVE matchContext m-tot-ars -> MUST be rejected by FT lock!
    const ftCrossMatchSpoof = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-ft-cross-spoof",
        side: "BUY",
        playerId: "p-lee",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 12_000,
        currentPrice: 12_000,
        matchContext: {
          matchId: "m-tot-ars",
          competition: "프리미어리그",
          homeTeam: "TOT",
          awayTeam: "ARS",
          homeScore: 1,
          awayScore: 1,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 64,
        },
      },
    });
    assert.equal(ftCrossMatchSpoof.status, 422);
    assert.equal(ftCrossMatchSpoof.body.code, "ORDER_GATE_REJECTED");

    // 3-b) Branch B ±15% Arbitrage Attack: buying Haaland at 0.851x or selling at 1.149x MUST be rejected (409 PRICE_MISMATCH)
    const lowArbBuy = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-low-arb-buy",
        side: "BUY",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 18_000,
        currentPrice: roundToTen(18_000 * 0.851),
      },
    });
    assert.equal(lowArbBuy.status, 409);
    assert.equal(lowArbBuy.body.code, "PRICE_MISMATCH");
    assert.equal(lowArbBuy.body.executedPrice, 18_000);

    // Within 2% slippage on Branch B executes strictly at SERVER quote (18,000), never client's 17,800
    const slightLowBuy = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-slight-low-buy",
        side: "BUY",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 18_000,
        currentPrice: 17_800,
      },
    });
    assert.equal(slightLowBuy.status, 200);
    assert.equal(slightLowBuy.body.executedPrice, 18_000);

    const highArbSell = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-high-arb-sell",
        side: "SELL",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 18_000,
        currentPrice: roundToTen(18_000 * 1.149),
      },
    });
    assert.equal(highArbSell.status, 409);
    assert.equal(highArbSell.body.code, "PRICE_MISMATCH");

    // 3-c) Client-supplied body.nowMs (Date.now()+60000 or 1e20) CANNOT bypass 30s circuit breaker or crash with RangeError
    const cbBypassAttempt = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-cb-bypass",
        side: "BUY",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 18_000,
        currentPrice: 18_000,
        lastMajorEventAt: nowMs - 5_000, // 5s ago -> 25s left on circuit breaker
        nowMs: nowMs + 60_000, // Attacker tries to jump clock forward!
      },
    });
    assert.equal(cbBypassAttempt.status, 422);
    assert.equal(cbBypassAttempt.body.code, "ORDER_GATE_REJECTED");

    const hugeNowMsOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-huge-nowms",
        side: "BUY",
        playerId: "p-haaland",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 18_000,
        currentPrice: 18_000,
        nowMs: 1e20, // Would crash Date.toISOString() if accepted from body
      },
    });
    assert.equal(hugeNowMsOrder.status, 200);

    // 3-d) Synthetic pitch-* starter on static match (m-tot-ars) succeeds at deterministic quote & blocks tampering
    const builtTot = buildTeamLineupForMatch(totArsLiveMatch, "HOME", staticPlayers);
    const syntheticStarter = builtTot.startingLineup.find((p) =>
      p.id.startsWith("pitch-")
    );
    assert.ok(syntheticStarter, "Expected a deterministic pitch-* starter in m-tot-ars");

    const validPitchOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-valid-pitch",
        side: "BUY",
        playerId: syntheticStarter.id,
        playerName: syntheticStarter.name,
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: syntheticStarter.basePrice,
        currentPrice: syntheticStarter.currentPrice,
        matchContext: {
          matchId: "m-tot-ars",
          competition: "프리미어리그",
          homeTeam: "TOT",
          awayTeam: "ARS",
          homeScore: 1,
          awayScore: 1,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 64,
        },
      },
    });
    assert.equal(validPitchOrder.status, 200);
    assert.equal(validPitchOrder.body.executedPrice, syntheticStarter.currentPrice);

    const tamperedPitchOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-tampered-pitch",
        side: "BUY",
        playerId: syntheticStarter.id,
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: syntheticStarter.basePrice,
        currentPrice: 10,
        matchContext: {
          matchId: "m-tot-ars",
          competition: "프리미어리그",
          homeTeam: "TOT",
          awayTeam: "ARS",
          homeScore: 1,
          awayScore: 1,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 64,
        },
      },
    });
    assert.equal(tamperedPitchOrder.status, 409);
    assert.equal(tamperedPitchOrder.body.code, "PRICE_MISMATCH");

    // 3-e) Dual-eligibility player (p-son in m-kor-jpn) preserves staticPlayer seed events + merges m-kor-jpn GOAL
    const sonTier = getTierConfig(15_000);
    const sonGoalImpact = Number((0.085 * sonTier.volatilityMultiplier * 100).toFixed(1));
    const expectedSonKorJpnPrice = derivePlayerMarketData({
      playerId: "p-son",
      openPrice: 15_000,
      basePrice: 15_000,
      events: [
        pSonSeedEvent,
        {
          id: "ev-kj-g1",
          playerId: "p-son",
          minute: 27,
          type: "GOAL",
          description: "실경기 득점 성공",
          priceImpactPercent: sonGoalImpact,
          source: "REAL",
        },
      ],
      currentMinute: 62,
      matchStatus: "LIVE",
    }).currentPrice;

    const validSonAMatchOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-valid-son-amatch",
        side: "BUY",
        playerId: "p-son",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 15_000,
        currentPrice: expectedSonKorJpnPrice,
        matchContext: {
          matchId: "m-kor-jpn",
          competition: "A매치 국가대표 친선전",
          homeTeam: "KOR",
          awayTeam: "JPN",
          homeScore: 2,
          awayScore: 1,
          status: "LIVE",
          kickoffTime: "20:00",
          minute: 62,
        },
      },
    });
    assert.equal(validSonAMatchOrder.status, 200);
    assert.equal(validSonAMatchOrder.body.executedPrice, expectedSonKorJpnPrice);

    // 3-e2) In demo mode (no real today API cache), omitting matchContext + claiming matchStatus: "UPCOMING"
    // must NOT bypass LIVE price/gate on static LIVE match (p-son) or FT lock on static FT match (p-lee).
    const demoPreBypassSon = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-demo-pre-bypass-son",
        side: "BUY",
        playerId: "p-son",
        quantity: 1,
        matchStatus: "UPCOMING",
        basePrice: 15_000,
        currentPrice: 15_000,
      },
    });
    assert.equal(demoPreBypassSon.status, 409);
    assert.equal(demoPreBypassSon.body.code, "PRICE_MISMATCH");

    const ftOmitContextBypass = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-ft-omit-context",
        side: "BUY",
        playerId: "p-lee",
        quantity: 1,
        matchStatus: "UPCOMING",
        basePrice: 12_000,
        currentPrice: 12_000,
      },
    });
    assert.equal(ftOmitContextBypass.status, 422);
    assert.equal(ftOmitContextBypass.body.code, "ORDER_GATE_REJECTED");

    // 3-f) Dynamic af-p-* player cached 7 days ago still resolves via listRecentCachedMatches even without matchContext
    const expectedSalibaBase = computeAutoBasePrice(
      "CB",
      "pl-2021",
      25,
      "af-p-8801-William Saliba"
    );
    const expectedSalibaLive = derivePlayerMarketData({
      playerId: "af-p-8801",
      openPrice: expectedSalibaBase,
      basePrice: expectedSalibaBase,
      events: [],
      currentMinute: 40,
      matchStatus: "LIVE",
    }).currentPrice;
    const oldDateAfOrder = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-old-date-saliba",
        side: "BUY",
        playerId: "af-p-8801",
        playerName: "William Saliba",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: expectedSalibaBase,
        currentPrice: expectedSalibaBase,
      },
    });
    assert.equal(oldDateAfOrder.status, 200);
    assert.equal(oldDateAfOrder.body.executedPrice, expectedSalibaLive);

    // 3-g) Fabricated unknown playerId -> 422 PLAYER_NOT_FOUND
    const unknownPlayer = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa3-unknown-player",
        side: "BUY",
        playerId: "p-fake-money-printer",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
      },
    });
    assert.equal(unknownPlayer.status, 422);
    assert.equal(unknownPlayer.body.code, "PLAYER_NOT_FOUND");
  } finally {
    cleanup();
  }
});

test("4. ApiFootballProvider stamps persistent detectedAt on live GOAL events, shares globalThis memory cache, and triggers server OrderPriceVerifier circuit breaker", async () => {
  cleanup();
  try {
    const ledgerRepo = new FileLedgerRepository({
      ledgerFilePath: TEST_LEDGER_PATH,
    });

    // Confirm globalThis process-shared memory repository singleton when DATABASE_URL is unset
    const sharedRepoA = getDefaultFixtureCacheRepository("");
    const sharedRepoB = getDefaultFixtureCacheRepository(undefined);
    assert.equal(sharedRepoA, sharedRepoB);

    let fakeNow = 1_770_200_000_000;
    const rawFixture: ApiFootballRawFixtureItem = {
      fixture: {
        id: 991234,
        date: "2026-12-12T12:00:00+00:00",
        status: { short: "2H", long: "Second Half", elapsed: 71 },
      },
      league: { id: 39, name: "Premier League", country: "England" },
      teams: {
        home: { id: 42, name: "Arsenal" },
        away: { id: 49, name: "Chelsea" },
      },
      goals: { home: 1, away: 0 },
      lineups: [
        {
          team: { id: 42, name: "Arsenal" },
          formation: "4-3-3",
          startXI: [
            {
              player: { id: 1460, name: "Bukayo Saka", number: 7, pos: "F", grid: "4:3" },
            },
          ],
          substitutes: [],
        },
        {
          team: { id: 49, name: "Chelsea" },
          formation: "4-2-3-1",
          startXI: [],
          substitutes: [],
        },
      ],
      events: [
        {
          time: { elapsed: 70, extra: null },
          team: { id: 42, name: "Arsenal" },
          player: { id: 1460, name: "Bukayo Saka" },
          type: "Goal",
          detail: "Normal Goal",
        },
      ],
    };

    const provider = new ApiFootballProvider({
      apiKey: "test-api-football-key-1234567890",
      cacheRepo: sharedRepoA,
      nowFn: () => fakeNow,
      fetchImpl: async () =>
        new Response(JSON.stringify({ response: [rawFixture] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });

    // Fetch fixture detail at T0 -> ApiFootballProvider stamps detectedAt = T0 on GOAL event
    const detail1 = await provider.fetchFixtureDetail(991234);
    assert.ok(detail1.match);
    const goalEv1 = detail1.match.events?.find((e) => e.type === "GOAL");
    assert.equal(goalEv1?.detectedAt, fakeNow);

    // OrderPriceVerifier reads from sharedRepoB (simulating separate /api/orders route bundle)
    const priceVerifier = createOrderPriceVerifier({
      fixtureCache: sharedRepoB,
      staticPlayers: [],
      staticMatches: [],
      resolveKstTodayStr: () => "2026-12-12",
    });

    const sakaBase = computeAutoBasePrice(
      "RW",
      "pl-2021",
      undefined,
      "af-p-1460-Bukayo Saka"
    );
    const sakaTier = getTierConfig(sakaBase);
    const sakaGoalImpact = Number(
      (0.085 * sakaTier.volatilityMultiplier * 100).toFixed(1)
    );
    const expectedSakaPrice = derivePlayerMarketData({
      playerId: "af-p-1460",
      openPrice: sakaBase,
      basePrice: sakaBase,
      events: [
        {
          id: goalEv1!.id,
          playerId: "af-p-1460",
          minute: 70,
          type: "GOAL",
          description: "실경기 득점 성공",
          priceImpactPercent: sakaGoalImpact,
          source: "REAL",
          triggeredAt: fakeNow,
        },
      ],
      currentMinute: 71,
      matchStatus: "LIVE",
    }).currentPrice;

    // 10s after GOAL detection: client omits lastMajorEventAt -> server circuit breaker STILL blocks!
    const blockedAt10s = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs: fakeNow + 10_000,
      body: {
        idempotencyKey: "qa4-blocked-10s",
        side: "BUY",
        playerId: "af-p-1460",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: sakaBase,
        currentPrice: expectedSakaPrice,
        matchContext: {
          matchId: "af-991234",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "21:00",
          minute: 71,
        },
      },
    });
    assert.equal(blockedAt10s.status, 422);
    assert.equal(blockedAt10s.body.code, "ORDER_GATE_REJECTED");

    // Critical 1: Client sending future lastMajorEventAt (> nowMs) MUST NOT bypass server 30s circuit breaker!
    const futureTsBypass = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs: fakeNow + 10_000,
      body: {
        idempotencyKey: "qa4-future-ts-bypass",
        side: "BUY",
        playerId: "af-p-1460",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: sakaBase,
        currentPrice: expectedSakaPrice,
        lastMajorEventAt: fakeNow + 120_000,
        matchContext: {
          matchId: "af-991234",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "21:00",
          minute: 71,
        },
      },
    });
    assert.equal(futureTsBypass.status, 422);
    assert.equal(futureTsBypass.body.code, "ORDER_GATE_REJECTED");

    // Cross-instance NTP skew (serverTs slightly > nowMs by 50ms) MUST clamp to nowMs and keep 30s CB active
    const ntpSkewCheck = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs: fakeNow - 50,
      body: {
        idempotencyKey: "qa4-ntp-skew-cb",
        side: "BUY",
        playerId: "af-p-1460",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: sakaBase,
        currentPrice: expectedSakaPrice,
        matchContext: {
          matchId: "af-991234",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "21:00",
          minute: 71,
        },
      },
    });
    assert.equal(ntpSkewCheck.status, 422);
    assert.equal(ntpSkewCheck.body.code, "ORDER_GATE_REJECTED");

    // 45s later: TTL expired & provider re-fetches same GOAL -> first-seen detectedAt (T0) MUST be preserved!
    const firstSeenTs = fakeNow;
    fakeNow += 45_000;
    const detail2 = await provider.fetchFixtureDetail(991234);
    const goalEv2 = detail2.match?.events?.find((e) => e.type === "GOAL");
    assert.equal(goalEv2?.detectedAt, firstSeenTs);

    // Since 45s >= 30s since first-seen detectedAt, order now succeeds!
    const allowedAt45s = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs: fakeNow,
      body: {
        idempotencyKey: "qa4-allowed-45s",
        side: "BUY",
        playerId: "af-p-1460",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: sakaBase,
        currentPrice: expectedSakaPrice,
        matchContext: {
          matchId: "af-991234",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 1,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "21:00",
          minute: 71,
        },
      },
    });
    assert.equal(allowedAt45s.status, 200);
    assert.equal(allowedAt45s.body.executedPrice, expectedSakaPrice);
  } finally {
    cleanup();
  }
});

test("5. POST /api/orders enforces idempotencyKey, blocks playerName spoofing, pre-blocks FT/30s/±15% before tx, and preserves ledger on 422", async () => {
  cleanup();
  try {
    const ledgerRepo = new FileLedgerRepository({
      ledgerFilePath: TEST_LEDGER_PATH,
    });
    const fixtureCache = new MemoryFixtureCacheRepository();
    const nowMs = 1_770_300_000_000;

    const psgBarFtMatch = makeMatch({
      id: "m-psg-bar",
      status: "FT",
      rawStatus: "FINISHED",
      minute: 90,
      homeTeam: { id: "psg", name: "PSG", shortName: "PSG", color: "#004170", score: 2 },
      awayTeam: { id: "bar", name: "Barcelona", shortName: "BAR", color: "#A50044", score: 1 },
    });

    const cappedLiveMatch = makeMatch({
      id: "m-cap-test",
      status: "LIVE",
      minute: 75,
      homeTeam: { id: "mci", name: "Man City", shortName: "MCI", color: "#6CABDD", score: 3 },
      awayTeam: { id: "liv", name: "Liverpool", shortName: "LIV", color: "#C8102E", score: 0 },
      events: [
        { id: "ev-cap-1", minute: 20, type: "GOAL", playerId: "p-cap-star", playerName: "Cap Star", source: "REAL" },
        { id: "ev-cap-2", minute: 40, type: "GOAL", playerId: "p-cap-star", playerName: "Cap Star", source: "REAL" },
        { id: "ev-cap-3", minute: 60, type: "GOAL", playerId: "p-cap-star", playerName: "Cap Star", source: "REAL" },
        { id: "ev-cap-4", minute: 74, type: "GOAL", playerId: "p-cap-star", playerName: "Cap Star", source: "REAL" },
        { id: "ev-floor-1", minute: 30, type: "RED_CARD", playerId: "p-floor-star", playerName: "Floor Star", source: "REAL" },
        { id: "ev-floor-2", minute: 50, type: "RED_CARD", playerId: "p-floor-star", playerName: "Floor Star", source: "REAL" },
        { id: "ev-floor-3", minute: 74, type: "RED_CARD", playerId: "p-floor-star", playerName: "Floor Star", source: "REAL" },
      ],
    });

    const liveAfSakaMatch = makeMatch({
      id: "af-777001",
      status: "LIVE",
      minute: 65,
      homeTeam: {
        id: "ars",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        score: 2,
        lineup: [{ id: 1460, name: "Bukayo Saka", position: "RW", shirtNumber: 7 }],
      },
      awayTeam: { id: "che", name: "Chelsea", shortName: "CHE", color: "#034694", score: 0 },
      events: [
        {
          id: "ev-saka-g",
          minute: 60,
          type: "GOAL",
          playerId: "1460",
          playerName: "Bukayo Saka",
          source: "REAL",
          detectedAt: nowMs - 120_000,
        },
      ],
    });
    await fixtureCache.setFixtureDetail({
      fixtureId: 777001,
      match: liveAfSakaMatch,
      status: "LIVE",
      fetchedAtMs: nowMs,
      ttlMs: 300_000,
    });

    const staticPlayers: Player[] = [
      makeStaticPlayer({
        id: "p-lee",
        name: "이강인",
        englishName: "Kang-In Lee",
        matchId: "m-psg-bar",
        teamId: "psg",
        teamName: "PSG",
        teamShort: "PSG",
        basePrice: 12_000,
        currentPrice: 12_000,
      }),
      makeStaticPlayer({
        id: "p-cap-star",
        name: "상한가스타",
        englishName: "Cap Star",
        matchId: "m-cap-test",
        teamId: "mci",
        teamName: "Man City",
        teamShort: "MCI",
        basePrice: 10_000,
        currentPrice: 11_500,
      }),
      makeStaticPlayer({
        id: "p-floor-star",
        name: "하한가스타",
        englishName: "Floor Star",
        matchId: "m-cap-test",
        teamId: "liv",
        teamName: "Liverpool",
        teamShort: "LIV",
        basePrice: 10_000,
        currentPrice: 8_500,
      }),
      makeStaticPlayer({
        id: "p-normal-star",
        name: "일반스타",
        englishName: "Normal Star",
        matchId: "m-cap-test",
        teamId: "mci",
        teamName: "Man City",
        teamShort: "MCI",
        basePrice: 10_000,
        currentPrice: 10_000,
      }),
    ];

    const priceVerifier = createOrderPriceVerifier({
      fixtureCache,
      staticPlayers,
      staticMatches: [psgBarFtMatch, cappedLiveMatch],
      resolveKstTodayStr: () => "2026-12-12",
    });

    // Spy wrapper around ledgerRepo to confirm pre-tx gate blocks FT/30s/±15% BEFORE executeOrder
    let executeOrderCalls = 0;
    const spyRepo = {
      kind: ledgerRepo.kind,
      ensureUser: ledgerRepo.ensureUser.bind(ledgerRepo),
      getPortfolio: ledgerRepo.getPortfolio.bind(ledgerRepo),
      findOrderByIdempotencyKey: ledgerRepo.findOrderByIdempotencyKey.bind(ledgerRepo),
      executeOrder: async (input: Parameters<typeof ledgerRepo.executeOrder>[0]) => {
        executeOrderCalls += 1;
        return ledgerRepo.executeOrder(input);
      },
      adjustCash: ledgerRepo.adjustCash.bind(ledgerRepo),
      resetUser: ledgerRepo.resetUser.bind(ledgerRepo),
    };

    // (1) Invalid side, quantity <= 0, missing idempotencyKey -> 400 INVALID_INPUT with fieldErrors
    const badSide = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa5-bad-side",
        side: "SHORT",
        playerId: "p-normal-star",
        quantity: 1,
        basePrice: 10_000,
        currentPrice: 10_000,
      },
    });
    assert.equal(badSide.status, 400);
    assert.equal(badSide.body.code, "INVALID_INPUT");

    const missingIdem = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        side: "BUY",
        playerId: "p-normal-star",
        quantity: 1,
        basePrice: 10_000,
        currentPrice: 10_000,
      },
    });
    assert.equal(missingIdem.status, 400);
    assert.ok(
      (missingIdem.body.fieldErrors as Record<string, string>)?.idempotencyKey
    );

    // Offline fallback missing userId returns standard fieldErrors
    const offlineMissingUser = await handleOrdersPost({
      auth: { authConfigured: false, sessionUser: null },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        side: "HOLD",
        playerId: "p-normal-star",
        quantity: 1,
        basePrice: 10_000,
        currentPrice: 10_000,
      },
    });
    assert.equal(offlineMissingUser.status, 400);
    assert.ok(
      (offlineMissingUser.body.fieldErrors as Record<string, string>)?.userId
    );
    assert.ok(
      (offlineMissingUser.body.fieldErrors as Record<string, string>)?.idempotencyKey
    );

    // (2) Critical 2: playerName spoofing CANNOT bypass FT lock or fabricate phantom player
    const sakaBase = computeAutoBasePrice("RW", "pl-2021", undefined, "af-p-1460-Bukayo Saka");
    const ftNameSpoof = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa5-ft-name-spoof",
        side: "BUY",
        playerId: "p-lee",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: sakaBase,
        currentPrice: sakaBase,
        matchContext: {
          matchId: "af-777001",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 2,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "21:00",
          minute: 65,
        },
      },
    });
    assert.equal(ftNameSpoof.status, 422);
    assert.equal(ftNameSpoof.body.code, "ORDER_GATE_REJECTED");

    const ghostPlayerSpoof = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa5-ghost-name-spoof",
        side: "BUY",
        playerId: "totally-fake-id-999",
        playerName: "Bukayo Saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: sakaBase,
        currentPrice: sakaBase,
        matchContext: {
          matchId: "af-777001",
          competition: "프리미어리그",
          homeTeam: "ARS",
          awayTeam: "CHE",
          homeScore: 2,
          awayScore: 0,
          status: "LIVE",
          kickoffTime: "21:00",
          minute: 65,
        },
      },
    });
    assert.equal(ghostPlayerSpoof.status, 422);
    assert.equal(ghostPlayerSpoof.body.code, "PLAYER_NOT_FOUND");

    // (3) Major 1: ±15% upper/lower limits & 30s circuit breaker blocked BEFORE repo.executeOrder!
    const upperCapBuy = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa5-upper-cap",
        side: "BUY",
        playerId: "p-cap-star",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 11_500,
      },
    });
    assert.equal(upperCapBuy.status, 422);
    assert.equal(upperCapBuy.body.code, "ORDER_GATE_REJECTED");

    const lowerFloorSell = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa5-lower-floor",
        side: "SELL",
        playerId: "p-floor-star",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 8_500,
      },
    });
    assert.equal(lowerFloorSell.status, 422);
    assert.equal(lowerFloorSell.body.code, "ORDER_GATE_REJECTED");
    assert.equal(
      executeOrderCalls,
      0,
      "FT, spoof, and ±15% rejections must short-circuit BEFORE repo.executeOrder / FOR UPDATE"
    );

    // (4) Critical 3: Same idempotencyKey executes once and replays cleanly; mismatched payload -> 409 CONFLICT
    const normalQuote = derivePlayerMarketData({
      playerId: "p-normal-star",
      openPrice: 10_000,
      basePrice: 10_000,
      events: [],
      currentMinute: 75,
      matchStatus: "LIVE",
    }).currentPrice;

    const firstExec = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "idem-same-key-001",
        side: "BUY",
        playerId: "p-normal-star",
        quantity: 2,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: normalQuote,
      },
    });
    assert.equal(firstExec.status, 200);
    assert.equal(executeOrderCalls, 1);
    const firstEntryId = (firstExec.body.entry as { id: string }).id;
    const cashAfterFirst = (
      await ledgerRepo.getPortfolio(TEST_USER.id, { autoCreate: false })
    )?.cashBalance;
    assert.equal(cashAfterFirst, 100_000 - normalQuote * 2);

    const replayExec = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs: nowMs + 1_000,
      body: {
        idempotencyKey: "idem-same-key-001",
        side: "BUY",
        playerId: "p-normal-star",
        quantity: 2,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: normalQuote,
      },
    });
    assert.equal(replayExec.status, 200);
    assert.equal(replayExec.body.idempotentReplay, true);
    assert.equal((replayExec.body.entry as { id: string }).id, firstEntryId);
    assert.equal(executeOrderCalls, 1, "idempotent replay must not re-enter executeOrder");
    const portfolioAfterReplay = await ledgerRepo.getPortfolio(TEST_USER.id, {
      autoCreate: false,
    });
    assert.equal(portfolioAfterReplay?.cashBalance, cashAfterFirst);
    assert.equal(portfolioAfterReplay?.entries.length, 1);

    const mismatchIdem = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs: nowMs + 2_000,
      body: {
        idempotencyKey: "idem-same-key-001",
        side: "BUY",
        playerId: "p-normal-star",
        quantity: 3, // different quantity on same key!
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: normalQuote,
      },
    });
    assert.equal(mismatchIdem.status, 409);
    assert.equal(mismatchIdem.body.code, "CONFLICT");

    // (5) Checklist ③: INSUFFICIENT_FUNDS & INSUFFICIENT_HOLDINGS via handleOrdersPost -> 422 & immutable balance/ledger
    const insufficientFunds = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs: nowMs + 3_000,
      body: {
        idempotencyKey: "qa5-insuff-funds",
        side: "BUY",
        playerId: "p-normal-star",
        quantity: 50,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: normalQuote,
      },
    });
    assert.equal(insufficientFunds.status, 422);
    assert.equal(insufficientFunds.body.code, "INSUFFICIENT_FUNDS");

    const insufficientHoldings = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: spyRepo,
      priceVerifier,
      nowMs: nowMs + 4_000,
      body: {
        idempotencyKey: "qa5-insuff-holdings",
        side: "SELL",
        playerId: "p-normal-star",
        quantity: 10,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: normalQuote,
      },
    });
    assert.equal(insufficientHoldings.status, 422);
    assert.equal(insufficientHoldings.body.code, "INSUFFICIENT_HOLDINGS");

    const finalPortfolio = await ledgerRepo.getPortfolio(TEST_USER.id, {
      autoCreate: false,
    });
    assert.equal(finalPortfolio?.cashBalance, cashAfterFirst);
    assert.equal(finalPortfolio?.holdings["p-normal-star"]?.quantity, 2);
    assert.equal(finalPortfolio?.entries.length, 1);
  } finally {
    cleanup();
  }
});

test("6. OrderPriceVerifier in real-API mode checks today cache & pinned fixtures authoritatively and blocks UPCOMING/demo arbitrage", async () => {
  cleanup();
  try {
    const ledgerRepo = new FileLedgerRepository({
      ledgerFilePath: TEST_LEDGER_PATH,
    });
    const fixtureCache = new MemoryFixtureCacheRepository();
    const nowMs = Date.parse("2026-12-12T12:00:00Z");
    const pSon = makeStaticPlayer({
      id: "p-son",
      name: "손흥민",
      englishName: "Heung-Min Son",
      nationalTeam: "대한민국",
      matchId: "m-tot-ars",
      teamId: "tot",
      teamName: "토트넘",
      teamShort: "TOT",
      position: "LW",
      basePrice: 18_000,
      currentPrice: 19_400,
    });
    const pLee = makeStaticPlayer({
      id: "p-lee",
      name: "이강인",
      englishName: "Kang-In Lee",
      nationalTeam: "대한민국",
      matchId: "m-psg-bar",
      teamId: "psg",
      teamName: "파리 생제르맹",
      teamShort: "PSG",
      position: "RAM",
      basePrice: 12_000,
      currentPrice: 12_000,
    });
    const pHavertz = makeStaticPlayer({
      id: "p-ars-havertz",
      name: "카이 하베르츠",
      englishName: "Kai Havertz",
      nationalTeam: "독일",
      matchId: "m-new-ars",
      teamId: "ars",
      teamName: "Arsenal",
      teamShort: "ARS",
      position: "ST",
      basePrice: 16_000,
      currentPrice: 17_200,
    });
    const pSaka = makeStaticPlayer({
      id: "p-saka",
      name: "부카요 사카",
      englishName: "Bukayo Saka",
      nationalTeam: "잉글랜드",
      matchId: "m-tot-ars",
      teamId: "ars",
      teamName: "Arsenal",
      teamShort: "ARS",
      position: "RW",
      basePrice: 17_000,
      currentPrice: 18_200,
    });

    const psgBarFt = makeMatch({
      id: "m-psg-bar",
      status: "FT",
      rawStatus: "FINISHED",
      minute: 90,
      homeTeam: { id: "psg", name: "PSG", shortName: "PSG", color: "#004170", score: 2 },
      awayTeam: { id: "bar", name: "Barcelona", shortName: "BAR", color: "#A50044", score: 1 },
    });
    const totArsDemo = makeMatch({
      id: "m-tot-ars",
      status: "LIVE",
      minute: 58,
      homeTeam: { id: "tot", name: "Tottenham", shortName: "TOT", color: "#132257", score: 2 },
      awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 1 },
    });
    const pinnedNewArs = makeMatch({
      id: "m-new-ars",
      status: "LIVE",
      minute: 71,
      homeTeam: {
        id: "new",
        name: "Newcastle",
        shortName: "NEW",
        color: "#241F20",
        score: 1,
        lineup: [{ id: "p-new-osula", name: "Osula", position: "ST", shirtNumber: 18 }],
      },
      awayTeam: {
        id: "ars",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        score: 2,
        lineup: [{ id: "p-ars-havertz", name: "Havertz", position: "ST", shirtNumber: 29 }],
      },
      events: [
        {
          id: "ev-na-g1",
          minute: 19,
          type: "GOAL",
          playerId: "p-ars-havertz",
          playerName: "Havertz",
          source: "REAL",
        },
      ],
    });

    // Today's real API-Football cache: Tottenham has a real LIVE match with a fresh GOAL (triggers 30s CB)
    const realTotLive = makeMatch({
      id: "af-777001",
      leagueId: "pl-2021",
      status: "LIVE",
      minute: 61,
      homeTeam: {
        id: "tot",
        name: "Tottenham",
        shortName: "TOT",
        color: "#132257",
        score: 1,
        lineup: [{ id: "99107", name: "Heung-Min Son", position: "LW", shirtNumber: 7 }],
      },
      awayTeam: {
        id: "che",
        name: "Chelsea",
        shortName: "CHE",
        color: "#034694",
        score: 0,
        lineup: [],
      },
      events: [
        {
          id: "ev-real-son-goal",
          minute: 60,
          type: "GOAL",
          playerId: "99107",
          playerName: "Heung-Min Son",
          source: "REAL",
          detectedAt: nowMs - 5_000,
        },
      ],
    });
    await fixtureCache.setMatchesByDate({
      date: "2026-12-12",
      matches: [realTotLive],
      status: "LIVE",
      fetchedAtMs: nowMs - 2_000,
      ttlMs: 35_000,
    });

    const priceVerifier = createOrderPriceVerifier({
      fixtureCache,
      staticPlayers: [pSon, pLee, pHavertz, pSaka],
      staticMatches: [psgBarFt, totArsDemo, pinnedNewArs],
      resolveKstTodayStr: () => "2026-12-12",
    });

    // 6-a) Omitting matchContext + claiming UPCOMING for p-son MUST resolve real cached af-777001 and fail (CB/price), never execute at basePrice
    const bypassRealSon = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa6-son-cb-bypass",
        side: "BUY",
        playerId: "p-son",
        quantity: 2,
        matchStatus: "UPCOMING",
        basePrice: 18_000,
        currentPrice: 18_000,
      },
    });
    assert.ok(
      bypassRealSon.status === 409 || bypassRealSon.status === 422,
      `Expected p-son bypass to be blocked, got ${bypassRealSon.status}`
    );

    // 6-b) In real API-Football mode, fake demo fixture m-new-ars is NOT injected on today's feed:
    // p-ars-havertz trades at authoritative UPCOMING basePrice when Arsenal has no real match today,
    // and spoofing matchContext: m-new-ars at inflated demo LIVE price is rejected (409).
    const validRealModeHavertz = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa6-havertz-real-unmatched",
        side: "BUY",
        playerId: "p-ars-havertz",
        quantity: 1,
        matchStatus: "UPCOMING",
        basePrice: 16_000,
        currentPrice: 16_000,
      },
    });
    assert.equal(validRealModeHavertz.status, 200);
    assert.equal(validRealModeHavertz.body.executedPrice, 16_000);

    const spoofPinnedDemoHavertz = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa6-havertz-demo-spoof-sell",
        side: "SELL",
        playerId: "p-ars-havertz",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 16_000,
        currentPrice: 17_200,
        matchContext: {
          matchId: "m-new-ars",
          competition: "프리미어리그",
          homeTeam: "NEW",
          awayTeam: "ARS",
          homeScore: 1,
          awayScore: 2,
          status: "LIVE",
          kickoffTime: "02:30",
          minute: 71,
        },
      },
    });
    assert.equal(spoofPinnedDemoHavertz.status, 409);
    assert.equal(spoofPinnedDemoHavertz.body.code, "PRICE_MISMATCH");

    // 6-c) PSG has NO match in today's real API feed -> p-lee (stale demo FT m-psg-bar) executes cleanly at authoritative basePrice 12,000P
    const validRealModeLee = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa6-lee-real-unmatched",
        side: "BUY",
        playerId: "p-lee",
        quantity: 1,
        matchStatus: "UPCOMING",
        basePrice: 12_000,
        currentPrice: 12_000,
      },
    });
    assert.equal(validRealModeLee.status, 200);
    assert.equal(validRealModeLee.body.executedPrice, 12_000);

    // 6-d) p-saka is NOT in m-new-ars confirmed lineup & Arsenal has no real match today -> executes at basePrice,
    // and spoofing unpinned demo m-tot-ars or pinned m-new-ars at inflated price is rejected!
    const validRealModeSaka = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa6-saka-unmatched-buy",
        side: "BUY",
        playerId: "p-saka",
        quantity: 1,
        matchStatus: "UPCOMING",
        basePrice: 17_000,
        currentPrice: 17_000,
      },
    });
    assert.equal(validRealModeSaka.status, 200);
    assert.equal(validRealModeSaka.body.executedPrice, 17_000);

    const spoofDemoSellSaka = await handleOrdersPost({
      auth: { authConfigured: true, sessionUser: TEST_USER },
      repo: ledgerRepo,
      priceVerifier,
      nowMs,
      body: {
        idempotencyKey: "qa6-saka-demo-arb-sell",
        side: "SELL",
        playerId: "p-saka",
        quantity: 1,
        matchStatus: "LIVE",
        basePrice: 17_000,
        currentPrice: 18_200,
        matchContext: {
          matchId: "m-tot-ars",
          competition: "프리미어리그",
          homeTeam: "TOT",
          awayTeam: "ARS",
          homeScore: 2,
          awayScore: 1,
          status: "LIVE",
          kickoffTime: "22:00",
          minute: 58,
        },
      },
    });
    assert.equal(spoofDemoSellSaka.status, 409);
    assert.equal(spoofDemoSellSaka.body.code, "PRICE_MISMATCH");
  } finally {
    cleanup();
  }
});
