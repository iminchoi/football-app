import type {
  ActiveMatchContext,
  BottomTab,
  ChartEventType,
  Holding,
  Match,
  PersistedPlayerPrice,
  Player,
  PointTransaction,
  SquadFeedComment,
  SquadFeedPost,
  StoredUserAccount,
  UserRole,
  UserSession,
  WalletPortfolioState,
} from "../../types/index.ts";
import type { SquadValidationErrorCode } from "../../lib/squadFeed.ts";
import type {
  FollowRecord,
  FollowTargetType,
  NotificationItem,
  NotifyMinutesBefore,
} from "../../lib/follow.ts";
import type { LeagueSummary } from "../../lib/leagues.ts";

export interface AuthActionResult {
  success: boolean;
  message: string;
  role?: UserRole;
}

export interface ForceGoalResult {
  player: Player;
  prevPrice: number;
  nextPrice: number;
  ratePct: number;
  capped: boolean;
}

export interface TradeExecutionResult {
  success: boolean;
  message: string;
  executedPrice?: number;
}

export interface SquadActionResult {
  success: boolean;
  message: string;
  code?: SquadValidationErrorCode;
  feed?: SquadFeedPost;
  comment?: SquadFeedComment;
}

export interface SquadFeedPublishInput {
  title: string;
  description?: string;
  formation?: string;
  playerIds?: string[];
  slotAssignments?: Record<number, string>;
}

export interface AuthSlice {
  user: UserSession | null;
  accounts: Record<string, StoredUserAccount>;
  login: (id: string, password: string) => AuthActionResult;
  signup: (id: string, password: string, name?: string) => AuthActionResult;
  /**
   * Reload the server session into the store. `force` skips joining an
   * in-flight sync (e.g. right after `USER_UPDATED`) so a request started
   * before the change cannot leave stale profile fields behind.
   */
  syncAuthSessionFromServer: (options?: {
    force?: boolean;
  }) => Promise<UserSession | null>;
  signOutAll: () => Promise<void>;
}

/** Outcome of one `/api/matches?date=<today>` request, shared by every concurrent `fetchTodayMatches` caller. */
export interface TodayMatchesFetchResult {
  /**
   * `source` from the response; `UNKNOWN` when it is missing, `CLIENT_FALLBACK` when the request
   * failed, `LAST_KNOWN` when it brought no real matches and the ones already shown stay.
   */
  source: string;
  /** User-facing `message` from the response, if any. */
  message: string | null;
  /** Today's matches as resolved from the response, before store clock syncing. */
  matches: Match[];
}

/** Today's list loaded on the server (`loadMatchesForDate`) and passed to the client. */
export interface TodayMatchesSeed {
  /** KST date the server loaded, `YYYY-MM-DD`. */
  date: string;
  source: string;
  message?: string;
  matches: Match[];
  /** The list is an expired cache entry being refreshed on the server; request a fresh one after mount. */
  revalidating?: boolean;
}

export interface MarketSlice {
  matches: Match[];
  todayMatches: Match[];
  /** Source and message of the last answer about today's matches; null before the first one. */
  todayFeed: Pick<TodayMatchesFetchResult, "source" | "message"> | null;
  isLoadingTodayMatches: boolean;
  hasFetchedTodayMatches: boolean;
  players: Player[];
  playerPrices: Record<string, PersistedPlayerPrice>;
  activeTab: BottomTab;
  expandedMatchIds: string[];
  activeMatchContext: ActiveMatchContext | null;
  setActiveTab: (tab: BottomTab) => void;
  toggleExpandMatch: (matchId: string) => void;
  ensurePlayerInStore: (player: Player) => string;
  selectPlayer: (
    player: Player,
    matchContext?: ActiveMatchContext | null
  ) => string;
  syncPlayersFromMatches: (matches: Match[]) => void;
  /**
   * Apply a server-loaded today list without a request. Returns false (and changes
   * nothing) when `seed.date` is not today in Korea.
   */
  seedTodayMatches: (seed: TodayMatchesSeed) => boolean;
  /**
   * Request today's list; concurrent calls share one request. With `reuseWithinMs`,
   * a result committed (fetched or seeded) within that many ms is returned instead.
   */
  fetchTodayMatches: (options?: {
    reuseWithinMs?: number;
  }) => Promise<TodayMatchesFetchResult>;
  /**
   * Request today's list if the tab is visible, a match can change, and the last request or
   * server list is `LIVE_MATCH_POLL_MS` old. Cheap enough to be called every second.
   */
  pollTodayMatches: (isVisible: boolean) => void;
  /** The today result `fetchTodayMatches` would reuse within `reuseWithinMs`, or null. */
  peekTodayMatches: (reuseWithinMs: number) => TodayMatchesFetchResult | null;
  tickMarket: () => void;
  triggerForceGoalEvent: (targetPlayerId?: string) => ForceGoalResult | null;
  triggerMatchEvent: (
    targetPlayerId?: string,
    eventType?: ChartEventType
  ) => ForceGoalResult | null;
}

export interface PortfolioSlice {
  /** Cash, positions, PnL, and trades of the active wallet (the default wallet unless `activeWalletId` names another). */
  cash: number;
  realizedPnL: number;
  holdings: Record<string, Holding>;
  transactions: PointTransaction[];
  /** Wallet that orders target and the top-level fields mirror; `null` means the default wallet. */
  activeWalletId: string | null;
  /** Server id of the signed-in user's default wallet, once known. */
  defaultWalletId: string | null;
  /** Last known state of each wallet, keyed by wallet id. */
  walletsById: Record<string, WalletPortfolioState>;
  /** Signed-in user's active joined leagues (fetched from server, never persisted). */
  myLeagues: LeagueSummary[];
  isLoadingMyLeagues: boolean;
  watchlist: string[];
  toggleWatchlist: (playerId: string) => void;
  /** Switch the active wallet (`null` = default); the current wallet is cached first and the target restored or fetched. */
  setActiveWalletId: (walletId: string | null) => void;
  /** Safely switch to a wallet even before `defaultWalletId` is hydrated (hydrates default first when needed). */
  activateWallet: (walletId: string | null) => Promise<void>;
  hydrateMyLeaguesFromServer: () => Promise<void>;
  buyPlayer: (playerId: string, quantity: number) => TradeExecutionResult;
  sellPlayer: (playerId: string, quantity: number) => TradeExecutionResult;
  hydratePortfolioFromServer: (
    userOverride?: {
      id: string;
      name?: string;
    },
    /** `walletId` absent means the active wallet. */
    options?: { walletId?: string }
  ) => Promise<void>;
  submitOrder: (
    side: "BUY" | "SELL",
    playerId: string,
    quantity: number
  ) => Promise<TradeExecutionResult>;
  addAdminCash: (amount?: number) => { added: number; nextCash: number };
}

export interface SquadSlice {
  squadFeeds: SquadFeedPost[];
  publishSquadFeed: (input: SquadFeedPublishInput) => SquadActionResult;
  deleteSquadFeed: (feedId: string) => SquadActionResult;
  addSquadComment: (feedId: string, content: string) => SquadActionResult;
  deleteSquadComment: (feedId: string, commentId: string) => SquadActionResult;
  hydrateSquadFeedsFromServer: () => Promise<void>;
  submitSquadFeedPost: (
    input: SquadFeedPublishInput
  ) => Promise<SquadActionResult>;
  removeSquadFeedPost: (feedId: string) => Promise<SquadActionResult>;
  submitSquadComment: (
    feedId: string,
    content: string
  ) => Promise<SquadActionResult>;
  removeSquadComment: (
    feedId: string,
    commentId: string
  ) => Promise<SquadActionResult>;
}

export interface FollowToggleInput {
  targetType: FollowTargetType;
  /** Raw id; league ids are normalized (`epl` -> `pl-2021`) before storing. */
  targetId: string;
  targetName: string;
}

export interface FollowSlice {
  /** League, team, and player follows; `PLAYER` entries always mirror `watchlist`. */
  follows: FollowRecord[];
  /** Reminder lead time applied to new follows and set on all follows from the notification center. */
  defaultNotifyMinutes: NotifyMinutesBefore;
  /** Latest in-app notifications of the signed-in user (not persisted). */
  notifications: NotificationItem[];
  unreadNotificationCount: number;
  /** Follow or unfollow; returns true when the target is followed afterwards. */
  toggleFollow: (input: FollowToggleInput) => boolean;
  setDefaultNotifyMinutes: (minutes: NotifyMinutesBefore) => void;
  /** Merge this device's follows and watchlist into the signed-in account, then load the server list. */
  syncFollowsWithServer: () => Promise<void>;
  hydrateNotificationsFromServer: () => Promise<void>;
  markNotificationsRead: (ids: number[] | "ALL") => Promise<void>;
}

export type TradeStoreState = AuthSlice &
  MarketSlice &
  PortfolioSlice &
  SquadSlice &
  FollowSlice & {
    resetAll: () => void;
  };
