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
  doesPlayerBelongToMatch,
  doesPlayerBelongToTeam,
  isNationalTeamMatch,
} from "../src/store/slices/marketHelpers.ts";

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

    const incomingApiMatch = makeMatch({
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
    });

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
    globalThis.fetch = (async () =>
      ({
        ok: false,
        status: 409,
        json: async () => ({
          success: false,
          code: "PRICE_MISMATCH",
          message: "시세가 변동되었습니다.",
          executedPrice: 10_420,
        }),
      }) as Response) as typeof fetch;

    try {
      const mismatchRes = await store.getState().submitOrder("BUY", "p-son", 1);
      assert.equal(mismatchRes.success, false);
      assert.equal(mismatchRes.executedPrice, 10_420);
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
        "cash",
        "holdings",
        "playerPrices",
        "realizedPnL",
        "squadFeeds",
        "transactions",
        "user",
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
  });
});
