/**
 * Settled match facts: the goals, cards, and clock that v3 prices may use. A provider
 * response settles when its goals add up to its score. Until then the stored facts stay
 * whole and `unsettled` is present, for at most 5 minutes after the last change of the
 * difference; then the score wins. Rules:
 * docs/superpowers/specs/2026-12-28-live-pricing-v3-design.md, "Settled scores".
 */
import type {
  ApiMatchEvent,
  Match,
  PricingClock,
  PricingFacts,
  ScoringEntry,
  UnsettledScore,
} from "../types/index.ts";
import { API_LATENCY_BUFFER_SEC } from "./orderGate.ts";
import type { ApiFootballRawFixtureItem } from "./providers/ApiFootballProvider.ts";
import { normalizePlayerNameKey } from "./playerDisplayName.ts";
import { parseApiFootballTimeline, toStatusCode } from "./providers/apiFootballTimeline.ts";

export type MatchFacts = Pick<
  Match,
  "pricingFacts" | "unsettled" | "haltedAtMs" | "stoppagePlayed"
>;

type Side = "HOME" | "AWAY";
type FixtureStatus = NonNullable<ApiFootballRawFixtureItem["fixture"]>["status"];
type StoppagePlayed = NonNullable<Match["stoppagePlayed"]>;
type EntryMinute = Pick<ScoringEntry, "minute" | "extraMinute">;

/** Longest wait for the goals and the score to agree. */
const MAX_WAIT_MS = 5 * 60_000;
/**
 * A goal cannot be scored after the score that counts it was seen. The provider's minutes
 * may differ by this much.
 */
const MINUTE_TOLERANCE = 2;

/** The match is on, but the provider gives no running clock. */
const PAUSED_STATUSES: readonly string[] = ["INT", "SUSP", "LIVE"];
/** The result was decided off the pitch, so the score may count goals that nobody scored. */
const AWARDED_STATUSES: readonly string[] = ["AWD", "WO"];
const FINISHED_STATUSES: readonly string[] = ["AET", "PEN", "FT", ...AWARDED_STATUSES];
const STATUSES_AFTER_REGULAR_TIME: readonly string[] = ["ET", "BT", "P", ...FINISHED_STATUSES];
const FULL_TIME: PricingClock = { phase: "FT", minute: 90 };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Clock of a status whose score counts, or null for any other. */
function readClock(status: FixtureStatus, stored: PricingClock | undefined): PricingClock | null {
  const short = toStatusCode(status?.short);
  if (STATUSES_AFTER_REGULAR_TIME.includes(short)) return FULL_TIME;
  if (short === "HT") return { phase: "HT", minute: 45 };

  const elapsed = typeof status?.elapsed === "number" ? status.elapsed : undefined;
  let phase: "1H" | "2H";
  // `ABD` with a minute was abandoned after kickoff, without one called off before.
  if (PAUSED_STATUSES.includes(short) || (short === "ABD" && elapsed)) {
    if (stored) return stored;
    phase = (elapsed ?? 0) <= 45 ? "1H" : "2H";
  } else if (short === "1H" || short === "2H") {
    phase = short;
  } else {
    return null;
  }
  const known = elapsed ?? stored?.minute ?? 0;
  const minute = phase === "1H" ? clamp(known, 0, 45) : clamp(known, 46, 90);
  const extra = status?.extra ?? 0;
  const isStoppage = (minute === 45 || minute === 90) && extra > 0;
  return { phase, minute, ...(isStoppage ? { stoppageMinute: extra } : {}) };
}

/** The largest stoppage minute seen in each half, because a finished response has none. */
function readStoppagePlayed(
  status: FixtureStatus,
  clock: PricingClock | null,
  stored: StoppagePlayed | undefined
): StoppagePlayed | undefined {
  const minutes = clock?.phase === "HT" ? (status?.extra ?? 0) : (clock?.stoppageMinute ?? 0);
  if (!clock || minutes <= 0) return stored;
  const half = clock.phase === "2H" ? "secondHalf" : "firstHalf";
  return { ...stored, [half]: Math.max(minutes, stored?.[half] ?? 0) };
}

/** Minute of a goal first seen at `clock`. */
function toEntryMinute(clock: PricingClock, played: StoppagePlayed | undefined): EntryMinute {
  let extraMinute = clock.stoppageMinute;
  if (clock.phase === "HT") extraMinute = played?.firstHalf;
  if (clock.phase === "FT") extraMinute = played?.secondHalf;
  return { minute: Math.max(1, clock.minute), ...(extraMinute ? { extraMinute } : {}) };
}

/**
 * Added to second-half minutes, so that all stoppage of the first half comes before 46. Longer
 * than any stoppage time, not the length of half-time.
 */
const SECOND_HALF_OFFSET = 100;
const toMatchTime = ({ minute, extraMinute = 0 }: EntryMinute) =>
  minute + extraMinute + (minute > 45 ? SECOND_HALF_OFFSET : 0);

/**
 * Match time after which a goal first seen at this minute cannot have been scored. Without a
 * stoppage minute the clock stands at 45 and 90 until the half ends.
 */
const toLatestTime = (at: EntryMinute) =>
  toMatchTime(at) +
  (!at.extraMinute && (at.minute === 45 || at.minute === 90)
    ? SECOND_HALF_OFFSET - 1
    : MINUTE_TOLERANCE);

/** One goal of the score: a stored one, or an increase of the score since then. */
interface Slot {
  stored?: ScoringEntry;
  minute: EntryMinute;
  latestTime: number;
}

function toStoredSlot(stored: ScoringEntry): Slot {
  return {
    stored,
    minute: stored,
    latestTime: stored.isInferred ? toLatestTime(stored) : Infinity,
  };
}

function toSeenSlot(clock: PricingClock, played: StoppagePlayed | undefined): Slot {
  const minute = toEntryMinute(clock, played);
  return { minute, latestTime: toLatestTime(minute) };
}

/** Slots that a listed goal belongs to: the closest in time, and at equal distance the first one. */
function findTakenSlots(listed: readonly ScoringEntry[], slots: readonly Slot[]): Set<Slot> {
  const taken = new Set<Slot>();
  const pairs = listed
    .flatMap((goal) => {
      const time = toMatchTime(goal);
      return slots
        .filter(({ latestTime }) => time <= latestTime)
        .map((slot) => ({ goal, slot, distance: Math.abs(toMatchTime(slot.minute) - time) }));
    })
    .sort((a, b) => a.distance - b.distance);
  const placed = new Set<ScoringEntry>();
  for (const { goal, slot } of pairs) {
    if (placed.has(goal) || taken.has(slot)) continue;
    placed.add(goal);
    taken.add(slot);
  }
  return taken;
}

interface SideState {
  /** Listed goals that are not ignored. */
  listed: ScoringEntry[];
  /** Inferred goals of the stored facts that still have no scorer. */
  inferred: ScoringEntry[];
  /** Goals of the score without an entry, earliest first. */
  open: Slot[];
  seen: PricingClock[];
  /** Score minus `listed` minus `inferred`. */
  difference: number;
}

/** Match one side's listed goals with its score, always starting from the stored facts. */
function matchSide(
  side: Side,
  allListed: readonly ScoringEntry[],
  score: number,
  clock: PricingClock,
  previous: Match | null,
  played: StoppagePlayed | undefined
): SideState {
  const facts = previous?.pricingFacts;
  const ofSide = <T extends { side: Side }>(entries: readonly T[] | undefined) =>
    (entries ?? []).filter((entry) => entry.side === side);
  const storedSlots = ofSide(facts?.scoringTimeline).map(toStoredSlot);
  const seen = ofSide(previous?.unsettled?.seen).map((entry) => entry.clock);
  while (seen.length > 0 && storedSlots.length + seen.length > score) seen.pop();
  while (storedSlots.length + seen.length < score) seen.push(clock);
  const slots = [...storedSlots, ...seen.map((at) => toSeenSlot(at, played))];

  const candidates = ofSide(allListed);
  const ignoredIds = new Set(facts?.ignoredGoalIds);
  const build = (): SideState => {
    const listed = candidates.filter(({ id }) => !ignoredIds.has(id));
    const taken = findTakenSlots(listed, slots);
    const free = slots.filter((slot) => !taken.has(slot));
    const inferred = free.flatMap(({ stored }) => (stored?.isInferred ? [stored] : []));
    return {
      listed,
      inferred,
      open: free.filter(({ stored }) => !stored?.isInferred),
      seen,
      difference: score - listed.length - inferred.length,
    };
  };

  // A stored goal that left the list may have been the cancelled one, not the ignored one.
  const state = build();
  const lost = state.open.filter(({ stored }) => stored).length;
  const count = Math.max(0, Math.min(lost, state.difference));
  const ignored = candidates.filter(({ id }) => ignoredIds.has(id));
  const takenBack = ignored.reverse().slice(0, count);
  if (takenBack.length === 0) return state;
  for (const { id } of takenBack) ignoredIds.delete(id);
  return build();
}

/** Make the goals of one side equal to its score. */
function letScoreWin(
  side: Side,
  { listed, inferred, open, difference }: SideState,
  createId: (side: Side, minute: EntryMinute) => string
): { goals: ScoringEntry[]; ignoredIds: string[] } {
  if (difference >= 0) {
    const added = open
      .slice(0, difference)
      .map(({ minute: { minute, extraMinute } }): ScoringEntry => {
        const at = { minute, ...(extraMinute ? { extraMinute } : {}) };
        return { id: createId(side, at), ...at, side, isInferred: true };
      });
    return { goals: [...listed, ...inferred, ...added], ignoredIds: [] };
  }
  const keptInferred = inferred.slice(0, Math.max(0, inferred.length + difference));
  const surplus = -difference - (inferred.length - keptInferred.length);
  const keptListed = listed.slice(0, listed.length - surplus);
  return {
    goals: [...keptListed, ...keptInferred],
    ignoredIds: listed.slice(keptListed.length).map(({ id }) => id),
  };
}

const isCard = ({ type }: ApiMatchEvent) => type === "YELLOW_CARD" || type === "RED_CARD";
const toNameKey = ({ playerName, teamName }: ApiMatchEvent) =>
  JSON.stringify([normalizePlayerNameKey(playerName), teamName]);

/**
 * Team and minute at which each player was sent off, by a red card or a second yellow one.
 * Only the first of them counts, as in the prices, so a red card listed after its second yellow
 * is no new dismissal.
 */
function listDismissals(
  events: readonly ApiMatchEvent[],
  idByName: ReadonlyMap<string, string>
): string[] {
  const cards = events.filter(isCard);
  const booked = new Set<string>();
  const dismissals = new Map<string, string>();
  for (const card of cards) {
    const nameKey = toNameKey(card);
    const player = card.playerId ?? idByName.get(nameKey) ?? nameKey;
    if (card.type === "YELLOW_CARD" && !booked.has(player)) {
      booked.add(player);
    } else if (!dismissals.has(player)) {
      const { teamName, minute, extraMinute } = card;
      dismissals.set(player, JSON.stringify([player, teamName, minute, extraMinute]));
    }
  }
  return [...dismissals.values()].sort();
}

/**
 * Goals and dismissals; a change of any of them halts trading. Beside a goal's id stands every
 * field that prices read and a correction can change without a new id.
 */
function listHaltingFacts(
  facts: PricingFacts | undefined,
  idByName: ReadonlyMap<string, string>
): string {
  const goals = facts?.scoringTimeline.map(({ id, assistId, isOwnGoal }) =>
    JSON.stringify([id, assistId, isOwnGoal])
  );
  return JSON.stringify([goals?.sort() ?? [], listDismissals(facts?.events ?? [], idByName)]);
}

/**
 * Facts to store after the response `item`, received at `nowMs`, from the stored match.
 * Absent fields are to be removed from the stored match.
 */
export function resolveMatchFacts(
  previous: Match | null,
  item: ApiFootballRawFixtureItem,
  nowMs: number
): MatchFacts {
  const status = item.fixture?.status;
  const facts = previous?.pricingFacts;
  const clock = readClock(status, facts?.clock);
  const stoppagePlayed = readStoppagePlayed(status, clock, previous?.stoppagePlayed);
  const toResult = (
    pricingFacts: PricingFacts | undefined,
    unsettled?: UnsettledScore,
    haltedAtMs = previous?.haltedAtMs
  ): MatchFacts => ({
    ...(pricingFacts ? { pricingFacts } : {}),
    ...(unsettled ? { unsettled } : {}),
    ...(haltedAtMs !== undefined ? { haltedAtMs } : {}),
    ...(stoppagePlayed ? { stoppagePlayed } : {}),
  });
  if (!clock) return toResult(facts);

  const isOver = clock.phase === "FT";
  const timeline = parseApiFootballTimeline(item);
  const wait = previous?.unsettled;
  const matchScore = (score: PricingFacts["score"]) => {
    const matchOne = (side: Side, goals: number) =>
      matchSide(side, timeline.scoringTimeline, goals, clock, previous, stoppagePlayed);
    const home = matchOne("HOME", score.home);
    const away = matchOne("AWAY", score.away);
    const difference = { home: home.difference, away: away.difference };
    const isAgreed = difference.home === 0 && difference.away === 0;
    return { score, home, away, difference, isAgreed };
  };
  let matched = timeline.isScoreKnown ? matchScore(timeline.regularScore) : undefined;
  if (!matched && isOver && facts && !wait) {
    // A goal scored since the stored facts is not in their score, so that score never overrules goals.
    const stored = matchScore(facts.score);
    if (stored.isAgreed) matched = stored;
  }
  if (!matched) {
    if (FINISHED_STATUSES.includes(toStatusCode(status?.short))) return toResult(facts);
    const { sinceMs, difference, seen } = wait ?? {
      sinceMs: nowMs,
      difference: { home: 0, away: 0 },
      seen: [],
    };
    return toResult(facts, { sinceMs, difference, seen, isScoreMissing: true });
  }

  const { score, home, away, difference, isAgreed } = matched;
  if (!isAgreed) {
    if (AWARDED_STATUSES.includes(toStatusCode(status?.short))) return toResult(facts);
    const isSame =
      wait?.difference.home === difference.home && wait.difference.away === difference.away;
    const sinceMs = isSame ? wait.sinceMs : nowMs;
    if (!isOver && nowMs - sinceMs < MAX_WAIT_MS) {
      const seen = [
        ...home.seen.map((at) => ({ side: "HOME" as const, clock: at })),
        ...away.seen.map((at) => ({ side: "AWAY" as const, clock: at })),
      ];
      return toResult(facts, { sinceMs, difference, seen });
    }
  }

  const usedIds = new Set(facts?.scoringTimeline.map(({ id }) => id));
  const createId = (side: Side, { minute, extraMinute }: EntryMinute) => {
    const at = extraMinute ? `${minute}+${extraMinute}` : `${minute}`;
    const key = `af-${item.fixture?.id ?? 0}-goal-inferred-${at}-${side}`;
    let id = key;
    for (let count = 2; usedIds.has(id); count += 1) id = `${key}-${count}`;
    usedIds.add(id);
    return id;
  };
  const homeResult = letScoreWin("HOME", home, createId);
  const awayResult = letScoreWin("AWAY", away, createId);

  const goals = [...homeResult.goals, ...awayResult.goals];
  const goalIds = new Set(goals.map(({ id }) => id));
  const ignoredGoalIds = [
    ...(facts?.ignoredGoalIds ?? []),
    ...homeResult.ignoredIds,
    ...awayResult.ignoredIds,
  ].filter((id) => !goalIds.has(id));

  const detectedAt = new Map(
    [...(facts?.scoringTimeline ?? []), ...(facts?.events ?? [])].map((entry) => [
      entry.id,
      entry.detectedAt,
    ])
  );
  const withDetectedAt = <T extends ScoringEntry | ApiMatchEvent>(entry: T): T => {
    const time = detectedAt.has(entry.id) || isOver ? detectedAt.get(entry.id) : nowMs;
    return time === undefined ? entry : { ...entry, detectedAt: time };
  };
  const next: PricingFacts = {
    scoringTimeline: goals
      .sort((a, b) => toMatchTime(a) - toMatchTime(b))
      .map(withDetectedAt),
    ...(ignoredGoalIds.length > 0 ? { ignoredGoalIds } : {}),
    events: timeline.events.map(withDetectedAt),
    score: { home: score.home, away: score.away },
    clock,
  };
  // From both states, because a card without an id can be followed by one that has it.
  const idByName = new Map(
    [...(facts?.events ?? []), ...next.events]
      .filter(isCard)
      .flatMap((card) => (card.playerId ? [[toNameKey(card), card.playerId] as const] : []))
  );
  const isHalted =
    !isOver && listHaltingFacts(next, idByName) !== listHaltingFacts(facts, idByName);
  return toResult(next, undefined, isHalted ? nowMs : undefined);
}

const SERVER_ONLY_FIELDS = [
  "unsettled",
  "haltedAtMs",
  "detailFetchedAtMs",
  "providerStatus",
] as const;

/**
 * The match as sent to clients at `nowMs`. Times go along as ages, because the client's clock
 * may be wrong.
 */
export function toClientMatch(match: Match, nowMs: number): Match {
  const ageOf = (timeMs: number) => Math.max(0, nowMs - timeMs);
  const isHalted =
    match.haltedAtMs !== undefined && ageOf(match.haltedAtMs) < API_LATENCY_BUFFER_SEC * 1000;
  const client: Match = {
    ...match,
    ...(match.unsettled ? { isScoreSettling: true } : {}),
    ...(match.detailFetchedAtMs !== undefined ? { dataAgeMs: ageOf(match.detailFetchedAtMs) } : {}),
    ...(match.haltedAtMs !== undefined && isHalted ? { haltAgeMs: ageOf(match.haltedAtMs) } : {}),
  };
  if (match.pricingFacts) {
    client.pricingFacts = { ...match.pricingFacts };
    delete client.pricingFacts.ignoredGoalIds;
  }
  for (const field of SERVER_ONLY_FIELDS) delete client[field];
  return client;
}
