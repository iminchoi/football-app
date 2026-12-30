import type { Match } from "../../types/index.ts";
import {
  doesMatchMatchFollows,
  NOTIFY_MINUTES_OPTIONS,
  type NotifyMinutesBefore,
} from "../follow.ts";
import type { FixtureCacheRepository } from "../repositories/fixtureCacheRepository.ts";
import type {
  DispatchFollowRecord,
  FollowRepository,
} from "../repositories/followRepository.ts";
import type { NotificationRepository } from "../repositories/notificationRepository.ts";
import type {
  PushSubscriptionRecord,
  PushSubscriptionRepository,
} from "../repositories/pushSubscriptionRepository.ts";
import {
  sendWebPushNotification,
  type WebPushConfig,
  type WebPushPayload,
  type WebPushSender,
} from "./webPushService.ts";

/**
 * Kickoff reminders. Run by `/api/cron/kickoff-notifications` every few minutes:
 * reads upcoming fixtures from `fixtures_cache` only (no football API calls),
 * matches them against every user's follows, writes one `notification_logs` row
 * per user and fixture, and pushes newly written rows to the user's browsers.
 */

export type KickoffTriggerType = "KICKOFF_10M" | "KICKOFF_30M" | "KICKOFF_60M";

export function kickoffTriggerType(minutes: NotifyMinutesBefore): KickoffTriggerType {
  return `KICKOFF_${minutes}M`;
}

export interface KickoffDispatchSummary {
  /** Unique upcoming fixtures with a valid kickoff time read from the cache. */
  fixturesChecked: number;
  notificationsCreated: number;
  pushesSent: number;
  expiredSubscriptionsRemoved: number;
}

export interface KickoffDispatchDeps {
  fixtureCache: FixtureCacheRepository;
  follows: FollowRepository;
  notifications: NotificationRepository;
  pushSubscriptions: PushSubscriptionRepository;
  /** `null` skips browser delivery; notifications are still written for the in-app center. */
  webPushConfig: WebPushConfig | null;
  /** Test double for `web-push`; production uses the library. */
  sendPush?: WebPushSender;
  /** Internal clock override for deterministic unit tests; never wired from HTTP requests. */
  nowMs?: number;
}

const MAX_LEAD_MINUTES = Math.max(...NOTIFY_MINUTES_OPTIONS);
const DAY_MS = 24 * 60 * 60_000;
/** Cached matches scanned to find a followed player's club when the fixture has no lineup yet. */
const PLAYER_TEAM_LOOKUP_MATCH_LIMIT = 200;
const PUSH_CONCURRENCY = 10;

const KST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const KST_TIME_FORMATTER = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/** Date-list cache keys are KST dates (API-Football is queried with `timezone=Asia/Seoul`). */
export function kstDateKey(ms: number): string {
  return KST_DATE_FORMATTER.format(new Date(ms));
}

export function kstDateKeysForDispatch(nowMs: number): string[] {
  return [kstDateKey(nowMs), kstDateKey(nowMs + DAY_MS)];
}

function leadLabel(minutes: NotifyMinutesBefore): string {
  return minutes === 60 ? "1시간" : `${minutes}분`;
}

interface UpcomingFixture {
  match: Match;
  kickoffMs: number;
}

async function loadUpcomingFixtures(
  repo: FixtureCacheRepository,
  nowMs: number
): Promise<{ fixtures: UpcomingFixture[]; cachedMatches: Match[] }> {
  const seen = new Set<string>();
  const fixtures: UpcomingFixture[] = [];
  const cachedMatches: Match[] = [];
  for (const date of kstDateKeysForDispatch(nowMs)) {
    const record =
      (await repo.getMatchesByDate(date, nowMs)) ??
      (await repo.getStaleMatchesByDate(date));
    for (const match of record?.matches ?? []) {
      if (!match?.id || seen.has(match.id)) continue;
      seen.add(match.id);
      cachedMatches.push(match);
      if (match.status !== "UPCOMING" || !match.utcDate) continue;
      const kickoffMs = Date.parse(match.utcDate);
      if (!Number.isFinite(kickoffMs)) continue;
      fixtures.push({ match, kickoffMs });
    }
  }
  return { fixtures, cachedMatches };
}

interface PlayerTeamLookup {
  id: string;
  name: string;
  englishName: string;
  teamName: string;
  matchId: string;
}

/**
 * Player id -> club, taken from lineups and benches of cached matches (newest
 * first). Ids are indexed both raw and as `af-p-<id>`, matching store player ids.
 */
function buildPlayerTeamLookup(matches: readonly Match[]): PlayerTeamLookup[] {
  const byId = new Map<string, PlayerTeamLookup>();
  for (const match of matches) {
    for (const team of [match.homeTeam, match.awayTeam]) {
      if (!team?.name) continue;
      for (const entry of [...(team.lineup ?? []), ...(team.bench ?? [])]) {
        if (entry.id === undefined || entry.id === null) continue;
        const rawId = String(entry.id).trim();
        if (!rawId) continue;
        for (const id of [rawId, `af-p-${rawId}`]) {
          if (byId.has(id)) continue;
          byId.set(id, {
            id,
            name: entry.name,
            englishName: entry.name,
            teamName: team.name,
            matchId: match.id,
          });
        }
      }
    }
  }
  return [...byId.values()];
}

function groupFollowsByUser(
  follows: readonly DispatchFollowRecord[]
): Map<string, DispatchFollowRecord[]> {
  const byUser = new Map<string, DispatchFollowRecord[]>();
  for (const follow of follows) {
    const list = byUser.get(follow.userId);
    if (list) list.push(follow);
    else byUser.set(follow.userId, [follow]);
  }
  return byUser;
}

function buildReminderText(
  match: Match,
  minutes: NotifyMinutesBefore,
  kickoffMs: number,
  matchedFollows: readonly DispatchFollowRecord[]
): { title: string; body: string } {
  const title = `킥오프 ${leadLabel(minutes)} 전 · ${match.homeTeam.name} vs ${match.awayTeam.name}`;
  const names = [...new Set(matchedFollows.map((f) => f.targetName))];
  const followText =
    names.length > 2
      ? `${names.slice(0, 2).join(", ")} 외 ${names.length - 2}`
      : names.join(", ");
  const kickoffText = KST_TIME_FORMATTER.format(new Date(kickoffMs));
  return {
    title,
    body: `${match.leagueName} · ${kickoffText} 킥오프 · 팔로우: ${followText}`,
  };
}

interface PendingPush {
  userId: string;
  payload: WebPushPayload;
  ttlSeconds: number;
}

async function deliverPushes(
  pending: readonly PendingPush[],
  deps: KickoffDispatchDeps,
  config: WebPushConfig
): Promise<{ pushesSent: number; expiredSubscriptionsRemoved: number }> {
  const userIds = [...new Set(pending.map((p) => p.userId))];
  const subscriptions = await deps.pushSubscriptions.listByUserIds(userIds);
  const byUser = new Map<string, PushSubscriptionRecord[]>();
  for (const sub of subscriptions) {
    const list = byUser.get(sub.userId);
    if (list) list.push(sub);
    else byUser.set(sub.userId, [sub]);
  }

  const jobs: Array<() => Promise<{ ok: boolean; expiredEndpoint: string | null }>> = [];
  for (const push of pending) {
    for (const sub of byUser.get(push.userId) ?? []) {
      jobs.push(async () => {
        const result = await sendWebPushNotification(sub, push.payload, {
          config,
          sender: deps.sendPush,
          ttlSeconds: push.ttlSeconds,
        });
        return {
          ok: result.ok,
          expiredEndpoint: !result.ok && result.expired ? sub.endpoint : null,
        };
      });
    }
  }

  let pushesSent = 0;
  const expired = new Set<string>();
  for (let i = 0; i < jobs.length; i += PUSH_CONCURRENCY) {
    const results = await Promise.all(
      jobs.slice(i, i + PUSH_CONCURRENCY).map((job) => job())
    );
    for (const result of results) {
      if (result.ok) pushesSent += 1;
      if (result.expiredEndpoint) expired.add(result.expiredEndpoint);
    }
  }

  const expiredSubscriptionsRemoved =
    expired.size > 0 ? await deps.pushSubscriptions.deleteByEndpoints([...expired]) : 0;
  return { pushesSent, expiredSubscriptionsRemoved };
}

/**
 * One reminder per user and fixture: when several follows match, the longest
 * lead time among them decides when it fires (`0 < kickoff - now <= lead`).
 * The `(user, fixture, trigger)` unique index makes repeated runs idempotent.
 */
export async function runKickoffNotificationDispatch(
  deps: KickoffDispatchDeps
): Promise<KickoffDispatchSummary> {
  const nowMs = deps.nowMs ?? Date.now();
  const summary: KickoffDispatchSummary = {
    fixturesChecked: 0,
    notificationsCreated: 0,
    pushesSent: 0,
    expiredSubscriptionsRemoved: 0,
  };

  const { fixtures, cachedMatches } = await loadUpcomingFixtures(deps.fixtureCache, nowMs);
  summary.fixturesChecked = fixtures.length;
  const dueFixtures = fixtures.filter((f) => {
    const untilKickoffMs = f.kickoffMs - nowMs;
    return untilKickoffMs > 0 && untilKickoffMs <= MAX_LEAD_MINUTES * 60_000;
  });
  if (dueFixtures.length === 0) return summary;

  const allFollows = await deps.follows.listAllForDispatch();
  if (allFollows.length === 0) return summary;

  let players: PlayerTeamLookup[] = [];
  if (allFollows.some((f) => f.targetType === "PLAYER")) {
    const recent = (await deps.fixtureCache.listRecentCachedMatches?.(
      PLAYER_TEAM_LOOKUP_MATCH_LIMIT
    )) ?? [];
    players = buildPlayerTeamLookup([...cachedMatches, ...recent]);
  }

  const pending: PendingPush[] = [];
  for (const [userId, userFollows] of groupFollowsByUser(allFollows)) {
    for (const { match, kickoffMs } of dueFixtures) {
      const matched = userFollows.filter((follow) =>
        doesMatchMatchFollows(match, [follow], players)
      );
      if (matched.length === 0) continue;
      const lead = matched.reduce<NotifyMinutesBefore>(
        (max, f) => (f.notifyMinutesBefore > max ? f.notifyMinutesBefore : max),
        matched[0].notifyMinutesBefore
      );
      if (kickoffMs - nowMs > lead * 60_000) continue;

      const text = buildReminderText(match, lead, kickoffMs, matched);
      const result = await deps.notifications.createIfNotExists({
        userId,
        fixtureId: match.id,
        triggerType: kickoffTriggerType(lead),
        title: text.title,
        body: text.body,
        targetUrl: "/",
        sentAtMs: nowMs,
      });
      if (!result.created) continue;
      summary.notificationsCreated += 1;
      pending.push({
        userId,
        payload: {
          title: text.title,
          body: text.body,
          url: "/",
          tag: `kickoff-${match.id}`,
        },
        // A reminder delivered after kickoff is useless.
        ttlSeconds: Math.max(60, Math.ceil((kickoffMs - nowMs) / 1000)),
      });
    }
  }

  if (pending.length > 0 && deps.webPushConfig) {
    const delivered = await deliverPushes(pending, deps, deps.webPushConfig);
    summary.pushesSent = delivered.pushesSent;
    summary.expiredSubscriptionsRemoved = delivered.expiredSubscriptionsRemoved;
  }
  return summary;
}
