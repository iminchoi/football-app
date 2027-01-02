import type { FollowRecord } from "../lib/follow.ts";

export type DetailedPosition =
  | "GK"
  | "LB"
  | "CB"
  | "RB"
  | "DM"
  | "CM"
  | "LAM"
  | "CAM"
  | "RAM"
  | "LW"
  | "ST"
  | "RW";

export type PositionLine = "GK" | "DF" | "MF" | "FW";

export type Position = DetailedPosition;

export function getPositionLine(pos?: DetailedPosition | string): PositionLine {
  if (!pos) return "MF";
  const upper = pos.trim().toUpperCase();
  if (upper === "GK" || upper.includes("KEEP")) return "GK";
  if (
    upper === "LB" ||
    upper === "CB" ||
    upper === "RB" ||
    upper === "WB" ||
    upper === "LWB" ||
    upper === "RWB" ||
    upper === "DF" ||
    upper === "LCB" ||
    upper === "RCB" ||
    upper.includes("DEF") ||
    upper.includes("BACK")
  ) {
    return "DF";
  }
  if (
    upper === "LW" ||
    upper === "ST" ||
    upper === "RW" ||
    upper === "FW" ||
    upper === "CF" ||
    upper.includes("FORW") ||
    upper.includes("OFFEN") ||
    upper.includes("STRIK") ||
    upper.includes("WING")
  ) {
    return "FW";
  }
  return "MF";
}

export function normalizeDetailedPosition(rawPos?: string): DetailedPosition {
  if (!rawPos) return "CM";
  const upper = rawPos.trim().toUpperCase();

  // Exact DetailedPosition match
  if (
    upper === "GK" ||
    upper === "LB" ||
    upper === "CB" ||
    upper === "RB" ||
    upper === "DM" ||
    upper === "CM" ||
    upper === "LAM" ||
    upper === "CAM" ||
    upper === "RAM" ||
    upper === "LW" ||
    upper === "ST" ||
    upper === "RW"
  ) {
    return upper as DetailedPosition;
  }

  // Common Football-Data.org & soccer role strings
  if (upper.includes("GOALKEEPER") || upper.includes("KEEPER")) return "GK";
  if (upper === "LWB" || upper.includes("LEFT-BACK") || upper.includes("LEFT BACK")) return "LB";
  if (upper === "RWB" || upper.includes("RIGHT-BACK") || upper.includes("RIGHT BACK")) return "RB";
  if (
    upper === "DF" ||
    upper === "LCB" ||
    upper === "RCB" ||
    upper.includes("CENTRE-BACK") ||
    upper.includes("CENTER-BACK") ||
    upper.includes("DEFENCE") ||
    upper.includes("DEFENDER")
  ) {
    return "CB";
  }

  if (upper === "CDM" || upper.includes("DEFENSIVE MIDFIELD")) return "DM";
  if (upper === "LM" || upper.includes("LEFT MIDFIELD")) return "LAM";
  if (upper === "RM" || upper.includes("RIGHT MIDFIELD")) return "RAM";
  if (upper === "AM" || upper.includes("ATTACKING MIDFIELD")) return "CAM";
  if (upper === "MF" || upper.includes("MIDFIELD")) return "CM";

  if (upper === "LF" || upper.includes("LEFT WINGER")) return "LW";
  if (upper === "RF" || upper.includes("RIGHT WINGER")) return "RW";
  if (
    upper === "FW" ||
    upper === "CF" ||
    upper.includes("FORWARD") ||
    upper.includes("OFFENCE") ||
    upper.includes("STRIKER") ||
    upper.includes("ATTACK")
  ) {
    return "ST";
  }

  return "CM";
}

export type PlayerTier = "S" | "A" | "B" | "C";

export type EventSentiment = "positive" | "negative" | "neutral";

export type MatchStatus = "LIVE" | "UPCOMING" | "FT";

export type DateKey = "YESTERDAY" | "TODAY" | "TOMORROW" | "WEEKEND";

export type BottomTab = "MATCHES" | "PORTFOLIO" | "MARKET" | "SQUAD";

export type TradeType = "BUY" | "SELL";

export type UserRole = "user" | "admin";

export interface UserSession {
  id: string;
  name: string;
  role: UserRole;
  cash: number;
  email?: string;
  authProvider?: "supabase" | "local";
}

export interface StoredUserAccount {
  id: string;
  name: string;
  role: UserRole;
  passwordHash: string;
  cash: number;
  realizedPnL: number;
  holdings: Record<string, Holding>;
  transactions: PointTransaction[];
  watchlist?: string[];
  /** League, team, and player follows; `PLAYER` entries mirror `watchlist`. */
  follows?: FollowRecord[];
  createdAt: string;
}

/**
 * Canonical match event kinds. Each position line may only receive the kinds listed in
 * `POSITION_EVENT_WHITELIST` (src/lib/priceEngine.ts); `SAVE` is goalkeeper-only.
 */
export type MatchEventType =
  | "GOAL"
  | "ASSIST"
  | "YELLOW_CARD"
  | "RED_CARD"
  | "SAVE" // GK: save, penalty save, decisive aerial claim
  | "CONCEDED" // GK: goal conceded
  | "DEFENSIVE_ACTION" // DF: 1v1 stop, decisive tackle, goal-line clearance
  | "KEY_PLAY" // MF/FW: killer pass, shot on target
  | "BIG_CHANCE_MISS"; // FW: big chance missed

export type ChartEventType = MatchEventType | "SUB_OUT" | "SUB_IN" | "SUB";

/** Kinds of events in a player's list and chart; the team events come from `src/lib/matchMarket.ts`. */
export type ListedEventType =
  | ChartEventType
  | "TEAM_GOAL"
  | "TEAM_RED_CARD"
  | "OPPONENT_RED_CARD";

export type EventSource = "REAL" | "SIMULATED";

export type ProviderMode =
  | "SCORE_ONLY"
  | "FIXTURE_REPLAY"
  | "SIMULATED_EVENTS"
  | "DEEP_DATA";

export interface MatchEvent {
  id: string;
  playerId: string;
  minute: number;
  /** Stoppage minute after 45 or 90, as in `ApiMatchEvent`. */
  extraMinute?: number;
  type: ListedEventType;
  description: string;
  priceImpactPercent: number;
  triggeredAt?: number; // Epoch ms when major event occurred (for 30s circuit breaker)
  source?: EventSource;
  estimated?: boolean;
  metadata?: {
    estimated?: boolean;
    /**
     * Provider minute of an event moved to a free minute because another
     * event already held its own (see `assignDistinctEventMinutes`).
     */
    originalMinute?: number;
  };
}

export interface ChartEventMarker {
  type: ListedEventType;
  label: string; // 예: "⚽ 득점 (+8.5%)"
  impactPercent: number;
  source?: EventSource;
}

export interface PricePoint {
  minute: number; // X축 고정 좌표 (0 ~ 90, 후반 추가시간은 90+ 표시)
  /** Real matches: 0 at kickoff, then one per minute, stoppage time and half-time included. */
  slot?: number;
  timeLabel?: string; // 예: "0'", "45'", "67'", "90+"
  price: number;
  changePercentFromOpen?: number; // 시가(openPrice) 대비 등락률(%)
  rawReturn?: number; // 클램프 전 누적 수익률 비율 (-1..+1)
  clampedReturn?: number; // [-0.30, +0.30] 클램프 적용 수익률 비율
  event?: ChartEventMarker; // 이벤트가 발생한 분에만 존재
}

/** Length of one candle. */
export type CandleMinutes = 1 | 3 | 15;

export interface CandleData {
  index: number;
  /** Real matches: `PricePoint.slot` of the first minute. */
  slot?: number;
  minute?: number;
  label: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  event?: ChartEventMarker;
  matchEvent?: MatchEvent;
}

export interface PersistedPlayerPrice {
  /** The real match that the price belongs to; absent on prices of demo matches. */
  matchId?: string;
  isPriceFinal?: boolean;
  openPrice?: number;
  closePrice?: number;
  currentPrice: number;
  previousPrice: number;
  highPrice?: number;
  lowPrice?: number;
  volume?: number;
  events?: MatchEvent[];
  priceHistory: PricePoint[];
}

export interface Player {
  id: string;
  name: string;
  englishName: string;
  nationalTeam: string; // 소속 국가대표팀 (예: '대한민국', '잉글랜드', '스페인', '노르웨이')
  matchId: string;
  teamId: string;
  teamName: string;
  teamShort: string;
  teamColor: string; // Hex color for team badge
  position: Position;
  grid?: string; // API-Football "row:col" formation coordinate (row 1=GK, col 1=left -> N=right)
  backNumber: number;
  tier: PlayerTier;
  totalShares: number; // 총 발행 주식 수 (S티어 500, A티어 1000, B티어 2500, C티어 5000)
  marketSupply: number; // 초기 시장 잔여 한도 (정적 기준값)
  basePrice?: number; // Permanent initial reference price for the price limits
  openPrice?: number; // 경기 시작(minute: 0) 시점의 시가
  closePrice?: number; // 경기 종료(FT, minute: 90) 시점의 확정 종가
  initialPrice: number;
  currentPrice: number;
  previousPrice: number;
  highPrice?: number; // 당일 최고가 (SSOT)
  lowPrice?: number; // 당일 최저가 (SSOT)
  volume?: number; // 당일 누적 거래량 (SSOT)
  events?: MatchEvent[]; // 단일 경기 이벤트 배열 (SSOT)
  priceHistory: PricePoint[];
  lastMajorEventAt?: number; // Epoch ms for 30s circuit breaker (GOAL, RED_CARD, PENALTY)
  /** The player has left the pitch of a real match: the price no longer changes, only sales are allowed. */
  isPriceFinal?: boolean;
  /** The real match behind the prices; absent for demo matches and without a match. */
  pricedMatchId?: string;
  rawReturnPercent?: number; // Unclamped cumulative return (%)
  clampedReturnPercent?: number; // [-30, +30] clamped return (%)
  isCaptain?: boolean;
  subInMinute?: number;
  subOutMinute?: number;
  yellowCards?: number;
  redCards?: number;
  lastEvent: {
    text: string;
    sentiment: EventSentiment;
    minute: number;
  };
  stats: {
    rating: number;
    goals: number;
    assists: number;
    shotsTotal?: number;
    shotsOnTarget: number;
    keyPasses: number;
    passesTotal?: number;
    /** Count of accurate passes (API-Football fixture `passes.accuracy`), not a percentage. */
    passAccuracy?: number;
    minutesPlayed?: number;
    tackles?: number;
    interceptions?: number;
    blocks?: number;
    dribblesAttempted?: number;
    dribblesSuccess?: number;
    duelsTotal?: number;
    duelsWon?: number;
    saves?: number;
    /** Goals conceded while on the pitch (API-Football `goals.conceded`); meaningful for GK only. */
    goalsConceded?: number;
    yellowCards?: number;
    redCards?: number;
  };
}

export interface ApiLineupPlayer {
  id?: number | string;
  externalId?: string;
  name: string;
  position?: Position | string;
  grid?: string; // API-Football "row:col" formation coordinate (row 1=GK, col 1=left -> N=right)
  shirtNumber?: number;
  team?: string;
  nationalTeam?: string;
  age?: number;
  /** Stored listing price (`player_listings`), attached by the server for live-API players. */
  basePrice?: number;
  isCaptain?: boolean;
  subInMinute?: number;
  subOutMinute?: number;
  yellowCards?: number;
  redCards?: number;
  rating?: number;
  minutesPlayed?: number;
  goals?: number;
  assists?: number;
  shotsTotal?: number;
  shotsOnTarget?: number;
  passesTotal?: number;
  /** Count of accurate passes (API-Football fixture `passes.accuracy`), not a percentage. */
  passAccuracy?: number;
  keyPasses?: number;
  tackles?: number;
  interceptions?: number;
  blocks?: number;
  dribblesAttempted?: number;
  dribblesSuccess?: number;
  duelsTotal?: number;
  duelsWon?: number;
  saves?: number;
  /** Goals conceded while on the pitch (API-Football `goals.conceded`); meaningful for GK only. */
  goalsConceded?: number;
}

export interface ApiMatchEvent {
  id: string;
  minute: number;
  /** Stoppage minute after 45 or 90, e.g. `minute: 45, extraMinute: 2` for 45+2. */
  extraMinute?: number;
  type: ChartEventType;
  playerId?: string;
  playerName: string;
  teamName?: string;
  playerInId?: string;
  playerInName?: string;
  playerOutId?: string;
  playerOutName?: string;
  source?: EventSource;
  detectedAt?: number;
  triggeredAt?: number;
  estimated?: boolean;
  metadata?: { estimated?: boolean };
}

/** One goal of a match, own goals included. */
export interface ScoringEntry {
  /** Built from provider minute, stoppage minute, side, and scorer; not a running number. */
  id: string;
  minute: number;
  extraMinute?: number;
  /** The side that gained the goal. */
  side: "HOME" | "AWAY";
  scorerId?: string;
  assistId?: string;
  isOwnGoal?: boolean;
  /** The score has this goal, but the provider listed none; minute first seen, scorer unknown. */
  isInferred?: boolean;
  detectedAt?: number;
}

export interface PricingClock {
  phase: "PRE" | "1H" | "HT" | "2H" | "FT";
  minute: number;
  stoppageMinute?: number;
}

/** The last settled state of a match (`src/lib/matchFacts.ts`). */
export interface PricingFacts {
  /** Listed goals minus ignored ones, plus inferred ones; adds up to `score`. */
  scoringTimeline: ScoringEntry[];
  /** Listed goals that the score does not contain. */
  ignoredGoalIds?: string[];
  /** Cards and substitutions of regular time. */
  events: ApiMatchEvent[];
  /** Regular-time score. */
  score: { home: number; away: number };
  clock: PricingClock;
}

/** Present only while goals and score disagree; orders are paused exactly as long. */
export interface UnsettledScore {
  /** When `difference` last changed. */
  sinceMs: number;
  /** Score minus goals: above 0 goals are missing, below 0 too many are listed. */
  difference: { home: number; away: number };
  /** Score increases since the stored facts, with the clock at which each was first seen. */
  seen: { side: "HOME" | "AWAY"; clock: PricingClock }[];
  /** The latest response had no usable score. */
  isScoreMissing?: boolean;
}

/** Expected scoring of one fixture, fixed before kickoff. */
export interface FixtureRates {
  version: string;
  teamGoals: { home: number; away: number };
  /** Rates per 90 minutes, keyed by lineup player id (`af-p-<id>`). */
  players: Record<string, { goalRate: number; assistRate: number }>;
}

export interface TeamInfo {
  id: string;
  name: string;
  shortName: string;
  color: string;
  crest?: string;
  score?: number;
  formation?: string;
  manager?: string;
  lineup?: ApiLineupPlayer[];
  bench?: ApiLineupPlayer[];
}

export interface Match {
  id: string;
  dateKey?: DateKey;
  utcDate?: string;
  leagueId: string;
  leagueName: string;
  leagueCountry: string;
  leagueEmblem?: string;
  isInternational?: boolean;
  status: MatchStatus;
  rawStatus?: string; // Original API status e.g. 'TIMED', 'SCHEDULED', 'IN_PLAY', 'FINISHED'
  /** API-Football's short status; `rawStatus` puts several of them together, such as `INT` and `SUSP`. */
  providerStatus?: string;
  minute?: number;
  /** Live minute as last reported by the provider (API-backed matches only). */
  providerMinute?: number;
  /** Client time (ms) at which `providerMinute` was true: receipt minus `dataAgeMs`; `minute` advances from it. */
  clockSyncedAtMs?: number;
  kickoffTime: string;
  homeTeam: TeamInfo;
  awayTeam: TeamInfo;
  homeManager?: string;
  awayManager?: string;
  highlightText?: string;
  events?: ApiMatchEvent[];
  providerMode?: ProviderMode;
  usesDummyLineup?: boolean;
  /**
   * True once the provider's per-fixture detail (`/fixtures?id=` or `?ids=`) was
   * merged for the match's current status; an empty lineup is then final rather
   * than not yet loaded.
   */
  detailFetched?: boolean;
  /** Every goal in order; absent on matches stored without it. */
  scoringTimeline?: ScoringEntry[];
  /** Absent means neutral rates, unless `areRatesUnknown`. */
  pricingRates?: FixtureRates;
  /** The stored rates could not be read, so the match cannot be priced now. */
  areRatesUnknown?: boolean;
  /** Largest stoppage minute seen in each half; the played length once the half has ended. */
  stoppagePlayed?: { firstHalf?: number; secondHalf?: number };
  /** Absent until a first response settles. */
  pricingFacts?: PricingFacts;
  unsettled?: UnsettledScore;
  /** When a goal or red card last changed the settled facts of the live match (ms, own clock). */
  haltedAtMs?: number;
  /** Client only: age of the halt when the server answered (ms), while it lasts. */
  haltAgeMs?: number;
  /** When the request for the stored detail was sent (ms); absent on a match known only from a list. */
  detailFetchedAtMs?: number;
  /** Client only: goals and score disagree, so orders are paused. */
  isScoreSettling?: boolean;
  /** Client only: age of the match data when the server answered (ms). */
  dataAgeMs?: number;
  /** Client only: client time (ms) at which the newest data of known age was true. */
  dataAtMs?: number;
}

export interface Holding {
  playerId: string;
  quantity: number;
  avgBuyPrice: number;
  matchContext?: ActiveMatchContext;
}

export interface PointTransaction {
  id: string;
  type: TradeType;
  playerId: string;
  playerName: string;
  teamShort: string;
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  balanceAfter: number;
  realizedPnL?: number;
  timestamp: string;
}

/**
 * Client cache of one server wallet (`wallets` row): its cash, positions, and recent
 * trades. The store keeps one per wallet id so switching wallets never overwrites
 * another wallet's data.
 */
export interface WalletPortfolioState {
  walletId: string;
  cash: number;
  realizedPnL: number;
  holdings: Record<string, Holding>;
  transactions: PointTransaction[];
}

export type SquadSaleBadgeStatus = "HOLDING" | "PARTIAL_SOLD" | "FULLY_SOLD";

export interface SquadFeedPlayerSnapshot {
  playerId: string;
  name: string;
  englishName?: string;
  teamName: string;
  teamShort: string;
  teamColor: string;
  position: Position;
  backNumber: number;
  publishedQuantity: number;
  publishedPrice: number;
  avgBuyPrice: number;
  slotIndex?: number;
  slotLabel?: string;
  currentQuantity?: number;
  saleStatus?: SquadSaleBadgeStatus;
}

export interface SquadFeedComment {
  id: string;
  feedId: string;
  authorId: string;
  authorName: string;
  content: string;
  createdAt: string;
}

export interface SquadFeedPost {
  id: string;
  authorId: string;
  authorName: string;
  title: string;
  description: string;
  formation: string;
  players: SquadFeedPlayerSnapshot[];
  createdAt: string;
  comments: SquadFeedComment[];
  /** Server-resolved live holdings of the author for cross-user sell badge accuracy. */
  authorHoldings?: Record<string, Holding>;
}

export interface ActiveMatchContext {
  matchId: string;
  competition: string;
  homeTeam: string;
  awayTeam: string;
  homeScore: number;
  awayScore: number;
  status: "PRE" | "LIVE" | "FT";
  rawStatus?: string;
  kickoffTime: string;
  minute?: number;
}

export function buildActiveMatchContext(match: Match): ActiveMatchContext {
  const rawUpper = (match.rawStatus || "").trim().toUpperCase();
  const isFinished =
    match.status === "FT" || rawUpper === "FINISHED" || rawUpper === "AWARDED";
  const isUpcoming =
    !isFinished &&
    (match.status === "UPCOMING" ||
      rawUpper === "TIMED" ||
      rawUpper === "SCHEDULED" ||
      rawUpper === "POSTPONED");
  const isHalfTime =
    !isFinished &&
    !isUpcoming &&
    (rawUpper === "PAUSED" || rawUpper === "HT" || rawUpper === "HALF_TIME");
  const status: "PRE" | "LIVE" | "FT" = isFinished
    ? "FT"
    : isUpcoming
    ? "PRE"
    : "LIVE";

  return {
    matchId: match.id,
    competition: match.leagueName,
    homeTeam: match.homeTeam.shortName || match.homeTeam.name,
    awayTeam: match.awayTeam.shortName || match.awayTeam.name,
    homeScore: match.homeTeam.score ?? 0,
    awayScore: match.awayTeam.score ?? 0,
    status,
    ...(match.rawStatus ? { rawStatus: match.rawStatus } : {}),
    kickoffTime: isFinished ? "종료" : match.kickoffTime,
    minute:
      status === "FT"
        ? 90
        : status === "PRE"
        ? 0
        : isHalfTime
        ? 45
        : match.minute,
  };
}
