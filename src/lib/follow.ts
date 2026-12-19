import type { ApiLineupPlayer, Match, Player, TeamInfo } from "../types/index.ts";
import { canonicalizeTeamKey } from "./matchSync.ts";
import { doesPlayerNameMatch } from "./playerDisplayName.ts";

/**
 * League, team, and player follows plus the in-app notification records they produce.
 * Shared by the store, API services, repositories, and node tests.
 */

export type FollowTargetType = "LEAGUE" | "TEAM" | "PLAYER";

export const FOLLOW_TARGET_TYPES: readonly FollowTargetType[] = [
  "LEAGUE",
  "TEAM",
  "PLAYER",
];

/** Minutes before kickoff a follow's reminder fires; the notification center offers exactly these. */
export const NOTIFY_MINUTES_OPTIONS = [10, 30, 60] as const;
export type NotifyMinutesBefore = (typeof NOTIFY_MINUTES_OPTIONS)[number];
export const DEFAULT_NOTIFY_MINUTES_BEFORE: NotifyMinutesBefore = 30;

/** Korean lead-time labels shown in notification settings and follow toasts. */
export const NOTIFY_MINUTES_LABELS: Record<NotifyMinutesBefore, string> = {
  10: "10분 전",
  30: "30분 전",
  60: "1시간 전",
};

/** Upper bound for one batch merge request; also caps follows kept per account on the client. */
export const MAX_FOLLOW_BATCH_SIZE = 300;

export interface FollowRecord {
  targetType: FollowTargetType;
  /** Normalized id: canonical league id, `normalizeFollowTeamId` key, or store player id. */
  targetId: string;
  /** Display name captured when the follow was created. */
  targetName: string;
  notifyMinutesBefore: NotifyMinutesBefore;
  /** ISO 8601 timestamp. */
  createdAt: string;
}

export interface FollowInput {
  targetType: FollowTargetType;
  targetId: string;
  targetName: string;
  notifyMinutesBefore?: NotifyMinutesBefore;
}

export interface NotificationItem {
  id: number;
  fixtureId: string;
  triggerType: string;
  title: string;
  body: string;
  /** Same-origin path opened from the notification. */
  targetUrl: string;
  /** ISO 8601 timestamp, or `null` while unread. */
  readAt: string | null;
  /** ISO 8601 timestamp. */
  sentAt: string;
}

export function isFollowTargetType(value: unknown): value is FollowTargetType {
  return value === "LEAGUE" || value === "TEAM" || value === "PLAYER";
}

export function isNotifyMinutesBefore(value: unknown): value is NotifyMinutesBefore {
  return value === 10 || value === 30 || value === 60;
}

/**
 * Providers and demo fixtures use different ids for the same competition
 * (`epl` in demo data, `pl-2021` from live providers). Follows store the live id.
 */
const LEAGUE_ID_ALIASES: Readonly<Record<string, string>> = {
  epl: "pl-2021",
  pl: "pl-2021",
  ucl: "cl",
  laliga: "pd",
  bundesliga: "bl1",
  seriea: "sa",
  serie: "sa",
  ligue1: "fl1",
};

export function normalizeFollowLeagueId(rawLeagueId: string): string {
  const id = rawLeagueId.trim().toLowerCase();
  return LEAGUE_ID_ALIASES[id] ?? id;
}

/**
 * Team follow key derived from the club or national-team name only. Three-letter
 * codes are ignored because they collide across clubs (FC Barcelona and FC Bayern
 * both appear as `FCB`). Returns "" when no usable key exists.
 */
export function normalizeFollowTeamId(teamName: string): string {
  const key = canonicalizeTeamKey({ id: "", name: teamName, shortName: "" });
  return key === "UNKNOWN" ? "" : key;
}

export function followTeamIdForTeam(team: Pick<TeamInfo, "name">): string {
  return normalizeFollowTeamId(team.name);
}

/**
 * Normalize a client-supplied target id. Team ids are already keys produced by
 * `normalizeFollowTeamId` and are only trimmed, because re-canonicalizing a key
 * is not guaranteed to return the same key.
 */
export function normalizeFollowTargetId(
  targetType: FollowTargetType,
  rawTargetId: string
): string {
  const trimmed = rawTargetId.trim();
  if (!trimmed) return "";
  return targetType === "LEAGUE" ? normalizeFollowLeagueId(trimmed) : trimmed;
}

export function followKey(targetType: FollowTargetType, targetId: string): string {
  return `${targetType}:${targetId}`;
}

export function hasFollow(
  follows: readonly FollowRecord[],
  targetType: FollowTargetType,
  targetId: string
): boolean {
  return follows.some(
    (f) => f.targetType === targetType && f.targetId === targetId
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keep well-formed, de-duplicated follow records from untrusted storage or responses. */
export function sanitizeFollowRecords(raw: unknown): FollowRecord[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: FollowRecord[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry) || !isFollowTargetType(entry.targetType)) continue;
    if (typeof entry.targetId !== "string") continue;
    const targetId = normalizeFollowTargetId(entry.targetType, entry.targetId);
    if (!targetId) continue;
    const key = followKey(entry.targetType, targetId);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      targetType: entry.targetType,
      targetId,
      targetName:
        typeof entry.targetName === "string" && entry.targetName.trim()
          ? entry.targetName.trim()
          : targetId,
      notifyMinutesBefore: isNotifyMinutesBefore(entry.notifyMinutesBefore)
        ? entry.notifyMinutesBefore
        : DEFAULT_NOTIFY_MINUTES_BEFORE,
      createdAt:
        typeof entry.createdAt === "string" && entry.createdAt
          ? entry.createdAt
          : new Date(0).toISOString(),
    });
    if (result.length >= MAX_FOLLOW_BATCH_SIZE) break;
  }
  return result;
}

/** Keep well-formed notification records from an untrusted response. */
export function sanitizeNotificationItems(raw: unknown): NotificationItem[] {
  if (!Array.isArray(raw)) return [];
  const result: NotificationItem[] = [];
  for (const entry of raw) {
    if (
      !isPlainRecord(entry) ||
      typeof entry.id !== "number" ||
      !Number.isInteger(entry.id) ||
      typeof entry.fixtureId !== "string" ||
      typeof entry.triggerType !== "string" ||
      typeof entry.title !== "string" ||
      typeof entry.body !== "string" ||
      typeof entry.sentAt !== "string"
    ) {
      continue;
    }
    result.push({
      id: entry.id,
      fixtureId: entry.fixtureId,
      triggerType: entry.triggerType,
      title: entry.title,
      body: entry.body,
      targetUrl: typeof entry.targetUrl === "string" ? entry.targetUrl : "/",
      readAt: typeof entry.readAt === "string" ? entry.readAt : null,
      sentAt: entry.sentAt,
    });
  }
  return result;
}

/**
 * Watchlist stars and `PLAYER` follows describe the same set. Return both
 * lists with that invariant restored: every watched id gets a follow record and
 * every followed player is watched. Existing watchlist order is kept.
 */
export function reconcileWatchlistAndFollows(params: {
  watchlist: readonly string[];
  follows: readonly FollowRecord[];
  resolvePlayerName: (playerId: string) => string;
  notifyMinutesBefore: NotifyMinutesBefore;
  nowIso: string;
}): { watchlist: string[]; follows: FollowRecord[] } {
  const follows = sanitizeFollowRecords(params.follows);
  const followedPlayerIds = new Set(
    follows.filter((f) => f.targetType === "PLAYER").map((f) => f.targetId)
  );
  const watchlist: string[] = [];
  const watched = new Set<string>();
  for (const rawId of params.watchlist) {
    const id = rawId.trim();
    if (!id || watched.has(id)) continue;
    watched.add(id);
    watchlist.push(id);
    if (!followedPlayerIds.has(id) && follows.length < MAX_FOLLOW_BATCH_SIZE) {
      followedPlayerIds.add(id);
      follows.push({
        targetType: "PLAYER",
        targetId: id,
        targetName: params.resolvePlayerName(id) || id,
        notifyMinutesBefore: params.notifyMinutesBefore,
        createdAt: params.nowIso,
      });
    }
  }
  for (const f of follows) {
    if (f.targetType === "PLAYER" && !watched.has(f.targetId)) {
      watched.add(f.targetId);
      watchlist.push(f.targetId);
    }
  }
  return { watchlist, follows };
}

type FollowPlayerLookup = Pick<
  Player,
  "id" | "name" | "englishName" | "teamName" | "matchId"
>;

const playerIndexCache = new WeakMap<
  readonly FollowPlayerLookup[],
  Map<string, FollowPlayerLookup>
>();

function indexPlayersById(
  players: readonly FollowPlayerLookup[]
): Map<string, FollowPlayerLookup> {
  const cached = playerIndexCache.get(players);
  if (cached) return cached;
  const map = new Map<string, FollowPlayerLookup>();
  for (const p of players) map.set(p.id, p);
  playerIndexCache.set(players, map);
  return map;
}

function lineupEntries(match: Match): ApiLineupPlayer[] {
  return [
    ...(match.homeTeam.lineup ?? []),
    ...(match.homeTeam.bench ?? []),
    ...(match.awayTeam.lineup ?? []),
    ...(match.awayTeam.bench ?? []),
  ];
}

function isFollowedPlayerInMatch(
  follow: FollowRecord,
  player: FollowPlayerLookup | undefined,
  match: Match,
  homeTeamId: string,
  awayTeamId: string
): boolean {
  if (player) {
    if (player.matchId === match.id) return true;
    const playerTeamId = normalizeFollowTeamId(player.teamName);
    if (playerTeamId && (playerTeamId === homeTeamId || playerTeamId === awayTeamId)) {
      return true;
    }
  }
  const identity = {
    id: follow.targetId,
    name: player?.name ?? follow.targetName,
    englishName: player?.englishName,
  };
  return lineupEntries(match).some((entry) => {
    if (entry.id !== undefined && `af-p-${entry.id}` === follow.targetId) return true;
    return doesPlayerNameMatch(identity, entry.name);
  });
}

/**
 * True when the match involves any followed league, team (home or away), or
 * player (the player's club plays in it, or the player is in its lineup or bench).
 */
export function doesMatchMatchFollows(
  match: Match,
  follows: readonly FollowRecord[],
  players: readonly FollowPlayerLookup[]
): boolean {
  if (follows.length === 0) return false;
  const leagueId = normalizeFollowLeagueId(match.leagueId);
  const homeTeamId = followTeamIdForTeam(match.homeTeam);
  const awayTeamId = followTeamIdForTeam(match.awayTeam);

  for (const follow of follows) {
    if (follow.targetType === "LEAGUE") {
      if (normalizeFollowLeagueId(follow.targetId) === leagueId) return true;
    } else if (follow.targetType === "TEAM") {
      if (
        follow.targetId &&
        (follow.targetId === homeTeamId || follow.targetId === awayTeamId)
      ) {
        return true;
      }
    }
  }

  const playerFollows = follows.filter((f) => f.targetType === "PLAYER");
  if (playerFollows.length === 0) return false;
  const playersById = indexPlayersById(players);
  return playerFollows.some((follow) =>
    isFollowedPlayerInMatch(
      follow,
      playersById.get(follow.targetId),
      match,
      homeTeamId,
      awayTeamId
    )
  );
}

/** Toast copy confirming a follow or unfollow, in the same tone as order fills. */
export function buildFollowToastMessage(input: {
  targetType: FollowTargetType;
  targetName: string;
  followed: boolean;
  notifyMinutesBefore: NotifyMinutesBefore;
}): string {
  const subject =
    input.targetType === "PLAYER" ? `${input.targetName} 선수` : input.targetName;
  if (!input.followed) {
    return `팔로우 해제: ${subject}의 경기 알림을 더 이상 보내지 않습니다.`;
  }
  return `✓ 팔로우 완료: ${subject}의 경기를 시작 ${
    NOTIFY_MINUTES_LABELS[input.notifyMinutesBefore]
  }에 알려드릴게요.`;
}
