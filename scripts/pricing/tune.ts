/**
 * Measures the numbers of the pricing rules on finished matches: rates, timing, cards, and
 * how much a team's or player's own record counts. The weights of the events, the clean-sheet
 * values, the price limit, and the average stoppage lengths are rules, not measurements.
 */
import {
  getPricingPositionGroup,
  type MatchPricingConfig,
  type PositionRates,
  type PricingPositionGroup,
} from "../../src/lib/matchPricingConfig.ts";
import { computeOnPitchShares } from "../../src/lib/matchRates.ts";
import type { ApiFootballRawFixtureItem } from "../../src/lib/providers/ApiFootballProvider.ts";
import {
  getPositionLine,
  normalizeDetailedPosition,
  type FixtureRates,
  type Match,
} from "../../src/types/index.ts";
import {
  findFirstRed,
  prepareFixtures,
  traceMatch,
  type MatchTrace,
  type ReplayPlayer,
} from "./replay.ts";

const TEAM_SHRINKAGE = [2, 3, 5, 8, 12, 20];
const PLAYER_SHRINKAGE = [4, 8, 12, 16, 24, 32, 48, 64];

interface SlottedGoal {
  slot: number;
  isHome: boolean;
  scorerId?: string;
  assistId?: string;
}

interface TracedMatch extends MatchTrace {
  match: Match;
  goals: SlottedGoal[];
}

interface Tally {
  events: number;
  exposure: number;
}

/** Events per exposure; without any event the starting value stays. */
const rateOf = ({ events, exposure }: Tally, start: number) =>
  events > 0 && exposure > 0 ? events / exposure : start;

/** Running totals of a value per slot: `sumBetween(from, to)` covers the slots after `from` up to `to`. */
function createSlotSum(timing: MatchTrace["timing"], valueOf: (slot: MatchTrace["timing"][number]) => number) {
  const totals = [0];
  for (const slot of timing) totals.push(totals[totals.length - 1] + valueOf(slot));
  return (from: number, to: number) => {
    const last = Math.min(to, timing.length - 1);
    return last > from ? totals[last + 1] - totals[from + 1] : 0;
  };
}

/** Share of a match's goals in a slot, as the pricer charges it for a finished match. */
const goalTimeOf =
  ({ goalTiming, averageStoppageMinutes }: MatchPricingConfig) =>
  ({ phase, stoppageMinute }: MatchTrace["timing"][number]) => {
    if (phase === "HT") return 0;
    const half = phase === "1H" ? "firstHalf" : "secondHalf";
    if (stoppageMinute === undefined) return goalTiming[half] / 45;
    const average = averageStoppageMinutes[half];
    return stoppageMinute <= average ? goalTiming[`${half}Stoppage`] / average : 0;
  };

function traceFixture(match: Match, config: MatchPricingConfig): TracedMatch {
  const trace = traceMatch(match, config);
  const goals = (match.scoringTimeline ?? []).map((entry) => ({
    slot: trace.findSlot(entry.minute, entry.extraMinute),
    isHome: entry.side === "HOME",
    ...(entry.isOwnGoal ? {} : { scorerId: entry.scorerId, assistId: entry.assistId }),
  }));
  return { ...trace, match, goals };
}

function measureGoalTiming(
  matches: readonly TracedMatch[],
  start: MatchPricingConfig["goalTiming"]
): MatchPricingConfig["goalTiming"] {
  const counts = { firstHalf: 0, firstHalfStoppage: 0, secondHalf: 0, secondHalfStoppage: 0 };
  let total = 0;
  for (const { timing, goals } of matches) {
    for (const { slot } of goals) {
      const { phase, stoppageMinute } = timing[slot];
      const half = phase === "1H" ? "firstHalf" : "secondHalf";
      if (stoppageMinute === undefined) counts[half] += 1;
      else counts[`${half}Stoppage`] += 1;
      total += 1;
    }
  }
  if (total === 0) return start;
  return {
    firstHalf: counts.firstHalf / total,
    firstHalfStoppage: counts.firstHalfStoppage / total,
    secondHalf: counts.secondHalf / total,
    secondHalfStoppage: counts.secondHalfStoppage / total,
  };
}

function measureShareOfGoals(
  matches: readonly TracedMatch[],
  start: MatchPricingConfig["playerShareOfGoals"]
): MatchPricingConfig["playerShareOfGoals"] {
  const goals = matches.flatMap((match) => match.goals);
  const count = goals.length;
  if (count === 0) return start;
  return {
    scored: goals.filter(({ scorerId }) => scorerId !== undefined).length / count,
    assisted: goals.filter(({ assistId }) => assistId !== undefined).length / count,
  };
}

type RateRow =
  | { table: "positionRates"; group: PricingPositionGroup }
  | { table: "benchRates"; group: "FW" | "MF" | "DF" };

/** The row that prices this player, or null where the real position is unknown. */
function getRateRow({ entry, isStarter }: ReplayPlayer): RateRow | null {
  const position = normalizeDetailedPosition(entry.position);
  const line = getPositionLine(position);
  if (isStarter) {
    return entry.grid || line === "GK"
      ? { table: "positionRates", group: getPricingPositionGroup(position) }
      : null;
  }
  return line === "GK" ? null : { table: "benchRates", group: line };
}

/** Replaces one kind of event in both rate tables by the measured events per exposure. */
function measureRates(
  matches: readonly TracedMatch[],
  start: MatchPricingConfig,
  kind: keyof PositionRates,
  measure: (player: ReplayPlayer, match: TracedMatch) => Tally
): Pick<MatchPricingConfig, "positionRates" | "benchRates"> {
  const tallies = new Map<string, Tally>();
  for (const match of matches) {
    for (const player of match.players) {
      const row = getRateRow(player);
      if (!row) continue;
      const key = `${row.table}-${row.group}`;
      const tally = tallies.get(key) ?? { events: 0, exposure: 0 };
      const { events, exposure } = measure(player, match);
      tallies.set(key, { events: tally.events + events, exposure: tally.exposure + exposure });
    }
  }
  const update = (table: RateRow["table"], group: string, rates: PositionRates): PositionRates => {
    const tally = tallies.get(`${table}-${group}`);
    return tally ? { ...rates, [kind]: rateOf(tally, rates[kind]) } : rates;
  };
  const { positionRates, benchRates } = start;
  return {
    positionRates: {
      ST: update("positionRates", "ST", positionRates.ST),
      AM: update("positionRates", "AM", positionRates.AM),
      CM: update("positionRates", "CM", positionRates.CM),
      DF: update("positionRates", "DF", positionRates.DF),
      GK: update("positionRates", "GK", positionRates.GK),
    },
    benchRates: {
      FW: update("benchRates", "FW", benchRates.FW),
      MF: update("benchRates", "MF", benchRates.MF),
      DF: update("benchRates", "DF", benchRates.DF),
    },
  };
}

function measureScoringRates(matches: readonly TracedMatch[], start: MatchPricingConfig) {
  const regularMinutes = new Map(
    matches.map((match) => [
      match,
      createSlotSum(match.timing, ({ phase, stoppageMinute }) =>
        phase === "HT" || stoppageMinute !== undefined ? 0 : 1 / 90
      ),
    ])
  );
  const measureBy = (idKey: "scorerId" | "assistId") => (player: ReplayPlayer, match: TracedMatch) => ({
    events: match.goals.filter((goal) => goal[idKey] === player.id).length,
    exposure: regularMinutes.get(match)?.(player.entrySlot, player.exitSlot) ?? 0,
  });
  const withGoals = { ...start, ...measureRates(matches, start, "goals", measureBy("scorerId")) };
  return measureRates(matches, withGoals, "assists", measureBy("assistId"));
}

/** Card rates per full match spent unbooked or booked, in the card timing the pricer charges. */
function measureCards(
  matches: readonly TracedMatch[],
  start: MatchPricingConfig
): Pick<MatchPricingConfig, "positionRates" | "benchRates" | "cards"> {
  let [early, all] = [0, 0];
  for (const { players, halfTimeSlot } of matches) {
    for (const { bookedSlot } of players) {
      if (bookedSlot === undefined) continue;
      all += 1;
      if (bookedSlot < halfTimeSlot) early += 1;
    }
  }
  const firstHalfShare = rateOf({ events: early, exposure: all }, start.cards.firstHalfShare);
  const cardTime = new Map(
    matches.map((match) => [
      match,
      createSlotSum(match.timing, ({ phase, stoppageMinute }) => {
        if (phase === "HT" || stoppageMinute !== undefined) return 0;
        return (phase === "1H" ? firstHalfShare : 1 - firstHalfShare) / 45;
      }),
    ])
  );
  /** The slot of a booking still counts as unbooked, as in the pricer. */
  const exposureOf = (player: ReplayPlayer, match: TracedMatch) => {
    const between = cardTime.get(match);
    const { entrySlot, exitSlot, bookedSlot = Infinity } = player;
    return {
      unbooked: between?.(entrySlot, Math.min(exitSlot, bookedSlot)) ?? 0,
      booked: between?.(bookedSlot, exitSlot) ?? 0,
    };
  };

  const direct: Tally = { events: 0, exposure: 0 };
  const booked: Tally = { events: 0, exposure: 0 };
  for (const match of matches) {
    for (const player of match.players) {
      const exposure = exposureOf(player, match);
      direct.exposure += exposure.unbooked;
      booked.exposure += exposure.booked;
      if (player.redSlot === undefined) continue;
      const isBooked = player.bookedSlot !== undefined && player.bookedSlot < player.redSlot;
      (isBooked ? booked : direct).events += 1;
    }
  }
  return {
    ...measureRates(matches, start, "yellowCards", (player, match) => ({
      events: player.bookedSlot === undefined ? 0 : 1,
      exposure: exposureOf(player, match).unbooked,
    })),
    cards: {
      firstHalfShare,
      directRed: rateOf(direct, start.cards.directRed),
      bookedRed: rateOf(booked, start.cards.bookedRed),
    },
  };
}

interface RatedMatch extends TracedMatch {
  rates: FixtureRates;
}

const teamGoalsOf = ({ teamGoals }: FixtureRates, isHome: boolean) =>
  isHome ? teamGoals.home : teamGoals.away;

/** Log-likelihood of a count without the part that does not depend on the expectation. */
const poissonScore = (count: number, expected: number) =>
  expected > 0 ? count * Math.log(expected) - expected : 0;

function pickBest(candidates: readonly number[], scoreOf: (candidate: number) => number): number {
  let best = { candidate: candidates[0], score: -Infinity };
  for (const candidate of candidates) {
    const score = scoreOf(candidate);
    if (score > best.score) best = { candidate, score };
  }
  return best.candidate;
}

function scoreTeamGoals(matches: readonly RatedMatch[]): number {
  let score = 0;
  for (const { goals, rates } of matches) {
    for (const isHome of [true, false]) {
      const count = goals.filter((goal) => goal.isHome === isHome).length;
      score += poissonScore(count, teamGoalsOf(rates, isHome));
    }
  }
  return score;
}

/** Goals of both teams from the first red card to the second or full time, against the expected ones. */
function measureRedCard(
  matches: readonly RatedMatch[],
  config: MatchPricingConfig
): MatchPricingConfig["redCard"] {
  const shortHanded: Tally = { events: 0, exposure: 0 };
  const opponent: Tally = { events: 0, exposure: 0 };
  for (const { players, timing, goals, rates } of matches) {
    const first = findFirstRed(players);
    if (!first) continue;
    const later = players.flatMap(({ redSlot }) =>
      redSlot !== undefined && redSlot > first.slot ? [redSlot] : []
    );
    const isAlone = players.filter(({ redSlot }) => redSlot === first.slot).length === 1;
    if (!isAlone) continue;
    const end = Math.min(timing.length - 1, ...later);
    const share = createSlotSum(timing, goalTimeOf(config))(first.slot, end);
    for (const tally of [shortHanded, opponent]) {
      const isHome = tally === shortHanded ? first.isHome : !first.isHome;
      tally.exposure += teamGoalsOf(rates, isHome) * share;
      tally.events += goals.filter(
        ({ slot, isHome: isHomeGoal }) => isHomeGoal === isHome && slot > first.slot && slot <= end
      ).length;
    }
  }
  return {
    shortHanded: rateOf(shortHanded, config.redCard.shortHanded),
    opponent: rateOf(opponent, config.redCard.opponent),
  };
}

/** Likelihood of each player's goals and assists while on the pitch. */
function scorePlayers(matches: readonly RatedMatch[], config: MatchPricingConfig): number {
  let score = 0;
  for (const { players, timing, goals, rates } of matches) {
    const goalTime = createSlotSum(timing, goalTimeOf(config));
    const reds = players.flatMap(({ redSlot, isHome }) =>
      redSlot === undefined ? [] : [{ redSlot, isHome }]
    );
    const expected = new Map(players.map(({ id }) => [id, { goals: 0, assists: 0 }]));
    const changes = [
      ...new Set(players.flatMap(({ entrySlot, exitSlot }) => [entrySlot, exitSlot])),
    ].sort((a, b) => a - b);
    changes.forEach((from, index) => {
      const to = Math.min(changes[index + 1] ?? Infinity, timing.length - 1);
      const time = goalTime(from, to);
      if (time === 0) return;
      for (const isHome of [true, false]) {
        const onPitch = players.filter(
          (player) =>
            player.isHome === isHome && player.entrySlot <= from && player.exitSlot > from
        );
        const teamGoals = reds
          .filter(({ redSlot }) => redSlot <= from)
          .reduce(
            (total, red) =>
              total *
              (red.isHome === isHome ? config.redCard.shortHanded : config.redCard.opponent),
            teamGoalsOf(rates, isHome)
          );
        const shares = computeOnPitchShares(
          onPitch.map(({ id }) => ({ id, ...rates.players[id] })),
          config
        );
        for (const [id, { goalShare, assistShare }] of shares) {
          const player = expected.get(id);
          if (!player) continue;
          player.goals += teamGoals * time * goalShare;
          player.assists += teamGoals * time * assistShare;
        }
      }
    });
    for (const { id, entrySlot } of players) {
      // The entry slot is not part of the expectation.
      const count = (idKey: "scorerId" | "assistId") =>
        goals.filter((goal) => goal[idKey] === id && goal.slot > entrySlot).length;
      const player = expected.get(id);
      if (!player) continue;
      score += poissonScore(count("scorerId"), player.goals);
      score += poissonScore(count("assistId"), player.assists);
    }
  }
  return score;
}

/**
 * The config with every measured number replaced. The last three steps use only matches of
 * teams with enough earlier matches, with the rates known at kickoff.
 */
export function estimateConfig(
  seasons: readonly ApiFootballRawFixtureItem[][],
  start: MatchPricingConfig
): MatchPricingConfig {
  const fixtures = seasons.flat();
  const traced = new Map(
    prepareFixtures(fixtures, start).prepared.map(({ match }) => [
      match.id,
      traceFixture(match, start),
    ])
  );
  const matches = [...traced.values()];
  const rateMatches = (config: MatchPricingConfig): RatedMatch[] =>
    prepareFixtures(fixtures, config).prepared.flatMap(({ match, rates, hasHistory }) => {
      const trace = traced.get(match.id);
      return hasHistory && trace ? [{ ...trace, rates }] : [];
    });

  let config: MatchPricingConfig = {
    ...start,
    ...measureScoringRates(matches, start),
    goalTiming: measureGoalTiming(matches, start.goalTiming),
    playerShareOfGoals: measureShareOfGoals(matches, start.playerShareOfGoals),
  };
  config = { ...config, ...measureCards(matches, config) };
  const withShrinkage = (change: Partial<MatchPricingConfig["shrinkage"]>) => ({
    ...config,
    shrinkage: { ...config.shrinkage, ...change },
  });
  config = withShrinkage({
    team: pickBest(TEAM_SHRINKAGE, (team) => scoreTeamGoals(rateMatches(withShrinkage({ team })))),
  });
  config = { ...config, redCard: measureRedCard(rateMatches(config), config) };
  return withShrinkage({
    player: pickBest(PLAYER_SHRINKAGE, (player) => {
      const candidate = withShrinkage({ player });
      return scorePlayers(rateMatches(candidate), candidate);
    }),
  });
}
