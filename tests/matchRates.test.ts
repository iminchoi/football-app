import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getPositionRates,
  getPricingPositionGroup,
  MATCH_PRICING_CONFIG,
} from "../src/lib/matchPricingConfig.ts";
import {
  computeOnPitchShares,
  computePlayerRate,
  computeTeamGoals,
} from "../src/lib/matchRates.ts";
import { REFERENCE_CONFIG } from "./support/matchPricingFixture.ts";

const close = (a: number, b: number) => Math.abs(a - b) < 5e-5;
const { positionRates, benchRates } = MATCH_PRICING_CONFIG;

const FORMATION_433 = ["GK", "LB", "CB", "CB", "RB", "DM", "CM", "CM", "LW", "ST", "RW"];
const FORMATION_4231 = ["GK", "LB", "CB", "CB", "RB", "DM", "DM", "LAM", "CAM", "RAM", "ST"];

function eleven(positions: readonly string[]) {
  return positions.map((position, index) => {
    const rates = getPositionRates({ position, grid: "1:1" }, REFERENCE_CONFIG);
    return { id: `af-p-${index + 1}`, goalRate: rates.goals, assistRate: rates.assists };
  });
}

describe("team goals", () => {
  const league = { matches: 100, homeGoals: 150, awayGoals: 120 };
  const none = { matches: 0, scored: 0, conceded: 0 };

  it("scales both teams by strength", () => {
    const g = computeTeamGoals(
      { matches: 10, scored: 20, conceded: 5 },
      { matches: 10, scored: 5, conceded: 20 },
      league,
      REFERENCE_CONFIG
    );
    assert.ok(close(g.home, 2.61751) && close(g.away, 0.40402), JSON.stringify(g));
  });

  it("treats a team without matches as average", () => {
    assert.deepEqual(computeTeamGoals(none, none, league), { home: 1.5, away: 1.2 });
  });

  it("uses neutral goals below 20 league matches", () => {
    const neutral = { home: 1.4, away: 1.4 };
    assert.deepEqual(computeTeamGoals(none, none, { ...league, matches: 19 }), neutral);
    assert.notDeepEqual(computeTeamGoals(none, none, { ...league, matches: 20 }), neutral);
  });

  it("uses neutral goals when the league has no goal", () => {
    assert.deepEqual(
      computeTeamGoals(none, none, { matches: 30, homeGoals: 0, awayGoals: 0 }),
      { home: 1.4, away: 1.4 }
    );
  });

  it("keeps a scoreless team finite and clamped", () => {
    const g = computeTeamGoals(
      { matches: 30, scored: 0, conceded: 40 },
      { matches: 30, scored: 40, conceded: 0 },
      league
    );
    assert.equal(g.home, 0.4);
  });

  it("clamps a dominant team at the maximum", () => {
    const g = computeTeamGoals(
      { matches: 30, scored: 120, conceded: 10 },
      { matches: 30, scored: 10, conceded: 120 },
      league
    );
    assert.equal(g.home, 3.2);
  });
});

describe("player rates and shares", () => {
  it("pulls a player rate towards the position", () => {
    assert.ok(close(computePlayerRate(9, 1350, 0.34, REFERENCE_CONFIG), 0.50957));
    assert.equal(computePlayerRate(0, 0, 0.34), 0.34);
  });

  it("adds shares up to 0.97 and 0.70 for any eleven", () => {
    const tenWithStar = eleven(FORMATION_433)
      .slice(0, 10)
      .map((player) => (player.id === "af-p-10" ? { ...player, goalRate: 0.9 } : player));
    for (const players of [eleven(FORMATION_433), eleven(FORMATION_4231), tenWithStar]) {
      const shares = [...computeOnPitchShares(players, REFERENCE_CONFIG).values()];
      assert.equal(shares.length, players.length);
      assert.ok(Math.abs(shares.reduce((sum, s) => sum + s.goalShare, 0) - 0.97) < 1e-9);
      assert.ok(Math.abs(shares.reduce((sum, s) => sum + s.assistShare, 0) - 0.7) < 1e-9);
      assert.ok(shares.every((s) => s.goalShare <= 0.97));
    }
  });

  it("splits equally when every rate is zero", () => {
    const players = eleven(FORMATION_433).map((p) => ({ ...p, goalRate: 0, assistRate: 0 }));
    for (const share of computeOnPitchShares(players, REFERENCE_CONFIG).values()) {
      assert.ok(Math.abs(share.goalShare - 0.97 / 11) < 1e-12);
      assert.ok(Math.abs(share.assistShare - 0.7 / 11) < 1e-12);
    }
  });
});

describe("position groups", () => {
  it("groups LAM, CAM, RAM, LW, RW as AM and DM, CM as CM", () => {
    for (const p of ["LAM", "CAM", "RAM", "LW", "RW"]) assert.equal(getPricingPositionGroup(p), "AM");
    for (const p of ["DM", "CM"]) assert.equal(getPricingPositionGroup(p), "CM");
    for (const p of ["LB", "CB", "RB"]) assert.equal(getPricingPositionGroup(p), "DF");
    assert.equal(getPricingPositionGroup("ST"), "ST");
    assert.equal(getPricingPositionGroup("GK"), "GK");
    assert.equal(getPricingPositionGroup("Left Winger"), "AM");
  });

  it("uses line rates without a grid", () => {
    for (const position of ["LW", "ST", "RW"]) {
      assert.deepEqual(getPositionRates({ position }), benchRates.FW);
    }
    for (const position of ["DM", "CM", "CAM"]) {
      assert.deepEqual(getPositionRates({ position }), benchRates.MF);
    }
    assert.deepEqual(getPositionRates({ position: "RB" }), benchRates.DF);
    assert.deepEqual(getPositionRates({ position: "ST", grid: "4:2" }), positionRates.ST);
    assert.deepEqual(getPositionRates({ position: "GK" }), positionRates.GK);
  });
});
