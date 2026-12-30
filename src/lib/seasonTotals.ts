import type { LeagueTotals, TeamTotals } from "./matchRates.ts";
import type { SeasonFixtureRecord } from "./radarPercentile.ts";

export interface PlayerTotals {
  goals: number;
  assists: number;
  minutes: number;
}

/** A match counts as ended this long after its kickoff. */
export const MATCH_LENGTH_MS = 3 * 3_600_000;

/** Play-offs carry other round names; they neither count towards rates nor get any. */
export const isRegularRound = (round: string | undefined): boolean =>
  /^Regular Season - \d+$/.test(round ?? "");

/** Goals and minutes of one league season so far. */
export class SeasonTotals {
  readonly league: LeagueTotals = { matches: 0, homeGoals: 0, awayGoals: 0 };
  private readonly teams = new Map<number, TeamTotals>();
  private readonly players = new Map<string, PlayerTotals>();

  team(id: number): TeamTotals {
    return this.teams.get(id) ?? { matches: 0, scored: 0, conceded: 0 };
  }

  /** `id` is a lineup player id (`af-p-<id>`). A player's clubs are added up. */
  player(id: string): PlayerTotals {
    return this.players.get(id) ?? { goals: 0, assists: 0, minutes: 0 };
  }

  add({ home, away, players }: SeasonFixtureRecord): void {
    this.league.matches += 1;
    this.league.homeGoals += home.goals;
    this.league.awayGoals += away.goals;
    this.addTeam(home.teamId, home.goals, away.goals);
    this.addTeam(away.teamId, away.goals, home.goals);
    for (const { id, goals, assists, minutes } of players) {
      const key = `af-p-${id}`;
      const total = this.player(key);
      this.players.set(key, {
        goals: total.goals + goals,
        assists: total.assists + assists,
        minutes: total.minutes + minutes,
      });
    }
  }

  private addTeam(id: number, scored: number, conceded: number): void {
    const total = this.team(id);
    this.teams.set(id, {
      matches: total.matches + 1,
      scored: total.scored + scored,
      conceded: total.conceded + conceded,
    });
  }
}
