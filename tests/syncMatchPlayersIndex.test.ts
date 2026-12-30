import test from "node:test";
import assert from "node:assert/strict";
import { computeMatchPlayerSync } from "../src/store/slices/syncMatchPlayers.ts";
import {
  doesIdentityMatchPlayer,
  hasConflictingAuthoritativeIds,
} from "../src/lib/lineupStatus.ts";
import { canonicalizeIncomingPlayerNames } from "../src/lib/playerDisplayName.ts";
import { toLocalDateStr } from "../src/lib/matchSync.ts";
import type {
  ApiLineupPlayer,
  ApiMatchEvent,
  Match,
  Player,
  TeamInfo,
} from "../src/types/index.ts";

// `computeMatchPlayerSync` resolves each lineup entry to an existing store player
// through a reverse index. These tests pin the result to the full-scan rule it
// replaces: an exact-id hit (first index per id) wins, otherwise the lowest index
// that passes the eligibility and identity checks.

const TODAY = toLocalDateStr(new Date());
const NOW_MS = Date.parse(`${TODAY}T12:00:00Z`);

function makePlayer(overrides: Partial<Player> & Pick<Player, "id" | "name">): Player {
  return {
    englishName: overrides.name,
    nationalTeam: "",
    matchId: "m-store",
    teamId: "store-fc",
    teamName: "Store FC",
    teamShort: "STO",
    teamColor: "#123456",
    position: "CM",
    backNumber: 8,
    tier: "B",
    totalShares: 1000,
    marketSupply: 300,
    basePrice: 10000,
    openPrice: 10000,
    initialPrice: 10000,
    currentPrice: 10000,
    previousPrice: 10000,
    priceHistory: [{ minute: 0, timeLabel: "0'", price: 10000 }],
    lastEvent: { text: "기준가", sentiment: "neutral", minute: 0 },
    stats: { rating: 7, goals: 0, assists: 0, shotsOnTarget: 0, keyPasses: 0 },
    ...overrides,
  };
}

function makeTeam(overrides: Partial<TeamInfo> & Pick<TeamInfo, "id" | "name">): TeamInfo {
  return {
    shortName: overrides.name.slice(0, 3).toUpperCase(),
    color: "#654321",
    score: 0,
    formation: "4-3-3",
    lineup: [],
    bench: [],
    ...overrides,
  };
}

function makeFixture(
  id: string,
  home: TeamInfo,
  away: TeamInfo,
  overrides: Partial<Match> = {}
): Match {
  return {
    id,
    utcDate: `${TODAY}T11:00:00Z`,
    leagueId: "af-league-233",
    leagueName: "League",
    leagueCountry: "World",
    isInternational: false,
    status: "FT",
    minute: 90,
    kickoffTime: "11:00",
    providerMode: "DEEP_DATA",
    usesDummyLineup: false,
    homeTeam: home,
    awayTeam: away,
    ...overrides,
  };
}

function sync(players: Player[], incomingMatches: Match[]): Player[] {
  const patch = computeMatchPlayerSync({
    incomingMatches,
    players,
    playerPrices: {},
    matches: [],
    todayMatches: [],
    activeMatchContext: null,
    todayStr: TODAY,
    nowMs: NOW_MS,
  });
  return patch?.players ?? players;
}

/** Index the full-scan lookup picks for a single-entry club fixture no store player is bound to. */
function referenceExistingIndex(
  players: Player[],
  incomingId: string | undefined,
  rawName: string
): number {
  const canonicalName = canonicalizeIncomingPlayerNames({
    id: incomingId,
    name: rawName,
    englishName: rawName,
  }).name;
  const eligible = (p: Player) =>
    !p.id.startsWith("pitch-") &&
    !(incomingId && hasConflictingAuthoritativeIds(p.id, incomingId));
  if (incomingId) {
    const firstById = new Map<string, number>();
    players.forEach((p, i) => {
      if (!p.id.startsWith("pitch-") && !firstById.has(p.id)) firstById.set(p.id, i);
    });
    for (const cid of [incomingId, `api-p-${incomingId}`, `af-p-${incomingId}`]) {
      const i = firstById.get(cid);
      if (i !== undefined && eligible(players[i])) return i;
    }
  }
  return players.findIndex(
    (p) =>
      eligible(p) &&
      (doesIdentityMatchPlayer(p, incomingId, rawName) ||
        p.name.trim() === canonicalName)
  );
}

/** Index of the store player the fixture's single entry was bound to; -1 when a new player was listed. */
function boundIndex(before: Player[], after: Player[], fixtureId: string): number {
  if (after.length === before.length + 1) {
    assert.equal(after[after.length - 1].matchId, fixtureId);
    return -1;
  }
  assert.equal(after.length, before.length, "at most one player may be listed");
  const bound = after
    .map((p, i) => (p.matchId === fixtureId ? i : -1))
    .filter((i) => i !== -1);
  assert.equal(bound.length, 1, "exactly one store player must be rebound");
  return bound[0];
}

let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)];

const NAME_POOL = [
  "Lucas Silva",
  "lucas silva",
  "Martin Ødegaard",
  "Martin Odegaard",
  "Edin Dedić",
  "Fabian Schär",
  "Heung-Min Son",
  "손흥민",
  "Son Heung-Min",
  "James Maddison",
  "제임스 매디슨",
  "Kai Novak",
  "Hugo Moreau",
  "Theo Bernard",
  "Yuto Ito",
  "Min-jae Kim",
  "-",
];

function buildLargeStore(size: number): Player[] {
  const players: Player[] = [];
  for (let i = 0; i < size; i++) {
    const r = rnd();
    const id =
      r < 0.05
        ? `pitch-demo-${i}`
        : r < 0.15
        ? pick(["p-son", "p-maddison", "p-odegaard", `p-custom-${i}`])
        : r < 0.45
        ? `af-p-${1000 + (i % 400)}`
        : r < 0.6
        ? `api-p-${2000 + (i % 300)}`
        : r < 0.7
        ? `api-p-ext-${i}`
        : r < 0.8
        ? String(3000 + (i % 200))
        : `api-p-team-${i}`;
    const name =
      r < 0.85 ? pick(NAME_POOL) : r < 0.9 ? "   " : `Unique Player ${i}`;
    const englishName =
      rnd() < 0.2 ? pick(NAME_POOL) : rnd() < 0.1 ? "" : name;
    players.push(
      makePlayer({
        id,
        name,
        englishName,
        matchId: `m-store-${i % 50}`,
        teamId: `store-${i % 60}`,
        teamName: `Store ${i % 60} FC`,
        teamShort: `S${i % 60}`,
      })
    );
  }
  return players;
}

test("index lookup equals the full-scan rule across 1,200 players with namesakes and prefixed ids", () => {
  const store = buildLargeStore(1200);
  const probes: Array<{ id?: string; name: string }> = [];
  for (let i = 0; i < 160; i++) {
    const target = pick(store);
    const numeric = /(\d+)$/.exec(target.id)?.[1] ?? "999999";
    const id = pick([
      undefined,
      target.id,
      numeric,
      `api-p-${numeric}`,
      `af-p-${numeric}`,
      String(900000 + i),
      "p-son",
      "p-unknown-person",
    ]);
    const name = pick([
      target.name,
      target.englishName || target.name,
      ` ${pick(NAME_POOL).toUpperCase()} `,
      pick(NAME_POOL),
      "   ",
      `Brand New ${i}`,
    ]);
    probes.push({ ...(id ? { id } : {}), name });
  }

  let boundCount = 0;
  probes.forEach((probe, i) => {
    const fixtureId = `af-probe-${i}`;
    const fixture = makeFixture(
      fixtureId,
      makeTeam({ id: "probe-home", name: "Probe Home", lineup: [{ ...probe, position: "CM" }] }),
      makeTeam({ id: "probe-away", name: "Probe Away" })
    );
    const after = sync(store, [fixture]);
    const incomingId = probe.id?.trim() || undefined;
    const expected = referenceExistingIndex(store, incomingId, probe.name.trim());
    assert.equal(
      boundIndex(store, after, fixtureId),
      expected,
      `probe ${i} ${JSON.stringify(probe)}`
    );
    if (expected !== -1) boundCount++;
  });
  assert.ok(boundCount > 40, "the probe set must exercise existing-player matches");
});

test("namesakes bind to the lowest eligible index, skipping pitch and opposite-side players", () => {
  const players = [
    makePlayer({ id: "pitch-x-1", name: "Lucas Silva" }),
    makePlayer({ id: "af-p-501", name: "Lucas Silva", matchId: "af-live", teamId: "away-fc", teamName: "Away FC", teamShort: "AWA" }),
    makePlayer({ id: "api-p-ext-9", name: "LUCAS SILVA" }),
    makePlayer({ id: "af-p-502", name: "Lucas Silva" }),
  ];
  const fixture = makeFixture(
    "af-live",
    makeTeam({ id: "home-fc", name: "Home FC", lineup: [{ name: "Lucas Silva", position: "ST" }] }),
    makeTeam({ id: "away-fc", name: "Away FC" })
  );
  const after = sync(players, [fixture]);

  assert.equal(after.length, players.length);
  assert.equal(after[0].matchId, "m-store", "pitch players are never matched");
  assert.equal(after[1].teamName, "Away FC", "the opposite side of the same fixture is skipped");
  assert.equal(after[2].matchId, "af-live", "lowest eligible index wins over later exact-case names");
  assert.equal(after[3].matchId, "m-store");
});

test("prefixed ids match both ways and conflicting numeric ids never merge", () => {
  const players = [
    makePlayer({ id: "777", name: "Bare Id" }),
    makePlayer({ id: "778", name: "Bare Id Two" }),
    makePlayer({ id: "af-p-100", name: "Same Name" }),
  ];
  const fixture = makeFixture(
    "af-prefix",
    makeTeam({
      id: "home-fc",
      name: "Home FC",
      lineup: [
        { id: "api-p-777", name: "Renamed Upstream", position: "CB" },
        { id: "af-p-778", name: "Other Upstream", position: "CB" },
        { id: "200", name: "Same Name", position: "CB" },
      ],
    }),
    makeTeam({ id: "away-fc", name: "Away FC" })
  );
  const after = sync(players, [fixture]);

  assert.equal(after[0].matchId, "af-prefix");
  assert.equal(after[1].matchId, "af-prefix");
  assert.equal(after[2].matchId, "m-store", "af-p-100 and 200 are different players");
  assert.equal(after.length, players.length + 1);
  assert.equal(after[3].id, "api-p-200");
});

test("a player renamed by one fixture is found by its new identity in a later fixture of the same sync", () => {
  // No englishName, so the dictionary entry is only reached through the incoming
  // name, which renames the player to the entry's English name.
  const players = [
    makePlayer({ id: "api-p-ext-1", name: "Mystery", englishName: "" }),
  ];
  const first = makeFixture(
    "af-first",
    makeTeam({ id: "home-fc", name: "Home FC", lineup: [{ id: "api-p-ext-1", name: "Heung-Min Son", position: "LW" }] }),
    makeTeam({ id: "away-fc", name: "Away FC" })
  );
  const second = makeFixture(
    "af-second",
    makeTeam({ id: "club-fc", name: "Club FC", lineup: [{ name: "Son Heung-Min", position: "LW" }] }),
    makeTeam({ id: "rival-fc", name: "Rival FC" }),
    // A player of two matches follows the running one.
    { status: "LIVE", rawStatus: "2H", minute: 60 }
  );
  const after = sync(players, [first, second]);

  assert.equal(after.length, 1, "the renamed player must not be listed twice");
  assert.equal(after[0].name, "Heung-Min Son");
  assert.equal(after[0].matchId, "af-second");
});

test("names that normalize to an empty key still match by trimmed lowercase text", () => {
  const players = [
    makePlayer({ id: "af-p-10", name: "Bob Smith", englishName: "Robert Smith" }),
    makePlayer({ id: "af-p-11", name: "Bob Smith", englishName: "-" }),
  ];
  const fixture = makeFixture(
    "af-dash",
    makeTeam({ id: "home-fc", name: "Home FC", lineup: [{ name: "-", position: "CM" }] }),
    makeTeam({ id: "away-fc", name: "Away FC" })
  );
  const after = sync(players, [fixture]);

  assert.equal(after.length, 2);
  assert.equal(after[0].matchId, "m-store");
  assert.equal(after[1].matchId, "af-dash");
});

test("events of a demo match bind by name to a store player listed under another id", () => {
  const players = [
    makePlayer({ id: "p-odegaard", name: "Martin Ødegaard", teamId: "ars", teamName: "Arsenal", teamShort: "ARS" }),
  ];
  const events: ApiMatchEvent[] = [
    { id: "ev-1", minute: 30, type: "GOAL", playerName: "Martin Odegaard", teamName: "Arsenal" },
  ];
  const lineup: ApiLineupPlayer[] = [{ id: "37127", name: "Martin Ødegaard", position: "CAM" }];
  const fixture = makeFixture(
    "m-ars",
    makeTeam({ id: "ars", name: "Arsenal", shortName: "ARS", lineup }),
    makeTeam({ id: "che", name: "Chelsea", shortName: "CHE" }),
    { events, utcDate: undefined, status: "LIVE", minute: 60 }
  );
  const after = sync(players, [fixture]);

  assert.equal(after.length, 1);
  assert.equal(after[0].matchId, "m-ars");
  assert.equal(after[0].events?.filter((e) => e.type === "GOAL").length, 1);
  assert.equal(after[0].stats.goals, 1);
});

test("a whitespace-only lineup name without an id lists a new player and leaves the store untouched", () => {
  const players = [
    makePlayer({ id: "af-p-1", name: "Lucas Silva" }),
    makePlayer({ id: "af-p-2", name: "   " }),
  ];
  const fixture = makeFixture(
    "af-blank",
    makeTeam({ id: "home-fc", name: "Home FC", lineup: [{ name: "   ", position: "GK" }] }),
    makeTeam({ id: "away-fc", name: "Away FC" })
  );
  const after = sync(players, [fixture]);

  assert.equal(after.length, 3);
  assert.equal(after[0].matchId, "m-store");
  assert.equal(after[1].matchId, "m-store");
  assert.equal(after[2].matchId, "af-blank");
});

test("a dictionary id renames the incoming entry, and that canonical name or a punctuation-only name still binds", () => {
  // "p-son" resolves to the dictionary name "Heung-Min Son" through its id alone,
  // so only the store player's exact trimmed name can match it.
  const byCanonicalName = [
    makePlayer({ id: "af-p-5", name: "Heung-Min Son", englishName: "Sonny" }),
  ];
  const first = sync(byCanonicalName, [
    makeFixture(
      "af-canonical",
      makeTeam({ id: "home-fc", name: "Home FC", lineup: [{ id: "p-son", name: "Mystery Guy", position: "LW" }] }),
      makeTeam({ id: "away-fc", name: "Away FC" })
    ),
  ]);
  assert.equal(first.length, 1);
  assert.equal(first[0].matchId, "af-canonical");

  // "-" normalizes to an empty identity key; only the lowercase name text matches.
  const byDashName = [
    makePlayer({ id: "af-p-9", name: "-", englishName: "Dash Person" }),
  ];
  const second = sync(byDashName, [
    makeFixture(
      "af-dash-name",
      makeTeam({ id: "home-fc", name: "Home FC", lineup: [{ id: "p-son", name: "-", position: "LW" }] }),
      makeTeam({ id: "away-fc", name: "Away FC" })
    ),
  ]);
  assert.equal(second.length, 1);
  assert.equal(second[0].matchId, "af-dash-name");
});
