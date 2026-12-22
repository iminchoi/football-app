import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SUPPORTED_COMPETITIONS } from "../src/lib/competitions.ts";
import {
  DETAILED_POSITION_MIN_SHARE,
  DETAILED_POSITION_MIN_STARTS,
  RADAR_MIN_MINUTES,
  RADAR_MIN_REMAINING_QUOTA,
  RADAR_PROFILES,
  RADAR_REFRESH_INTERVAL_HOURS,
  RADAR_SUBGROUP_MIN_POOL,
  RADAR_SUPPORTED_LEAGUES,
  computeLeagueRadarSnapshots,
  computePercentile,
  mergeSeasonStatEntries,
  resolveDetailedPosition,
  resolveSeasonLabel,
  type LeagueSeasonPlayer,
  type RadarAxisKey,
  type RadarProfileKey,
  type RadarRawStats,
  type SeasonStatEntry,
} from "../src/lib/radarPercentile.ts";
import type { DetailedPosition } from "../src/types/index.ts";

const PREMIER_LEAGUE = RADAR_SUPPORTED_LEAGUES[0];

const EMPTY_ENTRY: SeasonStatEntry = {
  teamId: 1,
  teamName: "Team A",
  apiPosition: "Midfielder",
  appearances: null,
  minutes: null,
  goals: null,
  assists: null,
  saves: null,
  conceded: null,
  shotsTotal: null,
  shotsOn: null,
  passesTotal: null,
  passesKey: null,
  tacklesTotal: null,
  tacklesBlocks: null,
  tacklesInterceptions: null,
  duelsTotal: null,
  duelsWon: null,
  dribblesSuccess: null,
  foulsDrawn: null,
  foulsCommitted: null,
  penaltySaved: null,
  passAccuracyPct: null,
  rating: null,
};

function entry(overrides: Partial<SeasonStatEntry> = {}): SeasonStatEntry {
  return { ...EMPTY_ENTRY, ...overrides };
}

/** An entry with a value on every axis of every profile. */
function fullEntry(overrides: Partial<SeasonStatEntry> = {}): SeasonStatEntry {
  return entry({
    appearances: 10,
    minutes: 900,
    goals: 5,
    assists: 3,
    saves: 30,
    conceded: 10,
    shotsTotal: 20,
    shotsOn: 8,
    passesTotal: 400,
    passesKey: 12,
    tacklesTotal: 25,
    tacklesBlocks: 6,
    tacklesInterceptions: 15,
    duelsTotal: 80,
    duelsWon: 44,
    dribblesSuccess: 14,
    foulsDrawn: 9,
    foulsCommitted: 11,
    penaltySaved: 1,
    passAccuracyPct: 82,
    rating: 7.1,
    ...overrides,
  });
}

function player(
  externalPlayerId: number,
  overrides: Partial<SeasonStatEntry> = {}
): LeagueSeasonPlayer {
  return {
    externalPlayerId,
    playerName: `Player ${externalPlayerId}`,
    entries: [fullEntry(overrides)],
  };
}

function squad(
  count: number,
  firstId: number,
  overrides: (index: number) => Partial<SeasonStatEntry> = () => ({})
): LeagueSeasonPlayer[] {
  return Array.from({ length: count }, (_, i) => player(firstId + i, overrides(i)));
}

function startsFor(
  players: readonly LeagueSeasonPlayer[],
  position: DetailedPosition,
  starts = 5
): Array<[number, DetailedPosition[]]> {
  return players.map((p) => [
    p.externalPlayerId,
    Array.from({ length: starts }, () => position),
  ]);
}

function compute(
  players: readonly LeagueSeasonPlayer[],
  starts: Array<[number, DetailedPosition[]]> = []
) {
  const snapshots = computeLeagueRadarSnapshots({
    league: PREMIER_LEAGUE,
    season: 2026,
    seasonLabel: "2026/27",
    players,
    startsByPlayer: new Map(starts),
  });
  return new Map(snapshots.map((s) => [s.externalPlayerId, s]));
}

function axisValues(profile: RadarProfileKey, stats: SeasonStatEntry) {
  const merged: RadarRawStats = mergeSeasonStatEntries([stats]).stats;
  return Object.fromEntries(
    RADAR_PROFILES[profile].axes.map((axis) => [axis.key, axis.value(merged)])
  ) as Partial<Record<RadarAxisKey, number | null>>;
}

describe("radar constants and league catalog", () => {
  it("match docs/RADAR_PERCENTILE_RULES.md", () => {
    assert.equal(RADAR_MIN_MINUTES, 450);
    assert.equal(DETAILED_POSITION_MIN_STARTS, 3);
    assert.equal(DETAILED_POSITION_MIN_SHARE, 0.5);
    assert.equal(RADAR_SUBGROUP_MIN_POOL, 30);
    assert.equal(RADAR_REFRESH_INTERVAL_HOURS, 24);
    assert.equal(RADAR_MIN_REMAINING_QUOTA, 1000);
  });

  it("covers eight club leagues named as in the competition catalog", () => {
    assert.deepEqual(
      RADAR_SUPPORTED_LEAGUES.map((l) => [l.apiLeagueId, l.canonicalLeagueId]),
      [
        [39, "pl-2021"],
        [140, "pd"],
        [78, "bl1"],
        [135, "sa"],
        [61, "fl1"],
        [88, "ded"],
        [94, "ppl"],
        [40, "elc"],
      ]
    );
    for (const league of RADAR_SUPPORTED_LEAGUES) {
      const catalog = SUPPORTED_COMPETITIONS.find((c) => c.id === league.canonicalLeagueId);
      assert.equal(league.leagueName, catalog?.name);
    }
  });
});

describe("resolveSeasonLabel", () => {
  it("uses YYYY/YY when the season crosses a calendar year", () => {
    assert.equal(resolveSeasonLabel("2026-08-21", "2027-05-30", 2026), "2026/27");
    assert.equal(resolveSeasonLabel("2099-08-01", "2100-05-30", 2099), "2099/00");
  });

  it("uses YYYY for a calendar-year season", () => {
    assert.equal(resolveSeasonLabel("2026-02-21", "2026-12-06", 2026), "2026");
  });
});

describe("mergeSeasonStatEntries", () => {
  it("sums counts across clubs and treats null as zero", () => {
    const merged = mergeSeasonStatEntries([
      entry({ appearances: 3, minutes: 200, goals: 1, duelsTotal: 10 }),
      entry({ appearances: 7, minutes: 500, goals: null, duelsTotal: 15, duelsWon: 6 }),
    ]);
    assert.equal(merged.stats.appearances, 10);
    assert.equal(merged.stats.minutes, 700);
    assert.equal(merged.stats.goals, 1);
    assert.equal(merged.stats.duelsTotal, 25);
    assert.equal(merged.stats.duelsWon, 6);
    assert.equal(merged.stats.assists, 0);
  });

  it("weights pass accuracy by passes, skipping entries without passes or accuracy", () => {
    const merged = mergeSeasonStatEntries([
      entry({ passesTotal: 100, passAccuracyPct: 80 }),
      entry({ passesTotal: 300, passAccuracyPct: 90 }),
      entry({ passesTotal: 0, passAccuracyPct: 10 }),
      entry({ passesTotal: 600, passAccuracyPct: null }),
    ]);
    assert.equal(merged.stats.passAccuracyPct, 87.5);
    assert.equal(merged.stats.passesTotal, 1000);
    assert.equal(
      mergeSeasonStatEntries([entry({ passesTotal: 50 })]).stats.passAccuracyPct,
      null
    );
  });

  it("weights rating by minutes, skipping entries without minutes or rating", () => {
    const merged = mergeSeasonStatEntries([
      entry({ minutes: 900, rating: 7 }),
      entry({ minutes: 100, rating: 6 }),
      entry({ minutes: 0, rating: 9 }),
      entry({ minutes: 500, rating: null }),
      entry({ minutes: 500, rating: 0 }),
    ]);
    assert.equal(merged.stats.rating, 6.9);
    assert.equal(mergeSeasonStatEntries([entry({ minutes: 90 })]).stats.rating, null);
  });

  it("takes club and position from the entry with most minutes, the last one on a tie", () => {
    const longest = mergeSeasonStatEntries([
      entry({ teamName: "Main", apiPosition: "Defender", minutes: 900 }),
      entry({ teamName: "Loan", apiPosition: "Midfielder", minutes: 90 }),
    ]);
    assert.equal(longest.teamName, "Main");
    assert.equal(longest.apiPosition, "Defender");
    const tied = mergeSeasonStatEntries([
      entry({ teamName: "Old", minutes: 450 }),
      entry({ teamName: "New", minutes: 450 }),
    ]);
    assert.equal(tied.teamName, "New");
  });
});

describe("resolveDetailedPosition", () => {
  it("needs at least three starts", () => {
    assert.equal(resolveDetailedPosition(["CB", "CB"]), null);
    assert.equal(resolveDetailedPosition(["CB", "CB", "CB"]), "CB");
  });

  it("needs the most frequent position to cover at least half of the starts", () => {
    assert.equal(resolveDetailedPosition(["LW", "LW", "RW", "ST"]), "LW");
    assert.equal(resolveDetailedPosition(["LW", "LW", "RW", "ST", "CAM"]), null);
  });

  it("breaks a tie the same way regardless of lineup order", () => {
    assert.equal(resolveDetailedPosition(["LB", "CB", "LB", "CB"]), "CB");
    assert.equal(resolveDetailedPosition(["CB", "LB", "CB", "LB"]), "CB");
  });
});

describe("radar profiles", () => {
  const stats = fullEntry();

  it("GK axes", () => {
    assert.deepEqual(axisValues("GK", stats), {
      savesPer90: 3,
      saveRate: 75,
      concededPer90: 1,
      passCompletion: 82,
      penaltiesSaved: 1,
      averageRating: 7.1,
    });
  });

  it("CB axes", () => {
    assert.deepEqual(axisValues("CB", stats), {
      tacklesPer90: 2.5,
      interceptionsPer90: 1.5,
      blocksPer90: 0.6,
      duelWinRate: 55,
      passCompletion: 82,
      foulsCommittedPer90: 1.1,
    });
  });

  it("FB axes", () => {
    assert.deepEqual(axisValues("FB", stats), {
      tacklesInterceptionsPer90: 4,
      keyPassesPer90: 1.2,
      dribblesPer90: 1.4,
      duelWinRate: 55,
      passCompletion: 82,
      assistsPer90: 0.3,
    });
  });

  it("CM axes", () => {
    assert.deepEqual(axisValues("CM", stats), {
      passesPer90: 40,
      passCompletion: 82,
      keyPassesPer90: 1.2,
      tacklesInterceptionsPer90: 4,
      duelWinRate: 55,
      dribblesPer90: 1.4,
    });
  });

  it("AM axes", () => {
    assert.deepEqual(axisValues("AM", stats), {
      keyPassesPer90: 1.2,
      assistsPer90: 0.3,
      dribblesPer90: 1.4,
      shotsPer90: 2,
      goalsPer90: 0.5,
      foulsDrawnPer90: 0.9,
    });
  });

  it("ST axes", () => {
    assert.deepEqual(axisValues("ST", stats), {
      goalsPer90: 0.5,
      shotsPer90: 2,
      shotAccuracy: 40,
      duelWinRate: 55,
      keyPassesPer90: 1.2,
      assistsPer90: 0.3,
    });
  });

  it("only conceded and fouls committed are lower-is-better", () => {
    const lower = Object.values(RADAR_PROFILES)
      .flatMap((profile) => profile.axes)
      .filter((axis) => axis.lowerIsBetter)
      .map((axis) => axis.key);
    assert.deepEqual(lower.sort(), ["concededPer90", "foulsCommittedPer90"]);
  });
});

describe("computePercentile", () => {
  it("gives tied values the shared mid-rank", () => {
    assert.equal(computePercentile(1, [1, 2, 3, 4]), 13);
    assert.equal(computePercentile(4, [1, 2, 3, 4]), 88);
    assert.equal(computePercentile(0, [0, 0, 0, 1]), 38);
    assert.equal(computePercentile(5, [5, 5, 5]), 50);
  });

  it("ranks on the negated value when lower is better", () => {
    assert.equal(computePercentile(1, [1, 2, 3, 4], true), 88);
    assert.equal(computePercentile(4, [1, 2, 3, 4], true), 13);
  });
});

describe("computeLeagueRadarSnapshots", () => {
  it("keeps players under 450 minutes without a radar and out of every pool", () => {
    const qualified = squad(3, 1, () => ({ minutes: 450 }));
    const result = compute([...qualified, player(99, { minutes: 449, goals: 9 })]);
    const short = result.get(99)!;
    assert.equal(short.radarStatus, "INSUFFICIENT_MINUTES");
    assert.equal(short.radar, null);
    assert.equal(short.stats.goals, 9);
    assert.equal(result.get(1)!.radar!.poolSize, 3);
    assert.equal(result.get(1)!.radarStatus, "READY");
  });

  it("compares within the detailed profile pool from 30 qualified players", () => {
    const leftBacks = squad(15, 100, () => ({ apiPosition: "Defender" }));
    const rightBacks = squad(15, 200, () => ({ apiPosition: "Defender" }));
    const centreBacks = squad(5, 300, () => ({ apiPosition: "Defender" }));
    const result = compute(
      [...leftBacks, ...rightBacks, ...centreBacks],
      [
        ...startsFor(leftBacks, "LB"),
        ...startsFor(rightBacks, "RB"),
        ...startsFor(centreBacks, "CB"),
      ]
    );
    const fullBack = result.get(100)!;
    assert.equal(fullBack.detailedPosition, "LB");
    assert.equal(fullBack.profileKey, "FB");
    assert.equal(fullBack.radar!.poolSize, 30);
    assert.equal(fullBack.radar!.poolLabel, "비교군: 프리미어리그 풀백 (30명)");
  });

  it("falls back to the API group below 30 but keeps the profile's axes", () => {
    const fullBacks = squad(29, 100, () => ({ apiPosition: "Defender" }));
    const others = squad(6, 300, () => ({ apiPosition: "Defender" }));
    const result = compute([...fullBacks, ...others], startsFor(fullBacks, "LB"));
    const fullBack = result.get(100)!;
    assert.equal(fullBack.radar!.poolLabel, "비교군: 프리미어리그 수비수 전체 (35명)");
    assert.equal(fullBack.radar!.poolSize, 35);
    assert.deepEqual(
      fullBack.radar!.axes.map((a) => a.key),
      RADAR_PROFILES.FB.axes.map((a) => a.key)
    );
  });

  it("uses the group's default profile without a detailed position", () => {
    const result = compute([
      player(1, { apiPosition: "Goalkeeper" }),
      player(2, { apiPosition: "Defender" }),
      player(3, { apiPosition: "Midfielder" }),
      player(4, { apiPosition: "Attacker" }),
    ]);
    const summary = [1, 2, 3, 4].map((id) => {
      const s = result.get(id)!;
      return [s.detailedPosition, s.profileKey, s.radar!.poolLabel];
    });
    assert.deepEqual(summary, [
      [null, "GK", "비교군: 프리미어리그 골키퍼 전체 (1명)"],
      [null, "CB", "비교군: 프리미어리그 수비수 전체 (1명)"],
      [null, "CM", "비교군: 프리미어리그 미드필더 전체 (1명)"],
      [null, "ST", "비교군: 프리미어리그 공격수 전체 (1명)"],
    ]);
  });

  it("leaves a zero-denominator axis empty and out of that axis's ranking", () => {
    const strikers = [
      player(1, { apiPosition: "Attacker", shotsTotal: 0, shotsOn: 0 }),
      player(2, { apiPosition: "Attacker", shotsTotal: 10, shotsOn: 2 }),
      player(3, { apiPosition: "Attacker", shotsTotal: 10, shotsOn: 5 }),
    ];
    const result = compute(strikers);
    const axisOf = (id: number, key: RadarAxisKey) =>
      result.get(id)!.radar!.axes.find((a) => a.key === key);
    assert.deepEqual(axisOf(1, "shotAccuracy"), {
      key: "shotAccuracy",
      value: null,
      percentile: null,
    });
    assert.equal(result.get(1)!.radar!.canDrawHexagon, false);
    assert.equal(result.get(1)!.radarStatus, "PARTIAL");
    // Two ranked values: mid-ranks 25 and 75.
    assert.equal(axisOf(2, "shotAccuracy")!.percentile, 25);
    assert.equal(axisOf(3, "shotAccuracy")!.percentile, 75);
    assert.equal(result.get(3)!.radar!.canDrawHexagon, true);
    assert.equal(result.get(3)!.radar!.poolSize, 3);
  });

  it("scores the goalkeeper who concedes least highest", () => {
    const result = compute([
      player(1, { apiPosition: "Goalkeeper", conceded: 5 }),
      player(2, { apiPosition: "Goalkeeper", conceded: 25 }),
    ]);
    const conceded = (id: number) =>
      result.get(id)!.radar!.axes.find((a) => a.key === "concededPer90")!.percentile;
    assert.equal(conceded(1), 75);
    assert.equal(conceded(2), 25);
  });

  it("identifies each row by store player id, league, and season", () => {
    const snapshot = compute([player(276, { teamName: "Santos", rating: 7.126 })]).get(276)!;
    assert.equal(snapshot.playerId, "af-p-276");
    assert.equal(snapshot.apiLeagueId, 39);
    assert.equal(snapshot.canonicalLeagueId, "pl-2021");
    assert.equal(snapshot.leagueName, "프리미어리그");
    assert.equal(snapshot.season, 2026);
    assert.equal(snapshot.seasonLabel, "2026/27");
    assert.equal(snapshot.playerName, "Player 276");
    assert.equal(snapshot.teamName, "Santos");
  });
});
