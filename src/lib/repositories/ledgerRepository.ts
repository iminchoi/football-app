import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, gte, isNull, sql } from "drizzle-orm";
import type {
  ActiveMatchContext,
  Holding,
  MatchStatus,
  TradeType,
} from "../../types/index.ts";
import { getDb, type PitchTradeDb } from "../../db/index.ts";
import {
  holdings,
  leagueMembers,
  leagues,
  ledgerEntries,
  playerListings,
  users,
  wallets,
  type DbWallet,
  type WalletType,
} from "../../db/schema.ts";
import { evaluateLeagueOrderGuard, type LeagueWalletSnapshot } from "../leagues.ts";
import { validateTradeOrder } from "../orderGate.ts";
import {
  findFileLeagueOrderContext,
  markFileLeagueFirstFillIfUnset,
  resolveLeagueFilePathForLedger,
} from "./fileLeagueStore.ts";
import {
  checkListingForFill,
  getGlobalMemoryPlayerListingRepository,
  mapDbPlayerListingRow,
  type MemoryPlayerListingRepository,
} from "./playerListingRepository.ts";

/** Initial virtual seed balance of a new default wallet (matches `INITIAL_CASH` and `wallets.cash_balance` default). */
export const INITIAL_SEED_CASH = 100_000;
const DEFAULT_ENTRIES_LIMIT = 40;
const LISTING_PRICE_CHANGED_MESSAGE =
  "선수 기준가가 방금 확정되어 바뀌었습니다. 시세를 새로고침 후 다시 시도해주세요.";
const WALLET_FORBIDDEN_MESSAGE = "본인 지갑으로만 거래하거나 조회할 수 있습니다.";
const WALLET_NOT_FOUND_MESSAGE = "지갑을 찾을 수 없습니다.";
const IDEMPOTENCY_WALLET_CONFLICT_MESSAGE =
  "이 주문 키는 다른 지갑의 주문에 이미 사용되었습니다.";
const CONCURRENT_ORDER_CONFLICT_MESSAGE =
  "동시에 처리된 주문과 충돌했습니다. 주문 내역을 확인한 뒤 다시 시도해주세요.";

/**
 * Email to store for an existing user, or `null` to keep the stored one.
 * Only an explicitly provided, non-empty address that differs triggers a sync,
 * so callers that omit `email` never overwrite it.
 */
function resolveEmailSyncTarget(
  storedEmail: string,
  requestedEmail: string | undefined
): string | null {
  const next = requestedEmail?.trim().toLowerCase();
  if (!next || next === storedEmail) return null;
  return next;
}

/**
 * PostgreSQL `unique_violation` (SQLSTATE 23505). Drizzle may wrap the driver
 * error, so the `cause` chain is checked as well.
 */
function isUniqueViolationError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (
      typeof current === "object" &&
      (current as { code?: unknown }).code === "23505"
    ) {
      return true;
    }
    current =
      typeof current === "object"
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return false;
}

export type { WalletType };

export interface LedgerUserProfile {
  id: string;
  email: string;
  nickname: string;
  /** Balance of the user's default wallet (never a league wallet). */
  cashBalance: number;
  /** Id of the user's default wallet. */
  defaultWalletId?: string;
  createdAt: string;
}

export interface LedgerTradeEntry {
  id: string;
  userId: string;
  /** Wallet whose cash and holdings this trade moved. */
  walletId: string;
  playerId: string;
  side: TradeType;
  quantity: number;
  unitPrice: number;
  totalAmount: number;
  idempotencyKey?: string;
  createdAt: string;
  playerName?: string;
  teamShort?: string;
  balanceAfter?: number;
  realizedPnL?: number;
}

export interface PortfolioSnapshot {
  user: LedgerUserProfile;
  /** Wallet that `cashBalance`, `holdings`, and `entries` belong to. */
  walletId: string;
  cashBalance: number;
  holdings: Record<string, Holding>;
  entries: LedgerTradeEntry[];
}

export interface EnsureUserInput {
  userId: string;
  nickname?: string;
  email?: string;
  /** Seed balance of the default wallet when it is created; ignored afterwards. */
  initialCash?: number;
}

export interface PortfolioQueryOptions {
  nickname?: string;
  email?: string;
  autoCreate?: boolean;
  limit?: number;
  /** Wallet to read; absent means the user's default wallet. */
  walletId?: string;
}

export interface ExecuteOrderInput {
  userId: string;
  /** Wallet to trade with; absent means the user's default wallet. */
  walletId?: string;
  nickname?: string;
  email?: string;
  idempotencyKey?: string;
  side: TradeType;
  playerId: string;
  playerName?: string;
  teamShort?: string;
  quantity: number;
  matchStatus: MatchStatus;
  basePrice: number;
  currentPrice: number;
  lastMajorEventAt?: number;
  matchContext?: ActiveMatchContext | null;
  /** Canonical competition id verified on the server (never copied from client input). */
  verifiedLeagueId?: string | null;
  nowMs?: number;
}

export interface FindIdempotentOrderInput {
  userId: string;
  /** Wallet the replayed order targets; absent means the user's default wallet. */
  walletId?: string;
  idempotencyKey: string;
  playerId: string;
  side: TradeType;
  quantity: number;
  playerName?: string;
}

export type WalletAccessErrorCode = "FORBIDDEN" | "NOT_FOUND";

export type OrderErrorCode =
  | "INVALID_INPUT"
  | "ORDER_GATE_REJECTED"
  | "INSUFFICIENT_FUNDS"
  | "INSUFFICIENT_HOLDINGS"
  | "CONFLICT"
  | WalletAccessErrorCode;

export interface ExecuteOrderResult {
  success: boolean;
  idempotentReplay?: boolean;
  code?: OrderErrorCode;
  message: string;
  executedPrice?: number;
  totalAmount?: number;
  realizedPnL?: number;
  entry?: LedgerTradeEntry;
  portfolio?: PortfolioSnapshot;
}

function walletAccessMessage(code: WalletAccessErrorCode): string {
  return code === "FORBIDDEN" ? WALLET_FORBIDDEN_MESSAGE : WALLET_NOT_FOUND_MESSAGE;
}

/**
 * Thrown by `getPortfolio` when an explicit `walletId` does not exist
 * (`NOT_FOUND`) or belongs to another user (`FORBIDDEN`). Callers that omit
 * `walletId` never see it.
 */
export class WalletAccessError extends Error {
  readonly code: WalletAccessErrorCode;

  constructor(code: WalletAccessErrorCode) {
    super(walletAccessMessage(code));
    this.name = "WalletAccessError";
    this.code = code;
  }
}

export interface LedgerRepository {
  readonly kind: "file" | "postgres";
  /** Create or load the user and their default wallet. */
  ensureUser(input: EnsureUserInput): Promise<LedgerUserProfile>;
  /** Throws `WalletAccessError` when `options.walletId` is missing or not owned by `userId`. */
  getPortfolio(
    userId: string,
    options?: PortfolioQueryOptions
  ): Promise<PortfolioSnapshot | null>;
  findOrderByIdempotencyKey?(
    input: FindIdempotentOrderInput
  ): Promise<ExecuteOrderResult | null>;
  executeOrder(input: ExecuteOrderInput): Promise<ExecuteOrderResult>;
  /** Changes the default wallet's balance only. */
  adjustCash(input: {
    userId: string;
    delta: number;
    nickname?: string;
    email?: string;
  }): Promise<LedgerUserProfile>;
  /** Clears the default wallet's holdings and ledger and reseeds its cash; league wallets are untouched. */
  resetUser(input: {
    userId: string;
    initialCash?: number;
    nickname?: string;
    email?: string;
  }): Promise<PortfolioSnapshot>;
}

function roundTen(value: number): number {
  return Math.round(value / 10) * 10;
}

export function normalizeLedgerUserId(rawUserId: string): string {
  return rawUserId.trim().toLowerCase();
}

function normalizeWalletId(rawWalletId: string | undefined): string | undefined {
  return rawWalletId?.trim() || undefined;
}

function defaultEmailForUser(normalizedUserId: string): string {
  const safeLocal =
    normalizedUserId.replace(/[^a-z0-9._+-]/g, "_") || "trader";
  return `${safeLocal}@pitchtrade.local`;
}

function generateLedgerEntryId(nowMs: number): string {
  const rand = crypto.randomBytes(4).toString("hex");
  return `le-${nowMs}-${rand}`;
}

function generateWalletId(): string {
  return `w-${crypto.randomUUID()}`;
}

class OrderRollbackError extends Error {
  readonly code: OrderErrorCode;
  readonly executedPrice?: number;

  constructor(code: OrderErrorCode, message: string, executedPrice?: number) {
    super(message);
    this.name = "OrderRollbackError";
    this.code = code;
    this.executedPrice = executedPrice;
  }
}

function walletAccessFailure(code: WalletAccessErrorCode): ExecuteOrderResult {
  return { success: false, code, message: walletAccessMessage(code) };
}

function idempotencyWalletConflict(): ExecuteOrderResult {
  return {
    success: false,
    code: "CONFLICT",
    message: IDEMPOTENCY_WALLET_CONFLICT_MESSAGE,
  };
}

function validateRawOrderInput(
  input: ExecuteOrderInput
): { code: OrderErrorCode; message: string } | null {
  if (!input.userId || !input.userId.trim()) {
    return { code: "INVALID_INPUT", message: "로그인이 필요한 서비스입니다." };
  }
  if (!input.playerId || !input.playerId.trim()) {
    return { code: "INVALID_INPUT", message: "선수 정보를 찾을 수 없습니다." };
  }
  if (input.side !== "BUY" && input.side !== "SELL") {
    return { code: "INVALID_INPUT", message: "유효하지 않은 주문 구분입니다." };
  }
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    return {
      code: "INVALID_INPUT",
      message: "수량은 1주 이상의 정수로 입력해주세요.",
    };
  }
  if (
    !Number.isFinite(input.basePrice) ||
    input.basePrice <= 0 ||
    !Number.isFinite(input.currentPrice) ||
    input.currentPrice <= 0
  ) {
    return {
      code: "INVALID_INPUT",
      message: "유효하지 않은 시세 정보입니다.",
    };
  }
  return null;
}

function classifyGateFailure(
  input: ExecuteOrderInput,
  cashBalance: number,
  holdingQuantity: number,
  executedPrice: number,
  message?: string
): OrderErrorCode {
  if (message?.includes("보유 포인트")) return "INSUFFICIENT_FUNDS";
  if (message?.includes("보유 수량")) return "INSUFFICIENT_HOLDINGS";
  if (
    input.side === "BUY" &&
    roundTen(executedPrice * input.quantity) > cashBalance &&
    !message?.includes("상한가") &&
    !message?.includes("거래 마감") &&
    !message?.includes("서킷 브레이커")
  ) {
    return "INSUFFICIENT_FUNDS";
  }
  if (
    input.side === "SELL" &&
    holdingQuantity < input.quantity &&
    !message?.includes("하한가") &&
    !message?.includes("거래 마감") &&
    !message?.includes("서킷 브레이커")
  ) {
    return "INSUFFICIENT_HOLDINGS";
  }
  return "ORDER_GATE_REJECTED";
}

function formatSuccessMessage(
  side: TradeType,
  playerLabel: string,
  quantity: number,
  totalAmount: number
): string {
  return side === "BUY"
    ? `${playerLabel} ${quantity}주 매수 완료 (-${totalAmount.toLocaleString()} P)`
    : `${playerLabel} ${quantity}주 매도 완료 (+${totalAmount.toLocaleString()} P)`;
}

function mapDbUserRow(
  row: typeof users.$inferSelect,
  defaultWallet: { id: string; cashBalance: number }
): LedgerUserProfile {
  return {
    id: row.id,
    email: row.email,
    nickname: row.nickname,
    cashBalance: Number(defaultWallet.cashBalance),
    defaultWalletId: defaultWallet.id,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Map holding rows to positions keyed by player id, skipping empty positions. */
export function mapDbHoldingRows(
  rows: readonly (typeof holdings.$inferSelect)[]
): Record<string, Holding> {
  const holdingsMap: Record<string, Holding> = {};
  for (const h of rows) {
    if (h.quantity <= 0) continue;
    holdingsMap[h.playerId] = {
      playerId: h.playerId,
      quantity: h.quantity,
      avgBuyPrice: Number(h.avgPrice),
      ...(h.matchContext ? { matchContext: h.matchContext } : {}),
    };
  }
  return holdingsMap;
}

function mapDbLedgerEntryRow(
  row: typeof ledgerEntries.$inferSelect
): LedgerTradeEntry {
  return {
    id: row.id,
    userId: row.userId,
    walletId: row.walletId,
    playerId: row.playerId,
    side: row.side,
    quantity: row.quantity,
    unitPrice: Number(row.unitPrice),
    totalAmount: Number(row.totalAmount),
    ...(row.idempotencyKey ? { idempotencyKey: row.idempotencyKey } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}

function buildIdempotentReplayResult(params: {
  existing: LedgerTradeEntry;
  requestedPlayerId: string;
  requestedSide: TradeType;
  requestedQuantity: number;
  fallbackPlayerLabel: string;
  portfolio: PortfolioSnapshot;
}): ExecuteOrderResult {
  const { existing } = params;
  if (
    existing.playerId !== params.requestedPlayerId ||
    existing.side !== params.requestedSide ||
    existing.quantity !== params.requestedQuantity
  ) {
    return {
      success: false,
      code: "CONFLICT",
      message:
        "동일한 idempotencyKey로 서로 다른 주문 요청을 보낼 수 없습니다.",
    };
  }

  return {
    success: true,
    idempotentReplay: true,
    message: formatSuccessMessage(
      existing.side,
      existing.playerName ?? params.fallbackPlayerLabel,
      existing.quantity,
      existing.totalAmount
    ),
    executedPrice: existing.unitPrice,
    totalAmount: existing.totalAmount,
    ...(existing.realizedPnL !== undefined
      ? { realizedPnL: existing.realizedPnL }
      : {}),
    entry: structuredClone(existing),
    portfolio: params.portfolio,
  };
}

// ---------------------------------------------------------------------------
// 1. PostgreSQL + Drizzle ORM Transactional Repository
// ---------------------------------------------------------------------------

/** Query surface shared by the pooled client and an open transaction. */
type LedgerExecutor = Pick<PitchTradeDb, "select" | "insert" | "update" | "delete">;

type WalletLookup =
  | { ok: true; wallet: DbWallet }
  | { ok: false; code: WalletAccessErrorCode };

export class PostgresLedgerRepository implements LedgerRepository {
  readonly kind = "postgres" as const;
  private readonly db: PitchTradeDb;

  constructor(db: PitchTradeDb) {
    this.db = db;
  }

  private async selectUserRow(
    exec: LedgerExecutor,
    normalizedUserId: string
  ): Promise<typeof users.$inferSelect | undefined> {
    const rows = await exec
      .select()
      .from(users)
      .where(eq(users.id, normalizedUserId))
      .limit(1);
    return rows[0];
  }

  private async selectDefaultWallet(
    exec: LedgerExecutor,
    normalizedUserId: string,
    lock: boolean
  ): Promise<DbWallet | undefined> {
    const query = exec
      .select()
      .from(wallets)
      .where(
        and(eq(wallets.userId, normalizedUserId), eq(wallets.type, "default"))
      );
    const rows = lock ? await query.for("update") : await query.limit(1);
    return rows[0];
  }

  /**
   * Return the user's default wallet, creating it with `seedCash` when missing.
   * The bare `ON CONFLICT DO NOTHING` also covers the partial unique index
   * `wallets_user_default_uidx`, so concurrent callers end up with one wallet.
   */
  private async ensureDefaultWallet(
    exec: LedgerExecutor,
    normalizedUserId: string,
    seedCash: number,
    lock: boolean
  ): Promise<DbWallet> {
    const existing = await this.selectDefaultWallet(exec, normalizedUserId, lock);
    if (existing) return existing;

    await exec
      .insert(wallets)
      .values({
        id: generateWalletId(),
        userId: normalizedUserId,
        type: "default",
        leagueId: null,
        cashBalance: seedCash,
      })
      .onConflictDoNothing();

    const created = await this.selectDefaultWallet(exec, normalizedUserId, lock);
    if (!created) {
      throw new Error(`Failed to initialize default wallet: ${normalizedUserId}`);
    }
    return created;
  }

  /**
   * Resolve the wallet an operation targets: the default wallet when `walletId`
   * is absent, otherwise the named wallet, which must belong to the user.
   */
  private async resolveWallet(
    exec: LedgerExecutor,
    normalizedUserId: string,
    walletId: string | undefined,
    lock: boolean
  ): Promise<WalletLookup> {
    if (!walletId) {
      return {
        ok: true,
        wallet: await this.ensureDefaultWallet(
          exec,
          normalizedUserId,
          INITIAL_SEED_CASH,
          lock
        ),
      };
    }
    const query = exec.select().from(wallets).where(eq(wallets.id, walletId));
    const rows = lock ? await query.for("update") : await query.limit(1);
    const wallet = rows[0];
    if (!wallet) return { ok: false, code: "NOT_FOUND" };
    if (wallet.userId !== normalizedUserId) return { ok: false, code: "FORBIDDEN" };
    return { ok: true, wallet };
  }

  /** Profile whose `cashBalance` is always the default wallet's, even when `wallet` is a league wallet. */
  private async buildProfile(
    exec: LedgerExecutor,
    userRow: typeof users.$inferSelect,
    wallet: DbWallet
  ): Promise<LedgerUserProfile> {
    if (wallet.type === "default") return mapDbUserRow(userRow, wallet);
    const defaultWallet = await this.ensureDefaultWallet(
      exec,
      userRow.id,
      INITIAL_SEED_CASH,
      false
    );
    return mapDbUserRow(userRow, defaultWallet);
  }

  private async readWalletPortfolio(
    exec: LedgerExecutor,
    profile: LedgerUserProfile,
    wallet: DbWallet,
    limit: number
  ): Promise<PortfolioSnapshot> {
    const [holdingRows, entryRows] = await Promise.all([
      exec.select().from(holdings).where(eq(holdings.walletId, wallet.id)),
      exec
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.walletId, wallet.id))
        .orderBy(desc(ledgerEntries.createdAt))
        .limit(limit),
    ]);
    return {
      user: profile,
      walletId: wallet.id,
      cashBalance: Number(wallet.cashBalance),
      holdings: mapDbHoldingRows(holdingRows),
      entries: entryRows.map(mapDbLedgerEntryRow),
    };
  }

  private async ensureUserWithDefaultWallet(
    input: EnsureUserInput
  ): Promise<{ userRow: typeof users.$inferSelect; defaultWallet: DbWallet }> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    const seedCash = roundTen(input.initialCash ?? INITIAL_SEED_CASH);
    const existingRow = await this.selectUserRow(this.db, normalizedId);
    if (existingRow) {
      const defaultWallet = await this.ensureDefaultWallet(
        this.db,
        normalizedId,
        seedCash,
        false
      );
      const nextEmail = resolveEmailSyncTarget(existingRow.email, input.email);
      if (!nextEmail) return { userRow: existingRow, defaultWallet };
      try {
        await this.db
          .update(users)
          .set({ email: nextEmail })
          .where(eq(users.id, normalizedId));
        return { userRow: { ...existingRow, email: nextEmail }, defaultWallet };
      } catch (err: unknown) {
        // Another row already owns that address (`users.email` is UNIQUE):
        // keep the stored row instead of failing the session request.
        if (isUniqueViolationError(err)) return { userRow: existingRow, defaultWallet };
        throw err;
      }
    }

    const nickname = input.nickname?.trim() || input.userId.trim();
    const email =
      input.email?.trim().toLowerCase() || defaultEmailForUser(normalizedId);

    // `users.cash_balance` is left to its column default; balances live in `wallets`.
    await this.db
      .insert(users)
      .values({ id: normalizedId, email, nickname })
      .onConflictDoNothing({ target: users.id });

    const row = await this.selectUserRow(this.db, normalizedId);
    if (!row) {
      throw new Error(`Failed to initialize user record: ${normalizedId}`);
    }
    const defaultWallet = await this.ensureDefaultWallet(
      this.db,
      normalizedId,
      seedCash,
      false
    );
    return { userRow: row, defaultWallet };
  }

  async ensureUser(input: EnsureUserInput): Promise<LedgerUserProfile> {
    const { userRow, defaultWallet } = await this.ensureUserWithDefaultWallet(input);
    return mapDbUserRow(userRow, defaultWallet);
  }

  async getPortfolio(
    userId: string,
    options?: PortfolioQueryOptions
  ): Promise<PortfolioSnapshot | null> {
    const normalizedId = normalizeLedgerUserId(userId);
    if (!normalizedId) return null;
    const requestedWalletId = normalizeWalletId(options?.walletId);

    let userRow: typeof users.$inferSelect;
    let defaultWallet: DbWallet;
    if (options?.autoCreate !== false) {
      ({ userRow, defaultWallet } = await this.ensureUserWithDefaultWallet({
        userId,
        nickname: options?.nickname,
        email: options?.email,
      }));
    } else {
      const row = await this.selectUserRow(this.db, normalizedId);
      if (!row) return null;
      userRow = row;
      defaultWallet = await this.ensureDefaultWallet(
        this.db,
        normalizedId,
        INITIAL_SEED_CASH,
        false
      );
    }

    let target = defaultWallet;
    if (requestedWalletId) {
      const lookup = await this.resolveWallet(
        this.db,
        normalizedId,
        requestedWalletId,
        false
      );
      if (!lookup.ok) throw new WalletAccessError(lookup.code);
      target = lookup.wallet;
    }

    const limit = Math.max(1, Math.min(200, options?.limit ?? DEFAULT_ENTRIES_LIMIT));
    return this.readWalletPortfolio(
      this.db,
      mapDbUserRow(userRow, defaultWallet),
      target,
      limit
    );
  }

  async findOrderByIdempotencyKey(
    input: FindIdempotentOrderInput
  ): Promise<ExecuteOrderResult | null> {
    const cleanKey = input.idempotencyKey.trim();
    if (!cleanKey) return null;
    const normalizedUserId = normalizeLedgerUserId(input.userId);
    const requestedWalletId = normalizeWalletId(input.walletId);

    // Ownership first, so another user's wallet id cannot be probed for a 409.
    let explicitWallet: DbWallet | undefined;
    if (requestedWalletId) {
      const lookup = await this.resolveWallet(
        this.db,
        normalizedUserId,
        requestedWalletId,
        false
      );
      if (!lookup.ok) return walletAccessFailure(lookup.code);
      explicitWallet = lookup.wallet;
    }

    const existingRows = await this.db
      .select()
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.userId, normalizedUserId),
          eq(ledgerEntries.idempotencyKey, cleanKey)
        )
      )
      .limit(1);
    const existingRow = existingRows[0];
    if (!existingRow) return null;

    const targetWallet =
      explicitWallet ??
      (await this.selectDefaultWallet(this.db, normalizedUserId, false));
    if (!targetWallet || existingRow.walletId !== targetWallet.id) {
      return idempotencyWalletConflict();
    }

    const userRow = await this.selectUserRow(this.db, normalizedUserId);
    if (!userRow) return null;
    const portfolio = await this.readWalletPortfolio(
      this.db,
      await this.buildProfile(this.db, userRow, targetWallet),
      targetWallet,
      DEFAULT_ENTRIES_LIMIT
    );

    return buildIdempotentReplayResult({
      existing: mapDbLedgerEntryRow(existingRow),
      requestedPlayerId: input.playerId.trim(),
      requestedSide: input.side,
      requestedQuantity: input.quantity,
      fallbackPlayerLabel: input.playerName?.trim() || input.playerId.trim(),
      portfolio,
    });
  }

  async executeOrder(input: ExecuteOrderInput): Promise<ExecuteOrderResult> {
    const inputErr = validateRawOrderInput(input);
    if (inputErr) {
      return {
        success: false,
        code: inputErr.code,
        message: inputErr.message,
      };
    }

    const normalizedUserId = normalizeLedgerUserId(input.userId);
    const requestedWalletId = normalizeWalletId(input.walletId);
    const playerId = input.playerId.trim();
    const cleanIdempotencyKey = input.idempotencyKey?.trim() || undefined;
    const nickname = input.nickname?.trim() || input.userId.trim();
    const email =
      input.email?.trim().toLowerCase() || defaultEmailForUser(normalizedUserId);
    const nowMs = input.nowMs ?? Date.now();
    const nowDate = new Date(nowMs);
    const playerLabel = input.playerName?.trim() || playerId;

    try {
      return await this.db.transaction(async (tx) => {
        // 1. Ensure the user row exists (FK target) without touching any balance
        await tx
          .insert(users)
          .values({ id: normalizedUserId, email, nickname })
          .onConflictDoNothing({ target: users.id });
        const userRow = await this.selectUserRow(tx, normalizedUserId);
        if (!userRow) {
          throw new OrderRollbackError(
            "CONFLICT",
            "계정 정보를 확인하는 중 오류가 발생했습니다."
          );
        }

        // 2. Lock the target wallet (`FOR UPDATE`): serializes orders on one wallet so
        //    cash never goes negative, and rejects a wallet the user does not own
        const lookup = await this.resolveWallet(
          tx,
          normalizedUserId,
          requestedWalletId,
          true
        );
        if (!lookup.ok) {
          throw new OrderRollbackError(lookup.code, walletAccessMessage(lookup.code));
        }
        const lockedWallet = lookup.wallet;

        // 2b. Idempotency check inside the locked transaction (keys are unique per user)
        if (cleanIdempotencyKey) {
          const existingIdemRows = await tx
            .select()
            .from(ledgerEntries)
            .where(
              and(
                eq(ledgerEntries.userId, normalizedUserId),
                eq(ledgerEntries.idempotencyKey, cleanIdempotencyKey)
              )
            )
            .limit(1);

          const existingIdem = existingIdemRows[0];
          if (existingIdem) {
            if (existingIdem.walletId !== lockedWallet.id) {
              throw new OrderRollbackError(
                "CONFLICT",
                IDEMPOTENCY_WALLET_CONFLICT_MESSAGE
              );
            }
            const replay = buildIdempotentReplayResult({
              existing: mapDbLedgerEntryRow(existingIdem),
              requestedPlayerId: playerId,
              requestedSide: input.side,
              requestedQuantity: input.quantity,
              fallbackPlayerLabel: playerLabel,
              portfolio: await this.readWalletPortfolio(
                tx,
                await this.buildProfile(tx, userRow, lockedWallet),
                lockedWallet,
                DEFAULT_ENTRIES_LIMIT
              ),
            });
            if (!replay.success) {
              throw new OrderRollbackError(
                replay.code ?? "CONFLICT",
                replay.message
              );
            }
            return replay;
          }
        }

        // 2c. League wallet order guards: membership/kick (403), active window/finalized (422), competition scope (422)
        let leagueMemberForFill: { id: number; firstFillAt: Date | null } | null =
          null;
        if (lockedWallet.type === "league") {
          const memberRows = await tx
            .select()
            .from(leagueMembers)
            .where(eq(leagueMembers.walletId, lockedWallet.id))
            .limit(1);
          const rawMember = memberRows[0] ?? null;
          const validMember =
            rawMember &&
            rawMember.userId === normalizedUserId &&
            (lockedWallet.leagueId === null ||
              rawMember.leagueId === lockedWallet.leagueId)
              ? rawMember
              : null;
          const leagueRow = validMember
            ? (
                await tx
                  .select()
                  .from(leagues)
                  .where(eq(leagues.id, validMember.leagueId))
                  .limit(1)
              )[0] ?? null
            : null;

          const leagueGuard = evaluateLeagueOrderGuard({
            member: validMember,
            league: leagueRow,
            nowMs,
            verifiedLeagueId: input.verifiedLeagueId,
          });
          if (!leagueGuard.allowed) {
            throw new OrderRollbackError(leagueGuard.code, leagueGuard.message);
          }
          leagueMemberForFill = {
            id: validMember!.id,
            firstFillAt: validMember!.firstFillAt,
          };
        }

        // 3. Lock the wallet's holding row (`FOR UPDATE`) to prevent concurrent overselling
        const lockedHoldings = await tx
          .select()
          .from(holdings)
          .where(
            and(
              eq(holdings.walletId, lockedWallet.id),
              eq(holdings.playerId, playerId)
            )
          )
          .for("update");
        const existingHolding = lockedHoldings[0];
        const currentCash = Number(lockedWallet.cashBalance);
        const currentQty = existingHolding?.quantity ?? 0;

        // 3b. Lock the player's listing: a provisional recompute after price
        // verification must not fill at the old base price.
        const lockedListings = await tx
          .select()
          .from(playerListings)
          .where(eq(playerListings.playerId, playerId))
          .for("update");
        const listingCheck = checkListingForFill(
          lockedListings[0] ? mapDbPlayerListingRow(lockedListings[0]) : null,
          input.basePrice
        );
        if (listingCheck.status === "mismatch") {
          throw new OrderRollbackError(
            "CONFLICT",
            LISTING_PRICE_CHANGED_MESSAGE,
            listingCheck.record.basePrice
          );
        }

        // 4. Enforce v2.5 orderGate rules + authoritative locked balance/holdings
        const gate = validateTradeOrder({
          side: input.side,
          matchStatus: input.matchStatus,
          basePrice: input.basePrice,
          currentPrice: input.currentPrice,
          quantity: input.quantity,
          cash: currentCash,
          holdingQuantity: currentQty,
          lastMajorEventAt: input.lastMajorEventAt,
          nowMs,
        });

        if (!gate.allowed) {
          const code = classifyGateFailure(
            input,
            currentCash,
            currentQty,
            gate.executedPrice,
            gate.message
          );
          throw new OrderRollbackError(
            code,
            gate.message ?? "주문을 실행할 수 없습니다.",
            gate.executedPrice
          );
        }

        const executedPrice = gate.executedPrice;
        const totalAmount = roundTen(executedPrice * input.quantity);
        const entryId = generateLedgerEntryId(nowMs);
        let nextCash = currentCash;
        let realizedPnL: number | undefined;

        if (input.side === "BUY") {
          // Conditional atomic deduction double-guarding against negative balance
          const updatedWallets = await tx
            .update(wallets)
            .set({
              cashBalance: sql`${wallets.cashBalance} - ${totalAmount}`,
            })
            .where(
              and(
                eq(wallets.id, lockedWallet.id),
                gte(wallets.cashBalance, totalAmount)
              )
            )
            .returning();

          if (updatedWallets.length === 0) {
            throw new OrderRollbackError(
              "INSUFFICIENT_FUNDS",
              `보유 포인트가 부족합니다. (필요: ${totalAmount.toLocaleString()} P)`,
              executedPrice
            );
          }

          nextCash = Number(updatedWallets[0].cashBalance);
          const prevInvested = currentQty * Number(existingHolding?.avgPrice ?? 0);
          const newQty = currentQty + input.quantity;
          const newAvgPrice = roundTen((prevInvested + totalAmount) / newQty);
          const nextMatchContext =
            input.matchContext !== undefined
              ? input.matchContext
              : existingHolding?.matchContext ?? null;

          await tx
            .insert(holdings)
            .values({
              userId: normalizedUserId,
              walletId: lockedWallet.id,
              playerId,
              quantity: newQty,
              avgPrice: newAvgPrice,
              matchContext: nextMatchContext,
              updatedAt: nowDate,
            })
            .onConflictDoUpdate({
              target: [holdings.walletId, holdings.playerId],
              set: {
                quantity: newQty,
                avgPrice: newAvgPrice,
                matchContext: nextMatchContext,
                updatedAt: nowDate,
              },
            });
        } else {
          // SELL
          if (!existingHolding || currentQty < input.quantity) {
            throw new OrderRollbackError(
              "INSUFFICIENT_HOLDINGS",
              `보유 수량이 부족합니다. (현재 보유: ${currentQty}주)`,
              executedPrice
            );
          }

          const avgBuyPrice = Number(existingHolding.avgPrice);
          realizedPnL = roundTen((executedPrice - avgBuyPrice) * input.quantity);
          const remainingQty = currentQty - input.quantity;

          if (remainingQty === 0) {
            const deleted = await tx
              .delete(holdings)
              .where(
                and(
                  eq(holdings.walletId, lockedWallet.id),
                  eq(holdings.playerId, playerId),
                  eq(holdings.quantity, input.quantity)
                )
              )
              .returning();
            if (deleted.length === 0) {
              throw new OrderRollbackError(
                "INSUFFICIENT_HOLDINGS",
                `보유 수량이 부족합니다. (현재 보유: ${currentQty}주)`,
                executedPrice
              );
            }
          } else {
            const updatedHoldings = await tx
              .update(holdings)
              .set({
                quantity: sql`${holdings.quantity} - ${input.quantity}`,
                updatedAt: nowDate,
              })
              .where(
                and(
                  eq(holdings.walletId, lockedWallet.id),
                  eq(holdings.playerId, playerId),
                  gte(holdings.quantity, input.quantity)
                )
              )
              .returning();
            if (updatedHoldings.length === 0) {
              throw new OrderRollbackError(
                "INSUFFICIENT_HOLDINGS",
                `보유 수량이 부족합니다. (현재 보유: ${currentQty}주)`,
                executedPrice
              );
            }
          }

          const updatedWallets = await tx
            .update(wallets)
            .set({
              cashBalance: sql`${wallets.cashBalance} + ${totalAmount}`,
            })
            .where(eq(wallets.id, lockedWallet.id))
            .returning();

          nextCash =
            updatedWallets.length > 0
              ? Number(updatedWallets[0].cashBalance)
              : roundTen(currentCash + totalAmount);
        }

        // 4b. The first filled order freezes a provisional listing for good.
        if (listingCheck.status === "ok" && listingCheck.record.isProvisional) {
          await tx
            .update(playerListings)
            .set({ isProvisional: false, updatedAt: nowDate })
            .where(eq(playerListings.playerId, playerId));
        }

        // 5. Append immutable trade ledger entry
        await tx.insert(ledgerEntries).values({
          id: entryId,
          userId: normalizedUserId,
          walletId: lockedWallet.id,
          playerId,
          side: input.side,
          quantity: input.quantity,
          unitPrice: executedPrice,
          totalAmount,
          idempotencyKey: cleanIdempotencyKey ?? null,
          createdAt: nowDate,
        });

        // 5b. Record the member's first filled order in this league atomically
        if (leagueMemberForFill && leagueMemberForFill.firstFillAt === null) {
          await tx
            .update(leagueMembers)
            .set({ firstFillAt: nowDate })
            .where(
              and(
                eq(leagueMembers.id, leagueMemberForFill.id),
                isNull(leagueMembers.firstFillAt)
              )
            );
        }

        // 6. Read the wallet's holdings & recent ledger entries inside the same transaction
        const walletAfter: DbWallet = { ...lockedWallet, cashBalance: nextCash };
        const portfolio = await this.readWalletPortfolio(
          tx,
          await this.buildProfile(tx, userRow, walletAfter),
          walletAfter,
          DEFAULT_ENTRIES_LIMIT
        );

        const entry: LedgerTradeEntry = {
          id: entryId,
          userId: normalizedUserId,
          walletId: lockedWallet.id,
          playerId,
          side: input.side,
          quantity: input.quantity,
          unitPrice: executedPrice,
          totalAmount,
          ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
          createdAt: nowDate.toISOString(),
          ...(input.playerName ? { playerName: input.playerName } : {}),
          ...(input.teamShort ? { teamShort: input.teamShort } : {}),
          balanceAfter: nextCash,
          ...(realizedPnL !== undefined ? { realizedPnL } : {}),
        };

        return {
          success: true,
          message: formatSuccessMessage(
            input.side,
            playerLabel,
            input.quantity,
            totalAmount
          ),
          executedPrice,
          totalAmount,
          ...(realizedPnL !== undefined ? { realizedPnL } : {}),
          entry,
          portfolio: {
            ...portfolio,
            entries: portfolio.entries.map((e) => (e.id === entryId ? entry : e)),
          },
        };
      });
    } catch (err) {
      if (err instanceof OrderRollbackError) {
        return {
          success: false,
          code: err.code,
          message: err.message,
          ...(err.executedPrice !== undefined
            ? { executedPrice: err.executedPrice }
            : {}),
        };
      }
      // A concurrent order on another wallet of the same user inserted the same
      // per-user idempotency key first.
      if (isUniqueViolationError(err)) {
        return {
          success: false,
          code: "CONFLICT",
          message: CONCURRENT_ORDER_CONFLICT_MESSAGE,
        };
      }
      throw err;
    }
  }

  async adjustCash(input: {
    userId: string;
    delta: number;
    nickname?: string;
    email?: string;
  }): Promise<LedgerUserProfile> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    const safeDelta = roundTen(input.delta);

    return this.db.transaction(async (tx) => {
      await tx
        .insert(users)
        .values({
          id: normalizedId,
          email:
            input.email?.trim().toLowerCase() || defaultEmailForUser(normalizedId),
          nickname: input.nickname?.trim() || input.userId.trim(),
        })
        .onConflictDoNothing({ target: users.id });

      const defaultWallet = await this.ensureDefaultWallet(
        tx,
        normalizedId,
        INITIAL_SEED_CASH,
        true
      );
      const nextCash = Math.max(
        0,
        roundTen(Number(defaultWallet.cashBalance) + safeDelta)
      );
      const updated = await tx
        .update(wallets)
        .set({ cashBalance: nextCash })
        .where(eq(wallets.id, defaultWallet.id))
        .returning();

      const userRow = await this.selectUserRow(tx, normalizedId);
      if (!userRow) {
        throw new Error(`Failed to load user record: ${normalizedId}`);
      }
      return mapDbUserRow(userRow, updated[0] ?? { ...defaultWallet, cashBalance: nextCash });
    });
  }

  async resetUser(input: {
    userId: string;
    initialCash?: number;
    nickname?: string;
    email?: string;
  }): Promise<PortfolioSnapshot> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    const seedCash = roundTen(input.initialCash ?? INITIAL_SEED_CASH);

    return this.db.transaction(async (tx) => {
      await tx
        .insert(users)
        .values({
          id: normalizedId,
          email:
            input.email?.trim().toLowerCase() || defaultEmailForUser(normalizedId),
          nickname: input.nickname?.trim() || input.userId.trim(),
        })
        .onConflictDoNothing({ target: users.id });

      const defaultWallet = await this.ensureDefaultWallet(
        tx,
        normalizedId,
        seedCash,
        true
      );
      await tx.delete(holdings).where(eq(holdings.walletId, defaultWallet.id));
      await tx
        .delete(ledgerEntries)
        .where(eq(ledgerEntries.walletId, defaultWallet.id));
      const updated = await tx
        .update(wallets)
        .set({ cashBalance: seedCash })
        .where(eq(wallets.id, defaultWallet.id))
        .returning();

      const userRow = await this.selectUserRow(tx, normalizedId);
      if (!userRow) {
        throw new Error(`Failed to load user record: ${normalizedId}`);
      }
      const resetWallet = updated[0] ?? { ...defaultWallet, cashBalance: seedCash };
      return {
        user: mapDbUserRow(userRow, resetWallet),
        walletId: resetWallet.id,
        cashBalance: seedCash,
        holdings: {},
        entries: [],
      };
    });
  }
}

// ---------------------------------------------------------------------------
// 2. Local File Fallback Repository (`.cache/trade-ledger.json` + per-user mutex)
// ---------------------------------------------------------------------------

interface FileLedgerStoredUser {
  id: string;
  email: string;
  nickname: string;
  createdAt: string;
}

interface FileLedgerAccountState {
  user: FileLedgerStoredUser;
  defaultWalletId: string;
}

interface FileLedgerWalletState {
  id: string;
  userId: string;
  type: WalletType;
  leagueId: string | null;
  cashBalance: number;
  createdAt: string;
  holdings: Record<string, Holding>;
  /** Newest first. */
  entries: LedgerTradeEntry[];
}

/**
 * On-disk shape (version 2). Version 1 files kept `cashBalance`, `holdings`, and
 * `entries` on each account; `readStore` upgrades them into one default wallet
 * per account and writes the result back.
 */
interface FileLedgerDiskPayload {
  version: 2;
  /** Preserves simulated event entries if ever pointed at `.cache/ledger.json`. */
  entries?: Record<string, unknown>;
  tradeAccounts: Record<string, FileLedgerAccountState>;
  /** Keyed by wallet id. */
  wallets: Record<string, FileLedgerWalletState>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStoredUser(raw: unknown, fallbackId: string): FileLedgerStoredUser | null {
  if (!isPlainRecord(raw)) return null;
  const id = typeof raw.id === "string" && raw.id ? raw.id : fallbackId;
  return {
    id,
    email:
      typeof raw.email === "string" && raw.email
        ? raw.email
        : defaultEmailForUser(fallbackId),
    nickname: typeof raw.nickname === "string" ? raw.nickname : id,
    createdAt:
      typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
  };
}

function readWalletState(raw: unknown): FileLedgerWalletState | null {
  if (
    !isPlainRecord(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.userId !== "string" ||
    (raw.type !== "default" && raw.type !== "league") ||
    typeof raw.cashBalance !== "number" ||
    !Number.isFinite(raw.cashBalance)
  ) {
    return null;
  }
  return {
    id: raw.id,
    userId: raw.userId,
    type: raw.type,
    leagueId: typeof raw.leagueId === "string" ? raw.leagueId : null,
    cashBalance: raw.cashBalance,
    createdAt:
      typeof raw.createdAt === "string" ? raw.createdAt : new Date().toISOString(),
    holdings: isPlainRecord(raw.holdings)
      ? (raw.holdings as Record<string, Holding>)
      : {},
    entries: Array.isArray(raw.entries) ? (raw.entries as LedgerTradeEntry[]) : [],
  };
}

/**
 * Normalize a parsed ledger file into version 2. Returns `upgraded: true` when a
 * version 1 account was converted (or a missing default wallet was rebuilt), so
 * the caller persists the new layout once and wallet ids stay stable across restarts.
 */
function normalizeFileLedgerPayload(raw: unknown): {
  payload: FileLedgerDiskPayload;
  upgraded: boolean;
} {
  const payload: FileLedgerDiskPayload = {
    version: 2,
    tradeAccounts: {},
    wallets: {},
  };
  if (!isPlainRecord(raw)) return { payload, upgraded: false };
  if (raw.entries !== undefined && isPlainRecord(raw.entries)) {
    payload.entries = raw.entries;
  }
  let upgraded = raw.version !== 2;

  if (isPlainRecord(raw.wallets)) {
    for (const value of Object.values(raw.wallets)) {
      const wallet = readWalletState(value);
      if (wallet) payload.wallets[wallet.id] = wallet;
    }
  }

  const rawAccounts = isPlainRecord(raw.tradeAccounts) ? raw.tradeAccounts : {};
  for (const [accountKey, rawAccount] of Object.entries(rawAccounts)) {
    if (!isPlainRecord(rawAccount)) continue;
    const user = readStoredUser(rawAccount.user, accountKey);
    if (!user) continue;

    const linkedWalletId =
      typeof rawAccount.defaultWalletId === "string"
        ? rawAccount.defaultWalletId
        : undefined;
    if (linkedWalletId && payload.wallets[linkedWalletId]) {
      payload.tradeAccounts[accountKey] = { user, defaultWalletId: linkedWalletId };
      continue;
    }

    // Version 1 account: its balance, positions, and history become the default wallet.
    const legacyUser = isPlainRecord(rawAccount.user) ? rawAccount.user : {};
    const legacyCash =
      typeof legacyUser.cashBalance === "number" &&
      Number.isFinite(legacyUser.cashBalance)
        ? legacyUser.cashBalance
        : INITIAL_SEED_CASH;
    const walletId = generateWalletId();
    const legacyEntries = Array.isArray(rawAccount.entries)
      ? (rawAccount.entries as LedgerTradeEntry[])
      : [];
    payload.wallets[walletId] = {
      id: walletId,
      userId: accountKey,
      type: "default",
      leagueId: null,
      cashBalance: legacyCash,
      createdAt: user.createdAt,
      holdings: isPlainRecord(rawAccount.holdings)
        ? (rawAccount.holdings as Record<string, Holding>)
        : {},
      entries: legacyEntries.map((entry) => ({ ...entry, walletId })),
    };
    payload.tradeAccounts[accountKey] = { user, defaultWalletId: walletId };
    upgraded = true;
  }

  return { payload, upgraded };
}

type FileWalletLookup =
  | { ok: true; wallet: FileLedgerWalletState }
  | { ok: false; code: WalletAccessErrorCode };

interface GlobalFileLedgerState {
  memoryStoreByPath: Map<string, FileLedgerDiskPayload>;
  userLocks: Map<string, Promise<void>>;
  defaultRepo: FileLedgerRepository | null;
}

const GLOBAL_FILE_LEDGER_STATE_SYMBOL = Symbol.for(
  "pitchtrade.fileLedgerRepositoryState"
);

function getGlobalFileLedgerState(): GlobalFileLedgerState {
  const g = globalThis as Record<symbol, GlobalFileLedgerState | undefined>;
  if (!g[GLOBAL_FILE_LEDGER_STATE_SYMBOL]) {
    g[GLOBAL_FILE_LEDGER_STATE_SYMBOL] = {
      memoryStoreByPath: new Map<string, FileLedgerDiskPayload>(),
      userLocks: new Map<string, Promise<void>>(),
      defaultRepo: null,
    };
  }
  return g[GLOBAL_FILE_LEDGER_STATE_SYMBOL]!;
}

/**
 * File-backed fallback trade ledger used automatically when `DATABASE_URL` is unset.
 * - Uses `.cache/trade-ledger.json` by default so `SimulatedEventsProvider`'s `.cache/ledger.json`
 *   event ledger remains 100% isolated and untouched.
 * - Mirrors `SimulatedEventsProvider`'s in-memory fallback for read-only sandboxes.
 * - Stores its cache, per-user mutexes, and default singleton on `globalThis` via `Symbol.for`
 *   so separate Next.js route bundles (`/api/leagues`, `/api/orders`, `/api/portfolio`) share state.
 * - Enforces per-user async serialization and snapshot rollback for atomic BUY/SELL semantics,
 *   with the same wallet ownership, idempotency, league order guards, and default-wallet-only admin rules as Postgres.
 */
export class FileLedgerRepository implements LedgerRepository {
  readonly kind = "file" as const;

  private readonly ledgerFilePath: string;
  private readonly leagueFilePath: string;
  private readonly playerListings: MemoryPlayerListingRepository;

  constructor(options?: {
    ledgerFilePath?: string;
    /** Companion league store file; defaults to `.cache/leagues.json` for the default ledger. */
    leagueFilePath?: string;
    /** Listings checked and frozen on fill; defaults to the shared memory repository. */
    playerListings?: MemoryPlayerListingRepository;
  }) {
    this.ledgerFilePath =
      options?.ledgerFilePath ??
      path.join(process.cwd(), ".cache", "trade-ledger.json");
    this.leagueFilePath =
      options?.leagueFilePath ??
      resolveLeagueFilePathForLedger(this.ledgerFilePath);
    this.playerListings =
      options?.playerListings ?? getGlobalMemoryPlayerListingRepository();
  }

  getFilePath(): string {
    return this.ledgerFilePath;
  }

  getLeagueFilePath(): string {
    return this.leagueFilePath;
  }

  private async withUserLock<T>(
    normalizedUserId: string,
    fn: () => Promise<T> | T
  ): Promise<T> {
    const userLocks = getGlobalFileLedgerState().userLocks;
    const lockKey = `${this.ledgerFilePath}::${normalizedUserId}`;
    const prev = userLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    userLocks.set(lockKey, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (userLocks.get(lockKey) === chained) {
        userLocks.delete(lockKey);
      }
    }
  }

  /** Serialize wallet-level operations (such as kick vs concurrent order) on one user. */
  withWalletLock<T>(userId: string, fn: () => Promise<T> | T): Promise<T> {
    return this.withUserLock(normalizeLedgerUserId(userId), fn);
  }

  /** Create a league wallet in the shared file ledger inside the user's lock. */
  async createLeagueWallet(input: {
    userId: string;
    nickname?: string;
    email?: string;
    leagueId: string;
    cashBalance: number;
    nowIso?: string;
  }): Promise<{ walletId: string; user: LedgerUserProfile }> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    return this.withUserLock(normalizedId, () => {
      const store = this.readStore();
      const { account, defaultWallet } = this.ensureAccountInStore(store, {
        userId: input.userId,
        nickname: input.nickname,
        email: input.email,
      });
      const wallet: FileLedgerWalletState = {
        id: generateWalletId(),
        userId: normalizedId,
        type: "league",
        leagueId: input.leagueId,
        cashBalance: roundTen(input.cashBalance),
        createdAt: input.nowIso ?? new Date().toISOString(),
        holdings: {},
        entries: [],
      };
      store.wallets[wallet.id] = wallet;
      this.writeStore(store);
      return {
        walletId: wallet.id,
        user: FileLedgerRepository.toProfile(account, defaultWallet),
      };
    });
  }

  /** Read a wallet's current cash balance from the shared file store. */
  getWalletCashBalance(walletId: string): number | null {
    const store = this.readStore();
    const wallet = store.wallets[walletId];
    return wallet ? wallet.cashBalance : null;
  }

  /**
   * Cash and open positions of `walletIds` for league valuation, in input
   * order; unknown wallet ids are skipped.
   */
  getWalletSnapshots(walletIds: readonly string[]): LeagueWalletSnapshot[] {
    const store = this.readStore();
    const out: LeagueWalletSnapshot[] = [];
    for (const walletId of walletIds) {
      const wallet = store.wallets[walletId];
      if (!wallet) continue;
      const openHoldings: Record<string, Holding> = {};
      for (const [playerId, holding] of Object.entries(wallet.holdings)) {
        if (holding && holding.quantity > 0) {
          openHoldings[playerId] = structuredClone(holding);
        }
      }
      out.push({
        walletId: wallet.id,
        userId: wallet.userId,
        cashBalance: wallet.cashBalance,
        holdings: openHoldings,
      });
    }
    return out;
  }

  /** Read a user's stored nickname from the shared file store. */
  getUserNickname(userId: string): string | null {
    const store = this.readStore();
    const account = store.tradeAccounts[normalizeLedgerUserId(userId)];
    return account ? account.user.nickname : null;
  }

  private readStore(): FileLedgerDiskPayload {
    const memoryStoreByPath = getGlobalFileLedgerState().memoryStoreByPath;
    const mem = memoryStoreByPath.get(this.ledgerFilePath);
    if (mem) {
      return structuredClone(mem);
    }

    try {
      if (fs.existsSync(this.ledgerFilePath)) {
        const raw = fs.readFileSync(this.ledgerFilePath, "utf8");
        const { payload, upgraded } = normalizeFileLedgerPayload(JSON.parse(raw));
        if (upgraded) {
          this.writeStore(payload);
        } else {
          memoryStoreByPath.set(
            this.ledgerFilePath,
            structuredClone(payload)
          );
        }
        return payload;
      }
    } catch {
      // Corrupt or unreadable file falls back cleanly to empty store
    }

    return { version: 2, tradeAccounts: {}, wallets: {} };
  }

  private writeStore(payload: FileLedgerDiskPayload): void {
    const memoryStoreByPath = getGlobalFileLedgerState().memoryStoreByPath;
    const snapshot = structuredClone(payload);
    memoryStoreByPath.set(this.ledgerFilePath, snapshot);
    try {
      const dir = path.dirname(this.ledgerFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        this.ledgerFilePath,
        JSON.stringify(snapshot, null, 2),
        "utf8"
      );
    } catch {
      // In read-only sandboxes, in-memory mirror preserves deterministic state
    }
  }

  private static createWallet(
    store: FileLedgerDiskPayload,
    userId: string,
    seedCash: number
  ): FileLedgerWalletState {
    const wallet: FileLedgerWalletState = {
      id: generateWalletId(),
      userId,
      type: "default",
      leagueId: null,
      cashBalance: seedCash,
      createdAt: new Date().toISOString(),
      holdings: {},
      entries: [],
    };
    store.wallets[wallet.id] = wallet;
    return wallet;
  }

  /** Load or create the account and its default wallet inside `store` (not persisted here). */
  private ensureAccountInStore(
    store: FileLedgerDiskPayload,
    input: EnsureUserInput
  ): {
    account: FileLedgerAccountState;
    defaultWallet: FileLedgerWalletState;
    created: boolean;
  } {
    const normalizedId = normalizeLedgerUserId(input.userId);
    const seedCash = roundTen(input.initialCash ?? INITIAL_SEED_CASH);
    const existing = store.tradeAccounts[normalizedId];
    if (existing) {
      let defaultWallet = store.wallets[existing.defaultWalletId];
      let created = false;
      if (!defaultWallet || defaultWallet.userId !== normalizedId) {
        defaultWallet = FileLedgerRepository.createWallet(store, normalizedId, seedCash);
        existing.defaultWalletId = defaultWallet.id;
        created = true;
      }
      return { account: existing, defaultWallet, created };
    }

    const defaultWallet = FileLedgerRepository.createWallet(
      store,
      normalizedId,
      seedCash
    );
    const account: FileLedgerAccountState = {
      user: {
        id: normalizedId,
        email:
          input.email?.trim().toLowerCase() || defaultEmailForUser(normalizedId),
        nickname: input.nickname?.trim() || input.userId.trim(),
        createdAt: new Date().toISOString(),
      },
      defaultWalletId: defaultWallet.id,
    };
    store.tradeAccounts[normalizedId] = account;
    return { account, defaultWallet, created: true };
  }

  private static toProfile(
    account: FileLedgerAccountState,
    defaultWallet: FileLedgerWalletState
  ): LedgerUserProfile {
    return {
      id: account.user.id,
      email: account.user.email,
      nickname: account.user.nickname,
      cashBalance: defaultWallet.cashBalance,
      defaultWalletId: defaultWallet.id,
      createdAt: account.user.createdAt,
    };
  }

  private static toSnapshot(
    profile: LedgerUserProfile,
    wallet: FileLedgerWalletState,
    limit: number
  ): PortfolioSnapshot {
    return {
      user: structuredClone(profile),
      walletId: wallet.id,
      cashBalance: wallet.cashBalance,
      holdings: structuredClone(wallet.holdings),
      entries: structuredClone(wallet.entries.slice(0, limit)),
    };
  }

  private static resolveWallet(
    store: FileLedgerDiskPayload,
    normalizedUserId: string,
    walletId: string | undefined,
    defaultWallet: FileLedgerWalletState
  ): FileWalletLookup {
    if (!walletId) return { ok: true, wallet: defaultWallet };
    const wallet = store.wallets[walletId];
    if (!wallet) return { ok: false, code: "NOT_FOUND" };
    if (wallet.userId !== normalizedUserId) return { ok: false, code: "FORBIDDEN" };
    return { ok: true, wallet };
  }

  /** Idempotency keys are unique per user, so every wallet of the user is searched. */
  private static findEntryByKey(
    store: FileLedgerDiskPayload,
    normalizedUserId: string,
    idempotencyKey: string
  ): LedgerTradeEntry | undefined {
    for (const wallet of Object.values(store.wallets)) {
      if (wallet.userId !== normalizedUserId) continue;
      const found = wallet.entries.find((e) => e.idempotencyKey === idempotencyKey);
      if (found) return found;
    }
    return undefined;
  }

  async ensureUser(input: EnsureUserInput): Promise<LedgerUserProfile> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    return this.withUserLock(normalizedId, () => {
      const store = this.readStore();
      const { account, defaultWallet, created } = this.ensureAccountInStore(
        store,
        input
      );
      let emailUpdated = false;
      const nextEmail = resolveEmailSyncTarget(account.user.email, input.email);
      // Mirror the Postgres UNIQUE constraint: an address owned by another
      // account is never copied over, and the stored row is kept as is.
      const isOwnedByOther =
        nextEmail !== null &&
        Object.entries(store.tradeAccounts).some(
          ([id, other]) => id !== normalizedId && other.user.email === nextEmail
        );
      if (nextEmail && !isOwnedByOther) {
        account.user.email = nextEmail;
        emailUpdated = true;
      }
      if (created || emailUpdated) {
        this.writeStore(store);
      }
      return FileLedgerRepository.toProfile(account, defaultWallet);
    });
  }

  async getPortfolio(
    userId: string,
    options?: PortfolioQueryOptions
  ): Promise<PortfolioSnapshot | null> {
    const normalizedId = normalizeLedgerUserId(userId);
    if (!normalizedId) return null;
    const requestedWalletId = normalizeWalletId(options?.walletId);

    return this.withUserLock(normalizedId, () => {
      const store = this.readStore();
      if (!store.tradeAccounts[normalizedId] && options?.autoCreate === false) {
        return null;
      }
      const { account, defaultWallet, created } = this.ensureAccountInStore(store, {
        userId,
        nickname: options?.nickname,
        email: options?.email,
      });
      if (created) this.writeStore(store);

      const lookup = FileLedgerRepository.resolveWallet(
        store,
        normalizedId,
        requestedWalletId,
        defaultWallet
      );
      if (!lookup.ok) throw new WalletAccessError(lookup.code);

      const limit = Math.max(
        1,
        Math.min(200, options?.limit ?? DEFAULT_ENTRIES_LIMIT)
      );
      return FileLedgerRepository.toSnapshot(
        FileLedgerRepository.toProfile(account, defaultWallet),
        lookup.wallet,
        limit
      );
    });
  }

  async findOrderByIdempotencyKey(
    input: FindIdempotentOrderInput
  ): Promise<ExecuteOrderResult | null> {
    const cleanKey = input.idempotencyKey.trim();
    if (!cleanKey) return null;
    const normalizedUserId = normalizeLedgerUserId(input.userId);
    const requestedWalletId = normalizeWalletId(input.walletId);

    return this.withUserLock(normalizedUserId, () => {
      const store = this.readStore();

      // Ownership first, so another user's wallet id cannot be probed for a 409.
      if (requestedWalletId) {
        const wallet = store.wallets[requestedWalletId];
        if (!wallet) return walletAccessFailure("NOT_FOUND");
        if (wallet.userId !== normalizedUserId) return walletAccessFailure("FORBIDDEN");
      }

      const account = store.tradeAccounts[normalizedUserId];
      if (!account) return null;
      const existing = FileLedgerRepository.findEntryByKey(
        store,
        normalizedUserId,
        cleanKey
      );
      if (!existing) return null;

      const defaultWallet = store.wallets[account.defaultWalletId];
      const targetWallet = requestedWalletId
        ? store.wallets[requestedWalletId]
        : defaultWallet;
      if (!targetWallet || !defaultWallet || existing.walletId !== targetWallet.id) {
        return idempotencyWalletConflict();
      }

      return buildIdempotentReplayResult({
        existing,
        requestedPlayerId: input.playerId.trim(),
        requestedSide: input.side,
        requestedQuantity: input.quantity,
        fallbackPlayerLabel: input.playerName?.trim() || input.playerId.trim(),
        portfolio: FileLedgerRepository.toSnapshot(
          FileLedgerRepository.toProfile(account, defaultWallet),
          targetWallet,
          DEFAULT_ENTRIES_LIMIT
        ),
      });
    });
  }

  async executeOrder(input: ExecuteOrderInput): Promise<ExecuteOrderResult> {
    const inputErr = validateRawOrderInput(input);
    if (inputErr) {
      return {
        success: false,
        code: inputErr.code,
        message: inputErr.message,
      };
    }

    const normalizedUserId = normalizeLedgerUserId(input.userId);
    const requestedWalletId = normalizeWalletId(input.walletId);
    const playerId = input.playerId.trim();
    const cleanIdempotencyKey = input.idempotencyKey?.trim() || undefined;
    const nowMs = input.nowMs ?? Date.now();
    const playerLabel = input.playerName?.trim() || playerId;

    return this.withUserLock(normalizedUserId, () => {
      // Every early return below discards this working copy, which is the file
      // ledger's rollback: nothing is persisted unless `writeStore` runs.
      const store = this.readStore();
      const { account, defaultWallet } = this.ensureAccountInStore(store, {
        userId: input.userId,
        nickname: input.nickname,
        email: input.email,
      });

      const lookup = FileLedgerRepository.resolveWallet(
        store,
        normalizedUserId,
        requestedWalletId,
        defaultWallet
      );
      if (!lookup.ok) return walletAccessFailure(lookup.code);
      const wallet = lookup.wallet;

      // Atomic idempotency check inside the per-user lock
      if (cleanIdempotencyKey) {
        const existingEntry = FileLedgerRepository.findEntryByKey(
          store,
          normalizedUserId,
          cleanIdempotencyKey
        );
        if (existingEntry) {
          if (existingEntry.walletId !== wallet.id) {
            return idempotencyWalletConflict();
          }
          return buildIdempotentReplayResult({
            existing: existingEntry,
            requestedPlayerId: playerId,
            requestedSide: input.side,
            requestedQuantity: input.quantity,
            fallbackPlayerLabel: playerLabel,
            portfolio: FileLedgerRepository.toSnapshot(
              FileLedgerRepository.toProfile(account, defaultWallet),
              wallet,
              DEFAULT_ENTRIES_LIMIT
            ),
          });
        }
      }

      // League wallet order guards (mirrors Postgres tx guards)
      let shouldMarkFirstFill = false;
      if (wallet.type === "league") {
        const leagueCtx = findFileLeagueOrderContext(this.leagueFilePath, wallet.id);
        const validMember =
          leagueCtx &&
          leagueCtx.member.userId === normalizedUserId &&
          (wallet.leagueId === null || leagueCtx.member.leagueId === wallet.leagueId)
            ? leagueCtx.member
            : null;
        const leagueGuard = evaluateLeagueOrderGuard({
          member: validMember,
          league: validMember ? leagueCtx!.league : null,
          nowMs,
          verifiedLeagueId: input.verifiedLeagueId,
        });
        if (!leagueGuard.allowed) {
          return {
            success: false,
            code: leagueGuard.code,
            message: leagueGuard.message,
          };
        }
        shouldMarkFirstFill = validMember!.firstFillAt === null;
      }

      const currentCash = wallet.cashBalance;
      const existingHolding = wallet.holdings[playerId];
      const currentQty = existingHolding?.quantity ?? 0;

      const listingCheck = checkListingForFill(
        this.playerListings.getListingSync(playerId),
        input.basePrice
      );
      if (listingCheck.status === "mismatch") {
        return {
          success: false,
          code: "CONFLICT",
          message: LISTING_PRICE_CHANGED_MESSAGE,
          executedPrice: listingCheck.record.basePrice,
        };
      }

      // Enforce v2.5 orderGate rules + balance/holdings checks BEFORE mutating state
      const gate = validateTradeOrder({
        side: input.side,
        matchStatus: input.matchStatus,
        basePrice: input.basePrice,
        currentPrice: input.currentPrice,
        quantity: input.quantity,
        cash: currentCash,
        holdingQuantity: currentQty,
        lastMajorEventAt: input.lastMajorEventAt,
        nowMs,
      });

      if (!gate.allowed) {
        const code = classifyGateFailure(
          input,
          currentCash,
          currentQty,
          gate.executedPrice,
          gate.message
        );
        return {
          success: false,
          code,
          message: gate.message ?? "주문을 실행할 수 없습니다.",
          executedPrice: gate.executedPrice,
        };
      }

      const executedPrice = gate.executedPrice;
      const totalAmount = roundTen(executedPrice * input.quantity);
      const entryId = generateLedgerEntryId(nowMs);
      let nextCash = currentCash;
      let realizedPnL: number | undefined;

      if (input.side === "BUY") {
        if (totalAmount > currentCash) {
          return {
            success: false,
            code: "INSUFFICIENT_FUNDS",
            message: `보유 포인트가 부족합니다. (필요: ${totalAmount.toLocaleString()} P)`,
            executedPrice,
          };
        }
        nextCash = roundTen(currentCash - totalAmount);
        const prevInvested = currentQty * (existingHolding?.avgBuyPrice ?? 0);
        const newQty = currentQty + input.quantity;
        const newAvg = roundTen((prevInvested + totalAmount) / newQty);
        const nextContext =
          input.matchContext !== undefined
            ? input.matchContext ?? undefined
            : existingHolding?.matchContext;

        wallet.holdings[playerId] = {
          playerId,
          quantity: newQty,
          avgBuyPrice: newAvg,
          ...(nextContext ? { matchContext: nextContext } : {}),
        };
      } else {
        if (!existingHolding || currentQty < input.quantity) {
          return {
            success: false,
            code: "INSUFFICIENT_HOLDINGS",
            message: `보유 수량이 부족합니다. (현재 보유: ${currentQty}주)`,
            executedPrice,
          };
        }
        realizedPnL = roundTen(
          (executedPrice - existingHolding.avgBuyPrice) * input.quantity
        );
        const remainingQty = currentQty - input.quantity;
        if (remainingQty === 0) {
          delete wallet.holdings[playerId];
        } else {
          wallet.holdings[playerId] = {
            ...existingHolding,
            quantity: remainingQty,
          };
        }
        nextCash = roundTen(currentCash + totalAmount);
      }

      wallet.cashBalance = nextCash;

      const entry: LedgerTradeEntry = {
        id: entryId,
        userId: normalizedUserId,
        walletId: wallet.id,
        playerId,
        side: input.side,
        quantity: input.quantity,
        unitPrice: executedPrice,
        totalAmount,
        ...(cleanIdempotencyKey ? { idempotencyKey: cleanIdempotencyKey } : {}),
        createdAt: new Date(nowMs).toISOString(),
        ...(input.playerName ? { playerName: input.playerName } : {}),
        ...(input.teamShort ? { teamShort: input.teamShort } : {}),
        balanceAfter: nextCash,
        ...(realizedPnL !== undefined ? { realizedPnL } : {}),
      };

      // Append-only ledger history (newest first for UI/API query convenience)
      wallet.entries = [entry, ...wallet.entries];
      this.writeStore(store);
      this.playerListings.freezeListingSync(playerId);
      if (wallet.type === "league" && shouldMarkFirstFill) {
        markFileLeagueFirstFillIfUnset(
          this.leagueFilePath,
          wallet.id,
          new Date(nowMs).toISOString()
        );
      }

      return {
        success: true,
        message: formatSuccessMessage(
          input.side,
          playerLabel,
          input.quantity,
          totalAmount
        ),
        executedPrice,
        totalAmount,
        ...(realizedPnL !== undefined ? { realizedPnL } : {}),
        entry: structuredClone(entry),
        portfolio: FileLedgerRepository.toSnapshot(
          FileLedgerRepository.toProfile(account, defaultWallet),
          wallet,
          DEFAULT_ENTRIES_LIMIT
        ),
      };
    });
  }

  async adjustCash(input: {
    userId: string;
    delta: number;
    nickname?: string;
    email?: string;
  }): Promise<LedgerUserProfile> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    return this.withUserLock(normalizedId, () => {
      const store = this.readStore();
      const { account, defaultWallet } = this.ensureAccountInStore(store, {
        userId: input.userId,
        nickname: input.nickname,
        email: input.email,
      });
      defaultWallet.cashBalance = Math.max(
        0,
        roundTen(defaultWallet.cashBalance + roundTen(input.delta))
      );
      this.writeStore(store);
      return FileLedgerRepository.toProfile(account, defaultWallet);
    });
  }

  async resetUser(input: {
    userId: string;
    initialCash?: number;
    nickname?: string;
    email?: string;
  }): Promise<PortfolioSnapshot> {
    const normalizedId = normalizeLedgerUserId(input.userId);
    const seedCash = roundTen(input.initialCash ?? INITIAL_SEED_CASH);
    return this.withUserLock(normalizedId, () => {
      const store = this.readStore();
      const { account, defaultWallet } = this.ensureAccountInStore(store, {
        userId: input.userId,
        nickname: input.nickname,
        email: input.email,
        initialCash: seedCash,
      });
      defaultWallet.cashBalance = seedCash;
      defaultWallet.holdings = {};
      defaultWallet.entries = [];
      this.writeStore(store);
      return FileLedgerRepository.toSnapshot(
        FileLedgerRepository.toProfile(account, defaultWallet),
        defaultWallet,
        DEFAULT_ENTRIES_LIMIT
      );
    });
  }

  static clearMemoryForTesting(filePath?: string): void {
    const memoryStoreByPath = getGlobalFileLedgerState().memoryStoreByPath;
    if (filePath) {
      memoryStoreByPath.delete(filePath);
    } else {
      memoryStoreByPath.clear();
    }
  }
}

export function getGlobalDefaultFileLedgerRepository(): FileLedgerRepository {
  const state = getGlobalFileLedgerState();
  if (!state.defaultRepo) {
    state.defaultRepo = new FileLedgerRepository();
  }
  return state.defaultRepo;
}

/**
 * Factory returning `PostgresLedgerRepository` when `DATABASE_URL` is configured,
 * or safely falling back to the process-wide `FileLedgerRepository` when unset.
 */
export function getDefaultLedgerRepository(
  rawUrl: string | undefined = process.env.DATABASE_URL
): LedgerRepository {
  const db = getDb(rawUrl);
  if (!db) {
    return getGlobalDefaultFileLedgerRepository();
  }
  return new PostgresLedgerRepository(db);
}

export function clearDefaultLedgerRepositoryForTesting(): void {
  const repo = getGlobalDefaultFileLedgerRepository();
  FileLedgerRepository.clearMemoryForTesting(repo.getFilePath());
}
