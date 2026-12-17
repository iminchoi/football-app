import {
  requireConfiguredSession,
  resolveApiActorFromContext,
  toAuthErrorResponse,
  toValidationErrorResponse,
  type ApiActor,
  type ApiServiceResponse,
  type AuthRequestContext,
} from "../auth/apiAuthService.ts";
import type { FollowRepository } from "../repositories/followRepository.ts";
import type { NotificationRepository } from "../repositories/notificationRepository.ts";
import {
  extractActorHintsFromBody,
  parseFollowTargetQuery,
  parseFollowsPatchBody,
  parseFollowsPostBody,
  parseNotificationsGetQuery,
  parseNotificationsPatchBody,
} from "../validation/apiSchemas.ts";

/**
 * Handlers behind `/api/follows` and `/api/notifications`. Every handler rejects a
 * missing session (401) before reading input, then checks impersonation (403) and
 * input shape (400). Clock overrides exist only for unit tests and are never read
 * from HTTP requests.
 */

/** Creates the `users` row a follow references (foreign key) when it does not exist yet. */
export type EnsureFollowOwner = (actor: ApiActor) => Promise<void>;

/** Actor for query-string requests (`GET`/`DELETE`); a missing demo user id is a 401. */
export function resolveQueryActor(
  auth: AuthRequestContext,
  requestedUserId?: string | null
) {
  return resolveApiActorFromContext({
    authConfigured: auth.authConfigured,
    sessionUser: auth.sessionUser,
    requestedUserId: requestedUserId ?? undefined,
    missingFallbackStatus: 401,
  });
}

/** Actor for JSON-body requests; `null` when the body is not an object. */
export function resolveBodyActor(auth: AuthRequestContext, body: unknown) {
  const hints = extractActorHintsFromBody(body, "userId");
  if (!hints.isObject) return null;
  return resolveApiActorFromContext({
    authConfigured: auth.authConfigured,
    sessionUser: auth.sessionUser,
    requestedUserId: hints.requestedUserId,
    requestedNickname: hints.requestedNickname,
    requestedEmail: hints.requestedEmail,
    missingFallbackStatus: 401,
  });
}

export const NOT_AN_OBJECT_RESPONSE = toValidationErrorResponse({
  code: "INVALID_INPUT",
  message: "요청 본문은 JSON 객체여야 합니다.",
  fieldErrors: { body: "JSON 객체 형식이 필요합니다." },
});

// ---------------------------------------------------------------------------
// Follows (`GET/POST/PATCH/DELETE /api/follows`)
// ---------------------------------------------------------------------------

export async function handleFollowsGet(params: {
  auth: AuthRequestContext;
  repo: FollowRepository;
  requestedUserId?: string | null;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveQueryActor(params.auth, params.requestedUserId);
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const follows = await params.repo.listByUser(resolved.actor.id);
  return {
    status: 200,
    body: { success: true, source: params.repo.kind, follows },
  };
}

export async function handleFollowsPost(params: {
  auth: AuthRequestContext;
  repo: FollowRepository;
  body: unknown;
  ensureOwner?: EnsureFollowOwner;
  /** Internal clock override for deterministic unit tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveBodyActor(params.auth, params.body);
  if (!resolved) return NOT_AN_OBJECT_RESPONSE;
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const parsed = parseFollowsPostBody(params.body);
  if (!parsed.ok) return toValidationErrorResponse(parsed);

  const nowMs = params.nowMs ?? Date.now();
  await params.ensureOwner?.(resolved.actor);

  if (parsed.data.isBatch) {
    const follows = await params.repo.bulkUpsertFollows(
      resolved.actor.id,
      parsed.data.follows,
      nowMs
    );
    return {
      status: 200,
      body: { success: true, source: params.repo.kind, follows },
    };
  }

  const follow = await params.repo.upsertFollow(
    resolved.actor.id,
    parsed.data.follows[0],
    nowMs
  );
  return {
    status: 200,
    body: { success: true, source: params.repo.kind, follow },
  };
}

export async function handleFollowsPatch(params: {
  auth: AuthRequestContext;
  repo: FollowRepository;
  body: unknown;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveBodyActor(params.auth, params.body);
  if (!resolved) return NOT_AN_OBJECT_RESPONSE;
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const parsed = parseFollowsPatchBody(params.body);
  if (!parsed.ok) return toValidationErrorResponse(parsed);

  const updated = await params.repo.updateNotifyMinutes(
    resolved.actor.id,
    parsed.data.notifyMinutesBefore,
    parsed.data.target
  );
  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      notifyMinutesBefore: parsed.data.notifyMinutesBefore,
      updated,
    },
  };
}

export async function handleFollowsDelete(params: {
  auth: AuthRequestContext;
  repo: FollowRepository;
  requestedUserId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveQueryActor(params.auth, params.requestedUserId);
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const parsed = parseFollowTargetQuery({
    targetType: params.targetType,
    targetId: params.targetId,
  });
  if (!parsed.ok) return toValidationErrorResponse(parsed);

  const removed = await params.repo.deleteFollow(resolved.actor.id, parsed.data);
  return {
    status: 200,
    body: { success: true, source: params.repo.kind, removed },
  };
}

// ---------------------------------------------------------------------------
// Notifications (`GET/PATCH /api/notifications`)
// ---------------------------------------------------------------------------

export async function handleNotificationsGet(params: {
  auth: AuthRequestContext;
  repo: NotificationRepository;
  requestedUserId?: string | null;
  limit?: string | number | null;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveQueryActor(params.auth, params.requestedUserId);
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const parsed = parseNotificationsGetQuery({ limit: params.limit });
  if (!parsed.ok) return toValidationErrorResponse(parsed);

  const [notifications, unreadCount] = await Promise.all([
    params.repo.listByUser(resolved.actor.id, parsed.data.limit),
    params.repo.countUnread(resolved.actor.id),
  ]);
  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      notifications,
      unreadCount,
    },
  };
}

export async function handleNotificationsPatch(params: {
  auth: AuthRequestContext;
  repo: NotificationRepository;
  body: unknown;
  /** Internal clock override for deterministic unit tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveBodyActor(params.auth, params.body);
  if (!resolved) return NOT_AN_OBJECT_RESPONSE;
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const parsed = parseNotificationsPatchBody(params.body);
  if (!parsed.ok) return toValidationErrorResponse(parsed);

  const marked = await params.repo.markRead(
    resolved.actor.id,
    parsed.data.ids,
    params.nowMs ?? Date.now()
  );
  const unreadCount = await params.repo.countUnread(resolved.actor.id);
  return {
    status: 200,
    body: { success: true, source: params.repo.kind, marked, unreadCount },
  };
}
