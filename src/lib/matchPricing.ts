import { doesIdentityMatchPlayer, findLineupEntryForPlayer } from "./lineupStatus.ts";
import {
  getPositionRates,
  MATCH_PRICING_CONFIG,
  type MatchPricingConfig,
} from "./matchPricingConfig.ts";
import { computeOnPitchShares, toRateId, type OnPitchShare } from "./matchRates.ts";
import { canonicalizeTeamKey } from "./matchSync.ts";
import { roundToTen } from "./priceEngine.ts";
import {
  getPositionLine,
  normalizeDetailedPosition,
  type ApiLineupPlayer,
  type ApiMatchEvent,
  type Match,
  type Position,
  type PricingClock,
} from "../types/index.ts";

type Side = "HOME" | "AWAY";

export interface PricedPlayer {
  id: string;
  name: string;
  englishName?: string;
  position: Position;
  /** Limits the search by name to one lineup, so that namesakes stay apart. */
  side?: Side;
}

export interface MinuteReturn {
  phase: "1H" | "HT" | "2H";
  minute: number;
  stoppageMinute?: number;
  /** Return on the base price, limited to the price limit. */
  value: number;
  price: number;
}

export type PricedEventType =
  | "GOAL"
  | "ASSIST"
  | "TEAM_GOAL"
  | "CONCEDED"
  | "YELLOW_CARD"
  | "RED_CARD"
  | "TEAM_RED_CARD"
  | "OPPONENT_RED_CARD"
  | "SUB_IN"
  | "SUB_OUT";

export interface PricedEvent {
  type: PricedEventType;
  phase: "1H" | "2H";
  minute: number;
  stoppageMinute?: number;
  impact: number;
}

export interface MatchPlayerPrice {
  currentPrice: number;
  /** One entry per slot of the match so far; empty before kickoff and without two full lineups. */
  minuteReturns: MinuteReturn[];
  events: PricedEvent[];
  onPitch: boolean;
  /** The player has left the pitch, so the price no longer changes. */
  isFinal: boolean;
}

export interface MatchPricer {
  price(player: PricedPlayer, basePrice: number): MatchPlayerPrice;
}

type PerSide<T> = Record<Side, T>;

const SIDES: readonly Side[] = ["HOME", "AWAY"];
const KICKOFF = -1;
const otherSide = (side: Side): Side => (side === "HOME" ? "AWAY" : "HOME");

interface RosterEntry {
  key: string;
  side: Side;
  lineupEntry: ApiLineupPlayer;
  keepsCleanSheet: boolean;
  goalRate: number;
  assistRate: number;
  yellowRate: number;
  /** Slot index of the entry, `KICKOFF` for starters. */
  entrySlot?: number;
  exitSlot?: number;
  bookedSlot?: number;
  /** Clean-sheet value kept by a player sent off: that of the slot without the card. */
  sentOffCleanSheet?: number;
}

interface SlotPosition {
  phase: "1H" | "HT" | "2H";
  minute: number;
  stoppageMinute?: number;
}

/** Expected scoring while the same players are on the pitch. */
interface PitchState {
  teamGoals: PerSide<number>;
  shares: PerSide<Map<string, OnPitchShare>>;
}

interface Slot extends SlotPosition {
  /** Shares of a full match's goals and cards that fall in this slot. */
  goalTime: number;
  cardTime: number;
  /** The slot, or the clock for a slot ahead of it: no clean-sheet time has passed there yet. */
  playedUntil: SlotPosition;
  /** State before the slot's events. */
  state: PitchState;
  /** Clean-sheet value at the end of the slot. */
  cleanSheet: PerSide<number>;
}

interface PlayerEvent {
  slot: number;
  /** Impact without its clean-sheet change, which the slot's clean-sheet value already holds. */
  weight: number;
  priced: PricedEvent;
}

interface ResolvedGoal {
  slot: number;
  side: Side;
  scorer?: RosterEntry;
  assister?: RosterEntry;
}

interface ResolvedPlayerEvent {
  slot: number;
  type: "YELLOW_CARD" | "RED_CARD" | "SUB_IN" | "SUB_OUT";
  player: RosterEntry;
}

type EventPosition = Pick<SlotPosition, "minute" | "stoppageMinute">;

const MAX_STORED_STOPPAGE_MINUTE = 95;
/**
 * Minute and stoppage minute of an event, or null for extra time. Matches stored without
 * `scoringTimeline` hold second-half stoppage as minutes 91 to 95.
 */
function toEventPosition(
  minute: number,
  extraMinute: number | undefined,
  hasTimeline: boolean
): EventPosition | null {
  const rounded = Math.max(1, Math.round(minute));
  if (rounded > 90) {
    return !hasTimeline && !extraMinute && rounded <= MAX_STORED_STOPPAGE_MINUTE
      ? { minute: 90, stoppageMinute: rounded - 90 }
      : null;
  }
  if ((rounded === 45 || rounded === 90) && extraMinute && extraMinute > 0) {
    return { minute: rounded, stoppageMinute: Math.round(extraMinute) };
  }
  return { minute: rounded };
}

const slotKey = ({ minute, stoppageMinute }: EventPosition) => `${minute}+${stoppageMinute ?? 0}`;

function normalizeId(id: string | number): string {
  const text = String(id).trim();
  return /^(?:api-p-|af-p-)?(\d+)$/.exec(text)?.[1] ?? text;
}

/** Whether both teams have a real lineup of eleven; prices need it. */
export function hasTwoFullLineups(match: Match): boolean {
  return (
    !match.usesDummyLineup &&
    match.providerMode !== "SCORE_ONLY" &&
    (match.homeTeam.lineup?.length ?? 0) >= 11 &&
    (match.awayTeam.lineup?.length ?? 0) >= 11
  );
}

class Roster {
  readonly entries: RosterEntry[] = [];
  private readonly byId = new Map<string, RosterEntry>();
  private readonly byLineupEntry = new Map<ApiLineupPlayer, RosterEntry>();
  private readonly match: Match;

  constructor(match: Match, config: MatchPricingConfig) {
    this.match = match;
    for (const side of SIDES) {
      const team = side === "HOME" ? match.homeTeam : match.awayTeam;
      (team.lineup ?? []).forEach((entry) => this.add(entry, side, KICKOFF, config));
      (team.bench ?? []).forEach((entry) => this.add(entry, side, undefined, config));
    }
  }

  private add(
    lineupEntry: ApiLineupPlayer,
    side: Side,
    entrySlot: number | undefined,
    config: MatchPricingConfig
  ) {
    const id = toRateId(lineupEntry);
    // Without an id only an entry equal in all of these is the same player, not a namesake.
    const { name, shirtNumber, grid } = lineupEntry;
    const identity =
      id === undefined ? JSON.stringify([side, name, shirtNumber, grid]) : normalizeId(id);
    const known = this.byId.get(identity);
    if (known?.side === side) {
      this.byLineupEntry.set(lineupEntry, known);
      return;
    }
    const positionRates = getPositionRates(lineupEntry, config);
    const stored = id === undefined ? undefined : this.match.pricingRates?.players[id];
    const line = getPositionLine(normalizeDetailedPosition(lineupEntry.position));
    const entry: RosterEntry = {
      key: `${side}-${this.entries.length}`,
      side,
      lineupEntry,
      keepsCleanSheet: line === "DF" || line === "GK",
      goalRate: stored?.goalRate ?? positionRates.goals,
      assistRate: stored?.assistRate ?? positionRates.assists,
      yellowRate: positionRates.yellowCards,
      entrySlot,
    };
    this.entries.push(entry);
    this.byLineupEntry.set(lineupEntry, entry);
    if (!known) this.byId.set(identity, entry);
  }

  findPlayer(player: PricedPlayer): RosterEntry | undefined {
    const byId = this.byId.get(normalizeId(player.id));
    if (byId) return byId;
    const lineupEntry = findLineupEntryForPlayer(
      { id: player.id, name: player.name, englishName: player.englishName ?? "" },
      this.match,
      player.side
    );
    return lineupEntry && this.byLineupEntry.get(lineupEntry);
  }

  /** The player an event names: an equal id wins, a name counts only without conflicting ids. */
  findEventPlayer(
    id: string | undefined,
    name: string | undefined,
    side: Side | undefined
  ): RosterEntry | undefined {
    const byId = id ? this.byId.get(normalizeId(id)) : undefined;
    if (byId) return side === undefined || byId.side === side ? byId : undefined;
    if (!name) return undefined;
    return this.entries.find(
      (entry) =>
        (side === undefined || entry.side === side) &&
        doesIdentityMatchPlayer(
          {
            id: String(entry.lineupEntry.id ?? entry.lineupEntry.externalId ?? ""),
            name: entry.lineupEntry.name,
            englishName: "",
          },
          id,
          name
        )
    );
  }

  findTeamSide(teamName: string | undefined): Side | undefined {
    if (!teamName) return undefined;
    const { homeTeam, awayTeam } = this.match;
    if (teamName === homeTeam.name) return "HOME";
    if (teamName === awayTeam.name) return "AWAY";
    const key = canonicalizeTeamKey({ id: "", name: teamName, shortName: "" });
    if (key === canonicalizeTeamKey(homeTeam)) return "HOME";
    if (key === canonicalizeTeamKey(awayTeam)) return "AWAY";
    return undefined;
  }
}

/** The latest minute and stoppage minute with an event in each half. */
type LatestEvents = Record<"firstHalf" | "secondHalf", { minute: number; stoppage: number }>;

/**
 * The played slots in order. `latest` extends an ended half, and with `includeAhead` also the
 * running one, by slots without drift. Otherwise the running half ends at the clock.
 */
function buildSlots(
  match: Match,
  clock: PricingClock,
  latest: LatestEvents,
  includeAhead: boolean,
  config: MatchPricingConfig
): Omit<Slot, "state" | "cleanSheet">[] {
  const { goalTiming, averageStoppageMinutes, cards } = config;
  const slots: Omit<Slot, "state" | "cleanSheet">[] = [];
  const addHalf = (half: "firstHalf" | "secondHalf", isRunning: boolean) => {
    const phase = half === "firstHalf" ? "1H" : "2H";
    const start = half === "firstHalf" ? 0 : 45;
    const end = start + 45;
    const playedMinute = isRunning ? Math.min(end, Math.floor(clock.minute)) : end;
    const isExtended = !isRunning || includeAhead;
    const lastMinute = isExtended ? Math.max(playedMinute, latest[half].minute) : playedMinute;
    const cardShare = half === "firstHalf" ? cards.firstHalfShare : 1 - cards.firstHalfShare;
    for (let minute = start + 1; minute <= lastMinute; minute += 1) {
      const isPlayed = minute <= playedMinute;
      slots.push({
        phase,
        minute,
        goalTime: isPlayed ? goalTiming[half] / 45 : 0,
        cardTime: isPlayed ? cardShare / 45 : 0,
        playedUntil: { phase, minute: Math.min(minute, playedMinute) },
      });
    }
    if (lastMinute < end) return;
    const average = averageStoppageMinutes[half];
    const played = isRunning
      ? (clock.stoppageMinute ?? 0)
      : (match.stoppagePlayed?.[half] ?? average);
    const length = isExtended ? Math.max(played, latest[half].stoppage) : played;
    for (let stoppageMinute = 1; stoppageMinute <= length; stoppageMinute += 1) {
      slots.push({
        phase,
        minute: end,
        stoppageMinute,
        goalTime: stoppageMinute <= played ? goalTiming[`${half}Stoppage`] / average : 0,
        cardTime: 0,
        playedUntil: isRunning
          ? { phase, minute: playedMinute, stoppageMinute: Math.min(stoppageMinute, played) }
          : { phase, minute: end, stoppageMinute },
      });
    }
  };

  if (clock.phase === "PRE") return slots;
  addHalf("firstHalf", clock.phase === "1H");
  if (clock.phase === "1H") return slots;
  const halfTime: SlotPosition = { phase: "HT", minute: 45 };
  slots.push({ ...halfTime, goalTime: 0, cardTime: 0, playedUntil: halfTime });
  if (clock.phase === "HT") return slots;
  addHalf("secondHalf", clock.phase === "2H");
  return slots;
}

/** Clean-sheet value at the end of a position, from the opponent's expected goals and the parts already lost. */
function cleanSheetValue(
  position: SlotPosition,
  opponentGoals: number,
  lost: { halfTime: boolean; minute75: boolean },
  config: MatchPricingConfig
): number {
  const { goalTiming, averageStoppageMinutes, cleanSheet } = config;
  let untilHalfTime = 0;
  let from46 = goalTiming.secondHalf * (30 / 45);
  if (position.phase === "1H") {
    const average = averageStoppageMinutes.firstHalf;
    const stoppageLeft = Math.max(average - (position.stoppageMinute ?? 0), 1);
    untilHalfTime =
      (goalTiming.firstHalf * (45 - position.minute)) / 45 +
      (goalTiming.firstHalfStoppage * stoppageLeft) / average;
  } else if (position.phase === "2H") {
    from46 = (goalTiming.secondHalf * Math.max(0, 75 - position.minute)) / 45;
  }
  return (
    (lost.halfTime ? 0 : cleanSheet.halfTime * Math.exp(-opponentGoals * untilHalfTime)) +
    (lost.minute75 ? 0 : cleanSheet.minute75 * Math.exp(-opponentGoals * (untilHalfTime + from46)))
  );
}

function collectEvents(match: Match, roster: Roster, asOfMs: number | undefined) {
  const timeline = match.scoringTimeline;
  const isKnown = (detectedAt?: number) =>
    asOfMs === undefined || detectedAt === undefined || detectedAt <= asOfMs;
  const events = (match.events ?? []).flatMap((event) => {
    const position = toEventPosition(event.minute, event.extraMinute, timeline !== undefined);
    return position && isKnown(event.detectedAt)
      ? [{ event, position, side: roster.findTeamSide(event.teamName) }]
      : [];
  });
  const findPlayer = ({ event, side }: { event: ApiMatchEvent; side?: Side }) =>
    roster.findEventPlayer(event.playerId, event.playerName, side);

  const goals: (Omit<ResolvedGoal, "slot"> & { position: EventPosition })[] = [];
  if (timeline) {
    for (const entry of timeline) {
      const position = toEventPosition(entry.minute, entry.extraMinute, true);
      if (!position || !isKnown(entry.detectedAt)) continue;
      goals.push({
        position,
        side: entry.side,
        scorer: entry.isOwnGoal
          ? undefined
          : roster.findEventPlayer(entry.scorerId, undefined, entry.side),
        assister: entry.isOwnGoal
          ? undefined
          : roster.findEventPlayer(entry.assistId, undefined, entry.side),
      });
    }
  } else {
    const assists = events
      .filter(({ event }) => event.type === "ASSIST")
      .map((item) => ({ position: item.position, player: findPlayer(item) }));
    for (const item of events) {
      if (item.event.type !== "GOAL") continue;
      const scorer = findPlayer(item);
      const side = item.side ?? scorer?.side;
      if (!side) continue;
      const assistIndex = assists.findIndex(
        ({ position, player }) =>
          player?.side === side && player !== scorer && slotKey(position) === slotKey(item.position)
      );
      const [assist] = assistIndex >= 0 ? assists.splice(assistIndex, 1) : [];
      goals.push({ position: item.position, side, scorer, assister: assist?.player });
    }
  }

  const playerEvents: (Omit<ResolvedPlayerEvent, "slot"> & { position: EventPosition })[] = [];
  const addPlayerEvent = (
    type: ResolvedPlayerEvent["type"],
    position: EventPosition,
    player: RosterEntry | undefined
  ) => {
    if (player) playerEvents.push({ type, position, player });
  };
  for (const item of events) {
    const { event, position, side } = item;
    if (event.type === "SUB") {
      const find = roster.findEventPlayer.bind(roster);
      addPlayerEvent("SUB_OUT", position, find(event.playerOutId, event.playerOutName, side));
      addPlayerEvent("SUB_IN", position, find(event.playerInId, event.playerInName, side));
    } else if (
      event.type === "YELLOW_CARD" ||
      event.type === "RED_CARD" ||
      event.type === "SUB_IN" ||
      event.type === "SUB_OUT"
    ) {
      addPlayerEvent(event.type, position, findPlayer(item));
    }
  }
  return { goals, playerEvents };
}

/**
 * Resolves the whole match once; price many players from it. `includeAhead` is for settled facts
 * at the present time: events of the running half count even if the provider's clock is behind
 * them. Without it, events after the clock stay hidden, as a replay of an earlier minute needs.
 */
export function createMatchPricer(
  match: Match,
  options: { clock: PricingClock; asOfMs?: number; includeAhead?: boolean },
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): MatchPricer {
  if (!hasTwoFullLineups(match) || options.clock.phase === "PRE") {
    return {
      price: (_player, basePrice) => ({
        currentPrice: roundToTen(basePrice),
        minuteReturns: [],
        events: [],
        onPitch: false,
        isFinal: false,
      }),
    };
  }

  const { weights } = config;
  const roster = new Roster(match, config);
  const collected = collectEvents(match, roster, options.asOfMs);
  const latest: LatestEvents = {
    firstHalf: { minute: 0, stoppage: 0 },
    secondHalf: { minute: 0, stoppage: 0 },
  };
  for (const { position } of [...collected.goals, ...collected.playerEvents]) {
    const half = latest[position.minute <= 45 ? "firstHalf" : "secondHalf"];
    half.minute = Math.max(half.minute, position.minute);
    half.stoppage = Math.max(half.stoppage, position.stoppageMinute ?? 0);
  }
  const timing = buildSlots(match, options.clock, latest, options.includeAhead ?? false, config);
  const slotIndex = new Map<string, number>();
  timing.forEach((slot, index) => {
    if (slot.phase !== "HT") slotIndex.set(slotKey(slot), index);
  });
  /** Groups events by slot; events without a slot are after the priced time. */
  const bySlot = <T extends { position: EventPosition }>(items: T[]): Map<number, T[]> => {
    const groups = new Map<number, T[]>();
    for (const item of items) {
      const slot = slotIndex.get(slotKey(item.position));
      if (slot === undefined) continue;
      const group = groups.get(slot);
      if (group) group.push(item);
      else groups.set(slot, [item]);
    }
    return groups;
  };
  const goalsBySlot = bySlot(collected.goals);
  const playerEventsBySlot = bySlot(collected.playerEvents);

  const pricedEvents = new Map<RosterEntry, PlayerEvent[]>(
    roster.entries.map((entry) => [entry, []])
  );
  const addEvent = (
    entry: RosterEntry,
    type: PricedEventType,
    slot: number,
    weight: number,
    cleanSheetChange = 0
  ) => {
    const { phase, minute, stoppageMinute } = timing[slot];
    if (phase === "HT") return;
    pricedEvents.get(entry)?.push({
      slot,
      weight,
      priced: {
        type,
        phase,
        minute,
        ...(stoppageMinute !== undefined ? { stoppageMinute } : {}),
        impact: weight + (entry.keepsCleanSheet ? cleanSheetChange : 0),
      },
    });
  };
  const isPlaying = (entry: RosterEntry) =>
    entry.entrySlot !== undefined && entry.exitSlot === undefined;
  const computeShares = () => {
    const sharesOf = (side: Side) =>
      computeOnPitchShares(
        roster.entries
          .filter((entry) => entry.side === side && isPlaying(entry))
          .map(({ key, goalRate, assistRate }) => ({ id: key, goalRate, assistRate })),
        config
      );
    return { HOME: sharesOf("HOME"), AWAY: sharesOf("AWAY") };
  };

  const neutral = config.neutralTeamGoals;
  const teamGoals = match.pricingRates?.teamGoals ?? { home: neutral, away: neutral };
  let state: PitchState = {
    teamGoals: { HOME: teamGoals.home, AWAY: teamGoals.away },
    shares: computeShares(),
  };
  const lost = {
    HOME: { halfTime: false, minute75: false },
    AWAY: { halfTime: false, minute75: false },
  };
  const cleanSheetAt = (position: SlotPosition): PerSide<number> => ({
    HOME: cleanSheetValue(position, state.teamGoals.AWAY, lost.HOME, config),
    AWAY: cleanSheetValue(position, state.teamGoals.HOME, lost.AWAY, config),
  });
  const kickoffCleanSheet = cleanSheetAt({ phase: "1H", minute: 0 });
  let cleanSheet = kickoffCleanSheet;

  /** Applies all red cards of a slot together, so that their order in the feed does not matter. */
  const sendOff = (sentOff: readonly RosterEntry[], index: number) => {
    const { playedUntil } = timing[index];
    let before = cleanSheetAt(playedUntil);
    for (const player of sentOff) {
      player.exitSlot = index;
      player.sentOffCleanSheet = before[player.side];
      addEvent(player, "RED_CARD", index, weights.redCard);
    }
    for (const { side } of sentOff) {
      const opponent = otherSide(side);
      state = {
        ...state,
        teamGoals: {
          ...state.teamGoals,
          [side]: state.teamGoals[side] * config.redCard.shortHanded,
          [opponent]: state.teamGoals[opponent] * config.redCard.opponent,
        },
      };
      const after = cleanSheetAt(playedUntil);
      for (const entry of roster.entries) {
        if (!isPlaying(entry) || entry.entrySlot === index) continue;
        const type = entry.side === side ? "TEAM_RED_CARD" : "OPPONENT_RED_CARD";
        addEvent(entry, type, index, 0, after[entry.side] - before[entry.side]);
      }
      before = after;
    }
  };

  const slots: Slot[] = timing.map((slot, index) => {
    const stateBefore = state;
    const playerEvents = playerEventsBySlot.get(index) ?? [];
    // Substitutes enter first, so that their own events in this slot count.
    for (const { type, player } of playerEvents) {
      if (type !== "SUB_IN" || player.entrySlot !== undefined) continue;
      player.entrySlot = index;
      addEvent(player, "SUB_IN", index, 0);
    }

    for (const { side, scorer, assister } of goalsBySlot.get(index) ?? []) {
      const conceding = otherSide(side);
      if (slot.phase === "1H") lost[conceding].halfTime = true;
      if (slot.minute <= 75) lost[conceding].minute75 = true;
      const afterGoal = cleanSheetAt(slot.playedUntil)[conceding];
      const cleanSheetLoss = afterGoal - cleanSheet[conceding];
      cleanSheet = { ...cleanSheet, [conceding]: afterGoal };
      for (const entry of roster.entries) {
        if (!isPlaying(entry)) continue;
        if (entry === scorer) addEvent(entry, "GOAL", index, weights.goal);
        if (entry === assister && entry !== scorer) addEvent(entry, "ASSIST", index, weights.assist);
        if (entry.entrySlot === index) continue;
        if (entry.side === side) {
          if (entry !== scorer) addEvent(entry, "TEAM_GOAL", index, weights.teamGoal);
        } else {
          addEvent(entry, "CONCEDED", index, weights.conceded, cleanSheetLoss);
        }
      }
    }

    const sentOff = new Set<RosterEntry>();
    for (const { type, player } of playerEvents) {
      if (!isPlaying(player)) continue;
      if (type === "YELLOW_CARD" && player.bookedSlot === undefined) {
        player.bookedSlot = index;
        addEvent(player, "YELLOW_CARD", index, weights.yellowCard);
      } else if (type === "YELLOW_CARD" || type === "RED_CARD") {
        sentOff.add(player);
      }
    }
    // Home side first, so that each card's impact does not depend on the feed order either.
    sendOff([...sentOff].sort((a, b) => SIDES.indexOf(a.side) - SIDES.indexOf(b.side)), index);
    for (const { type, player } of playerEvents) {
      if (type !== "SUB_OUT" || !isPlaying(player)) continue;
      player.exitSlot = index;
      addEvent(player, "SUB_OUT", index, 0);
    }
    if (playerEvents.length > 0) state = { ...state, shares: computeShares() };
    cleanSheet = cleanSheetAt(slot.playedUntil);
    return { ...slot, state: stateBefore, cleanSheet };
  });

  /** Return expected in one slot for a player on the pitch, cards included. */
  const expectedReturn = (entry: RosterEntry, slot: Slot, index: number): number => {
    const share = slot.state.shares[entry.side].get(entry.key);
    if (!share) return 0;
    const own = slot.state.teamGoals[entry.side];
    const opponent = slot.state.teamGoals[otherSide(entry.side)];
    const perMatchGoals =
      own *
        (share.goalShare * weights.goal +
          share.assistShare * weights.assist +
          (1 - share.goalShare) * weights.teamGoal) +
      opponent * weights.conceded;
    const isBooked = entry.bookedSlot !== undefined && entry.bookedSlot < index;
    const perMatchCards = isBooked
      ? config.cards.bookedRed * weights.redCard
      : entry.yellowRate * weights.yellowCard + config.cards.directRed * weights.redCard;
    return slot.goalTime * perMatchGoals + slot.cardTime * perMatchCards;
  };

  return {
    price(player, basePrice) {
      const entry = roster.findPlayer(player);
      const events = entry ? (pricedEvents.get(entry) ?? []) : [];
      const entrySlot = entry?.entrySlot;
      const exitSlot = entry?.exitSlot ?? Infinity;
      let total = 0;
      let nextEvent = 0;
      let previousCleanSheet =
        entry && entrySlot === KICKOFF ? kickoffCleanSheet[entry.side] : undefined;

      const minuteReturns = slots.map((slot, index): MinuteReturn => {
        if (entry && entrySlot !== undefined && index >= entrySlot && index <= exitSlot) {
          if (index > entrySlot) total -= expectedReturn(entry, slot, index);
          for (; events[nextEvent]?.slot === index; nextEvent += 1) {
            total += events[nextEvent].weight;
          }
          if (entry.keepsCleanSheet) {
            const value =
              index === exitSlot && entry.sentOffCleanSheet !== undefined
                ? entry.sentOffCleanSheet
                : slot.cleanSheet[entry.side];
            total += value - (previousCleanSheet ?? value);
            previousCleanSheet = value;
          }
        }
        const value = Math.min(config.priceLimit, Math.max(-config.priceLimit, total));
        const minuteReturn: MinuteReturn = {
          phase: slot.phase,
          minute: slot.minute,
          value,
          price: roundToTen(basePrice * (1 + value)),
        };
        if (slot.stoppageMinute !== undefined) minuteReturn.stoppageMinute = slot.stoppageMinute;
        return minuteReturn;
      });

      return {
        currentPrice: minuteReturns.at(-1)?.price ?? roundToTen(basePrice),
        minuteReturns,
        events: events.map(({ priced }) => priced),
        onPitch: entry !== undefined && isPlaying(entry),
        isFinal: entry?.exitSlot !== undefined,
      };
    },
  };
}

export function priceMatchPlayer(
  input: {
    match: Match;
    player: PricedPlayer;
    basePrice: number;
    clock: PricingClock;
    asOfMs?: number;
  },
  config: MatchPricingConfig = MATCH_PRICING_CONFIG
): MatchPlayerPrice {
  const { match, player, basePrice, clock, asOfMs } = input;
  return createMatchPricer(match, { clock, asOfMs }, config).price(player, basePrice);
}
