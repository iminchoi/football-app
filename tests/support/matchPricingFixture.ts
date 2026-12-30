import type { MatchPricingConfig } from "../../src/lib/matchPricingConfig.ts";
import type {
  ApiLineupPlayer,
  ApiMatchEvent,
  FixtureRates,
  Match,
  PricingClock,
  ScoringEntry,
  TeamInfo,
} from "../../src/types/index.ts";

/** The spec's reference inputs. A literal, so tuning the production config never changes the tests. */
export const REFERENCE_CONFIG: MatchPricingConfig = {
  version: "reference",
  priceLimit: 0.3,
  weights: {
    goal: 0.08,
    assist: 0.04,
    teamGoal: 0.01,
    conceded: -0.02,
    yellowCard: -0.025,
    redCard: -0.15,
  },
  cleanSheet: { halfTime: 0.02, minute75: 0.025 },
  goalTiming: {
    firstHalf: 0.43,
    firstHalfStoppage: 0.02,
    secondHalf: 0.5,
    secondHalfStoppage: 0.05,
  },
  averageStoppageMinutes: { firstHalf: 3, secondHalf: 6 },
  neutralTeamGoals: 1.4,
  teamGoalsRange: { min: 0.4, max: 3.2 },
  minLeagueMatches: 20,
  shrinkage: { team: 5, player: 8 },
  playerShareOfGoals: { scored: 0.97, assisted: 0.7 },
  positionRates: {
    ST: { goals: 0.34, assists: 0.12, yellowCards: 0.1 },
    AM: { goals: 0.21, assists: 0.16, yellowCards: 0.12 },
    CM: { goals: 0.1, assists: 0.1, yellowCards: 0.15 },
    DF: { goals: 0.035, assists: 0.055, yellowCards: 0.18 },
    GK: { goals: 0.001, assists: 0.005, yellowCards: 0.02 },
  },
  benchRates: {
    FW: { goals: 0.275, assists: 0.14, yellowCards: 0.11 },
    MF: { goals: 0.155, assists: 0.13, yellowCards: 0.135 },
    DF: { goals: 0.035, assists: 0.055, yellowCards: 0.18 },
  },
  cards: { firstHalfShare: 0.5, directRed: 0.005, bookedRed: 0.04 },
  redCard: { shortHanded: 0.6, opponent: 1.45 },
};

/** 4-3-3 by shirt number: 2 is a centre-back and 9 the striker. */
const STARTERS = [
  ["GK", "1:1"],
  ["CB", "2:2"],
  ["CB", "2:3"],
  ["LB", "2:1"],
  ["RB", "2:4"],
  ["DM", "3:2"],
  ["CM", "3:1"],
  ["CM", "3:3"],
  ["ST", "4:2"],
  ["LW", "4:1"],
  ["RW", "4:3"],
] as const;
const BENCH = ["ST", "CB", "CM"] as const;

function lineup(team: string, idOffset: number): ApiLineupPlayer[] {
  return STARTERS.map(([position, grid], index) => ({
    id: `af-p-${idOffset + index + 1}`,
    name: `${team} Starter ${index + 1}`,
    position,
    grid,
  }));
}

function bench(team: string, idOffset: number): ApiLineupPlayer[] {
  return BENCH.map((position, index) => ({
    id: `af-p-${idOffset + index + 12}`,
    name: `${team} Substitute ${index + 12}`,
    position,
  }));
}

/** Starter rates add up to 0.97 and 0.70, so shares equal rates while all eleven play. */
export function referenceRates(): FixtureRates {
  const players: FixtureRates["players"] = {};
  for (const offset of [0, 100]) {
    for (let number = 1; number <= 11; number += 1) {
      players[`af-p-${offset + number}`] =
        number === 9
          ? { goalRate: 0.2, assistRate: 0.1 }
          : number === 2
            ? { goalRate: 0.0225, assistRate: 0.033 }
            : { goalRate: (0.97 - 0.2 - 0.0225) / 9, assistRate: (0.7 - 0.1 - 0.033) / 9 };
    }
    players[`af-p-${offset + 12}`] = { goalRate: 0.275, assistRate: 0.14 };
    players[`af-p-${offset + 13}`] = { goalRate: 0.035, assistRate: 0.055 };
    players[`af-p-${offset + 14}`] = { goalRate: 0.155, assistRate: 0.13 };
  }
  return { version: "reference", teamGoals: { home: 1.4, away: 1.4 }, players };
}

/** A goalless 4-3-3 against 4-3-3. Home ids are `af-p-1` to `af-p-14`, away ids `af-p-101` to `af-p-114`. */
export function referenceMatch(overrides: Partial<Match> = {}): Match {
  return {
    id: "af-1",
    leagueId: "af-league-39",
    leagueName: "Reference League",
    leagueCountry: "Reference",
    status: "FT",
    kickoffTime: "종료",
    homeTeam: {
      id: "home",
      name: "Home FC",
      shortName: "HOM",
      color: "#111111",
      lineup: lineup("Home", 0),
      bench: bench("Home", 0),
    },
    awayTeam: {
      id: "away",
      name: "Away FC",
      shortName: "AWY",
      color: "#222222",
      lineup: lineup("Away", 100),
      bench: bench("Away", 100),
    },
    events: [],
    scoringTimeline: [],
    pricingRates: referenceRates(),
    ...overrides,
  };
}

export const FACTS_AT_MS = Date.UTC(2026, 11, 31, 20);

export const goal = (minute: number, scorerId: string, extra: Partial<ScoringEntry> = {}): ScoringEntry => ({
  id: `g-${minute}-${scorerId}`,
  minute,
  side: Number(scorerId.slice(5)) > 100 ? "AWAY" : "HOME",
  scorerId,
  ...extra,
});
export const event = (
  type: ApiMatchEvent["type"],
  playerId: string,
  minute: number,
  extra: Partial<ApiMatchEvent> = {}
): ApiMatchEvent => ({ id: `${type}-${playerId}-${minute}`, minute, type, playerId, playerName: playerId, ...extra });

export interface FactsInput {
  goals?: ScoringEntry[];
  events?: ApiMatchEvent[];
}

/** A stored live match whose settled state is `clock`, read from the provider at `FACTS_AT_MS`. */
export function liveMatch(clock: PricingClock, facts: FactsInput = {}, overrides: Partial<Match> = {}): Match {
  const goals = facts.goals ?? [];
  return referenceMatch({
    status: "LIVE",
    rawStatus: clock.phase === "FT" ? "ET" : clock.phase,
    minute: clock.minute,
    // What the last response listed; only settled facts may count.
    events: [event("GOAL", "af-p-109", 5), event("RED_CARD", "af-p-2", 6)],
    scoringTimeline: [goal(5, "af-p-109")],
    pricingFacts: {
      scoringTimeline: goals,
      events: facts.events ?? [],
      score: {
        home: goals.filter(({ side }) => side === "HOME").length,
        away: goals.filter(({ side }) => side === "AWAY").length,
      },
      clock,
    },
    detailFetchedAtMs: FACTS_AT_MS,
    ...overrides,
  });
}

/** Teammates without a name that matters, so that `team` has the full lineup that prices need. */
function withElevenStarters(team: TeamInfo): TeamInfo {
  const lineup = team.lineup ?? [];
  const others = Array.from({ length: Math.max(0, 11 - lineup.length) }, (_, index) => ({
    id: `af-p-9${team.shortName}${index}`,
    name: `${team.shortName} Teammate ${index + 1}`,
    position: "CM",
  }));
  return { ...team, lineup: [...lineup, ...others] };
}

/** `match` as stored for a real fixture: full lineups and, while it runs, settled facts from its events. */
export function asProviderMatch(match: Match): Match {
  const isHomeEvent = ({ teamName, playerId }: ApiMatchEvent) =>
    teamName !== undefined
      ? teamName === match.homeTeam.name
      : (match.homeTeam.lineup ?? []).some(({ id }) => String(id) === playerId);
  const events = match.events ?? [];
  const scoringTimeline = events
    .filter(({ type }) => type === "GOAL")
    .map((goalEvent): ScoringEntry => ({
      id: goalEvent.id,
      minute: goalEvent.minute,
      side: isHomeEvent(goalEvent) ? "HOME" : "AWAY",
      scorerId: goalEvent.playerId,
      detectedAt: goalEvent.detectedAt,
    }));
  const count = (side: "HOME" | "AWAY") => scoringTimeline.filter((entry) => entry.side === side).length;
  const minute = match.minute ?? 0;
  const phase = minute > 45 ? "2H" : "1H";
  return {
    ...match,
    homeTeam: withElevenStarters(match.homeTeam),
    awayTeam: withElevenStarters(match.awayTeam),
    scoringTimeline,
    ...(match.status === "LIVE"
      ? {
          rawStatus: phase,
          pricingFacts: {
            scoringTimeline,
            events: events.filter(({ type }) => type !== "GOAL"),
            score: { home: count("HOME"), away: count("AWAY") },
            clock: { phase, minute },
          },
        }
      : {}),
  };
}
