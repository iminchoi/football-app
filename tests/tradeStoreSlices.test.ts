import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "zustand/vanilla";
import type { Match, Player } from "../src/types/index.ts";
import {
  createTradeStoreCreator,
  mergePersistedTradeStoreState,
  partializeTradeStoreState,
  TRADE_STORE_STORAGE_KEY,
} from "../src/store/slices/composeTradeStore.ts";
import { hashPassword, normalizeAccountKey } from "../src/store/slices/authHelpers.ts";
import {
  computeAutoBasePrice as storeComputeAutoBasePrice,
  doesPlayerBelongToMatch,
  doesPlayerBelongToTeam,
  isNationalTeamMatch,
  SYNC_MATCH_EVENT_SPEC,
} from "../src/store/slices/marketHelpers.ts";
import {
  computeAutoBasePrice as sharedComputeAutoBasePrice,
  MATCH_EVENT_PRICING_SPEC,
} from "../src/lib/marketPricingSpec.ts";
import { computeAutoBasePrice as verifierComputeAutoBasePrice } from "../src/lib/orders/orderPriceVerifier.ts";
import { toLocalDateStr } from "../src/lib/matchSync.ts";
import { INITIAL_MATCHES, INITIAL_PLAYERS } from "../src/data/dummyData.ts";
import { resolveHoldingMarketQuote } from "../src/lib/playerQuote.ts";
import { asProviderMatch } from "./support/matchPricingFixture.ts";

const INITIAL_CASH = 100_000;

function makeMatch(overrides: Partial<Match> = {}): Match {
  return {
    id: "m-live-1",
    dateKey: "TODAY",
    leagueId: "pl",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    status: "LIVE",
    minute: 60,
    kickoffTime: "22:00",
    homeTeam: {
      id: "tot",
      name: "토트넘",
      shortName: "TOT",
      color: "#132257",
      score: 1,
    },
    awayTeam: {
      id: "ars",
      name: "아스날",
      shortName: "ARS",
      color: "#EF0107",
      score: 1,
    },
    ...overrides,
  };
}

function makePlayer(overrides: Partial<Player> = {}): Player {
  const basePrice = overrides.basePrice ?? 10_000;
  return {
    id: "p-son",
    name: "손흥민",
    englishName: "Heung-Min Son",
    nationalTeam: "대한민국",
    matchId: "m-live-1",
    teamId: "tot",
    teamName: "토트넘",
    teamShort: "TOT",
    teamColor: "#132257",
    position: "LW",
    backNumber: 7,
    tier: "B",
    totalShares: 1000,
    marketSupply: 120,
    basePrice,
    openPrice: basePrice,
    initialPrice: basePrice,
    currentPrice: basePrice,
    previousPrice: basePrice,
    highPrice: basePrice,
    lowPrice: basePrice,
    volume: 100,
    priceHistory: [
      { minute: 0, timeLabel: "0'", price: basePrice, changePercentFromOpen: 0 },
    ],
    lastEvent: { text: "경기 진행 중", sentiment: "neutral", minute: 60 },
    stats: {
      rating: 7.5,
      goals: 0,
      assists: 0,
      shotsOnTarget: 1,
      keyPasses: 1,
    },
    ...overrides,
  };
}

function makeSquad11Players(matchId = "m-live-1"): Player[] {
  const specs: Array<{ id: string; name: string; pos: Player["position"]; num: number }> = [
    { id: "p-gk-1", name: "골키퍼1", pos: "GK", num: 1 },
    { id: "p-df-1", name: "수비수1", pos: "RB", num: 2 },
    { id: "p-df-2", name: "수비수2", pos: "CB", num: 4 },
    { id: "p-df-3", name: "수비수3", pos: "CB", num: 5 },
    { id: "p-df-4", name: "수비수4", pos: "LB", num: 3 },
    { id: "p-mf-1", name: "미드1", pos: "DM", num: 6 },
    { id: "p-mf-2", name: "미드2", pos: "CM", num: 8 },
    { id: "p-mf-3", name: "미드3", pos: "CAM", num: 10 },
    { id: "p-fw-1", name: "공격1", pos: "RW", num: 11 },
    { id: "p-fw-2", name: "공격2", pos: "ST", num: 9 },
    { id: "p-fw-3", name: "공격3", pos: "LW", num: 7 },
  ];
  return specs.map((s) =>
    makePlayer({
      id: s.id,
      name: s.name,
      englishName: s.id,
      matchId,
      position: s.pos,
      backNumber: s.num,
      basePrice: 5_000,
      openPrice: 5_000,
      initialPrice: 5_000,
      currentPrice: 5_000,
    })
  );
}

function createTestStore(options?: {
  matches?: Match[];
  players?: Player[];
  initialCash?: number;
  signOutSupabase?: () => Promise<void>;
}) {
  const matches = options?.matches ?? [makeMatch()];
  const players = options?.players ?? [makePlayer()];
  return createStore(
    createTradeStoreCreator({
      initialCash: options?.initialCash ?? INITIAL_CASH,
      initialMatches: matches,
      initialPlayers: players,
      signOutSupabase: options?.signOutSupabase,
    })
  );
}

describe("P2 TradeStore domain slices", () => {
  it("authSlice: isolates per-user portfolio across signup/signOut/login and hashes passwords", async () => {
    let supabaseSignOutCalls = 0;
    const store = createTestStore({
      signOutSupabase: async () => {
        supabaseSignOutCalls += 1;
      },
    });

    const reservedRes = store.getState().signup("admin", "pass1234", "관리자");
    assert.equal(reservedRes.success, false);

    const signupA = store.getState().signup("TraderA", "secret1", "트레이더A");
    assert.equal(signupA.success, true);
    assert.equal(store.getState().user?.id, "TraderA");
    assert.equal(
      store.getState().accounts[normalizeAccountKey("TraderA")].passwordHash,
      hashPassword("tradera", "secret1")
    );

    const buyA = store.getState().buyPlayer("p-son", 2);
    assert.equal(buyA.success, true);
    store.getState().toggleWatchlist("p-son");
    const cashAfterBuyA = store.getState().cash;
    assert.equal(store.getState().holdings["p-son"]?.quantity, 2);

    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    try {
      await store.getState().signOutAll();
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
    }
    assert.equal(supabaseSignOutCalls, 1);
    assert.equal(store.getState().user, null);
    assert.equal(store.getState().cash, INITIAL_CASH);
    assert.deepEqual(store.getState().holdings, {});

    const signupB = store.getState().signup("TraderB", "secret2", "트레이더B");
    assert.equal(signupB.success, true);
    assert.equal(store.getState().cash, INITIAL_CASH);
    assert.deepEqual(store.getState().holdings, {});
    assert.deepEqual(store.getState().watchlist, []);

    const badLogin = store.getState().login("TraderA", "wrongpw");
    assert.equal(badLogin.success, false);

    const reloginA = store.getState().login("tradera", "secret1");
    assert.equal(reloginA.success, true);
    assert.equal(store.getState().cash, cashAfterBuyA);
    assert.equal(store.getState().holdings["p-son"]?.quantity, 2);
    assert.deepEqual(store.getState().watchlist, ["p-son"]);

    const adminLogin = store.getState().login("Admin", "Admin1234");
    assert.equal(adminLogin.success, true);
    assert.equal(adminLogin.role, "admin");
  });

  it("marketSlice: preserves canonical ID & activeMatchContext in selectPlayer and separates A-match vs club membership", () => {
    const clubMatch = makeMatch({ id: "m-tot-ars", status: "LIVE", minute: 65 });
    const aMatch = makeMatch({
      id: "m-kor-jpn",
      leagueId: "amatch",
      leagueName: "A매치 국가대표 친선전",
      isInternational: true,
      status: "LIVE",
      minute: 70,
      homeTeam: { id: "kor", name: "대한민국", shortName: "KOR", color: "#E6002D", score: 1 },
      awayTeam: { id: "jpn", name: "일본", shortName: "JPN", color: "#00235D", score: 0 },
    });
    const sonCanonical = makePlayer({ id: "p-son", matchId: "m-tot-ars" });
    const pitchPlayer = makePlayer({
      id: "pitch-m-tot-ars-tot-0",
      name: "토트넘 골키퍼",
      englishName: "Pitch GK",
      matchId: "m-tot-ars",
      position: "GK",
    });

    assert.equal(isNationalTeamMatch(aMatch), true);
    assert.equal(isNationalTeamMatch(clubMatch), false);
    assert.equal(doesPlayerBelongToTeam(sonCanonical, aMatch.homeTeam, true), true);
    assert.equal(doesPlayerBelongToTeam(sonCanonical, aMatch.awayTeam, true), false);
    assert.equal(doesPlayerBelongToMatch(sonCanonical, aMatch), true);
    assert.equal(doesPlayerBelongToMatch(pitchPlayer, clubMatch), true);
    assert.equal(doesPlayerBelongToMatch(pitchPlayer, aMatch), false);

    const store = createTestStore({
      matches: [clubMatch, aMatch],
      players: [sonCanonical],
    });

    // Clicking a lineup copy from A-match resolves to canonical store ID and syncs context
    const lineupCopy = makePlayer({
      id: "api-p-son-copy",
      name: "손흥민",
      englishName: "Heung-Min Son",
      matchId: "m-kor-jpn",
      teamId: "kor",
      teamName: "대한민국",
      teamShort: "KOR",
    });
    const resolvedId = store.getState().selectPlayer(lineupCopy);
    assert.equal(resolvedId, "p-son");
    assert.equal(store.getState().activeMatchContext?.matchId, "m-tot-ars");
  });

  it("marketSlice: syncPlayersFromMatches lists new lineup players idempotently and tickMarket pins PRE / advances LIVE", () => {
    const liveMatch = makeMatch({ id: "m-live-90", status: "LIVE", minute: 90 });
    const preMatch = makeMatch({
      id: "m-pre-1",
      status: "UPCOMING",
      minute: undefined,
      homeTeam: { id: "liv", name: "리버풀", shortName: "LIV", color: "#C8102E" },
      awayTeam: { id: "che", name: "첼시", shortName: "CHE", color: "#034694" },
    });
    const ftMatch = makeMatch({
      id: "m-ft-1",
      status: "FT",
      minute: 90,
      homeTeam: { id: "mci", name: "맨시티", shortName: "MCI", color: "#6CABDD", score: 2 },
      awayTeam: { id: "mun", name: "맨유", shortName: "MUN", color: "#DA291C", score: 0 },
    });

    const prePlayer = makePlayer({
      id: "p-pre",
      name: "프리선수",
      englishName: "Pre Player",
      matchId: "m-pre-1",
      teamId: "liv",
      teamName: "리버풀",
      teamShort: "LIV",
      basePrice: 12_000,
      currentPrice: 12_500,
    });
    const ftPlayer = makePlayer({
      id: "p-ft",
      name: "종료선수",
      englishName: "Ft Player",
      matchId: "m-ft-1",
      teamId: "mci",
      teamName: "맨시티",
      teamShort: "MCI",
      basePrice: 15_000,
      currentPrice: 15_000,
    });

    const store = createTestStore({
      matches: [liveMatch, preMatch, ftMatch],
      players: [makePlayer({ id: "p-son", matchId: "m-live-90" }), prePlayer, ftPlayer],
    });

    const initialFtPrice = store
      .getState()
      .players.find((p) => p.id === "p-ft")?.currentPrice;
    assert.ok(typeof initialFtPrice === "number");

    store.getState().tickMarket();
    const afterTick = store.getState();
    assert.equal(
      afterTick.matches.find((m) => m.id === "m-live-90")?.minute,
      46,
      "LIVE match wraps minute 90 -> 46"
    );
    assert.equal(
      afterTick.players.find((p) => p.id === "p-pre")?.currentPrice,
      12_000,
      "PRE player is pinned to basePrice"
    );
    assert.equal(
      afterTick.players.find((p) => p.id === "p-ft")?.currentPrice,
      initialFtPrice,
      "FT player price stays fixed across ticks"
    );

    const incomingApiMatch = asProviderMatch(makeMatch({
      id: "af-1001",
      status: "LIVE",
      minute: 35,
      homeTeam: {
        id: "bar",
        name: "바르셀로나",
        shortName: "BAR",
        color: "#A50044",
        score: 1,
        lineup: [{ id: "9001", name: "Lamine Yamal", position: "RW", shirtNumber: 19, age: 18 }],
      },
      awayTeam: {
        id: "rma",
        name: "레알 마드리드",
        shortName: "RMA",
        color: "#FFFFFF",
        score: 0,
      },
      events: [
        {
          id: "ev-yamal-goal-30",
          minute: 30,
          type: "GOAL",
          playerId: "9001",
          playerName: "Lamine Yamal",
          teamName: "바르셀로나",
          source: "REAL",
        },
      ],
    }));

    store.getState().syncPlayersFromMatches([incomingApiMatch]);
    const yamalFirst = store.getState().players.find((p) => p.id === "api-p-9001");
    assert.ok(yamalFirst, "new lineup player is listed");
    assert.equal(yamalFirst.stats.goals, 1);

    // Repeating sync must be idempotent for real match events
    store.getState().syncPlayersFromMatches([incomingApiMatch]);
    const yamalSecond = store.getState().players.find((p) => p.id === "api-p-9001");
    assert.equal(yamalSecond?.stats.goals, 1);

    // Admin-only triggerMatchEvent guard and execution
    store.getState().signup("NormalUser", "pass1234", "일반유저");
    assert.equal(store.getState().triggerForceGoalEvent("p-son"), null);

    store.getState().login("Admin", "Admin1234");
    const goalRes = store.getState().triggerForceGoalEvent("p-son");
    assert.ok(goalRes);
    assert.equal(goalRes.player.id, "p-son");
    assert.equal(goalRes.player.stats.goals, 1);
    assert.ok(typeof goalRes.player.lastMajorEventAt === "number");
  });

  it("portfolioSlice: executes buy/sell, blocks FT orders, and syncs client quote on 409 PRICE_MISMATCH", async () => {
    const liveMatch = makeMatch({ id: "m-live-1", status: "LIVE", minute: 55 });
    const ftMatch = makeMatch({
      id: "m-ft-1",
      status: "FT",
      minute: 90,
      homeTeam: { id: "mci", name: "맨시티", shortName: "MCI", color: "#6CABDD", score: 2 },
      awayTeam: { id: "mun", name: "맨유", shortName: "MUN", color: "#DA291C", score: 1 },
    });
    const livePlayer = makePlayer({ id: "p-son", matchId: "m-live-1", basePrice: 10_000 });
    const ftPlayer = makePlayer({
      id: "p-haaland",
      name: "홀란드",
      englishName: "Erling Haaland",
      matchId: "m-ft-1",
      teamId: "mci",
      teamName: "맨시티",
      teamShort: "MCI",
      basePrice: 15_000,
    });

    const store = createTestStore({
      matches: [liveMatch, ftMatch],
      players: [livePlayer, ftPlayer],
    });

    store.getState().signup("OrderUser", "pass1234", "주문유저");

    // FT order blocked by orderGate
    const ftBuy = store.getState().buyPlayer("p-haaland", 1);
    assert.equal(ftBuy.success, false);
    assert.match(ftBuy.message, /거래 마감/);

    // Non-admin addAdminCash blocked
    const deniedTopup = store.getState().addAdminCash(500_000);
    assert.equal(deniedTopup.added, 0);

    // Buy + Sell updates cash, holdings, transactions, realizedPnL
    const quotedPrice = store
      .getState()
      .players.find((p) => p.id === "p-son")!.currentPrice;
    const buyRes = store.getState().buyPlayer("p-son", 3);
    assert.equal(buyRes.success, true);
    assert.equal(buyRes.executedPrice, quotedPrice);
    assert.equal(store.getState().holdings["p-son"]?.quantity, 3);
    assert.equal(store.getState().cash, INITIAL_CASH - quotedPrice * 3);

    const sellRes = store.getState().sellPlayer("p-son", 1);
    assert.equal(sellRes.success, true);
    assert.equal(store.getState().holdings["p-son"]?.quantity, 2);
    assert.equal(store.getState().cash, INITIAL_CASH - quotedPrice * 2);
    assert.equal(store.getState().transactions.length, 2);

    // submitOrder 409 PRICE_MISMATCH syncs client quote to server executedPrice
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    const capturedOrderPayloads: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === "string") {
        capturedOrderPayloads.push(
          JSON.parse(init.body) as Record<string, unknown>
        );
      }
      return {
        ok: false,
        status: 409,
        json: async () => ({
          success: false,
          code: "PRICE_MISMATCH",
          message: "시세가 변동되었습니다.",
          executedPrice: 10_420,
        }),
      } as Response;
    }) as typeof fetch;

    try {
      const mismatchRes = await store.getState().submitOrder("BUY", "p-son", 1);
      assert.equal(mismatchRes.success, false);
      assert.equal(mismatchRes.executedPrice, 10_420);
      assert.equal(capturedOrderPayloads.length, 1);
      assert.equal(typeof capturedOrderPayloads[0]?.idempotencyKey, "string");
      assert.ok((capturedOrderPayloads[0]?.idempotencyKey as string).length >= 8);
      assert.equal(
        store.getState().players.find((p) => p.id === "p-son")?.currentPrice,
        10_420
      );
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("portfolioSlice: a rejected or unanswered order never changes points or holdings on the device", async () => {
    const store = createTestStore({
      matches: [makeMatch({ id: "m-live-1", status: "LIVE", minute: 55 })],
      players: [makePlayer({ id: "p-son", matchId: "m-live-1", basePrice: 10_000 })],
    });
    store.getState().signup("OrderUser", "pass1234", "주문유저");
    assert.equal(store.getState().buyPlayer("p-son", 2).success, true);
    const { cash, holdings, transactions } = store.getState();

    const rejection = (status: number, code: string, message: string) => async () =>
      new Response(JSON.stringify({ success: false, code, message }), { status });
    const networkMessage =
      "네트워크 오류로 주문을 처리하지 못했습니다. 다시 시도해주세요.";
    const answers: Array<{ answer: () => Promise<Response>; message: string }> = [
      {
        answer: rejection(503, "QUOTE_STALE", "최신 시세를 확인하지 못했습니다."),
        message: "최신 시세를 확인하지 못했습니다.",
      },
      {
        answer: rejection(422, "SCORE_UNSETTLED", "득점을 확인하고 있습니다."),
        message: "득점을 확인하고 있습니다.",
      },
      {
        answer: async () =>
          new Response("<!DOCTYPE html><title>503</title>", { status: 503 }),
        message: networkMessage,
      },
      {
        answer: async () => {
          throw new TypeError("Failed to fetch");
        },
        message: networkMessage,
      },
    ];

    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    try {
      for (const { answer, message } of answers) {
        globalThis.fetch = answer;
        for (const side of ["BUY", "SELL"] as const) {
          const result = await store.getState().submitOrder(side, "p-son", 1);
          assert.equal(result.success, false);
          assert.equal(result.message, message);
          assert.equal(store.getState().cash, cash);
          assert.deepEqual(store.getState().holdings, holdings);
          assert.deepEqual(store.getState().transactions, transactions);
        }
      }
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("portfolioSlice: an order without a readable answer reloads the points and holdings of the server", async () => {
    const answers: Array<() => Promise<Response>> = [
      async () => {
        throw new TypeError("Failed to fetch");
      },
      async () => new Response("<!DOCTYPE html><title>503</title>", { status: 503 }),
    ];
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    try {
      for (const answer of answers) {
        const store = createTestStore({
          matches: [makeMatch({ id: "m-live-1", status: "LIVE", minute: 55 })],
          players: [makePlayer({ id: "p-son", matchId: "m-live-1", basePrice: 10_000 })],
        });
        store.getState().signup("OrderUser", "pass1234", "주문유저");
        globalThis.fetch = (async (input: RequestInfo | URL) =>
          String(input).startsWith("/api/orders")
            ? answer()
            : new Response(
                JSON.stringify({
                  success: true,
                  walletId: "w-default",
                  cashBalance: 90_000,
                  holdings: { "p-son": { playerId: "p-son", quantity: 1, avgBuyPrice: 10_000 } },
                  entries: [],
                })
              )) as typeof fetch;
        const result = await store.getState().submitOrder("BUY", "p-son", 1);
        assert.equal(result.success, false);
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(store.getState().cash, 90_000);
        assert.equal(store.getState().holdings["p-son"]?.quantity, 1);
      }
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("portfolioSlice: signing out during an order cancels it without reloading any wallet", async () => {
    const store = createTestStore({
      matches: [makeMatch({ id: "m-live-1", status: "LIVE", minute: 55 })],
      players: [makePlayer({ id: "p-son", matchId: "m-live-1", basePrice: 10_000 })],
    });
    store.getState().signup("OrderUser", "pass1234", "주문유저");

    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    const requests: string[] = [];
    let failOrder: (error: Error) => void = () => {};
    globalThis.fetch = ((input: RequestInfo | URL) => {
      requests.push(String(input));
      return String(input).startsWith("/api/orders")
        ? new Promise<Response>((_, reject) => {
            failOrder = reject;
          })
        : Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      const order = store.getState().submitOrder("BUY", "p-son", 1);
      await store.getState().signOutAll();
      requests.length = 0;
      failOrder(new TypeError("Failed to fetch"));
      const result = await order;
      assert.equal(result.success, false);
      assert.equal(result.message, "사용자 세션이 변경되어 주문을 취소했습니다.");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(requests, []);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("portfolioSlice: without a browser an order fills on the local store and sends nothing", async () => {
    const store = createTestStore({
      matches: [makeMatch({ id: "m-live-1", status: "LIVE", minute: 55 })],
      players: [makePlayer({ id: "p-son", matchId: "m-live-1", basePrice: 10_000 })],
    });
    store.getState().signup("OrderUser", "pass1234", "주문유저");
    const prevFetch = globalThis.fetch;
    let requestCount = 0;
    globalThis.fetch = (async () => {
      requestCount += 1;
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;
    try {
      assert.equal(typeof window, "undefined");
      assert.equal((await store.getState().submitOrder("BUY", "p-son", 2)).success, true);
      assert.equal((await store.getState().submitOrder("SELL", "p-son", 1)).success, true);
      assert.equal(store.getState().holdings["p-son"]?.quantity, 1);
      assert.equal(requestCount, 0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it("squadSlice: publishes 11-player owned squad, manages comments, and enforces author-only deletion", () => {
    const players = makeSquad11Players();
    const store = createTestStore({
      players,
      initialCash: 500_000,
    });

    store.getState().signup("SquadOwner", "pass1234", "스쿼드오너");
    for (const p of players) {
      const res = store.getState().buyPlayer(p.id, 1);
      assert.equal(res.success, true);
    }

    const pubRes = store.getState().publishSquadFeed({
      title: "베스트 11 스쿼드",
      description: "승리 조합",
      formation: "4-3-3",
      playerIds: players.map((p) => p.id),
    });
    assert.equal(pubRes.success, true);
    assert.ok(pubRes.feed);
    assert.equal(store.getState().squadFeeds.length, 1);

    const feedId = pubRes.feed.id;
    const commentRes = store.getState().addSquadComment(feedId, "좋은 라인업!");
    assert.equal(commentRes.success, true);
    assert.ok(commentRes.comment);
    assert.equal(store.getState().squadFeeds[0].comments.length, 1);

    // Another user cannot delete owner's feed
    store.getState().signup("OtherUser", "pass1234", "타유저");
    const unauthorizedDel = store.getState().deleteSquadFeed(feedId);
    assert.equal(unauthorizedDel.success, false);
    assert.equal(store.getState().squadFeeds.length, 1);

    // Owner deletes comment then feed
    store.getState().login("SquadOwner", "pass1234");
    const delComment = store.getState().deleteSquadComment(feedId, commentRes.comment.id);
    assert.equal(delComment.success, true);
    assert.equal(store.getState().squadFeeds[0].comments.length, 0);

    const delFeed = store.getState().deleteSquadFeed(feedId);
    assert.equal(delFeed.success, true);
    assert.equal(store.getState().squadFeeds.length, 0);
  });

  it("composeTradeStore: resetAll, partialize, and persist merge maintain storage contract", () => {
    assert.equal(TRADE_STORE_STORAGE_KEY, "fotmob-pitchtrade-storage-v4");
    const store = createTestStore();

    store.getState().signup("PersistUser", "pass1234", "영속유저");
    store.getState().buyPlayer("p-son", 2);
    store.getState().toggleWatchlist("p-son");

    const partialized = partializeTradeStoreState(store.getState());
    assert.deepEqual(
      Object.keys(partialized).sort(),
      [
        "accounts",
        "activeWalletId",
        "cash",
        "defaultNotifyMinutes",
        "defaultWalletId",
        "follows",
        "holdings",
        "playerPrices",
        "realizedPnL",
        "squadFeeds",
        "transactions",
        "user",
        "walletsById",
        "watchlist",
      ]
    );

    // Persist merge restores cash, user.cash, watchlist, and overlays playerPrices
    const freshStore = createTestStore();
    const merged = mergePersistedTradeStoreState(
      {
        ...partialized,
        cash: 80_003,
        playerPrices: {
          "p-son": {
            openPrice: 10_000,
            currentPrice: 10_500,
            previousPrice: 10_000,
            highPrice: 10_500,
            lowPrice: 10_000,
            volume: 250,
            events: [
              {
                id: "ev-persisted-1",
                playerId: "p-son",
                minute: 40,
                type: "GOAL",
                description: "득점",
                priceImpactPercent: 6.5,
                source: "REAL",
              },
            ],
            priceHistory: [
              { minute: 0, timeLabel: "0'", price: 10_000, changePercentFromOpen: 0 },
              { minute: 40, timeLabel: "40'", price: 10_500, changePercentFromOpen: 5 },
            ],
          },
        },
      },
      freshStore.getState()
    );
    assert.equal(merged.cash, 80_000);
    assert.equal(merged.user?.cash, 80_000);
    assert.deepEqual(merged.watchlist, ["p-son"]);
    assert.ok(
      (merged.players.find((p) => p.id === "p-son")?.events?.length ?? 0) >= 1,
      "persisted events overlaid onto initial player"
    );

    // resetAll clears legacy keys and resets assets while keeping signed-in user
    const removedKeys: string[] = [];
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: {
          removeItem: (k: string) => {
            removedKeys.push(k);
          },
        },
      },
      configurable: true,
    });
    try {
      store.getState().resetAll();
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
    }

    assert.deepEqual(removedKeys, [
      "pitch-trade-storage-v1",
      "fotmob-pitchtrade-storage-v2",
      "fotmob-pitchtrade-storage-v3",
    ]);
    assert.equal(store.getState().cash, INITIAL_CASH);
    assert.equal(store.getState().user?.cash, INITIAL_CASH);
    assert.deepEqual(store.getState().holdings, {});
    assert.deepEqual(store.getState().watchlist, []);
    assert.equal(store.getState().activeMatchContext, null);
    assert.deepEqual(store.getState().todayMatches, []);
    assert.equal(store.getState().hasFetchedTodayMatches, false);
  });

  it("QA Major 1: submitOrder discards stale user response, accumulates latest realizedPnL, and authEpoch blocks post-signOut restore", async () => {
    const store = createTestStore();
    store.getState().signup("UserA", "pass1234", "유저A");
    store.getState().buyPlayer("p-son", 5);

    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });

    try {
      // (1) UserA submits order, then switches to UserB before /api/orders resolves
      let resolveOrderA!: (res: Response) => void;
      globalThis.fetch = ((url: string | URL | Request) => {
        const u = String(url);
        if (u.startsWith("/api/orders")) {
          return new Promise<Response>((resolve) => {
            resolveOrderA = resolve;
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            source: "file",
            cashBalance: INITIAL_CASH,
            holdings: {},
            entries: [],
            posts: [],
          }),
        } as Response);
      }) as typeof fetch;

      const orderAPromise = store.getState().submitOrder("BUY", "p-son", 1);
      store.getState().signup("UserB", "pass1234", "유저B");
      const userBCashBefore = store.getState().cash;

      resolveOrderA({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          message: "매수 완료",
          executedPrice: 10_000,
          portfolio: {
            cashBalance: 12_340,
            holdings: {
              "p-son": { playerId: "p-son", quantity: 99, avgBuyPrice: 10_000 },
            },
            entries: [],
          },
        }),
      } as Response);

      await orderAPromise;
      assert.equal(store.getState().user?.id, "UserB");
      assert.equal(store.getState().cash, userBCashBefore);
      assert.deepEqual(store.getState().holdings, {});

      // (2) Overlapping SELL orders accumulate onto latestState.realizedPnL (no lost PnL)
      store.getState().login("UserA", "pass1234");
      const resolvers: Array<(res: Response) => void> = [];
      globalThis.fetch = ((url: string | URL | Request) => {
        const u = String(url);
        if (u.startsWith("/api/orders")) {
          return new Promise<Response>((resolve) => {
            resolvers.push(resolve);
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            source: "file",
            cashBalance: INITIAL_CASH,
            holdings: {},
            entries: [],
            posts: [],
          }),
        } as Response);
      }) as typeof fetch;

      const sell1 = store.getState().submitOrder("SELL", "p-son", 1);
      const sell2 = store.getState().submitOrder("SELL", "p-son", 1);
      assert.equal(resolvers.length, 2);

      resolvers[0]({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          message: "매도 1 완료",
          executedPrice: 10_300,
          realizedPnL: 300,
          portfolio: {
            cashBalance: 60_000,
            holdings: {
              "p-son": { playerId: "p-son", quantity: 4, avgBuyPrice: 10_000 },
            },
            entries: [],
          },
        }),
      } as Response);
      await sell1;
      assert.equal(store.getState().realizedPnL, 300);

      resolvers[1]({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          message: "매도 2 완료",
          executedPrice: 10_500,
          realizedPnL: 500,
          entry: {
            id: "le-sell-2",
            playerId: "p-son",
            side: "SELL",
            quantity: 1,
            executedPrice: 10_500,
            totalAmount: 10_500,
            createdAt: "2026-12-12T10:00:00.000Z",
          },
          portfolio: {
            cashBalance: 70_500,
            holdings: {
              "p-son": { playerId: "p-son", quantity: 3, avgBuyPrice: 10_000 },
            },
            entries: [
              {
                id: "le-sell-2",
                playerId: "p-son",
                side: "SELL",
                quantity: 1,
                executedPrice: 10_500,
                totalAmount: 10_500,
                createdAt: "2026-12-12T10:00:00.000Z",
              },
            ],
          },
        }),
      } as Response);
      await sell2;
      assert.equal(store.getState().realizedPnL, 800);

      // (2-b) Idempotent replay / duplicate entry.id SELL response MUST NOT double-count realizedPnL
      const replaySell = store.getState().submitOrder("SELL", "p-son", 1);
      resolvers[2]({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          idempotentReplay: true,
          message: "매도 2 완료",
          executedPrice: 10_500,
          realizedPnL: 500,
          entry: {
            id: "le-sell-2",
            playerId: "p-son",
            side: "SELL",
            quantity: 1,
            executedPrice: 10_500,
            totalAmount: 10_500,
            createdAt: "2026-12-12T10:00:00.000Z",
          },
          portfolio: {
            cashBalance: 70_500,
            holdings: {
              "p-son": { playerId: "p-son", quantity: 3, avgBuyPrice: 10_000 },
            },
            entries: [
              {
                id: "le-sell-2",
                playerId: "p-son",
                side: "SELL",
                quantity: 1,
                executedPrice: 10_500,
                totalAmount: 10_500,
                createdAt: "2026-12-12T10:00:00.000Z",
              },
            ],
          },
        }),
      } as Response);
      await replaySell;
      assert.equal(store.getState().realizedPnL, 800);

      // (3) Late /api/auth/me response arriving after signOutAll() is discarded via authEpoch
      let resolveAuthMe!: (res: Response) => void;
      globalThis.fetch = (() =>
        new Promise<Response>((resolve) => {
          resolveAuthMe = resolve;
        })) as typeof fetch;

      const syncPromise = store.getState().syncAuthSessionFromServer();
      await store.getState().signOutAll();
      assert.equal(store.getState().user, null);

      resolveAuthMe({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          authEnabled: true,
          user: {
            id: "supa-user-1",
            name: "SupabaseUser",
            role: "user",
            cash: 95_000,
          },
        }),
      } as Response);

      await syncPromise;
      assert.equal(
        store.getState().user,
        null,
        "stale /api/auth/me response must not resurrect session after signOutAll"
      );
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("QA Major 2: mergePersistedTradeStoreState whitelists keys and survives corrupted holdings/transactions", () => {
    const freshStore = createTestStore();
    const initialMatches = freshStore.getState().matches;

    const merged = mergePersistedTradeStoreState(
      {
        cash: 50_000,
        holdings: null,
        transactions: null,
        watchlist: ["p-son", 123, null],
        accounts: "corrupted",
        playerPrices: null,
        // Malicious/corrupted extra keys that must NEVER overwrite actions or master state
        buyPlayer: "NOT_A_FUNCTION",
        matches: [],
        activeTab: "INVALID_TAB",
      },
      freshStore.getState()
    );

    assert.equal(typeof merged.buyPlayer, "function");
    assert.deepEqual(merged.matches, initialMatches);
    assert.equal(merged.activeTab, "MATCHES");
    assert.deepEqual(merged.holdings, {});
    assert.deepEqual(Object.values(merged.holdings), []);
    assert.deepEqual(merged.transactions, []);
    assert.deepEqual(merged.watchlist, ["p-son"]);
    assert.deepEqual(merged.accounts, {});
  });

  it("portfolioSlice wallets: caches each wallet separately, sends walletId on orders, and clears wallets on account changes", async () => {
    const store = createTestStore();
    store.getState().signup("WalletUser", "pass1234", "지갑유저");

    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    const portfolioQueries: URLSearchParams[] = [];
    const orderBodies: Array<Record<string, unknown>> = [];
    const portfolioByWallet: Record<string, Record<string, unknown>> = {
      "w-def": {
        walletId: "w-def",
        cashBalance: 90_000,
        holdings: { "p-son": { playerId: "p-son", quantity: 1, avgBuyPrice: 10_000 } },
      },
      "w-lg": { walletId: "w-lg", cashBalance: 40_000, holdings: {} },
    };
    const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    try {
      globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const reply = (body: Record<string, unknown>) =>
          Promise.resolve({ ok: true, status: 200, json: async () => body } as Response);
        if (u.startsWith("/api/portfolio?")) {
          const query = new URLSearchParams(u.slice("/api/portfolio?".length));
          portfolioQueries.push(query);
          const wallet = portfolioByWallet[query.get("walletId") ?? "w-def"];
          return reply({
            success: true,
            source: "postgres",
            user: { defaultWalletId: "w-def" },
            entries: [],
            ...wallet,
          });
        }
        if (u.startsWith("/api/orders")) {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          orderBodies.push(body);
          return reply({
            success: true,
            message: "매수 완료",
            executedPrice: 10_000,
            portfolio: {
              walletId: "w-lg",
              user: { defaultWalletId: "w-def" },
              cashBalance: 30_000,
              holdings: { "p-son": { playerId: "p-son", quantity: 1, avgBuyPrice: 10_000 } },
              entries: [],
            },
          });
        }
        return reply({ success: true, posts: [] });
      }) as typeof fetch;

      // A league wallet cannot be activated before the default wallet id is known
      store.getState().setActiveWalletId("w-lg");
      assert.equal(store.getState().activeWalletId, null);

      // The first default sync learns the default wallet id without a walletId query
      await store.getState().hydratePortfolioFromServer();
      assert.equal(portfolioQueries.at(-1)?.has("walletId"), false);
      assert.equal(store.getState().defaultWalletId, "w-def");
      assert.equal(store.getState().activeWalletId, null);
      assert.equal(store.getState().cash, 90_000);
      assert.equal(store.getState().walletsById["w-def"]?.cash, 90_000);

      // Switching to the league wallet caches the default wallet and loads the league one
      store.getState().setActiveWalletId("w-lg");
      assert.equal(store.getState().activeWalletId, "w-lg");
      assert.equal(store.getState().cash, 0);
      assert.deepEqual(store.getState().holdings, {});
      assert.equal(store.getState().walletsById["w-def"]?.holdings["p-son"]?.quantity, 1);
      await flush();
      assert.equal(portfolioQueries.at(-1)?.get("walletId"), "w-lg");
      assert.equal(store.getState().cash, 40_000);
      assert.equal(store.getState().walletsById["w-lg"]?.cash, 40_000);
      assert.equal(store.getState().user?.cash, 90_000, "user.cash stays the default wallet balance");

      // Orders carry the active walletId and update only that wallet
      const order = await store.getState().submitOrder("BUY", "p-son", 1);
      assert.equal(order.success, true);
      assert.equal(orderBodies.at(-1)?.walletId, "w-lg");
      assert.equal(store.getState().cash, 30_000);
      assert.equal(store.getState().walletsById["w-lg"]?.cash, 30_000);
      assert.equal(store.getState().walletsById["w-def"]?.cash, 90_000);
      assert.equal(store.getState().user?.cash, 90_000);

      // Persisted league state restores with user.cash taken from the cached default wallet
      const merged = mergePersistedTradeStoreState(
        partializeTradeStoreState(store.getState()),
        createTestStore().getState()
      );
      assert.equal(merged.activeWalletId, "w-lg");
      assert.equal(merged.defaultWalletId, "w-def");
      assert.equal(merged.cash, 30_000);
      assert.equal(merged.user?.cash, 90_000);
      assert.equal(merged.walletsById["w-def"]?.holdings["p-son"]?.quantity, 1);

      // Switching back (by id or null) restores the cached default wallet; the league cache stays
      store.getState().setActiveWalletId("w-def");
      assert.equal(store.getState().activeWalletId, null);
      assert.equal(store.getState().cash, 90_000);
      assert.equal(store.getState().holdings["p-son"]?.quantity, 1);
      assert.equal(store.getState().walletsById["w-lg"]?.cash, 30_000);
      await flush();
      assert.equal(portfolioQueries.at(-1)?.get("walletId"), "w-def");

      // Orders on the default wallet send no walletId
      await store.getState().submitOrder("BUY", "p-son", 1);
      assert.equal("walletId" in (orderBodies.at(-1) ?? {}), false);

      // resetAll resets the default wallet only and keeps league caches
      store.getState().setActiveWalletId("w-lg");
      store.getState().resetAll();
      assert.equal(store.getState().activeWalletId, null);
      assert.equal(store.getState().cash, INITIAL_CASH);
      assert.equal(store.getState().walletsById["w-def"]?.cash, INITIAL_CASH);
      assert.ok(store.getState().walletsById["w-lg"]);
      await flush();

      // Account changes and sign-out clear every wallet field
      store.getState().setActiveWalletId("w-lg");
      store.getState().signup("OtherUser", "pass1234", "다른유저");
      assert.equal(store.getState().activeWalletId, null);
      assert.equal(store.getState().defaultWalletId, null);
      assert.deepEqual(store.getState().walletsById, {});
      await flush();
      store.getState().login("WalletUser", "pass1234");
      assert.equal(store.getState().defaultWalletId, null);
      assert.deepEqual(store.getState().walletsById, {});
      await flush();
      await store.getState().signOutAll();
      assert.equal(store.getState().activeWalletId, null);
      assert.equal(store.getState().defaultWalletId, null);
      assert.deepEqual(store.getState().walletsById, {});
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("mergePersistedTradeStoreState accepts pre-wallet snapshots and drops malformed wallet caches", () => {
    const fresh = createTestStore().getState();
    const legacy = mergePersistedTradeStoreState(
      {
        cash: 72_340,
        holdings: { "p-son": { playerId: "p-son", quantity: 2, avgBuyPrice: 10_000 } },
        transactions: [],
        user: { id: "legacy", name: "레거시", role: "user", cash: 72_340 },
      },
      fresh
    );
    assert.equal(legacy.activeWalletId, null);
    assert.equal(legacy.defaultWalletId, null);
    assert.deepEqual(legacy.walletsById, {});
    assert.equal(legacy.cash, 72_340);
    assert.equal(legacy.user?.cash, 72_340);
    assert.equal(legacy.holdings["p-son"]?.quantity, 2);

    const corrupted = mergePersistedTradeStoreState(
      {
        cash: 10_000,
        activeWalletId: "w-def",
        defaultWalletId: "w-def",
        walletsById: {
          "w-def": { walletId: "w-def", cash: 10_000, holdings: null, transactions: "x" },
          "w-key-mismatch": { walletId: "w-other", cash: 5_000 },
          "w-bad-cash": { walletId: "w-bad-cash", cash: Number.NaN },
          "w-not-object": 42,
        },
      },
      fresh
    );
    assert.equal(corrupted.activeWalletId, null, "an active default wallet is stored as null");
    assert.deepEqual(Object.keys(corrupted.walletsById), ["w-def"]);
    assert.deepEqual(corrupted.walletsById["w-def"]?.holdings, {});
    assert.deepEqual(corrupted.walletsById["w-def"]?.transactions, []);
  });

  it("QA Major 3 & Minor 5/6: single SSOT pricing spec, instance-scoped in-flight promises, and resetAll clears todayMatches", async () => {
    // Single SSOT reference identity between client marketHelpers and server orderPriceVerifier
    assert.equal(storeComputeAutoBasePrice, sharedComputeAutoBasePrice);
    assert.equal(verifierComputeAutoBasePrice, sharedComputeAutoBasePrice);
    assert.equal(SYNC_MATCH_EVENT_SPEC, MATCH_EVENT_PRICING_SPEC);

    // Reusing one creator across two store instances must isolate in-flight promises
    const sharedCreator = createTradeStoreCreator({
      initialCash: INITIAL_CASH,
      initialMatches: [makeMatch()],
      initialPlayers: [makePlayer()],
    });
    const store1 = createStore(sharedCreator);
    const store2 = createStore(sharedCreator);

    store1.setState({ todayMatches: [makeMatch()], hasFetchedTodayMatches: true });
    store1.getState().resetAll();
    assert.deepEqual(store1.getState().todayMatches, []);
    assert.equal(store1.getState().hasFetchedTodayMatches, false);

    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    let fetchCalls = 0;
    const pendingResolvers: Array<(res: Response) => void> = [];
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    globalThis.fetch = (() => {
      fetchCalls += 1;
      return new Promise<Response>((resolve) => {
        pendingResolvers.push(resolve);
      });
    }) as typeof fetch;

    try {
      const p1 = store1.getState().fetchTodayMatches();
      const p2 = store2.getState().fetchTodayMatches();
      assert.equal(
        fetchCalls,
        2,
        "each store instance must maintain its own inFlightTodayMatchesPromise"
      );
      for (const resolve of pendingResolvers) {
        resolve({
          ok: true,
          status: 200,
          json: async () => ({ source: "MOCK_DEMO", matches: [makeMatch()] }),
        } as Response);
      }
      const [r1] = await Promise.all([p1, p2]);
      assert.equal(r1.source, "MOCK_DEMO");
      assert.ok(r1.matches.length > 0);

      // Concurrent callers on one store (page mount + matches tab) share one request.
      const shared1 = store1.getState().fetchTodayMatches();
      const shared2 = store1.getState().fetchTodayMatches();
      assert.equal(fetchCalls, 3, "a store must reuse its in-flight today request");
      pendingResolvers[2]({
        ok: true,
        status: 200,
        json: async () => ({
          source: "MOCK_DEMO",
          message: "데모 데이터",
          matches: [makeMatch()],
        }),
      } as Response);
      const [s1, s2] = await Promise.all([shared1, shared2]);
      assert.equal(s1, s2);
      assert.equal(s1.message, "데모 데이터");
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("seedTodayMatches applies the server list without a request and fetchTodayMatches reuses it only when asked", async () => {
    const store = createStore(
      createTradeStoreCreator({
        initialCash: INITIAL_CASH,
        initialMatches: [makeMatch()],
        initialPlayers: [makePlayer()],
      })
    );
    const todayStr = toLocalDateStr(new Date());

    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    let fetchCalls = 0;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ source: "MOCK_DEMO", matches: [makeMatch()] }),
      } as Response;
    }) as typeof fetch;

    try {
      assert.equal(
        store.getState().seedTodayMatches({
          date: "1999-01-01",
          source: "API_FOOTBALL",
          matches: [makeMatch()],
        }),
        false,
        "a seed for another date must be ignored"
      );
      assert.equal(store.getState().hasFetchedTodayMatches, false);

      assert.equal(
        store.getState().seedTodayMatches({
          date: todayStr,
          source: "API_FOOTBALL",
          message: "서버 목록",
          matches: [makeMatch()],
        }),
        true
      );
      assert.equal(fetchCalls, 0);
      assert.equal(store.getState().hasFetchedTodayMatches, true);
      assert.equal(store.getState().todayMatches.length, 1);
      assert.equal(
        store.getState().peekTodayMatches(60_000)?.source,
        "API_FOOTBALL",
        "a fresh seed must be readable synchronously"
      );
      assert.equal(store.getState().peekTodayMatches(0), null);

      const reused = await store
        .getState()
        .fetchTodayMatches({ reuseWithinMs: 60_000 });
      assert.equal(fetchCalls, 0, "a fresh seed must be reused");
      assert.equal(reused.source, "API_FOOTBALL");
      assert.equal(reused.message, "서버 목록");

      const fetched = await store.getState().fetchTodayMatches();
      assert.equal(fetchCalls, 1, "a plain call must request a new list");
      assert.equal(fetched.source, "MOCK_DEMO");

      store.getState().resetAll();
      assert.equal(store.getState().peekTodayMatches(60_000), null);
      await store.getState().fetchTodayMatches({ reuseWithinMs: 60_000 });
      assert.equal(fetchCalls, 2, "results from before resetAll must not be reused");
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("QA Browser Major 2: syncPlayersFromMatches binds events to cross-match roster players and tickMarket never rewinds below max event minute", () => {
    const oldClubMatch = makeMatch({
      id: "m-tot-ars",
      status: "LIVE",
      minute: 67,
    });
    const odegaard = makePlayer({
      id: "p-odegaard",
      name: "마르틴 외데고르",
      englishName: "Martin Odegaard",
      nationalTeam: "노르웨이",
      matchId: "m-tot-ars",
      teamId: "ars",
      teamName: "아스날",
      teamShort: "ARS",
      position: "CAM",
      basePrice: 13_200,
      openPrice: 13_200,
      currentPrice: 13_200,
    });
    const newArsMatch = makeMatch({
      id: "m-new-ars",
      status: "LIVE",
      minute: 90,
      homeTeam: {
        id: "new",
        name: "Newcastle",
        shortName: "NEW",
        color: "#241F20",
        score: 1,
      },
      awayTeam: {
        id: "ars",
        name: "Arsenal",
        shortName: "ARS",
        color: "#EF0107",
        score: 2,
        lineup: [
          {
            id: "p-ars-odegaard",
            name: "Ødegaard",
            position: "CAM",
            shirtNumber: 8,
            isCaptain: true,
          },
        ],
      },
      events: [
        {
          id: "ev-na-a1",
          minute: 19,
          type: "ASSIST",
          playerId: "p-ars-odegaard",
          playerName: "Ødegaard",
          source: "REAL",
        },
        {
          id: "ev-na-g3",
          minute: 70,
          type: "GOAL",
          playerId: "p-ars-eze",
          playerName: "Eze",
          source: "REAL",
        },
      ],
    });

    const store = createTestStore({
      matches: [oldClubMatch],
      players: [odegaard],
    });

    store.getState().syncPlayersFromMatches([newArsMatch]);
    const syncedOdegaard = store
      .getState()
      .players.find((p) => p.id === "p-odegaard");
    assert.ok(syncedOdegaard);
    assert.equal(syncedOdegaard.matchId, "m-new-ars");
    assert.ok(
      syncedOdegaard.events?.some((e) => e.minute === 19 && e.type === "ASSIST"),
      "19' ASSIST from m-new-ars must bind to canonical p-odegaard"
    );
    assert.ok(
      syncedOdegaard.currentPrice >
        (syncedOdegaard.openPrice ??
          syncedOdegaard.basePrice ??
          syncedOdegaard.initialPrice),
      "p-odegaard quote must reflect 19' ASSIST instead of staying at 0.00%"
    );

    // tickMarket at minute 90 must wrap to maxEventMinute (70), never rewinding to 46'
    store.getState().tickMarket();
    const tickedMatch = store
      .getState()
      .matches.find((m) => m.id === "m-new-ars");
    assert.equal(tickedMatch?.minute, 70);
  });

  it("seedTodayMatches prunes unpinned demo & past-date matches in real API mode, clears stale activeMatchContext, and resets unmatched players to basePrice immediately", () => {
    const todayStr = toLocalDateStr(new Date());
    const pinnedDemo = makeMatch({
      id: "m-new-ars",
      status: "LIVE",
      minute: 71,
      homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 1 },
      awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 2 },
    });
    const unpinnedDemo = makeMatch({
      id: "m-tot-ars",
      status: "LIVE",
      minute: 58,
      homeTeam: { id: "tot", name: "Tottenham", shortName: "TOT", color: "#132257", score: 1 },
      awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 1 },
    });
    const staleYesterdayAf = makeMatch({
      id: "af-yesterday-ft",
      leagueId: "pl-2021",
      status: "FT",
      rawStatus: "FINISHED",
      minute: 90,
      homeTeam: { id: "tot", name: "Tottenham", shortName: "TOT", color: "#132257", score: 2 },
      awayTeam: { id: "bou", name: "Bournemouth", shortName: "BOU", color: "#DA291C", score: 0 },
    });
    const realUpcoming = makeMatch({
      id: "af-9901",
      leagueId: "pl-2021",
      status: "UPCOMING",
      rawStatus: "SCHEDULED",
      minute: undefined,
      kickoffTime: "23:30",
      homeTeam: { id: "che", name: "Chelsea", shortName: "CHE", color: "#034694" },
      awayTeam: { id: "liv", name: "Liverpool", shortName: "LIV", color: "#C8102E" },
    });

    const store = createTestStore({
      matches: [pinnedDemo, unpinnedDemo, staleYesterdayAf],
      players: [
        makePlayer({
          id: "p-son",
          matchId: "m-tot-ars",
          teamId: "tot",
          teamName: "토트넘",
          teamShort: "TOT",
          basePrice: 18_000,
          openPrice: 18_000,
          initialPrice: 18_000,
          currentPrice: 19_400,
          volume: 320,
          stats: { rating: 8.5, goals: 1, assists: 1, shotsOnTarget: 3, keyPasses: 2 },
        }),
      ],
    });
    store.getState().selectPlayer(store.getState().players[0]);
    assert.equal(store.getState().activeMatchContext?.matchId, "m-tot-ars");

    store.getState().seedTodayMatches({
      date: todayStr,
      source: "API_FOOTBALL",
      matches: [realUpcoming],
    });

    const matchIds = store.getState().matches.map((m) => m.id);
    assert.ok(matchIds.includes("af-9901"), "real API fixture must remain");
    assert.ok(
      !matchIds.includes("m-new-ars"),
      "fake demo m-new-ars must NOT be injected in real API_FOOTBALL mode (prevents Declan Rice et al. showing as LIVE)"
    );
    assert.ok(
      !matchIds.includes("m-tot-ars"),
      "unpinned demo LIVE fixture must be pruned in real API mode"
    );
    assert.ok(
      !matchIds.includes("af-yesterday-ft"),
      "stale past-date af-* FT fixture must not remain in today's active match pool"
    );
    assert.equal(
      store.getState().activeMatchContext,
      null,
      "stale activeMatchContext pointing to pruned demo fixture must be cleared"
    );

    const resetSon = store.getState().players.find((p) => p.id === "p-son");
    assert.ok(resetSon);
    assert.equal(resetSon.currentPrice, 18_000, "unmatched static player must reset to basePrice immediately");
    assert.equal(resetSon.volume, 0);
    assert.equal(resetSon.stats.goals, 0);
    assert.equal(resetSon.stats.assists, 0);

    const holdingQuote = resolveHoldingMarketQuote({
      player: resetSon,
      matches: store.getState().todayMatches,
      belongsToMatch: doesPlayerBelongToMatch,
    });
    assert.equal(holdingQuote.quote.isPreMatch, true);
    assert.equal(holdingQuote.quote.currentPrice, 18_000);
  });

  it("real API-Football matches strip stale dummy seed events (e.g. Nico Williams m-eng-esp goal) and never fabricate simulated tick events", () => {
    const todayStr = toLocalDateStr(new Date());
    const demoEngEsp = makeMatch({
      id: "m-eng-esp",
      status: "LIVE",
      minute: 55,
      homeTeam: { id: "eng", name: "잉글랜드", shortName: "ENG", color: "#FFFFFF", score: 1 },
      awayTeam: { id: "esp", name: "스페인", shortName: "ESP", color: "#AA151B", score: 1 },
    });
    const realAthleticLive = makeMatch({
      id: "af-55001",
      leagueId: "pd",
      leagueName: "라리가",
      status: "LIVE",
      minute: 60,
      providerMode: "DEEP_DATA",
      homeTeam: {
        id: "ath",
        name: "Athletic Club",
        shortName: "ATH",
        color: "#EE2523",
        score: 0,
        lineup: [
          { id: "184226", name: "Nico Williams", position: "LW", shirtNumber: 10 },
        ],
      },
      awayTeam: {
        id: "val",
        name: "Valencia",
        shortName: "VAL",
        color: "#FFFFFF",
        score: 0,
        lineup: [],
      },
      events: [],
    });

    const store = createTestStore({
      matches: [demoEngEsp],
      players: [
        makePlayer({
          id: "p-nico-williams",
          name: "니코 윌리엄스",
          englishName: "Nico Williams",
          nationalTeam: "스페인",
          matchId: "m-eng-esp",
          teamId: "ath",
          teamName: "아틀레틱 빌바오",
          teamShort: "ATH",
          position: "LW",
          basePrice: 4_850,
          openPrice: 4_850,
          initialPrice: 4_850,
          currentPrice: 5_210,
          events: [
            {
              id: "ev-demo-nico-goal",
              playerId: "p-nico-williams",
              minute: 35,
              type: "GOAL",
              description: "원더키드 특유의 폭발적인 측면 돌파 후 득점!",
              priceImpactPercent: 7.4,
              source: "REAL",
            },
          ],
          stats: { rating: 8.3, goals: 1, assists: 0, shotsOnTarget: 2, keyPasses: 0 },
        }),
      ],
    });

    store.getState().seedTodayMatches({
      date: todayStr,
      source: "API_FOOTBALL",
      matches: [realAthleticLive],
    });

    const syncedNico = store
      .getState()
      .players.find((p) => p.id === "p-nico-williams");
    assert.ok(syncedNico);
    assert.equal(syncedNico.matchId, "af-55001");
    assert.deepEqual(
      syncedNico.events,
      [],
      "dummy m-eng-esp GOAL event must be wiped when bound to real API fixture with no Nico Williams events"
    );
    assert.equal(syncedNico.currentPrice, 4_850);
    assert.equal(syncedNico.stats.goals, 0);

    // Even if a live real API match has events === undefined (before detail load), tickMarket must never inject simulated events
    const realAthleticUnloaded = { ...realAthleticLive, events: undefined, usesDummyLineup: true };
    store.setState({ matches: [realAthleticUnloaded], todayMatches: [realAthleticUnloaded] });
    for (let i = 0; i < 40; i++) {
      store.getState().tickMarket();
    }
    const afterTicks = store
      .getState()
      .players.find((p) => p.id === "p-nico-williams");
    assert.deepEqual(
      afterTicks?.events ?? [],
      [],
      "tickMarket must never fabricate SIMULATED events on real API-Football fixtures"
    );
  });

  it("syncPlayersFromMatches updates club identity with canonical primary color (never away clash color) and keeps club intact on A-matches", () => {
    const store = createTestStore({
      matches: [],
      players: [
        makePlayer({
          id: "p-lee",
          name: "이강인",
          englishName: "Kang-In Lee",
          nationalTeam: "대한민국",
          matchId: "m-psg-bar",
          teamId: "psg",
          teamName: "파리 생제르맹",
          teamShort: "PSG",
          teamColor: "#004170",
        }),
      ],
    });

    // Real club match where Atlético Madrid is away and `team.color` carries an away clash color (#1E293B)
    const realAtmMatch = makeMatch({
      id: "af-88020",
      leagueId: "pd",
      leagueName: "라리가",
      status: "UPCOMING",
      rawStatus: "SCHEDULED",
      minute: undefined,
      homeTeam: { id: "sev", name: "Sevilla", shortName: "SEV", color: "#D71920", lineup: [] },
      awayTeam: {
        id: "atm",
        name: "Atletico Madrid",
        shortName: "ATM",
        color: "#1E293B", // away clash alternate — must NOT overwrite canonical primary!
        lineup: [{ id: "10019", name: "Kang-In Lee", position: "RAM", shirtNumber: 19 }],
      },
      events: [],
    });

    store.getState().syncPlayersFromMatches([realAtmMatch]);
    const syncedClub = store.getState().players.find((p) => p.id === "p-lee");
    assert.ok(syncedClub);
    assert.equal(syncedClub.teamName, "Atletico Madrid");
    assert.equal(syncedClub.teamShort, "ATM");
    assert.equal(syncedClub.teamColor, "#CB3524", "must store canonical Atlético primary color, not away clash #1E293B");

    // Subsequent national-team A-match must NOT overwrite club teamName/teamShort/teamColor
    const aMatch = makeMatch({
      id: "af-88021",
      leagueId: "amatch",
      leagueName: "A매치 국가대표 친선전",
      isInternational: true,
      status: "LIVE",
      minute: 40,
      homeTeam: {
        id: "kor",
        name: "South Korea",
        shortName: "KOR",
        color: "#E6002D",
        lineup: [{ id: "10019", name: "Kang-In Lee", position: "RAM", shirtNumber: 19 }],
      },
      awayTeam: { id: "jpn", name: "Japan", shortName: "JPN", color: "#00005B", lineup: [] },
      events: [],
    });

    store.getState().syncPlayersFromMatches([aMatch]);
    const afterAMatch = store.getState().players.find((p) => p.id === "p-lee");
    assert.ok(afterAMatch);
    assert.equal(afterAMatch.teamName, "Atletico Madrid");
    assert.equal(afterAMatch.teamShort, "ATM");
    assert.equal(afterAMatch.teamColor, "#CB3524");
  });

  it("curated INITIAL_PLAYERS bound to any INITIAL_MATCHES fixture always belong to home or away side", () => {
    const matchById = new Map(INITIAL_MATCHES.map((m) => [m.id, m] as const));
    const mismatches: string[] = [];
    for (const p of INITIAL_PLAYERS) {
      if (!p.matchId) continue;
      const linked = matchById.get(p.matchId);
      if (!linked) continue;
      if (!doesPlayerBelongToMatch(p, linked)) {
        mismatches.push(`${p.id} (${p.teamName}) -> ${linked.id}`);
      }
    }
    assert.deepEqual(
      mismatches,
      [],
      `Every curated player bound to a demo match must belong to home or away side: ${mismatches.join(", ")}`
    );

    // Transferred players without a matching demo fixture start unlinked (UPCOMING basePrice)
    for (const id of ["p-romero", "p-debruyne", "p-salah"]) {
      const p = INITIAL_PLAYERS.find((x) => x.id === id);
      assert.ok(p, `${id} must exist`);
      assert.equal(p.matchId, "", `${id} must not remain bound to old club demo match`);
      assert.deepEqual(p.events ?? [], []);
      assert.equal(p.currentPrice, p.basePrice);
    }
  });
});
