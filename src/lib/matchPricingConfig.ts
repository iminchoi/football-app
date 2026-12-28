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
    FW: { goals: 0.275, assists: 0.14, yellowCards: 0.11 }, // mean of ST and AM
    MF: { goals: 0.155, assists: 0.13, yellowCards: 0.135 }, // mean of AM and CM
    DF: { goals: 0.035, assists: 0.055, yellowCards: 0.18 },
  },
  cards: { firstHalfShare: 0.35, directRed: 0.003, bookedRed: 0.04 },
  redCard: { shortHanded: 0.6, opponent: 1.45 },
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
