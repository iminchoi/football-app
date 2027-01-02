import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractSeasonFixtureRecord,
  type ApiFootballRawFixtureItem,
  type ApiFootballRawPlayerStatsTeam,
} from "../src/lib/providers/ApiFootballProvider.ts";

type RawPlayer = NonNullable<ApiFootballRawPlayerStatsTeam["players"]>[number];

const player = (
  id: number | undefined,
  minutes: number | null,
  goals: number | null = null,
  assists: number | null = null
): RawPlayer => ({
  player: { id, name: "Secretplayer" },
  statistics: [{ games: { minutes }, goals: { total: goals, assists } }],
});
const squad = (firstId: number, count = 11) =>
  Array.from({ length: count }, (_, i) => player(firstId + i, 90));

/** A finished 2-1 match whose `goals` differ from the regular-time score, with 11 players per team. */
function rawItem(overrides: Partial<ApiFootballRawFixtureItem> = {}): ApiFootballRawFixtureItem {
  return {
    fixture: { id: 501, date: "2026-09-12T16:00:00+02:00", status: { short: "FT" } },
    league: { id: 39, season: 2026, round: "Regular Season - 5" },
    teams: { home: { id: 1, name: "Secretteam" }, away: { id: 2, name: "Secretteam" } },
    goals: { home: 9, away: 9 },
    score: { fulltime: { home: 2, away: 1 } },
    players: [
      { team: { id: 2 }, players: squad(200) },
      { team: { id: 1 }, players: squad(100) },
    ],
    ...overrides,
  };
}
const withHome = (players: RawPlayer[]) =>
  rawItem({
    players: [
      { team: { id: 1 }, players },
      { team: { id: 2 }, players: squad(200) },
    ],
  });

describe("extractSeasonFixtureRecord", () => {
  it("reads kickoff, round, regular-time goals, and players without names", () => {
    const record = extractSeasonFixtureRecord(rawItem());
    assert.deepEqual(
      { ...record, players: record?.players.length },
      {
        fixtureId: 501,
        kickoffMs: Date.UTC(2026, 8, 12, 14),
        round: "Regular Season - 5",
        home: { teamId: 1, goals: 2 },
        away: { teamId: 2, goals: 1 },
        players: 22,
      }
    );
    assert.doesNotMatch(JSON.stringify(record), /secret/i);
  });

  it("keeps a goalless score and reads the provider's null goals as none", () => {
    const record = extractSeasonFixtureRecord(
      rawItem({ score: { fulltime: { home: 0, away: 0 } } })
    );
    assert.deepEqual([record?.home.goals, record?.away.goals], [0, 0]);
    assert.deepEqual(record?.players[0], { id: 100, minutes: 90, goals: 0, assists: 0 });
  });

  it("reads goals, assists, and minutes, also of zero", () => {
    const players = extractSeasonFixtureRecord(
      withHome([player(7, 63, 2, 1), player(8, 0), ...squad(100)])
    )?.players;
    assert.deepEqual(players?.slice(0, 2), [
      { id: 7, minutes: 63, goals: 2, assists: 1 },
      { id: 8, minutes: 0, goals: 0, assists: 0 },
    ]);
  });

  it("leaves out unused and unidentified players and counts a repeated one once", () => {
    const players = extractSeasonFixtureRecord(
      withHome([
        player(7, 60, 1),
        player(7, 30, 1),
        player(8, null, 1),
        player(0, 90, 1),
        player(undefined, 90, 1),
        { player: { id: 9 } },
        ...squad(100),
      ])
    )?.players;
    assert.deepEqual(players?.slice(0, 2).map(({ id, minutes }) => [id, minutes]), [
      [7, 60],
      [100, 90],
    ]);
    assert.equal(players?.length, 23);
  });

  const incomplete: Record<string, ApiFootballRawFixtureItem> = {
    "a fixture id": rawItem({ fixture: { date: "2026-09-12T14:00:00+00:00" } }),
    "a kickoff": rawItem({ fixture: { id: 501 } }),
    "a readable kickoff": rawItem({ fixture: { id: 501, date: "soon" } }),
    "a round": rawItem({ league: { id: 39 } }),
    "a home goal count": rawItem({ score: { fulltime: { home: null, away: 1 } } }),
    "an away goal count": rawItem({ score: { fulltime: { home: 2, away: null } } }),
    "a score": rawItem({ score: undefined }),
    "a home team id": rawItem({ teams: { home: {}, away: { id: 2 } } }),
    "an away team id": rawItem({ teams: { home: { id: 1 }, away: {} } }),
    "player statistics": rawItem({ players: [] }),
    "a players field": rawItem({ players: undefined }),
    "the home players": rawItem({ players: [{ team: { id: 2 }, players: squad(200, 22) }] }),
    "the away players": rawItem({ players: [{ team: { id: 1 }, players: squad(100, 22) }] }),
    "seven players of a team with minutes": withHome([...squad(100, 6), player(150, null)]),
  };
  for (const [part, item] of Object.entries(incomplete)) {
    it(`gives null without ${part}`, () => assert.equal(extractSeasonFixtureRecord(item), null));
  }

  it("accepts a team that played with seven players", () => {
    assert.equal(extractSeasonFixtureRecord(withHome(squad(100, 7)))?.players.length, 18);
  });
});
