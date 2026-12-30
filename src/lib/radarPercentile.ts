/**
 * Season statistics and six-axis radar percentiles, as specified in
 * `docs/RADAR_PERCENTILE_RULES.md`. Pure calculation: no I/O and no clock.
 */
import type { DetailedPosition } from "../types/index.ts";

/** Minimum league minutes (5 full matches) for a pool or a radar; per-90 values below it are too noisy. */
export const RADAR_MIN_MINUTES = 450;
/** Minimum lineup starts before a detailed position is trusted. */
export const DETAILED_POSITION_MIN_STARTS = 3;
/** Minimum share of those starts the most frequent detailed position must cover. */
export const DETAILED_POSITION_MIN_SHARE = 0.5;
/** Minimum qualified players in a profile pool; smaller pools fall back to the API position group. */
export const RADAR_SUBGROUP_MIN_POOL = 30;
/** Age at which a league's snapshot is due for a refresh. */
export const RADAR_REFRESH_INTERVAL_HOURS = 24;
/** Collection stops below this many remaining daily API-Football calls, leaving them to live matches. */
export const RADAR_MIN_REMAINING_QUOTA = 1000;

export interface RadarLeague {
  readonly apiLeagueId: number;
  readonly canonicalLeagueId: string;
  readonly leagueName: string;
}

/** Regular-season club leagues with a radar; ids and names follow `src/lib/competitions.ts`. */
export const RADAR_SUPPORTED_LEAGUES: readonly RadarLeague[] = [
  { apiLeagueId: 39, canonicalLeagueId: "pl-2021", leagueName: "프리미어리그" },
  { apiLeagueId: 140, canonicalLeagueId: "pd", leagueName: "라리가" },
  { apiLeagueId: 78, canonicalLeagueId: "bl1", leagueName: "분데스리가" },
  { apiLeagueId: 135, canonicalLeagueId: "sa", leagueName: "세리에 A" },
  { apiLeagueId: 61, canonicalLeagueId: "fl1", leagueName: "리그 1" },
  { apiLeagueId: 88, canonicalLeagueId: "ded", leagueName: "에레디비시" },
  { apiLeagueId: 94, canonicalLeagueId: "ppl", leagueName: "프리메이라리가" },
  { apiLeagueId: 40, canonicalLeagueId: "elc", leagueName: "챔피언십" },
];

/** API-Football season position (`games.position`). */
export type RadarPositionGroup =
  | "Goalkeeper"
  | "Defender"
  | "Midfielder"
  | "Attacker";

export type RadarProfileKey = "GK" | "CB" | "FB" | "CM" | "AM" | "ST";

/**
 * - `READY`: all six axes have a value.
 * - `PARTIAL`: at least one axis has no value, or the player has no known position.
 * - `INSUFFICIENT_MINUTES`: below `RADAR_MIN_MINUTES`; no radar.
 */
export type RadarStatus = "READY" | "PARTIAL" | "INSUFFICIENT_MINUTES";

const STAT_COUNT_KEYS = [
  "appearances",
  "minutes",
  "goals",
  "assists",
  "saves",
  "conceded",
  "shotsTotal",
  "shotsOn",
  "passesTotal",
  "passesKey",
  "tacklesTotal",
  "tacklesBlocks",
  "tacklesInterceptions",
  "duelsTotal",
  "duelsWon",
  "dribblesSuccess",
  "foulsDrawn",
  "foulsCommitted",
  "penaltySaved",
] as const;

type StatCountKey = (typeof STAT_COUNT_KEYS)[number];

/** One `/players` `statistics[]` entry: a player's season at one club in one competition. */
export type SeasonStatEntry = Record<StatCountKey, number | null> & {
  teamId: number | null;
  teamName: string;
  apiPosition: RadarPositionGroup | null;
  /** Season `passes.accuracy`: a whole percentage (0-100), unlike the fixture-level pass count. */
  passAccuracyPct: number | null;
  rating: number | null;
};

/** Season totals in one league across every club the player had there. */
export type RadarRawStats = Record<StatCountKey, number> & {
  /** Percentage (0-100), weighted by passes. */
  passAccuracyPct: number | null;
  /** Average rating, weighted by minutes. */
  rating: number | null;
};

export interface MergedSeasonStats {
  teamName: string;
  apiPosition: RadarPositionGroup | null;
  stats: RadarRawStats;
}

export interface LeagueSeasonPlayer {
  externalPlayerId: number;
  playerName: string;
  /** Entries of one league and season; one per club. */
  entries: readonly SeasonStatEntry[];
}

/** One player's starting position in one finished fixture. */
export interface LineupStart {
  externalPlayerId: number;
  position: DetailedPosition;
}

/** Regular-time result of one finished league fixture and the players who took part. */
export interface SeasonFixtureRecord {
  fixtureId: number;
  kickoffMs: number;
  /** `Regular Season - <n>`; play-offs carry other names. */
  round: string;
  home: { teamId: number; goals: number };
  away: { teamId: number; goals: number };
  /** API-Football player ids; one entry per player. */
  players: { id: number; minutes: number; goals: number; assists: number }[];
}

export interface FixtureLineupStarts {
  fixtureId: number;
  /** Empty while the provider has no lineup. */
  starts: LineupStart[];
  /** Absent while the provider's result or player statistics are incomplete. */
  record?: SeasonFixtureRecord;
}

export type RadarAxisKey =
  | "savesPer90"
  | "saveRate"
  | "concededPer90"
  | "passCompletion"
  | "penaltiesSaved"
  | "averageRating"
  | "tacklesPer90"
  | "interceptionsPer90"
  | "blocksPer90"
  | "duelWinRate"
  | "foulsCommittedPer90"
  | "tacklesInterceptionsPer90"
  | "keyPassesPer90"
  | "dribblesPer90"
  | "assistsPer90"
  | "passesPer90"
  | "shotsPer90"
  | "goalsPer90"
  | "foulsDrawnPer90"
  | "shotAccuracy";

export interface RadarAxisDefinition {
  key: RadarAxisKey;
  /** Korean axis label for the UI. */
  label: string;
  lowerIsBetter?: true;
  /** `null` when a ratio has a zero denominator or the provider sent no value. */
  value: (stats: RadarRawStats) => number | null;
  /** Display text of a value on this axis. */
  format: (value: number) => string;
}

export interface RadarProfile {
  /** Korean pool name used in the pool label. */
  poolName: string;
  axes: readonly RadarAxisDefinition[];
}

export interface RadarAxisResult {
  key: RadarAxisKey;
  value: number | null;
  /** 0-100, higher is better on every axis. */
  percentile: number | null;
}

export interface PlayerRadar {
  poolLabel: string;
  /** Qualified players in the pool; an axis ranks only those with a value on it. */
  poolSize: number;
  axes: RadarAxisResult[];
  /** False when any axis has no value. */
  canDrawHexagon: boolean;
}

export interface PlayerRadarSnapshot {
  /** Store player id (`af-p-<externalPlayerId>`). */
  playerId: string;
  externalPlayerId: number;
  apiLeagueId: number;
  canonicalLeagueId: string;
  leagueName: string;
  season: number;
  seasonLabel: string;
  playerName: string;
  teamName: string;
  apiPosition: RadarPositionGroup | null;
  detailedPosition: DetailedPosition | null;
  profileKey: RadarProfileKey | null;
  stats: RadarRawStats;
  radarStatus: RadarStatus;
  radar: PlayerRadar | null;
}

function per90(count: number, stats: RadarRawStats): number | null {
  return stats.minutes > 0 ? (count * 90) / stats.minutes : null;
}

function percentOf(part: number, total: number): number | null {
  return total > 0 ? (100 * part) / total : null;
}

/** Shared by every two-decimal display, so the same value never reads two ways (e.g. 7.005). */
export function roundToTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

const formatDecimal = (value: number): string => roundToTwoDecimals(value).toFixed(2);
const formatPercent = (value: number): string => `${Math.round(value)}%`;
const formatCount = (value: number): string => String(Math.round(value));

/** Rate axes (`saveRate`, `passCompletion`, `duelWinRate`, `shotAccuracy`) are percentages (0-100). */
const AXES: Record<RadarAxisKey, RadarAxisDefinition> = {
  savesPer90: {
    key: "savesPer90",
    label: "선방/90분",
    value: (s) => per90(s.saves, s),
    format: formatDecimal,
  },
  saveRate: {
    key: "saveRate",
    label: "선방률",
    value: (s) => percentOf(s.saves, s.saves + s.conceded),
    format: formatPercent,
  },
  concededPer90: {
    key: "concededPer90",
    label: "실점/90분",
    lowerIsBetter: true,
    value: (s) => per90(s.conceded, s),
    format: formatDecimal,
  },
  passCompletion: {
    key: "passCompletion",
    label: "패스 성공률",
    value: (s) => s.passAccuracyPct,
    format: formatPercent,
  },
  penaltiesSaved: {
    key: "penaltiesSaved",
    label: "PK 선방",
    value: (s) => s.penaltySaved,
    format: formatCount,
  },
  averageRating: {
    key: "averageRating",
    label: "평균 평점",
    value: (s) => s.rating,
    format: formatDecimal,
  },
  tacklesPer90: {
    key: "tacklesPer90",
    label: "태클/90분",
    value: (s) => per90(s.tacklesTotal, s),
    format: formatDecimal,
  },
  interceptionsPer90: {
    key: "interceptionsPer90",
    label: "인터셉트/90분",
    value: (s) => per90(s.tacklesInterceptions, s),
    format: formatDecimal,
  },
  blocksPer90: {
    key: "blocksPer90",
    label: "블록/90분",
    value: (s) => per90(s.tacklesBlocks, s),
    format: formatDecimal,
  },
  duelWinRate: {
    key: "duelWinRate",
    label: "경합 승률",
    value: (s) => percentOf(s.duelsWon, s.duelsTotal),
    format: formatPercent,
  },
  foulsCommittedPer90: {
    key: "foulsCommittedPer90",
    label: "파울/90분",
    lowerIsBetter: true,
    value: (s) => per90(s.foulsCommitted, s),
    format: formatDecimal,
  },
  tacklesInterceptionsPer90: {
    key: "tacklesInterceptionsPer90",
    label: "태클+인터셉트/90분",
    value: (s) => per90(s.tacklesTotal + s.tacklesInterceptions, s),
    format: formatDecimal,
  },
  keyPassesPer90: {
    key: "keyPassesPer90",
    label: "키패스/90분",
    value: (s) => per90(s.passesKey, s),
    format: formatDecimal,
  },
  dribblesPer90: {
    key: "dribblesPer90",
    label: "드리블 성공/90분",
    value: (s) => per90(s.dribblesSuccess, s),
    format: formatDecimal,
  },
  assistsPer90: {
    key: "assistsPer90",
    label: "도움/90분",
    value: (s) => per90(s.assists, s),
    format: formatDecimal,
  },
  passesPer90: {
    key: "passesPer90",
    label: "패스/90분",
    value: (s) => per90(s.passesTotal, s),
    format: formatDecimal,
  },
  shotsPer90: {
    key: "shotsPer90",
    label: "슈팅/90분",
    value: (s) => per90(s.shotsTotal, s),
    format: formatDecimal,
  },
  goalsPer90: {
    key: "goalsPer90",
    label: "득점/90분",
    value: (s) => per90(s.goals, s),
    format: formatDecimal,
  },
  foulsDrawnPer90: {
    key: "foulsDrawnPer90",
    label: "피파울/90분",
    value: (s) => per90(s.foulsDrawn, s),
    format: formatDecimal,
  },
  shotAccuracy: {
    key: "shotAccuracy",
    label: "유효슈팅률",
    value: (s) => percentOf(s.shotsOn, s.shotsTotal),
    format: formatPercent,
  },
};

export const RADAR_PROFILES: Readonly<Record<RadarProfileKey, RadarProfile>> = {
  GK: {
    poolName: "골키퍼",
    axes: [
      AXES.savesPer90,
      AXES.saveRate,
      AXES.concededPer90,
      AXES.passCompletion,
      AXES.penaltiesSaved,
      AXES.averageRating,
    ],
  },
  CB: {
    poolName: "센터백",
    axes: [
      AXES.tacklesPer90,
      AXES.interceptionsPer90,
      AXES.blocksPer90,
      AXES.duelWinRate,
      AXES.passCompletion,
      AXES.foulsCommittedPer90,
    ],
  },
  FB: {
    poolName: "풀백",
    axes: [
      AXES.tacklesInterceptionsPer90,
      AXES.keyPassesPer90,
      AXES.dribblesPer90,
      AXES.duelWinRate,
      AXES.passCompletion,
      AXES.assistsPer90,
    ],
  },
  CM: {
    poolName: "중앙·수비형 미드필더",
    axes: [
      AXES.passesPer90,
      AXES.passCompletion,
      AXES.keyPassesPer90,
      AXES.tacklesInterceptionsPer90,
      AXES.duelWinRate,
      AXES.dribblesPer90,
    ],
  },
  AM: {
    poolName: "공격형 미드필더·윙어",
    axes: [
      AXES.keyPassesPer90,
      AXES.assistsPer90,
      AXES.dribblesPer90,
      AXES.shotsPer90,
      AXES.goalsPer90,
      AXES.foulsDrawnPer90,
    ],
  },
  ST: {
    poolName: "스트라이커",
    axes: [
      AXES.goalsPer90,
      AXES.shotsPer90,
      AXES.shotAccuracy,
      AXES.duelWinRate,
      AXES.keyPassesPer90,
      AXES.assistsPer90,
    ],
  },
};

export function getRadarAxisDefinition(key: RadarAxisKey): RadarAxisDefinition {
  return AXES[key];
}

const PROFILE_BY_POSITION: Readonly<Record<DetailedPosition, RadarProfileKey>> = {
  GK: "GK",
  CB: "CB",
  LB: "FB",
  RB: "FB",
  DM: "CM",
  CM: "CM",
  CAM: "AM",
  LAM: "AM",
  RAM: "AM",
  LW: "AM",
  RW: "AM",
  ST: "ST",
};

/** Winner order when two positions share the most starts: back to front, central role first. */
const DETAILED_POSITION_TIE_ORDER: readonly DetailedPosition[] = [
  "GK",
  "CB",
  "LB",
  "RB",
  "DM",
  "CM",
  "CAM",
  "LAM",
  "RAM",
  "LW",
  "RW",
  "ST",
];

const GROUP_POOLS: Readonly<
  Record<RadarPositionGroup, { poolName: string; defaultProfile: RadarProfileKey }>
> = {
  Goalkeeper: { poolName: "골키퍼", defaultProfile: "GK" },
  Defender: { poolName: "수비수", defaultProfile: "CB" },
  Midfielder: { poolName: "미드필더", defaultProfile: "CM" },
  Attacker: { poolName: "공격수", defaultProfile: "ST" },
};

/**
 * UI season label from the league's `/leagues` season dates (`YYYY-MM-DD`): `2026/27`
 * when start and end fall in different calendar years, otherwise `2026`.
 */
export function resolveSeasonLabel(start: string, end: string, year: number): string {
  const endYear = end.slice(0, 4);
  return start.slice(0, 4) === endYear ? String(year) : `${year}/${endYear.slice(2)}`;
}

function weightedAverage(
  items: ReadonlyArray<{ value: number; weight: number }>
): number | null {
  // `value * weight / weight` can differ from `value` in the last digit and split ties.
  if (items.length === 1) return items[0].value;
  const totalWeight = items.reduce((sum, item) => sum + item.weight, 0);
  if (totalWeight === 0) return null;
  return items.reduce((sum, item) => sum + item.value * item.weight, 0) / totalWeight;
}

/**
 * Combine a player's entries in one league. Counts are summed with `null` as 0; pass
 * accuracy is weighted by passes and rating by minutes. Club and position come from the
 * entry with most minutes, the last one on a tie.
 */
export function mergeSeasonStatEntries(
  entries: readonly SeasonStatEntry[]
): MergedSeasonStats {
  const counts = Object.fromEntries(
    STAT_COUNT_KEYS.map((key) => [
      key,
      entries.reduce((sum, entry) => sum + (entry[key] ?? 0), 0),
    ])
  ) as Record<StatCountKey, number>;

  const accuracies: Array<{ value: number; weight: number }> = [];
  const ratings: Array<{ value: number; weight: number }> = [];
  let main: SeasonStatEntry | undefined;
  for (const entry of entries) {
    const passes = entry.passesTotal ?? 0;
    const minutes = entry.minutes ?? 0;
    if (passes > 0 && entry.passAccuracyPct !== null) {
      accuracies.push({ value: entry.passAccuracyPct, weight: passes });
    }
    if (minutes > 0 && entry.rating !== null && entry.rating > 0) {
      ratings.push({ value: entry.rating, weight: minutes });
    }
    if (!main || minutes >= (main.minutes ?? 0)) main = entry;
  }

  return {
    teamName: main?.teamName ?? "",
    apiPosition: main?.apiPosition ?? null,
    stats: {
      ...counts,
      passAccuracyPct: weightedAverage(accuracies),
      rating: weightedAverage(ratings),
    },
  };
}

/** Most frequent starting position, or `null` with too few starts or no dominant position. */
export function resolveDetailedPosition(
  starts: readonly DetailedPosition[]
): DetailedPosition | null {
  if (starts.length < DETAILED_POSITION_MIN_STARTS) return null;
  let best: DetailedPosition | null = null;
  let bestCount = 0;
  for (const position of DETAILED_POSITION_TIE_ORDER) {
    const count = starts.filter((start) => start === position).length;
    if (count > bestCount) {
      best = position;
      bestCount = count;
    }
  }
  return bestCount / starts.length >= DETAILED_POSITION_MIN_SHARE ? best : null;
}

/** Mid-rank percentile (0-100) of `value` within `pool`, which includes the player. */
export function computePercentile(
  value: number,
  pool: readonly number[],
  lowerIsBetter = false
): number {
  let worse = 0;
  let equal = 0;
  for (const other of pool) {
    if (other === value) equal += 1;
    else if (lowerIsBetter ? other > value : other < value) worse += 1;
  }
  return Math.round((100 * (worse + 0.5 * equal)) / pool.length);
}

function appendTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function computeRadar(
  stats: RadarRawStats,
  profile: RadarProfile,
  pool: readonly RadarRawStats[],
  poolLabel: string
): PlayerRadar {
  const axes = profile.axes.map((axis): RadarAxisResult => {
    const value = axis.value(stats);
    if (value === null) return { key: axis.key, value: null, percentile: null };
    const ranked = pool.map(axis.value).filter((v): v is number => v !== null);
    return {
      key: axis.key,
      value,
      percentile: computePercentile(value, ranked, axis.lowerIsBetter),
    };
  });
  return {
    poolLabel,
    poolSize: pool.length,
    axes,
    canDrawHexagon: axes.every((axis) => axis.value !== null),
  };
}

/**
 * Season totals for every player of one league and season, with a radar for those at or
 * above `RADAR_MIN_MINUTES`. A player with a detailed position is compared within that
 * profile's pool when it has `RADAR_SUBGROUP_MIN_POOL` qualified players; otherwise the
 * pool widens to the API position group while the axes still follow the profile.
 */
export function computeLeagueRadarSnapshots(input: {
  league: RadarLeague;
  season: number;
  seasonLabel: string;
  players: readonly LeagueSeasonPlayer[];
  /** Starting positions of the season's finished fixtures by external player id. */
  startsByPlayer: ReadonlyMap<number, readonly DetailedPosition[]>;
}): PlayerRadarSnapshot[] {
  const { league } = input;
  const rows = input.players.map((player) => {
    const merged = mergeSeasonStatEntries(player.entries);
    const detailedPosition = resolveDetailedPosition(
      input.startsByPlayer.get(player.externalPlayerId) ?? []
    );
    const detailedProfile = detailedPosition
      ? PROFILE_BY_POSITION[detailedPosition]
      : null;
    const group = merged.apiPosition ? GROUP_POOLS[merged.apiPosition] : null;
    return {
      player,
      merged,
      detailedPosition,
      detailedProfile,
      profileKey: detailedProfile ?? group?.defaultProfile ?? null,
    };
  });

  const profilePools = new Map<RadarProfileKey, RadarRawStats[]>();
  const groupPools = new Map<RadarPositionGroup, RadarRawStats[]>();
  for (const { merged, detailedProfile } of rows) {
    if (merged.stats.minutes < RADAR_MIN_MINUTES) continue;
    if (detailedProfile) appendTo(profilePools, detailedProfile, merged.stats);
    if (merged.apiPosition) appendTo(groupPools, merged.apiPosition, merged.stats);
  }

  const resolvePool = (
    detailedProfile: RadarProfileKey | null,
    apiPosition: RadarPositionGroup | null
  ): { stats: readonly RadarRawStats[]; label: string } | null => {
    const profilePool = detailedProfile ? (profilePools.get(detailedProfile) ?? []) : [];
    if (detailedProfile && profilePool.length >= RADAR_SUBGROUP_MIN_POOL) {
      const { poolName } = RADAR_PROFILES[detailedProfile];
      return {
        stats: profilePool,
        label: `비교군: ${league.leagueName} ${poolName} (${profilePool.length}명)`,
      };
    }
    if (!apiPosition) return null;
    const groupPool = groupPools.get(apiPosition) ?? [];
    const { poolName } = GROUP_POOLS[apiPosition];
    return {
      stats: groupPool,
      label: `비교군: ${league.leagueName} ${poolName} 전체 (${groupPool.length}명)`,
    };
  };

  return rows.map(({ player, merged, detailedPosition, detailedProfile, profileKey }) => {
    const qualified = merged.stats.minutes >= RADAR_MIN_MINUTES;
    const pool = qualified ? resolvePool(detailedProfile, merged.apiPosition) : null;
    const radar =
      pool && profileKey
        ? computeRadar(merged.stats, RADAR_PROFILES[profileKey], pool.stats, pool.label)
        : null;
    return {
      playerId: `af-p-${player.externalPlayerId}`,
      externalPlayerId: player.externalPlayerId,
      apiLeagueId: league.apiLeagueId,
      canonicalLeagueId: league.canonicalLeagueId,
      leagueName: league.leagueName,
      season: input.season,
      seasonLabel: input.seasonLabel,
      playerName: player.playerName,
      teamName: merged.teamName,
      apiPosition: merged.apiPosition,
      detailedPosition,
      profileKey,
      stats: merged.stats,
      radarStatus: !qualified
        ? "INSUFFICIENT_MINUTES"
        : radar?.canDrawHexagon
          ? "READY"
          : "PARTIAL",
      radar,
    };
  });
}
