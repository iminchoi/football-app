import test from "node:test";
import assert from "node:assert/strict";
import { buildTeamLineupForMatch } from "../src/lib/lineupBuilder.ts";
import type { ApiLineupPlayer, Match, Player, TeamInfo } from "../src/types/index.ts";

// Lineup players that are not yet in the store get `nationalTeam` from the lineup
// entry; only national-team fixtures may fall back to the team name, because on a
// club fixture the team name is a club, not a country.

const STARTER_IDS = ["af-p-9001", "af-p-9002", "af-p-9003"];
const BENCH_IDS = ["af-p-9101", "af-p-9102"];
const STARTERS: ApiLineupPlayer[] = [
  { id: "af-p-9001", name: "Guglielmo Vicario", position: "GK", shirtNumber: 1 },
  { id: "af-p-9002", name: "Cristian Romero", position: "CB", shirtNumber: 17 },
  { id: "af-p-9003", name: "James Maddison", position: "CAM", shirtNumber: 10 },
];
const BENCH: ApiLineupPlayer[] = [
  { id: "af-p-9101", name: "Fraser Forster", position: "GK", shirtNumber: 20 },
  { id: "af-p-9102", name: "Ben Davies", position: "CB", shirtNumber: 33 },
];

function makeTeam(overrides: Partial<TeamInfo>): TeamInfo {
  return {
    id: "tot",
    name: "Tottenham",
    shortName: "TOT",
    color: "#132257",
    score: 0,
    formation: "4-2-3-1",
    lineup: [],
    bench: [],
    ...overrides,
  };
}

function makeMatch(overrides: Partial<Match>): Match {
  return {
    id: "af-88001",
    leagueId: "pl-2021",
    leagueName: "Premier League",
    leagueCountry: "England",
    status: "LIVE",
    minute: 30,
    kickoffTime: "04:00",
    utcDate: "2026-12-16T19:00:00+00:00",
    providerMode: "DEEP_DATA",
    usesDummyLineup: false,
    isInternational: false,
    homeTeam: makeTeam({ lineup: STARTERS, bench: BENCH }),
    awayTeam: makeTeam({ id: "ars", name: "Arsenal", shortName: "ARS", color: "#EF0107" }),
    ...overrides,
  };
}

function nationalTeamsById(players: Player[], ids: string[]): Array<string | undefined> {
  return ids.map((id) => players.find((p) => p.id === id)?.nationalTeam);
}

test("club fixture leaves nationalTeam empty for unregistered starters and bench", () => {
  const built = buildTeamLineupForMatch(makeMatch({}), "HOME", []);

  assert.deepEqual(
    nationalTeamsById(built.startingLineup, STARTER_IDS),
    ["", "", ""]
  );
  assert.deepEqual(
    nationalTeamsById(built.benchLineup, BENCH_IDS),
    ["", ""]
  );
  const all = [...built.startingLineup, ...built.benchLineup];
  assert.equal(all.some((p) => p.nationalTeam === "Tottenham"), false);
});

test("club fixture leaves nationalTeam empty for synthetic demo slots", () => {
  const offlineDemo = makeMatch({
    id: "m-demo-club",
    leagueId: "epl",
    utcDate: undefined,
    providerMode: undefined,
    usesDummyLineup: undefined,
    homeTeam: makeTeam({ id: "demo", name: "Demo FC", shortName: "DEM", formation: "4-3-3" }),
  });
  const built = buildTeamLineupForMatch(offlineDemo, "HOME", []);

  assert.equal(built.startingLineup.length, 11);
  assert.equal(built.benchLineup.length, 5);
  for (const p of [...built.startingLineup, ...built.benchLineup]) {
    assert.equal(p.nationalTeam, "", `${p.id} should have no nationality`);
  }
});

test("national-team fixture falls back to the team name for starters, bench, and synthetic slots", () => {
  const korea = makeTeam({ id: "kor", name: "대한민국", shortName: "KOR", color: "#C8102E" });
  const apiAMatch = makeMatch({
    leagueId: "amatch",
    isInternational: true,
    homeTeam: { ...korea, lineup: STARTERS, bench: BENCH },
  });
  const built = buildTeamLineupForMatch(apiAMatch, "HOME", []);
  assert.deepEqual(
    nationalTeamsById(built.startingLineup, STARTER_IDS),
    ["대한민국", "대한민국", "대한민국"]
  );
  assert.deepEqual(
    nationalTeamsById(built.benchLineup, BENCH_IDS),
    ["대한민국", "대한민국"]
  );

  const offlineAMatch = makeMatch({
    id: "m-demo-amatch",
    leagueId: "amatch",
    isInternational: true,
    utcDate: undefined,
    providerMode: undefined,
    usesDummyLineup: undefined,
    homeTeam: { ...korea, formation: "4-3-3" },
  });
  const demoBuilt = buildTeamLineupForMatch(offlineAMatch, "HOME", []);
  assert.equal(demoBuilt.startingLineup.length, 11);
  for (const p of demoBuilt.startingLineup) {
    assert.equal(p.nationalTeam, "대한민국");
  }
});

test("club fixture keeps an explicit lineup nationalTeam and ignores a blank one", () => {
  const match = makeMatch({
    homeTeam: makeTeam({
      lineup: [
        { id: "af-p-9201", name: "Son Heung-min", position: "LW", shirtNumber: 7, nationalTeam: "대한민국" },
        { id: "af-p-9202", name: "Blank Nation", position: "ST", shirtNumber: 9, nationalTeam: "  " },
      ],
      bench: [
        { id: "af-p-9301", name: "Lucas Bergvall", position: "CM", shirtNumber: 15, nationalTeam: "스웨덴" },
      ],
    }),
  });
  const built = buildTeamLineupForMatch(match, "HOME", []);

  assert.deepEqual(
    nationalTeamsById(built.startingLineup, ["af-p-9201", "af-p-9202"]),
    ["대한민국", ""]
  );
  assert.deepEqual(nationalTeamsById(built.benchLineup, ["af-p-9301"]), ["스웨덴"]);
});
