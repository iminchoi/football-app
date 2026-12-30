import {
  requireConfiguredSession,
  resolveApiActorFromContext,
  toAuthErrorResponse,
  toValidationErrorResponse,
  type AuthRequestContext,
} from "../auth/apiAuthService.ts";
import {
  LEAGUE_CREATE_RATE_LIMIT,
  LEAGUE_JOIN_RATE_LIMIT,
  getDefaultRateLimiter,
  type RateLimiter,
} from "../rateLimit.ts";
import { normalizeLedgerUserId } from "../repositories/ledgerRepository.ts";
import type {
  LeagueErrorCode,
  LeagueRepository,
} from "../repositories/leagueRepository.ts";
import type { LeagueWalletValuator } from "./leagueValuationService.ts";
import {
  extractActorHintsFromBody,
  parseCreateLeagueBody,
  parseEntityIdParam,
  parseInviteCodeParam,
  parseJoinLeagueBody,
  parseKickMemberBody,
  parseLeaguesGetQuery,
} from "../validation/apiSchemas.ts";

export interface LeagueApiServiceResponse<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  status: number;
  body: T;
  headers?: Record<string, string>;
}

function leagueFailureStatus(code: LeagueErrorCode): number {
  switch (code) {
    case "INVALID_INPUT":
      return 400;
    case "AUTH_REQUIRED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "UNPROCESSABLE":
      return 422;
  }
}

function isMineRequested(rawMine: string | null | undefined): boolean {
  const cleaned = (rawMine ?? "").trim().toLowerCase();
  return cleaned === "1" || cleaned === "true";
}

function resolveOptionalViewer(params: {
  auth: AuthRequestContext;
  requestedUserId?: string;
}):
  | { ok: true; viewerUserId: string | null }
  | { ok: false; response: LeagueApiServiceResponse } {
  const cleanRequested = (params.requestedUserId ?? "").trim();
  if (params.auth.authConfigured) {
    if (!params.auth.sessionUser) {
      return { ok: true, viewerUserId: null };
    }
    if (
      cleanRequested &&
      normalizeLedgerUserId(cleanRequested) !==
        normalizeLedgerUserId(params.auth.sessionUser.id)
    ) {
      return {
        ok: false,
        response: {
          status: 403,
          body: {
            success: false,
            code: "FORBIDDEN",
            message: "인증된 사용자와 다른 계정으로는 요청할 수 없습니다.",
          },
        },
      };
    }
    return { ok: true, viewerUserId: params.auth.sessionUser.id };
  }
  const notConfigured = requireConfiguredSession(params.auth);
  if (notConfigured) return { ok: false, response: notConfigured };
  return { ok: true, viewerUserId: cleanRequested || null };
}

// ---------------------------------------------------------------------------
// 1. GET /api/leagues (public list, or `mine=1` authenticated list)
// ---------------------------------------------------------------------------

export async function handleLeaguesGet(params: {
  auth: AuthRequestContext;
  repo: LeagueRepository;
  mine?: string | null;
  requestedUserId?: string;
  limit?: string | number | null;
  /** Internal clock override for deterministic tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<LeagueApiServiceResponse> {
  const serverNowMs = params.nowMs ?? Date.now();

  if (isMineRequested(params.mine)) {
    const unauth = requireConfiguredSession(params.auth);
    if (unauth) return unauth;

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

    const parsedQuery = parseLeaguesGetQuery({
      mine: params.mine,
      userId: params.requestedUserId,
      limit: params.limit,
    });
    if (!parsedQuery.ok) {
      return toValidationErrorResponse(parsedQuery);
    }

    const leagues = await params.repo.listMyLeagues(
      resolved.actor.id,
      serverNowMs
    );
    return {
      status: 200,
      body: {
        success: true,
        source: params.repo.kind,
        authSource: resolved.actor.source,
        leagues,
      },
    };
  }

  const parsedQuery = parseLeaguesGetQuery({
    mine: params.mine,
    userId: params.requestedUserId,
    limit: params.limit,
  });
  if (!parsedQuery.ok) {
    return toValidationErrorResponse(parsedQuery);
  }

  const leagues = await params.repo.listPublicLeagues(
    serverNowMs,
    parsedQuery.data.limit
  );
  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      leagues,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. POST /api/leagues
// ---------------------------------------------------------------------------

export async function handleLeaguesPost(params: {
  auth: AuthRequestContext;
  repo: LeagueRepository;
  body: unknown;
  rateLimiter?: RateLimiter;
  /** Internal clock override for deterministic tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<LeagueApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const hints = extractActorHintsFromBody(params.body, "userId");
  if (!hints.isObject) {
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message: "리그 생성 요청 본문은 JSON 객체여야 합니다.",
      fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
    });
  }

  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: hints.requestedUserId,
    requestedNickname: hints.requestedNickname,
    requestedEmail: hints.requestedEmail,
    missingFallbackStatus: 401,
    missingFallbackMessage: "로그인이 필요한 서비스입니다.",
  });
  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const serverNowMs = params.nowMs ?? Date.now();
  const parsedBody = parseCreateLeagueBody(params.body, { nowMs: serverNowMs });
  if (!parsedBody.ok) {
    return toValidationErrorResponse(parsedBody);
  }
  // Public leagues return in a new form; those that exist already go on.
  if (parsedBody.data.visibility === "public") {
    return {
      status: 422,
      body: {
        success: false,
        code: "PUBLIC_LEAGUES_CLOSED",
        message: "공개 리그는 지금 새로 만들 수 없습니다. 비공개 리그로 만들어주세요.",
      },
    };
  }

  const limiter = params.rateLimiter ?? getDefaultRateLimiter();
  const limitDecision = limiter.consume(
    LEAGUE_CREATE_RATE_LIMIT,
    normalizeLedgerUserId(resolved.actor.id),
    serverNowMs
  );
  if (!limitDecision.allowed) {
    return {
      status: 429,
      headers: { "Retry-After": String(limitDecision.retryAfterSec) },
      body: {
        success: false,
        code: "RATE_LIMITED",
        message: limitDecision.message,
        retryAfterSec: limitDecision.retryAfterSec,
      },
    };
  }

  const created = await params.repo.createLeague({
    ownerId: resolved.actor.id,
    ownerNickname: resolved.actor.nickname,
    ownerEmail: resolved.actor.email,
    name: parsedBody.data.name,
    visibility: parsedBody.data.visibility,
    competitionScope: parsedBody.data.competitionScope,
    maxMembers: parsedBody.data.maxMembers,
    startsAt: parsedBody.data.startsAt,
    joinDeadline: parsedBody.data.joinDeadline,
    endsAt: parsedBody.data.endsAt,
    nowMs: serverNowMs,
  });

  if (!created.ok) {
    return {
      status: leagueFailureStatus(created.code),
      body: {
        success: false,
        code: created.code,
        message: created.message,
        source: params.repo.kind,
        authSource: resolved.actor.source,
      },
    };
  }

  return {
    status: 201,
    body: {
      success: true,
      source: params.repo.kind,
      authSource: resolved.actor.source,
      league: created.league,
      walletId: created.walletId,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. POST /api/leagues/join
// ---------------------------------------------------------------------------

export async function handleLeagueJoinPost(params: {
  auth: AuthRequestContext;
  repo: LeagueRepository;
  body: unknown;
  rateLimiter?: RateLimiter;
  /** Internal clock override for deterministic tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<LeagueApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const hints = extractActorHintsFromBody(params.body, "userId");
  if (!hints.isObject) {
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message: "리그 참여 요청 본문은 JSON 객체여야 합니다.",
      fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
    });
  }

  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: hints.requestedUserId,
    requestedNickname: hints.requestedNickname,
    requestedEmail: hints.requestedEmail,
    missingFallbackStatus: 401,
    missingFallbackMessage: "로그인이 필요한 서비스입니다.",
  });
  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedBody = parseJoinLeagueBody(params.body);
  if (!parsedBody.ok) {
    return toValidationErrorResponse(parsedBody);
  }

  const serverNowMs = params.nowMs ?? Date.now();
  const limiter = params.rateLimiter ?? getDefaultRateLimiter();
  const limitDecision = limiter.consume(
    LEAGUE_JOIN_RATE_LIMIT,
    normalizeLedgerUserId(resolved.actor.id),
    serverNowMs
  );
  if (!limitDecision.allowed) {
    return {
      status: 429,
      headers: { "Retry-After": String(limitDecision.retryAfterSec) },
      body: {
        success: false,
        code: "RATE_LIMITED",
        message: limitDecision.message,
        retryAfterSec: limitDecision.retryAfterSec,
      },
    };
  }

  const joined = await params.repo.joinLeague({
    userId: resolved.actor.id,
    nickname: resolved.actor.nickname,
    email: resolved.actor.email,
    leagueId: parsedBody.data.leagueId,
    inviteCode: parsedBody.data.inviteCode,
    nowMs: serverNowMs,
  });

  if (!joined.ok) {
    return {
      status: leagueFailureStatus(joined.code),
      body: {
        success: false,
        code: joined.code,
        message: joined.message,
        source: params.repo.kind,
        authSource: resolved.actor.source,
      },
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      authSource: resolved.actor.source,
      league: joined.league,
      walletId: joined.walletId,
    },
  };
}

// ---------------------------------------------------------------------------
// 4. GET /api/leagues/[id]
// ---------------------------------------------------------------------------

/**
 * League detail with its ranking: live valuation while the league runs, stored
 * final results once it has ended (finalizing first when the cron has not).
 */
export async function handleLeagueDetailGet(params: {
  auth: AuthRequestContext;
  repo: LeagueRepository;
  leagueId: string;
  requestedUserId?: string;
  /** Ranking prices; the repository default is used when omitted. */
  valuator?: LeagueWalletValuator;
  /** Internal clock override for deterministic tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<LeagueApiServiceResponse> {
  const viewer = resolveOptionalViewer({
    auth: params.auth,
    requestedUserId: params.requestedUserId,
  });
  if (!viewer.ok) return viewer.response;

  const parsedId = parseEntityIdParam(params.leagueId, "leagueId");
  if (!parsedId.ok) {
    return toValidationErrorResponse(parsedId);
  }

  const serverNowMs = params.nowMs ?? Date.now();
  const detail = await params.repo.getLeagueDetail(
    parsedId.data,
    viewer.viewerUserId,
    serverNowMs,
    params.valuator
  );
  if (!detail.ok) {
    return {
      status: leagueFailureStatus(detail.code),
      body: {
        success: false,
        code: detail.code,
        message: detail.message,
        source: params.repo.kind,
      },
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      league: detail.league,
    },
  };
}

// ---------------------------------------------------------------------------
// 5. POST /api/leagues/[id]/kick
// ---------------------------------------------------------------------------

export async function handleLeagueKickPost(params: {
  auth: AuthRequestContext;
  repo: LeagueRepository;
  leagueId: string;
  body: unknown;
  /** Internal clock override for deterministic tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<LeagueApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const hints = extractActorHintsFromBody(params.body, "userId");
  if (!hints.isObject) {
    return toValidationErrorResponse({
      code: "INVALID_INPUT",
      message: "멤버 강퇴 요청 본문은 JSON 객체여야 합니다.",
      fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
    });
  }

  const resolved = resolveApiActorFromContext({
    authConfigured: params.auth.authConfigured,
    sessionUser: params.auth.sessionUser,
    requestedUserId: hints.requestedUserId,
    missingFallbackStatus: 401,
    missingFallbackMessage: "로그인이 필요한 서비스입니다.",
  });
  if (!resolved.ok) {
    return toAuthErrorResponse(resolved);
  }

  const parsedId = parseEntityIdParam(params.leagueId, "leagueId");
  if (!parsedId.ok) {
    return toValidationErrorResponse(parsedId);
  }

  const parsedBody = parseKickMemberBody(params.body);
  if (!parsedBody.ok) {
    return toValidationErrorResponse(parsedBody);
  }

  const serverNowMs = params.nowMs ?? Date.now();
  const kicked = await params.repo.kickMember({
    leagueId: parsedId.data,
    actorId: resolved.actor.id,
    targetUserId: parsedBody.data.targetUserId,
    nowMs: serverNowMs,
  });

  if (!kicked.ok) {
    return {
      status: leagueFailureStatus(kicked.code),
      body: {
        success: false,
        code: kicked.code,
        message: kicked.message,
        source: params.repo.kind,
        authSource: resolved.actor.source,
      },
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      authSource: resolved.actor.source,
      leagueId: kicked.leagueId,
      kickedUserId: kicked.kickedUserId,
      walletId: kicked.walletId,
      kickedAt: kicked.kickedAt,
    },
  };
}

// ---------------------------------------------------------------------------
// 6. GET /api/leagues/invite/[code]
// ---------------------------------------------------------------------------

export async function handleLeagueInvitePreviewGet(params: {
  auth: AuthRequestContext;
  repo: LeagueRepository;
  inviteCode: string;
  requestedUserId?: string;
  /** Internal clock override for deterministic tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<LeagueApiServiceResponse> {
  const viewer = resolveOptionalViewer({
    auth: params.auth,
    requestedUserId: params.requestedUserId,
  });
  if (!viewer.ok) return viewer.response;

  const parsedCode = parseInviteCodeParam(params.inviteCode);
  if (!parsedCode.ok) {
    return toValidationErrorResponse(parsedCode);
  }

  const serverNowMs = params.nowMs ?? Date.now();
  const preview = await params.repo.getLeagueInvitePreview(
    parsedCode.data,
    viewer.viewerUserId,
    serverNowMs
  );
  if (!preview.ok) {
    return {
      status: leagueFailureStatus(preview.code),
      body: {
        success: false,
        code: preview.code,
        message: preview.message,
        source: params.repo.kind,
      },
    };
  }

  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      league: preview.preview,
    },
  };
}

// ---------------------------------------------------------------------------
// 7. GET /api/leagues/badges
// ---------------------------------------------------------------------------

/** The caller's top-3 league badges, newest first. Session check (401) runs before input. */
export async function handleUserBadgesGet(params: {
  auth: AuthRequestContext;
  repo: LeagueRepository;
  requestedUserId?: string;
}): Promise<LeagueApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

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

  const badges = await params.repo.listUserBadges(resolved.actor.id);
  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      authSource: resolved.actor.source,
      badges,
    },
  };
}
