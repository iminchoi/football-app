import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { estimateConfig } from "../scripts/pricing/tune.ts";
import { MATCH_PRICING_CONFIG, type MatchPricingConfig } from "../src/lib/matchPricingConfig.ts";
import type {
  ApiFootballRawEvent,
  ApiFootballRawFixtureItem,
} from "../src/lib/providers/ApiFootballProvider.ts";
import { REFERENCE_CONFIG } from "./support/matchPricingFixture.ts";

/** 4-3-3 by shirt number: 1 GK, 2-5 DF, 6-8 CM, 9 ST, 10 LW, 11 RW; 12 F, 13 D, 14 M on the bench. */
const GRIDS = ["1:1", "2:2", "2:3", "2:1", "2:4", "3:2", "3:1", "3:3", "4:2", "4:1", "4:3"];
const LINES = ["G", "D", "D", "D", "D", "M", "M", "M", "F", "F", "F"];
const GROUPS = ["GK", "DF", "DF", "DF", "DF", "CM", "CM", "CM", "ST", "AM", "AM"] as const;
const TEAMS = 20;
const team = (id: number) => ({ id, name: `Team ${id}` });
const playerId = (teamId: number, number: number) => teamId * 100 + number;
const named = (id: number) => ({ id, name: `Player ${id}` });

/**
 * Turns expected amounts into whole events by carrying the remainder, so that totals match
 * the expectation without random noise.
 */
function createCounter() {
  const carried = new Map<string, number>();
  return (key: string, amount: number): number => {
    const total = (carried.get(key) ?? 0.5) + amount;
    const whole = Math.floor(total);
    carried.set(key, total - whole);
    return whole;
  };
}

const at = (elapsed: number, extra: number | null = null) => ({ elapsed, extra });
const cardEvent = (elapsed: number, id: number, detail: string): ApiFootballRawEvent => ({
  time: at(elapsed),
  team: team(Math.floor(id / 100)),
  player: named(id),
  type: "Card",
  detail,
});
const goalEvent = (
  time: { elapsed: number; extra: number | null },
  teamId: number,
  scorer: number,
  assist?: number
): ApiFootballRawEvent => ({
  time,
  team: team(teamId),
  player: named(scorer),
  assist: assist === undefined ? { id: null, name: null } : named(assist),
  type: "Goal",
  detail: "Normal Goal",
});

interface Pairing {
  id: number;
  home: number;
  away: number;
}

/** A double round robin of 20 teams: 380 matches in 38 weeks. */
function createPairings(): Pairing[] {
  const pairings: Pairing[] = [];
  for (let round = 0; round < 2 * (TEAMS - 1); round += 1) {
    const turn = round % (TEAMS - 1);
    for (let i = 0; i < TEAMS / 2; i += 1) {
      const first = i === 0 ? TEAMS - 1 : (turn + i) % (TEAMS - 1);
      const second = (turn + TEAMS - 1 - i) % (TEAMS - 1);
      const isFlipped = (round + i) % 2 === 1 !== round >= TEAMS - 1;
      const [home, away] = isFlipped ? [second, first] : [first, second];
      pairings.push({ id: round * 100 + i + 1, home: home + 1, away: away + 1 });
    }
  }
  return pairings;
}

function rawMatch(
  { id, home, away }: Pairing,
  events: ApiFootballRawEvent[],
  leagueId = 1
) {
  const lineup = (teamId: number) => ({
    team: team(teamId),
    startXI: GRIDS.map((grid, index) => ({
      player: { ...named(playerId(teamId, index + 1)), pos: LINES[index], grid },
    })),
    substitutes: ["F", "D", "M"].map((pos, index) => ({
      player: { ...named(playerId(teamId, index + 12)), pos },
    })),
  });
  const goalsOf = (teamId: number) =>
    events.filter((event) => event.type === "Goal" && event.team?.id === teamId).length;
  const score = { home: goalsOf(home), away: goalsOf(away) };
  const round = Math.floor(id / 100);
  const item: ApiFootballRawFixtureItem = {
    fixture: {
      id: leagueId * 10_000 + id,
      date: new Date(Date.UTC(2023, 7, 1 + round * 7, 12)).toISOString(),
      status: { short: "FT", elapsed: 90 },
    },
    league: { id: leagueId, season: 2023, round: `Regular Season - ${round + 1}` },
    teams: { home: team(home), away: team(away) },
    goals: score,
    score: { fulltime: score },
    lineups: [lineup(home), lineup(away)],
    events,
    players: [home, away].map((teamId) => ({
      team: { id: teamId },
      players: GRIDS.map((_, index) => {
        const id = playerId(teamId, index + 1);
        const scored = events.filter(
          (event) => event.type === "Goal" && event.detail !== "Own Goal" && event.player?.id === id
        );
        const assisted = events.filter(
          (event) => event.type === "Goal" && event.assist?.id === id
        );
        return {
          player: { id },
          statistics: [
            { games: { minutes: 90 }, goals: { total: scored.length, assists: assisted.length } },
          ],
        };
      }),
    })),
  };
  return item;
}

function assertClose(actual: number, expected: number, name: string) {
  assert.ok(
    Math.abs(actual / expected - 1) < 0.1,
    `${name}: ${actual.toFixed(4)} instead of ${expected}`
  );
}

const TRUE_TIMING = {
  firstHalf: 0.38,
  firstHalfStoppage: 0.06,
  secondHalf: 0.44,
  secondHalfStoppage: 0.12,
};
const PERIOD_TIMES = {
  firstHalf: at(20),
  firstHalfStoppage: at(45, 2),
  secondHalf: at(55),
  secondHalfStoppage: at(90, 4),
};
const PERIODS = Object.keys(TRUE_TIMING) as (keyof typeof TRUE_TIMING)[];
const TRUE_RATES = {
  ST: { goals: 0.5, assists: 0.1 },
  AM: { goals: 0.15, assists: 0.25 },
  CM: { goals: 0.06, assists: 0.12 },
  DF: { goals: 0.08, assists: 0.03 },
  GK: { goals: 0.02, assists: 0.03 },
};
/** Goals and assists of a forward who comes on at 60', per match. */
const SUBSTITUTE_GOALS = 0.2;

/** Every starter scores and assists at the rate of the position; one own goal in 20 goals. */
function createScoringSeason(withSubstitutes: boolean): ApiFootballRawFixtureItem[] {
  const count = createCounter();
  /** Shirt numbers still owed an assist, kept for a later match without a fitting goal. */
  const assists: number[] = [];
  return createPairings().map((pairing) => {
    const events: ApiFootballRawEvent[] = [];
    for (const teamId of [pairing.home, pairing.away]) {
      const opponent = teamId === pairing.home ? pairing.away : pairing.home;
      const goals: { time: ReturnType<typeof at>; number: number }[] = [];
      GROUPS.forEach((group, index) => {
        for (const period of PERIODS) {
          const due = count(`${group}-${period}`, TRUE_RATES[group].goals * TRUE_TIMING[period]);
          for (let i = 0; i < due; i += 1) {
            goals.push({ time: PERIOD_TIMES[period], number: index + 1 });
          }
        }
      });
      GROUPS.forEach((group, index) => {
        const due = count(`${group}-assist`, TRUE_RATES[group].assists);
        for (let i = 0; i < due; i += 1) assists.push(index + 1);
      });
      for (const { time, number } of goals) {
        const position = assists.findIndex((assister) => assister !== number);
        const [assister] = position >= 0 ? assists.splice(position, 1) : [];
        events.push(
          goalEvent(
            time,
            teamId,
            playerId(teamId, number),
            assister === undefined ? undefined : playerId(teamId, assister)
          )
        );
      }
      for (const period of PERIODS) {
        const due = count(`own-${period}`, (1.17 / 19) * TRUE_TIMING[period]);
        for (let i = 0; i < due; i += 1) {
          events.push({
            ...goalEvent(PERIOD_TIMES[period], teamId, playerId(opponent, 2)),
            detail: "Own Goal",
          });
        }
      }
      if (withSubstitutes) {
        // The midfielder goes, so that the strikers' minutes stay the same.
        events.push({
          time: at(60),
          team: team(teamId),
          player: named(playerId(teamId, 6)),
          assist: named(playerId(teamId, 12)),
          type: "subst",
          detail: "Substitution 1",
        });
        const due = count("substitute", SUBSTITUTE_GOALS);
        for (let i = 0; i < due; i += 1) {
          events.push(goalEvent(at(75), teamId, playerId(teamId, 12)));
        }
      }
    }
    return rawMatch(pairing, events);
  });
}

describe("estimateConfig", () => {
  const scoring = estimateConfig([createScoringSeason(false)], REFERENCE_CONFIG);

  it("recovers goal timing, which adds up to 1", () => {
    for (const period of PERIODS) {
      assertClose(scoring.goalTiming[period], TRUE_TIMING[period], period);
    }
    const sum = PERIODS.reduce((total, period) => total + scoring.goalTiming[period], 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
  });

  it("adds up to 1 in the production config", () => {
    const sum = PERIODS.reduce((total, key) => total + MATCH_PRICING_CONFIG.goalTiming[key], 0);
    assert.ok(Math.abs(sum - 1) < 1e-9);
  });

  it("recovers goals and assists of each position", () => {
    for (const group of ["ST", "AM", "CM", "DF", "GK"] as const) {
      const { goals, assists } = scoring.positionRates[group];
      assertClose(goals, TRUE_RATES[group].goals, `${group} goals`);
      assertClose(assists, TRUE_RATES[group].assists, `${group} assists`);
    }
  });

  it("recovers the shares of goals with a scorer and an assist", () => {
    const goals = 0.5 + 2 * 0.15 + 3 * 0.06 + 4 * 0.08 + 0.02;
    const assists = 0.1 + 2 * 0.25 + 3 * 0.12 + 4 * 0.03 + 0.03;
    const ownGoals = 1.17 / 19;
    assertClose(1 - scoring.playerShareOfGoals.scored, ownGoals / (goals + ownGoals), "own goals");
    assertClose(scoring.playerShareOfGoals.assisted, assists / (goals + ownGoals), "assists");
  });

  it("measures substitutes by line and keeps them out of the position rates", () => {
    const { positionRates, benchRates } = estimateConfig(
      [createScoringSeason(true)],
      REFERENCE_CONFIG
    );
    assert.equal(positionRates.ST.goals, scoring.positionRates.ST.goals);
    assert.equal(positionRates.AM.goals, scoring.positionRates.AM.goals);
    // On the pitch for 30 minutes.
    assertClose(benchRates.FW.goals, SUBSTITUTE_GOALS * 3, "FW substitutes");
  });

  it("keeps a starting value without any event to measure it by", () => {
    assert.deepEqual(scoring.cards, REFERENCE_CONFIG.cards);
    assert.deepEqual(scoring.redCard, REFERENCE_CONFIG.redCard);
    assert.deepEqual(scoring.benchRates, REFERENCE_CONFIG.benchRates);
    assert.equal(scoring.positionRates.DF.yellowCards, REFERENCE_CONFIG.positionRates.DF.yellowCards);
  });

  it("never changes weights, clean sheets, the limit, or average stoppage", () => {
    const keep = ({
      version,
      weights,
      cleanSheet,
      priceLimit,
      averageStoppageMinutes,
      neutralTeamGoals,
      teamGoalsRange,
      minLeagueMatches,
    }: MatchPricingConfig) => ({
      version,
      weights,
      cleanSheet,
      priceLimit,
      averageStoppageMinutes,
      neutralTeamGoals,
      teamGoalsRange,
      minLeagueMatches,
    });
    assert.deepEqual(keep(scoring), keep(REFERENCE_CONFIG));
  });

  it("trusts a player's own record more when players of one position differ", () => {
    const createSeason = (scorerOf: (teamId: number, round: number) => number) =>
      createPairings().map((pairing) =>
        rawMatch(
          pairing,
          [pairing.home, pairing.away].flatMap((teamId) =>
            [20, 70].map((minute) => {
              const number = scorerOf(teamId, Math.floor(pairing.id / 100));
              return goalEvent(at(minute), teamId, playerId(teamId, number));
            })
          )
        )
      );
    const shrinkageOf = (season: ApiFootballRawFixtureItem[]) =>
      estimateConfig([season], REFERENCE_CONFIG).shrinkage.player;
    // The striker scores for half of the teams, a centre-back for the others.
    assert.equal(shrinkageOf(createSeason((teamId) => (teamId % 2 === 0 ? 9 : 2))), 4);
    // Everyone takes turns.
    assert.equal(shrinkageOf(createSeason((teamId, round) => ((teamId + round) % 11) + 1)), 64);
  });

  it("trusts a team's own record more when teams differ", () => {
    // Even teams score three times in every match, odd teams never.
    const season = createPairings().map((pairing) =>
      rawMatch(
        pairing,
        [pairing.home, pairing.away].flatMap((teamId) =>
          teamId % 2 === 0
            ? [20, 50, 70].map((minute) => goalEvent(at(minute), teamId, playerId(teamId, 9)))
            : []
        )
      )
    );
    assert.equal(estimateConfig([season], REFERENCE_CONFIG).shrinkage.team, 2);
    assert.equal(scoring.shrinkage.team, 20, "every team scores the same");
  });

  it("recovers yellow and red card rates from the minutes spent unbooked and booked", () => {
    const [firstHalfShare, bookedRed, directRed] = [0.35, 0.3, 0.05];
    const count = createCounter();
    const booking = createCounter();
    const season = createPairings().map((pairing) => {
      const events: ApiFootballRawEvent[] = [];
      for (const teamId of [pairing.home, pairing.away]) {
        GROUPS.forEach((_, index) => {
          const id = playerId(teamId, index + 1);
          // Every fourth player is booked: 35% of them at 20', 65% at 60'. Reds come at 90'.
          const isBooked = booking("yellow", 0.25) === 1;
          const isEarly = isBooked && booking("early", firstHalfShare) === 1;
          const minute = isEarly ? 20 : 60;
          const bookedTime = isEarly
            ? (firstHalfShare * 25) / 45 + (1 - firstHalfShare)
            : ((1 - firstHalfShare) * 30) / 45;
          if (isBooked) events.push(cardEvent(minute, id, "Yellow Card"));
          const isSentOff = isBooked
            ? count("second", bookedRed * bookedTime) === 1
            : count("direct", directRed * 1.143) === 1;
          if (isSentOff) events.push(cardEvent(90, id, "Red Card"));
        });
      }
      return rawMatch(pairing, events);
    });
    const { cards, positionRates } = estimateConfig([season], REFERENCE_CONFIG);
    assertClose(cards.firstHalfShare, firstHalfShare, "firstHalfShare");
    assertClose(cards.bookedRed, bookedRed, "bookedRed");
    // Booked players add 1/7 of the others' unbooked time without any direct red.
    assertClose(cards.directRed, directRed, "directRed");
    // 25% booked over the unbooked time: 75% all match, 8.75% until 20', 16.25% until 60'.
    const unbooked = 0.75 + (0.0875 * 0.35 * 20) / 45 + 0.1625 * (0.35 + (0.65 * 15) / 45);
    assertClose(positionRates.DF.yellowCards, 0.25 / unbooked, "DF yellow cards");
  });

  it("ignores a yellow card shown after the player left the pitch", () => {
    const createSeason = (hasLateCard: boolean) =>
      createPairings().map((pairing) =>
        rawMatch(pairing, [
          cardEvent(20, playerId(pairing.home, 9), "Yellow Card"),
          {
            ...cardEvent(60, playerId(pairing.home, 6), "Substitution 1"),
            type: "subst",
            assist: named(playerId(pairing.home, 14)),
          },
          ...(hasLateCard ? [cardEvent(70, playerId(pairing.home, 6), "Yellow Card")] : []),
        ])
      );
    assert.deepEqual(
      estimateConfig([createSeason(true)], REFERENCE_CONFIG),
      estimateConfig([createSeason(false)], REFERENCE_CONFIG)
    );
  });

  it("counts stoppage cards in their half, without exposure of their own", () => {
    const season = createPairings().map((pairing, index) => {
      const time = index % 4 === 0 ? at(45, 2) : at(90, 4);
      return rawMatch(pairing, [
        { ...cardEvent(0, playerId(pairing.home, 9), "Yellow Card"), time },
      ]);
    });
    const { cards, positionRates } = estimateConfig([season], REFERENCE_CONFIG);
    assert.equal(cards.firstHalfShare, 0.25);
    // One card per match; the home striker is unbooked for 0.25 or 1, the other one for 1.
    const exposure = 1 + 0.25 * 0.25 + 0.75;
    assert.ok(Math.abs(positionRates.ST.yellowCards - 1 / exposure) < 1e-9);
  });

  it("uses no goal outside the span after the first red card", () => {
    const estimate = (createEvents: (pairing: Pairing, round: number) => ApiFootballRawEvent[]) =>
      estimateConfig(
        [
          createPairings().map((pairing) =>
            rawMatch(pairing, createEvents(pairing, Math.floor(pairing.id / 100)))
          ),
        ],
        REFERENCE_CONFIG
      ).redCard;
    const goals = ({ home, away }: Pairing, minute: number) =>
      [home, away].map((teamId) => goalEvent(at(minute), teamId, playerId(teamId, 9)));
    const red = (teamId: number, number: number, minute: number) =>
      cardEvent(minute, playerId(teamId, number), "Red Card");

    const inSlotAndAfterSecond = estimate((pairing) => [
      red(pairing.home, 4, 45),
      ...goals(pairing, 45),
      red(pairing.away, 4, 70),
      ...goals(pairing, 80),
    ]);
    const twoInOneSlot = estimate((pairing) => [
      red(pairing.home, 4, 45),
      red(pairing.home, 5, 45),
      ...goals(pairing, 60),
    ]);
    const withoutHistory = estimate((pairing, round) => [
      ...(round < 10 ? [red(pairing.home, 4, 45)] : []),
      ...goals(pairing, 60),
    ]);
    // Without a goal to measure by, the starting values stay.
    assert.deepEqual(inSlotAndAfterSecond, REFERENCE_CONFIG.redCard);
    assert.deepEqual(twoInOneSlot, REFERENCE_CONFIG.redCard);
    assert.deepEqual(withoutHistory, REFERENCE_CONFIG.redCard);
  });

  it("recovers the red-card factors although weak teams get three times as many", () => {
    const [shortHanded, opponent] = [0.6, 1.45];
    const count = createCounter();
    const isWeak = (teamId: number) => teamId % 2 === 0;
    // One season has too few goals after a red card to measure them within 10%.
    const createSeason = (leagueId: number) =>
      createPairings().map((pairing) => {
        const events: ApiFootballRawEvent[] = [];
        const sides = [pairing.home, pairing.away];
        const sentOff = sides.find((id) => count(`red-${isWeak(id)}`, isWeak(id) ? 0.3 : 0.1) === 1);
        if (sentOff !== undefined) events.push(cardEvent(45, playerId(sentOff, 4), "Red Card"));
        for (const teamId of sides) {
          const other = teamId === pairing.home ? pairing.away : pairing.home;
          const goals = 1.4 * (isWeak(teamId) ? 0.7 : 1.3) * (isWeak(other) ? 1.3 : 0.7);
          const { firstHalf, firstHalfStoppage, secondHalf, secondHalfStoppage } =
            REFERENCE_CONFIG.goalTiming;
          const score = (key: string, amount: number, minute: number) => {
            const due = count(key, amount);
            for (let i = 0; i < due; i += 1) {
              events.push(goalEvent(at(minute), teamId, playerId(teamId, 9)));
            }
          };
          const matchup = `${isWeak(teamId)}-${isWeak(other)}`;
          const before = firstHalf + firstHalfStoppage;
          const after = secondHalf + secondHalfStoppage;
          const factor = sentOff === undefined ? 1 : sentOff === teamId ? shortHanded : opponent;
          score(`before-${matchup}`, goals * before, 20);
          score(`after-${matchup}-${factor}`, goals * after * factor, 70);
        }
        return rawMatch(pairing, events, leagueId);
      });
    const { redCard } = estimateConfig([1, 2, 3, 4].map(createSeason), {
      ...REFERENCE_CONFIG,
      redCard: { shortHanded: 1, opponent: 1 },
    });
    assertClose(redCard.shortHanded, shortHanded, "shortHanded");
    assertClose(redCard.opponent, opponent, "opponent");
  });
});
