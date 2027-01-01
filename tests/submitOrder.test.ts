import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { createStore } from "zustand/vanilla";
import { toClientMatch } from "../src/lib/matchFacts.ts";
import { toKstDateStr } from "../src/lib/matchSync.ts";
import { createTradeStoreCreator } from "../src/store/slices/composeTradeStore.ts";
import type { Match } from "../src/types/index.ts";
import {
  event,
  FACTS_AT_MS,
  goal,
  liveMatch,
  type FactsInput,
} from "./support/matchPricingFixture.ts";

const CASH = 1_000_000;
const SCORER = "af-p-9";
const SESSION_MESSAGE = /계정 상태가 바뀌어/;

const at = (minute: number, facts: FactsInput = {}, overrides: Partial<Match> = {}) =>
  liveMatch({ phase: "2H", minute }, facts, {
    utcDate: new Date(FACTS_AT_MS - 80 * 60_000).toISOString(),
    ...overrides,
  });

describe("submitOrder", () => {
  const { window: originalWindow, fetch: originalFetch } = globalThis;
  const setWindow = (value: unknown) =>
    Object.defineProperty(globalThis, "window", { value, configurable: true });
  beforeEach(() => setWindow({ localStorage: { removeItem: () => {} } }));
  afterEach(() => {
    setWindow(originalWindow);
    globalThis.fetch = originalFetch;
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  /** A signed-in page showing `match`; `answerOrder` decides the next order. */
  function openPage(t: TestContext, match: Match = at(60)) {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: FACTS_AT_MS });
    const store = createStore(
      createTradeStoreCreator({ initialCash: CASH, initialMatches: [], initialPlayers: [] })
    );
    const page = {
      store,
      requests: [] as string[],
      served: match,
      session: { success: true, authEnabled: false } as object,
      wallet: { success: true, source: "postgres", walletId: "w-1", cashBalance: CASH, holdings: {}, entries: [] } as object,
      answerOrder: (_signal: AbortSignal | null | undefined): Promise<Response> =>
        Promise.reject(new Error("no answer set")),
      answerWallet: (_url: string): Response | Promise<Response> => Response.json(page.wallet),
      answerReset: (): Response | Promise<Response> => Response.json({ success: true }),
      count: (path: string) => page.requests.filter((url) => url.startsWith(path)).length,
      player: () => {
        const found = store.getState().players.find(({ id }) => id === SCORER);
        assert.ok(found);
        return found;
      },
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      page.requests.push(url);
      if (url.startsWith("/api/orders")) return page.answerOrder(init?.signal);
      if (url.startsWith("/api/matches")) {
        return Response.json({
          source: "API_FOOTBALL",
          matches: [toClientMatch(page.served, Date.now())],
        });
      }
      if (url.startsWith("/api/auth/me")) return Response.json(page.session);
      if (url.startsWith("/api/portfolio")) {
        return init?.method === "POST" ? page.answerReset() : page.answerWallet(url);
      }
      return Response.json({});
    }) as typeof fetch;
    store.getState().seedTodayMatches({
      date: toKstDateStr(new Date()),
      source: "API_FOOTBALL",
      matches: [toClientMatch(match, Date.now())],
    });
    store.getState().signup("UserA", "pass1234", "유저A");
    return page;
  }

  /** An order that waits for `release`. */
  function holdOrder(page: ReturnType<typeof openPage>) {
    let release: (response: Response) => void = () => {};
    page.answerOrder = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    return (response: Response) => release(response);
  }
  const filled = () =>
    Response.json({
      success: true,
      message: "매도 완료",
      executedPrice: 11_000,
      realizedPnL: 5_000,
      portfolio: {
        walletId: "w-1",
        cashBalance: 123_450,
        holdings: { [SCORER]: { playerId: SCORER, quantity: 7, avgBuyPrice: 10_000 } },
        entries: [],
      },
    });

  it("ignores an answer from before a sign-out or a new sign-in and reports no fill", async (t) => {
    const changes: [string, (page: ReturnType<typeof openPage>) => Promise<unknown>][] = [
      ["signed out", (page) => page.store.getState().signOutAll()],
      [
        "signed in again",
        async (page) => {
          await page.store.getState().signOutAll();
          assert.equal(page.store.getState().login("UserA", "pass1234").success, true);
        },
      ],
      ["reset", async (page) => page.store.getState().resetAll()],
      [
        "session ended and began again on the server",
        async (page) => {
          for (const user of [null, { id: "UserA", name: "유저A", role: "user", cash: CASH }]) {
            page.session = { success: true, authEnabled: true, user };
            await page.store.getState().syncAuthSessionFromServer({ force: true });
          }
        },
      ],
    ];
    for (const [name, change] of changes) {
      t.mock.timers.reset();
      const page = openPage(t);
      await settle();
      const release = holdOrder(page);
      const order = page.store.getState().submitOrder("BUY", SCORER, 1);
      await change(page);
      await settle();
      release(filled());
      const result = await order;
      assert.equal(result.success, false, name);
      assert.match(result.message, SESSION_MESSAGE, name);
      await settle();
      const { cash, realizedPnL, holdings } = page.store.getState();
      assert.deepEqual([cash, realizedPnL, holdings], [CASH, 0, {}], name);
    }
  });

  it("loads the wallet again when the same user is back, as the server may have filled the order", async (t) => {
    const page = openPage(t);
    const release = holdOrder(page);
    const order = page.store.getState().submitOrder("BUY", SCORER, 1);
    await page.store.getState().signOutAll();
    page.store.getState().login("UserA", "pass1234");
    await settle();
    page.wallet = { ...page.wallet, cashBalance: 900_000 };
    release(filled());
    await order;
    await settle();
    assert.equal(page.store.getState().cash, 900_000);
  });

  it("ends with the wallet after the reset when an order answers before the server has reset it", async (t) => {
    const page = openPage(t);
    await settle();
    const release = holdOrder(page);
    const order = page.store.getState().submitOrder("BUY", SCORER, 1);
    let finishReset: (response: Response) => void = () => {};
    page.answerReset = () =>
      new Promise((resolve) => {
        finishReset = resolve;
      });
    page.wallet = { ...page.wallet, cashBalance: 123_450 };
    page.store.getState().resetAll();
    release(filled());
    await order;
    await settle();
    page.wallet = { ...page.wallet, cashBalance: CASH };
    finishReset(Response.json({ success: true }));
    await settle();
    assert.equal(page.store.getState().cash, CASH);
  });

  /** The next readings of the wallet wait, each for its own `release`. */
  function holdWallet(page: ReturnType<typeof openPage>) {
    const releases: ((cashBalance: number) => void)[] = [];
    page.answerWallet = () =>
      new Promise((resolve) => {
        releases.push((cashBalance) => resolve(Response.json({ ...page.wallet, cashBalance })));
      });
    return releases;
  }

  it("does not replace a fill by a reading of the wallet from before it", async (t) => {
    const page = openPage(t);
    await settle();
    const readings = holdWallet(page);
    void page.store.getState().hydratePortfolioFromServer();
    page.answerOrder = async () => filled();
    assert.equal((await page.store.getState().submitOrder("BUY", SCORER, 1)).success, true);
    readings[0](CASH);
    await settle();
    assert.equal(page.store.getState().cash, 123_450);
    assert.equal(readings.length, 2, "the wallet may have changed elsewhere, so it is read again");
    readings[1](111_000);
    await settle();
    assert.equal(page.store.getState().cash, 111_000);
  });

  it("keeps the later of two readings of a wallet, in whichever order they arrive", async (t) => {
    const page = openPage(t);
    await settle();
    const readings = holdWallet(page);
    void page.store.getState().hydratePortfolioFromServer();
    void page.store.getState().hydratePortfolioFromServer();
    readings[1](700_000);
    await settle();
    readings[0](CASH);
    await settle();
    assert.equal(page.store.getState().cash, 700_000);
    assert.equal(readings.length, 2);
  });

  it("reads the wallet again when two orders answer in the wrong order", async (t) => {
    const page = openPage(t);
    await settle();
    const releaseFirst = holdOrder(page);
    const first = page.store.getState().submitOrder("BUY", SCORER, 1);
    page.answerOrder = async () => filled();
    await page.store.getState().submitOrder("BUY", SCORER, 1);
    page.wallet = { ...page.wallet, cashBalance: 99_000 };
    releaseFirst(filled());
    await first;
    await settle();
    assert.equal(page.store.getState().cash, 99_000);
  });

  it("reads the default wallet after a reset, whichever wallet is open by then", async (t) => {
    const page = openPage(t);
    await settle();
    page.store.getState().resetAll();
    page.store.setState({ activeWalletId: "w-league" });
    page.requests.length = 0;
    await settle();
    const reading = page.requests.find((url) => url.startsWith("/api/portfolio?"));
    assert.match(reading ?? "", /walletId=w-1$/);
  });

  it("loads the match again after a refusal that its state or price caused", async (t) => {
    const refusals: [number, string][] = [
      [409, "PRICE_MISMATCH"],
      [422, "SCORE_UNSETTLED"],
      [422, "LINEUP_UNCONFIRMED"],
      [422, "ORDER_GATE_REJECTED"],
      [422, "PLAYER_NOT_FOUND"],
      [503, "QUOTE_STALE"],
    ];
    const page = openPage(t);
    for (const [status, code] of refusals) {
      page.requests.length = 0;
      page.answerOrder = async () =>
        Response.json({ success: false, code, message: code, executedPrice: 12_000 }, { status });
      const result = await page.store.getState().submitOrder("BUY", SCORER, 1);
      assert.equal(result.success, false);
      await settle();
      assert.equal(page.count("/api/matches"), 1, code);
    }
    for (const [status, code] of [
      [422, "INSUFFICIENT_FUNDS"],
      [503, "AUTH_NOT_CONFIGURED"],
    ] as const) {
      page.requests.length = 0;
      page.answerOrder = async () => Response.json({ success: false, code, message: code }, { status });
      await page.store.getState().submitOrder("BUY", SCORER, 1);
      await settle();
      assert.equal(page.count("/api/matches"), 0, code);
    }
  });

  it("takes price, chart, final price, and halt together after a price mismatch", async (t) => {
    const page = openPage(t);
    const before = page.player();
    page.answerOrder = async () =>
      Response.json(
        { success: false, code: "PRICE_MISMATCH", message: "시세 변동", executedPrice: 12_000 },
        { status: 409 }
      );
    page.served = at(
      60,
      {
        goals: [goal(58, SCORER)],
        events: [event("SUB", SCORER, 59, { playerOutId: SCORER, playerInId: "af-p-12" })],
      },
      { haltedAtMs: FACTS_AT_MS }
    );
    const shown: ReturnType<typeof page.player>[] = [];
    const unsubscribe = page.store.subscribe(() => shown.push(page.player()));
    await page.store.getState().submitOrder("BUY", SCORER, 1);
    await settle();
    unsubscribe();
    const after = page.player();
    assert.ok(after.currentPrice > before.currentPrice);
    assert.equal(after.isPriceFinal, true);
    assert.equal(after.lastMajorEventAt, FACTS_AT_MS);
    for (const { currentPrice, priceHistory } of shown) {
      assert.equal(priceHistory.at(-1)?.price, currentPrice, "never a price that the chart does not show");
    }
  });

  it("gives up after 15 seconds, fills nothing, and loads the wallet of the server", async (t) => {
    const page = openPage(t);
    await settle();
    page.requests.length = 0;
    page.wallet = {
      ...page.wallet,
      cashBalance: 880_000,
      holdings: { [SCORER]: { playerId: SCORER, quantity: 1, avgBuyPrice: 12_000 } },
    };
    page.answerOrder = (signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    const results: { success: boolean; message: string }[] = [];
    void page.store
      .getState()
      .submitOrder("BUY", SCORER, 1)
      .then((answer) => results.push(answer));
    t.mock.timers.tick(14_999);
    await settle();
    assert.equal(results.length, 0);
    assert.equal(page.store.getState().cash, CASH);
    t.mock.timers.tick(1);
    await settle();
    await settle();
    assert.equal(results[0]?.success, false);
    assert.match(results[0]?.message ?? "", /응답이 늦어/);
    assert.equal(page.count("/api/portfolio"), 1);
    assert.equal(page.store.getState().cash, 880_000);
    assert.equal(page.store.getState().holdings[SCORER]?.quantity, 1);
  });

  it("also gives up when the answer stops in the middle", async (t) => {
    const page = openPage(t);
    page.answerOrder = async (signal) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"success":'));
            signal?.addEventListener("abort", () => controller.error(signal.reason));
          },
        })
      );
    const order = page.store.getState().submitOrder("BUY", SCORER, 1);
    await settle();
    t.mock.timers.tick(15_000);
    const result = await order;
    assert.equal(result.success, false);
    assert.match(result.message, /응답이 늦어/);
  });
});
