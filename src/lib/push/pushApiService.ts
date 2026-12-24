import { createHash, timingSafeEqual } from "node:crypto";
import {
  requireConfiguredSession,
  toAuthErrorResponse,
  toValidationErrorResponse,
  type ApiActor,
  type ApiServiceResponse,
  type AuthRequestContext,
} from "../auth/apiAuthService.ts";
import {
  NOT_AN_OBJECT_RESPONSE,
  resolveBodyActor,
  resolveQueryActor,
} from "../follow/followApiService.ts";
import type { LeagueFinalizationSummary } from "../leagues.ts";
import type { PushSubscriptionRepository } from "../repositories/pushSubscriptionRepository.ts";
import {
  parsePushEndpointQuery,
  parsePushSubscriptionPostBody,
} from "../validation/apiSchemas.ts";
import type { KickoffDispatchSummary } from "./kickoffNotificationService.ts";
import type { WebPushConfig } from "./webPushService.ts";

/**
 * Handlers behind `/api/push/subscriptions` and `/api/cron/kickoff-notifications`.
 * Subscription handlers reject a missing session (401) before reading input,
 * then check impersonation (403) and input shape (400).
 */

/** Creates the `users` row a subscription references (foreign key) when it does not exist yet. */
export type EnsurePushOwner = (actor: ApiActor) => Promise<void>;

export async function handlePushSubscriptionsGet(params: {
  auth: AuthRequestContext;
  repo: PushSubscriptionRepository;
  webPushConfig: WebPushConfig | null;
  requestedUserId?: string | null;
  /** This browser's endpoint; when given, `subscribed` tells whether it belongs to the caller. */
  endpoint?: string | null;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveQueryActor(params.auth, params.requestedUserId);
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  let endpoint: string | null = null;
  if (params.endpoint) {
    const parsed = parsePushEndpointQuery({ endpoint: params.endpoint });
    if (!parsed.ok) return toValidationErrorResponse(parsed);
    endpoint = parsed.data.endpoint;
  }

  const subscriptions = await params.repo.listByUser(resolved.actor.id);
  return {
    status: 200,
    body: {
      success: true,
      source: params.repo.kind,
      pushEnabled: params.webPushConfig !== null,
      vapidPublicKey: params.webPushConfig?.publicKey ?? null,
      subscriptionCount: subscriptions.length,
      subscribed:
        endpoint !== null && subscriptions.some((s) => s.endpoint === endpoint),
    },
  };
}

export async function handlePushSubscriptionsPost(params: {
  auth: AuthRequestContext;
  repo: PushSubscriptionRepository;
  webPushConfig: WebPushConfig | null;
  body: unknown;
  ensureOwner?: EnsurePushOwner;
  /** Internal clock override for deterministic unit tests; never wired from HTTP requests. */
  nowMs?: number;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveBodyActor(params.auth, params.body);
  if (!resolved) return NOT_AN_OBJECT_RESPONSE;
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const parsed = parsePushSubscriptionPostBody(params.body);
  if (!parsed.ok) return toValidationErrorResponse(parsed);

  if (!params.webPushConfig) {
    return {
      status: 503,
      body: {
        success: false,
        code: "PUSH_NOT_CONFIGURED",
        message: "서버의 웹 푸시 설정이 아직 준비되지 않았습니다.",
      },
    };
  }

  await params.ensureOwner?.(resolved.actor);
  await params.repo.upsertSubscription(
    resolved.actor.id,
    parsed.data,
    params.nowMs ?? Date.now()
  );
  return {
    status: 200,
    body: { success: true, source: params.repo.kind, subscribed: true },
  };
}

export async function handlePushSubscriptionsDelete(params: {
  auth: AuthRequestContext;
  repo: PushSubscriptionRepository;
  requestedUserId?: string | null;
  endpoint?: string | null;
}): Promise<ApiServiceResponse> {
  const unauth = requireConfiguredSession(params.auth);
  if (unauth) return unauth;

  const resolved = resolveQueryActor(params.auth, params.requestedUserId);
  if (!resolved.ok) return toAuthErrorResponse(resolved);

  const parsed = parsePushEndpointQuery({ endpoint: params.endpoint });
  if (!parsed.ok) return toValidationErrorResponse(parsed);

  const removed = await params.repo.deleteByUserAndEndpoint(
    resolved.actor.id,
    parsed.data.endpoint
  );
  return {
    status: 200,
    body: { success: true, source: params.repo.kind, removed },
  };
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time check of `Authorization: Bearer <CRON_SECRET>` (the header Vercel
 * Cron sends). Both sides are hashed first so their lengths always match.
 */
export function isAuthorizedCronRequest(
  authorizationHeader: string | null | undefined,
  cronSecret: string
): boolean {
  const expected = sha256(`Bearer ${cronSecret}`);
  const received = sha256(authorizationHeader ?? "");
  return timingSafeEqual(expected, received);
}

/**
 * Cron entry point: kickoff reminders, plus league finalization when
 * `finalizeLeagues` is given. With it, each job runs in its own try/catch so a
 * failure in one never skips the other; the response is 500 when either job
 * failed, and still reports the job that succeeded. Without it, the response
 * is exactly the reminder summary.
 */
export async function handleKickoffCronRequest(params: {
  authorizationHeader: string | null | undefined;
  cronSecret: string | undefined;
  run: () => Promise<KickoffDispatchSummary>;
  finalizeLeagues?: () => Promise<LeagueFinalizationSummary>;
}): Promise<ApiServiceResponse> {
  const secret = (params.cronSecret ?? "").trim();
  if (!secret) {
    return {
      status: 503,
      body: {
        success: false,
        code: "CRON_NOT_CONFIGURED",
        message: "알림 예약 작업이 아직 설정되지 않았습니다.",
      },
    };
  }
  if (!isAuthorizedCronRequest(params.authorizationHeader, secret)) {
    return {
      status: 401,
      body: {
        success: false,
        code: "UNAUTHORIZED",
        message: "인증되지 않은 요청입니다.",
      },
    };
  }
  if (!params.finalizeLeagues) {
    const summary = await params.run();
    return { status: 200, body: { success: true, ...summary } };
  }

  const failedJobs: string[] = [];
  let kickoffSummary: KickoffDispatchSummary | null = null;
  try {
    kickoffSummary = await params.run();
  } catch (err) {
    console.error("[/api/cron/kickoff-notifications] kickoffNotifications failed", err);
    failedJobs.push("kickoffNotifications");
  }
  let leagueFinalization: LeagueFinalizationSummary | null = null;
  try {
    leagueFinalization = await params.finalizeLeagues();
  } catch (err) {
    console.error("[/api/cron/kickoff-notifications] leagueFinalization failed", err);
    failedJobs.push("leagueFinalization");
  }

  const success = failedJobs.length === 0;
  return {
    status: success ? 200 : 500,
    body: {
      success,
      ...(kickoffSummary ?? {}),
      leagueFinalization,
      ...(success
        ? {}
        : {
            code: "CRON_JOB_FAILED",
            failedJobs,
            message: "예약 작업 일부를 처리하지 못했습니다.",
          }),
    },
  };
}
