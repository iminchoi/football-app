import type { ApiMatchEvent, ScoringEntry } from "../../types/index.ts";
import type { ApiFootballRawEvent, ApiFootballRawFixtureItem } from "./ApiFootballProvider.ts";

export interface ParsedTimeline {
  scoringTimeline: ScoringEntry[];
  /** Cards and substitutions of regular time. */
  events: ApiMatchEvent[];
  /** Score without extra time and shootouts. */
  regularScore: { home: number; away: number };
  /** The goals add up to the score. */
  isSettled: boolean;
}

type Side = "HOME" | "AWAY";

interface TimedEvent {
  raw: ApiFootballRawEvent;
  minute: number;
  extraMinute?: number;
}

/** Season 2023 has only the first two; `normalizeApiFootballEvents` also accepts the third. */
const CARD_TYPES: Partial<Record<string, "YELLOW_CARD" | "RED_CARD">> = {
  "yellow card": "YELLOW_CARD",
  "red card": "RED_CARD",
  "second yellow card": "RED_CARD",
};

const toPlayerId = (id: number | null | undefined) =>
  id === null || id === undefined ? undefined : `af-p-${id}`;

/**
 * Regular-time events in order. Extra time and shootouts have minutes above 90; cards shown
 * outside the match, such as to a player already replaced, have minute -5.
 */
function getRegularTimeEvents(events: readonly ApiFootballRawEvent[]): TimedEvent[] {
  return events
    .flatMap((raw): TimedEvent[] => {
      const minute = raw.time?.elapsed;
      if (typeof minute !== "number" || minute < 1 || minute > 90) return [];
      const extra = raw.time?.extra;
      return [{ raw, minute, ...(extra && extra > 0 ? { extraMinute: extra } : {}) }];
    })
    .sort((a, b) => a.minute - b.minute || (a.extraMinute ?? 0) - (b.extraMinute ?? 0));
}

const formatMinute = ({ minute, extraMinute }: TimedEvent) =>
  extraMinute === undefined ? `${minute}` : `${minute}+${extraMinute}`;

/**
 * Reads the events of one API-Football fixture. Field meanings were counted over the 2,939
 * fixtures of season 2023:
 * - An own goal names the player who scored it and the team that gained it.
 * - Cancelled goals are not listed as goals; their `Var` events are informational.
 * - A second yellow is a yellow and a red card, nearly always in the same minute.
 * - A substitution names the leaving player as `player` and the entering one as `assist`.
 * - `team` is sometimes the wrong one on cards and substitutions, so the lineup decides.
 */
export function parseApiFootballTimeline(item: ApiFootballRawFixtureItem): ParsedTimeline {
  const matchId = `af-${item.fixture?.id ?? 0}`;
  const home = item.teams?.home;
  const away = item.teams?.away;
  const teamNames = { HOME: home?.name, AWAY: away?.name };
  const playerSides = new Map<number, Side>();
  const onPitch = new Set<number>();
  for (const lineup of item.lineups ?? []) {
    const side = lineup.team?.id === home?.id ? "HOME" : "AWAY";
    for (const { player } of lineup.startXI ?? []) {
      if (player?.id === undefined) continue;
      playerSides.set(player.id, side);
      onPitch.add(player.id);
    }
    for (const { player } of lineup.substitutes ?? []) {
      if (player?.id !== undefined) playerSides.set(player.id, side);
    }
  }
  const unusedBench = new Set([...playerSides.keys()].filter((id) => !onPitch.has(id)));
  const sideOfPlayer = (id: number | null | undefined) =>
    id === null || id === undefined ? undefined : playerSides.get(id);
  const sideOfTeam = (raw: ApiFootballRawEvent): Side =>
    raw.team?.id === home?.id ? "HOME" : "AWAY";

  const scoringTimeline: ScoringEntry[] = [];
  const events: ApiMatchEvent[] = [];
  const usedIds = new Map<string, number>();
  /** Ids hold no running number of the match, only of identical entries. */
  const createId = (key: string) => {
    const count = (usedIds.get(key) ?? 0) + 1;
    usedIds.set(key, count);
    return count === 1 ? key : `${key}-${count}`;
  };

  const addGoal = (timed: TimedEvent) => {
    const { raw, minute, extraMinute } = timed;
    const isOwnGoal = raw.detail === "Own Goal";
    const playerSide = sideOfPlayer(raw.player?.id);
    let side = playerSide ?? sideOfTeam(raw);
    if (isOwnGoal && playerSide) side = playerSide === "HOME" ? "AWAY" : "HOME";
    const scorerId = toPlayerId(raw.player?.id);
    const assistId = isOwnGoal ? undefined : toPlayerId(raw.assist?.id);
    scoringTimeline.push({
      id: createId(`${matchId}-goal-${formatMinute(timed)}-${side}-${scorerId ?? "unknown"}`),
      minute,
      ...(extraMinute !== undefined ? { extraMinute } : {}),
      side,
      ...(scorerId ? { scorerId } : {}),
      ...(assistId ? { assistId } : {}),
      ...(isOwnGoal ? { isOwnGoal } : {}),
    });
  };

  const addPlayerEvent = (
    timed: TimedEvent,
    type: "YELLOW_CARD" | "RED_CARD" | "SUB_OUT" | "SUB_IN",
    player: ApiFootballRawEvent["player"],
    substitution: Partial<ApiMatchEvent> = {}
  ) => {
    const { raw, minute, extraMinute } = timed;
    const playerId = toPlayerId(player?.id);
    const playerName = player?.name?.trim() ?? "";
    if (!playerId && !playerName) return;
    const teamName = teamNames[sideOfPlayer(player?.id) ?? sideOfTeam(raw)];
    events.push({
      id: createId(
        `${matchId}-${type.toLowerCase()}-${formatMinute(timed)}-${playerId ?? playerName}`
      ),
      minute,
      ...(extraMinute !== undefined ? { extraMinute } : {}),
      type,
      ...(playerId ? { playerId } : {}),
      playerName,
      ...(teamName ? { teamName } : {}),
      ...substitution,
      source: "REAL",
    });
  };

  const addSubstitution = (timed: TimedEvent) => {
    let leaving = timed.raw.player;
    let entering = timed.raw.assist;
    const isReversed =
      unusedBench.has(leaving?.id ?? NaN) && onPitch.has(entering?.id ?? NaN);
    if (isReversed) [leaving, entering] = [entering, leaving];
    if (typeof leaving?.id === "number") onPitch.delete(leaving.id);
    if (typeof entering?.id === "number") {
      onPitch.add(entering.id);
      unusedBench.delete(entering.id);
    }
    const [outId, inId] = [toPlayerId(leaving?.id), toPlayerId(entering?.id)];
    const both = {
      ...(outId ? { playerOutId: outId } : {}),
      ...(leaving?.name ? { playerOutName: leaving.name.trim() } : {}),
      ...(inId ? { playerInId: inId } : {}),
      ...(entering?.name ? { playerInName: entering.name.trim() } : {}),
    };
    addPlayerEvent(timed, "SUB_OUT", leaving, both);
    addPlayerEvent(timed, "SUB_IN", entering, both);
  };

  for (const timed of getRegularTimeEvents(item.events ?? [])) {
    const type = timed.raw.type?.toLowerCase();
    const detail = timed.raw.detail?.toLowerCase() ?? "";
    if (type === "goal") {
      if (detail !== "missed penalty") addGoal(timed);
    } else if (type === "card") {
      const cardType = CARD_TYPES[detail];
      if (cardType) addPlayerEvent(timed, cardType, timed.raw.player);
    } else if (type === "subst") {
      addSubstitution(timed);
    }
  }

  const fullTime = item.score?.fulltime;
  const regularScore = {
    home: fullTime?.home ?? item.goals?.home ?? 0,
    away: fullTime?.away ?? item.goals?.away ?? 0,
  };
  const countGoals = (side: Side) => scoringTimeline.filter((entry) => entry.side === side).length;
  return {
    scoringTimeline,
    events,
    regularScore,
    isSettled:
      countGoals("HOME") === regularScore.home && countGoals("AWAY") === regularScore.away,
  };
}
