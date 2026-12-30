import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "zustand/vanilla";
import type { Match, Player } from "../src/types/index.ts";
import {
  createTradeStoreCreator,
  partializeTradeStoreState,
} from "../src/store/slices/composeTradeStore.ts";
import { buildAuthCallbackUrl } from "../src/lib/supabase/authHelpers.ts";

const INITIAL_CASH = 100_000;

function makeMatch(overrides: Partial<Match> = {}): Match {
  return {
    id: "m-live-1",
    dateKey: "TODAY",
    leagueId: "pl-2021",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    status: "LIVE",
    minute: 55,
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
    lastEvent: { text: "경기 진행 중", sentiment: "neutral", minute: 55 },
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

function makeSquad11Players(prefix: string): Player[] {
  const specs: Array<{ suffix: string; name: string; pos: Player["position"]; num: number }> = [
    { suffix: "gk1", name: "골키퍼1", pos: "GK", num: 1 },
    { suffix: "df1", name: "수비수1", pos: "RB", num: 2 },
    { suffix: "df2", name: "수비수2", pos: "CB", num: 4 },
    { suffix: "df3", name: "수비수3", pos: "CB", num: 5 },
    { suffix: "df4", name: "수비수4", pos: "LB", num: 3 },
    { suffix: "mf1", name: "미드1", pos: "DM", num: 6 },
    { suffix: "mf2", name: "미드2", pos: "CM", num: 8 },
    { suffix: "mf3", name: "미드3", pos: "CAM", num: 10 },
    { suffix: "fw1", name: "공격1", pos: "RW", num: 11 },
    { suffix: "fw2", name: "공격2", pos: "ST", num: 9 },
    { suffix: "fw3", name: "공격3", pos: "LW", num: 7 },
  ];
  return specs.map((s) =>
    makePlayer({
      id: `${prefix}-${s.suffix}`,
      name: `${prefix}-${s.name}`,
      englishName: `${prefix}-${s.suffix}`,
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
}) {
  return createStore(
    createTradeStoreCreator({
      initialCash: INITIAL_CASH,
      initialMatches: options?.matches ?? [makeMatch()],
      initialPlayers: options?.players ?? [makePlayer()],
    })
  );
}

function withMockBrowserGlobals(
  fetchImpl: typeof fetch,
  fn: () => Promise<void>
): Promise<void> {
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "window", {
    value: { localStorage: { removeItem: () => {} } },
    configurable: true,
  });
  globalThis.fetch = fetchImpl;
  return fn().finally(() => {
    Object.defineProperty(globalThis, "window", {
      value: prevWindow,
      configurable: true,
    });
    globalThis.fetch = prevFetch;
  });
}

describe("L2B league wallet store & auth callback helpers", () => {
  it("submitOrder never fills an order locally on network errors, for any wallet or a mid-flight wallet switch", async () => {
    const store = createTestStore();

    await withMockBrowserGlobals(
      (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.startsWith("/api/orders")) {
          throw new Error("Simulated network failure");
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            walletId: "w-default",
            cashBalance: INITIAL_CASH,
            holdings: {},
            entries: [],
            leagues: [],
            follows: [],
          }),
        } as Response;
      }) as typeof fetch,
      async () => {
        store.getState().signup("LeagueTrader", "pass1234", "리그트레이더");
        store.setState({
          defaultWalletId: "w-default",
          activeWalletId: "w-league-1",
          cash: 100_000,
          holdings: {},
          walletsById: {
            "w-default": {
              walletId: "w-default",
              cash: 90_000,
              realizedPnL: 0,
              holdings: {},
              transactions: [],
            },
            "w-league-1": {
              walletId: "w-league-1",
              cash: 100_000,
              realizedPnL: 0,
              holdings: {},
              transactions: [],
            },
          },
        });

        // (1) Active league wallet + network failure -> NO local fallback
        const leagueRes = await store.getState().submitOrder("BUY", "p-son", 1);
        assert.equal(leagueRes.success, false);
        assert.equal(
          leagueRes.message,
          "네트워크 오류로 주문을 처리하지 못했습니다. 다시 시도해주세요."
        );
        assert.equal(store.getState().cash, 100_000);
        assert.deepEqual(store.getState().holdings, {});

        // (2) Default wallet request, but user switches to league wallet mid-flight before network rejects -> NO fallback
        let rejectDefaultOrder!: (err: Error) => void;
        globalThis.fetch = ((url: string | URL | Request) => {
          const u = String(url);
          if (u.startsWith("/api/orders")) {
            return new Promise<Response>((_resolve, reject) => {
              rejectDefaultOrder = reject;
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              walletId: "w-league-1",
              cashBalance: 100_000,
              holdings: {},
              entries: [],
            }),
          } as Response);
        }) as typeof fetch;

        store.getState().setActiveWalletId(null);
        assert.equal(store.getState().activeWalletId, null);
        assert.equal(store.getState().cash, 90_000);

        const defaultOrderPromise = store
          .getState()
          .submitOrder("BUY", "p-son", 1);
        store.getState().setActiveWalletId("w-league-1");
        rejectDefaultOrder(new Error("Offline"));

        const switchedRes = await defaultOrderPromise;
        assert.equal(switchedRes.success, false);
        assert.equal(
          switchedRes.message,
          "네트워크 오류로 주문을 처리하지 못했습니다. 다시 시도해주세요."
        );
        assert.equal(store.getState().activeWalletId, "w-league-1");
        assert.equal(store.getState().cash, 100_000);
        assert.deepEqual(store.getState().holdings, {});
        assert.equal(store.getState().walletsById["w-default"]?.cash, 90_000);
        assert.deepEqual(
          store.getState().walletsById["w-default"]?.holdings,
          {}
        );

        // (3) Default wallet without switching -> NO local fallback either
        globalThis.fetch = (async () => {
          throw new Error("Offline");
        }) as typeof fetch;
        store.getState().setActiveWalletId(null);
        const defaultRes = await store
          .getState()
          .submitOrder("BUY", "p-son", 1);
        assert.equal(defaultRes.success, false);
        assert.equal(
          defaultRes.message,
          "네트워크 오류로 주문을 처리하지 못했습니다. 다시 시도해주세요."
        );
        assert.equal(store.getState().cash, 90_000);
        assert.deepEqual(store.getState().holdings, {});
      }
    );
  });

  it("SquadFeed uses only default wallet holdings and transactions even while a league wallet is active", async () => {
    const defaultSquadPlayers = makeSquad11Players("def");
    const leagueSquadPlayers = makeSquad11Players("lg");
    const store = createTestStore({
      players: [...defaultSquadPlayers, ...leagueSquadPlayers],
    });

    const defaultHoldings = Object.fromEntries(
      defaultSquadPlayers.map((p) => [
        p.id,
        { playerId: p.id, quantity: 1, avgBuyPrice: 5_000 },
      ])
    );
    const leagueHoldings = Object.fromEntries(
      leagueSquadPlayers.map((p) => [
        p.id,
        { playerId: p.id, quantity: 1, avgBuyPrice: 5_000 },
      ])
    );

    let capturedPostBody: Record<string, unknown> | null = null;
    await withMockBrowserGlobals(
      (async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        if (u === "/api/squad-feed" && init?.method === "POST") {
          capturedPostBody = JSON.parse(String(init.body ?? "{}")) as Record<
            string,
            unknown
          >;
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              message: "스쿼드 피드 발행 완료",
              post: {
                id: "sp-1",
                authorId: "SquadUser",
                authorName: "스쿼드유저",
                title: "기본 지갑 베스트11",
                description: "테스트",
                formation: "4-3-3",
                createdAt: new Date().toISOString(),
                slots: defaultSquadPlayers.map((p, idx) => ({
                  slotIndex: idx,
                  slotLabel: p.position,
                  playerId: p.id,
                  playerName: p.name,
                  teamName: p.teamName,
                  teamShort: p.teamShort,
                  teamColor: p.teamColor,
                  position: p.position,
                  backNumber: p.backNumber,
                  publishedQuantity: 1,
                  publishedPrice: 5_000,
                  avgBuyPrice: 5_000,
                })),
                comments: [],
              },
            }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            walletId: "w-default",
            cashBalance: 45_000,
            holdings: defaultHoldings,
            entries: [],
            leagues: [],
            follows: [],
          }),
        } as Response;
      }) as typeof fetch,
      async () => {
        store.getState().signup("SquadUser", "pass1234", "스쿼드유저");
        store.setState({
          defaultWalletId: "w-default",
          activeWalletId: "w-league-1",
          cash: 45_000,
          holdings: leagueHoldings,
          transactions: [],
          walletsById: {
            "w-default": {
              walletId: "w-default",
              cash: 45_000,
              realizedPnL: 0,
              holdings: defaultHoldings,
              transactions: [
                {
                  id: "tx-default-1",
                  playerId: defaultSquadPlayers[0].id,
                  playerName: defaultSquadPlayers[0].name,
                  teamShort: "TOT",
                  type: "BUY",
                  quantity: 1,
                  unitPrice: 5_000,
                  totalAmount: 5_000,
                  balanceAfter: 95_000,
                  timestamp: "2026-12-17T10:00:00.000Z",
                },
              ],
            },
            "w-league-1": {
              walletId: "w-league-1",
              cash: 45_000,
              realizedPnL: 0,
              holdings: leagueHoldings,
              transactions: [],
            },
          },
        });

        // League-only player IDs must be rejected by both publishSquadFeed & submitSquadFeedPost
        const leagueIds = leagueSquadPlayers.map((p) => p.id);
        const badLocal = store.getState().publishSquadFeed({
          title: "리그 지갑 시도",
          formation: "4-3-3",
          description: "실패해야 함",
          playerIds: leagueIds,
        });
        assert.equal(badLocal.success, false);

        const badServer = await store.getState().submitSquadFeedPost({
          title: "리그 지갑 시도",
          formation: "4-3-3",
          description: "실패해야 함",
          playerIds: leagueIds,
        });
        assert.equal(badServer.success, false);
        assert.equal(capturedPostBody, null);

        // Default-wallet player IDs succeed even while activeWalletId === "w-league-1"
        const defaultIds = defaultSquadPlayers.map((p) => p.id);
        const okLocal = store.getState().publishSquadFeed({
          title: "기본 지갑 베스트11",
          formation: "4-3-3",
          description: "성공해야 함",
          playerIds: defaultIds,
        });
        assert.equal(okLocal.success, true);

        const okServer = await store.getState().submitSquadFeedPost({
          title: "기본 지갑 베스트11",
          formation: "4-3-3",
          description: "성공해야 함",
          playerIds: defaultIds,
        });
        assert.equal(okServer.success, true);
        assert.ok(capturedPostBody !== null);
        const sentSlots = (
          capturedPostBody as { slots?: Array<{ playerId: string }> }
        ).slots;
        assert.ok(Array.isArray(sentSlots) && sentSlots.length === 11);
        assert.deepEqual(
          sentSlots.map((s) => s.playerId).sort(),
          [...defaultIds].sort()
        );
      }
    );
  });

  it("activateWallet hydrates default wallet when defaultWalletId is null, and 403/404 reverts activeWalletId to null", async () => {
    const store = createTestStore();
    const requestedUrls: string[] = [];
    let leaguePortfolioStatus = 200;

    await withMockBrowserGlobals(
      (async (url: string | URL | Request) => {
        const u = String(url);
        requestedUrls.push(u);

        if (u.startsWith("/api/portfolio") && u.includes("walletId=w-league-1")) {
          if (leaguePortfolioStatus !== 200) {
            return {
              ok: false,
              status: leaguePortfolioStatus,
              json: async () => ({
                success: false,
                code: leaguePortfolioStatus === 403 ? "FORBIDDEN" : "NOT_FOUND",
                message: "접근 불가",
              }),
            } as Response;
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              walletId: "w-league-1",
              cashBalance: 88_000,
              holdings: {
                "p-son": { playerId: "p-son", quantity: 1, avgBuyPrice: 12_000 },
              },
              entries: [],
            }),
          } as Response;
        }

        if (u.startsWith("/api/portfolio")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              walletId: "w-default-1",
              cashBalance: 75_000,
              holdings: {},
              entries: [],
            }),
          } as Response;
        }

        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, leagues: [], follows: [] }),
        } as Response;
      }) as typeof fetch,
      async () => {
        // Simulate direct landing on /leagues where user is set but defaultWalletId is null
        store.setState({
          user: { id: "DirectUser", name: "직접진입", role: "user", cash: 100_000 },
          defaultWalletId: null,
          activeWalletId: null,
          walletsById: {},
        });

        await store.getState().activateWallet("w-league-1");

        assert.equal(store.getState().defaultWalletId, "w-default-1");
        assert.equal(store.getState().activeWalletId, "w-league-1");
        assert.equal(store.getState().cash, 88_000);
        assert.equal(store.getState().walletsById["w-default-1"]?.cash, 75_000);
        assert.equal(store.getState().holdings["p-son"]?.quantity, 1);

        // Now simulate kicked/invalid league wallet returning 403 -> safely reverts to default wallet
        leaguePortfolioStatus = 403;
        await store.getState().hydratePortfolioFromServer();

        assert.equal(store.getState().activeWalletId, null);
        assert.equal(store.getState().cash, 75_000);
        assert.deepEqual(store.getState().holdings, {});
        assert.equal(store.getState().walletsById["w-league-1"], undefined);

        // Simulate 404 recovery as well
        store.setState({
          activeWalletId: "w-league-1",
          cash: 88_000,
        });
        leaguePortfolioStatus = 404;
        await store.getState().hydratePortfolioFromServer();

        assert.equal(store.getState().activeWalletId, null);
        assert.equal(store.getState().cash, 75_000);
        assert.ok(
          requestedUrls.some((u) => u.includes("walletId=w-league-1")),
          "league wallet endpoint was queried"
        );
      }
    );
  });

  it("authSlice clears myLeagues on signOut and account switch, and partialize excludes myLeagues", async () => {
    const store = createTestStore();

    await withMockBrowserGlobals(
      (async (url: string | URL | Request) => {
        const u = String(url);
        if (u.startsWith("/api/leagues?mine=1")) {
          const isUserOne = u.includes("userId=UserOne");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              leagues: isUserOne
                ? [
                    {
                      id: "lg-1",
                      name: "주말 EPL 리그",
                      ownerId: "UserOne",
                      visibility: "public",
                      competitionScope: ["pl-2021"],
                      startingBalance: 100_000,
                      maxMembers: 50,
                      memberCount: 1,
                      startsAt: "2026-12-17T00:00:00.000Z",
                      joinDeadline: "2026-12-17T12:00:00.000Z",
                      endsAt: "2026-12-18T00:00:00.000Z",
                      finalizedAt: null,
                      status: "ACTIVE",
                      createdAt: "2026-12-17T00:00:00.000Z",
                      walletId: "w-lg-1",
                      walletCashBalance: 100_000,
                      firstFillAt: null,
                      isOwner: true,
                    },
                  ]
                : [],
            }),
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            walletId: "w-def",
            cashBalance: INITIAL_CASH,
            holdings: {},
            entries: [],
            follows: [],
          }),
        } as Response;
      }) as typeof fetch,
      async () => {
        store.getState().signup("UserOne", "pass1234", "유저원");
        await store.getState().hydrateMyLeaguesFromServer();
        assert.equal(store.getState().myLeagues.length, 1);

        // Persisted snapshot must NOT include myLeagues or isLoadingMyLeagues
        const persisted = partializeTradeStoreState(
          store.getState()
        ) as Record<string, unknown>;
        assert.equal("myLeagues" in persisted, false);
        assert.equal("isLoadingMyLeagues" in persisted, false);

        // Switching accounts clears previous user's myLeagues immediately
        store.getState().signup("UserTwo", "pass1234", "유저투");
        assert.deepEqual(store.getState().myLeagues, []);
        await store.getState().hydrateMyLeaguesFromServer();
        assert.deepEqual(store.getState().myLeagues, []);
        assert.equal(store.getState().isLoadingMyLeagues, false);

        // Log back into UserOne, hydrate, then signOutAll clears both myLeagues & loading flag
        store.getState().login("UserOne", "pass1234");
        await store.getState().hydrateMyLeaguesFromServer();
        assert.equal(store.getState().myLeagues.length, 1);
        await store.getState().signOutAll();
        assert.deepEqual(store.getState().myLeagues, []);
        assert.equal(store.getState().isLoadingMyLeagues, false);
      }
    );
  });

  it("buildAuthCallbackUrl sanitizes unsafe paths and URL-encodes next", () => {
    assert.equal(
      buildAuthCallbackUrl("https://pitchtrade.test", "/leagues/join/ABC234"),
      "https://pitchtrade.test/auth/callback?next=%2Fleagues%2Fjoin%2FABC234"
    );
    assert.equal(
      buildAuthCallbackUrl(
        "https://pitchtrade.test",
        "/leagues/join/ABC234?ref=friend&tab=1"
      ),
      "https://pitchtrade.test/auth/callback?next=%2Fleagues%2Fjoin%2FABC234%3Fref%3Dfriend%26tab%3D1"
    );
    assert.equal(
      buildAuthCallbackUrl("https://pitchtrade.test", "https://evil.example/steal"),
      "https://pitchtrade.test/auth/callback?next=%2F"
    );
    assert.equal(
      buildAuthCallbackUrl("https://pitchtrade.test", "//evil.example/steal"),
      "https://pitchtrade.test/auth/callback?next=%2F"
    );
    assert.equal(
      buildAuthCallbackUrl("https://pitchtrade.test", undefined),
      "https://pitchtrade.test/auth/callback?next=%2F"
    );
  });
});
