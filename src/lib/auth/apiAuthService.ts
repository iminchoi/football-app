import type { AuthenticatedUser } from "../supabase/config.ts";
import {
  INITIAL_SEED_CASH,
  WalletAccessError,
  normalizeLedgerUserId,
  type LedgerRepository,
  type OrderErrorCode,
} from "../repositories/ledgerRepository.ts";
import type { SquadFeedRepository } from "../repositories/squadFeedRepository.ts";
import type { OrderPriceVerifier } from "../orders/orderPriceVerifier.ts";
import { validateTradeOrder } from "../orderGate.ts";
import {
  createOrderSchema,
  extractActorHintsFromBody,
  parseEntityIdParam,
  parseOrdersGetQuery,
  parsePortfolioGetQuery,
  parsePortfolioPostBody,
  parseSquadCommentCreateBody,
  parseSquadPostCreateBody,
  type ParsedOrdersPostBody,
  type PortfolioAction,
} from "../validation/apiSchemas.ts";

export interface ApiActor {
  id: string;
  email?: string;
  nickname?: string;
  role: "user" | "admin";
  source: "supabase_session" | "fallback";
}

export type ResolveApiActorResult =
  | { ok: true; actor: ApiActor }
  | {
      ok: false;
      status: 400 | 401 | 403 | 503;
      code:
        | "AUTH_REQUIRED"
        | "FORBIDDEN"
        | "INVALID_INPUT"
        | "AUTH_NOT_CONFIGURED";
      message: string;
    };

export interface AuthRequestContext {
  authConfigured: boolean;
  sessionUser: AuthenticatedUser | null;
}

export interface ApiServiceResponse<T extends Record<string, unknown> = Record<string, unknown>> {
  status: number;
  body: T;
}

const AUTH_NOT_CONFIGURED = {
  ok: false,
  status: 503,
  code: "AUTH_NOT_CONFIGURED",
  message: "인증 서비스가 설정되지 않았습니다.",
} as const;

/**
 * True when the Vercel production deployment runs without Supabase Auth. The
 * client-supplied user id fallback is for local use only, so requests must fail
 * there instead of trusting it.
 */
function isAuthMissingInProduction(authConfigured: boolean): boolean {
  return !authConfigured && process.env.VERCEL_ENV === "production";
}

/**
 * Resolve the authoritative acting user for an API call:
 * - When Supabase Auth is configured:
 *   - Requires a valid server-verified `sessionUser` (401 otherwise; ignores client `requestedUserId`).
 *   - Rejects any client-supplied `requestedUserId` that targets a different account (403 FORBIDDEN).
 *   - Always binds mutations/reads to `sessionUser.id`.
 * - When Supabase Auth is NOT configured on Vercel production: always 503 AUTH_NOT_CONFIGURED.
 * - When Supabase Auth is NOT configured elsewhere (local/offline/test fallback):
 *   - Uses `requestedUserId` cleanly while preserving downstream ownership checks.
 */
export function resolveApiActorFromContext(params: {
  authConfigured: boolean;
  sessionUser: AuthenticatedUser | null;
  requestedUserId?: string;
  requestedNickname?: string;
  requestedEmail?: string;
  missingFallbackStatus?: 400 | 401;
  missingFallbackMessage?: string;
}): ResolveApiActorResult {
  const cleanRequestedId = (params.requestedUserId ?? "").trim();

  if (params.authConfigured) {
    if (!params.sessionUser) {
      return {
        ok: false,
        status: 401,
        code: "AUTH_REQUIRED",
        message: "로그인이 필요한 서비스입니다.",
      };
    }

    if (
      cleanRequestedId &&
      normalizeLedgerUserId(cleanRequestedId) !==
        normalizeLedgerUserId(params.sessionUser.id)
    ) {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN",
        message: "인증된 사용자와 다른 계정으로는 요청할 수 없습니다.",
      };
    }

    return {
      ok: true,
      actor: {
        id: params.sessionUser.id,
        email: params.sessionUser.email,
        nickname: params.sessionUser.nickname,
        role: params.sessionUser.role,
        source: "supabase_session",
      },
    };
  }

  if (isAuthMissingInProduction(params.authConfigured)) {
    return AUTH_NOT_CONFIGURED;
  }

  if (!cleanRequestedId) {
    const status = params.missingFallbackStatus ?? 401;
    return {
      ok: false,
      status,
      code: status === 400 ? "INVALID_INPUT" : "AUTH_REQUIRED",
      message:
        params.missingFallbackMessage ?? "로그인이 필요한 서비스입니다.",
    };
  }

  return {
    ok: true,
    actor: {
      id: cleanRequestedId,
      email: params.requestedEmail?.trim() || undefined,
      nickname: params.requestedNickname?.trim() || undefined,
      role:
        normalizeLedgerUserId(cleanRequestedId) === "admin" ? "admin" : "user",
      source: "fallback",
    },
  };
}

export function toAuthErrorResponse(
  resolved: Extract<ResolveApiActorResult, { ok: false }>
): ApiServiceResponse {
  return {
    status: resolved.status,
    body: {
      success: false,
      code: resolved.code,
      message: resolved.message,
    },
  };
}

/** 401 without a session, or 503 when Vercel production has no Supabase Auth; `null` to proceed. */
export function requireConfiguredSession(
  auth: AuthRequestContext
): ApiServiceResponse | null {
  if (isAuthMissingInProduction(auth.authConfigured)) {
    return toAuthErrorResponse(AUTH_NOT_CONFIGURED);
  }
  if (auth.authConfigured && !auth.sessionUser) {
    return {
      status: 401,
      body: {
        success: false,
        code: "AUTH_REQUIRED",
        message: "로그인이 필요한 서비스입니다.",
      },
    };
  }
  return null;
}

export function toValidationErrorResponse(error: {
  code: "INVALID_INPUT";
  message: string;
  fieldErrors: Record<string, string>;
}): ApiServiceResponse {
  return {
    status: 400,
    body: {
      success: false,
      code: error.code,
      message: error.message,
      fieldErrors: error.fieldErrors,
    },
  };
}

function deleteFailureStatus(code?: string): number {
  if (code === "NOT_FOUND") return 404;
  if (code === "FORBIDDEN") return 403;
  return 400;
}

/** HTTP status of a failed order or idempotent replay. */
function orderFailureStatus(code?: OrderErrorCode): number {
  switch (code) {
    case "INVALID_INPUT":
      return 400;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    default:
      return 422;
  }
}

function toWalletAccessErrorResponse(
  err: WalletAccessError,
  repoKind: LedgerRepository["kind"],
  actor: ApiActor
): ApiServiceResponse {
  return {
    status: err.code === "FORBIDDEN" ? 403 : 404,
    body: {
      success: false,
      code: err.code,
      message: err.message,
      source: repoKind,
      authSource: actor.source,
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Portfolio API Service (`GET/POST /api/portfolio`)
// ---------------------------------------------------------------------------

export async function handlePortfolioGet(params: {
  auth: AuthRequestContext;
  repo: LedgerRepository;
  requestedUserId?: string;
  /** Wallet to read; absent means the actor's default wallet. */
  requestedWalletId?: string;
  requestedNickname?: string;
  requestedEmail?: string;
  limit?: number | string | null;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  // Order: 401 session -> 403 impersonation -> 400 query -> 403/404 wallet ownership.
  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: params.requestedUserId,
    requestedNickname: params.requestedNickname,
    requestedEmail: params.requestedEmail,
    missingFallbackStatus: 400,
    missingFallbackMessage: "userId 파라미터가 필요합니다.",
  });

  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedQuery = parsePortfolioGetQuery({
    userId: params.requestedUserId,
    walletId: params.requestedWalletId,
    nickname: params.requestedNickname,
    email: params.requestedEmail,
    limit: params.limit,
  });
  if (!parsedQuery.ok) {
    return toValidationErrorResponse(parsedQuery);
  }

  let portfolio;
  try {
    portfolio = await params.repo.getPortfolio(resolved.actor.id, {
      nickname: resolved.actor.nickname,
      email: resolved.actor.email,
      autoCreate: true,
      limit: parsedQuery.data.limit,
      walletId: parsedQuery.data.walletId,
    });
  } catch (err: unknown) {
    if (err instanceof WalletAccessError) {
      return toWalletAccessErrorResponse(err, params.repo.kind, resolved.actor);
    }
    throw err;
  }

  if (!portfolio) {
    return {
      status: 404,
      body: {
        success: false,
        message: "포트폴리오 정보를 불러올 수 없습니다.",
      },
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      authSource: resolved.actor.source,
      ...portfolio,
    },
  };
}

export async function handlePortfolioPost(params: {
  auth: AuthRequestContext;
  repo: LedgerRepository;
  body?: unknown;
  action?: PortfolioAction;
  requestedUserId?: string;
  requestedNickname?: string;
  requestedEmail?: string;
  amount?: number;
  nodeEnv?: string;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const rawBody: unknown =
    params.body !== undefined
      ? params.body
      : {
          action: params.action,
          userId: params.requestedUserId,
          nickname: params.requestedNickname,
          email: params.requestedEmail,
          amount: params.amount,
        };

  const hints = extractActorHintsFromBody(rawBody, "userId");
  if (!hints.isObject) {
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message: "포트폴리오 요청 본문은 JSON 객체여야 합니다.",
      fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
    });
  }

  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: hints.requestedUserId,
    requestedNickname: hints.requestedNickname,
    requestedEmail: hints.requestedEmail,
    missingFallbackStatus: 400,
    missingFallbackMessage: "userId가 필요합니다.",
  });

  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedBody = parsePortfolioPostBody(rawBody);
  if (!parsedBody.ok) {
    return toValidationErrorResponse(parsedBody);
  }

  const action = parsedBody.data.action;
  const envName = params.nodeEnv ?? process.env.NODE_ENV;

  if (action === "INIT_USER") {
    const portfolio = await params.repo.getPortfolio(resolved.actor.id, {
      nickname: resolved.actor.nickname,
      email: resolved.actor.email,
      autoCreate: true,
    });
    return {
      status: 200,
      body: {
        success: true,
        source: params.repo.kind,
        authSource: resolved.actor.source,
        ...portfolio,
      },
    };
  }

  if (action === "ADMIN_TOPUP") {
    if (envName === "production") {
      return {
        status: 403,
        body: {
          success: false,
          code: "FORBIDDEN",
          message: "운영 환경에서는 관리자 충전을 사용할 수 없습니다.",
        },
      };
    }
    if (
      resolved.actor.source === "supabase_session" &&
      resolved.actor.role !== "admin"
    ) {
      return {
        status: 403,
        body: {
          success: false,
          code: "FORBIDDEN",
          message: "관리자 권한이 필요합니다.",
        },
      };
    }
    const delta = parsedBody.data.amount ?? 1_000_000;
    const user = await params.repo.adjustCash({
      userId: resolved.actor.id,
      delta,
      nickname: resolved.actor.nickname,
      email: resolved.actor.email,
    });
    return {
      status: 200,
      body: {
        success: true,
        source: params.repo.kind,
        authSource: resolved.actor.source,
        user,
        cashBalance: user.cashBalance,
      },
    };
  }

  const portfolio = await params.repo.resetUser({
    userId: resolved.actor.id,
    initialCash: INITIAL_SEED_CASH,
    nickname: resolved.actor.nickname,
    email: resolved.actor.email,
  });
  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      authSource: resolved.actor.source,
      ...portfolio,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Orders API Service (`GET/POST /api/orders`)
// ---------------------------------------------------------------------------

export async function handleOrdersGet(params: {
  auth: AuthRequestContext;
  repo: LedgerRepository;
  requestedUserId?: string;
  /** Wallet to read; absent means the actor's default wallet. */
  requestedWalletId?: string;
  limit?: number | string | null;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  // Order: 401 session -> 403 impersonation -> 400 query -> 403/404 wallet ownership.
  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: params.requestedUserId,
    missingFallbackStatus: 400,
    missingFallbackMessage: "userId 파라미터가 필요합니다.",
  });

  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedQuery = parseOrdersGetQuery({
    userId: params.requestedUserId,
    walletId: params.requestedWalletId,
    limit: params.limit,
  });
  if (!parsedQuery.ok) {
    return toValidationErrorResponse(parsedQuery);
  }

  let portfolio;
  try {
    portfolio = await params.repo.getPortfolio(resolved.actor.id, {
      nickname: resolved.actor.nickname,
      email: resolved.actor.email,
      autoCreate: true,
      limit: parsedQuery.data.limit,
      walletId: parsedQuery.data.walletId,
    });
  } catch (err: unknown) {
    if (err instanceof WalletAccessError) {
      return toWalletAccessErrorResponse(err, params.repo.kind, resolved.actor);
    }
    throw err;
  }

  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      authSource: resolved.actor.source,
      ...(portfolio ? { walletId: portfolio.walletId } : {}),
      cashBalance: portfolio?.cashBalance ?? 0,
      entries: portfolio?.entries ?? [],
    },
  };
}

export async function handleOrdersPost(params: {
  auth: AuthRequestContext;
  repo: LedgerRepository;
  body: unknown;
  priceVerifier?: OrderPriceVerifier;
  /** Internal clock override for deterministic unit tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const hints = extractActorHintsFromBody(params.body, "userId");
  if (!hints.isObject) {
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message: "주문 요청 본문은 JSON 객체여야 합니다.",
      fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
    });
  }

  const parsedBody = createOrderSchema.safeParse(params.body);

  // When auth is configured, always check 401/403 impersonation BEFORE 400 schema errors.
  if (params.auth.authConfigured) {
    const resolved = resolveApiActorFromContext({
      authConfigured: params.auth.authConfigured,
      sessionUser: params.auth.sessionUser,
      requestedUserId: hints.requestedUserId,
      requestedNickname: hints.requestedNickname,
      requestedEmail: hints.requestedEmail,
      missingFallbackStatus: 400,
      missingFallbackMessage:
        "필수 주문 파라미터가 누락되었거나 형식이 올바르지 않습니다.",
    });
    if (!resolved.ok) {
      return toAuthErrorResponse(resolved);
    }
    if (!parsedBody.ok) {
      return toValidationErrorResponse(parsedBody);
    }

    return executeValidatedOrderPost({
      actor: resolved.actor,
      parsedOrder: parsedBody.data,
      repo: params.repo,
      priceVerifier: params.priceVerifier,
      nowMs: params.nowMs,
    });
  }

  // Offline/fallback mode (`authConfigured: false`): include `userId` in standard `fieldErrors`
  if (!hints.requestedUserId || !parsedBody.ok) {
    const mergedFieldErrors: Record<string, string> = {
      ...(parsedBody.ok ? {} : parsedBody.fieldErrors),
    };
    if (!hints.requestedUserId && !mergedFieldErrors.userId) {
      mergedFieldErrors.userId = "userId가 필요합니다.";
    }
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message:
        "필수 주문 파라미터가 누락되었거나 형식이 올바르지 않습니다.",
      fieldErrors: mergedFieldErrors,
    });
  }

  const resolvedFallback = resolveApiActorFromContext({
    authConfigured: false,
    sessionUser: null,
    requestedUserId: hints.requestedUserId,
    requestedNickname: hints.requestedNickname,
    requestedEmail: hints.requestedEmail,
    missingFallbackStatus: 400,
    missingFallbackMessage:
      "필수 주문 파라미터가 누락되었거나 형식이 올바르지 않습니다.",
  });
  if (!resolvedFallback.ok) {
    return toAuthErrorResponse(resolvedFallback);
  }

  return executeValidatedOrderPost({
    actor: resolvedFallback.actor,
    parsedOrder: parsedBody.data,
    repo: params.repo,
    priceVerifier: params.priceVerifier,
    nowMs: params.nowMs,
  });
}

async function executeValidatedOrderPost(params: {
  actor: ApiActor;
  parsedOrder: ParsedOrdersPostBody;
  repo: LedgerRepository;
  priceVerifier?: OrderPriceVerifier;
  nowMs?: number;
}): Promise<ApiServiceResponse> {
  const { actor, parsedOrder, repo } = params;

  // 1. Wallet ownership (403/404) and idempotent replay before price verification / DB transaction lock
  if (repo.findOrderByIdempotencyKey) {
    const existingReplay = await repo.findOrderByIdempotencyKey({
      userId: actor.id,
      walletId: parsedOrder.walletId,
      idempotencyKey: parsedOrder.idempotencyKey,
      playerId: parsedOrder.playerId,
      side: parsedOrder.side,
      quantity: parsedOrder.quantity,
      playerName: parsedOrder.playerName,
    });
    if (existingReplay) {
      return {
        status: existingReplay.success
          ? 200
          : orderFailureStatus(existingReplay.code),
        body: {
          ...existingReplay,
          source: repo.kind,
          authSource: actor.source,
        },
      };
    }
  }

  // 2. Server-authoritative match & price verification
  const serverNowMs = params.nowMs ?? Date.now();
  let effectiveMatchStatus = parsedOrder.matchStatus;
  let effectiveBasePrice = parsedOrder.basePrice;
  let effectiveCurrentPrice = parsedOrder.currentPrice;
  let effectiveLastMajorEventAt = parsedOrder.lastMajorEventAt;
  let isPriceFinal: boolean | undefined;
  let verifiedLeagueId: string | undefined;
  let priceSource: string | undefined;
  let playerId = parsedOrder.playerId;

  if (params.priceVerifier) {
    const verification = await params.priceVerifier.verify({
      playerId: parsedOrder.playerId,
      playerName: parsedOrder.playerName,
      teamShort: parsedOrder.teamShort,
      matchStatus: parsedOrder.matchStatus,
      basePrice: parsedOrder.basePrice,
      currentPrice: parsedOrder.currentPrice,
      lastMajorEventAt: parsedOrder.lastMajorEventAt,
      matchContext: parsedOrder.matchContext,
      nowMs: serverNowMs,
    });

    if (!verification.ok) {
      return {
        status: verification.status,
        body: {
          success: false,
          code: verification.code,
          message: verification.message,
          ...(verification.executedPrice !== undefined
            ? { executedPrice: verification.executedPrice }
            : {}),
          source: repo.kind,
          authSource: actor.source,
        },
      };
    }

    effectiveMatchStatus = verification.matchStatus;
    effectiveBasePrice = verification.basePrice;
    effectiveCurrentPrice = verification.currentPrice;
    effectiveLastMajorEventAt = verification.lastMajorEventAt;
    isPriceFinal = verification.isPriceFinal;
    verifiedLeagueId = verification.verifiedLeagueId;
    priceSource = verification.priceSource;
    playerId = verification.canonicalPlayerId;
  }

  // 3. Pre-transaction orderGate guard (before the FOR UPDATE locks)
  const preTxGate = validateTradeOrder({
    side: parsedOrder.side,
    matchStatus: effectiveMatchStatus,
    basePrice: effectiveBasePrice,
    currentPrice: effectiveCurrentPrice,
    quantity: parsedOrder.quantity,
    cash: Number.MAX_SAFE_INTEGER,
    holdingQuantity: Number.MAX_SAFE_INTEGER,
    lastMajorEventAt: effectiveLastMajorEventAt,
    isPriceFinal,
    nowMs: serverNowMs,
  });
  if (!preTxGate.allowed) {
    return {
      status: 422,
      body: {
        success: false,
        code: "ORDER_GATE_REJECTED",
        message: preTxGate.message ?? "주문을 실행할 수 없습니다.",
        executedPrice: preTxGate.executedPrice,
        source: repo.kind,
        authSource: actor.source,
        ...(priceSource ? { priceSource } : {}),
      },
    };
  }

  // 4. Transactional ledger execution (atomic FOR UPDATE lock + idempotency + balance/holdings check)
  const result = await repo.executeOrder({
    userId: actor.id,
    walletId: parsedOrder.walletId,
    nickname: actor.nickname,
    email: actor.email,
    idempotencyKey: parsedOrder.idempotencyKey,
    side: parsedOrder.side,
    playerId,
    playerName: parsedOrder.playerName,
    teamShort: parsedOrder.teamShort,
    quantity: parsedOrder.quantity,
    matchStatus: effectiveMatchStatus,
    basePrice: effectiveBasePrice,
    currentPrice: effectiveCurrentPrice,
    lastMajorEventAt: effectiveLastMajorEventAt,
    isPriceFinal,
    matchContext: parsedOrder.matchContext,
    verifiedLeagueId,
    nowMs: serverNowMs,
  });

  if (!result.success) {
    return {
      status: orderFailureStatus(result.code),
      body: {
        ...result,
        source: repo.kind,
        authSource: actor.source,
        ...(priceSource ? { priceSource } : {}),
      },
    };
  }

  return {
    status: 200,
    body: {
      ...result,
      source: repo.kind,
      authSource: actor.source,
      ...(priceSource ? { priceSource } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Squad Feed & Comments API Service
// ---------------------------------------------------------------------------

export async function handleSquadPostCreate(params: {
  auth: AuthRequestContext;
  repo: SquadFeedRepository;
  body: unknown;
  /** Internal clock override for deterministic unit tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const hints = extractActorHintsFromBody(params.body, "authorId");
  if (!hints.isObject) {
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message: "스쿼드 발행 요청 본문은 JSON 객체여야 합니다.",
      fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
    });
  }

  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: hints.requestedUserId,
    requestedNickname: hints.requestedNickname,
    missingFallbackStatus: 401,
    missingFallbackMessage: "로그인이 필요한 서비스입니다.",
  });

  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedBody = parseSquadPostCreateBody(params.body);
  if (!parsedBody.ok) {
    return toValidationErrorResponse(parsedBody);
  }

  const result = await params.repo.createPost({
    authorId: resolved.actor.id,
    authorName: resolved.actor.nickname ?? resolved.actor.id,
    title: parsedBody.data.title,
    description: parsedBody.data.description,
    formation: parsedBody.data.formation,
    slots: parsedBody.data.slots,
    nowMs: params.nowMs ?? Date.now(),
  });

  if (!result.success) {
    const status = result.code === "AUTH_REQUIRED" ? 401 : 422;
    return {
      status,
      body: {
        ...result,
        source: params.repo.kind,
        authSource: resolved.actor.source,
      },
    };
  }

  return {
    status: 201,
    body: {
      ...result,
      source: params.repo.kind,
      authSource: resolved.actor.source,
    },
  };
}

export async function handleSquadPostDelete(params: {
  auth: AuthRequestContext;
  repo: SquadFeedRepository;
  postId: string;
  requestedUserId?: string;
}): Promise<ApiServiceResponse> {
  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: params.requestedUserId,
    missingFallbackStatus: 401,
    missingFallbackMessage: "로그인이 필요한 서비스입니다.",
  });

  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedPostId = parseEntityIdParam(params.postId, "postId");
  if (!parsedPostId.ok) {
    return toValidationErrorResponse(parsedPostId);
  }

  const result = await params.repo.deletePost({
    postId: parsedPostId.data,
    requesterId: resolved.actor.id,
  });

  if (!result.success) {
    return {
      status: deleteFailureStatus(result.code),
      body: {
        ...result,
        source: params.repo.kind,
        authSource: resolved.actor.source,
      },
    };
  }

  return {
    status: 200,
    body: {
      ...result,
      source: params.repo.kind,
      authSource: resolved.actor.source,
    },
  };
}

export async function handleSquadCommentCreate(params: {
  auth: AuthRequestContext;
  repo: SquadFeedRepository;
  postId: string;
  body: unknown;
  /** Internal clock override for deterministic unit tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const hints = extractActorHintsFromBody(params.body, "authorId");
  if (!hints.isObject) {
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message: "코멘트 요청 본문은 JSON 객체여야 합니다.",
      fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
    });
  }

  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: hints.requestedUserId,
    requestedNickname: hints.requestedNickname,
    missingFallbackStatus: 401,
    missingFallbackMessage: "로그인 후 코멘트를 작성할 수 있습니다.",
  });

  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedPostId = parseEntityIdParam(params.postId, "postId");
  if (!parsedPostId.ok) {
    return toValidationErrorResponse(parsedPostId);
  }

  const parsedBody = parseSquadCommentCreateBody(params.body);
  if (!parsedBody.ok) {
    return toValidationErrorResponse(parsedBody);
  }

  const result = await params.repo.addComment({
    postId: parsedPostId.data,
    authorId: resolved.actor.id,
    authorName: resolved.actor.nickname ?? resolved.actor.id,
    content: parsedBody.data.content,
    nowMs: params.nowMs ?? Date.now(),
  });

  if (!result.success) {
    const status =
      result.code === "NOT_FOUND"
        ? 404
        : result.code === "AUTH_REQUIRED"
        ? 401
        : 400;
    return {
      status,
      body: {
        ...result,
        source: params.repo.kind,
        authSource: resolved.actor.source,
      },
    };
  }

  return {
    status: 201,
    body: {
      ...result,
      source: params.repo.kind,
      authSource: resolved.actor.source,
    },
  };
}

export async function handleSquadCommentDelete(params: {
  auth: AuthRequestContext;
  repo: SquadFeedRepository;
  postId: string;
  commentId: string;
  requestedUserId?: string;
}): Promise<ApiServiceResponse> {
  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: params.requestedUserId,
    missingFallbackStatus: 401,
    missingFallbackMessage: "로그인이 필요한 서비스입니다.",
  });

  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedPostId = parseEntityIdParam(params.postId, "postId");
  if (!parsedPostId.ok) {
    return toValidationErrorResponse(parsedPostId);
  }

  const parsedCommentId = parseEntityIdParam(params.commentId, "commentId");
  if (!parsedCommentId.ok) {
    return toValidationErrorResponse(parsedCommentId);
  }

  const result = await params.repo.deleteComment({
    postId: parsedPostId.data,
    commentId: parsedCommentId.data,
    requesterId: resolved.actor.id,
  });

  if (!result.success) {
    return {
      status: deleteFailureStatus(result.code),
      body: {
        ...result,
        source: params.repo.kind,
        authSource: resolved.actor.source,
      },
    };
  }

  return {
    status: 200,
    body: {
      ...result,
      source: params.repo.kind,
      authSource: resolved.actor.source,
    },
  };
}
