import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { prepareFixtures } from "../scripts/pricing/replay.ts";
import { fixturePricingInputs } from "../src/db/schema.ts";
import {
  buildFixturePricingInputs,
  computeFixtureRates,
  listFixturePlayers,
  type FixturePricingInputs,
} from "../src/lib/fixtureRates.ts";
import { MATCH_PRICING_CONFIG as CONFIG } from "../src/lib/matchPricingConfig.ts";
import { computePlayerRate } from "../src/lib/matchRates.ts";
import {
  extractSeasonFixtureRecord,
  type ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import type { SeasonFixtureRecord } from "../src/lib/radarPercentile.ts";
import {
  MemoryFixturePricingInputsRepository,
  PostgresFixturePricingInputsRepository,
} from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import { SeasonTotals } from "../src/lib/seasonTotals.ts";
import { referenceMatch } from "./support/matchPricingFixture.ts";
import { MemoryDrizzleDb } from "./support/memoryDrizzleDb.ts";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const KICKOFF_MS = Date.UTC(2026, 11, 26, 15);
const NOW_MS = KICKOFF_MS - HOUR_MS;

/** 4-3-3 by shirt number; 9 is the striker and 12 a forward on the bench. */
const GRIDS = ["1:1", "2:2", "2:3", "2:1", "2:4", "3:2", "3:1", "3:3", "4:2", "4:1", "4:3"];
const LINES = ["G", "D", "D", "D", "D", "M", "M", "M", "F", "F", "F"];
const STRIKER = 109;

function rawItem(overrides: Partial<ApiFootballRawFixtureItem> = {}): ApiFootballRawFixtureItem {
  const lineup = (teamId: number) => ({
    team: { id: teamId, name: `Team ${teamId}` },
    startXI: GRIDS.map((grid, index) => {
      const id = teamId * 100 + index + 1;
      return { player: { id, name: `Player ${id}`, pos: LINES[index], grid } };
    }),
    substitutes: [{ player: { id: teamId * 100 + 12, name: "Bench", pos: "F" } }],
  });
  return {
    fixture: {
      id: 900,
      date: new Date(KICKOFF_MS).toISOString(),
      status: { short: "NS", elapsed: null },
    },
    league: { id: 39, season: 2026, round: "Regular Season - 18" },
    teams: { home: { id: 1, name: "Team 1" }, away: { id: 2, name: "Team 2" } },
    goals: { home: null, away: null },
    lineups: [lineup(1), lineup(2)],
    ...overrides,
  };
}
const withStatus = (short: string) =>
  rawItem({ fixture: { ...rawItem().fixture, status: { short, elapsed: 10 } } });

/** Team 1 won 3-0 against team 2, `daysAgo` days before the kickoff. */
function record(daysAgo: number, overrides: Partial<SeasonFixtureRecord> = {}): SeasonFixtureRecord {
  return {
    fixtureId: 900 - daysAgo,
    kickoffMs: KICKOFF_MS - daysAgo * DAY_MS,
    round: `Regular Season - ${daysAgo}`,
    home: { teamId: 1, goals: 3 },
    away: { teamId: 2, goals: 0 },
    players: [{ id: STRIKER, minutes: 90, goals: 2, assists: 1 }],
    ...overrides,
  };
}
const records = (count: number) => Array.from({ length: count }, (_, i) => record(i + 1));
const build = (stored: readonly SeasonFixtureRecord[], item = rawItem()) =>
  buildFixturePricingInputs(item, stored, NOW_MS);
/** The striker's rate after `matches` full matches. */
const goalRate = (goals: number, matches: number) =>
  computePlayerRate(goals, matches * 90, CONFIG.positionRates.ST.goals);

describe("SeasonTotals", () => {
  it("sums teams, players, and the league over records", () => {
    const totals = new SeasonTotals();
    totals.add(record(2));
    totals.add(
      record(1, {
        home: { teamId: 2, goals: 1 },
        away: { teamId: 1, goals: 1 },
        players: [{ id: STRIKER, minutes: 30, goals: 0, assists: 1 }],
      })
    );
    assert.deepEqual(totals.league, { matches: 2, homeGoals: 4, awayGoals: 1 });
    assert.deepEqual(totals.team(1), { matches: 2, scored: 4, conceded: 1 });
    assert.deepEqual(totals.team(2), { matches: 2, scored: 1, conceded: 4 });
    assert.deepEqual(totals.player("af-p-109"), { goals: 2, assists: 2, minutes: 120 });
  });

  it("is empty for unknown teams and players", () => {
    const totals = new SeasonTotals();
    assert.deepEqual(totals.team(1), { matches: 0, scored: 0, conceded: 0 });
    assert.deepEqual(totals.player("af-p-1"), { goals: 0, assists: 0, minutes: 0 });
  });
});

describe("buildFixturePricingInputs", () => {
  it("keeps the fixture, its season, both match counts, and the rates", () => {
    const newcomer = record(30, {
      home: { teamId: 1, goals: 0 },
      away: { teamId: 5, goals: 0 },
      players: [],
    });
    const inputs = build([...records(20), newcomer]);
    assert.ok(inputs);
    const { rates, ...rest } = inputs;
    assert.deepEqual(rest, {
      fixtureId: 900,
      apiLeagueId: 39,
      season: 2026,
      homeMatches: 21,
      awayMatches: 20,
      computedAtMs: NOW_MS,
    });
    assert.equal(rates.version, CONFIG.version);
    assert.ok(rates.teamGoals.home > rates.teamGoals.away);
    assert.equal(rates.players["af-p-109"].goalRate, goalRate(40, 20));
  });

  it("gives every starter and bench player rates", () => {
    const players = build([])?.rates.players ?? {};
    assert.equal(Object.keys(players).length, 24);
    assert.equal(players["af-p-112"].goalRate, computePlayerRate(0, 0, CONFIG.benchRates.FW.goals));
    assert.equal(players["af-p-209"].goalRate, goalRate(0, 0));
  });

  it("counts a bench player's record", () => {
    const played = record(1, { players: [{ id: 112, minutes: 90, goals: 1, assists: 0 }] });
    assert.equal(
      build([played])?.rates.players["af-p-112"].goalRate,
      computePlayerRate(1, 90, CONFIG.benchRates.FW.goals)
    );
  });

  it("sums a player's records at two clubs", () => {
    const former = record(9, { home: { teamId: 7, goals: 1 }, away: { teamId: 8, goals: 0 } });
    assert.equal(
      build([former, record(1)])?.rates.players["af-p-109"].goalRate,
      goalRate(4, 2)
    );
  });

  it("counts a record from three hours after its kickoff", () => {
    const at = (kickoffMs: number) =>
      build([record(1, { kickoffMs })])?.rates.players["af-p-109"].goalRate;
    assert.equal(at(KICKOFF_MS - 3 * HOUR_MS), goalRate(2, 1));
    assert.equal(at(KICKOFF_MS - 3 * HOUR_MS + 1), goalRate(0, 0));
    assert.equal(at(KICKOFF_MS + DAY_MS), goalRate(0, 0));
  });

  it("leaves out play-off records", () => {
    const inputs = build([record(1, { round: "Promotion Play-offs - Final" })]);
    assert.equal(inputs?.homeMatches, 0);
    assert.equal(inputs?.rates.players["af-p-109"].goalRate, goalRate(0, 0));
  });

  it("accepts a match that has not started", () => assert.ok(build([], withStatus("NS"))));

  const [home, away] = rawItem().lineups ?? [];
  const short = { ...away, startXI: away.startXI?.slice(1) };
  const unusable: Record<string, ApiFootballRawFixtureItem> = {
    "an unsupported league": rawItem({ league: { id: 2, season: 2026, round: "Regular Season - 1" } }),
    "a play-off": rawItem({ league: { id: 39, season: 2026, round: "Relegation Round" } }),
    "no round": rawItem({ league: { id: 39, season: 2026 } }),
    "no season": rawItem({ league: { id: 39, round: "Regular Season - 1" } }),
    "no lineup": rawItem({ lineups: [] }),
    "one lineup": rawItem({ lineups: [home] }),
    "ten away starters": rawItem({ lineups: [home, short] }),
    "no home team id": rawItem({ teams: { home: { name: "Team 1" }, away: { id: 2, name: "Team 2" } } }),
    "no away team id": rawItem({ teams: { home: { id: 1, name: "Team 1" }, away: { name: "Team 2" } } }),
    "no kickoff": rawItem({ fixture: { id: 900, status: { short: "NS" } } }),
    "no fixture id": rawItem({ fixture: { ...rawItem().fixture, id: undefined } }),
    "no status": rawItem({ fixture: { ...rawItem().fixture, status: undefined } }),
  };
  // Rates that come after the kickoff would change the prices of a running match.
  for (const short of ["1H", "HT", "2H"]) unusable[`the status ${short}`] = withStatus(short);
  for (const short of ["TBD", "PST", "CANC", "ABD", "INT", "SUSP", "ET", "AWD", "WO", "FT"]) {
    unusable[`the status ${short}`] = withStatus(short);
  }
  // The provider sends null for a missing number, which the raw types do not show.
  const fromJson = (overrides: object): ApiFootballRawFixtureItem =>
    JSON.parse(JSON.stringify({ ...rawItem(), ...overrides }));
  const { fixture, league } = rawItem();
  const team = (id: number | null) => ({ id, name: `Team ${id}` });
  for (const id of [null, 0]) {
    unusable[`the fixture id ${id}`] = fromJson({ fixture: { ...fixture, id } });
    unusable[`the league id ${id}`] = fromJson({ league: { ...league, id } });
    unusable[`the season ${id}`] = fromJson({ league: { ...league, season: id } });
    unusable[`the home team id ${id}`] = fromJson({ teams: { home: team(id), away: team(2) } });
    unusable[`the away team id ${id}`] = fromJson({ teams: { home: team(1), away: team(id) } });
  }
  unusable["a null kickoff"] = fromJson({ fixture: { ...fixture, date: null } });
  unusable["a null round"] = fromJson({ league: { ...league, round: null } });
  unusable["a null status"] = fromJson({ fixture: { ...fixture, status: null } });
  unusable["null teams"] = fromJson({ teams: { home: null, away: null } });
  unusable["the same team twice"] = fromJson({ teams: { home: team(1), away: team(1) } });
  for (const [name, item] of Object.entries(unusable)) {
    it(`gives null for ${name}`, () => assert.equal(build(records(3), item), null));
  }

  it("gives the same rates as the backtest", () => {
    const player = (id: number, goals: number) => ({
      player: { id },
      statistics: [{ games: { minutes: 80 }, goals: { total: goals, assists: 1 } }],
    });
    const finished = Array.from({ length: 25 }, (_, i) => {
      const kickoff = new Date(KICKOFF_MS - (25 - i) * DAY_MS).toISOString();
      return rawItem({
        fixture: { id: 100 + i, date: kickoff, status: { short: "FT", elapsed: 90 } },
        goals: { home: 0, away: 0 },
        score: { fulltime: { home: i % 3, away: i % 2 } },
        players: [1, 2].map((teamId) => ({
          team: { id: teamId },
          players: GRIDS.map((_, index) => player(teamId * 100 + index + 1, (i + index) % 2)),
        })),
      });
    });
    const next = rawItem({
      goals: { home: 0, away: 0 },
      score: { fulltime: { home: 0, away: 0 } },
    });
    const replayed = prepareFixtures([...finished, next], CONFIG).prepared.find(
      ({ match }) => match.id === "af-900"
    );
    const stored = finished.flatMap((item) => extractSeasonFixtureRecord(item) ?? []);
    assert.equal(stored.length, 25);
    assert.deepEqual(build(stored, next)?.rates, replayed?.rates);
  });
});

const inputs = (overrides: Partial<FixturePricingInputs> = {}): FixturePricingInputs => ({
  fixtureId: 900,
  apiLeagueId: 39,
  season: 2026,
  homeMatches: 17,
  awayMatches: 16,
  rates: {
    version: "v3",
    teamGoals: { home: 1.7123456789, away: 0.9 },
    players: { "af-p-109": { goalRate: 0.41, assistRate: 0.12 } },
  },
  computedAtMs: NOW_MS,
  ...overrides,
});

for (const [kind, createRepo] of [
  ["memory", () => new MemoryFixturePricingInputsRepository()],
  [
    "postgres",
    () =>
      new PostgresFixturePricingInputsRepository(new MemoryDrizzleDb([fixturePricingInputs]).asDb()),
  ],
] as const) {
  describe(`${kind} fixture pricing inputs repository`, () => {
    it("returns stored inputs unchanged by fixture and version", async () => {
      const repo = createRepo();
      const other = { ...inputs(), rates: { ...inputs().rates, version: "v4" } };
      await repo.insertIfAbsent(inputs());
      await repo.insertIfAbsent(inputs({ fixtureId: 901 }));
      await repo.insertIfAbsent(other);
      assert.deepEqual(await repo.listByFixtureIds([900, 902], "v3"), new Map([[900, inputs()]]));
      assert.deepEqual(await repo.listByFixtureIds([900], "v4"), new Map([[900, other]]));
      assert.deepEqual(await repo.listByFixtureIds([], "v3"), new Map());
    });

    it("keeps the first inputs of a fixture", async () => {
      const repo = createRepo();
      assert.equal(await repo.insertIfAbsent(inputs()), true);
      assert.equal(
        await repo.insertIfAbsent(inputs({ homeMatches: 18, computedAtMs: NOW_MS + 1 })),
        false
      );
      assert.deepEqual((await repo.listByFixtureIds([900], "v3")).get(900), inputs());
    });
  });
}

it("memory inputs are not changed through an object given or returned", async () => {
  const repo = new MemoryFixturePricingInputsRepository();
  const given = inputs();
  await repo.insertIfAbsent(given);
  given.rates.teamGoals.home = 9;
  const returned = (await repo.listByFixtureIds([900], "v3")).get(900);
  assert.ok(returned);
  returned.rates.teamGoals.home = 8;
  assert.deepEqual((await repo.listByFixtureIds([900], "v3")).get(900), inputs());
});

it("lists players by externalId without an id, and leaves out those without either", () => {
  const match = referenceMatch();
  match.homeTeam.lineup = match.homeTeam.lineup?.map(({ id, ...entry }, index) => ({
    ...entry,
    ...(index < 9 ? { externalId: String(id) } : {}),
  }));
  match.homeTeam.bench = [];
  const ids = listFixturePlayers(match).filter(({ isHome }) => isHome).map(({ id }) => id);
  assert.deepEqual(ids, Array.from({ length: 9 }, (_, index) => `af-p-${index + 1}`));
  const { players } = computeFixtureRates(match, { home: 1, away: 2 }, new SeasonTotals());
  assert.equal("undefined" in players, false);
  assert.ok(players["af-p-9"].goalRate > players["af-p-2"].goalRate);
});

it("finds the season record by a bare externalId, and a player listed under both forms once", () => {
  const match = referenceMatch();
  const totals = new SeasonTotals();
  totals.add(record(1, { players: [{ id: 9, minutes: 2700, goals: 30, assists: 0 }] }));
  const expected = computeFixtureRates(match, { home: 1, away: 2 }, totals);
  const starters = match.homeTeam.lineup ?? [];
  match.homeTeam.bench?.push({ ...starters[8], id: undefined, externalId: "9" });
  assert.equal(listFixturePlayers(match).filter(({ id }) => id === "af-p-9").length, 1);
  match.homeTeam.lineup = starters.map((entry) => ({
    ...entry,
    id: "",
    externalId: String(entry.id).replace("af-p-", ""),
  }));
  assert.deepEqual(computeFixtureRates(match, { home: 1, away: 2 }, totals), expected);
});

it("reads the status of a fixture in any letter case", () => {
  assert.ok(build(records(3), withStatus(" ns ")));
});
