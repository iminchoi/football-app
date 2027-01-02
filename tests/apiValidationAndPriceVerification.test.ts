import test, { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeDetailedPosition, type Match, type Player } from "../src/types/index.ts";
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
  type OrderPriceVerifierDeps,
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
  kstDateKey,
  MemoryFixtureCacheRepository,
} from "../src/lib/repositories/fixtureCacheRepository.ts";
import {
  attachPricingRates,
  MemoryFixturePricingInputsRepository,
} from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { asProviderMatch } from "./support/matchPricingFixture.ts";
import { createMatchMarket } from "../src/lib/matchMarket.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import {
  ApiFootballProvider,
  normalizeApiFootballFixture,
  recordApiFootballRemainingQuota,
  type ApiFootballRawEvent,
  type ApiFootballRawFixtureItem,
  type ApiFootballRawLineup,
} from "../src/lib/providers/ApiFootballProvider.ts";
import {
  buildListingCandidate,
  computeListingBasePrice,
} from "../src/lib/playerListing.ts";
import { INITIAL_MATCHES, INITIAL_PLAYERS } from "../src/data/dummyData.ts";
import { buildTeamLineupForMatch } from "../src/lib/lineupBuilder.ts";
import { derivePlayerMarketData, roundToTen } from "../src/lib/priceEngine.ts";

/** Price of a real match that is read now. */
function marketPriceOf(match: Match, playerId: string, basePrice: number): number {
  const market = createMatchMarket(match, { nowMs: match.detailFetchedAtMs ?? 0 });
  assert.ok(market);
  return market.quote({ id: playerId, name: playerId, position: "CM" }, basePrice).currentPrice;
}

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

test("3. OrderPriceVerifier blocks client nowMs bypass, cross-match FT spoofing, Branch B arbitrage, and supports pitch-* & dual-eligibility players", async () => {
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
    const oldDateAfMatch: Match = asProviderMatch(makeMatch({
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
    }));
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
      pricingInputs: new MemoryFixturePricingInputsRepository(),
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

    // 3-b) Branch B arbitrage attack: buying Haaland at 0.851x or selling at 1.149x MUST be rejected (409 PRICE_MISMATCH)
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
    const sonGoalImpact = 8.5;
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
    const expectedSalibaLive = marketPriceOf(oldDateAfMatch, "af-p-8801", expectedSalibaBase);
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
    const startersFrom = (firstId: number, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        player: { id: firstId + index, name: `Player ${firstId + index}`, pos: "M", grid: null },
      }));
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
            ...startersFrom(1500, 10),
          ],
          substitutes: [],
        },
        {
          team: { id: 49, name: "Chelsea" },
          formation: "4-2-3-1",
          startXI: startersFrom(1600, 11),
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
      pricingInputs: new MemoryFixturePricingInputsRepository(),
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
    const expectedSakaPrice = marketPriceOf(detail1.match, "af-p-1460", sakaBase);
    assert.ok(expectedSakaPrice > sakaBase);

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

test("5. POST /api/orders enforces idempotencyKey, blocks playerName spoofing, pre-blocks FT/30s/price limits before tx, and preserves ledger on 422", async () => {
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
        { id: "ev-floor-3", minute: 65, type: "RED_CARD", playerId: "p-floor-star", playerName: "Floor Star", source: "REAL" },
        { id: "ev-floor-4", minute: 74, type: "RED_CARD", playerId: "p-floor-star", playerName: "Floor Star", source: "REAL" },
      ],
    });

    const liveAfSakaMatch = asProviderMatch(makeMatch({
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
    }));
    await fixtureCache.updateFixtureDetail({
      fixtureId: 777001,
      update: () => liveAfSakaMatch,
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
        currentPrice: 13_000,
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
        currentPrice: 7_000,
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
      pricingInputs: new MemoryFixturePricingInputsRepository(),
      fixtureCache,
      staticPlayers,
      staticMatches: [psgBarFtMatch, cappedLiveMatch],
      resolveKstTodayStr: () => "2026-12-12",
    });

    // Spy wrapper around ledgerRepo to confirm pre-tx gate blocks FT/30s/price limits BEFORE executeOrder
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

    // (3) Major 1: price limits upper/lower limits & 30s circuit breaker blocked BEFORE repo.executeOrder!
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
        currentPrice: 13_000,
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
        currentPrice: 7_000,
      },
    });
    assert.equal(lowerFloorSell.status, 422);
    assert.equal(lowerFloorSell.body.code, "ORDER_GATE_REJECTED");
    assert.equal(
      executeOrderCalls,
      0,
      "FT, spoof, and price limits rejections must short-circuit BEFORE repo.executeOrder / FOR UPDATE"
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
      pricingInputs: new MemoryFixturePricingInputsRepository(),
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

describe("orders during a real match", () => {
  const SECOND = 1_000;
  const MINUTE = 60 * SECOND;
  /** 05:00 in Korea on 2026-12-27. */
  const KICKOFF = Date.UTC(2026, 11, 26, 20, 0);
  const FIXTURE_ID = 7001;
  const MATCH_ID = `af-${FIXTURE_ID}`;
  const HOME = { id: 42, name: "Arsenal" };
  const AWAY = { id: 40, name: "Liverpool" };
  const HOME_PLAYER = "af-p-1005";
  const AWAY_PLAYER = "af-p-2005";
  const STAR = makeStaticPlayer({
    id: "p-star",
    name: "스타",
    englishName: "Star Player",
    nationalTeam: "잉글랜드",
    matchId: "m-demo",
    teamId: "ars",
    teamName: "Arsenal",
    teamShort: "ARS",
    position: "CM",
  });
  const STAR_ID = 1006;
  const DEMO_MATCH = makeMatch({
    id: "m-demo",
    homeTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 1 },
    events: [
      { id: "ev-demo", minute: 20, type: "GOAL", playerId: STAR.id, playerName: "Star Player", source: "REAL" },
    ],
  });
  const STALE = {
    status: 503,
    code: "QUOTE_STALE",
    message: "실시간 시세를 갱신하고 있습니다. 잠시 후 다시 시도해주세요.",
  };
  const UNSETTLED = {
    status: 422,
    code: "SCORE_UNSETTLED",
    message: "득점을 확인하고 있습니다. 잠시 후 다시 시도해주세요.",
  };
  const GATE = { status: 422, code: "ORDER_GATE_REJECTED" };

  const LINEUP_UNCONFIRMED = {
    status: 422,
    code: "LINEUP_UNCONFIRMED",
    message: "선발 명단을 확인하고 있습니다. 잠시 후 다시 시도해주세요.",
  };

  const event = (elapsed: number, playerId: number, type = "Goal"): ApiFootballRawEvent => ({
    time: { elapsed, extra: null },
    team: playerId > 2000 ? AWAY : HOME,
    player: { id: playerId, name: playerId === STAR_ID ? "Star Player" : `Player ${playerId}` },
    assist: { id: null, name: null },
    type,
    detail: type === "Goal" ? "Normal Goal" : "Yellow Card",
  });
  const lineup = (team: typeof HOME, ids: number[]): ApiFootballRawLineup => ({
    team,
    formation: "4-3-3",
    startXI: ids.map((id, index) => ({
      player: {
        id,
        name: id === STAR_ID ? "Star Player" : `Player ${id}`,
        number: index + 1,
        pos: index === 0 ? "G" : "M",
        grid: null,
      },
    })),
    substitutes: [],
  });
  const idsFrom = (first: number) => Array.from({ length: 11 }, (_, index) => first + index);
  const LINEUPS = [lineup(HOME, idsFrom(1001)), lineup(AWAY, idsFrom(2001))];
  /** Booked players trade below their base price without a halt. */
  const BOOKINGS = [event(20, STAR_ID, "Card"), event(21, 1005, "Card"), event(22, 2005, "Card")];
  const fixture = (
    short: string,
    elapsed: number,
    goals: ApiFootballRawEvent[] = [],
    changes: { score?: [number, number]; lineups?: ApiFootballRawLineup[]; kickoffMs?: number } = {}
  ): ApiFootballRawFixtureItem => {
    const [home, away] = changes.score ?? [
      goals.filter(({ team }) => team?.id === HOME.id).length,
      goals.filter(({ team }) => team?.id === AWAY.id).length,
    ];
    return {
      fixture: {
        id: FIXTURE_ID,
        date: new Date(changes.kickoffMs ?? KICKOFF).toISOString(),
        status: { short, elapsed, extra: null },
      },
      league: { id: 39, name: "Premier League", country: "England" },
      teams: { home: HOME, away: AWAY },
      goals: { home, away },
      score: { fulltime: short === "FT" ? { home, away } : { home: null, away: null } },
      lineups: changes.lineups ?? LINEUPS,
      events: elapsed > 0 ? [...BOOKINGS, ...goals] : [],
    };
  };

  class SwitchableRepository extends MemoryFixtureCacheRepository {
    isFailing = false;
    override async updateFixtureDetail(
      input: Parameters<MemoryFixtureCacheRepository["updateFixtureDetail"]>[0]
    ) {
      return this.isFailing ? null : super.updateFixtureDetail(input);
    }
  }

  class SwitchableRates extends MemoryFixturePricingInputsRepository {
    isFailing = false;
    override async listByFixtureIds(ids: readonly number[], version: string) {
      if (this.isFailing) throw new Error("no database");
      return super.listByFixtureIds(ids, version);
    }
  }

  /** One server with its storage and ledger, and an API-Football that shows `items`. */
  function createWorld(hasKey = true, changes: Partial<OrderPriceVerifierDeps> = {}) {
    const repo = new SwitchableRepository();
    const pricingInputs = new SwitchableRates();
    const ledger = new FileLedgerRepository({ ledgerFilePath: TEST_LEDGER_PATH });
    const world = {
      repo,
      pricingInputs,
      nowMs: KICKOFF + 40 * MINUTE,
      items: [fixture("1H", 40)],
      failure: null as (() => Response) | null,
      remainingCalls: null as string | null,
      requests: 0,
      provider: () =>
        new ApiFootballProvider({
          apiKey: hasKey ? "valid-api_key-1234567890" : "",
          cacheRepo: repo,
          nowFn: () => world.nowMs,
          fetchImpl: async (input) => {
            const { searchParams } = new URL(String(input));
            const wanted = (searchParams.get("ids") ?? searchParams.get("id"))?.split("-").map(Number);
            world.requests += 1;
            if (world.failure) return world.failure();
            const date = searchParams.get("date");
            const response = date
              ? world.items
                  .filter(({ fixture: info }) => kstDateKey(Date.parse(info?.date ?? "")) === date)
                  .map((item) => ({ ...item, lineups: undefined, events: undefined }))
              : world.items.filter(({ fixture: info }) => wanted?.includes(info?.id ?? 0));
            return new Response(JSON.stringify({ errors: [], response }), {
              headers: world.remainingCalls
                ? { "x-ratelimit-requests-remaining": world.remainingCalls }
                : {},
            });
          },
        }),
      /** Store the matches of `date` as views of the list and then of each match do. */
      store: async (date = kstDateKey(world.nowMs)) => {
        const { matches } = await world.provider().fetchMatchesForDate(date);
        for (const { id } of matches) {
          await world.provider().fetchFixtureDetail(Number(id.replace("af-", "")));
        }
        world.requests = 0;
      },
      /** Store a list of `date` whose matches carry neither lineups nor events. */
      storeBareList: (date: string) =>
        repo.setMatchesByDate({
          date,
          matches: world.items.map((item) =>
            normalizeApiFootballFixture({ ...item, lineups: [], events: [] })
          ),
          status: "LIVE",
          fetchedAtMs: world.nowMs,
          ttlMs: MINUTE,
        }),
      entries: async () =>
        (await ledger.getPortfolio(TEST_USER.id, { autoCreate: false }))?.entries.length ?? 0,
    };
    const priceVerifier = createOrderPriceVerifier({
      pricingInputs,
      fixtureCache: repo,
      staticPlayers: [STAR],
      staticMatches: [DEMO_MATCH],
      resolveKstTodayStr: () => kstDateKey(world.nowMs),
      refreshFixture: (fixtureId, maxAgeMs) =>
        world.provider().fetchFreshFixtureDetail(fixtureId, maxAgeMs),
      hasRealFeed: hasKey,
      ...changes,
    });
    const bodyFor = (playerId: string, matchId = MATCH_ID) => ({
      playerId,
      matchStatus: "LIVE",
      basePrice: basePriceOf(playerId),
      currentPrice: basePriceOf(playerId),
      ...(matchId
        ? { matchContext: { matchId, status: "LIVE", homeScore: 0, awayScore: 0 } }
        : {}),
    });
    let orders = 0;
    const post = (body: object) =>
      handleOrdersPost({
        auth: { authConfigured: true, sessionUser: TEST_USER },
        repo: ledger,
        priceVerifier,
        nowMs: world.nowMs,
        body: { idempotencyKey: `real-match-${(orders += 1)}`, side: "BUY", quantity: 1, ...body },
      });
    /** Order at the base price and, when the server names another price, once more at that one. */
    const order = async (
      playerId: string,
      { matchId = MATCH_ID, ...changes }: { matchId?: string; side?: string; lastMajorEventAt?: number } = {}
    ) => {
      const body = { ...bodyFor(playerId, matchId), ...changes };
      const first = await post(body);
      return first.body.code === "PRICE_MISMATCH"
        ? post({ ...body, currentPrice: first.body.executedPrice })
        : first;
    };
    const orderAtBasePrice = (playerId: string) => post(bodyFor(playerId));
    const portfolio = () => ledger.getPortfolio(TEST_USER.id, { autoCreate: false });
    return Object.assign(world, { post, order, orderAtBasePrice, portfolio });
  }
  type World = ReturnType<typeof createWorld>;
  type OrderResult = Awaited<ReturnType<World["order"]>>;

  function basePriceOf(playerId: string): number {
    if (playerId === STAR.id) return STAR.basePrice ?? 0;
    const match = normalizeApiFootballFixture(fixture("NS", 0));
    const entry = [match.homeTeam, match.awayTeam]
      .flatMap((team) => team.lineup ?? [])
      .find(({ id }) => id === playerId);
    assert.ok(entry, playerId);
    const position = normalizeDetailedPosition(String(entry.position));
    return computeListingBasePrice(buildListingCandidate({ match, entry, playerId, position }).facts);
  }
  const assertAnswer = (
    result: OrderResult,
    expected: { status: number; code: string; message?: string },
    label = ""
  ) => {
    const { status, body } = result;
    const details = `${label} ${JSON.stringify(body)}`;
    assert.deepEqual([status, body.code], [expected.status, expected.code], details);
    if (expected.message) assert.equal(body.message, expected.message, details);
  };
  const assertLiveFill = (result: OrderResult, playerId: string) => {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.priceSource, "fixture_cache_deterministic", playerId);
  };
  /** The order is filled at the live price of a booked player. */
  const assertLivePrice = (result: OrderResult, playerId: string) => {
    assertLiveFill(result, playerId);
    assert.ok(Number(result.body.executedPrice) < basePriceOf(playerId), playerId);
  };
  const assertBasePrice = (result: OrderResult, playerId: string) => {
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.priceSource, "pre_match_pinned", playerId);
    assert.equal(result.body.executedPrice, basePriceOf(playerId), playerId);
  };
  const ALL_PLAYERS = [HOME_PLAYER, AWAY_PLAYER, STAR.id];

  beforeEach(() => {
    cleanup();
    mock.method(console, "error", () => {});
  });
  afterEach(() => {
    mock.restoreAll();
    cleanup();
  });

  for (const playerId of ALL_PLAYERS) {
    it(`uses data up to 20 seconds old and loads older data for ${playerId}`, async () => {
      const world = createWorld();
      await world.store();
      world.nowMs += 20 * SECOND;
      assertLivePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 0);
      world.nowMs += 1;
      assertLivePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 1);
    });
  }

  it("loads fresh data from exactly 60 seconds before kickoff", async () => {
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      world.items = [fixture("NS", 0)];
      world.nowMs = KICKOFF - 5 * MINUTE;
      await world.store();
      world.nowMs = KICKOFF - 60 * SECOND - 1;
      assertBasePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 0);
      world.nowMs += 1;
      assertBasePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 1);
    }
  });

  it("loads fresh data for a live match whose stored kickoff is still to come", async () => {
    const world = createWorld();
    world.items = [fixture("1H", 30, [], { kickoffMs: KICKOFF + 3 * 60 * MINUTE })];
    await world.store();
    world.nowMs += MINUTE;
    for (const playerId of ALL_PLAYERS) assertLivePrice(await world.order(playerId), playerId);
    assert.equal(world.requests, 1);
  });

  it("prices a match that is stored as upcoming as live once it has started", async () => {
    for (const playerId of ALL_PLAYERS) {
      for (const matchId of [MATCH_ID, ""]) {
        cleanup();
        const world = createWorld();
        world.items = [fixture("NS", 0)];
        world.nowMs = KICKOFF - 5 * MINUTE;
        await world.store();
        world.nowMs = KICKOFF + 30 * MINUTE;
        world.items = [fixture("1H", 30)];
        assertLivePrice(await world.order(playerId, { matchId }), playerId);
        assert.equal(world.requests, 1);
      }
    }
  });

  it("follows a match that started before midnight, also when it is stored as upcoming", async () => {
    const kickoffMs = Date.UTC(2026, 11, 26, 14, 30);
    for (const hasTodayList of [true, false]) {
      cleanup();
      const world = createWorld();
      world.items = [fixture("NS", 0, [], { kickoffMs })];
      world.nowMs = kickoffMs - 5 * MINUTE;
      await world.store();
      world.nowMs = kickoffMs + 40 * MINUTE;
      assert.equal(kstDateKey(world.nowMs), "2026-12-27");
      if (hasTodayList) await world.store();
      world.items = [fixture("1H", 40, [], { kickoffMs })];
      assertLivePrice(await world.order(STAR.id, { matchId: "" }), STAR.id);
      assert.equal(world.requests, 1);
    }
  });

  it("rejects an order when the match has ended", async () => {
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      await world.store();
      world.nowMs = KICKOFF + 115 * MINUTE;
      world.items = [fixture("FT", 90)];
      assertAnswer(await world.order(playerId), GATE);
      assert.equal(world.requests, 1);

      world.nowMs += 10 * MINUTE;
      recordApiFootballRemainingQuota("0", world.nowMs);
      assertAnswer(await world.order(playerId), GATE);
      assert.equal(world.requests, 1, "a finished match needs no fresh data");
      assert.equal(await world.entries(), 0);
    }

    cleanup();
    const world = createWorld();
    world.nowMs = KICKOFF + 115 * MINUTE;
    world.items = [fixture("FT", 90)];
    await world.provider().fetchMatchesForDate("2026-12-27", { enrichTopDetailsCount: 0 });
    world.requests = 0;
    assertAnswer(await world.order(STAR.id), GATE);
    assert.equal(world.requests, 0, "also when only the list knows the match");
  });

  it("rejects an order without fresh data and writes nothing to the ledger", async () => {
    const failures: [string, (world: World) => void][] = [
      ["timeout", (world) => {
        world.failure = () => {
          throw new DOMException("aborted", "AbortError");
        };
      }],
      ["429", (world) => {
        world.failure = () => new Response("", { status: 429 });
      }],
      ["500", (world) => {
        world.failure = () => new Response("", { status: 500 });
      }],
      ["unknown fixture", (world) => {
        world.items = [];
      }],
      ["storage", (world) => {
        world.repo.isFailing = true;
      }],
      ["few calls left", (world) => recordApiFootballRemainingQuota("499", world.nowMs)],
      ["few calls left with data that is 10 seconds old", (world) => {
        world.nowMs = KICKOFF + 40 * MINUTE + 10 * SECOND;
        recordApiFootballRemainingQuota("499", world.nowMs);
      }],
    ];
    for (const [label, fail] of failures) {
      for (const playerId of ALL_PLAYERS) {
        cleanup();
        const world = createWorld();
        await world.store();
        assertLivePrice(await world.order(playerId), playerId);
        world.nowMs += MINUTE;
        fail(world);
        for (const side of ["BUY", "SELL"]) {
          assertAnswer(await world.order(playerId, { side }), STALE, `${label} ${playerId}`);
        }
        assert.equal(await world.entries(), 1, label);
      }
    }
  });

  it("fills an order with the answer to the last call it may send", async () => {
    for (const isStored of [true, false]) {
      for (const playerId of ALL_PLAYERS) {
        cleanup();
        const world = createWorld();
        if (isStored) await world.store();
        else await world.storeBareList("2026-12-27");
        world.nowMs += MINUTE;
        world.items = [fixture("1H", 41)];
        recordApiFootballRemainingQuota("500", world.nowMs);
        world.remainingCalls = "499";
        const answer = await world.orderAtBasePrice(playerId);
        assertAnswer(answer, { status: 409, code: "PRICE_MISMATCH" }, playerId);
        assert.equal(world.requests, 1);
      }
    }
  });

  it("rejects an order while the match is interrupted", async () => {
    for (const short of ["INT", "SUSP", "ABD"]) {
      for (const isFirstAnswer of [true, false]) {
        for (const playerId of ALL_PLAYERS) {
          cleanup();
          const world = createWorld();
          if (!isFirstAnswer) await world.store();
          world.nowMs += MINUTE;
          world.items = [fixture(short, 41)];
          await world.store();
          const stored = (await world.repo.getStaleFixtureDetail(FIXTURE_ID))?.match;
          assert.ok(stored?.pricingFacts, short);
          assertAnswer(await world.order(playerId), STALE, `${short} ${playerId}`);
          assert.equal(await world.entries(), 0);
        }
      }
    }
  });

  it("asks nothing for an order after regular time, although the match goes on", async () => {
    const world = createWorld();
    world.items = [fixture("ET", 95)];
    await world.store();
    world.nowMs += 10 * MINUTE;
    for (const playerId of ALL_PLAYERS) assertAnswer(await world.order(playerId), GATE, playerId);
    assert.equal(world.requests, 0);
  });

  it("trades a postponed match at the base price after its old kickoff", async () => {
    const world = createWorld();
    world.items = [fixture("PST", 0)];
    await world.store();
    for (const playerId of ALL_PLAYERS) assertBasePrice(await world.order(playerId), playerId);
  });

  it("rejects orders for both teams while the score waits for its goal, and for 30 seconds after", async () => {
    const world = createWorld();
    await world.store();
    world.nowMs += MINUTE;
    world.items = [fixture("1H", 41, [], { score: [1, 0] })];
    for (const playerId of ALL_PLAYERS) assertAnswer(await world.order(playerId), UNSETTLED, playerId);
    assert.equal(world.requests, 1);

    world.nowMs += 40 * SECOND;
    world.items = [fixture("1H", 42, [event(41, 1009)])];
    const endedAtMs = world.nowMs;
    for (const waitedMs of [0, 29_999]) {
      world.nowMs = endedAtMs + waitedMs;
      for (const playerId of ALL_PLAYERS) {
        for (const lastMajorEventAt of [undefined, 1, endedAtMs - MINUTE, world.nowMs + MINUTE]) {
          assertAnswer(await world.order(playerId, { lastMajorEventAt }), GATE, playerId);
        }
      }
    }
    assert.equal(await world.entries(), 0);
    world.nowMs = endedAtMs + 30 * SECOND;
    for (const playerId of ALL_PLAYERS) assertLivePrice(await world.order(playerId), playerId);
  });

  it("halts orders when a cancelled goal leaves the settled score", async () => {
    const world = createWorld();
    world.items = [fixture("1H", 40, [event(39, 1009)])];
    await world.store();
    world.nowMs += 2 * MINUTE;
    world.items = [fixture("1H", 42)];
    for (const playerId of ALL_PLAYERS) assertAnswer(await world.order(playerId), GATE, playerId);
    world.nowMs += 30 * SECOND;
    for (const playerId of ALL_PLAYERS) assertLivePrice(await world.order(playerId), playerId);
  });

  /** The price that screens get from the stored match and rates. */
  const shownPrice = async (world: World, playerId: string): Promise<number> => {
    const stored = (await world.repo.getStaleFixtureDetail(FIXTURE_ID))?.match;
    assert.ok(stored);
    const [match] = await attachPricingRates([stored], world.pricingInputs);
    const market = createMatchMarket(match, { nowMs: world.nowMs });
    assert.ok(market);
    const player = playerId === STAR.id ? STAR : makeStaticPlayer({ id: playerId, name: playerId });
    return market.quote(player, basePriceOf(playerId)).currentPrice;
  };
  const storeRates = (world: World, goalRate: number) =>
    world.pricingInputs.insertIfAbsent({
      fixtureId: FIXTURE_ID,
      apiLeagueId: 39,
      season: 2026,
      homeMatches: 10,
      awayMatches: 10,
      rates: {
        version: MATCH_PRICING_CONFIG.version,
        teamGoals: { home: 2.4, away: 0.8 },
        players: { "af-p-1005": { goalRate, assistRate: 0.2 } },
      },
      computedAtMs: 0,
    });

  it("fills orders at the price that screens show, with the stored rates", async () => {
    const world = createWorld();
    await storeRates(world, 0.6);
    await world.store();
    world.nowMs += 4 * MINUTE;
    world.items = [fixture("1H", 44, [event(43, 1009)])];
    await world.order(HOME_PLAYER);
    world.nowMs += 60 * SECOND;
    world.items = [fixture("1H", 45, [event(43, 1009)])];
    const prices = new Set<number>();
    for (const playerId of ALL_PLAYERS) {
      const { status, body } = await world.order(playerId);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.executedPrice, await shownPrice(world, playerId), playerId);
      prices.add(Number(body.executedPrice) / basePriceOf(playerId));
    }
    assert.equal(prices.size, ALL_PLAYERS.length);

    const neutral = createWorld();
    neutral.nowMs = world.nowMs;
    neutral.items = world.items;
    await neutral.store();
    await neutral.order(HOME_PLAYER);
    assert.notEqual(await shownPrice(neutral, HOME_PLAYER), await shownPrice(world, HOME_PLAYER));
  });

  it("prices the first minute near the base price, not like the 45th", async () => {
    const world = createWorld();
    world.nowMs = KICKOFF + MINUTE;
    world.items = [{ ...fixture("1H", 0), events: [] }];
    await world.store();
    for (const playerId of ALL_PLAYERS) {
      const { status, body } = await world.order(playerId);
      assert.equal(status, 200, JSON.stringify(body));
      const change = Number(body.executedPrice) / basePriceOf(playerId) - 1;
      assert.ok(Math.abs(change) < 0.005, `${playerId} ${change}`);
    }
  });

  it("does not believe the client about a halt", async () => {
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      await world.store();
      for (const lastMajorEventAt of [world.nowMs, world.nowMs - SECOND, world.nowMs + MINUTE]) {
        assertLivePrice(await world.order(playerId, { lastMajorEventAt }), playerId);
      }
    }
  });

  it("rejects an order while the rates or the facts of the match are not known", async () => {
    const world = createWorld();
    await world.store();
    world.pricingInputs.isFailing = true;
    for (const playerId of ALL_PLAYERS) assertAnswer(await world.order(playerId), STALE, playerId);
    world.pricingInputs.isFailing = false;
    for (const playerId of ALL_PLAYERS) assertLivePrice(await world.order(playerId), playerId);

    cleanup();
    const other = createWorld();
    await other.store();
    await other.repo.updateFixtureDetail({
      fixtureId: FIXTURE_ID,
      update: (stored) => {
        assert.ok(stored);
        const match = { ...stored };
        delete match.pricingFacts;
        delete match.unsettled;
        return match;
      },
      fetchedAtMs: other.nowMs,
      ttlMs: MINUTE,
    });
    for (const playerId of ALL_PLAYERS) assertAnswer(await other.order(playerId), STALE, playerId);
    assert.equal(await other.entries(), 0);
  });

  it("rejects an order for a running match until both lineups are there", async () => {
    for (const lineups of [[], [LINEUPS[0]], [LINEUPS[0], lineup(AWAY, idsFrom(2001).slice(0, 10))]]) {
      cleanup();
      const world = createWorld();
      world.items = [fixture("1H", 40, [event(39, 1009)], { lineups })];
      await world.store();
      world.nowMs += MINUTE;
      assertAnswer(await world.order(STAR.id), LINEUP_UNCONFIRMED, `${lineups.length} lineups`);
      assert.equal(await world.entries(), 0);
      world.items = [fixture("1H", 41, [event(39, 1009)])];
      world.nowMs += 2 * MINUTE;
      const { status } = await world.order(STAR.id);
      assert.ok(status === 200 || status === 422, "halted or filled, but priced");
      world.nowMs += 30 * SECOND;
      assertLivePrice(await world.order(STAR.id), STAR.id);
    }
  });

  it("closes trading with regular time, also while the score is not settled", async () => {
    for (const short of ["ET", "BT", "P"]) {
      for (const playerId of ALL_PLAYERS) {
        cleanup();
        const world = createWorld();
        await world.store();
        world.nowMs = KICKOFF + 120 * MINUTE;
        world.items = [fixture(short, 91)];
        for (const side of ["BUY", "SELL"]) {
          assertAnswer(await world.order(playerId, { side }), GATE, `${short} ${playerId}`);
        }
        assert.equal(await world.entries(), 0);
      }
    }
  });

  it("only sells a player who has left the pitch", async () => {
    const world = createWorld();
    await world.store();
    for (const playerId of ALL_PLAYERS) assertLivePrice(await world.order(playerId), playerId);
    const substitution: ApiFootballRawEvent = {
      ...event(60, 1005, "subst"),
      assist: { id: 1012, name: "Player 1012" },
      detail: "Substitution 1",
    };
    const bench = [{ player: { id: 1012, name: "Player 1012", number: 12, pos: "M", grid: null } }];
    const items = (minute: number) => {
      const item = fixture("2H", minute, [], {
        lineups: [{ ...LINEUPS[0], substitutes: bench }, LINEUPS[1]],
      });
      return [{ ...item, events: [...BOOKINGS, substitution, { ...event(65, STAR_ID, "Card"), detail: "Red Card" }] }];
    };
    world.items = items(66);
    world.nowMs = KICKOFF + 84 * MINUTE;
    for (const playerId of ALL_PLAYERS) assertAnswer(await world.order(playerId), GATE, playerId);
    world.nowMs += MINUTE;
    world.items = items(67);

    const left = [HOME_PLAYER, STAR.id];
    for (const playerId of left) {
      const refused = await world.order(playerId);
      assertAnswer(refused, GATE, playerId);
      assert.match(String(refused.body.message), /매도만 가능/);
      const sold = await world.order(playerId, { side: "SELL" });
      assert.equal(sold.status, 200, JSON.stringify(sold.body));
      assert.equal(sold.body.executedPrice, await shownPrice(world, playerId));
    }
    assertLivePrice(await world.order(AWAY_PLAYER), AWAY_PLAYER);
    assert.deepEqual(Object.keys((await world.portfolio())?.holdings ?? {}), [AWAY_PLAYER]);
  });

  it("does not price a player from a match whose new lineup leaves them out", async () => {
    const withoutStar = [lineup(HOME, [...idsFrom(1001).filter((id) => id !== STAR_ID), 1012]), LINEUPS[1]];
    for (const lineups of [[], LINEUPS]) {
      for (const matchId of [MATCH_ID, ""]) {
        cleanup();
        const world = createWorld();
        world.nowMs = KICKOFF - 5 * MINUTE;
        world.items = [fixture("NS", 0, [], { lineups })];
        await world.store();
        world.nowMs = KICKOFF + 40 * MINUTE;
        world.items = [fixture("1H", 40, [event(39, 1009)], { lineups: withoutStar })];
        assertBasePrice(await world.order(STAR.id, { matchId }), STAR.id);
        assert.equal(world.requests, 1);
      }
    }

    cleanup();
    const world = createWorld();
    await world.store();
    world.nowMs += MINUTE;
    const changed = [lineup(HOME, idsFrom(1001).filter((id) => id !== 1005)), LINEUPS[1]];
    world.items = [fixture("1H", 41, [], { lineups: changed })];
    assertAnswer(await world.order(HOME_PLAYER), { status: 422, code: "PLAYER_NOT_FOUND" });
    assert.equal(await world.entries(), 0);
  });

  it("loads a requested match that only a list knows, or rejects the order", async () => {
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      await world.storeBareList("2026-12-27");
      world.nowMs += MINUTE;
      world.failure = () => new Response("", { status: 500 });
      assertAnswer(await world.order(playerId), STALE, playerId);
      assert.equal(await world.entries(), 0);
      world.failure = null;
      assertLivePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 2);
      // Without the match in a list, only its stored detail tells that it is running.
      world.nowMs += MINUTE;
      const items = world.items;
      world.items = [];
      await world.storeBareList("2026-12-27");
      world.items = items;
      assertLivePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 3);
    }

    cleanup();
    const demo = createWorld(false);
    assertAnswer(await demo.order(STAR.id), STALE, "not the price of the demo match");
    assert.equal(await demo.entries(), 0);
  });

  it("finds a requested match before another stored match of the same player", async () => {
    const world = createWorld();
    const kickoffMs = KICKOFF - 24 * 60 * MINUTE;
    const earlier = fixture("FT", 90, [], { kickoffMs });
    world.items = [{ ...earlier, fixture: { ...earlier.fixture, id: FIXTURE_ID - 1 } }];
    await world.store("2026-12-26");
    world.items = [fixture("1H", 40)];
    await world.storeBareList("2026-12-27");
    world.nowMs += MINUTE;
    assertLivePrice(await world.order(HOME_PLAYER), HOME_PLAYER);
  });

  it("rejects a listed player's order while the matches of today are unknown", async () => {
    const world = createWorld();
    for (const matchId of ["", "m-demo", "af-7999"]) {
      assertAnswer(await world.order(STAR.id, { matchId }), STALE, matchId);
    }
    const kickoffMs = Date.UTC(2026, 11, 26, 14, 30);
    const other = fixture("2H", 80, [], { kickoffMs, lineups: [] });
    world.items = [{ ...other, teams: { home: { id: 50, name: "Manchester City" }, away: AWAY } }];
    world.nowMs = kickoffMs + 95 * MINUTE;
    await world.store("2026-12-26");
    const answer = await world.order(STAR.id, { matchId: "" });
    assertAnswer(answer, STALE, "a running match of others says nothing about today");
    assert.equal(world.requests, 0);
    assert.equal(await world.entries(), 0);
    world.items = [];
    await world.store();
    assertBasePrice(await world.order(STAR.id, { matchId: "" }), STAR.id);
  });

  it("never loads anything for a demo match", async () => {
    const world = createWorld(false);
    for (const matchId of ["", "m-demo"]) {
      const result = await world.order(STAR.id, { matchId });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(result.body.priceSource, "static_match_deterministic");
    }
    assert.equal(world.requests, 0);
  });

  const withId = (item: ApiFootballRawFixtureItem, id: number): ApiFootballRawFixtureItem => ({
    ...item,
    fixture: { ...item.fixture, id },
  });

  it("prices a running match, whichever match the order names", async () => {
    const others = [
      fixture("NS", 0, [], { lineups: [], kickoffMs: KICKOFF + 7 * 24 * 60 * MINUTE }),
      fixture("NS", 0, [], { kickoffMs: KICKOFF + 7 * 24 * 60 * MINUTE }),
      fixture("PST", 0, [], { kickoffMs: KICKOFF - 60 * MINUTE }),
      fixture("FT", 90, [], { kickoffMs: KICKOFF - 24 * 60 * MINUTE }),
    ];
    for (const other of others) {
      cleanup();
      const world = createWorld();
      world.items = [withId(other, FIXTURE_ID - 1), fixture("1H", 40)];
      await world.store(kstDateKey(Date.parse(other.fixture?.date ?? "")));
      await world.store();
      for (const playerId of ALL_PLAYERS) {
        for (const matchId of [`af-${FIXTURE_ID - 1}`, ""]) {
          assertLivePrice(await world.order(playerId, { matchId }), playerId);
        }
      }
      world.nowMs += MINUTE;
      for (const playerId of ALL_PLAYERS) {
        const answer = await world.order(playerId, { matchId: `af-${FIXTURE_ID - 1}`, side: "SELL" });
        assertLivePrice(answer, playerId);
      }
      assert.equal(world.requests, 1, "only the live match needs fresh data");
      world.nowMs += MINUTE;
      world.failure = () => new Response("", { status: 500 });
      for (const playerId of ALL_PLAYERS) {
        assertAnswer(await world.order(playerId, { matchId: `af-${FIXTURE_ID - 1}` }), STALE, playerId);
      }
    }
  });

  it("ignores matches of yesterday that are over, and prefers a finished match of today to a later one", async () => {
    const world = createWorld();
    const yesterday = { kickoffMs: KICKOFF - 24 * 60 * MINUTE };
    world.items = [fixture("PST", 0, [], yesterday), withId(fixture("FT", 90, [], yesterday), FIXTURE_ID + 1)];
    await world.store("2026-12-26");
    await world.store();
    assertBasePrice(await world.order(STAR.id, { matchId: "" }), STAR.id);
    assert.equal(world.requests, 0);

    world.nowMs = KICKOFF + 120 * MINUTE;
    const later = withId(fixture("NS", 0, [], { kickoffMs: KICKOFF + 12 * 60 * MINUTE }), FIXTURE_ID + 2);
    world.items = [later, withId(fixture("FT", 90), FIXTURE_ID + 3)];
    await world.store();
    assertAnswer(await world.order(STAR.id, { matchId: "" }), GATE);
    assert.equal(world.requests, 0);
  });

  it("finds the match that has started among several that may be running", async () => {
    for (const playerId of ALL_PLAYERS) {
      for (const matchId of [`af-${FIXTURE_ID - 1}`, MATCH_ID, ""]) {
        cleanup();
        const world = createWorld();
        const postponed = withId(fixture("PST", 0, [], { kickoffMs: KICKOFF - 60 * MINUTE }), FIXTURE_ID - 1);
        world.nowMs = KICKOFF - 5 * MINUTE;
        world.items = [postponed, fixture("NS", 0)];
        await world.store();
        world.nowMs = KICKOFF + 30 * MINUTE;
        world.items = [postponed, fixture("1H", 30)];
        assertLivePrice(await world.order(playerId, { matchId }), playerId);
        world.items = [postponed, fixture("SUSP", 31)];
        world.nowMs += MINUTE;
        assertAnswer(await world.order(playerId, { matchId }), STALE, `${playerId} ${matchId}`);
      }
    }
  });

  it("trusts a list that is newer than the stored detail", async () => {
    for (const playerId of ALL_PLAYERS) {
      for (const matchId of [MATCH_ID, String(FIXTURE_ID), ""]) {
        cleanup();
        const world = createWorld();
        world.nowMs = KICKOFF - 30 * MINUTE;
        world.items = [fixture("NS", 0, [], { kickoffMs: KICKOFF + 60 * MINUTE })];
        await world.store();
        world.nowMs = KICKOFF + 10 * MINUTE;
        world.items = [fixture("1H", 10)];
        await world.storeBareList("2026-12-27");
        const stored = await world.repo.getStaleFixtureDetail(FIXTURE_ID);
        assert.equal(stored?.match.status, "UPCOMING");
        world.items = [fixture("1H", 30)];
        assertLivePrice(await world.order(playerId, { matchId }), playerId);
        assert.equal(world.requests, 1);
      }
    }
  });

  it("trusts a stored detail that is newer than the match in the list", async () => {
    for (const [playerId, matchId] of [...ALL_PLAYERS.map((id) => [id, MATCH_ID]), [STAR.id, ""]]) {
      cleanup();
      const world = createWorld();
      const shownAtMs = world.nowMs - 30 * MINUTE;
      const upcoming = normalizeApiFootballFixture(
        fixture("NS", 0, [], { kickoffMs: KICKOFF + 60 * MINUTE })
      );
      await world.repo.setMatchesByDate({
        date: "2026-12-27",
        matches: [{ ...upcoming, detailFetchedAtMs: shownAtMs }],
        status: "PRE",
        fetchedAtMs: world.nowMs,
        ttlMs: MINUTE,
      });
      const fetchedAtMs = shownAtMs + 15 * MINUTE;
      const started = normalizeApiFootballFixture(fixture("1H", 25));
      await world.repo.updateFixtureDetail({
        fixtureId: FIXTURE_ID,
        fetchedAtMs,
        ttlMs: MINUTE,
        update: () => ({ ...started, detailFetchedAtMs: fetchedAtMs }),
      });
      assertLivePrice(await world.order(playerId, { matchId }), playerId);
    }
  });

  it("follows a match of yesterday for as long as it is live", async () => {
    const kickoffMs = Date.UTC(2026, 11, 26, 13, 0);
    for (const hasLineupInList of [true, false]) {
      for (const playerId of ALL_PLAYERS) {
        cleanup();
        const world = createWorld();
        const postponed = withId(fixture("PST", 0, [], { kickoffMs: KICKOFF - 60 * MINUTE }), FIXTURE_ID + 1);
        world.nowMs = kickoffMs + 250 * MINUTE;
        world.items = [fixture("2H", 75, [], { kickoffMs }), postponed];
        await world.store("2026-12-26");
        if (!hasLineupInList) {
          world.nowMs += MINUTE;
          world.items = [fixture("2H", 76, [], { kickoffMs })];
          await world.storeBareList("2026-12-26");
          world.items = [fixture("2H", 76, [], { kickoffMs }), postponed];
        }
        await world.store();
        assertLivePrice(await world.order(playerId, { matchId: "" }), playerId);
      }
    }
  });

  it("follows a stored detail that runs while the list of its day still shows it before the kickoff", async () => {
    const kickoffMs = Date.UTC(2026, 11, 26, 13, 0);
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      world.nowMs = kickoffMs - 30 * MINUTE;
      world.items = [fixture("NS", 0, [], { kickoffMs })];
      await world.storeBareList("2026-12-26");
      // Interrupted for long, so its kickoff alone no longer tells that it runs.
      world.nowMs = kickoffMs + 250 * MINUTE;
      await world.repo.updateFixtureDetail({
        fixtureId: FIXTURE_ID,
        fetchedAtMs: world.nowMs,
        ttlMs: MINUTE,
        update: () => ({
          ...normalizeApiFootballFixture(fixture("2H", 75, [], { kickoffMs })),
          detailFetched: true,
          detailFetchedAtMs: world.nowMs,
        }),
      });
      await world.repo.setMatchesByDate({
        date: "2026-12-27",
        matches: [],
        status: "PRE",
        fetchedAtMs: world.nowMs,
        ttlMs: MINUTE,
      });
      world.items = [fixture("2H", 76, [], { kickoffMs })];
      world.nowMs += MINUTE;
      assertLivePrice(await world.order(playerId, { matchId: "" }), playerId);
    }
  });

  it("reads the stored details of a full day at once", async () => {
    const world = createWorld();
    world.items = Array.from({ length: 30 }, (_, index) =>
      withId(fixture("NS", 0, [], { kickoffMs: KICKOFF + 5 * 60 * MINUTE }), FIXTURE_ID + index)
    );
    await world.store();
    const single = mock.method(world.repo, "getStaleFixtureDetail");
    const batch = mock.method(world.repo, "getStaleFixtureDetails");
    assertBasePrice(await world.order(HOME_PLAYER, { matchId: "" }), HOME_PLAYER);
    assert.deepEqual([single.mock.callCount(), batch.mock.callCount()], [0, 1]);
  });

  it("does not read the details of matches that ended yesterday", async () => {
    const world = createWorld();
    const kickoffMs = KICKOFF - 24 * 60 * MINUTE;
    const ended = withId(fixture("FT", 90, [], { kickoffMs }), FIXTURE_ID + 1);
    await world.repo.setMatchesByDate({
      date: kstDateKey(kickoffMs),
      matches: [normalizeApiFootballFixture(ended)],
      status: "FT",
      fetchedAtMs: KICKOFF - 20 * 60 * MINUTE,
      ttlMs: null,
    });
    world.items = [fixture("NS", 0, [], { kickoffMs: KICKOFF + 5 * 60 * MINUTE })];
    await world.store();
    const batch = mock.method(world.repo, "getStaleFixtureDetails");
    await world.order(HOME_PLAYER, { matchId: "" });
    assert.deepEqual(batch.mock.calls.map((call) => call.arguments[0]), [[FIXTURE_ID]]);
  });

  it("loads fresh data from 60 seconds before a kickoff at midnight", async () => {
    const kickoffMs = Date.UTC(2026, 11, 26, 15, 0);
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      world.nowMs = kickoffMs - 5 * MINUTE;
      world.items = [fixture("NS", 0, [], { kickoffMs })];
      await world.store("2026-12-26");
      await world.store("2026-12-27");
      world.nowMs = kickoffMs - 60 * SECOND - 1;
      assertBasePrice(await world.order(playerId, { matchId: "" }), playerId);
      assert.equal(world.requests, 0);
      world.nowMs += 1;
      world.items = [fixture("1H", 1, [], { kickoffMs })];
      assertLiveFill(await world.order(playerId, { matchId: "" }), playerId);
      assert.equal(world.requests, 1);
    }
  });

  it("asks for a match that cannot change now as seldom as a page does", async () => {
    const HOUR = 60 * MINUTE;
    const cases: [short: string, sinceKickoffMs: number, waitMs: number][] = [
      ["PST", 40 * MINUTE, 5 * MINUTE],
      ["CANC", 3 * HOUR, 5 * MINUTE],
      ["TBD", 3 * HOUR, 5 * MINUTE],
      ["NS", 5 * HOUR, 5 * MINUTE],
      ["PST", 24 * HOUR, 5 * MINUTE],
      ["PST", 5 * 24 * HOUR, 6 * HOUR],
      ["CANC", 50 * 24 * HOUR, 6 * HOUR],
      ["TBD", 5 * 24 * HOUR, 6 * HOUR],
      ["NS", 5 * 24 * HOUR, 6 * HOUR],
    ];
    for (const [short, sinceKickoffMs, waitMs] of cases) {
      for (const lineups of [LINEUPS, []]) {
        cleanup();
        const label = `${short} ${sinceKickoffMs / HOUR} ${lineups.length}`;
        const world = createWorld();
        world.nowMs = KICKOFF + sinceKickoffMs;
        world.items = [fixture(short, 0, [], { lineups })];
        await world.store("2026-12-27");
        await world.store();
        const storedAtMs = world.nowMs;
        for (const [ageMs, requests] of [[21 * SECOND, 0], [waitMs, 0], [waitMs + 1, 1], [waitMs + MINUTE, 1]]) {
          world.nowMs = storedAtMs + ageMs;
          // The page keeps the list of today; only the detail is old.
          const [date, count] = [kstDateKey(world.nowMs), world.requests];
          if (date !== "2026-12-27") {
            await world.repo.setMatchesByDate({ date, matches: [], status: "PRE", fetchedAtMs: world.nowMs, ttlMs: MINUTE });
          }
          const answer = await world.order(HOME_PLAYER);
          if (lineups.length > 0) assertBasePrice(answer, HOME_PLAYER);
          assert.ok(world.requests >= count);
          assert.equal(world.requests, requests, `${label} ${ageMs}`);
        }
      }
    }
  });

  it("prices a match that the feed left running only on data of the last 20 seconds", async () => {
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      world.nowMs = KICKOFF + 6 * 60 * MINUTE + 1;
      world.items = [fixture("2H", 80)];
      await world.store();
      const storedAtMs = world.nowMs;
      world.nowMs = storedAtMs + 20 * SECOND;
      assertLivePrice(await world.order(playerId), playerId);
      for (const ageMs of [20 * SECOND + 1, MINUTE, 5 * MINUTE]) {
        world.nowMs = storedAtMs + ageMs;
        assertAnswer(await world.order(playerId), STALE, `${playerId} ${ageMs}`);
      }
      assert.equal(world.requests, 0);
      world.nowMs = storedAtMs + 5 * MINUTE + 1;
      assertLivePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 1);
      world.nowMs += 5 * MINUTE + 1;
      world.items = [fixture("FT", 90)];
      assertAnswer(await world.order(playerId), GATE, playerId);
    }
  });

  it("asks every 5 minutes at most for a match that is interrupted or was left running days ago", async () => {
    for (const [short, days] of [["SUSP", 0], ["SUSP", 5], ["2H", 5]] as const) {
      cleanup();
      const world = createWorld();
      world.nowMs += days * 24 * 60 * MINUTE;
      world.items = [fixture(short, 60)];
      await world.store("2026-12-27");
      await world.store();
      const storedAtMs = world.nowMs;
      for (const [ageMs, requests] of [[MINUTE, 0], [5 * MINUTE, 0], [5 * MINUTE + 1, 1]]) {
        world.nowMs = storedAtMs + ageMs;
        const answer = await world.order(HOME_PLAYER);
        if (short === "2H" && requests === 1) assertLivePrice(answer, HOME_PLAYER);
        else assertAnswer(answer, STALE, `${short} ${days} ${ageMs}`);
        assert.equal(world.requests, requests, `${short} ${days} ${ageMs}`);
      }
    }
  });

  it("asks again when the stored detail runs although the list shows a match called off", async () => {
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      await world.store();
      world.nowMs += 2 * MINUTE;
      const calledOff = normalizeApiFootballFixture(fixture("PST", 0));
      await world.repo.setMatchesByDate({
        date: "2026-12-27",
        matches: [calledOff],
        status: "PRE",
        fetchedAtMs: world.nowMs,
        ttlMs: MINUTE,
      });
      world.nowMs += MINUTE;
      world.items = [fixture("1H", 43)];
      assertLivePrice(await world.order(playerId), playerId);
      assert.equal(world.requests, 1);
    }
  });

  it("finds a finished match in the list by its number alone", async () => {
    const world = createWorld();
    world.nowMs = KICKOFF + 115 * MINUTE;
    world.items = [fixture("FT", 90)];
    await world.provider().fetchMatchesForDate("2026-12-27", { enrichTopDetailsCount: 0 });
    world.requests = 0;
    recordApiFootballRemainingQuota("400", world.nowMs);
    for (const matchId of [MATCH_ID, String(FIXTURE_ID)]) {
      assertAnswer(await world.order(STAR.id, { matchId }), GATE, matchId);
    }
    assert.equal(world.requests, 0);
  });

  const DAY = 24 * 60 * MINUTE;
  const NEXT_WEEK_ID = FIXTURE_ID + 50;
  const nextWeek = (lineups: ApiFootballRawLineup[] = LINEUPS) =>
    withId(fixture("NS", 0, [], { lineups, kickoffMs: KICKOFF + 7 * DAY }), NEXT_WEEK_ID);

  it("keeps a finished match of today closed, whichever match the order names", async () => {
    const postponed = withId(fixture("PST", 0, [], { kickoffMs: KICKOFF - 60 * MINUTE }), FIXTURE_ID + 9);
    for (const others of [[], [postponed]]) {
      for (const isListed of [true, false]) {
        cleanup();
        const world = createWorld();
        world.nowMs = KICKOFF + 120 * MINUTE;
        if (isListed) {
          world.items = [nextWeek()];
          await world.store(kstDateKey(KICKOFF + 7 * DAY));
        }
        world.items = [...others, fixture("FT", 90)];
        await world.store();
        world.items.push(nextWeek());
        for (const playerId of ALL_PLAYERS) {
          for (const matchId of [`af-${NEXT_WEEK_ID}`, String(NEXT_WEEK_ID), "m-demo", MATCH_ID, ""]) {
            for (const side of ["BUY", "SELL"]) {
              const answer = await world.order(playerId, { matchId, side });
              assertAnswer(answer, GATE, `${playerId} ${matchId} ${side} ${isListed} ${others.length}`);
            }
          }
        }
        assert.equal(await world.entries(), 0);
        assert.equal(world.requests, 0);
      }
    }
  });

  it("closes trading with a match that the list still shows as live, whichever match the order names", async () => {
    for (const playerId of ALL_PLAYERS) {
      cleanup();
      const world = createWorld();
      world.items = [nextWeek()];
      await world.store(kstDateKey(KICKOFF + 7 * DAY));
      world.items = [fixture("1H", 40)];
      await world.store();
      world.nowMs = KICKOFF + 115 * MINUTE;
      world.items = [fixture("FT", 90)];
      for (const matchId of [`af-${NEXT_WEEK_ID}`, "af-1", MATCH_ID, ""]) {
        assertAnswer(await world.order(playerId, { matchId }), GATE, `${playerId} ${matchId}`);
      }
      assert.equal(world.requests, 1);
    }
  });

  it("asks nothing for an order that names a match which is not stored", async () => {
    const world = createWorld();
    world.items = [];
    await world.store();
    world.items = [fixture("1H", 40), nextWeek()];
    for (const matchId of [MATCH_ID, String(FIXTURE_ID), `af-${NEXT_WEEK_ID}`, "af-1", "af-999999999999"]) {
      assertBasePrice(await world.order(STAR.id, { matchId }), STAR.id);
      for (const playerId of [HOME_PLAYER, AWAY_PLAYER]) {
        const answer = await world.order(playerId, { matchId });
        assertAnswer(answer, { status: 422, code: "PLAYER_NOT_FOUND" }, `${playerId} ${matchId}`);
      }
    }
    assert.equal(world.requests, 0);
  });

  it("finds a match of another week among many stored ones", async () => {
    const world = createWorld();
    const others = Array.from({ length: 120 }, (_, index) =>
      withId(fixture("NS", 0, [], { lineups: [], kickoffMs: KICKOFF + 7 * DAY }), FIXTURE_ID + 100 + index)
    );
    await world.repo.setMatchesByDate({
      date: kstDateKey(KICKOFF + 7 * DAY),
      matches: [...others, nextWeek()].map(normalizeApiFootballFixture),
      status: "PRE",
      fetchedAtMs: world.nowMs,
      ttlMs: MINUTE,
    });
    world.items = [];
    await world.store();
    for (const playerId of ALL_PLAYERS) {
      assertBasePrice(await world.order(playerId, { matchId: `af-${NEXT_WEEK_ID}` }), playerId);
    }
    assert.equal(world.requests, 0);
  });

  it("trades no demo player and no demo match while real matches are used", async () => {
    const builtIn = { staticPlayers: INITIAL_PLAYERS, staticMatches: INITIAL_MATCHES };
    const newcastle = INITIAL_MATCHES.find(({ id }) => id === "m-new-ars");
    assert.ok(newcastle);
    const built = buildTeamLineupForMatch(
      INITIAL_MATCHES.find(({ id }) => id === "m-tot-ars") ?? newcastle,
      "HOME",
      [...INITIAL_PLAYERS]
    );
    const pitchPlayer = built.startingLineup.find(({ id }) => id.startsWith("pitch-"));
    assert.ok(pitchPlayer);
    const demoPlayers = [
      { playerId: pitchPlayer.id, matchIds: ["", "m-tot-ars", "m-new-ars", MATCH_ID] },
      { playerId: "p-new-osula", matchIds: ["", "m-new-ars", MATCH_ID] },
    ];
    const orderOf = (playerId: string, matchId: string) => ({
      playerId,
      matchStatus: "LIVE",
      basePrice: pitchPlayer.basePrice ?? 0,
      currentPrice: pitchPlayer.basePrice ?? 0,
      ...(matchId ? { matchContext: { matchId, status: "LIVE", homeScore: 0, awayScore: 0 } } : {}),
    });
    const NOT_FOUND = { status: 422, code: "PLAYER_NOT_FOUND" };
    for (const [hasKey, hasTodayList, expected] of [
      [true, true, NOT_FOUND],
      [false, true, NOT_FOUND],
      [true, false, STALE],
    ] as const) {
      cleanup();
      const world = createWorld(hasKey, builtIn);
      if (hasTodayList) await world.storeBareList("2026-12-27");
      for (const { playerId, matchIds } of demoPlayers) {
        for (const matchId of matchIds) {
          const answer = await world.post(orderOf(playerId, matchId));
          // A real match is loaded before its lineups are read.
          const isUnloaded = !hasKey && matchId === MATCH_ID;
          assertAnswer(answer, isUnloaded ? STALE : expected, `${playerId} ${matchId} ${hasKey}`);
        }
      }
      assert.equal(await world.entries(), 0);
      for (const { id } of INITIAL_PLAYERS.filter(({ matchId }) => matchId.startsWith("m-"))) {
        const answer = await world.post(orderOf(id, "m-new-ars"));
        assert.notEqual(answer.body.priceSource, "static_match_deterministic", id);
        assert.notEqual(answer.body.priceSource, "static_match_simulated_bounded", id);
      }
    }

    cleanup();
    const demo = createWorld(false, builtIn);
    const answer = await demo.post(orderOf(pitchPlayer.id, "m-tot-ars"));
    assert.notEqual(answer.body.code, "PLAYER_NOT_FOUND", "the demo itself goes on");
  });

  it("loads a running match whose lineups are not stored before it looks for the player", async () => {
    for (const lineups of [[], [LINEUPS[0]], [LINEUPS[1]]]) {
      for (const playerId of ALL_PLAYERS) {
        cleanup();
        const world = createWorld();
        world.nowMs = KICKOFF - 90 * MINUTE;
        world.items = [fixture("NS", 0, [], { lineups })];
        await world.store();
        world.nowMs = KICKOFF + 40 * MINUTE;
        world.failure = () => new Response("", { status: 500 });
        assertAnswer(await world.order(playerId), STALE, playerId);
        world.failure = null;
        world.items = [fixture("1H", 40)];
        world.requests = 0;
        assertLivePrice(await world.order(playerId), playerId);
        assert.equal(world.requests, 1);
      }
    }
  });

  it("rejects every order while the matches of today are unknown", async () => {
    const world = createWorld();
    const kickoffMs = KICKOFF - DAY;
    world.items = [fixture("FT", 90, [], { kickoffMs })];
    await world.store("2026-12-26");
    for (const playerId of ALL_PLAYERS) {
      for (const matchId of ["", MATCH_ID]) {
        assertAnswer(await world.order(playerId, { matchId }), STALE, `${playerId} ${matchId}`);
      }
    }
    assert.equal(world.requests, 0);
  });

  it("keeps a match closed that started yesterday and has just ended", async () => {
    const kickoffMs = Date.UTC(2026, 11, 26, 14, 0);
    for (const hasTodayList of [true, false]) {
      for (const playerId of ALL_PLAYERS) {
        cleanup();
        const world = createWorld();
        world.nowMs = kickoffMs + 115 * MINUTE;
        world.items = [fixture("FT", 90, [], { kickoffMs })];
        await world.store("2026-12-26");
        world.items = [];
        if (hasTodayList) await world.store("2026-12-27");
        assert.equal(kstDateKey(world.nowMs), "2026-12-27");
        for (const nowMs of [world.nowMs, kickoffMs + 4 * 60 * MINUTE - 1]) {
          world.nowMs = nowMs;
          for (const matchId of ["", MATCH_ID, `af-${NEXT_WEEK_ID}`]) {
            assertAnswer(await world.order(playerId, { matchId }), GATE, `${playerId} ${matchId}`);
          }
        }
        assert.equal(world.requests, 0);
        assert.equal(await world.entries(), 0);
      }
    }
  });

  it("trades one player under one id, whichever alias the order uses", async () => {
    const aliases = ["1005", "api-p-1005", HOME_PLAYER];
    for (const [isLive, matchId] of [[true, MATCH_ID], [true, ""], [false, MATCH_ID], [false, ""]] as const) {
      for (const first of aliases) {
        cleanup();
        const world = createWorld();
        if (!isLive) world.items = [fixture("NS", 0, [], { kickoffMs: KICKOFF + 3 * 60 * MINUTE })];
        await world.store();
        const buy = (playerId: string, side = "BUY") => ({
          idempotencyKey: `alias-${side}-${playerId}`,
          playerId,
          side,
          matchStatus: "LIVE",
          basePrice: basePriceOf(HOME_PLAYER),
          currentPrice: basePriceOf(HOME_PLAYER),
          ...(matchId ? { matchContext: { matchId, status: "LIVE", homeScore: 0, awayScore: 0 } } : {}),
        });
        const send = async (body: ReturnType<typeof buy>) => {
          const answer = await world.post(body);
          return answer.body.code === "PRICE_MISMATCH"
            ? world.post({ ...body, currentPrice: answer.body.executedPrice })
            : answer;
        };
        const bought = await send(buy(first));
        assert.equal(bought.status, 200, JSON.stringify(bought.body));
        for (const alias of aliases) {
          const replay = await world.post({ ...buy(first), playerId: alias });
          assert.equal(replay.status, 200, `${alias} ${JSON.stringify(replay.body)}`);
          assert.equal(replay.body.idempotentReplay, true, alias);
        }
        const other = await world.post({ ...buy(first), playerId: AWAY_PLAYER });
        assert.equal(other.body.code, "CONFLICT");
        assert.deepEqual(Object.keys((await world.portfolio())?.holdings ?? {}), [HOME_PLAYER]);
        assert.equal((await world.portfolio())?.entries[0].playerId, HOME_PLAYER);
        for (const alias of aliases) {
          const sold = await send(buy(alias, "SELL"));
          const isFirst = alias === aliases[0];
          assert.equal(sold.status, isFirst ? 200 : 422, `${alias} ${JSON.stringify(sold.body)}`);
        }
        assert.deepEqual(Object.keys((await world.portfolio())?.holdings ?? {}), []);
        assert.equal((await world.order(STAR.id, { matchId })).status, 200);
        const built = Object.keys((await world.portfolio())?.holdings ?? {});
        assert.deepEqual(built, [STAR.id], "a built-in player keeps the catalog id");
      }
    }
  });
});
