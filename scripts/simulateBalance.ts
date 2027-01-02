/**
 * Prices synthetic matches with the production v3 pricer and reports the average result of
 * buying and holding, for match rates built from 0, 5, 10, and 15 earlier matches.
 *
 * node --experimental-strip-types scripts/simulateBalance.ts --matches=2000 --seeds=5
 */
import { parseArgs } from "node:util";
import {
  createMatchPricer,
  type MatchPlayerPrice,
  type MinuteReturn,
} from "../src/lib/matchPricing.ts";
import {
  getPositionRates,
  getPricingPositionGroup,
  MATCH_PRICING_CONFIG as CONFIG,
  type PricingPositionGroup,
} from "../src/lib/matchPricingConfig.ts";
import { computePlayerRate, computeTeamGoals, type TeamTotals } from "../src/lib/matchRates.ts";
import type {
  ApiLineupPlayer,
  ApiMatchEvent,
  FixtureRates,
  Match,
  Position,
  ScoringEntry,
} from "../src/types/index.ts";
import {
  createRng,
  evaluateCheck,
  formatChecks,
  MIN_MATCHES,
  type TradeSample,
} from "./pricing/gate.ts";

const DATA_LEVELS = [0, 5, 10, 15];
const JUDGED_LEVEL = 15;
const BASE_PRICE = 10000;
const HOME_GOALS = 1.5;
const AWAY_GOALS = 1.25;
const AVERAGE_GOALS = (HOME_GOALS + AWAY_GOALS) / 2;
const TEAM_SPREAD = 0.25;
const PLAYER_SPREAD = 0.5;
const SCORE_EFFECT = 0.1;
const STRONG_RATIO = 1.8;
const LEAGUE_FIXTURES_PER_ROUND = 10;
const SUBSTITUTE_MINUTES_PER_MATCH = 25;
const MIN_SHARE_MOVING = 0.9;

type Rng = () => number;
type Side = "HOME" | "AWAY";
const otherSide = (side: Side): Side => (side === "HOME" ? "AWAY" : "HOME");

const FORMATIONS: readonly (readonly [Position, string][])[] = [
  [
    ["GK", "1:1"],
    ["LB", "2:1"],
    ["CB", "2:2"],
    ["CB", "2:3"],
    ["RB", "2:4"],
    ["CM", "3:1"],
    ["DM", "3:2"],
    ["CM", "3:3"],
    ["LW", "4:1"],
    ["ST", "4:2"],
    ["RW", "4:3"],
  ],
  [
    ["GK", "1:1"],
    ["LB", "2:1"],
    ["CB", "2:2"],
    ["CB", "2:3"],
    ["RB", "2:4"],
    ["DM", "3:1"],
    ["DM", "3:2"],
    ["LAM", "4:1"],
    ["CAM", "4:2"],
    ["RAM", "4:3"],
    ["ST", "5:1"],
  ],
];

/** True role and the position the lineup normalizer would invent for the same line. */
const BENCH: readonly { group: PricingPositionGroup; line: string; position: Position }[] = [
  { group: "GK", line: "GK", position: "GK" },
  { group: "DF", line: "DF", position: "LB" },
  { group: "DF", line: "DF", position: "CB" },
  { group: "AM", line: "MF", position: "DM" },
  { group: "CM", line: "MF", position: "CM" },
  { group: "ST", line: "FW", position: "LW" },
  { group: "AM", line: "FW", position: "ST" },
];

const LINE_OF_GROUP: Record<PricingPositionGroup, string> = {
  GK: "GK",
  DF: "DF",
  CM: "MF",
  AM: "FW",
  ST: "FW",
};

interface SimPlayer {
  id: string;
  side: Side;
  group: PricingPositionGroup;
  line: string;
  isStarter: boolean;
  entry: ApiLineupPlayer;
  goalRate: number;
  assistRate: number;
}

interface World {
  match: Match;
  players: SimPlayer[];
  strength: Record<Side, { attack: number; defense: number }>;
  trueGoals: { home: number; away: number };
  /** Side of the match's first red card; absent when both teams got it in the same slot. */
  firstRed?: { side: Side; minute: number; stoppageMinute?: number };
}

function sampleNormal(rng: Rng): number {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

/** Log-normal with mean 1. */
const sampleSpread = (spread: number, rng: Rng) =>
  Math.exp(spread * sampleNormal(rng) - (spread * spread) / 2);

function samplePoisson(lambda: number, rng: Rng): number {
  const limit = Math.exp(-lambda);
  let count = 0;
  for (let product = rng(); product > limit; product *= rng()) count += 1;
  return count;
}

const sampleInteger = (min: number, max: number, rng: Rng) =>
  min + Math.floor(rng() * (max - min + 1));

function pickWeighted<T>(items: readonly T[], weightOf: (item: T) => number, rng: Rng): T {
  let left = rng() * items.reduce((sum, item) => sum + weightOf(item), 0);
  for (const item of items) {
    left -= weightOf(item);
    if (left < 0) return item;
  }
  return items[items.length - 1];
}

function createSquad(side: Side, rng: Rng): SimPlayer[] {
  const formation = FORMATIONS[sampleInteger(0, FORMATIONS.length - 1, rng)];
  const firstId = side === "HOME" ? 1 : 101;
  const create = (
    index: number,
    group: PricingPositionGroup,
    line: string,
    position: Position,
    grid?: string
  ): SimPlayer => {
    const id = `af-p-${firstId + index}`;
    const rates = CONFIG.positionRates[group];
    return {
      id,
      side,
      group,
      line,
      isStarter: grid !== undefined,
      entry: { id, name: `Player ${firstId + index}`, position, ...(grid ? { grid } : {}) },
      goalRate: rates.goals * sampleSpread(PLAYER_SPREAD, rng),
      assistRate: rates.assists * sampleSpread(PLAYER_SPREAD, rng),
    };
  };
  return [
    ...formation.map(([position, grid], index) => {
      const group = getPricingPositionGroup(position);
      return create(index, group, LINE_OF_GROUP[group], position, grid);
    }),
    ...BENCH.map(({ group, line, position }, index) =>
      create(formation.length + index, group, line, position)
    ),
  ];
}

/** Plays one match minute by minute from the true probabilities. */
function simulateWorld(matchId: string, rng: Rng): World {
  const { goalTiming, averageStoppageMinutes, cards, playerShareOfGoals, redCard } = CONFIG;
  const sampleStrength = () => ({
    attack: sampleSpread(TEAM_SPREAD, rng),
    defense: sampleSpread(TEAM_SPREAD, rng),
  });
  const strength = { HOME: sampleStrength(), AWAY: sampleStrength() };
  const trueGoals = {
    home: HOME_GOALS * strength.HOME.attack * strength.AWAY.defense,
    away: AWAY_GOALS * strength.AWAY.attack * strength.HOME.defense,
  };
  const players = [...createSquad("HOME", rng), ...createSquad("AWAY", rng)];
  const onPitch = new Set(players.filter((player) => player.isStarter));
  const booked = new Set<SimPlayer>();
  const goalRate = { HOME: trueGoals.home, AWAY: trueGoals.away };
  const score = { HOME: 0, AWAY: 0 };
  const scoringTimeline: ScoringEntry[] = [];
  const events: ApiMatchEvent[] = [];
  const stoppagePlayed = {
    firstHalf: sampleInteger(1, 6, rng),
    secondHalf: sampleInteger(2, 12, rng),
  };
  let firstRed: World["firstRed"];
  let sawRed = false;

  const substitutionMinutes = {
    HOME: Array.from({ length: sampleInteger(3, 5, rng) }, () => sampleInteger(55, 85, rng)),
    AWAY: Array.from({ length: sampleInteger(3, 5, rng) }, () => sampleInteger(55, 85, rng)),
  };

  const playSlot = (
    minute: number,
    extraMinute: number | undefined,
    goalTime: number,
    cardTime: number
  ) => {
    const when = { minute, ...(extraMinute !== undefined ? { extraMinute } : {}) };
    const addEvent = (type: ApiMatchEvent["type"], player: SimPlayer) =>
      events.push({
        id: `${type}-${player.id}`,
        ...when,
        type,
        playerId: player.id,
        playerName: player.entry.name,
      });

    const lead = Math.sign(score.HOME - score.AWAY);
    for (const side of ["HOME", "AWAY"] as const) {
      const sideLead = side === "HOME" ? lead : -lead;
      const goals = samplePoisson(goalRate[side] * goalTime * (1 - SCORE_EFFECT * sideLead), rng);
      for (let i = 0; i < goals; i += 1) {
        score[side] += 1;
        const id = `goal-${scoringTimeline.length}`;
        if (rng() >= playerShareOfGoals.scored) {
          scoringTimeline.push({ id, ...when, side, isOwnGoal: true });
          continue;
        }
        const team = [...onPitch].filter((player) => player.side === side);
        const scorer = pickWeighted(team, (player) => player.goalRate, rng);
        const hasAssist = rng() < playerShareOfGoals.assisted / playerShareOfGoals.scored;
        const others = team.filter((player) => player !== scorer);
        const assister = hasAssist
          ? pickWeighted(others, (player) => player.assistRate, rng)
          : undefined;
        scoringTimeline.push({ id, ...when, side, scorerId: scorer.id, assistId: assister?.id });
      }
    }

    const sentOff: SimPlayer[] = [];
    if (cardTime > 0) {
      for (const player of onPitch) {
        const draw = rng();
        const redRate = booked.has(player) ? cards.bookedRed : cards.directRed;
        if (draw < redRate * cardTime) {
          sentOff.push(player);
        } else if (
          !booked.has(player) &&
          draw < (redRate + CONFIG.positionRates[player.group].yellowCards) * cardTime
        ) {
          booked.add(player);
          addEvent("YELLOW_CARD", player);
        }
      }
    }
    for (const player of sentOff) {
      onPitch.delete(player);
      addEvent("RED_CARD", player);
      goalRate[player.side] *= redCard.shortHanded;
      goalRate[otherSide(player.side)] *= redCard.opponent;
    }
    if (sentOff.length > 0 && !sawRed) {
      sawRed = true;
      if (sentOff.every((player) => player.side === sentOff[0].side)) {
        firstRed = {
          side: sentOff[0].side,
          minute,
          ...(extraMinute !== undefined ? { stoppageMinute: extraMinute } : {}),
        };
      }
    }

    if (extraMinute !== undefined) return;
    for (const side of ["HOME", "AWAY"] as const) {
      const changes = substitutionMinutes[side].filter((planned) => planned === minute).length;
      for (let i = 0; i < changes; i += 1) {
        const used = new Set(events.filter((e) => e.type === "SUB_IN").map((e) => e.playerId));
        const bench = players.filter(
          (player) =>
            player.side === side && !player.isStarter && player.line !== "GK" && !used.has(player.id)
        );
        const substitute = bench[sampleInteger(0, bench.length - 1, rng)];
        const replaceable = [...onPitch].filter(
          (player) => player.side === side && player.isStarter && player.line === substitute.line
        );
        if (replaceable.length === 0) continue;
        const replaced = replaceable[sampleInteger(0, replaceable.length - 1, rng)];
        onPitch.delete(replaced);
        onPitch.add(substitute);
        addEvent("SUB_OUT", replaced);
        addEvent("SUB_IN", substitute);
      }
    }
  };

  for (const half of ["firstHalf", "secondHalf"] as const) {
    const start = half === "firstHalf" ? 0 : 45;
    const cardShare = half === "firstHalf" ? cards.firstHalfShare : 1 - cards.firstHalfShare;
    for (let minute = start + 1; minute <= start + 45; minute += 1) {
      playSlot(minute, undefined, goalTiming[half] / 45, cardShare / 45);
    }
    const perStoppageMinute = goalTiming[`${half}Stoppage`] / averageStoppageMinutes[half];
    for (let extra = 1; extra <= stoppagePlayed[half]; extra += 1) {
      playSlot(start + 45, extra, perStoppageMinute, 0);
    }
  }

  const team = (side: Side, score_: number) => ({
    id: side.toLowerCase(),
    name: `${side} FC`,
    shortName: side,
    color: "#111111",
    score: score_,
    lineup: players.filter((p) => p.side === side && p.isStarter).map((p) => p.entry),
    bench: players.filter((p) => p.side === side && !p.isStarter).map((p) => p.entry),
  });
  return {
    match: {
      id: matchId,
      leagueId: "simulated",
      leagueName: "Simulated League",
      leagueCountry: "",
      status: "FT",
      kickoffTime: "",
      homeTeam: team("HOME", score.HOME),
      awayTeam: team("AWAY", score.AWAY),
      events,
      scoringTimeline,
      stoppagePlayed,
    },
    players,
    strength,
    trueGoals,
    firstRed,
  };
}

/** Rates the pricer would know after `earlierMatches` matches of each team; undefined means neutral rates. */
function sampleRates(world: World, earlierMatches: number, rng: Rng): FixtureRates | undefined {
  if (earlierMatches === 0) return undefined;
  const totals = (side: Side): TeamTotals => {
    const { attack, defense } = world.strength[side];
    let scored = 0;
    let conceded = 0;
    for (let i = 0; i < earlierMatches; i += 1) {
      const [own, opponent] = i % 2 === 0 ? [HOME_GOALS, AWAY_GOALS] : [AWAY_GOALS, HOME_GOALS];
      scored += samplePoisson(own * attack * sampleSpread(TEAM_SPREAD, rng), rng);
      conceded += samplePoisson(opponent * defense * sampleSpread(TEAM_SPREAD, rng), rng);
    }
    return { matches: earlierMatches, scored, conceded };
  };
  const leagueMatches = earlierMatches * LEAGUE_FIXTURES_PER_ROUND;
  const league = {
    matches: leagueMatches,
    homeGoals: samplePoisson(leagueMatches * HOME_GOALS, rng),
    awayGoals: samplePoisson(leagueMatches * AWAY_GOALS, rng),
  };

  const players: FixtureRates["players"] = {};
  for (const side of ["HOME", "AWAY"] as const) {
    const squad = world.players.filter((player) => player.side === side);
    const starters = squad.filter((player) => player.isStarter);
    const goalSum = starters.reduce((sum, player) => sum + player.goalRate, 0);
    const assistSum = starters.reduce((sum, player) => sum + player.assistRate, 0);
    const teamAverage = AVERAGE_GOALS * world.strength[side].attack;
    for (const player of squad) {
      const minutes = earlierMatches * (player.isStarter ? 90 : SUBSTITUTE_MINUTES_PER_MATCH);
      const played = minutes / 90;
      const { scored, assisted } = CONFIG.playerShareOfGoals;
      const goals = (teamAverage * scored * player.goalRate) / goalSum;
      const assists = (teamAverage * assisted * player.assistRate) / assistSum;
      const position = getPositionRates(player.entry);
      players[player.id] = {
        goalRate: computePlayerRate(samplePoisson(goals * played, rng), minutes, position.goals),
        assistRate: computePlayerRate(
          samplePoisson(assists * played, rng),
          minutes,
          position.assists
        ),
      };
    }
  }
  return {
    version: CONFIG.version,
    teamGoals: computeTeamGoals(totals("HOME"), totals("AWAY"), league),
    players,
  };
}

const POSITION_LIMIT = 0.003;
const WINDOW_LIMIT = 0.002;
const WIDE_LIMIT = 0.01;
const CHECKS = {
  ST: POSITION_LIMIT,
  "Attacking midfield and wide": POSITION_LIMIT,
  "Other midfield": POSITION_LIMIT,
  DF: POSITION_LIMIT,
  GK: POSITION_LIMIT,
  "Substitutes, entry to full time": POSITION_LIMIT,
  "44' to half-time, DF and GK": WINDOW_LIMIT,
  "44' to half-time, others": WINDOW_LIMIT,
  "90' to full time, DF and GK": WINDOW_LIMIT,
  "90' to full time, others": WINDOW_LIMIT,
  "Eleven men after a red card": WIDE_LIMIT,
  "Strong team (true), attack": WIDE_LIMIT,
  "Strong team (true), defense": WIDE_LIMIT,
  "Weak team (true), attack": WIDE_LIMIT,
  "Weak team (true), defense": WIDE_LIMIT,
  "Strong team (estimated), attack": WIDE_LIMIT,
  "Strong team (estimated), defense": WIDE_LIMIT,
  "Weak team (estimated), attack": WIDE_LIMIT,
  "Weak team (estimated), defense": WIDE_LIMIT,
} as const;
type CheckName = keyof typeof CHECKS;
const CHECK_NAMES = Object.keys(CHECKS) as CheckName[];

const POSITION_CHECK: Record<PricingPositionGroup, CheckName> = {
  ST: "ST",
  AM: "Attacking midfield and wide",
  CM: "Other midfield",
  DF: "DF",
  GK: "GK",
};

interface LevelReport {
  samples: Record<CheckName, TradeSample[]>;
  starters: number;
  movingStarters: number;
  attackers: number;
  attackersAboveBase: number;
  oneGoalReturns: number[];
}

function createReport(): LevelReport {
  return {
    samples: Object.fromEntries(
      CHECK_NAMES.map((name) => [name, []])
    ) as unknown as LevelReport["samples"],
    starters: 0,
    movingStarters: 0,
    attackers: 0,
    attackersAboveBase: 0,
    oneGoalReturns: [],
  };
}

/** Adds the trades of one priced match. */
function collectTrades(world: World, rates: FixtureRates | undefined, report: LevelReport) {
  const matchId = world.match.id;
  const pricer = createMatchPricer(
    { ...world.match, pricingRates: rates },
    { clock: { phase: "FT", minute: 90 } }
  );
  const add = (name: CheckName, buyPrice: number, sellPrice: number) =>
    report.samples[name].push({ matchId, value: (sellPrice - buyPrice) / buyPrice });
  // Read from the simulated match, not from the pricer, so that a pricer that loses one shows up.
  const findChange = (player: SimPlayer, types: readonly ApiMatchEvent["type"][]) =>
    world.match.events?.find(
      (event) => event.playerId === player.id && types.includes(event.type)
    );
  const neutral = CONFIG.neutralTeamGoals;
  const strengthOf = (goals: { home: number; away: number }, side: Side) => {
    const ratio = side === "HOME" ? goals.home / goals.away : goals.away / goals.home;
    return ratio >= STRONG_RATIO ? "Strong" : ratio <= 1 / STRONG_RATIO ? "Weak" : null;
  };
  const views = [
    ["true", world.trueGoals],
    ["estimated", rates?.teamGoals ?? { home: neutral, away: neutral }],
  ] as const;

  let slotAt: ((minute: number, stoppageMinute?: number) => number) | undefined;
  for (const player of world.players) {
    const entered = findChange(player, ["SUB_IN"]);
    if (!player.isStarter && !entered) continue;
    const left = findChange(player, ["SUB_OUT", "RED_CARD"]);
    const result: MatchPlayerPrice = pricer.price(
      { id: player.id, name: player.entry.name, position: player.entry.position as Position },
      BASE_PRICE
    );
    const returns: MinuteReturn[] = result.minuteReturns;
    slotAt ??= (minute, stoppageMinute) =>
      returns.findIndex(
        (slot) =>
          slot.phase !== "HT" && slot.minute === minute && slot.stoppageMinute === stoppageMinute
      );
    const final = result.currentPrice;
    const entrySlot = entered ? slotAt(entered.minute, entered.extraMinute) : -1;
    const exitSlot = left ? slotAt(left.minute, left.extraMinute) : Infinity;
    const isPlayingAfter = (slot: number) => entrySlot <= slot && slot < exitSlot;
    const isBack = player.group === "DF" || player.group === "GK";
    const isAttack = player.group === "ST" || player.group === "AM";

    const minute44 = slotAt(44);
    if (isPlayingAfter(minute44)) {
      const halfTime = returns.findIndex((slot) => slot.phase === "HT");
      const name = isBack ? "44' to half-time, DF and GK" : "44' to half-time, others";
      add(name, returns[minute44].price, returns[halfTime].price);
    }
    const minute90 = slotAt(90);
    if (isPlayingAfter(minute90)) {
      const name = isBack ? "90' to full time, DF and GK" : "90' to full time, others";
      add(name, returns[minute90].price, final);
    }
    if (world.firstRed && world.firstRed.side !== player.side) {
      const slot = slotAt(world.firstRed.minute, world.firstRed.stoppageMinute);
      if (isPlayingAfter(slot)) add("Eleven men after a red card", returns[slot].price, final);
    }
    if (!player.isStarter) {
      if (isPlayingAfter(entrySlot)) {
        add("Substitutes, entry to full time", returns[entrySlot].price, final);
      }
      continue;
    }

    add(POSITION_CHECK[player.group], BASE_PRICE, final);
    for (const [view, goals] of views) {
      const strength = strengthOf(goals, player.side);
      if (strength && isAttack) add(`${strength} team (${view}), attack`, BASE_PRICE, final);
      if (strength && isBack) add(`${strength} team (${view}), defense`, BASE_PRICE, final);
    }
    let low = 0;
    let high = 0;
    for (const { value } of returns) {
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
    report.starters += 1;
    if (high - low > 0.01) report.movingStarters += 1;
    if (isAttack) {
      report.attackers += 1;
      if (final > BASE_PRICE) report.attackersAboveBase += 1;
      if (result.events.filter((event) => event.type === "GOAL").length === 1) {
        report.oneGoalReturns.push(final / BASE_PRICE - 1);
      }
    }
  }
}

function readCount(value: string | undefined, fallback: number): number {
  const count = Number(value ?? fallback);
  if (!Number.isInteger(count) || count < 1) throw new Error(`Expected a positive integer: ${value}`);
  return count;
}

const formatShare = (share: number) => `${(share * 100).toFixed(1)}%`;

function main() {
  const { values } = parseArgs({
    options: {
      matches: { type: "string" },
      seeds: { type: "string" },
      seed: { type: "string" },
    },
  });
  const matches = readCount(values.matches, 2000);
  const seeds = readCount(values.seeds, 5);
  const firstSeed = readCount(values.seed, 20261228);

  const reports = new Map(DATA_LEVELS.map((level) => [level, createReport()]));
  for (let seed = firstSeed; seed < firstSeed + seeds; seed += 1) {
    const rng = createRng(seed);
    for (let i = 0; i < matches; i += 1) {
      const world = simulateWorld(`s${seed}-m${i}`, rng);
      for (const [level, report] of reports) {
        collectTrades(world, sampleRates(world, level, rng), report);
      }
    }
  }

  const missed: string[] = [];
  for (const [level, report] of reports) {
    const isJudged = level === JUDGED_LEVEL;
    const results = CHECK_NAMES.map((name) =>
      evaluateCheck(name, report.samples[name], isJudged ? CHECKS[name] : null)
    );
    const moving = report.movingStarters / report.starters;
    const oneGoal =
      report.oneGoalReturns.reduce((sum, value) => sum + value, 0) /
      Math.max(1, report.oneGoalReturns.length);
    console.log(`\n## ${level} earlier matches${level === 0 ? " (neutral rates)" : ""}\n`);
    console.log(formatChecks(results));
    console.log(
      `\nStarters ranging over 1%: ${formatShare(moving)}. ` +
        `Attackers above the base price: ${formatShare(report.attackersAboveBase / report.attackers)}. ` +
        `Mean of attackers with one goal: ${formatShare(oneGoal)}.`
    );
    if (!isJudged) continue;
    for (const { name, matches: sampled, mean, limit } of results) {
      if (limit === null) continue;
      if (sampled < MIN_MATCHES) missed.push(`${name} (only ${sampled} matches)`);
      else if (Math.abs(mean) > limit) missed.push(name);
    }
    if (moving < MIN_SHARE_MOVING) missed.push("Starters ranging over 1%");
  }

  console.log(
    missed.length === 0
      ? `\nAll limits met with ${JUDGED_LEVEL} earlier matches (pooled means).`
      : `\nLimits missed with ${JUDGED_LEVEL} earlier matches: ${missed.join("; ")}.`
  );
  if (missed.length > 0) process.exitCode = 1;
}

main();
