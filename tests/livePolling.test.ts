import assert from "node:assert/strict";
import { afterEach, describe, it, type TestContext } from "node:test";
import { createStore } from "zustand/vanilla";
import { LIVE_SCORE_REFRESH_MS } from "../src/lib/leagues.ts";
import { toClientMatch } from "../src/lib/matchFacts.ts";
import { LIVE_MATCH_POLL_MS, toKstDateStr } from "../src/lib/matchSync.ts";
import { createTradeStoreCreator } from "../src/store/slices/composeTradeStore.ts";
import type { Match } from "../src/types/index.ts";
import { FACTS_AT_MS, goal, liveMatch, referenceMatch } from "./support/matchPricingFixture.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

const demoMatch: Match = { ...referenceMatch({ id: "m-demo", status: "LIVE", minute: 50 }) };
const realMatch = (minute = 60) =>
  liveMatch({ phase: "2H", minute }, { goals: [goal(20, "af-p-9")] }, {
    utcDate: new Date(FACTS_AT_MS - 80 * MINUTE).toISOString(),
  });
const upcoming = (kickoffInMs: number): Match =>
  referenceMatch({
    status: "UPCOMING",
    rawStatus: "TIMED",
    minute: undefined,
    utcDate: new Date(FACTS_AT_MS + kickoffInMs).toISOString(),
  });

describe("polling of today's matches", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /** A page whose clock shows `FACTS_AT_MS` and whose server gives `answer`. */
  function openPage(t: TestContext) {
    t.mock.timers.enable({ apis: ["Date"], now: FACTS_AT_MS });
    const store = createStore(
      createTradeStoreCreator({ initialCash: 100_000, initialMatches: [demoMatch], initialPlayers: [] })
    );
    const page = {
      store,
      requests: 0,
      answer: async (): Promise<Response> => Response.json({ source: "API_FOOTBALL", matches: [] }),
      seed: (...matches: Match[]) =>
        store.getState().seedTodayMatches({
          date: toKstDateStr(new Date()),
          source: "API_FOOTBALL",
          matches: matches.map((match) => toClientMatch(match, Date.now())),
        }),
      serve: (...matches: Match[]) => {
        page.answer = async () =>
          Response.json({
            source: "API_FOOTBALL",
            matches: matches.map((match) => toClientMatch(match, Date.now())),
          });
      },
      poll: (isVisible = true) => store.getState().pollTodayMatches(isVisible),
    };
    globalThis.fetch = async () => {
      page.requests += 1;
      return page.answer();
    };
    return page;
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  it("asks every 20 seconds, counted from the last request or server list", async (t) => {
    const page = openPage(t);
    page.seed(realMatch());
    page.serve(realMatch());
    page.poll();
    assert.equal(page.requests, 0);
    t.mock.timers.tick(LIVE_MATCH_POLL_MS - 1);
    page.poll();
    assert.equal(page.requests, 0);
    t.mock.timers.tick(1);
    page.poll();
    page.poll();
    assert.equal(page.requests, 1);
    await settle();
    t.mock.timers.tick(LIVE_MATCH_POLL_MS - 1);
    page.poll();
    assert.equal(page.requests, 1);
    t.mock.timers.tick(1);
    page.poll();
    assert.equal(page.requests, 2);
    await settle();
  });

  it("goes on when the device clock is set back", async (t) => {
    const page = openPage(t);
    page.seed(realMatch());
    page.serve(realMatch());
    t.mock.timers.setTime(FACTS_AT_MS - 60 * MINUTE);
    page.poll();
    assert.equal(page.requests, 1);
    await settle();
  });

  it("does not ask while the tab is hidden, and at once when it is shown again", async (t) => {
    const page = openPage(t);
    page.seed(realMatch());
    page.serve(realMatch());
    t.mock.timers.tick(5 * MINUTE);
    page.poll(false);
    assert.equal(page.requests, 0);
    page.poll(true);
    assert.equal(page.requests, 1);
    await settle();
  });

  it("asks from a minute before a kickoff, and not without a match that can change", (t) => {
    for (const [match, expected] of [
      [upcoming(LIVE_MATCH_POLL_MS + MINUTE), 1],
      [upcoming(LIVE_MATCH_POLL_MS + MINUTE + 1), 0],
      [referenceMatch({ utcDate: new Date(FACTS_AT_MS - 200 * MINUTE).toISOString() }), 0],
    ] as const) {
      const page = openPage(t);
      page.seed(match);
      t.mock.timers.tick(LIVE_MATCH_POLL_MS);
      page.poll();
      assert.equal(page.requests, expected, match.status);
      t.mock.timers.reset();
    }
    const demo = openPage(t);
    t.mock.timers.tick(MINUTE);
    demo.poll();
    assert.equal(demo.requests, 0, "demo matches");
  });

  it("sends one request at a time", async (t) => {
    const page = openPage(t);
    page.seed(realMatch());
    let respond: (response: Response) => void = () => {};
    page.answer = () => new Promise((resolve) => (respond = resolve));
    t.mock.timers.tick(LIVE_MATCH_POLL_MS);
    page.poll();
    t.mock.timers.tick(5 * LIVE_MATCH_POLL_MS);
    page.poll();
    assert.equal(page.requests, 1);
    respond(Response.json({ source: "API_FOOTBALL", matches: [] }));
    await settle();
  });

  it("brings the new state of the match", async (t) => {
    const page = openPage(t);
    page.seed(realMatch());
    t.mock.timers.tick(LIVE_MATCH_POLL_MS);
    page.serve(realMatch(61));
    page.poll();
    await settle();
    assert.equal(page.store.getState().todayMatches[0].minute, 61);
  });

  it("keeps real matches and prices when an answer brings none", async (t) => {
    const failures: [string, () => Promise<Response>][] = [
      ["no network", () => Promise.reject(new TypeError("fetch failed"))],
      ["500", async () => new Response("", { status: 500 })],
      ["no JSON", async () => new Response("<html>", { status: 200 })],
      ...["MOCK_FALLBACK", "NETWORK_FALLBACK", "AMATCH_FALLBACK"].map(
        (source): [string, () => Promise<Response>] => [
          source,
          async () => Response.json({ source, message: "데모", matches: [demoMatch] }),
        ]
      ),
    ];
    for (const [label, answer] of failures) {
      const page = openPage(t);
      page.seed(realMatch());
      const { matches, todayMatches, players, playerPrices } = page.store.getState();
      assert.ok(players.length > 0);
      t.mock.timers.tick(LIVE_MATCH_POLL_MS);
      page.answer = answer;
      const result = await page.store.getState().fetchTodayMatches();
      const after = page.store.getState();
      assert.equal(after.matches, matches, label);
      assert.equal(after.todayMatches, todayMatches, label);
      assert.equal(after.players, players, label);
      assert.equal(after.playerPrices, playerPrices, label);
      assert.equal(after.isLoadingTodayMatches, false, label);
      assert.deepEqual(result.matches.map(({ id }) => id), ["af-1"], label);
      assert.match(result.message ?? "", /마지막으로 받은/, label);

      // The next good answer counts again.
      page.serve(realMatch(62));
      await after.fetchTodayMatches();
      assert.equal(page.store.getState().todayMatches[0].minute, 62, label);
      t.mock.timers.reset();
    }
  });

  it("still shows demo matches when there never were real ones, and lets real ones replace them", async (t) => {
    const page = openPage(t);
    page.answer = async () =>
      Response.json({ source: "MOCK_FALLBACK", message: "데모", matches: [demoMatch] });
    for (const label of ["first", "again"]) {
      const result = await page.store.getState().fetchTodayMatches();
      assert.equal(result.source, "MOCK_FALLBACK", label);
    }
    assert.deepEqual(page.store.getState().todayMatches.map(({ id }) => id), ["m-demo"]);
    page.serve(realMatch());
    await page.store.getState().fetchTodayMatches();
    assert.deepEqual(page.store.getState().todayMatches.map(({ id }) => id), ["af-1"]);
  });

  it("leaves league rankings at 60 seconds", () => {
    assert.equal(LIVE_SCORE_REFRESH_MS, MINUTE);
    assert.equal(LIVE_MATCH_POLL_MS, 20 * SECOND);
  });

  it("publishes the source and message of today's list with every answer", async (t) => {
    const page = openPage(t);
    const feed = () => page.store.getState().todayFeed;
    const load = async (body: object) => {
      page.answer = async () => Response.json(body);
      await page.store.getState().fetchTodayMatches();
    };
    assert.equal(feed(), null);
    await load({ source: "MOCK_DEMO", message: "데모 경기", matches: [demoMatch] });
    assert.deepEqual(feed(), { source: "MOCK_DEMO", message: "데모 경기" });
    assert.deepEqual(page.store.getState().todayMatches.map(({ id }) => id), ["m-demo"]);

    const second = { ...realMatch(), id: "af-2", homeTeam: { ...realMatch().homeTeam, id: "x", name: "Other FC", shortName: "OTH" } };
    page.serve(realMatch(), second);
    await page.store.getState().fetchTodayMatches();
    assert.deepEqual(feed(), { source: "API_FOOTBALL", message: null });
    assert.deepEqual(page.store.getState().todayMatches.map(({ id }) => id), ["af-1", "af-2"]);
    page.serve(realMatch());
    await page.store.getState().fetchTodayMatches();
    assert.deepEqual(page.store.getState().todayMatches.map(({ id }) => id), ["af-1"]);

    await load({ source: "MOCK_DEMO", matches: [demoMatch] });
    assert.equal(feed()?.source, "LAST_KNOWN");
    assert.match(feed()?.message ?? "", /마지막으로 받은 정보/);
    page.store.getState().resetAll();
    assert.equal(feed(), null);
  });

  it("keeps the detail of a finished match in today's list, also after the next list", async (t) => {
    const page = openPage(t);
    const full = referenceMatch({ detailFetched: true, usesDummyLineup: false });
    const listed: Match = {
      ...full,
      detailFetched: undefined,
      usesDummyLineup: true,
      homeTeam: { ...full.homeTeam, lineup: undefined, bench: undefined },
      awayTeam: { ...full.awayTeam, lineup: undefined, bench: undefined },
    };
    page.seed(listed);
    const shown = () => page.store.getState().todayMatches[0];
    assert.equal(shown().homeTeam.lineup, undefined);
    page.store.getState().syncPlayersFromMatches([toClientMatch(full, Date.now())]);
    assert.equal(shown().homeTeam.lineup?.length, 11);
    assert.equal(shown().detailFetched, true);
    page.serve(listed);
    await page.store.getState().fetchTodayMatches();
    assert.equal(shown().homeTeam.lineup?.length, 11);
    assert.equal(shown().usesDummyLineup, false);
  });

  it("does not show yesterday's list after midnight when its request was still running", async (t) => {
    const page = openPage(t);
    t.mock.timers.setTime(Date.parse("2026-12-31T14:59:59Z"));
    const urls: string[] = [];
    const answers: ((response: Response) => void)[] = [];
    globalThis.fetch = (input) => {
      urls.push(String(input));
      return new Promise((resolve) => answers.push(resolve));
    };
    const list = (message: string) => Response.json({ source: "MOCK_DEMO", message, matches: [] });
    const before = page.store.getState().fetchTodayMatches();
    t.mock.timers.setTime(Date.parse("2026-12-31T15:00:01Z"));
    const after = page.store.getState().fetchTodayMatches();
    answers[0](list("yesterday"));
    await before;
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(urls, ["/api/matches?date=2026-12-31", "/api/matches?date=2027-01-01"]);
    answers[1](list("today"));
    assert.equal((await after).message, "today");
    assert.equal(page.store.getState().todayFeed?.message, "today");
  });

  it("takes today from the clock of Korea, as the server does", async (t) => {
    const page = openPage(t);
    const urls: string[] = [];
    globalThis.fetch = async (input) => {
      urls.push(String(input));
      return page.answer();
    };
    for (const [now, date] of [
      ["2026-12-31T14:59:59Z", "2026-12-31"],
      ["2026-12-31T15:00:00Z", "2027-01-01"],
    ]) {
      t.mock.timers.setTime(Date.parse(now));
      await page.store.getState().fetchTodayMatches();
      assert.equal(urls.at(-1), `/api/matches?date=${date}`);
    }
  });
});
