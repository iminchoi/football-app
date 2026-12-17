import type {
  ActiveMatchContext,
  MatchStatus,
  Position,
  TradeType,
} from "../../types/index.ts";
import type { SquadSlotDraftInput } from "../repositories/squadFeedRepository.ts";
import {
  MAX_SQUAD_COMMENT_LENGTH,
  MAX_SQUAD_DESCRIPTION_LENGTH,
  MAX_SQUAD_TITLE_LENGTH,
  SQUAD_FORMATIONS,
} from "../squadFeed.ts";
import {
  isSupportedCompetitionId,
  normalizeCompetitionId,
} from "../competitions.ts";
import {
  DEFAULT_LEAGUE_MAX_MEMBERS,
  MAX_LEAGUE_MAX_MEMBERS,
  MAX_LEAGUE_NAME_LENGTH,
  MIN_LEAGUE_MAX_MEMBERS,
  isInviteCodeFormat,
  normalizeInviteCode,
  validateLeagueSchedule,
  type LeagueVisibility,
} from "../leagues.ts";
import {
  MAX_FOLLOW_BATCH_SIZE,
  isFollowTargetType,
  isNotifyMinutesBefore,
  normalizeFollowTargetId,
  type FollowInput,
  type FollowTargetType,
  type NotifyMinutesBefore,
} from "../follow.ts";

export interface SchemaValidationSuccess<T> {
  ok: true;
  data: T;
}

export interface SchemaValidationFailure {
  ok: false;
  code: "INVALID_INPUT";
  message: string;
  fieldErrors: Record<string, string>;
}

export type SchemaValidationResult<T> =
  | SchemaValidationSuccess<T>
  | SchemaValidationFailure;

export const MAX_ORDER_QUANTITY = 10_000;
export const MAX_ORDER_PRICE = 10_000_000;
export const MAX_TOPUP_AMOUNT = 10_000_000;
export const MAX_QUERY_LIMIT = 200;
export const MAX_SQUAD_FEED_LIMIT = 100;
export const MAX_ID_LENGTH = 128;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const MAX_NAME_LENGTH = 120;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_SLOTS_ARRAY_LENGTH = 25;

const VALID_TRADE_SIDES = new Set<TradeType>(["BUY", "SELL"]);
const VALID_MATCH_STATUSES = new Set<MatchStatus>(["UPCOMING", "LIVE", "FT"]);
const VALID_CONTEXT_STATUSES = new Set<ActiveMatchContext["status"]>([
  "PRE",
  "LIVE",
  "FT",
]);
const VALID_PORTFOLIO_ACTIONS = new Set<PortfolioAction>([
  "INIT_USER",
  "ADMIN_TOPUP",
  "RESET",
]);
const VALID_SQUAD_FORMATIONS = new Set<string>(SQUAD_FORMATIONS);
const VALID_POSITIONS = new Set<string>([
  "FW",
  "MF",
  "DF",
  "GK",
  "ST",
  "CF",
  "LW",
  "RW",
  "LAM",
  "CAM",
  "RAM",
  "LM",
  "CM",
  "RM",
  "DM",
  "CDM",
  "LB",
  "CB",
  "RB",
  "LWB",
  "RWB",
  "WB",
]);

export type PortfolioAction = "INIT_USER" | "ADMIN_TOPUP" | "RESET";

export interface ParsedOrdersGetQuery {
  userId?: string;
  /** Wallet to read; absent means the caller's default wallet. */
  walletId?: string;
  limit: number;
}

export interface ParsedOrdersPostBody {
  userId?: string;
  /** Wallet to trade with; absent means the caller's default wallet. */
  walletId?: string;
  nickname?: string;
  email?: string;
  idempotencyKey: string;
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
}

export type CreateOrderInput = ParsedOrdersPostBody;

export interface ParsedPortfolioGetQuery {
  userId?: string;
  /** Wallet to read; absent means the caller's default wallet. */
  walletId?: string;
  nickname?: string;
  email?: string;
  limit: number;
}

export interface ParsedPortfolioPostBody {
  action: PortfolioAction;
  userId?: string;
  nickname?: string;
  email?: string;
  amount?: number;
}

export interface ParsedSquadFeedGetQuery {
  authorId?: string;
  limit: number;
}

export interface ParsedSquadPostCreateBody {
  authorId?: string;
  authorName?: string;
  title: string;
  description?: string;
  formation?: string;
  slots: SquadSlotDraftInput[];
}

export interface ParsedSquadCommentCreateBody {
  authorId?: string;
  authorName?: string;
  content: string;
}

export interface ParsedMatchesGetQuery {
  date?: string;
  fixtureId?: string;
  numericFixtureId?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function fail(
  message: string,
  fieldErrors: Record<string, string>
): SchemaValidationFailure {
  return {
    ok: false,
    code: "INVALID_INPUT",
    message,
    fieldErrors,
  };
}

function readOptionalBoundedString(
  raw: unknown,
  field: string,
  maxLen: number,
  fieldErrors: Record<string, string>
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") {
    fieldErrors[field] = "문자열 형식이어야 합니다.";
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLen) {
    fieldErrors[field] = `최대 ${maxLen}자 이내여야 합니다.`;
    return undefined;
  }
  return trimmed;
}

function readOptionalFiniteTimestamp(
  raw: unknown,
  field: string,
  fieldErrors: Record<string, string>
): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    fieldErrors[field] = "유효한 숫자 타임스탬프여야 합니다.";
    return undefined;
  }
  return raw;
}

function parseQueryLimit(
  raw: string | number | null | undefined,
  defaultLimit: number,
  maxLimit: number,
  fieldErrors: Record<string, string>
): number {
  if (raw === undefined || raw === null || raw === "") {
    return defaultLimit;
  }
  const num =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw.trim())
      ? Number(raw.trim())
      : Number.NaN;
  if (!Number.isInteger(num) || num < 1 || num > maxLimit) {
    fieldErrors.limit = `limit은 1 이상 ${maxLimit} 이하의 정수여야 합니다.`;
    return defaultLimit;
  }
  return num;
}

function parseMatchContext(
  raw: unknown,
  fieldErrors: Record<string, string>
): ActiveMatchContext | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isPlainObject(raw)) {
    fieldErrors.matchContext = "matchContext는 객체 또는 null이어야 합니다.";
    return undefined;
  }

  const matchId = readOptionalBoundedString(
    raw.matchId,
    "matchContext.matchId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  if (!matchId && !fieldErrors["matchContext.matchId"]) {
    fieldErrors["matchContext.matchId"] = "경기 ID가 필요합니다.";
  }

  const competition =
    readOptionalBoundedString(
      raw.competition,
      "matchContext.competition",
      MAX_NAME_LENGTH,
      fieldErrors
    ) ?? "";
  const homeTeam =
    readOptionalBoundedString(
      raw.homeTeam,
      "matchContext.homeTeam",
      MAX_NAME_LENGTH,
      fieldErrors
    ) ?? "";
  const awayTeam =
    readOptionalBoundedString(
      raw.awayTeam,
      "matchContext.awayTeam",
      MAX_NAME_LENGTH,
      fieldErrors
    ) ?? "";
  const kickoffTime =
    readOptionalBoundedString(
      raw.kickoffTime,
      "matchContext.kickoffTime",
      40,
      fieldErrors
    ) ?? "";
  const rawStatus = readOptionalBoundedString(
    raw.rawStatus,
    "matchContext.rawStatus",
    40,
    fieldErrors
  );

  const statusRaw = raw.status;
  if (
    typeof statusRaw !== "string" ||
    !VALID_CONTEXT_STATUSES.has(statusRaw as ActiveMatchContext["status"])
  ) {
    fieldErrors["matchContext.status"] =
      "경기 상태는 PRE, LIVE, FT 중 하나여야 합니다.";
  }

  const homeScore = raw.homeScore;
  if (
    typeof homeScore !== "number" ||
    !Number.isInteger(homeScore) ||
    homeScore < 0 ||
    homeScore > 99
  ) {
    fieldErrors["matchContext.homeScore"] = "유효한 홈 스코어가 아닙니다.";
  }

  const awayScore = raw.awayScore;
  if (
    typeof awayScore !== "number" ||
    !Number.isInteger(awayScore) ||
    awayScore < 0 ||
    awayScore > 99
  ) {
    fieldErrors["matchContext.awayScore"] = "유효한 원정 스코어가 아닙니다.";
  }

  let minute: number | undefined;
  if (raw.minute !== undefined && raw.minute !== null) {
    if (
      typeof raw.minute !== "number" ||
      !Number.isFinite(raw.minute) ||
      raw.minute < 0 ||
      raw.minute > 150
    ) {
      fieldErrors["matchContext.minute"] = "유효한 경기 시간(분)이 아닙니다.";
    } else {
      minute = raw.minute;
    }
  }

  if (Object.keys(fieldErrors).some((k) => k.startsWith("matchContext"))) {
    return undefined;
  }

  return {
    matchId: matchId!,
    competition,
    homeTeam,
    awayTeam,
    homeScore: homeScore as number,
    awayScore: awayScore as number,
    status: statusRaw as ActiveMatchContext["status"],
    ...(rawStatus ? { rawStatus } : {}),
    kickoffTime,
    ...(minute !== undefined ? { minute } : {}),
  };
}

/**
 * Safely extract `userId` / `authorId` / `nickname` / `email` from an untrusted
 * JSON body before full schema validation so 401/403 authentication checks run first.
 */
export function extractActorHintsFromBody(
  raw: unknown,
  idField: "userId" | "authorId" = "userId"
): {
  isObject: boolean;
  requestedUserId?: string;
  requestedNickname?: string;
  requestedEmail?: string;
} {
  if (!isPlainObject(raw)) {
    return { isObject: false };
  }
  const rawId = raw[idField];
  const rawNick =
    idField === "authorId" ? raw.authorName : raw.nickname;
  const rawEmail = raw.email;
  return {
    isObject: true,
    requestedUserId:
      typeof rawId === "string" && rawId.trim() ? rawId.trim() : undefined,
    requestedNickname:
      typeof rawNick === "string" && rawNick.trim()
        ? rawNick.trim()
        : undefined,
    requestedEmail:
      typeof rawEmail === "string" && rawEmail.trim()
        ? rawEmail.trim()
        : undefined,
  };
}

// ---------------------------------------------------------------------------
// 1. Orders API Schemas (`GET/POST /api/orders`)
// ---------------------------------------------------------------------------

export function parseOrdersGetQuery(input: {
  userId?: string | null;
  walletId?: unknown;
  limit?: string | number | null;
}): SchemaValidationResult<ParsedOrdersGetQuery> {
  const fieldErrors: Record<string, string> = {};
  const userId = readOptionalBoundedString(
    input.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const walletId = readOptionalBoundedString(
    input.walletId,
    "walletId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const limit = parseQueryLimit(input.limit, 40, MAX_QUERY_LIMIT, fieldErrors);

  if (Object.keys(fieldErrors).length > 0) {
    return fail("조회 파라미터 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { userId, walletId, limit } };
}

export function parseOrdersPostBody(
  raw: unknown
): SchemaValidationResult<ParsedOrdersPostBody> {
  if (!isPlainObject(raw)) {
    return fail("주문 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }

  const fieldErrors: Record<string, string> = {};

  const userId = readOptionalBoundedString(
    raw.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const walletId = readOptionalBoundedString(
    raw.walletId,
    "walletId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const nickname = readOptionalBoundedString(
    raw.nickname,
    "nickname",
    MAX_NAME_LENGTH,
    fieldErrors
  );
  const email = readOptionalBoundedString(
    raw.email,
    "email",
    MAX_EMAIL_LENGTH,
    fieldErrors
  );
  const idempotencyKey = readOptionalBoundedString(
    raw.idempotencyKey,
    "idempotencyKey",
    MAX_IDEMPOTENCY_KEY_LENGTH,
    fieldErrors
  );
  if (!idempotencyKey && !fieldErrors.idempotencyKey) {
    fieldErrors.idempotencyKey =
      "중복 체결 방지를 위한 idempotencyKey가 필요합니다.";
  }

  const playerId = readOptionalBoundedString(
    raw.playerId,
    "playerId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  if (!playerId && !fieldErrors.playerId) {
    fieldErrors.playerId = "선수 ID가 필요합니다.";
  }

  const playerName = readOptionalBoundedString(
    raw.playerName,
    "playerName",
    MAX_NAME_LENGTH,
    fieldErrors
  );
  const teamShort = readOptionalBoundedString(
    raw.teamShort,
    "teamShort",
    20,
    fieldErrors
  );

  const sideRaw = raw.side;
  if (
    typeof sideRaw !== "string" ||
    !VALID_TRADE_SIDES.has(sideRaw as TradeType)
  ) {
    fieldErrors.side = "주문 구분은 BUY 또는 SELL이어야 합니다.";
  }

  const quantityRaw = raw.quantity;
  if (
    typeof quantityRaw !== "number" ||
    !Number.isInteger(quantityRaw) ||
    quantityRaw < 1 ||
    quantityRaw > MAX_ORDER_QUANTITY
  ) {
    fieldErrors.quantity = `수량은 1주 이상 ${MAX_ORDER_QUANTITY.toLocaleString()}주 이하의 정수여야 합니다.`;
  }

  let matchStatus: MatchStatus = "LIVE";
  if (raw.matchStatus !== undefined && raw.matchStatus !== null) {
    if (
      typeof raw.matchStatus !== "string" ||
      !VALID_MATCH_STATUSES.has(raw.matchStatus as MatchStatus)
    ) {
      fieldErrors.matchStatus =
        "matchStatus는 UPCOMING, LIVE, FT 중 하나여야 합니다.";
    } else {
      matchStatus = raw.matchStatus as MatchStatus;
    }
  }

  const basePriceRaw = raw.basePrice;
  if (
    typeof basePriceRaw !== "number" ||
    !Number.isFinite(basePriceRaw) ||
    basePriceRaw <= 0 ||
    basePriceRaw > MAX_ORDER_PRICE
  ) {
    fieldErrors.basePrice = "유효한 기준 시가(basePrice)가 아닙니다.";
  }

  const currentPriceRaw = raw.currentPrice;
  if (
    typeof currentPriceRaw !== "number" ||
    !Number.isFinite(currentPriceRaw) ||
    currentPriceRaw <= 0 ||
    currentPriceRaw > MAX_ORDER_PRICE
  ) {
    fieldErrors.currentPrice = "유효한 현재 시세(currentPrice)가 아닙니다.";
  }

  const lastMajorEventAt = readOptionalFiniteTimestamp(
    raw.lastMajorEventAt,
    "lastMajorEventAt",
    fieldErrors
  );
  const matchContext = parseMatchContext(raw.matchContext, fieldErrors);

  if (Object.keys(fieldErrors).length > 0) {
    return fail(
      "필수 주문 파라미터가 누락되었거나 형식이 올바르지 않습니다.",
      fieldErrors
    );
  }

  return {
    ok: true,
    data: {
      userId,
      walletId,
      nickname,
      email,
      idempotencyKey: idempotencyKey!,
      side: sideRaw as TradeType,
      playerId: playerId!,
      playerName,
      teamShort,
      quantity: quantityRaw as number,
      matchStatus,
      basePrice: basePriceRaw as number,
      currentPrice: currentPriceRaw as number,
      lastMajorEventAt,
      matchContext,
    },
  };
}

/** Named schema export for `POST /api/orders` payload validation. */
export const createOrderSchema = {
  parse: parseOrdersPostBody,
  safeParse: parseOrdersPostBody,
} as const;

// ---------------------------------------------------------------------------
// 2. Portfolio API Schemas (`GET/POST /api/portfolio`)
// ---------------------------------------------------------------------------

export function parsePortfolioGetQuery(input: {
  userId?: string | null;
  walletId?: unknown;
  nickname?: string | null;
  email?: string | null;
  limit?: string | number | null;
}): SchemaValidationResult<ParsedPortfolioGetQuery> {
  const fieldErrors: Record<string, string> = {};
  const userId = readOptionalBoundedString(
    input.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const walletId = readOptionalBoundedString(
    input.walletId,
    "walletId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const nickname = readOptionalBoundedString(
    input.nickname,
    "nickname",
    MAX_NAME_LENGTH,
    fieldErrors
  );
  const email = readOptionalBoundedString(
    input.email,
    "email",
    MAX_EMAIL_LENGTH,
    fieldErrors
  );
  const limit = parseQueryLimit(input.limit, 40, MAX_QUERY_LIMIT, fieldErrors);

  if (Object.keys(fieldErrors).length > 0) {
    return fail("포트폴리오 조회 파라미터 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { userId, walletId, nickname, email, limit } };
}

export function parsePortfolioPostBody(
  raw: unknown
): SchemaValidationResult<ParsedPortfolioPostBody> {
  if (!isPlainObject(raw)) {
    return fail("포트폴리오 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }

  const fieldErrors: Record<string, string> = {};

  let action: PortfolioAction = "INIT_USER";
  if (raw.action !== undefined && raw.action !== null) {
    if (
      typeof raw.action !== "string" ||
      !VALID_PORTFOLIO_ACTIONS.has(raw.action as PortfolioAction)
    ) {
      fieldErrors.action = "지원하지 않는 action입니다.";
    } else {
      action = raw.action as PortfolioAction;
    }
  }

  const userId = readOptionalBoundedString(
    raw.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const nickname = readOptionalBoundedString(
    raw.nickname,
    "nickname",
    MAX_NAME_LENGTH,
    fieldErrors
  );
  const email = readOptionalBoundedString(
    raw.email,
    "email",
    MAX_EMAIL_LENGTH,
    fieldErrors
  );

  let amount: number | undefined;
  if (raw.amount !== undefined && raw.amount !== null) {
    if (
      typeof raw.amount !== "number" ||
      !Number.isFinite(raw.amount) ||
      !Number.isInteger(raw.amount) ||
      raw.amount <= 0 ||
      raw.amount > MAX_TOPUP_AMOUNT
    ) {
      fieldErrors.amount = `amount는 1 이상 ${MAX_TOPUP_AMOUNT.toLocaleString()} 이하의 정수여야 합니다.`;
    } else {
      amount = raw.amount;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    const firstMsg = fieldErrors.action
      ? fieldErrors.action
      : "포트폴리오 요청 형식이 올바르지 않습니다.";
    return fail(firstMsg, fieldErrors);
  }

  return {
    ok: true,
    data: {
      action,
      userId,
      nickname,
      email,
      amount,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Squad Feed & Comments API Schemas
// ---------------------------------------------------------------------------

export function parseSquadFeedGetQuery(input: {
  authorId?: string | null;
  limit?: string | number | null;
}): SchemaValidationResult<ParsedSquadFeedGetQuery> {
  const fieldErrors: Record<string, string> = {};
  const authorId = readOptionalBoundedString(
    input.authorId,
    "authorId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const limit = parseQueryLimit(
    input.limit,
    50,
    MAX_SQUAD_FEED_LIMIT,
    fieldErrors
  );

  if (Object.keys(fieldErrors).length > 0) {
    return fail("스쿼드 피드 조회 파라미터 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { authorId, limit } };
}

export function parseEntityIdParam(
  raw: unknown,
  field: "postId" | "commentId" | "leagueId"
): SchemaValidationResult<string> {
  if (typeof raw !== "string") {
    return fail("유효하지 않은 식별자입니다.", {
      [field]: "문자열 식별자가 필요합니다.",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) {
    return fail("유효하지 않은 식별자입니다.", {
      [field]: `식별자는 1자 이상 ${MAX_ID_LENGTH}자 이내여야 합니다.`,
    });
  }
  return { ok: true, data: trimmed };
}

/** Player id path segment for `/api/players/[id]/profile` (any player id shape, not only `af-p-*`). */
export function parsePlayerProfileIdParam(
  raw: unknown
): SchemaValidationResult<string> {
  if (typeof raw !== "string") {
    return fail("유효하지 않은 선수 식별자입니다.", {
      playerId: "문자열 식별자가 필요합니다.",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_ID_LENGTH) {
    return fail("유효하지 않은 선수 식별자입니다.", {
      playerId: `식별자는 1자 이상 ${MAX_ID_LENGTH}자 이내여야 합니다.`,
    });
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) {
    return fail("유효하지 않은 선수 식별자입니다.", {
      playerId: "영문, 숫자, '.', '_', ':', '-'만 사용할 수 있습니다.",
    });
  }
  return { ok: true, data: trimmed };
}

export function parseSquadPostCreateBody(
  raw: unknown
): SchemaValidationResult<ParsedSquadPostCreateBody> {
  if (!isPlainObject(raw)) {
    return fail("스쿼드 발행 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }

  const fieldErrors: Record<string, string> = {};

  const authorId = readOptionalBoundedString(
    raw.authorId,
    "authorId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const authorName = readOptionalBoundedString(
    raw.authorName,
    "authorName",
    MAX_NAME_LENGTH,
    fieldErrors
  );

  let title = "";
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== "string") {
      fieldErrors.title = "스쿼드 제목은 문자열이어야 합니다.";
    } else if (raw.title.trim().length > MAX_SQUAD_TITLE_LENGTH) {
      fieldErrors.title = `스쿼드 제목은 최대 ${MAX_SQUAD_TITLE_LENGTH}자 이내여야 합니다.`;
    } else {
      title = raw.title.trim();
    }
  }

  let description: string | undefined;
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== "string") {
      fieldErrors.description = "스쿼드 설명은 문자열이어야 합니다.";
    } else if (raw.description.trim().length > MAX_SQUAD_DESCRIPTION_LENGTH) {
      fieldErrors.description = `스쿼드 설명은 최대 ${MAX_SQUAD_DESCRIPTION_LENGTH}자 이내여야 합니다.`;
    } else {
      description = raw.description.trim() || undefined;
    }
  }

  let formation: string | undefined;
  if (raw.formation !== undefined && raw.formation !== null) {
    if (typeof raw.formation !== "string" || !raw.formation.trim()) {
      fieldErrors.formation = "포메이션 형식이 올바르지 않습니다.";
    } else if (!VALID_SQUAD_FORMATIONS.has(raw.formation.trim())) {
      fieldErrors.formation = "지원하지 않는 포메이션입니다.";
    } else {
      formation = raw.formation.trim();
    }
  }

  const slots: SquadSlotDraftInput[] = [];
  if (raw.slots !== undefined) {
    if (!Array.isArray(raw.slots)) {
      fieldErrors.slots = "slots는 배열이어야 합니다.";
    } else if (raw.slots.length > MAX_SLOTS_ARRAY_LENGTH) {
      fieldErrors.slots = `slots는 최대 ${MAX_SLOTS_ARRAY_LENGTH}개까지만 전달할 수 있습니다.`;
    } else {
      for (let i = 0; i < raw.slots.length; i += 1) {
        const entry = raw.slots[i];
        const prefix = `slots[${i}]`;
        if (!isPlainObject(entry)) {
          fieldErrors[prefix] = "슬롯 항목은 객체여야 합니다.";
          continue;
        }
        const slotIndex = entry.slotIndex;
        if (
          typeof slotIndex !== "number" ||
          !Number.isInteger(slotIndex) ||
          slotIndex < 0 ||
          slotIndex > 10
        ) {
          fieldErrors[`${prefix}.slotIndex`] =
            "slotIndex는 0~10 사이의 정수여야 합니다.";
        }

        const playerId = readOptionalBoundedString(
          entry.playerId,
          `${prefix}.playerId`,
          MAX_ID_LENGTH,
          fieldErrors
        );
        if (!playerId && !fieldErrors[`${prefix}.playerId`]) {
          fieldErrors[`${prefix}.playerId`] = "선수 ID가 필요합니다.";
        }
        const playerName = readOptionalBoundedString(
          entry.playerName,
          `${prefix}.playerName`,
          MAX_NAME_LENGTH,
          fieldErrors
        );
        if (!playerName && !fieldErrors[`${prefix}.playerName`]) {
          fieldErrors[`${prefix}.playerName`] = "선수 이름이 필요합니다.";
        }

        const englishName = readOptionalBoundedString(
          entry.englishName,
          `${prefix}.englishName`,
          MAX_NAME_LENGTH,
          fieldErrors
        );
        const teamName = readOptionalBoundedString(
          entry.teamName,
          `${prefix}.teamName`,
          MAX_NAME_LENGTH,
          fieldErrors
        );
        const teamShort = readOptionalBoundedString(
          entry.teamShort,
          `${prefix}.teamShort`,
          20,
          fieldErrors
        );
        const teamColor = readOptionalBoundedString(
          entry.teamColor,
          `${prefix}.teamColor`,
          30,
          fieldErrors
        );
        const slotLabel = readOptionalBoundedString(
          entry.slotLabel,
          `${prefix}.slotLabel`,
          20,
          fieldErrors
        );

        const posRaw = entry.position;
        if (
          typeof posRaw !== "string" ||
          !VALID_POSITIONS.has(posRaw.trim().toUpperCase())
        ) {
          fieldErrors[`${prefix}.position`] = "유효하지 않은 포지션입니다.";
        }

        let backNumber: number | undefined;
        if (entry.backNumber !== undefined && entry.backNumber !== null) {
          if (
            typeof entry.backNumber !== "number" ||
            !Number.isInteger(entry.backNumber) ||
            entry.backNumber < 0 ||
            entry.backNumber > 99
          ) {
            fieldErrors[`${prefix}.backNumber`] = "유효한 등번호가 아닙니다.";
          } else {
            backNumber = entry.backNumber;
          }
        }

        let currentPrice: number | undefined;
        if (entry.currentPrice !== undefined && entry.currentPrice !== null) {
          if (
            typeof entry.currentPrice !== "number" ||
            !Number.isFinite(entry.currentPrice) ||
            entry.currentPrice <= 0 ||
            entry.currentPrice > MAX_ORDER_PRICE
          ) {
            fieldErrors[`${prefix}.currentPrice`] = "유효한 선수 시세가 아닙니다.";
          } else {
            currentPrice = entry.currentPrice;
          }
        }

        if (
          typeof slotIndex === "number" &&
          playerId &&
          playerName &&
          typeof posRaw === "string"
        ) {
          slots.push({
            slotIndex,
            playerId,
            playerName,
            ...(englishName ? { englishName } : {}),
            teamName: teamName ?? "",
            teamShort: teamShort ?? "CLB",
            teamColor: teamColor ?? "#0F172A",
            position: posRaw.trim().toUpperCase() as Position,
            ...(backNumber !== undefined ? { backNumber } : {}),
            ...(currentPrice !== undefined ? { currentPrice } : {}),
            ...(slotLabel ? { slotLabel } : {}),
          });
        }
      }
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return fail("스쿼드 발행 입력 형식이 올바르지 않습니다.", fieldErrors);
  }

  return {
    ok: true,
    data: {
      authorId,
      authorName,
      title,
      description,
      formation,
      slots,
    },
  };
}

export function parseSquadCommentCreateBody(
  raw: unknown
): SchemaValidationResult<ParsedSquadCommentCreateBody> {
  if (!isPlainObject(raw)) {
    return fail("코멘트 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }

  const fieldErrors: Record<string, string> = {};
  const authorId = readOptionalBoundedString(
    raw.authorId,
    "authorId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const authorName = readOptionalBoundedString(
    raw.authorName,
    "authorName",
    MAX_NAME_LENGTH,
    fieldErrors
  );

  let content = "";
  if (raw.content !== undefined && raw.content !== null) {
    if (typeof raw.content !== "string") {
      fieldErrors.content = "코멘트 내용은 문자열이어야 합니다.";
    } else if (raw.content.trim().length > MAX_SQUAD_COMMENT_LENGTH) {
      fieldErrors.content = `코멘트는 최대 ${MAX_SQUAD_COMMENT_LENGTH}자 이내여야 합니다.`;
    } else {
      content = raw.content.trim();
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return fail("코멘트 입력 형식이 올바르지 않습니다.", fieldErrors);
  }

  return {
    ok: true,
    data: {
      authorId,
      authorName,
      content,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. Matches API Schema (`GET /api/matches`)
// ---------------------------------------------------------------------------

function isRealCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function parseMatchesGetQuery(input: {
  date?: string | null;
  fixtureId?: string | null;
}): SchemaValidationResult<ParsedMatchesGetQuery> {
  const fieldErrors: Record<string, string> = {};
  const rawDate = (input.date ?? "").trim();
  const rawFixtureId = (input.fixtureId ?? "").trim();

  let date: string | undefined;
  if (rawDate) {
    if (!isRealCalendarDate(rawDate)) {
      fieldErrors.date = "date 파라미터는 유효한 YYYY-MM-DD 날짜여야 합니다.";
    } else {
      date = rawDate;
    }
  }

  let fixtureId: string | undefined;
  let numericFixtureId: number | undefined;
  if (rawFixtureId) {
    const m = /^(?:af-)?(\d{1,12})$/.exec(rawFixtureId);
    if (!m) {
      fieldErrors.fixtureId =
        "fixtureId 파라미터는 숫자 또는 af-{숫자} 형식이어야 합니다.";
    } else {
      const parsed = Number(m[1]);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        fieldErrors.fixtureId = "fixtureId 파라미터는 양의 정수여야 합니다.";
      } else {
        fixtureId = rawFixtureId;
        numericFixtureId = parsed;
      }
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return fail("경기 조회 파라미터 형식이 올바르지 않습니다.", fieldErrors);
  }

  return {
    ok: true,
    data: {
      date,
      fixtureId,
      numericFixtureId,
    },
  };
}

// ---------------------------------------------------------------------------
// Follows & Notifications API Schemas (`/api/follows`, `/api/notifications`)
// ---------------------------------------------------------------------------

export const DEFAULT_NOTIFICATION_LIMIT = 30;
export const MAX_NOTIFICATION_LIMIT = 100;
/** Ids accepted by one `PATCH /api/notifications` read request. */
export const MAX_NOTIFICATION_READ_IDS = 100;

export interface ParsedFollowsPostBody {
  /** True when the body carried a `follows` array (login merge) rather than one follow. */
  isBatch: boolean;
  follows: FollowInput[];
}

export interface ParsedFollowsPatchBody {
  notifyMinutesBefore: NotifyMinutesBefore;
  /** Present to change one follow; absent to change every follow of the user. */
  target?: { targetType: FollowTargetType; targetId: string };
}

export interface ParsedFollowTargetQuery {
  targetType: FollowTargetType;
  targetId: string;
}

export interface ParsedNotificationsGetQuery {
  limit: number;
}

export interface ParsedNotificationsPatchBody {
  ids: number[] | "ALL";
}

const NOTIFY_MINUTES_ERROR = "알림 시점은 10, 30, 60분 중 하나여야 합니다.";

function readFollowTarget(
  rawType: unknown,
  rawId: unknown,
  prefix: string,
  fieldErrors: Record<string, string>
): { targetType: FollowTargetType; targetId: string } | undefined {
  if (!isFollowTargetType(rawType)) {
    fieldErrors[`${prefix}targetType`] =
      "팔로우 대상은 LEAGUE, TEAM, PLAYER 중 하나여야 합니다.";
    return undefined;
  }
  const rawTargetId = readOptionalBoundedString(
    rawId,
    `${prefix}targetId`,
    MAX_ID_LENGTH,
    fieldErrors
  );
  const targetId = rawTargetId
    ? normalizeFollowTargetId(rawType, rawTargetId)
    : "";
  if (!targetId) {
    if (!fieldErrors[`${prefix}targetId`]) {
      fieldErrors[`${prefix}targetId`] = "팔로우 대상 ID가 필요합니다.";
    }
    return undefined;
  }
  return { targetType: rawType, targetId };
}

function readFollowInput(
  raw: unknown,
  prefix: string,
  fieldErrors: Record<string, string>
): FollowInput | undefined {
  if (!isPlainObject(raw)) {
    fieldErrors[prefix || "body"] = "팔로우 항목은 객체여야 합니다.";
    return undefined;
  }
  const target = readFollowTarget(raw.targetType, raw.targetId, prefix, fieldErrors);
  const targetName = readOptionalBoundedString(
    raw.targetName,
    `${prefix}targetName`,
    MAX_NAME_LENGTH,
    fieldErrors
  );
  let notifyMinutesBefore: NotifyMinutesBefore | undefined;
  if (raw.notifyMinutesBefore !== undefined && raw.notifyMinutesBefore !== null) {
    if (isNotifyMinutesBefore(raw.notifyMinutesBefore)) {
      notifyMinutesBefore = raw.notifyMinutesBefore;
    } else {
      fieldErrors[`${prefix}notifyMinutesBefore`] = NOTIFY_MINUTES_ERROR;
    }
  }
  if (!target) return undefined;
  return {
    targetType: target.targetType,
    targetId: target.targetId,
    targetName: targetName ?? target.targetId,
    ...(notifyMinutesBefore !== undefined ? { notifyMinutesBefore } : {}),
  };
}

/** One follow (`{ targetType, targetId, targetName }`) or a merge batch (`{ follows: [...] }`). */
export function parseFollowsPostBody(
  raw: unknown
): SchemaValidationResult<ParsedFollowsPostBody> {
  if (!isPlainObject(raw)) {
    return fail("팔로우 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }
  const fieldErrors: Record<string, string> = {};

  if (raw.follows !== undefined) {
    if (!Array.isArray(raw.follows)) {
      return fail("팔로우 목록 형식이 올바르지 않습니다.", {
        follows: "배열이어야 합니다.",
      });
    }
    if (raw.follows.length > MAX_FOLLOW_BATCH_SIZE) {
      return fail("팔로우 목록 형식이 올바르지 않습니다.", {
        follows: `최대 ${MAX_FOLLOW_BATCH_SIZE}개까지 보낼 수 있습니다.`,
      });
    }
    const seen = new Set<string>();
    const follows: FollowInput[] = [];
    raw.follows.forEach((entry, index) => {
      const parsed = readFollowInput(entry, `follows.${index}.`, fieldErrors);
      if (!parsed) return;
      const key = `${parsed.targetType}:${parsed.targetId}`;
      if (seen.has(key)) return;
      seen.add(key);
      follows.push(parsed);
    });
    if (Object.keys(fieldErrors).length > 0) {
      return fail("팔로우 목록 형식이 올바르지 않습니다.", fieldErrors);
    }
    return { ok: true, data: { isBatch: true, follows } };
  }

  const follow = readFollowInput(raw, "", fieldErrors);
  if (!follow || Object.keys(fieldErrors).length > 0) {
    return fail("팔로우 요청 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { isBatch: false, follows: [follow] } };
}

export function parseFollowsPatchBody(
  raw: unknown
): SchemaValidationResult<ParsedFollowsPatchBody> {
  if (!isPlainObject(raw)) {
    return fail("알림 설정 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }
  const fieldErrors: Record<string, string> = {};
  if (!isNotifyMinutesBefore(raw.notifyMinutesBefore)) {
    fieldErrors.notifyMinutesBefore = NOTIFY_MINUTES_ERROR;
  }
  let target: ParsedFollowsPatchBody["target"];
  if (raw.targetType !== undefined || raw.targetId !== undefined) {
    target = readFollowTarget(raw.targetType, raw.targetId, "", fieldErrors);
  }
  if (Object.keys(fieldErrors).length > 0) {
    return fail("알림 설정 형식이 올바르지 않습니다.", fieldErrors);
  }
  return {
    ok: true,
    data: {
      notifyMinutesBefore: raw.notifyMinutesBefore as NotifyMinutesBefore,
      ...(target ? { target } : {}),
    },
  };
}

export function parseFollowTargetQuery(input: {
  targetType?: string | null;
  targetId?: string | null;
}): SchemaValidationResult<ParsedFollowTargetQuery> {
  const fieldErrors: Record<string, string> = {};
  const target = readFollowTarget(input.targetType, input.targetId, "", fieldErrors);
  if (!target || Object.keys(fieldErrors).length > 0) {
    return fail("팔로우 해제 대상이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: target };
}

export function parseNotificationsGetQuery(input: {
  limit?: string | number | null;
}): SchemaValidationResult<ParsedNotificationsGetQuery> {
  const fieldErrors: Record<string, string> = {};
  const limit = parseQueryLimit(
    input.limit,
    DEFAULT_NOTIFICATION_LIMIT,
    MAX_NOTIFICATION_LIMIT,
    fieldErrors
  );
  if (Object.keys(fieldErrors).length > 0) {
    return fail("알림 조회 파라미터 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { limit } };
}

/** `{ all: true }` marks every notification read; `{ ids: [...] }` marks the listed ones. */
export function parseNotificationsPatchBody(
  raw: unknown
): SchemaValidationResult<ParsedNotificationsPatchBody> {
  if (!isPlainObject(raw)) {
    return fail("알림 읽음 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }
  if (raw.all === true) {
    return { ok: true, data: { ids: "ALL" } };
  }
  const rawIds = raw.ids;
  if (
    !Array.isArray(rawIds) ||
    rawIds.length === 0 ||
    rawIds.length > MAX_NOTIFICATION_READ_IDS
  ) {
    return fail("알림 읽음 요청 형식이 올바르지 않습니다.", {
      ids: `ids는 1개 이상 ${MAX_NOTIFICATION_READ_IDS}개 이하의 배열이거나 all: true가 필요합니다.`,
    });
  }
  const ids: number[] = [];
  for (const id of rawIds) {
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      return fail("알림 읽음 요청 형식이 올바르지 않습니다.", {
        ids: "알림 ID는 양의 정수여야 합니다.",
      });
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return { ok: true, data: { ids } };
}

// ---------------------------------------------------------------------------
// Web Push subscription API Schemas (`/api/push/subscriptions`)
// ---------------------------------------------------------------------------

export const MAX_PUSH_ENDPOINT_LENGTH = 2048;
const MAX_PUSH_KEY_LENGTH = 512;
const MAX_PUSH_USER_AGENT_LENGTH = 512;
const PUSH_KEY_PATTERN = /^[A-Za-z0-9_\-+/=]+$/;

/**
 * Hosts of the browser push services (Chrome/Android/Samsung: FCM, Firefox:
 * Mozilla autopush, Safari: Apple, Edge: WNS). The cron job sends requests to
 * stored endpoints, so any other host is rejected to keep the server from being
 * pointed at arbitrary URLs.
 */
const PUSH_SERVICE_HOST_SUFFIXES = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com",
] as const;

export interface ParsedPushSubscriptionBody {
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent: string | null;
}

export interface ParsedPushEndpointQuery {
  endpoint: string;
}

const PUSH_ENDPOINT_ERROR =
  "푸시 구독 주소는 브라우저 푸시 서비스의 https 주소여야 합니다.";

function isPushServiceHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return PUSH_SERVICE_HOST_SUFFIXES.some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`)
  );
}

function readPushEndpoint(
  raw: unknown,
  fieldErrors: Record<string, string>
): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    fieldErrors.endpoint = "푸시 구독 주소가 필요합니다.";
    return undefined;
  }
  const endpoint = raw.trim();
  if (endpoint.length > MAX_PUSH_ENDPOINT_LENGTH) {
    fieldErrors.endpoint = `푸시 구독 주소는 ${MAX_PUSH_ENDPOINT_LENGTH}자 이하여야 합니다.`;
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    fieldErrors.endpoint = PUSH_ENDPOINT_ERROR;
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    !isPushServiceHost(url.hostname)
  ) {
    fieldErrors.endpoint = PUSH_ENDPOINT_ERROR;
    return undefined;
  }
  return endpoint;
}

function readPushKey(
  raw: unknown,
  field: string,
  fieldErrors: Record<string, string>
): string | undefined {
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    raw.trim().length > MAX_PUSH_KEY_LENGTH ||
    !PUSH_KEY_PATTERN.test(raw.trim())
  ) {
    fieldErrors[field] = "푸시 구독 키 형식이 올바르지 않습니다.";
    return undefined;
  }
  return raw.trim();
}

/** Body of `POST /api/push/subscriptions`: `{ subscription: PushSubscription.toJSON(), userAgent? }`. */
export function parsePushSubscriptionPostBody(
  raw: unknown
): SchemaValidationResult<ParsedPushSubscriptionBody> {
  if (!isPlainObject(raw)) {
    return fail("푸시 구독 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }
  const fieldErrors: Record<string, string> = {};
  const subscription = isPlainObject(raw.subscription) ? raw.subscription : null;
  if (!subscription) {
    return fail("푸시 구독 정보가 필요합니다.", {
      subscription: "브라우저 구독 정보(endpoint, keys)가 필요합니다.",
    });
  }
  const endpoint = readPushEndpoint(subscription.endpoint, fieldErrors);
  const keys = isPlainObject(subscription.keys) ? subscription.keys : {};
  const p256dh = readPushKey(keys.p256dh, "keys.p256dh", fieldErrors);
  const auth = readPushKey(keys.auth, "keys.auth", fieldErrors);

  let userAgent: string | null = null;
  if (raw.userAgent !== undefined && raw.userAgent !== null) {
    if (typeof raw.userAgent !== "string") {
      fieldErrors.userAgent = "문자열 형식이어야 합니다.";
    } else {
      userAgent = raw.userAgent.trim().slice(0, MAX_PUSH_USER_AGENT_LENGTH) || null;
    }
  }

  if (!endpoint || !p256dh || !auth || Object.keys(fieldErrors).length > 0) {
    return fail("푸시 구독 정보 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { endpoint, p256dh, auth, userAgent } };
}

/** `endpoint` query parameter of `GET`/`DELETE /api/push/subscriptions`. */
export function parsePushEndpointQuery(raw: {
  endpoint?: string | null;
}): SchemaValidationResult<ParsedPushEndpointQuery> {
  const fieldErrors: Record<string, string> = {};
  const endpoint = readPushEndpoint(raw.endpoint, fieldErrors);
  if (!endpoint) {
    return fail("푸시 구독 주소 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { endpoint } };
}

// ---------------------------------------------------------------------------
// 5. Leagues API Schemas (`/api/leagues/**`)
// ---------------------------------------------------------------------------

export const MAX_LEAGUES_QUERY_LIMIT = 100;
const MAX_COMPETITION_SCOPE_ITEMS = 30;
const ISO_DATETIME_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;

export interface ParsedCreateLeagueBody {
  userId?: string;
  nickname?: string;
  email?: string;
  name: string;
  visibility: LeagueVisibility;
  competitionScope: string[];
  maxMembers: number;
  startsAt: Date;
  joinDeadline: Date;
  endsAt: Date;
}

export interface ParsedJoinLeagueBody {
  userId?: string;
  nickname?: string;
  email?: string;
  inviteCode?: string;
  leagueId?: string;
}

export interface ParsedKickMemberBody {
  userId?: string;
  targetUserId: string;
}

export interface ParsedLeaguesGetQuery {
  mine: boolean;
  userId?: string;
  limit: number;
}

function readIsoDateTime(
  raw: unknown,
  field: string,
  required: boolean,
  fieldErrors: Record<string, string>
): Date | undefined {
  if (raw === undefined || raw === null) {
    if (required) {
      fieldErrors[field] = "유효한 ISO 시각(타임존 포함)이 필요합니다.";
    }
    return undefined;
  }
  if (typeof raw !== "string") {
    fieldErrors[field] = "ISO 날짜/시각 문자열이어야 합니다.";
    return undefined;
  }
  const trimmed = raw.trim();
  const match = ISO_DATETIME_PATTERN.exec(trimmed);
  if (!match || !isRealCalendarDate(match[1])) {
    fieldErrors[field] = "유효한 ISO 시각(타임존 포함)이어야 합니다.";
    return undefined;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    fieldErrors[field] = "유효한 ISO 시각(타임존 포함)이어야 합니다.";
    return undefined;
  }
  return new Date(ms);
}

export function parseCreateLeagueBody(
  raw: unknown,
  options?: { nowMs?: number }
): SchemaValidationResult<ParsedCreateLeagueBody> {
  if (!isPlainObject(raw)) {
    return fail("리그 생성 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }

  const fieldErrors: Record<string, string> = {};
  const userId = readOptionalBoundedString(
    raw.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const nickname = readOptionalBoundedString(
    raw.nickname,
    "nickname",
    MAX_NAME_LENGTH,
    fieldErrors
  );
  const email = readOptionalBoundedString(
    raw.email,
    "email",
    MAX_EMAIL_LENGTH,
    fieldErrors
  );

  const name = readOptionalBoundedString(
    raw.name,
    "name",
    MAX_LEAGUE_NAME_LENGTH,
    fieldErrors
  );
  if (!name && !fieldErrors.name) {
    fieldErrors.name = "리그 이름을 입력해주세요.";
  }

  let visibility: LeagueVisibility = "private";
  if (raw.visibility !== undefined && raw.visibility !== null) {
    if (raw.visibility !== "public" && raw.visibility !== "private") {
      fieldErrors.visibility = "공개 설정은 public 또는 private여야 합니다.";
    } else {
      visibility = raw.visibility;
    }
  }

  const competitionScope: string[] = [];
  if (raw.competitionScope !== undefined && raw.competitionScope !== null) {
    if (!Array.isArray(raw.competitionScope)) {
      fieldErrors.competitionScope = "대회 범위는 배열이어야 합니다.";
    } else if (raw.competitionScope.length > MAX_COMPETITION_SCOPE_ITEMS) {
      fieldErrors.competitionScope = `대회 범위는 최대 ${MAX_COMPETITION_SCOPE_ITEMS}개까지 지정할 수 있습니다.`;
    } else {
      const seen = new Set<string>();
      for (const entry of raw.competitionScope) {
        if (typeof entry !== "string" || !isSupportedCompetitionId(entry)) {
          fieldErrors.competitionScope = "지원하지 않는 대회가 포함되어 있습니다.";
          break;
        }
        const normalized = normalizeCompetitionId(entry);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          competitionScope.push(normalized);
        }
      }
    }
  }

  let maxMembers = DEFAULT_LEAGUE_MAX_MEMBERS;
  if (raw.maxMembers !== undefined && raw.maxMembers !== null) {
    if (
      typeof raw.maxMembers !== "number" ||
      !Number.isInteger(raw.maxMembers) ||
      raw.maxMembers < MIN_LEAGUE_MAX_MEMBERS ||
      raw.maxMembers > MAX_LEAGUE_MAX_MEMBERS
    ) {
      fieldErrors.maxMembers = `최대 인원은 ${MIN_LEAGUE_MAX_MEMBERS}명 이상 ${MAX_LEAGUE_MAX_MEMBERS}명 이하의 정수여야 합니다.`;
    } else {
      maxMembers = raw.maxMembers;
    }
  }

  const startsAt = readIsoDateTime(raw.startsAt, "startsAt", true, fieldErrors);
  const endsAt = readIsoDateTime(raw.endsAt, "endsAt", true, fieldErrors);
  const joinDeadlineRaw = readIsoDateTime(
    raw.joinDeadline,
    "joinDeadline",
    false,
    fieldErrors
  );

  let resolvedJoinDeadline = joinDeadlineRaw ?? startsAt;
  if (startsAt && endsAt && !fieldErrors.joinDeadline) {
    const schedule = validateLeagueSchedule({
      startsAtMs: startsAt.getTime(),
      endsAtMs: endsAt.getTime(),
      joinDeadlineMs: joinDeadlineRaw?.getTime(),
      nowMs: options?.nowMs,
    });
    if (!schedule.ok) {
      fieldErrors[schedule.field] = schedule.message;
    } else {
      resolvedJoinDeadline = new Date(schedule.joinDeadlineMs);
    }
  }

  if (Object.keys(fieldErrors).length > 0 || !name || !startsAt || !endsAt || !resolvedJoinDeadline) {
    const firstMessage =
      fieldErrors.joinDeadline ??
      fieldErrors.endsAt ??
      fieldErrors.competitionScope ??
      "리그 생성 입력 형식이 올바르지 않습니다.";
    return fail(firstMessage, fieldErrors);
  }

  return {
    ok: true,
    data: {
      userId,
      nickname,
      email,
      name,
      visibility,
      competitionScope,
      maxMembers,
      startsAt,
      joinDeadline: resolvedJoinDeadline,
      endsAt,
    },
  };
}

export function parseJoinLeagueBody(
  raw: unknown
): SchemaValidationResult<ParsedJoinLeagueBody> {
  if (!isPlainObject(raw)) {
    return fail("리그 참여 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }

  const fieldErrors: Record<string, string> = {};
  const userId = readOptionalBoundedString(
    raw.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const nickname = readOptionalBoundedString(
    raw.nickname,
    "nickname",
    MAX_NAME_LENGTH,
    fieldErrors
  );
  const email = readOptionalBoundedString(
    raw.email,
    "email",
    MAX_EMAIL_LENGTH,
    fieldErrors
  );
  const leagueId = readOptionalBoundedString(
    raw.leagueId,
    "leagueId",
    MAX_ID_LENGTH,
    fieldErrors
  );

  let inviteCode: string | undefined;
  if (raw.inviteCode !== undefined && raw.inviteCode !== null) {
    if (typeof raw.inviteCode !== "string") {
      fieldErrors.inviteCode = "초대 코드는 문자열이어야 합니다.";
    } else if (raw.inviteCode.trim()) {
      const normalized = normalizeInviteCode(raw.inviteCode);
      if (!isInviteCodeFormat(normalized)) {
        fieldErrors.inviteCode =
          "초대 코드는 6자리 영문 대문자와 숫자 조합이어야 합니다.";
      } else {
        inviteCode = normalized;
      }
    }
  }

  if (!leagueId && !inviteCode && !fieldErrors.leagueId && !fieldErrors.inviteCode) {
    fieldErrors.inviteCode = "초대 코드 또는 리그 ID가 필요합니다.";
  }

  if (Object.keys(fieldErrors).length > 0) {
    return fail("리그 참여 요청 형식이 올바르지 않습니다.", fieldErrors);
  }

  return {
    ok: true,
    data: { userId, nickname, email, leagueId, inviteCode },
  };
}

export function parseKickMemberBody(
  raw: unknown
): SchemaValidationResult<ParsedKickMemberBody> {
  if (!isPlainObject(raw)) {
    return fail("멤버 강퇴 요청 본문은 JSON 객체여야 합니다.", {
      body: "JSON 객체 형식이 필요합니다.",
    });
  }

  const fieldErrors: Record<string, string> = {};
  const userId = readOptionalBoundedString(
    raw.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const targetUserId = readOptionalBoundedString(
    raw.targetUserId,
    "targetUserId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  if (!targetUserId && !fieldErrors.targetUserId) {
    fieldErrors.targetUserId = "강퇴할 사용자 ID가 필요합니다.";
  }

  if (Object.keys(fieldErrors).length > 0 || !targetUserId) {
    return fail("멤버 강퇴 요청 형식이 올바르지 않습니다.", fieldErrors);
  }

  return {
    ok: true,
    data: { userId, targetUserId },
  };
}

export function parseLeaguesGetQuery(input: {
  mine?: string | null;
  userId?: string | null;
  limit?: string | number | null;
}): SchemaValidationResult<ParsedLeaguesGetQuery> {
  const fieldErrors: Record<string, string> = {};
  const rawMine = (input.mine ?? "").trim().toLowerCase();
  let mine = false;
  if (rawMine === "1" || rawMine === "true") {
    mine = true;
  } else if (rawMine !== "" && rawMine !== "0" && rawMine !== "false") {
    fieldErrors.mine = "mine 파라미터는 true, false, 1, 0 중 하나여야 합니다.";
  }

  const userId = readOptionalBoundedString(
    input.userId,
    "userId",
    MAX_ID_LENGTH,
    fieldErrors
  );
  const limit = parseQueryLimit(
    input.limit,
    50,
    MAX_LEAGUES_QUERY_LIMIT,
    fieldErrors
  );

  if (Object.keys(fieldErrors).length > 0) {
    return fail("리그 목록 조회 파라미터 형식이 올바르지 않습니다.", fieldErrors);
  }
  return { ok: true, data: { mine, userId, limit } };
}

export function parseInviteCodeParam(
  raw: unknown
): SchemaValidationResult<string> {
  if (typeof raw !== "string") {
    return fail("유효하지 않은 초대 코드 형식입니다.", {
      code: "초대 코드는 문자열이어야 합니다.",
    });
  }
  const normalized = normalizeInviteCode(raw);
  if (!isInviteCodeFormat(normalized)) {
    return fail("유효하지 않은 초대 코드 형식입니다.", {
      code: "초대 코드는 6자리 영문 대문자와 숫자 조합이어야 합니다.",
    });
  }
  return { ok: true, data: normalized };
}
