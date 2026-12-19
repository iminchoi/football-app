import type { StateCreator } from "zustand";
import type { Player } from "../../types/index.ts";
import {
  buildFollowToastMessage,
  DEFAULT_NOTIFY_MINUTES_BEFORE,
  followKey,
  hasFollow,
  isNotifyMinutesBefore,
  normalizeFollowTargetId,
  reconcileWatchlistAndFollows,
  sanitizeFollowRecords,
  sanitizeNotificationItems,
  type FollowRecord,
  type NotifyMinutesBefore,
} from "../../lib/follow.ts";
import { syncActiveUserToAccounts } from "./authHelpers.ts";
import type { AuthEpochRef } from "./authSlice.ts";
import { useToastStore } from "../useToastStore.ts";
import type { FollowSlice, TradeStoreState } from "./types.ts";

export interface FollowSliceDeps {
  /** Shared with the auth slice; bumped on every login, signup, and sign-out. */
  authEpochRef: AuthEpochRef;
}

const NOTIFICATION_FETCH_LIMIT = 30;
const JSON_HEADERS = { "Content-Type": "application/json" };

function canUseNetwork(): boolean {
  return typeof window !== "undefined" && typeof fetch === "function";
}

/** Name stored with a `PLAYER` follow; falls back to the id for players not in the store. */
export function resolvePlayerFollowName(
  players: readonly Pick<Player, "id" | "name">[],
  playerId: string
): string {
  return players.find((p) => p.id === playerId)?.name || playerId;
}

/** Follows and watchlist restored for an account, with the PLAYER/watchlist mirror repaired. */
export function reconcileForState(
  state: Pick<TradeStoreState, "players" | "defaultNotifyMinutes">,
  watchlist: readonly string[],
  follows: readonly FollowRecord[]
): { watchlist: string[]; follows: FollowRecord[] } {
  return reconcileWatchlistAndFollows({
    watchlist,
    follows,
    resolvePlayerName: (id) => resolvePlayerFollowName(state.players, id),
    notifyMinutesBefore: state.defaultNotifyMinutes,
    nowIso: new Date().toISOString(),
  });
}

function sharedNotifyMinutes(follows: readonly FollowRecord[]): NotifyMinutesBefore | null {
  if (follows.length === 0) return null;
  const first = follows[0].notifyMinutesBefore;
  return follows.every((f) => f.notifyMinutesBefore === first) ? first : null;
}

export function createFollowSlice(
  deps: FollowSliceDeps
): StateCreator<TradeStoreState, [], [], FollowSlice> {
  const { authEpochRef } = deps;

  return (set, get) => {
    // Follow writes run one after another so a quick follow/unfollow reaches the server in order.
    let writeChain: Promise<void> = Promise.resolve();
    const enqueueWrite = (task: () => Promise<unknown>): Promise<void> => {
      writeChain = writeChain.then(task).then(
        () => undefined,
        () => undefined
      );
      return writeChain;
    };
    const isSameSession = (userId: string, epoch: number): boolean =>
      get().user?.id === userId && authEpochRef.current === epoch;

    return {
      follows: [],
      defaultNotifyMinutes: DEFAULT_NOTIFY_MINUTES_BEFORE,
      notifications: [],
      unreadNotificationCount: 0,

      toggleFollow: (input) => {
        const state = get();
        const targetId = normalizeFollowTargetId(input.targetType, input.targetId);
        if (!targetId) return false;
        const isPlayer = input.targetType === "PLAYER";
        const wasFollowing =
          hasFollow(state.follows, input.targetType, targetId) ||
          (isPlayer && state.watchlist.includes(targetId));

        let follows: FollowRecord[];
        let watchlist = state.watchlist;
        let created: FollowRecord | null = null;
        if (wasFollowing) {
          follows = state.follows.filter(
            (f) => !(f.targetType === input.targetType && f.targetId === targetId)
          );
          if (isPlayer) watchlist = watchlist.filter((id) => id !== targetId);
        } else {
          created = {
            targetType: input.targetType,
            targetId,
            targetName: input.targetName.trim() || targetId,
            notifyMinutesBefore: state.defaultNotifyMinutes,
            createdAt: new Date().toISOString(),
          };
          follows = [...state.follows, created];
          if (isPlayer && !watchlist.includes(targetId)) {
            watchlist = [...watchlist, targetId];
          }
        }
        const accounts = syncActiveUserToAccounts({ ...state, watchlist, follows });
        set({ follows, watchlist, accounts });

        const previous = state.follows.find(
          (f) => f.targetType === input.targetType && f.targetId === targetId
        );
        useToastStore.getState().showToast(
          buildFollowToastMessage({
            targetType: input.targetType,
            targetName: input.targetName.trim() || previous?.targetName || targetId,
            followed: !wasFollowing,
            notifyMinutesBefore: state.defaultNotifyMinutes,
          }),
          wasFollowing ? "neutral" : "success"
        );

        const user = state.user;
        if (user && canUseNetwork()) {
          const followed = created;
          void enqueueWrite(() =>
            followed
              ? fetch("/api/follows", {
                  method: "POST",
                  headers: JSON_HEADERS,
                  body: JSON.stringify({
                    userId: user.id,
                    nickname: user.name,
                    targetType: followed.targetType,
                    targetId: followed.targetId,
                    targetName: followed.targetName,
                    notifyMinutesBefore: followed.notifyMinutesBefore,
                  }),
                })
              : fetch(
                  `/api/follows?${new URLSearchParams({
                    userId: user.id,
                    targetType: input.targetType,
                    targetId,
                  })}`,
                  { method: "DELETE" }
                )
          );
        }
        return !wasFollowing;
      },

      setDefaultNotifyMinutes: (minutes) => {
        if (!isNotifyMinutesBefore(minutes)) return;
        const state = get();
        const follows = state.follows.map((f) => ({
          ...f,
          notifyMinutesBefore: minutes,
        }));
        const accounts = syncActiveUserToAccounts({ ...state, follows });
        set({ defaultNotifyMinutes: minutes, follows, accounts });

        const user = state.user;
        if (user && canUseNetwork()) {
          void enqueueWrite(() =>
            fetch("/api/follows", {
              method: "PATCH",
              headers: JSON_HEADERS,
              body: JSON.stringify({ userId: user.id, notifyMinutesBefore: minutes }),
            })
          );
        }
      },

      syncFollowsWithServer: async () => {
        const state = get();
        const user = state.user;
        if (!user || !canUseNetwork()) return;
        const userId = user.id;
        const epoch = authEpochRef.current;
        const snapshot = reconcileForState(state, state.watchlist, state.follows);
        const snapshotKeys = new Set(
          snapshot.follows.map((f) => followKey(f.targetType, f.targetId))
        );

        try {
          // Let queued follow/unfollow writes land before reading the merged list.
          await writeChain;
          if (!isSameSession(userId, epoch)) return;
          const res =
            snapshot.follows.length > 0
              ? await fetch("/api/follows", {
                  method: "POST",
                  headers: JSON_HEADERS,
                  body: JSON.stringify({
                    userId,
                    nickname: user.name,
                    follows: snapshot.follows.map((f) => ({
                      targetType: f.targetType,
                      targetId: f.targetId,
                      targetName: f.targetName,
                      notifyMinutesBefore: f.notifyMinutesBefore,
                    })),
                  }),
                })
              : await fetch(`/api/follows?${new URLSearchParams({ userId })}`, {
                  cache: "no-store",
                });
          if (!isSameSession(userId, epoch) || !res.ok) return;
          const data = (await res.json()) as {
            success?: boolean;
            follows?: unknown;
          };
          if (!isSameSession(userId, epoch)) return;
          if (!data.success || !Array.isArray(data.follows)) return;

          // Server list wins, except for follows toggled on this device while the request ran.
          const latest = get();
          const latestKeys = new Set(
            latest.follows.map((f) => followKey(f.targetType, f.targetId))
          );
          const addedMeanwhile = latest.follows.filter(
            (f) => !snapshotKeys.has(followKey(f.targetType, f.targetId))
          );
          const serverFollows = sanitizeFollowRecords(data.follows);
          const merged = [
            ...serverFollows.filter((f) => {
              const key = followKey(f.targetType, f.targetId);
              return !snapshotKeys.has(key) || latestKeys.has(key);
            }),
            ...addedMeanwhile.filter(
              (f) => !hasFollow(serverFollows, f.targetType, f.targetId)
            ),
          ];
          const next = reconcileForState(latest, latest.watchlist, merged);
          const sharedMinutes = sharedNotifyMinutes(serverFollows);
          set({
            follows: next.follows,
            watchlist: next.watchlist,
            accounts: syncActiveUserToAccounts({
              ...latest,
              follows: next.follows,
              watchlist: next.watchlist,
            }),
            ...(sharedMinutes ? { defaultNotifyMinutes: sharedMinutes } : {}),
          });
        } catch {
          // Keep local follows; the next login or reload merges them again.
          return;
        }
        void get().hydrateNotificationsFromServer();
      },

      hydrateNotificationsFromServer: async () => {
        const user = get().user;
        if (!user || !canUseNetwork()) return;
        const userId = user.id;
        const epoch = authEpochRef.current;
        try {
          const res = await fetch(
            `/api/notifications?${new URLSearchParams({
              userId,
              limit: String(NOTIFICATION_FETCH_LIMIT),
            })}`,
            { cache: "no-store" }
          );
          if (!isSameSession(userId, epoch) || !res.ok) return;
          const data = (await res.json()) as {
            success?: boolean;
            notifications?: unknown;
            unreadCount?: unknown;
          };
          if (!isSameSession(userId, epoch) || !data.success) return;
          const notifications = sanitizeNotificationItems(data.notifications);
          const unreadNotificationCount =
            typeof data.unreadCount === "number" &&
            Number.isInteger(data.unreadCount) &&
            data.unreadCount >= 0
              ? data.unreadCount
              : notifications.filter((n) => n.readAt === null).length;
          set({ notifications, unreadNotificationCount });
        } catch {
          // Keep the current list on network errors.
        }
      },

      markNotificationsRead: async (ids) => {
        const state = get();
        const user = state.user;
        if (!user) return;
        if (ids !== "ALL" && ids.length === 0) return;
        const idSet = ids === "ALL" ? null : new Set(ids);
        const readAt = new Date().toISOString();
        let newlyRead = 0;
        const notifications = state.notifications.map((n) => {
          if (n.readAt !== null || (idSet && !idSet.has(n.id))) return n;
          newlyRead += 1;
          return { ...n, readAt };
        });
        set({
          notifications,
          unreadNotificationCount:
            ids === "ALL"
              ? 0
              : Math.max(0, state.unreadNotificationCount - newlyRead),
        });

        if (!canUseNetwork()) return;
        const userId = user.id;
        const epoch = authEpochRef.current;
        try {
          const res = await fetch("/api/notifications", {
            method: "PATCH",
            headers: JSON_HEADERS,
            body: JSON.stringify(
              ids === "ALL" ? { userId, all: true } : { userId, ids }
            ),
          });
          if (!isSameSession(userId, epoch) || !res.ok) return;
          const data = (await res.json()) as {
            success?: boolean;
            unreadCount?: unknown;
          };
          if (!isSameSession(userId, epoch) || !data.success) return;
          if (
            typeof data.unreadCount === "number" &&
            Number.isInteger(data.unreadCount) &&
            data.unreadCount >= 0
          ) {
            set({ unreadNotificationCount: data.unreadCount });
          }
        } catch {
          // The optimistic read state stays; the next fetch reconciles the count.
        }
      },
    };
  };
}
