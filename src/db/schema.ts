import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type {
  ActiveMatchContext,
  DetailedPosition,
  FixtureRates,
  Match,
  Position,
  TradeType,
} from "../types/index.ts";
import type { FollowTargetType } from "../lib/follow.ts";
import type {
  LineupStart,
  RadarAxisResult,
  RadarPositionGroup,
  RadarProfileKey,
  RadarRawStats,
  SeasonFixtureRecord,
  RadarStatus,
} from "../lib/radarPercentile.ts";

export type FixtureCacheKind = "DATE_LIST" | "FIXTURE_DETAIL";
export type FixtureCacheStatus = "PRE" | "LIVE" | "FT";

/**
 * 1. API-Football persistent cache (`fixtures_cache`)
 * - Stores both date-level fixture lists (`cache_key = "date:YYYY-MM-DD"`)
 *   and single-fixture details (`cache_key = "fixture:<id>"`).
 * - Finished (`FT`) matches set `expires_at = NULL` for permanent retention
 *   so daily 100-call Free Plan quota is never re-spent on completed fixtures.
 */
export const fixturesCache = pgTable(
  "fixtures_cache",
  {
    cacheKey: text("cache_key").primaryKey(),
    kind: text("kind").$type<FixtureCacheKind>().notNull(),
    matchDate: text("match_date"),
    fixtureId: integer("fixture_id"),
    status: text("status").$type<FixtureCacheStatus>().notNull(),
    payload: jsonb("payload").$type<Match[] | Match>().notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (table) => [
    index("fixtures_cache_kind_date_idx").on(table.kind, table.matchDate),
    index("fixtures_cache_fixture_id_idx").on(table.fixtureId),
    index("fixtures_cache_status_expires_idx").on(table.status, table.expiresAt),
  ]
).enableRLS();

/** 2. User accounts (`users`); balances live in `wallets`. */
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  nickname: text("nickname").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
}).enableRLS();

/**
 * 3. Leagues (`leagues`). Lifecycle status is derived from `starts_at`, `join_deadline`,
 * and `ends_at`; there is no stored status column (docs/superpowers/specs/2026-12-17-league-wallets-design.md).
 */
export type LeagueVisibility = "public" | "private";

export const leagues = pgTable("leagues", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => users.id),
  /** 6-character invite code shared in league links. */
  inviteCode: text("invite_code").notNull().unique(),
  visibility: text("visibility").$type<LeagueVisibility>().notNull(),
  /** Football competition ids a league trades in; empty means every competition. */
  competitionScope: jsonb("competition_scope")
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'::jsonb`),
  startingBalance: bigint("starting_balance", { mode: "number" })
    .notNull()
    .default(100_000),
  maxMembers: integer("max_members").notNull().default(50),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  joinDeadline: timestamp("join_deadline", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
  /** Null until final ranks are stored; set once the league is read-only. */
  finalizedAt: timestamp("finalized_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
}).enableRLS();

/**
 * 4. Cash wallets (`wallets`). Every user has exactly one `default` wallet (partial
 * unique index) plus at most one `league` wallet per league. Holdings and ledger
 * entries belong to a wallet, so balances never mix across leagues.
 */
export type WalletType = "default" | "league";

export const wallets = pgTable(
  "wallets",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").$type<WalletType>().notNull(),
    /** Null for the default wallet. */
    leagueId: text("league_id").references(() => leagues.id, {
      onDelete: "cascade",
    }),
    cashBalance: bigint("cash_balance", { mode: "number" })
      .notNull()
      .default(100_000),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("wallets_user_default_uidx")
      .on(table.userId)
      .where(sql`${table.type} = 'default'`),
    uniqueIndex("wallets_user_league_uidx").on(table.userId, table.leagueId),
    index("wallets_user_idx").on(table.userId),
  ]
).enableRLS();

/** 5. League membership (`league_members`); final columns stay null until finalization. */
export const leagueMembers = pgTable(
  "league_members",
  {
    id: serial("id").primaryKey(),
    leagueId: text("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id, { onDelete: "cascade" }),
    joinedAt: timestamp("joined_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    kickedAt: timestamp("kicked_at", { withTimezone: true }),
    /** First filled order in this league; members without one are not ranked. */
    firstFillAt: timestamp("first_fill_at", { withTimezone: true }),
    finalRank: integer("final_rank"),
    finalTotalValue: bigint("final_total_value", { mode: "number" }),
    finalReturnPct: doublePrecision("final_return_pct"),
  },
  (table) => [
    uniqueIndex("league_members_league_user_uidx").on(
      table.leagueId,
      table.userId
    ),
    index("league_members_user_idx").on(table.userId),
    index("league_members_wallet_idx").on(table.walletId),
  ]
).enableRLS();

/** 6. Top-3 league finish badges (`user_badges`); one per user and league. */
export const userBadges = pgTable(
  "user_badges",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    leagueId: text("league_id")
      .notNull()
      .references(() => leagues.id, { onDelete: "cascade" }),
    rank: integer("rank").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("user_badges_user_league_uidx").on(table.userId, table.leagueId),
  ]
).enableRLS();

/**
 * 7. Current portfolio positions (`holdings`)
 * - One position row per `(wallet_id, player_id)`; `user_id` is kept for auditing
 *   and owner lookups.
 */
export const holdings = pgTable(
  "holdings",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id, { onDelete: "cascade" }),
    playerId: text("player_id").notNull(),
    quantity: integer("quantity").notNull().default(0),
    avgPrice: bigint("avg_price", { mode: "number" }).notNull().default(0),
    matchContext: jsonb("match_context").$type<ActiveMatchContext | null>(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("holdings_wallet_player_uidx").on(
      table.walletId,
      table.playerId
    ),
    index("holdings_user_idx").on(table.userId),
    index("holdings_wallet_idx").on(table.walletId),
  ]
).enableRLS();

/**
 * 8. Append-only trade ledger (`ledger_entries`)
 * - Immutable audit record of every BUY/SELL execution, scoped to one wallet.
 * - Idempotency keys stay unique per user (not per wallet), so a replayed key
 *   aimed at a different wallet is detected and rejected.
 */
export const ledgerEntries = pgTable(
  "ledger_entries",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id, { onDelete: "cascade" }),
    playerId: text("player_id").notNull(),
    side: text("side").$type<TradeType>().notNull(),
    quantity: integer("quantity").notNull(),
    unitPrice: bigint("unit_price", { mode: "number" }).notNull(),
    totalAmount: bigint("total_amount", { mode: "number" }).notNull(),
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("ledger_entries_user_idempotency_uidx").on(
      table.userId,
      table.idempotencyKey
    ),
    index("ledger_entries_user_created_idx").on(table.userId, table.createdAt),
    index("ledger_entries_wallet_created_idx").on(
      table.walletId,
      table.createdAt
    ),
    index("ledger_entries_player_idx").on(table.playerId),
  ]
).enableRLS();

/**
 * 9. Published 11-player squad community posts (`squad_posts`)
 * - Immutable after publish (delete-only at application layer).
 */
export const squadPosts = pgTable(
  "squad_posts",
  {
    id: text("id").primaryKey(),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    authorName: text("author_name").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    formation: text("formation").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("squad_posts_author_created_idx").on(table.authorId, table.createdAt),
  ]
).enableRLS();

/**
 * 10. Per-slot player snapshots for published squads (`squad_slots`)
 * - Stores `snapshot_quantity` at publish time to evaluate '일부 매도' / '전량 매도' badges.
 * - Unique constraints on `(post_id, slot_index)` and `(post_id, player_id)` prevent duplicate players.
 */
export const squadSlots = pgTable(
  "squad_slots",
  {
    id: serial("id").primaryKey(),
    postId: text("post_id")
      .notNull()
      .references(() => squadPosts.id, { onDelete: "cascade" }),
    slotIndex: integer("slot_index").notNull(),
    slotLabel: text("slot_label").notNull(),
    playerId: text("player_id").notNull(),
    playerName: text("player_name").notNull(),
    teamName: text("team_name").notNull(),
    teamShort: text("team_short").notNull(),
    teamColor: text("team_color").notNull(),
    position: text("position").$type<Position>().notNull(),
    backNumber: integer("back_number").notNull().default(0),
    snapshotQuantity: integer("snapshot_quantity").notNull(),
    snapshotPrice: bigint("snapshot_price", { mode: "number" }).notNull(),
    avgBuyPrice: bigint("avg_buy_price", { mode: "number" })
      .notNull()
      .default(0),
  },
  (table) => [
    uniqueIndex("squad_slots_post_slot_uidx").on(table.postId, table.slotIndex),
    uniqueIndex("squad_slots_post_player_uidx").on(table.postId, table.playerId),
    index("squad_slots_post_idx").on(table.postId),
  ]
).enableRLS();

/**
 * 11. Community comments on published squads (`squad_comments`)
 */
export const squadComments = pgTable(
  "squad_comments",
  {
    id: text("id").primaryKey(),
    postId: text("post_id")
      .notNull()
      .references(() => squadPosts.id, { onDelete: "cascade" }),
    authorId: text("author_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    authorName: text("author_name").notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index("squad_comments_post_created_idx").on(table.postId, table.createdAt),
  ]
).enableRLS();

/**
 * 12. Base price of each live-API player (`player_listings`)
 * - Written once when a fixture first lists the player (`INSERT ... ON CONFLICT DO NOTHING`);
 *   transfers, national-team matches, and birthdays never change it.
 * - `is_provisional` rows (seen only in national-team matches) are recomputed and finalized
 *   by the first club fixture; the first filled order also sets it to `false` for good.
 * - Rules: `src/lib/playerListing.ts`.
 */
export const playerListings = pgTable("player_listings", {
  playerId: text("player_id").primaryKey(),
  basePrice: bigint("base_price", { mode: "number" }).notNull(),
  listedLeagueId: text("listed_league_id"),
  listedAge: integer("listed_age"),
  isProvisional: boolean("is_provisional").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
}).enableRLS();

/**
 * API-Football `/players/profiles` facts per live-API player (rules: `src/lib/playerProfile.ts`).
 * Age is derived from `birth_date` at read time and never stored. `not_found` rows are
 * negative-cache entries with a shorter `expires_at`.
 */
export const playerProfiles = pgTable(
  "player_profiles",
  {
    playerId: text("player_id").primaryKey(),
    externalPlayerId: integer("external_player_id").notNull(),
    heightCm: integer("height_cm"),
    /** `YYYY-MM-DD` as returned by the provider. */
    birthDate: text("birth_date"),
    /** Provider's English country name; localized when rendered. */
    nationality: text("nationality"),
    notFound: boolean("not_found").notNull().default(false),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [index("player_profiles_fetched_at_idx").on(table.fetchedAt)]
).enableRLS();

/**
 * League, team, and player follows (`user_follows`); rules in `src/lib/follow.ts`.
 * `target_id` holds the normalized id (canonical league id, name-based team key, or
 * store player id), so one follow exists per `(user_id, target_type, target_id)`.
 */
export const userFollows = pgTable(
  "user_follows",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    targetType: text("target_type").$type<FollowTargetType>().notNull(),
    targetId: text("target_id").notNull(),
    targetName: text("target_name").notNull(),
    /** Reminder lead time in minutes: 10, 30, or 60. */
    notifyMinutesBefore: integer("notify_minutes_before").notNull().default(30),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("user_follows_user_target_uidx").on(
      table.userId,
      table.targetType,
      table.targetId
    ),
    index("user_follows_target_idx").on(table.targetType, table.targetId),
  ]
).enableRLS();

/**
 * In-app notification inbox (`notification_logs`). The unique index on
 * `(user_id, fixture_id, trigger_type)` makes each reminder fire at most once per
 * user and fixture even when several follows match it.
 */
export const notificationLogs = pgTable(
  "notification_logs",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    fixtureId: text("fixture_id").notNull(),
    triggerType: text("trigger_type").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    targetUrl: text("target_url").notNull().default("/"),
    readAt: timestamp("read_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("notification_logs_user_fixture_trigger_uidx").on(
      table.userId,
      table.fixtureId,
      table.triggerType
    ),
    index("notification_logs_user_sent_idx").on(table.userId, table.sentAt),
  ]
).enableRLS();

/**
 * Browser Web Push subscriptions (`push_subscriptions`). A push endpoint
 * identifies one browser profile, so `endpoint` is unique: when another account
 * signs in on a shared device and subscribes, the row is re-assigned to that
 * account instead of leaving the previous owner's reminders on the device.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: serial("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("push_subscriptions_endpoint_uidx").on(table.endpoint),
    index("push_subscriptions_user_idx").on(table.userId),
  ]
).enableRLS();

/**
 * Season totals and radar percentiles per player, league, and season
 * (`player_season_stats`); rules in `docs/RADAR_PERCENTILE_RULES.md`. Each refresh
 * replaces every row of one league and season in a single transaction.
 */
export const playerSeasonStats = pgTable(
  "player_season_stats",
  {
    /** Store player id (`af-p-<external_player_id>`). */
    playerId: text("player_id").notNull(),
    apiLeagueId: integer("api_league_id").notNull(),
    /** API-Football season (start year). */
    season: integer("season").notNull(),
    externalPlayerId: integer("external_player_id").notNull(),
    canonicalLeagueId: text("canonical_league_id").notNull(),
    leagueName: text("league_name").notNull(),
    /** `2026/27`, or `2026` for calendar-year leagues. */
    seasonLabel: text("season_label").notNull(),
    playerName: text("player_name").notNull(),
    teamName: text("team_name").notNull(),
    apiPosition: text("api_position").$type<RadarPositionGroup>(),
    /** Null when lineups do not show one dominant starting position. */
    detailedPosition: text("detailed_position").$type<DetailedPosition>(),
    profileKey: text("profile_key").$type<RadarProfileKey>(),
    appearances: integer("appearances").notNull(),
    minutes: integer("minutes").notNull(),
    goals: integer("goals").notNull(),
    assists: integer("assists").notNull(),
    /** Minutes-weighted average, rounded to two decimals. */
    rating: doublePrecision("rating"),
    radarStatus: text("radar_status").$type<RadarStatus>().notNull(),
    /** Pool columns and `radar_axes_json` are null when the player has no radar. */
    poolLabel: text("pool_label"),
    poolSize: integer("pool_size"),
    rawStatsJson: jsonb("raw_stats_json").$type<RadarRawStats>().notNull(),
    radarAxesJson: jsonb("radar_axes_json").$type<RadarAxisResult[]>(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({
      name: "player_season_stats_pkey",
      columns: [table.playerId, table.apiLeagueId, table.season],
    }),
    index("player_season_stats_player_idx").on(table.playerId),
    index("player_season_stats_league_season_idx").on(
      table.apiLeagueId,
      table.season
    ),
  ]
).enableRLS();

/** Last completed season-statistics refresh per league (`league_radar_runs`). */
export const leagueRadarRuns = pgTable("league_radar_runs", {
  apiLeagueId: integer("api_league_id").primaryKey(),
  canonicalLeagueId: text("canonical_league_id").notNull(),
  leagueName: text("league_name").notNull(),
  season: integer("season").notNull(),
  seasonLabel: text("season_label").notNull(),
  playerCount: integer("player_count").notNull(),
  /** Players with at least `RADAR_MIN_MINUTES`. */
  qualifiedCount: integer("qualified_count").notNull(),
  pagesFetched: integer("pages_fetched").notNull(),
  /** Finished fixtures whose lineups fed the detailed positions. */
  lineupFixturesCount: integer("lineup_fixtures_count").notNull(),
  /** The app neither reads nor writes it; declared so that a schema push keeps the column. */
  lastAttemptedAt: timestamp("last_attempted_at", { withTimezone: true }),
  /** Null for a league that was never refreshed completely. */
  lastRefreshedAt: timestamp("last_refreshed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
}).enableRLS();

/**
 * Starting positions and records of finished league fixtures (`season_fixture_lineups`). A
 * fixture is requested again until it has both.
 */
export const seasonFixtureLineups = pgTable(
  "season_fixture_lineups",
  {
    fixtureId: integer("fixture_id").primaryKey(),
    apiLeagueId: integer("api_league_id").notNull(),
    season: integer("season").notNull(),
    startsJson: jsonb("starts_json").$type<LineupStart[]>().notNull(),
    recordJson: jsonb("record_json").$type<SeasonFixtureRecord>(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("season_fixture_lineups_league_season_idx").on(
      table.apiLeagueId,
      table.season
    ),
  ]
).enableRLS();

/**
 * Pricing inputs per fixture and pricing version (`fixture_pricing_inputs`), inserted once
 * and never changed.
 */
export const fixturePricingInputs = pgTable(
  "fixture_pricing_inputs",
  {
    fixtureId: integer("fixture_id").notNull(),
    pricingVersion: text("pricing_version").notNull(),
    apiLeagueId: integer("api_league_id").notNull(),
    season: integer("season").notNull(),
    homeMatches: integer("home_matches").notNull(),
    awayMatches: integer("away_matches").notNull(),
    ratesJson: jsonb("rates_json").$type<FixtureRates>().notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "fixture_pricing_inputs_pkey",
      columns: [table.fixtureId, table.pricingVersion],
    }),
  ]
).enableRLS();

/** Calls left for the day at a data provider, as reported with its last answer. */
export const apiProviderQuotas = pgTable("api_provider_quotas", {
  provider: text("provider").primaryKey(),
  remaining: integer("remaining").notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
}).enableRLS();

export type FixtureCacheRow = typeof fixturesCache.$inferSelect;
export type NewFixtureCacheRow = typeof fixturesCache.$inferInsert;
export type DbUser = typeof users.$inferSelect;
export type DbLeague = typeof leagues.$inferSelect;
export type DbWallet = typeof wallets.$inferSelect;
export type DbLeagueMember = typeof leagueMembers.$inferSelect;
export type DbUserBadge = typeof userBadges.$inferSelect;
export type DbHolding = typeof holdings.$inferSelect;
export type DbLedgerEntry = typeof ledgerEntries.$inferSelect;
export type DbSquadPost = typeof squadPosts.$inferSelect;
export type DbSquadSlot = typeof squadSlots.$inferSelect;
export type DbSquadComment = typeof squadComments.$inferSelect;
export type DbPlayerListing = typeof playerListings.$inferSelect;
export type DbPlayerProfile = typeof playerProfiles.$inferSelect;
export type DbUserFollow = typeof userFollows.$inferSelect;
export type DbNotificationLog = typeof notificationLogs.$inferSelect;
export type DbPushSubscription = typeof pushSubscriptions.$inferSelect;
export type DbPlayerSeasonStats = typeof playerSeasonStats.$inferSelect;
