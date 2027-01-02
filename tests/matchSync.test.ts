import test from "node:test";
import assert from "node:assert/strict";
import {
  describeMarketUpdate,
  canonicalizeTeamKey,
  deduplicateMatches,
  extrapolateProviderMinute,
  finalizePastMatches,
  formatDisplayLeagueMeta,
  getLeagueDisplayOrder,
  hasLiveApiMatch,
  isPlayerExcludedByConfirmedLineup,
  isSameMatchFixture,
  mergePinnedFixturesForToday,
  resolveActiveTodayMatches,
  resolveFetchedMatchesForDate,
  resolveMatchClock,
  resolveMatchForPlayerView,
  resolveMatchScore,
  resolveSyncedMatch,
  resolveSyncedMatchFromContext,
  selectOvernightCarryoverMatches,
  shouldIncludePreviousDayCarryover,
  stampProviderClock,
  syncActiveMatchContext,
} from "../src/lib/matchSync.ts";
import {
  buildActiveMatchContext,
  type Match,
  type Player,
  type PricingFacts,
} from "../src/types/index.ts";
import { asProviderMatch, referenceRates } from "./support/matchPricingFixture.ts";

function makeMatch(overrides: Partial<Match> = {}): Match {
  return {
    id: "m-base",
    leagueId: "pl-2021",
    leagueName: "프리미어리그",
    leagueCountry: "잉글랜드",
    status: "LIVE",
    minute: 62,
    kickoffTime: "02:30",
    homeTeam: {
      id: "new",
      name: "Newcastle",
      shortName: "NEW",
      color: "#241F20",
      score: 1,
      formation: "4-2-3-1",
    },
    awayTeam: {
      id: "ars",
      name: "Arsenal",
      shortName: "ARS",
      color: "#EF0107",
      score: 2,
      formation: "4-2-3-1",
    },
    ...overrides,
  };
}

function makePlayer(overrides: Partial<Player> = {}): Player {
  return {
    id: "p-odegaard",
    name: "마르틴 외데고르",
    englishName: "Martin Odegaard",
    nationalTeam: "노르웨이",
    matchId: "fd-560651",
    teamId: "ars",
    teamName: "Arsenal",
    teamShort: "ARS",
    teamColor: "#EF0107",
    position: "CAM",
    backNumber: 8,
    tier: "S",
    totalShares: 500,
    marketSupply: 200,
    basePrice: 15000,
    openPrice: 15000,
    initialPrice: 15000,
    currentPrice: 15000,
    previousPrice: 15000,
    priceHistory: [{ minute: 0, timeLabel: "0'", price: 15000 }],
    lastEvent: { text: "선발 출전", sentiment: "neutral", minute: 0 },
    stats: {
      rating: 7.5,
      goals: 0,
      assists: 0,
      shotsOnTarget: 0,
      keyPasses: 0,
    },
    ...overrides,
  };
}

test("canonicalizeTeamKey unifies English API names, TLAs, and Korean club names", () => {
  assert.equal(
    canonicalizeTeamKey({ id: "new", name: "Newcastle United FC", shortName: "NEW" }),
    canonicalizeTeamKey({ id: "newcastle", name: "뉴캐슬 유나이티드", shortName: "뉴캐슬" })
  );
  assert.equal(
    canonicalizeTeamKey({ id: "ars", name: "Arsenal FC", shortName: "ARS" }),
    canonicalizeTeamKey({ id: "arsenal", name: "아스널", shortName: "아스날" })
  );
  assert.notEqual(
    canonicalizeTeamKey({ id: "new", name: "Newcastle", shortName: "NEW" }),
    canonicalizeTeamKey({ id: "ars", name: "Arsenal", shortName: "ARS" })
  );
  // Shared TLA "FCB" must disambiguate FC Barcelona from FC Bayern München via club name
  assert.equal(
    canonicalizeTeamKey({ id: "fcb", name: "FC Barcelona", shortName: "FCB" }),
    "BAR"
  );
  assert.equal(
    canonicalizeTeamKey({ id: "fcb", name: "FC Bayern München", shortName: "FCB" }),
    "BAY"
  );
  assert.notEqual(
    canonicalizeTeamKey({ id: "fcb", name: "FC Barcelona", shortName: "FCB" }),
    canonicalizeTeamKey({ id: "fcb", name: "FC Bayern München", shortName: "FCB" })
  );
});

test("deduplicateMatches collapses API and local duplicate fixtures for the same game while preferring live API state", () => {
  const localFixture = makeMatch({
    id: "m-new-ars",
    dateKey: "TODAY",
    leagueId: "epl",
    minute: 72,
    homeManager: "Matthias Jaissle",
    awayManager: "Mikel Arteta",
    homeTeam: {
      id: "new",
      name: "뉴캐슬",
      shortName: "NEW",
      color: "#241F20",
      score: 1,
      formation: "4-2-3-1",
      lineup: [{ id: "p-osula", name: "Osula", position: "ST", shirtNumber: 10, isCaptain: false, yellowCards: 1 }],
    },
    awayTeam: {
      id: "ars",
      name: "아스날",
      shortName: "ARS",
      color: "#EF0107",
      score: 2,
      formation: "4-2-3-1",
      lineup: [{ id: "p-havertz", name: "Havertz", position: "ST", shirtNumber: 29 }],
    },
    events: [{ id: "ev-1", minute: 19, type: "GOAL", playerId: "p-havertz", playerName: "Havertz", source: "REAL" }],
  });

  const liveScoreOnly = makeMatch({
    id: "fd-560651",
    utcDate: "2026-11-22T01:30:00Z",
    leagueId: "pl-2021",
    providerMode: "SCORE_ONLY",
    usesDummyLineup: true,
    status: "LIVE",
    rawStatus: "IN_PLAY",
    minute: 31,
    homeTeam: { id: "new", name: "Newcastle United FC", shortName: "NEW", color: "#241F20", score: 0, formation: "4-3-3" },
    awayTeam: { id: "ars", name: "Arsenal FC", shortName: "ARS", color: "#EF0107", score: 1, formation: "4-3-3" },
  });

  const deduped = deduplicateMatches([localFixture, liveScoreOnly], true);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].id, "fd-560651");
  assert.equal(deduped[0].providerMode, "SCORE_ONLY");
  assert.equal(deduped[0].minute, 31);
  assert.equal(deduped[0].homeTeam.score, 0);
  assert.equal(deduped[0].awayTeam.score, 1);
  assert.equal(deduped[0].homeManager, "Matthias Jaissle");
  assert.equal(deduped[0].awayManager, "Mikel Arteta");
  assert.equal(deduped[0].usesDummyLineup, false);
  // Static fixture events & cards must not bleed into live SCORE_ONLY match
  assert.equal(deduped[0].events, undefined);
  assert.equal(deduped[0].homeTeam.lineup?.[0]?.yellowCards, undefined);
});

test("resolveFetchedMatchesForDate runs one unified merge path across API, fallback, and past dates", () => {
  const pinnedPool = [
    makeMatch({ id: "m-new-ars", dateKey: "TODAY", leagueId: "epl", minute: 72 }),
    makeMatch({
      id: "m-psg-bar",
      dateKey: "YESTERDAY",
      leagueId: "ucl",
      status: "FT",
      minute: 90,
      homeTeam: { id: "psg", name: "PSG", shortName: "PSG", color: "#004170", score: 2 },
      awayTeam: { id: "bar", name: "Barcelona", shortName: "BAR", color: "#A50044", score: 1 },
    }),
  ];

  const apiToday = resolveFetchedMatchesForDate({
    source: "FOOTBALL_DATA_API",
    matches: [
      makeMatch({
        id: "fd-9001",
        utcDate: "2026-11-22T02:00:00Z",
        providerMode: "SCORE_ONLY",
        minute: 18,
        homeTeam: { id: "new", name: "Newcastle United", shortName: "NEW", color: "#241F20", score: 0 },
        awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 0 },
      }),
    ],
    fallbackMatches: pinnedPool,
    fixturePool: pinnedPool,
    requestedDateStr: "2026-11-22",
    todayStr: "2026-11-22",
  });
  assert.equal(apiToday.length, 1);
  assert.equal(apiToday[0].id, "fd-9001");

  const mockToday = resolveFetchedMatchesForDate({
    source: "MOCK_FALLBACK",
    matches: pinnedPool,
    fallbackMatches: pinnedPool,
    fixturePool: pinnedPool,
    requestedDateStr: "2026-11-22",
    todayStr: "2026-11-22",
  });
  assert.equal(mockToday.length, 1);
  assert.equal(mockToday[0].id, "m-new-ars");

  const pastDay = resolveFetchedMatchesForDate({
    source: "FOOTBALL_DATA_API",
    matches: [
      makeMatch({
        id: "fd-8888",
        utcDate: "2026-11-21T12:00:00Z",
        status: "LIVE",
        minute: 60,
        homeTeam: { id: "che", name: "Chelsea", shortName: "CHE", color: "#034694", score: 2 },
        awayTeam: { id: "liv", name: "Liverpool", shortName: "LIV", color: "#C8102E", score: 1 },
      }),
    ],
    fallbackMatches: pinnedPool,
    fixturePool: pinnedPool,
    requestedDateStr: "2026-11-21",
    todayStr: "2026-11-22",
  });
  assert.equal(pastDay.length, 1);
  assert.equal(pastDay[0].status, "FT");
  assert.equal(pastDay[0].rawStatus, "FINISHED");
  assert.equal(pastDay[0].minute, 90);
});

test("resolveMatchClock & resolveMatchScore return consistent phase, labels, and scores for PRE, 1H, HT, 2H, 90+, and FT", () => {
  const pre = makeMatch({ status: "UPCOMING", rawStatus: "TIMED", minute: undefined, kickoffTime: "23:30" });
  const preClock = resolveMatchClock(pre);
  const preScore = resolveMatchScore(pre);
  assert.equal(preClock.phase, "PRE");
  assert.equal(preClock.shortLabel, "PRE");
  assert.equal(preClock.cardLabel, "23:30");
  assert.equal(preClock.chartLabel, "경기 예정 (PRE)");
  assert.equal(preScore.display, "vs");

  const firstHalf = makeMatch({ status: "LIVE", rawStatus: "IN_PLAY", minute: 38 });
  const fhClock = resolveMatchClock(firstHalf);
  assert.equal(fhClock.phase, "1H");
  assert.equal(fhClock.shortLabel, "1H 38'");
  assert.equal(fhClock.cardLabel, "전반 38'");
  assert.equal(fhClock.chartLabel, "LIVE 1H 38'");

  const halfTime = makeMatch({ status: "LIVE", rawStatus: "PAUSED", minute: 45 });
  const htClock = resolveMatchClock(halfTime);
  assert.equal(htClock.phase, "HT");
  assert.equal(htClock.isHalfTime, true);
  assert.equal(htClock.shortLabel, "HT");
  assert.equal(htClock.cardLabel, "하프타임 (HT)");
  assert.equal(htClock.chartLabel, "LIVE HT");

  // buildActiveMatchContext preserves rawStatus so HT is never lost across views
  const htCtx = buildActiveMatchContext(halfTime);
  assert.equal(htCtx.rawStatus, "PAUSED");
  assert.equal(resolveMatchClock(null, htCtx).phase, "HT");

  const stoppage = makeMatch({ status: "LIVE", rawStatus: "IN_PLAY", minute: 92 });
  const stClock = resolveMatchClock(stoppage);
  assert.equal(stClock.phase, "2H");
  assert.equal(stClock.shortLabel, "2H 90+2'");
  assert.equal(stClock.cardLabel, "후반 90+2'");
  assert.equal(stClock.chartLabel, "LIVE 2H 90+2'");

  const finished = makeMatch({ status: "FT", rawStatus: "FINISHED", minute: 90 });
  const ftClock = resolveMatchClock(finished);
  const ftScore = resolveMatchScore(finished);
  assert.equal(ftClock.phase, "FT");
  assert.equal(ftClock.shortLabel, "FT");
  assert.equal(ftClock.cardLabel, "경기 종료 (FT)");
  assert.equal(ftClock.chartLabel, "당일 경기 (FT)");
  assert.equal(ftScore.display, "1 : 2");
});

test("schedule card, lineup modal, market summary, chart, and header stay synchronized after live ticks and goals", () => {
  const initialCardMatch = makeMatch({
    id: "fd-560651",
    status: "LIVE",
    rawStatus: "IN_PLAY",
    minute: 72,
    homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 1 },
    awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 2 },
  });

  // User opened player trade panel at minute 72 (1 : 2)
  const staleClickContext = buildActiveMatchContext(initialCardMatch);

  // Store ticks forward to minute 78 and home team equalizes (2 : 2)
  const liveStoreMatches: Match[] = [
    makeMatch({
      id: "fd-560651",
      status: "LIVE",
      rawStatus: "IN_PLAY",
      minute: 78,
      homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 2 },
      awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 2 },
    }),
  ];

  const scheduleMatch = resolveSyncedMatch(initialCardMatch, liveStoreMatches);
  const modalMatch = resolveSyncedMatch(initialCardMatch, liveStoreMatches);
  const headerMatch = resolveSyncedMatchFromContext(staleClickContext, liveStoreMatches);
  const chartMatch = resolveMatchForPlayerView({
    player: makePlayer({ matchId: "fd-560651" }),
    storeMatches: liveStoreMatches,
    activeMatchContext: staleClickContext,
    belongsToMatch: () => true,
  });

  // Every view resolves the exact same minute, phase, and score (zero drift)
  const views = [scheduleMatch, modalMatch, headerMatch, chartMatch];
  for (const v of views) {
    assert.ok(v);
    assert.equal(resolveMatchClock(v).minute, 78);
    assert.equal(resolveMatchClock(v).phase, "2H");
    assert.equal(resolveMatchScore(v).display, "2 : 2");
  }

  // Finalized past-date FT card & FT context must NOT be overridden by a live store mock
  const pastFtCard = makeMatch({
    id: "fd-560651",
    status: "FT",
    rawStatus: "FINISHED",
    minute: 90,
    homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 1 },
    awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 2 },
  });
  const ftCtx = buildActiveMatchContext(pastFtCard);

  assert.equal(resolveMatchClock(resolveSyncedMatch(pastFtCard, liveStoreMatches)).phase, "FT");
  assert.equal(resolveMatchScore(resolveSyncedMatch(pastFtCard, liveStoreMatches)).display, "1 : 2");
  const ftResolved = resolveSyncedMatchFromContext(ftCtx, liveStoreMatches);
  assert.equal(resolveMatchClock(ftResolved, ftCtx).phase, "FT");
  assert.equal(resolveMatchScore(ftResolved, ftCtx).display, "1 : 2");
});

test("mergePinnedFixturesForToday keeps unrelated live SCORE_ONLY API fixtures untouched while deduplicating matching ones", () => {
  const pinnedPool = [
    makeMatch({
      id: "m-new-ars",
      dateKey: "TODAY",
      leagueId: "epl",
      homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 1 },
      awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 2 },
      events: [{ id: "ev-g", minute: 19, type: "GOAL", playerId: "p-1", playerName: "Havertz", source: "REAL" }],
    }),
  ];

  const apiFixtures = [
    makeMatch({
      id: "fd-100",
      providerMode: "SCORE_ONLY",
      minute: 40,
      homeTeam: { id: "liv", name: "Liverpool", shortName: "LIV", color: "#C8102E", score: 2 },
      awayTeam: { id: "mci", name: "Man City", shortName: "MCI", color: "#6CABDD", score: 1 },
    }),
    makeMatch({
      id: "fd-101",
      providerMode: "SCORE_ONLY",
      minute: 12,
      homeTeam: { id: "new", name: "Newcastle United", shortName: "NEW", color: "#241F20", score: 0 },
      awayTeam: { id: "ars", name: "Arsenal FC", shortName: "ARS", color: "#EF0107", score: 0 },
    }),
  ];

  const merged = mergePinnedFixturesForToday(apiFixtures, pinnedPool, true);
  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged.map((m) => m.id),
    ["fd-100", "fd-101"]
  );
  assert.equal(merged[0].events, undefined);
  assert.equal(merged[1].events, undefined);
  assert.equal(merged[1].homeTeam.score, 0);
  assert.equal(merged[1].awayTeam.score, 0);
});

test("isolates static fixture events on UPCOMING/non-SCORE_ONLY API matches, strips future lineup badges, and prefers LIVE over FT in context fallback", () => {
  // 1) UPCOMING API match enriched with static fixture never inherits dummy events/cards while preserving captaincy
  const upcomingApiNewArs = makeMatch({
    id: "fd-upcoming-na",
    utcDate: "2026-11-22T20:00:00Z",
    status: "UPCOMING",
    rawStatus: "TIMED",
    minute: undefined,
    providerMode: "DEEP_DATA",
    homeTeam: { id: "new", name: "Newcastle United", shortName: "NEW", color: "#241F20" },
    awayTeam: { id: "ars", name: "Arsenal FC", shortName: "ARS", color: "#EF0107" },
  });
  const fixtureWithEvents = makeMatch({
    id: "m-new-ars",
    dateKey: "TODAY",
    homeTeam: {
      id: "new",
      name: "Newcastle",
      shortName: "NEW",
      color: "#241F20",
      score: 1,
      lineup: [{ id: "p-burn", name: "Burn", position: "CB", yellowCards: 1, subOutMinute: 65, isCaptain: true }],
    },
    awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 2 },
    events: [{ id: "ev-1", minute: 19, type: "GOAL", playerId: "p-havertz", playerName: "Havertz", source: "REAL" }],
  });
  const mergedUpcoming = mergePinnedFixturesForToday(
    [upcomingApiNewArs],
    [fixtureWithEvents],
    true,
    "2026-11-22"
  );
  assert.equal(mergedUpcoming.length, 1);
  assert.equal(mergedUpcoming[0].id, "fd-upcoming-na");
  assert.equal(mergedUpcoming[0].events, undefined);
  assert.equal(mergedUpcoming[0].homeTeam.lineup?.[0]?.yellowCards, undefined);
  assert.equal(mergedUpcoming[0].homeTeam.lineup?.[0]?.subOutMinute, undefined);
  assert.equal(mergedUpcoming[0].homeTeam.lineup?.[0]?.isCaptain, true);

  // 2) Future-date AMATCH_FALLBACK strips lineup yellowCards/subOutMinute alongside scores/events
  const liveAMatchWithLineup = makeMatch({
    id: "m-kor-jpn",
    dateKey: "TODAY",
    leagueId: "amatch",
    status: "LIVE",
    minute: 62,
    kickoffTime: "20:00",
    homeTeam: {
      id: "kor",
      name: "대한민국",
      shortName: "KOR",
      color: "#E6002D",
      score: 2,
      lineup: [{ id: "p-park", name: "박용우", position: "DM", yellowCards: 1, subOutMinute: 46, isCaptain: false }],
    },
    awayTeam: { id: "jpn", name: "일본", shortName: "JPN", color: "#00005B", score: 1 },
    events: [{ id: "ev-kj-1", minute: 27, type: "GOAL", playerId: "p-son", playerName: "손흥민", source: "REAL" }],
  });
  const futureAMatch = resolveFetchedMatchesForDate({
    source: "AMATCH_FALLBACK",
    matches: [liveAMatchWithLineup],
    fallbackMatches: [liveAMatchWithLineup],
    fixturePool: [fixtureWithEvents],
    requestedDateStr: "2026-11-25",
    todayStr: "2026-11-22",
  });
  assert.equal(futureAMatch[0].homeTeam.lineup?.[0]?.yellowCards, undefined);
  assert.equal(futureAMatch[0].homeTeam.lineup?.[0]?.subOutMinute, undefined);

  // 3) KST-today late-night kickoff (2026-11-21T17:30:00Z === 2026-11-22 02:30 KST) stays LIVE on 2026-11-22
  const kstMidnightMatch = resolveFetchedMatchesForDate({
    source: "FOOTBALL_DATA_API",
    matches: [
      makeMatch({
        id: "fd-kst-midnight",
        utcDate: "2026-11-21T17:30:00Z",
        status: "LIVE",
        rawStatus: "IN_PLAY",
        minute: 35,
      }),
    ],
    fallbackMatches: [],
    fixturePool: [],
    requestedDateStr: "2026-11-22",
    todayStr: "2026-11-22",
  });
  assert.equal(kstMidnightMatch[0].status, "LIVE");
  assert.equal(resolveMatchClock(kstMidnightMatch[0]).phase, "1H");

  // 4) resolveSyncedMatchFromContext team-pair fallback prefers LIVE match over an earlier past FT match
  const pastFtNewArs = makeMatch({
    id: "fd-old-na",
    utcDate: "2026-05-01T15:00:00Z",
    status: "FT",
    rawStatus: "FINISHED",
    minute: 90,
    homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 0 },
    awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 3 },
  });
  const liveApiNewArs = makeMatch({
    id: "fd-live-na",
    utcDate: "2026-11-22T01:30:00Z",
    status: "LIVE",
    rawStatus: "IN_PLAY",
    minute: 41,
    homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 1 },
    awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 1 },
  });
  const replacedLiveCtx = buildActiveMatchContext(
    makeMatch({ id: "m-new-ars", status: "LIVE", minute: 40 })
  );
  const resolvedLive = resolveSyncedMatchFromContext(replacedLiveCtx, [
    pastFtNewArs,
    liveApiNewArs,
  ]);
  assert.equal(resolvedLive?.id, "fd-live-na");
  assert.equal(resolveMatchClock(resolvedLive).minute, 41);
  assert.equal(resolveMatchScore(resolvedLive).display, "1 : 1");
});

test("future dates and multi-day past dates normalize status/scores cleanly without leaking LIVE state", () => {
  const liveAMatch = makeMatch({
    id: "m-kor-jpn",
    dateKey: "TODAY",
    leagueId: "amatch",
    isInternational: true,
    status: "LIVE",
    minute: 62,
    kickoffTime: "20:00",
    homeTeam: { id: "kor", name: "대한민국", shortName: "KOR", color: "#E6002D", score: 2 },
    awayTeam: { id: "jpn", name: "일본", shortName: "JPN", color: "#00005B", score: 1 },
    events: [{ id: "ev-kj-1", minute: 27, type: "GOAL", playerId: "p-son", playerName: "손흥민", source: "REAL" }],
  });

  const pinnedPool = [
    makeMatch({ id: "m-new-ars", dateKey: "TODAY", leagueId: "epl", minute: 72 }),
    makeMatch({
      id: "m-psg-bar",
      dateKey: "YESTERDAY",
      leagueId: "ucl",
      status: "FT",
      minute: 90,
      homeTeam: { id: "psg", name: "PSG", shortName: "PSG", color: "#004170", score: 2 },
      awayTeam: { id: "bar", name: "Barcelona", shortName: "BAR", color: "#A50044", score: 2 },
    }),
    makeMatch({
      id: "m-tot-mci",
      dateKey: "WEEKEND",
      leagueId: "epl",
      status: "UPCOMING",
      minute: undefined,
      kickoffTime: "21:30",
      homeTeam: { id: "tot", name: "토트넘", shortName: "TOT", color: "#132257" },
      awayTeam: { id: "mci", name: "맨시티", shortName: "MCI", color: "#6CABDD" },
    }),
  ];

  // Future date AMATCH_FALLBACK must never show LIVE scores/minutes or inject today's pinned match
  const futureAMatch = resolveFetchedMatchesForDate({
    source: "AMATCH_FALLBACK",
    matches: [liveAMatch],
    fallbackMatches: pinnedPool,
    fixturePool: pinnedPool,
    requestedDateStr: "2026-11-25",
    todayStr: "2026-11-22",
  });
  assert.equal(futureAMatch.length, 1);
  assert.equal(futureAMatch[0].id, "m-kor-jpn");
  assert.equal(futureAMatch[0].status, "UPCOMING");
  assert.equal(futureAMatch[0].rawStatus, "SCHEDULED");
  assert.equal(futureAMatch[0].minute, undefined);
  assert.equal(futureAMatch[0].homeTeam.score, undefined);
  assert.equal(futureAMatch[0].awayTeam.score, undefined);
  assert.equal(futureAMatch[0].events, undefined);
  assert.equal(resolveMatchClock(futureAMatch[0]).phase, "PRE");
  assert.equal(resolveMatchScore(futureAMatch[0]).display, "vs");

  // Future date UPCOMING card is NOT overwritten by today's LIVE store copy of m-kor-jpn
  const syncedFutureCard = resolveSyncedMatch(futureAMatch[0], [liveAMatch], "2026-11-22");
  assert.equal(resolveMatchClock(syncedFutureCard).phase, "PRE");
  assert.equal(resolveMatchScore(syncedFutureCard).display, "vs");

  // Clicking a player on a future UPCOMING card preserves PRE context even across live ticks
  const futureCtx = buildActiveMatchContext(syncedFutureCard);
  assert.equal(futureCtx.status, "PRE");
  const syncedFutureCtx = syncActiveMatchContext(futureCtx, [liveAMatch]);
  assert.equal(syncedFutureCtx?.status, "PRE");
  const resolvedFutureFromCtx = resolveSyncedMatchFromContext(futureCtx, [liveAMatch]);
  assert.equal(resolveMatchClock(resolvedFutureFromCtx).phase, "PRE");

  // Past date 2 days ago under MOCK_FALLBACK selects YESTERDAY (past) fixtures, never WEEKEND
  const twoDaysAgoMock = resolveFetchedMatchesForDate({
    source: "MOCK_FALLBACK",
    matches: pinnedPool,
    fallbackMatches: pinnedPool,
    fixturePool: pinnedPool,
    requestedDateStr: "2026-11-20",
    todayStr: "2026-11-22",
  });
  assert.equal(twoDaysAgoMock.length, 1);
  assert.equal(twoDaysAgoMock[0].id, "m-psg-bar");
  assert.equal(twoDaysAgoMock[0].status, "FT");

  // Past/future API match for NEW vs ARS on another date must NOT collapse into today's m-new-ars
  const futureApiNewArs = makeMatch({
    id: "fd-77777",
    utcDate: "2026-11-29T15:00:00Z",
    status: "UPCOMING",
    rawStatus: "TIMED",
    minute: undefined,
    homeTeam: { id: "new", name: "Newcastle United", shortName: "NEW", color: "#241F20" },
    awayTeam: { id: "ars", name: "Arsenal FC", shortName: "ARS", color: "#EF0107" },
  });
  assert.equal(isSameMatchFixture(pinnedPool[0], futureApiNewArs, "2026-11-22"), false);
  const todayCardWithFutureStore = resolveSyncedMatch(
    pinnedPool[0],
    [futureApiNewArs],
    "2026-11-22"
  );
  assert.equal(todayCardWithFutureStore.id, "m-new-ars");
  assert.equal(resolveMatchClock(todayCardWithFutureStore).phase, "2H");
});

test("edge-case rawStatuses (POSTPONED, HALF_TIME, AWARDED, 0:0 UPCOMING) and stale/unrelated contexts stay isolated", () => {
  // POSTPONED upcoming match with 0:0 API score must still display PRE / "vs"
  const postponed = makeMatch({
    status: "UPCOMING",
    rawStatus: "POSTPONED",
    minute: undefined,
    kickoffTime: "22:00",
    homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 0 },
    awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 0 },
  });
  assert.equal(resolveMatchClock(postponed).phase, "PRE");
  assert.equal(resolveMatchScore(postponed).hasScore, false);
  assert.equal(resolveMatchScore(postponed).display, "vs");
  assert.equal(buildActiveMatchContext(postponed).status, "PRE");

  // HALF_TIME rawStatus matches HT phase in both resolveMatchClock and buildActiveMatchContext
  const htAlt = makeMatch({ status: "LIVE", rawStatus: "HALF_TIME", minute: 46 });
  assert.equal(resolveMatchClock(htAlt).phase, "HT");
  assert.equal(resolveMatchClock(htAlt).minute, 45);
  assert.equal(buildActiveMatchContext(htAlt).minute, 45);

  // AWARDED with stale minute resolves to FT / minute 90
  const awarded = makeMatch({ status: "LIVE", rawStatus: "AWARDED", minute: 72 });
  assert.equal(resolveMatchClock(awarded).phase, "FT");
  assert.equal(resolveMatchClock(awarded).minute, 90);
  assert.equal(buildActiveMatchContext(awarded).status, "FT");
  assert.equal(buildActiveMatchContext(awarded).minute, 90);

  // Non-null local match (rawStatus: undefined) must NOT inherit stale PAUSED/FINISHED from fallbackContext
  const liveLocal = makeMatch({
    id: "m-new-ars",
    status: "LIVE",
    rawStatus: undefined,
    minute: 72,
    homeTeam: { id: "new", name: "Newcastle", shortName: "NEW", color: "#241F20", score: 1 },
    awayTeam: { id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107", score: 2 },
  });
  const stalePausedCtx = buildActiveMatchContext(
    makeMatch({ id: "fd-other", status: "LIVE", rawStatus: "PAUSED", minute: 45 })
  );
  assert.equal(resolveMatchClock(liveLocal, stalePausedCtx).phase, "2H");
  assert.equal(resolveMatchClock(liveLocal, stalePausedCtx).minute, 72);

  // Unrelated activeMatchContext (PSG vs BAR) must NOT hijack Arsenal player resolution
  const psgBarFt = makeMatch({
    id: "m-psg-bar",
    status: "FT",
    rawStatus: "FINISHED",
    minute: 90,
    homeTeam: { id: "psg", name: "PSG", shortName: "PSG", color: "#004170", score: 2 },
    awayTeam: { id: "bar", name: "Barcelona", shortName: "BAR", color: "#A50044", score: 1 },
  });
  const resolvedForArsPlayer = resolveMatchForPlayerView({
    player: makePlayer({ matchId: "m-new-ars", teamId: "ars", teamShort: "ARS", teamName: "Arsenal" }),
    storeMatches: [liveLocal, psgBarFt],
    activeMatchContext: buildActiveMatchContext(psgBarFt),
  });
  assert.equal(resolvedForArsPlayer?.id, "m-new-ars");
  assert.equal(resolveMatchClock(resolvedForArsPlayer).phase, "2H");

  // Unmatched player (no match and no fallbackContext) must never fabricate LIVE
  const emptyClock = resolveMatchClock(undefined, null);
  assert.equal(emptyClock.status, "UPCOMING");
  assert.equal(emptyClock.phase, "PRE");
  assert.equal(emptyClock.isLive, false);
  assert.equal(emptyClock.isUpcoming, true);
  assert.equal(emptyClock.chartLabel, "경기 예정 없음");

  // Confirmed non-dummy lineup excludes static teammate not in squad (e.g. p-saka vs m-new-ars)
  const confirmedNewArs = makeMatch({
    id: "m-new-ars",
    status: "LIVE",
    minute: 72,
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
      lineup: [{ id: "p-ars-odegaard", name: "Ødegaard", position: "CAM", shirtNumber: 8 }],
      bench: [{ id: "p-ars-saliba", name: "William Saliba", position: "CB", shirtNumber: 2 }],
    },
  });
  const sakaUnmatched = makePlayer({
    id: "p-saka",
    name: "부카요 사카",
    englishName: "Bukayo Saka",
    matchId: "m-tot-ars",
    teamId: "ars",
    teamName: "Arsenal",
    teamShort: "ARS",
  });
  const odegaardInLineup = makePlayer({
    id: "p-odegaard",
    name: "마르틴 외데고르",
    englishName: "Martin Odegaard",
    matchId: "m-tot-ars",
    teamId: "ars",
    teamName: "Arsenal",
    teamShort: "ARS",
  });
  assert.equal(isPlayerExcludedByConfirmedLineup(sakaUnmatched, confirmedNewArs), true);
  assert.equal(isPlayerExcludedByConfirmedLineup(odegaardInLineup, confirmedNewArs), false);
  assert.equal(
    resolveMatchForPlayerView({ player: sakaUnmatched, storeMatches: [confirmedNewArs] }),
    undefined
  );
  assert.equal(
    resolveMatchForPlayerView({ player: odegaardInLineup, storeMatches: [confirmedNewArs] })?.id,
    "m-new-ars"
  );

  // resolveActiveTodayMatches isolates todayMatches once hydrated
  assert.deepEqual(resolveActiveTodayMatches([psgBarFt], [confirmedNewArs], true), [confirmedNewArs]);
  assert.deepEqual(resolveActiveTodayMatches([psgBarFt], [], false), [psgBarFt]);

  // Canonical league display order: EPL -> La Liga -> Bundesliga -> Serie A -> Ligue 1 -> A-Match -> others
  const leagueSample = ["amatch", "cl", "fl1", "sa", "bl1", "pd", "pl-2021", "ded"];
  const sortedLeagues = [...leagueSample].sort(
    (a, b) => getLeagueDisplayOrder(a) - getLeagueDisplayOrder(b)
  );
  assert.deepEqual(sortedLeagues, [
    "pl-2021",
    "pd",
    "bl1",
    "sa",
    "fl1",
    "amatch",
    "cl",
    "ded",
  ]);

  // Disambiguate foreign leagues named "Premier League" / "Serie A" / "Ligue 1" (e.g. Egypt af-league-233)
  assert.deepEqual(
    formatDisplayLeagueMeta("af-league-233", "Premier League", "Egypt"),
    { leagueName: "이집트 프리미어리그", leagueCountry: "이집트" }
  );
  assert.deepEqual(
    formatDisplayLeagueMeta("pl-2021", "프리미어리그", "잉글랜드"),
    { leagueName: "프리미어리그", leagueCountry: "잉글랜드" }
  );
  assert.deepEqual(
    formatDisplayLeagueMeta("af-league-71", "Serie A", "Brazil"),
    { leagueName: "브라질 세리에 A", leagueCountry: "브라질" }
  );
  assert.deepEqual(
    formatDisplayLeagueMeta("af-league-103", "Eliteserien", "Norway"),
    { leagueName: "Eliteserien", leagueCountry: "노르웨이" }
  );
  // Demo Serie A (`serie`) matches real API (`sa`), and generic foreign leagues avoid mixed Korean/English
  assert.deepEqual(
    formatDisplayLeagueMeta("serie", "세리에 A", "이탈리아"),
    { leagueName: "세리에 A", leagueCountry: "이탈리아" }
  );
  assert.equal(getLeagueDisplayOrder("serie"), 4);
  assert.deepEqual(
    formatDisplayLeagueMeta("af-league-330", "Premier League", "Kuwait"),
    { leagueName: "쿠웨이트 프리미어리그", leagueCountry: "쿠웨이트" }
  );
  assert.deepEqual(
    formatDisplayLeagueMeta("af-league-197", "Super League", "Greece"),
    { leagueName: "그리스 슈퍼리그", leagueCountry: "그리스" }
  );
  assert.deepEqual(
    formatDisplayLeagueMeta("af-league-999", "Premier League", "Curacao"),
    { leagueName: "Curacao Premier League", leagueCountry: "Curacao" }
  );

  // Updated club canonical aliases match Korean, English, and API-generated TLAs
  assert.equal(canonicalizeTeamKey({ id: "", name: "아틀레티코 마드리드", shortName: "" }), "ATM");
  assert.equal(canonicalizeTeamKey({ id: "", name: "나폴리", shortName: "" }), "NAP");
  assert.equal(canonicalizeTeamKey({ id: "", name: "로스앤젤레스 FC", shortName: "" }), "LAFC");
  assert.equal(canonicalizeTeamKey({ id: "", name: "아인트라흐트 프랑크푸르트", shortName: "" }), "SGE");
  assert.equal(canonicalizeTeamKey({ id: "", name: "Tokyo Verdy", shortName: "TOK" }), "VER");
  assert.equal(canonicalizeTeamKey({ id: "", name: "도쿄 베르디", shortName: "VER" }), "VER");
  assert.equal(canonicalizeTeamKey({ id: "", name: "Shimizu S-Pulse", shortName: "SHI" }), "SSP");
  assert.equal(canonicalizeTeamKey({ id: "", name: "시미즈 에스펄스", shortName: "SSP" }), "SSP");
  assert.equal(canonicalizeTeamKey({ id: "", name: "Daejeon Citizen", shortName: "DAE" }), "DHC");
  assert.equal(canonicalizeTeamKey({ id: "", name: "대전 하나 시티즌", shortName: "DHC" }), "DHC");
});

// 2026-12-14 00:41 KST; a 23:00 KST kickoff on 12-13 is 14:00 UTC.
const AFTER_MIDNIGHT_KST_MS = Date.parse("2026-12-13T15:41:00Z");
const LATE_KICKOFF_UTC = "2026-12-13T14:00:00Z";

test("finalizePastMatches keeps a late kickoff running past midnight LIVE but still finalizes stale past matches", () => {
  const lateLive = makeMatch({ id: "af-late", utcDate: LATE_KICKOFF_UTC });
  const staleLive = makeMatch({ id: "af-stale", utcDate: "2026-12-12T14:00:00Z" });
  const [late, stale] = finalizePastMatches(
    [lateLive, staleLive],
    "2026-12-13",
    "2026-12-14",
    true,
    AFTER_MIDNIGHT_KST_MS
  );
  assert.equal(late.status, "LIVE");
  assert.equal(late.minute, 62);
  assert.equal(stale.status, "FT");

  const fourHoursLater = AFTER_MIDNIGHT_KST_MS + 4 * 60 * 60 * 1000;
  const [expired] = finalizePastMatches([lateLive], "2026-12-13", "2026-12-14", true, fourHoursLater);
  assert.equal(expired.status, "FT");
});

test("resolveFetchedMatchesForDate keeps a previous-day carryover match LIVE on today's list", () => {
  const carryover = makeMatch({ id: "af-late", utcDate: LATE_KICKOFF_UTC });
  const resolved = resolveFetchedMatchesForDate({
    source: "API_FOOTBALL",
    matches: [carryover],
    fallbackMatches: [],
    fixturePool: [],
    requestedDateStr: "2026-12-14",
    todayStr: "2026-12-14",
    nowMs: AFTER_MIDNIGHT_KST_MS,
  });
  const late = resolved.find((m) => m.id === "af-late");
  assert.equal(late?.status, "LIVE");
  assert.equal(late?.minute, 62);
});

test("previous-day carryover is pulled only for today's list during the early KST hours", () => {
  assert.equal(shouldIncludePreviousDayCarryover("2026-12-14", "2026-12-14", AFTER_MIDNIGHT_KST_MS), true);
  assert.equal(shouldIncludePreviousDayCarryover("2026-12-13", "2026-12-14", AFTER_MIDNIGHT_KST_MS), false);
  const noonKst = Date.parse("2026-12-14T03:00:00Z");
  assert.equal(shouldIncludePreviousDayCarryover("2026-12-14", "2026-12-14", noonKst), false);
});

test("selectOvernightCarryoverMatches keeps live and recent kickoffs from the previous day", () => {
  const selected = selectOvernightCarryoverMatches(
    [
      makeMatch({ id: "af-live", utcDate: "2026-12-13T09:00:00Z" }),
      makeMatch({ id: "af-recent-ft", status: "FT", utcDate: LATE_KICKOFF_UTC }),
      makeMatch({ id: "af-early-ft", status: "FT", utcDate: "2026-12-13T06:00:00Z" }),
    ],
    AFTER_MIDNIGHT_KST_MS
  );
  assert.deepEqual(selected.map((m) => m.id), ["af-live", "af-recent-ft"]);
});

test("extrapolateProviderMinute advances a live provider minute by wall-clock time and holds at the half's end", () => {
  const synced = Date.parse("2026-12-13T15:41:00Z");
  const secondHalf = makeMatch({ id: "af-1", rawStatus: "2H", minute: 57, providerMinute: 57, clockSyncedAtMs: synced });
  assert.equal(extrapolateProviderMinute(secondHalf, synced + 30_000), 57);
  assert.equal(extrapolateProviderMinute(secondHalf, synced + 10 * 60_000), 67);
  assert.equal(extrapolateProviderMinute(secondHalf, synced + 60 * 60_000), 90);

  const firstHalf = makeMatch({ id: "af-2", rawStatus: "1H", minute: 40, providerMinute: 40, clockSyncedAtMs: synced });
  assert.equal(extrapolateProviderMinute(firstHalf, synced + 20 * 60_000), 45);

  const stoppage = makeMatch({ id: "af-3", rawStatus: "2H", minute: 93, providerMinute: 93, clockSyncedAtMs: synced });
  assert.equal(extrapolateProviderMinute(stoppage, synced + 5 * 60_000), 93);
});

test("a match without a running clock has its own label, and its minute stands still", () => {
  const synced = Date.parse("2026-12-13T15:41:00Z");
  for (const [rawStatus, minute, cardLabel] of [
    ["SUSPENDED", 30, "경기 중단"],
    ["ET", 95, "연장전"],
    ["BT", 90, "연장 휴식"],
    ["P", 95, "승부차기"],
    ["LIVE", 30, "전반 30'"],
  ] as const) {
    const match = makeMatch({ id: "af-1", rawStatus, minute, providerMinute: minute, clockSyncedAtMs: synced });
    const clock = resolveMatchClock(match);
    assert.equal(clock.cardLabel, cardLabel);
    assert.deepEqual([clock.status, clock.isLive, clock.isHalfTime, clock.minute], ["LIVE", true, false, minute]);
    assert.equal(extrapolateProviderMinute(match, synced + 10 * 60_000), minute, rawStatus);
  }
});

const FACTS: PricingFacts = {
  scoringTimeline: [],
  events: [],
  score: { home: 0, away: 0 },
  clock: { phase: "1H", minute: 30 },
};

test("stampProviderClock turns the age of a halt into the client's own time", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const response = makeMatch({ id: "af-1", rawStatus: "1H", minute: 30, dataAgeMs: 2_000, haltAgeMs: 5_000 });
  for (const nowMs of [t0, t0 + 10 * 60_000, t0 - 10 * 60_000]) {
    assert.equal(stampProviderClock(response, undefined, nowMs).haltedAtMs, nowMs - 5_000);
  }
  const halted = stampProviderClock(response, undefined, t0);
  const listed = stampProviderClock(makeMatch({ id: "af-1", rawStatus: "1H", minute: 30 }), halted, t0 + 1_000);
  assert.equal(listed.haltedAtMs, t0 - 5_000, "a response without a detail does not end a halt");
  const withoutFacts = makeMatch({ id: "af-1", rawStatus: "1H", minute: 30, dataAgeMs: 0 });
  assert.equal(
    stampProviderClock(withoutFacts, halted, t0 + 24_999).haltedAtMs,
    t0 - 5_000,
    "without facts a response cannot know whether the halt is over"
  );
  assert.equal(
    "haltedAtMs" in stampProviderClock(withoutFacts, halted, t0 + 25_000),
    false,
    "a halt lasts 30 seconds"
  );
  const later = stampProviderClock({ ...withoutFacts, pricingFacts: FACTS }, halted, t0 + 1_000);
  assert.equal("haltedAtMs" in later, false, "the server knows of no halt any more");
  const halfTime = makeMatch({ id: "af-1", rawStatus: "HT", minute: 45, dataAgeMs: 0, haltAgeMs: 1_000 });
  assert.equal(stampProviderClock(halfTime, halted, t0 + 1_000).haltedAtMs, t0);
});

test("stampProviderClock never moves a shown clock back for an older cached snapshot", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const first = stampProviderClock(makeMatch({ id: "af-1", rawStatus: "2H", minute: 80 }), undefined, t0);
  assert.equal(first.providerMinute, 80);
  assert.equal(first.clockSyncedAtMs, t0);

  // Five minutes later a cached snapshot still says 82'; the shown clock (85') wins.
  const stale = stampProviderClock(makeMatch({ id: "af-1", rawStatus: "2H", minute: 82 }), first, t0 + 5 * 60_000);
  assert.equal(stale.minute, 85);
  assert.equal(stale.clockSyncedAtMs, t0);

  // A fresher snapshot ahead of the shown clock resets the base.
  const fresh = stampProviderClock(makeMatch({ id: "af-1", rawStatus: "2H", minute: 87 }), first, t0 + 5 * 60_000);
  assert.equal(fresh.providerMinute, 87);
  assert.equal(fresh.clockSyncedAtMs, t0 + 5 * 60_000);
});

test("stampProviderClock counts the age of the data from the moment it is received", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const response = makeMatch({ id: "af-1", rawStatus: "1H", minute: 30, dataAgeMs: 2 * 60_000 });
  for (const deviceErrorMs of [0, 10 * 60_000, -10 * 60_000]) {
    const nowMs = t0 + deviceErrorMs;
    const stamped = stampProviderClock(response, undefined, nowMs);
    assert.equal(stamped.clockSyncedAtMs, nowMs - 2 * 60_000);
    assert.equal(stamped.providerMinute, 30);
    assert.equal(stamped.minute, 32);
    assert.equal(extrapolateProviderMinute(stamped, nowMs + 60_000), 33);
  }

  const beforeHalfTime = makeMatch({ id: "af-2", rawStatus: "1H", minute: 44, dataAgeMs: 5 * 60_000 });
  assert.equal(stampProviderClock(beforeHalfTime, undefined, t0).minute, 45);

  const withoutAge = stampProviderClock(makeMatch({ id: "af-3", rawStatus: "1H", minute: 30 }), undefined, t0);
  assert.equal(withoutAge.minute, 30);
  assert.equal(withoutAge.clockSyncedAtMs, t0);
});

test("stampProviderClock compares the minute a response stands for now with the shown one", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const shown = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "2H", minute: 60, dataAgeMs: 0 }),
    undefined,
    t0
  );

  const older = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "2H", minute: 58, dataAgeMs: 2 * 60_000 }),
    shown,
    t0 + 10_000
  );
  assert.equal(older.minute, 60);
  assert.equal(older.clockSyncedAtMs, t0);

  // 60' read three minutes ago stands for 63', ahead of the 62' shown from a list without an age.
  const listed = stampProviderClock(makeMatch({ id: "af-1", rawStatus: "2H", minute: 60 }), undefined, t0);
  const ahead = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "2H", minute: 60, dataAgeMs: 3 * 60_000 }),
    listed,
    t0 + 2 * 60_000
  );
  assert.equal(ahead.minute, 63);
  assert.equal(ahead.clockSyncedAtMs, t0 - 60_000);
});

test("a response known to be older never replaces what a newer one said", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const respond = (dataAgeMs: number | undefined, overrides: Partial<Match>) =>
    makeMatch({ id: "af-1", ...overrides, ...(dataAgeMs === undefined ? {} : { dataAgeMs }) });
  const withHomeScore = (score: number) => ({ homeTeam: { ...makeMatch().homeTeam, score } });

  const started = stampProviderClock(respond(0, { rawStatus: "1H", minute: 10 }), undefined, t0);
  const beforeKickoff = respond(120_000, { status: "UPCOMING", rawStatus: "SCHEDULED", minute: undefined });
  assert.equal(stampProviderClock(beforeKickoff, started, t0 + 10_000), started);

  const scored = stampProviderClock(
    respond(0, { rawStatus: "1H", minute: 40, ...withHomeScore(1) }),
    undefined,
    t0
  );
  const beforeGoal = respond(180_000, { rawStatus: "1H", minute: 38, ...withHomeScore(0) });
  assert.equal(stampProviderClock(beforeGoal, scored, t0 + 10_000), scored);

  const finished = stampProviderClock(
    respond(0, { status: "FT", rawStatus: "FINISHED", minute: undefined }),
    undefined,
    t0
  );
  const beforeEnd = respond(60_000, { rawStatus: "2H", minute: 90 });
  assert.equal(stampProviderClock(beforeEnd, finished, t0 + 10_000), finished);

  // The age stays known after a list without one, and after a minute that is not ahead.
  const secondHalf = stampProviderClock(respond(0, { rawStatus: "2H", minute: 46 }), undefined, t0);
  const halfTime = respond(120_000, { rawStatus: "HT", minute: 45 });
  const listed = stampProviderClock(respond(undefined, { rawStatus: "2H", minute: 46 }), secondHalf, t0 + 10_000);
  assert.equal(stampProviderClock(halfTime, listed, t0 + 20_000), listed);
  const sameMinute = stampProviderClock(respond(0, { rawStatus: "2H", minute: 46 }), secondHalf, t0 + 10_000);
  const between = respond(5_000, { rawStatus: "2H", minute: 46, ...withHomeScore(0) });
  assert.equal(stampProviderClock(between, sameMinute, t0 + 10_000), sameMinute);
});

test("a response that looks older by network jitter still brings the details that are missing", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const base = makeMatch({ id: "af-1", rawStatus: "1H", minute: 30, usesDummyLineup: true });
  const withScore = (score: number) => ({ ...base.homeTeam, score });
  const shown = stampProviderClock(
    { ...base, homeTeam: withScore(1), dataAgeMs: 1_000 },
    undefined,
    t0
  );
  const lineup = [{ id: 1, name: "Keeper", position: "GK" }];
  const bench = [{ id: 2, name: "Reserve", position: "CM" }];
  const events = [{ id: "e1", minute: 12, type: "YELLOW_CARD" as const, playerName: "Keeper" }];
  const rates = referenceRates();
  const detail: Match = {
    ...base,
    minute: 29,
    usesDummyLineup: false,
    detailFetched: true,
    homeTeam: { ...withScore(0), lineup, bench },
    awayTeam: { ...base.awayTeam, lineup, bench },
    events,
    pricingFacts: FACTS,
    pricingRates: rates,
    stoppagePlayed: { firstHalf: 2 },
    dataAgeMs: 1_020,
  };
  const merged = stampProviderClock(detail, shown, t0);
  assert.deepEqual(merged.homeTeam, { ...withScore(1), lineup, bench }, "the newer score stays");
  assert.deepEqual(merged.awayTeam.bench, bench);
  assert.deepEqual(merged.events, events);
  assert.equal(merged.pricingFacts, FACTS);
  assert.equal(merged.pricingRates, rates);
  assert.deepEqual(merged.stoppagePlayed, { firstHalf: 2 });
  assert.equal(merged.detailFetched, true);
  assert.equal(merged.usesDummyLineup, false);
  for (const key of ["minute", "providerMinute", "clockSyncedAtMs", "dataAtMs", "rawStatus"] as const) {
    assert.equal(merged[key], shown[key], key);
  }
  assert.equal(stampProviderClock(detail, merged, t0), merged, "nothing is missing any more");
});

test("facts of a score that is being checked keep that mark when they are filled in", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const shown = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "1H", minute: 30, dataAgeMs: 0 }),
    undefined,
    t0
  );
  const checking = makeMatch({
    id: "af-1",
    rawStatus: "1H",
    minute: 30,
    pricingFacts: FACTS,
    isScoreSettling: true,
    dataAgeMs: 20,
  });
  const merged = stampProviderClock(checking, shown, t0);
  assert.equal(merged.pricingFacts, FACTS);
  assert.equal(merged.isScoreSettling, true);
});

test("an older response fills in nothing that the newer one contradicts", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const respond = (dataAgeMs: number, overrides: Partial<Match>) =>
    makeMatch({ id: "af-1", ...overrides, dataAgeMs });
  const goal = [{ id: "g1", minute: 20, type: "GOAL" as const, playerName: "Scorer" }];

  // The newer detail says that there are no events: the goal was taken back.
  const cancelled = stampProviderClock(
    respond(0, { rawStatus: "1H", minute: 30, detailFetched: true, events: [] }),
    undefined,
    t0
  );
  assert.equal(
    stampProviderClock(respond(5_000, { rawStatus: "1H", minute: 30, events: goal }), cancelled, t0),
    cancelled
  );
  // Facts of a running match would end a finished one at the minute they are from.
  const finished = stampProviderClock(
    respond(0, { status: "FT", rawStatus: "FINISHED", minute: undefined }),
    undefined,
    t0
  );
  assert.equal(
    stampProviderClock(respond(5_000, { rawStatus: "2H", minute: 88, pricingFacts: FACTS }), finished, t0),
    finished
  );
  // Nor may its lineups and events, which would close the match without the last minutes
  // and keep the page from loading the finished detail.
  const lineup = [{ id: 1, name: "Keeper", position: "GK" }];
  const late = respond(5_000, {
    rawStatus: "2H",
    minute: 88,
    usesDummyLineup: false,
    events: goal,
    pricingRates: referenceRates(),
  });
  late.homeTeam = { ...late.homeTeam, lineup };
  assert.equal(stampProviderClock(late, finished, t0), finished);
  // Before kickoff an empty lineup was final only for that status.
  const started = stampProviderClock(respond(0, { rawStatus: "1H", minute: 1 }), undefined, t0);
  const beforeKickoff = respond(60_000, {
    status: "UPCOMING",
    rawStatus: "SCHEDULED",
    minute: undefined,
    detailFetched: true,
  });
  assert.equal(stampProviderClock(beforeKickoff, started, t0), started);
});

test("a finished match of a list takes the detail that only the store has", () => {
  const lineup = [{ id: 1, name: "Keeper", position: "GK" }];
  const listed = makeMatch({
    id: "af-1",
    status: "FT",
    rawStatus: "FINISHED",
    usesDummyLineup: true,
  });
  const stored: Match = {
    ...listed,
    usesDummyLineup: false,
    detailFetched: true,
    homeTeam: { ...listed.homeTeam, lineup },
    pricingFacts: { ...FACTS, clock: { phase: "FT", minute: 90 } },
  };
  const shown = resolveSyncedMatch(listed, [stored]);
  assert.deepEqual(shown.homeTeam.lineup, lineup);
  assert.equal(shown.detailFetched, true);
  assert.equal(shown.pricingFacts, stored.pricingFacts);
  assert.equal(resolveSyncedMatch(stored, [listed]), stored, "and keeps its own");
  const running = { ...stored, status: "LIVE" as const, rawStatus: "2H" };
  assert.equal(resolveSyncedMatch(listed, [running]), listed, "a finished match never runs again");
});

test("of two finished versions of a real match the newer one is shown", async () => {
  const { computeMatchPlayerSync } = await import("../src/store/slices/syncMatchPlayers.ts");
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const lineup = [{ id: 1, name: "Keeper", position: "GK" }];
  const finished = (score: number, dataAtMs?: number): Match => {
    const match = makeMatch({ id: "af-1", status: "FT", rawStatus: "FINISHED", dataAtMs });
    return { ...match, homeTeam: { ...match.homeTeam, score } };
  };
  const listed = finished(1, t0);
  listed.homeTeam.lineup = lineup;
  const corrected = resolveSyncedMatch(listed, [finished(2, t0 + 1)]);
  assert.equal(corrected.homeTeam.score, 2);
  assert.deepEqual(corrected.homeTeam.lineup, lineup, "with the details that only the older one has");
  for (const stored of [finished(2, t0 - 1), finished(2, t0), finished(2)]) {
    assert.equal(resolveSyncedMatch(listed, [stored]).homeTeam.score, 1);
  }

  const patch = computeMatchPlayerSync({
    incomingMatches: [{ ...finished(2), dataAgeMs: 0 }],
    players: [],
    playerPrices: {},
    matches: [listed],
    todayMatches: [listed],
    activeMatchContext: null,
    todayStr: "2026-12-14",
    nowMs: t0 + 60_000,
  });
  assert.equal(patch?.todayMatches?.[0].homeTeam.score, 2);
});

test("a running match keeps the lineups that only its own request brought", () => {
  const lineup = [{ id: 1, name: "Keeper", position: "GK" }];
  const stored = makeMatch({ id: "af-1", rawStatus: "2H", minute: 80, usesDummyLineup: true });
  const fetched: Match = {
    ...stored,
    minute: 78,
    usesDummyLineup: false,
    detailFetched: true,
    homeTeam: { ...stored.homeTeam, lineup },
  };
  const shown = resolveSyncedMatch(fetched, [stored]);
  assert.deepEqual(shown.homeTeam.lineup, lineup);
  assert.equal(shown.detailFetched, true, "so that the page does not ask for it again");
  assert.equal(shown.usesDummyLineup, false);
  assert.equal(shown.minute, 80, "the clock stays that of the store");
});

test("a device clock that is set back does not freeze a match", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const shown = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "1H", minute: 30, dataAgeMs: 0 }),
    undefined,
    t0
  );
  const later = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "1H", minute: 33, dataAgeMs: 0 }),
    shown,
    t0 - 60 * 60_000
  );
  assert.equal(later.minute, 33);
});

test("an older response changes neither the match nor the players' events", async () => {
  const { computeMatchPlayerSync } = await import("../src/store/slices/syncMatchPlayers.ts");
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const respond = (dataAgeMs: number, isAfterGoal: boolean) => {
    const base = makeMatch({ id: "af-77", rawStatus: "2H", minute: 80, utcDate: LATE_KICKOFF_UTC, dataAgeMs });
    return asProviderMatch({
      ...base,
      homeTeam: { ...base.homeTeam, score: isAfterGoal ? 2 : 1 },
      awayTeam: { ...base.awayTeam, lineup: [{ id: 37127, name: "Martin Odegaard", position: "CAM" }] },
      events: isAfterGoal
        ? [{ id: "g1", minute: 79, type: "GOAL" as const, playerId: "37127", playerName: "Martin Odegaard" }]
        : [],
    });
  };
  const sync = (incoming: Match, nowMs: number, stored?: ReturnType<typeof computeMatchPlayerSync>) =>
    computeMatchPlayerSync({
      incomingMatches: [incoming],
      players: stored?.players ?? [makePlayer({ matchId: "af-77" })],
      playerPrices: stored?.playerPrices ?? {},
      matches: stored?.matches ?? [],
      todayMatches: stored?.todayMatches ?? [],
      activeMatchContext: null,
      todayStr: "2026-12-14",
      nowMs,
    });

  const afterGoal = sync(respond(0, true), t0);
  assert.equal(afterGoal?.players?.[0].events?.length, 1);
  assert.equal(sync(respond(60_000, false), t0 + 10_000, afterGoal), null);
});

test("the store keeps that a detail without lineups was fetched", async () => {
  const { computeMatchPlayerSync } = await import("../src/store/slices/syncMatchPlayers.ts");
  const stored = makeMatch({
    id: "af-78",
    status: "UPCOMING",
    rawStatus: "SCHEDULED",
    minute: undefined,
    utcDate: LATE_KICKOFF_UTC,
    usesDummyLineup: true,
  });
  const patch = computeMatchPlayerSync({
    incomingMatches: [{ ...stored, detailFetched: true }],
    players: [],
    playerPrices: {},
    matches: [stored],
    todayMatches: [stored],
    activeMatchContext: null,
    todayStr: "2026-12-14",
  });
  assert.equal(patch?.matches?.[0].detailFetched, true);
  assert.equal(patch?.todayMatches?.[0].detailFetched, true);
});

test("an older response from an earlier phase leaves the stored match as it is", () => {
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const secondHalf = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "2H", minute: 46, dataAgeMs: 1_000 }),
    undefined,
    t0
  );
  const halfTime = (dataAgeMs?: number) =>
    makeMatch({ id: "af-1", rawStatus: "HT", minute: 45, ...(dataAgeMs === undefined ? {} : { dataAgeMs }) });

  assert.equal(stampProviderClock(halfTime(90_000), secondHalf, t0 + 10_000), secondHalf);

  // A newer phase is accepted, and so is one whose age is not known on both sides.
  const firstHalf = stampProviderClock(
    makeMatch({ id: "af-1", rawStatus: "1H", minute: 45, dataAgeMs: 60_000 }),
    undefined,
    t0
  );
  assert.equal(stampProviderClock(halfTime(0), firstHalf, t0 + 10_000).rawStatus, "HT");
  const stoppage = stampProviderClock(makeMatch({ id: "af-1", rawStatus: "1H", minute: 48 }), undefined, t0);
  const restarted = makeMatch({ id: "af-1", rawStatus: "2H", minute: 46 });
  assert.equal(stampProviderClock(restarted, stoppage, t0 + 10_000).minute, 46);
  assert.equal(stampProviderClock(halfTime(), secondHalf, t0 + 10_000).rawStatus, "HT");
  const listed = stampProviderClock(makeMatch({ id: "af-1", rawStatus: "1H", minute: 44 }), undefined, t0);
  assert.equal(stampProviderClock(halfTime(30_000), listed, t0 + 10_000).rawStatus, "HT");
});

test("the store follows the settling state of a match when nothing else changes", async () => {
  const { computeMatchPlayerSync } = await import("../src/store/slices/syncMatchPlayers.ts");
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const sync = (stored: Match, incoming: Match, nowMs: number) =>
    computeMatchPlayerSync({
      incomingMatches: [incoming],
      players: [],
      playerPrices: {},
      matches: [stored],
      todayMatches: [stored],
      activeMatchContext: null,
      todayStr: "2026-12-14",
      nowMs,
    });
  const response = makeMatch({
    id: "af-77",
    rawStatus: "2H",
    minute: 80,
    utcDate: LATE_KICKOFF_UTC,
    dataAgeMs: 0,
  });
  const settled = stampProviderClock(response, undefined, t0);
  const settling = { ...settled, isScoreSettling: true };

  const cleared = sync(settling, { ...response, dataAgeMs: 10_000 }, t0 + 10_000);
  assert.equal(cleared?.matches?.length, 1);
  assert.equal(cleared?.matches?.[0].isScoreSettling, undefined);
  assert.equal(cleared?.todayMatches?.[0].isScoreSettling, undefined);

  const started = sync(settled, { ...response, isScoreSettling: true }, t0 + 10_000);
  assert.equal(started?.matches?.[0].isScoreSettling, true);
  assert.equal(started?.todayMatches?.[0].isScoreSettling, true);

  assert.equal(sync(settled, { ...response, dataAgeMs: 10_000 }, t0 + 10_000), null);
});

test("a player's own fixture gives way only to a running real match that lists the player", () => {
  const lineup = [{ id: "7", name: "Bukayo Saka", position: "RW" }];
  const listed = (overrides: Partial<Match>): Match => {
    const match = makeMatch({ rawStatus: "2H", minute: 60, ...overrides });
    return { ...match, awayTeam: { ...match.awayTeam, lineup } };
  };
  const player = makePlayer({ id: "p-saka", name: "Bukayo Saka", englishName: "Bukayo Saka", teamId: "ars", teamName: "Arsenal", teamShort: "ARS", matchId: "own" });
  const pick = (...storeMatches: Match[]) =>
    resolveMatchForPlayerView({ player, storeMatches })?.id;
  const upcoming = (id: string) => listed({ id, status: "UPCOMING", rawStatus: "TIMED", minute: undefined });

  assert.equal(pick(upcoming("own"), listed({ id: "af-2" })), "af-2");
  assert.equal(pick(listed({ id: "own" }), listed({ id: "af-2" })), "own", "both run");
  assert.equal(pick(upcoming("own"), listed({ id: "m-2" })), "own", "a demo match");
  assert.equal(
    pick(upcoming("own"), makeMatch({ id: "af-2", rawStatus: "2H", minute: 60 })),
    "own",
    "no lineup"
  );
});

test("the market badge shows the age of real data and a countdown for demo matches only", () => {
  const nowMs = Date.UTC(2026, 11, 31, 20);
  const live = (id: string, ageSec?: number): Match =>
    makeMatch({
      id,
      status: "LIVE",
      rawStatus: "2H",
      minute: 60,
      ...(ageSec !== undefined ? { dataAtMs: nowMs - ageSec * 1000 } : {}),
    });
  const badge = (matches: Match[]) => describeMarketUpdate(matches, 7, nowMs);
  assert.equal(badge([live("af-1", 95), live("af-2", 12)]), "12초 전");
  assert.equal(badge([live("af-1", 99)]), "99초 전");
  assert.equal(badge([live("af-1", 125)]), "2분 전");
  assert.equal(badge([live("af-1", -3)]), "0초 전");
  // A finished match and one whose age is unknown say nothing about the running market.
  assert.equal(badge([{ ...live("af-1", 5), status: "FT", rawStatus: "FINISHED" }]), null);
  assert.equal(badge([live("af-1")]), null);
  assert.equal(badge([]), null);
  assert.equal(badge([live("m-demo")]), "7s");
});

test("hasLiveApiMatch polls only for real matches that are live or past kickoff", () => {
  const now = Date.parse("2026-12-13T15:41:00Z");
  assert.equal(hasLiveApiMatch([makeMatch({ id: "m-demo-live" })], now), false);
  assert.equal(hasLiveApiMatch([makeMatch({ id: "af-1" })], now), true);
  assert.equal(hasLiveApiMatch([makeMatch({ id: "af-2", status: "FT" })], now), false);
  const kickedOff = makeMatch({ id: "af-3", status: "UPCOMING", minute: undefined, utcDate: "2026-12-13T15:30:00Z" });
  const later = makeMatch({ id: "af-4", status: "UPCOMING", minute: undefined, utcDate: "2026-12-13T18:00:00Z" });
  assert.equal(hasLiveApiMatch([kickedOff], now), true);
  assert.equal(hasLiveApiMatch([later], now), false);
});

test("a refreshed provider snapshot updates the stored score and today's card", async () => {
  const { computeMatchPlayerSync } = await import("../src/store/slices/syncMatchPlayers.ts");
  const t0 = Date.parse("2026-12-13T15:41:00Z");
  const stored = stampProviderClock(
    makeMatch({ id: "af-77", rawStatus: "2H", minute: 80, utcDate: LATE_KICKOFF_UTC }),
    undefined,
    t0
  );
  const refreshed = makeMatch({
    id: "af-77",
    rawStatus: "2H",
    minute: 82,
    utcDate: LATE_KICKOFF_UTC,
    homeTeam: { ...stored.homeTeam, score: 2 },
  });
  const patch = computeMatchPlayerSync({
    incomingMatches: [refreshed],
    players: [],
    playerPrices: {},
    matches: [stored],
    todayMatches: [stored],
    activeMatchContext: null,
    todayStr: "2026-12-14",
    nowMs: t0 + 2 * 60_000 + 30_000,
  });
  assert.equal(patch?.matches?.[0].homeTeam.score, 2);
  assert.equal(patch?.todayMatches?.[0].homeTeam.score, 2);
  assert.equal(patch?.matches?.[0].minute, 82);
});

test("findStorePlayerIndex maps a pitch player listed in a second fixture to the one stored player", async () => {
  const { findStorePlayerIndex } = await import("../src/lib/lineupStatus.ts");
  const stored = [
    makePlayer({ id: "p-che-neto", name: "Pedro Neto", matchId: "m-por-nor" }),
    makePlayer({ id: "p-che-palmer", name: "Cole Palmer", matchId: "m-che-mun" }),
  ];
  assert.equal(findStorePlayerIndex(stored, { id: "p-che-neto", name: "Pedro Neto" }), 0);
  assert.equal(findStorePlayerIndex(stored, { id: "af-p-777", name: "Pedro Neto" }), 0);
  assert.equal(findStorePlayerIndex(stored, { id: "pitch-che-11", name: "Pedro Neto" }), -1);
  assert.equal(findStorePlayerIndex(stored, { id: "p-x", name: "Nobody Here" }), -1);
});

test("a match of another date keeps its interruption when only its context is known", () => {
  const resolve = (overrides: Partial<Match>) => {
    const match = makeMatch({ id: "af-77", ...overrides });
    return resolveMatchForPlayerView({
      player: makePlayer({ matchId: match.id }),
      storeMatches: [],
      activeMatchContext: buildActiveMatchContext(match),
    });
  };
  for (const status of ["UPCOMING", "LIVE"] as const) {
    const resolved = resolve({ status, rawStatus: "SUSPENDED" });
    assert.equal(resolved?.id, "af-77");
    assert.equal(resolved?.rawStatus, "SUSPENDED");
  }
  // A running match is not rebuilt: its context has no settled data to price from.
  assert.equal(resolve({ status: "LIVE", rawStatus: "IN_PLAY" }), undefined);
});
