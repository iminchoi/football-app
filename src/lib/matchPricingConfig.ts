import { getPositionLine, normalizeDetailedPosition } from "../types/index.ts";

export type PricingPositionGroup = "ST" | "AM" | "CM" | "DF" | "GK";

/** Expected events per 90 minutes. */
export interface PositionRates {
  goals: number;
  assists: number;
  yellowCards: number;
}

/** Every number of the v3 pricing rules. Returns are fractions of the base price. */
export interface MatchPricingConfig {
  version: string;
  priceLimit: number;
  weights: {
    goal: number;
    assist: number;
    teamGoal: number;
    conceded: number;
    yellowCard: number;
    redCard: number;
  };
  /** Value of no goal conceded until half-time and until minute 75 (DF and GK). */
  cleanSheet: { halfTime: number; minute75: number };
  /** Share of a match's goals in each period; adds up to 1. */
  goalTiming: {
    firstHalf: number;
    firstHalfStoppage: number;
    secondHalf: number;
    secondHalfStoppage: number;
  };
  averageStoppageMinutes: { firstHalf: number; secondHalf: number };
  neutralTeamGoals: number;
  teamGoalsRange: { min: number; max: number };
  /** With fewer finished league matches, both teams get neutral goals. */
  minLeagueMatches: number;
  /** Average matches added to a team's or player's own record. */
  shrinkage: { team: number; player: number };
  /** Goals that are not own goals, and goals that have an assist. */
  playerShareOfGoals: { scored: number; assisted: number };
  positionRates: Record<PricingPositionGroup, PositionRates>;
  /**
   * Rates by line for entries without a formation grid: the provider gives substitutes
   * only a line, and the lineup normalizer fills their detailed position by list order.
   */
  benchRates: Record<"FW" | "MF" | "DF", PositionRates>;
  /** Red-card rates are per full match spent unbooked or booked. */
  cards: { firstHalfShare: number; directRed: number; bookedRed: number };
  /** Factors on both teams' expected goals after a red card. */
  redCard: { shortHanded: number; opponent: number };
}

/**
 * `goalTiming`, `shrinkage`, `playerShareOfGoals`, the two rate tables, `cards`, and `redCard`
 * are measured by `scripts/backtestPricing.ts tune` on the 2,916 regular-season matches of
 * 2023/24 in the eight leagues of `RADAR_SUPPORTED_LEAGUES`. Goalkeepers scored none of the
 * goals, so their goal rate is an assumption. The other values are rules of the design.
 */
export const MATCH_PRICING_CONFIG: MatchPricingConfig = {
  version: "v3",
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
    firstHalf: 0.4044,
    firstHalfStoppage: 0.0352,
    secondHalf: 0.484,
    secondHalfStoppage: 0.0764,
  },
  averageStoppageMinutes: { firstHalf: 3, secondHalf: 6 },
  neutralTeamGoals: 1.4,
  teamGoalsRange: { min: 0.4, max: 3.2 },
  minLeagueMatches: 20,
  shrinkage: { team: 8, player: 48 },
  playerShareOfGoals: { scored: 0.971, assisted: 0.685 },
  positionRates: {
    ST: { goals: 0.388, assists: 0.121, yellowCards: 0.146 },
    AM: { goals: 0.204, assists: 0.155, yellowCards: 0.167 },
    CM: { goals: 0.0828, assists: 0.0914, yellowCards: 0.253 },
    DF: { goals: 0.0431, assists: 0.0493, yellowCards: 0.215 },
    GK: { goals: 0.001, assists: 0.00189, yellowCards: 0.0588 },
  },
  benchRates: {
    FW: { goals: 0.401, assists: 0.185, yellowCards: 0.246 },
    MF: { goals: 0.186, assists: 0.166, yellowCards: 0.307 },
    DF: { goals: 0.0633, assists: 0.102, yellowCards: 0.256 },
  },
  cards: { firstHalfShare: 0.351, directRed: 0.00479, bookedRed: 0.0621 },
  redCard: { shortHanded: 0.52, opponent: 1.63 },
};

export function getPricingPositionGroup(position: string): PricingPositionGroup {
  switch (normalizeDetailedPosition(position)) {
    case "GK":
      return "GK";
    case "LB":
    case "CB":
    case "RB":
      return "DF";
    case "DM":
    case "CM":
      return "CM";
    case "ST":
      return "ST";
    default:
      return "AM";
  }
}

/** `positionRates` for a goalkeeper or an entry with a formation grid, else `benchRates` of its position line. */
export function getPositionRates(
  entry: { position?: string; grid?: string },
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): PositionRates {
  const position = normalizeDetailedPosition(entry.position);
  const line = getPositionLine(position);
  if (line === "GK" || entry.grid) {
    return config.positionRates[getPricingPositionGroup(position)];
  }
  return config.benchRates[line];
}
