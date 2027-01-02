import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { NextRequest } from "next/server.js";
import type { PitchTradeDb } from "../src/db/index.ts";
import { pushSubscriptions } from "../src/db/schema.ts";
import type { Match, TeamInfo } from "../src/types/index.ts";
import type { AuthRequestContext } from "../src/lib/auth/apiAuthService.ts";
import { normalizeFollowTeamId } from "../src/lib/follow.ts";
import { MemoryFixtureCacheRepository } from "../src/lib/repositories/fixtureCacheRepository.ts";
import { MemoryFollowRepository } from "../src/lib/repositories/followRepository.ts";
import { FileLeagueRepository } from "../src/lib/repositories/leagueRepository.ts";
import { MemoryNotificationRepository } from "../src/lib/repositories/notificationRepository.ts";
import {
  MemoryPushSubscriptionRepository,
  PostgresPushSubscriptionRepository,
} from "../src/lib/repositories/pushSubscriptionRepository.ts";
import {
  getWebPushConfig,
  sendWebPushNotification,
  type WebPushConfig,
  type WebPushSender,
} from "../src/lib/push/webPushService.ts";
import {
  handleKickoffCronRequest,
  handlePushSubscriptionsDelete,
  handlePushSubscriptionsGet,
  handlePushSubscriptionsPost,
  isAuthorizedCronRequest,
} from "../src/lib/push/pushApiService.ts";
import {
  kstDateKeysForDispatch,
  runKickoffNotificationDispatch,
  type KickoffDispatchDeps,
} from "../src/lib/push/kickoffNotificationService.ts";

// `next` has no `exports` map, so Node needs the file extension that Next's bundler adds.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(specifier === "next/server" ? "next/server.js" : specifier, context),
});

// 2026-12-17 18:00 KST.
const NOW_MS = Date.UTC(2026, 11, 17, 9, 0, 0);
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const CONFIG: WebPushConfig = {
  publicKey: "BPublicKeyForTestsOnly",
  privateKey: "private-key-for-tests-only",
  subject: "mailto:ops@example.com",
};

const FCM = "https://fcm.googleapis.com/fcm/send/";

function pushBody(endpoint: string, extra: Record<string, unknown> = {}) {
  return {
    subscription: { endpoint, keys: { p256dh: "BKeyP256dh_-", auth: "authSecret" } },
    userAgent: "TestBrowser/1.0",
    ...extra,
  };
}

const NO_SESSION: AuthRequestContext = { authConfigured: true, sessionUser: null };
const SESSION_A: AuthRequestContext = {
  authConfigured: true,
  sessionUser: { id: "supa-user-a", email: "a@example.com", nickname: "A", role: "user" },
};

function team(name: string, shortName: string, extra: Partial<TeamInfo> = {}): TeamInfo {
  return { id: shortName.toLowerCase(), name, shortName, color: "#475569", ...extra };
}

function fixture(
  id: string,
  home: TeamInfo,
  away: TeamInfo,
  kickoffMs: number,
  overrides: Partial<Match> = {}
): Match {
  return {
    id,
    leagueId: "pl-2021",
    leagueName: "Premier League",
    leagueCountry: "England",
    status: "UPCOMING",
    kickoffTime: "18:00",
    utcDate: new Date(kickoffMs).toISOString(),
    homeTeam: home,
    awayTeam: away,
    ...overrides,
  };
}

describe("push subscription repository", () => {
  it("re-assigns a shared browser endpoint to the account that subscribed last", async () => {
    const repo = new MemoryPushSubscriptionRepository();
    const endpoint = `${FCM}shared-device`;
    await repo.upsertSubscription("User-A", { endpoint, p256dh: "a1", auth: "a2" }, NOW_MS);
    await repo.upsertSubscription(
      "user-b",
      { endpoint, p256dh: "b1", auth: "b2", userAgent: "Edge" },
      NOW_MS + 1000
    );

    assert.deepEqual(await repo.listByUser("user-a"), []);
    const [owned] = await repo.listByUser("user-b");
    assert.equal(owned.endpoint, endpoint);
    assert.equal(owned.p256dh, "b1");
    assert.equal(owned.auth, "b2");
    assert.equal(owned.createdAt, new Date(NOW_MS).toISOString());
    assert.equal(owned.updatedAt, new Date(NOW_MS + 1000).toISOString());
    // The previous owner can no longer delete it.
    assert.equal(await repo.deleteByUserAndEndpoint("user-a", endpoint), false);
  });

  it("deletes expired endpoints in bulk and lists by several users", async () => {
    const repo = new MemoryPushSubscriptionRepository();
    await repo.upsertSubscription("u1", { endpoint: `${FCM}1`, p256dh: "k", auth: "a" }, NOW_MS);
    await repo.upsertSubscription("u1", { endpoint: `${FCM}2`, p256dh: "k", auth: "a" }, NOW_MS);
    await repo.upsertSubscription("u2", { endpoint: `${FCM}3`, p256dh: "k", auth: "a" }, NOW_MS);

    assert.equal((await repo.listByUserIds(["U1", "u2"])).length, 3);
    assert.equal(await repo.deleteByEndpoints([`${FCM}1`, `${FCM}3`, `${FCM}missing`]), 2);
    assert.deepEqual(
      (await repo.listByUserIds(["u1", "u2"])).map((s) => s.endpoint),
      [`${FCM}2`]
    );
    assert.equal(await repo.deleteByEndpoints([]), 0);
  });

  it("upserts on the endpoint unique key and moves the row to the caller (mock db)", async () => {
    const conflicts: Array<{ target: unknown; set: Record<string, unknown> }> = [];
    const inserted: Array<Record<string, unknown>> = [];
    const db = {
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          inserted.push(values);
          return {
            onConflictDoUpdate: (cfg: { target: unknown; set: Record<string, unknown> }) => {
              conflicts.push(cfg);
              return {
                returning: async () => [
                  { id: 1, ...values, userAgent: values.userAgent ?? null },
                ],
              };
            },
          };
        },
      }),
    } as unknown as PitchTradeDb;
    const repo = new PostgresPushSubscriptionRepository(db);
    const saved = await repo.upsertSubscription(
      "Supa-User-B",
      { endpoint: `${FCM}x`, p256dh: "p", auth: "a" },
      NOW_MS
    );
    assert.equal(inserted[0].userId, "supa-user-b");
    assert.equal(conflicts[0].target, pushSubscriptions.endpoint);
    assert.equal(conflicts[0].set.userId, "supa-user-b");
    assert.equal(conflicts[0].set.p256dh, "p");
    assert.equal(saved.userId, "supa-user-b");
  });
});

describe("/api/push/subscriptions service", () => {
  let repo: MemoryPushSubscriptionRepository;
  beforeEach(() => {
    repo = new MemoryPushSubscriptionRepository();
  });

  it("answers 401 before validating anything when signed out", async () => {
    const post = await handlePushSubscriptionsPost({
      auth: NO_SESSION,
      repo,
      webPushConfig: CONFIG,
      body: pushBody("http://insecure.example/push"),
    });
    assert.equal(post.status, 401);
    const get = await handlePushSubscriptionsGet({
      auth: NO_SESSION,
      repo,
      webPushConfig: CONFIG,
      endpoint: "not a url",
    });
    assert.equal(get.status, 401);
    const del = await handlePushSubscriptionsDelete({ auth: NO_SESSION, repo, endpoint: "" });
    assert.equal(del.status, 401);
  });

  it("rejects impersonation with 403", async () => {
    const res = await handlePushSubscriptionsPost({
      auth: SESSION_A,
      repo,
      webPushConfig: CONFIG,
      body: pushBody(`${FCM}a`, { userId: "someone-else" }),
    });
    assert.equal(res.status, 403);
    const del = await handlePushSubscriptionsDelete({
      auth: SESSION_A,
      repo,
      requestedUserId: "someone-else",
      endpoint: `${FCM}a`,
    });
    assert.equal(del.status, 403);
  });

  it("accepts only https endpoints on browser push services", async () => {
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://internal.example.com/hook",
      "https://fcm.googleapis.com.evil.example/x",
      "https://fcm.googleapis.com:8443/fcm/send/abc",
      `${FCM}${"x".repeat(2100)}`,
    ]) {
      const res = await handlePushSubscriptionsPost({
        auth: SESSION_A,
        repo,
        webPushConfig: CONFIG,
        body: pushBody(endpoint),
      });
      assert.equal(res.status, 400, endpoint.slice(0, 60));
    }
    const missingKeys = await handlePushSubscriptionsPost({
      auth: SESSION_A,
      repo,
      webPushConfig: CONFIG,
      body: { subscription: { endpoint: `${FCM}a`, keys: { p256dh: "", auth: "x" } } },
    });
    assert.equal(missingKeys.status, 400);
    assert.equal((await repo.listByUser("supa-user-a")).length, 0);
  });

  it("saves, reports, and deletes the caller's subscription", async () => {
    let owners = 0;
    const saved = await handlePushSubscriptionsPost({
      auth: SESSION_A,
      repo,
      webPushConfig: CONFIG,
      body: pushBody("https://updates.push.services.mozilla.com/wpush/v2/abc"),
      ensureOwner: async () => {
        owners += 1;
      },
      nowMs: NOW_MS,
    });
    assert.equal(saved.status, 200);
    assert.equal(owners, 1);

    const status = await handlePushSubscriptionsGet({
      auth: SESSION_A,
      repo,
      webPushConfig: CONFIG,
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
    });
    assert.equal(status.status, 200);
    assert.equal(status.body.pushEnabled, true);
    assert.equal(status.body.vapidPublicKey, CONFIG.publicKey);
    assert.equal(status.body.subscribed, true);
    assert.equal(status.body.subscriptionCount, 1);

    const removed = await handlePushSubscriptionsDelete({
      auth: SESSION_A,
      repo,
      endpoint: "https://updates.push.services.mozilla.com/wpush/v2/abc",
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.removed, true);
    assert.equal((await repo.listByUser("supa-user-a")).length, 0);
  });

  it("reports push as disabled and refuses to store subscriptions without VAPID keys", async () => {
    const status = await handlePushSubscriptionsGet({ auth: SESSION_A, repo, webPushConfig: null });
    assert.equal(status.body.pushEnabled, false);
    assert.equal(status.body.vapidPublicKey, null);
    const res = await handlePushSubscriptionsPost({
      auth: SESSION_A,
      repo,
      webPushConfig: null,
      body: pushBody(`${FCM}a`),
    });
    assert.equal(res.status, 503);
  });
});

describe("web push configuration and delivery", () => {
  it("requires all three VAPID values and a mailto/https subject", () => {
    assert.equal(getWebPushConfig({}), null);
    assert.equal(
      getWebPushConfig({
        NEXT_PUBLIC_VAPID_PUBLIC_KEY: "pub",
        VAPID_PRIVATE_KEY: "priv",
        VAPID_SUBJECT: "ops@example.com",
      }),
      null
    );
    assert.deepEqual(
      getWebPushConfig({
        NEXT_PUBLIC_VAPID_PUBLIC_KEY: " pub ",
        VAPID_PRIVATE_KEY: "priv",
        VAPID_SUBJECT: "https://pitchtrade.example",
      }),
      { publicKey: "pub", privateKey: "priv", subject: "https://pitchtrade.example" }
    );
  });

  it("flags 404 and 410 as expired and never throws", async () => {
    const target = { endpoint: `${FCM}a`, p256dh: "p", auth: "a" };
    const payload = { title: "t", body: "b", url: "/" };
    const failWith =
      (statusCode?: number): WebPushSender =>
      async () => {
        throw Object.assign(new Error("push failed"), statusCode ? { statusCode } : {});
      };
    for (const code of [404, 410]) {
      const result = await sendWebPushNotification(target, payload, {
        config: CONFIG,
        sender: failWith(code),
      });
      assert.deepEqual(result, { ok: false, expired: true, statusCode: code });
    }
    assert.deepEqual(
      await sendWebPushNotification(target, payload, { config: CONFIG, sender: failWith(500) }),
      { ok: false, expired: false, statusCode: 500 }
    );
    assert.deepEqual(
      await sendWebPushNotification(target, payload, { config: CONFIG, sender: failWith() }),
      { ok: false, expired: false, statusCode: null }
    );
    const ok = await sendWebPushNotification(target, payload, {
      config: CONFIG,
      sender: async () => ({ statusCode: 201 }),
    });
    assert.deepEqual(ok, { ok: true, statusCode: 201 });
  });
});

describe("/api/cron/kickoff-notifications guard", () => {
  const summary = {
    fixturesChecked: 0,
    notificationsCreated: 0,
    pushesSent: 0,
    expiredSubscriptionsRemoved: 0,
  };

  it("answers 503 while CRON_SECRET is unset and 401 on a wrong token", async () => {
    let runs = 0;
    const run = async () => {
      runs += 1;
      return summary;
    };
    const unset = await handleKickoffCronRequest({
      authorizationHeader: "Bearer anything",
      cronSecret: "  ",
      run,
    });
    assert.equal(unset.status, 503);
    for (const header of [null, "", "Bearer wrong-secret", "cron-secret-value", "bearer cron-secret-value"]) {
      const res = await handleKickoffCronRequest({
        authorizationHeader: header,
        cronSecret: "cron-secret-value",
        run,
      });
      assert.equal(res.status, 401, String(header));
    }
    assert.equal(runs, 0);

    const ok = await handleKickoffCronRequest({
      authorizationHeader: "Bearer cron-secret-value",
      cronSecret: "cron-secret-value",
      run,
    });
    assert.equal(ok.status, 200);
    assert.equal(runs, 1);
    assert.deepEqual(ok.body, { success: true, ...summary });
  });

  it("logs the original error of each failing job and keeps it out of the body", async () => {
    const reminderError = new Error("secret reminder detail");
    const leagueError = new Error("secret league detail");
    const reminderLog = [
      "[/api/cron/kickoff-notifications] kickoffNotifications failed",
      reminderError,
    ];
    const leagueLog = [
      "[/api/cron/kickoff-notifications] leagueFinalization failed",
      leagueError,
    ];
    const leagues = { checked: 0, finalized: 0, alreadyFinalized: 0, failed: 0 };
    const originalConsoleError = console.error;
    let logged: unknown[][] = [];
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      for (const [reminderFails, leagueFails, expected] of [
        [true, false, [reminderLog]],
        [false, true, [leagueLog]],
        [true, true, [reminderLog, leagueLog]],
      ] as const) {
        logged = [];
        const res = await handleKickoffCronRequest({
          authorizationHeader: "Bearer cron-secret-value",
          cronSecret: "cron-secret-value",
          run: async () => {
            if (reminderFails) throw reminderError;
            return summary;
          },
          finalizeLeagues: async () => {
            if (leagueFails) throw leagueError;
            return leagues;
          },
        });
        assert.equal(res.status, 500);
        assert.deepEqual(logged, expected);
        assert.doesNotMatch(JSON.stringify(res.body), /secret/);
      }
    } finally {
      console.error = originalConsoleError;
    }
  });

  it("stores kickoff rates last, and their failure leaves the other jobs alone", async () => {
    const leagues = { checked: 1, finalized: 1, alreadyFinalized: 0, failed: 0 };
    const rates = { checked: 2, stored: 1, apiCalls: 1 };
    const auth = {
      authorizationHeader: "Bearer cron-secret-value",
      cronSecret: "cron-secret-value",
    };
    const order: string[] = [];
    const run = async () => {
      order.push("reminders");
      return summary;
    };
    const finalizeLeagues = async () => {
      order.push("leagues");
      return leagues;
    };
    const storeKickoffRates = async () => {
      order.push("rates");
      return rates;
    };

    const all = await handleKickoffCronRequest({ ...auth, run, finalizeLeagues, storeKickoffRates });
    assert.deepEqual(all, {
      status: 200,
      body: { success: true, ...summary, leagueFinalization: leagues, kickoffRates: rates },
    });
    assert.deepEqual(order, ["reminders", "leagues", "rates"]);

    const withoutLeagues = await handleKickoffCronRequest({ ...auth, run, storeKickoffRates });
    assert.deepEqual(withoutLeagues, {
      status: 200,
      body: { success: true, ...summary, kickoffRates: rates },
    });

    const originalConsoleError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => void logged.push(args);
    try {
      const failure = new Error("secret rates detail");
      const failed = await handleKickoffCronRequest({
        ...auth,
        run,
        finalizeLeagues,
        storeKickoffRates: async () => {
          throw failure;
        },
      });
      assert.deepEqual(failed, {
        status: 500,
        body: {
          success: false,
          ...summary,
          leagueFinalization: leagues,
          kickoffRates: null,
          code: "CRON_JOB_FAILED",
          failedJobs: ["kickoffRates"],
          message: "예약 작업 일부를 처리하지 못했습니다.",
        },
      });
      assert.deepEqual(logged, [
        ["[/api/cron/kickoff-notifications] kickoffRates failed", failure],
      ]);

      const othersFail = await handleKickoffCronRequest({
        ...auth,
        run: async () => {
          throw new Error("reminders down");
        },
        finalizeLeagues: async () => {
          throw new Error("leagues down");
        },
        storeKickoffRates,
      });
      assert.deepEqual(othersFail.body.failedJobs, ["kickoffNotifications", "leagueFinalization"]);
      assert.deepEqual(othersFail.body.kickoffRates, rates);
    } finally {
      console.error = originalConsoleError;
    }
  });

  it("compares the bearer token exactly", () => {
    assert.equal(isAuthorizedCronRequest("Bearer s3cret", "s3cret"), true);
    assert.equal(isAuthorizedCronRequest("Bearer s3creT", "s3cret"), false);
    assert.equal(isAuthorizedCronRequest(undefined, "s3cret"), false);
  });
});

describe("/api/cron/kickoff-notifications route", () => {
  const ENV_KEYS = [
    "API_FOOTBALL_KEY",
    "DATABASE_URL",
    "CRON_SECRET",
    "NEXT_PUBLIC_VAPID_PUBLIC_KEY",
    "VAPID_PRIVATE_KEY",
    "VAPID_SUBJECT",
  ] as const;
  const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

  const originalConsoleError = console.error;
  let logged: unknown[][] = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    logged = [];
    console.error = (...args: unknown[]) => void logged.push(args);
  });

  afterEach(() => {
    console.error = originalConsoleError;
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("logs the error and answers an uncached 500 without its text", async () => {
    const route = await import("../src/app/api/cron/kickoff-notifications/route.ts");
    // Job failures are caught by the handler, so the request itself has to throw.
    const failure = new Error("secret internal detail");
    const request = {
      headers: {
        get: () => {
          throw failure;
        },
      },
    } as unknown as NextRequest;
    for (const method of [route.GET, route.POST]) {
      const response = await method(request);
      assert.equal(response.status, 500);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), {
        success: false,
        message: "킥오프 알림 작업 중 오류가 발생했습니다.",
      });
    }
    const entry = ["[/api/cron/kickoff-notifications]", failure];
    assert.deepEqual(logged, [entry, entry]);
  });

  it("stores kickoff rates and requests pending matches only with an API-Football key", async (t) => {
    const leagues = { checked: 0, finalized: 0, alreadyFinalized: 0, failed: 0 };
    const finalize = t.mock.method(
      FileLeagueRepository.prototype,
      "finalizeDueLeagues",
      async (..._args: Parameters<FileLeagueRepository["finalizeDueLeagues"]>) => leagues
    );
    const canRequestMatches = () => finalize.mock.calls.at(-1)?.arguments[2] !== undefined;
    process.env.CRON_SECRET = "cron-secret-value";
    const { GET } = await import("../src/app/api/cron/kickoff-notifications/route.ts");
    const request = {
      headers: new Headers({ authorization: "Bearer cron-secret-value" }),
    } as unknown as NextRequest;

    const demo = await GET(request);
    assert.equal(demo.status, 200);
    assert.equal("kickoffRates" in (await demo.json()), false);
    assert.equal(canRequestMatches(), false);

    process.env.API_FOOTBALL_KEY = "test-key-0123456789";
    const live = await GET(request);
    assert.equal(live.status, 200);
    // The empty memory storage has no refresh run, so nothing is requested.
    assert.deepEqual((await live.json()).kickoffRates, { checked: 0, stored: 0, apiCalls: 0 });
    assert.equal(canRequestMatches(), true);
  });
});

describe("kickoff reminder dispatch", () => {
  const ARS = team("Arsenal", "ARS");
  const CHE = team("Chelsea", "CHE");
  const TOT = team("Tottenham Hotspur", "TOT");
  const EVE = team("Everton", "EVE");
  const LIV = team("Liverpool", "LIV");
  const FUL = team("Fulham", "FUL", {
    lineup: [{ id: 888, name: "Lineup Eight", position: "ST" }],
  });
  const BHA = team("Brighton", "BHA");
  const BRE = team("Brentford", "BRE");

  let fixtureCache: MemoryFixtureCacheRepository;
  let follows: MemoryFollowRepository;
  let notifications: MemoryNotificationRepository;
  let subscriptions: MemoryPushSubscriptionRepository;
  let sent: Array<{ endpoint: string; payload: Record<string, unknown>; ttl: number }>;
  let fetchCalls: number;
  const realFetch = globalThis.fetch;

  const sender: WebPushSender = async (subscription, payload, options) => {
    sent.push({
      endpoint: subscription.endpoint,
      payload: JSON.parse(payload) as Record<string, unknown>,
      ttl: options.TTL,
    });
    if (subscription.endpoint.endsWith("gone")) {
      throw Object.assign(new Error("gone"), { statusCode: 410 });
    }
    if (subscription.endpoint.endsWith("missing")) {
      throw Object.assign(new Error("missing"), { statusCode: 404 });
    }
    return { statusCode: 201 };
  };

  function deps(overrides: Partial<KickoffDispatchDeps> = {}): KickoffDispatchDeps {
    return {
      fixtureCache,
      follows,
      notifications,
      pushSubscriptions: subscriptions,
      webPushConfig: CONFIG,
      sendPush: sender,
      nowMs: NOW_MS,
      ...overrides,
    };
  }

  beforeEach(async () => {
    fixtureCache = new MemoryFixtureCacheRepository();
    follows = new MemoryFollowRepository();
    notifications = new MemoryNotificationRepository();
    subscriptions = new MemoryPushSubscriptionRepository();
    sent = [];
    fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("network access is not allowed in this test");
    }) as typeof fetch;

    const [today] = kstDateKeysForDispatch(NOW_MS);
    assert.equal(today, "2026-12-17");
    await fixtureCache.setMatchesByDate({
      date: today,
      matches: [
        fixture("m-ars-che", ARS, CHE, NOW_MS + 25 * MINUTE),
        fixture("m-tot-eve", TOT, EVE, NOW_MS + 55 * MINUTE),
        fixture("m-liv-ful", LIV, FUL, NOW_MS + 8 * MINUTE),
        fixture("m-live", BHA, BRE, NOW_MS - 30 * MINUTE, { status: "LIVE" }),
        fixture("m-later", BHA, BRE, NOW_MS + 3 * 60 * MINUTE),
        fixture("m-no-date", BHA, BRE, NOW_MS + 5 * MINUTE, { utcDate: "not-a-date" }),
      ],
      status: "PRE",
      fetchedAtMs: NOW_MS - 60 * MINUTE,
      // Already expired: the stale copy must still be read.
      ttlMs: 10 * MINUTE,
    });
    // A finished Everton match whose lineup tells which club player 777 plays for.
    await fixtureCache.updateFixtureDetail({
      fixtureId: 1,
      update: () => fixture("m-past", EVE, BHA, NOW_MS - 7 * 24 * 60 * MINUTE, {
        status: "FT",
        homeTeam: team("Everton", "EVE", {
          lineup: [{ id: 777, name: "Club Seven", position: "CM" }],
        }),
      }),
      fetchedAtMs: NOW_MS - DAY,
      ttlMs: null,
    });

    const follow = (
      userId: string,
      targetType: "LEAGUE" | "TEAM" | "PLAYER",
      targetId: string,
      targetName: string,
      notifyMinutesBefore: 10 | 30 | 60
    ) =>
      follows.upsertFollow(userId, { targetType, targetId, targetName, notifyMinutesBefore }, NOW_MS);

    await follow("user-league", "LEAGUE", "pl-2021", "프리미어리그", 30);
    await follow("user-team", "TEAM", normalizeFollowTeamId(TOT.name), "토트넘", 60);
    await follow("user-short-lead", "TEAM", normalizeFollowTeamId(ARS.name), "아스널", 10);
    await follow("user-club-player", "PLAYER", "af-p-777", "클럽 세븐", 60);
    await follow("user-lineup-player", "PLAYER", "af-p-888", "라인업 에이트", 10);

    await subscriptions.upsertSubscription("user-league", { endpoint: `${FCM}ok`, p256dh: "p", auth: "a" }, NOW_MS);
    await subscriptions.upsertSubscription("user-league", { endpoint: `${FCM}gone`, p256dh: "p", auth: "a" }, NOW_MS);
    await subscriptions.upsertSubscription("user-team", { endpoint: `${FCM}missing`, p256dh: "p", auth: "a" }, NOW_MS);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("matches follows inside each lead window and pushes only new reminders", async () => {
    const summary = await runKickoffNotificationDispatch(deps());

    assert.equal(summary.fixturesChecked, 4);
    assert.equal(summary.notificationsCreated, 5);
    assert.equal(fetchCalls, 0);

    const leagueInbox = await notifications.listByUser("user-league", 10);
    assert.deepEqual(
      leagueInbox.map((n) => `${n.fixtureId}:${n.triggerType}`).sort(),
      ["m-ars-che:KICKOFF_30M", "m-liv-ful:KICKOFF_30M"]
    );
    assert.match(leagueInbox[0].title, /킥오프 30분 전/);
    assert.match(leagueInbox[0].body, /팔로우: 프리미어리그/);

    const teamInbox = await notifications.listByUser("user-team", 10);
    assert.deepEqual(teamInbox.map((n) => `${n.fixtureId}:${n.triggerType}`), [
      "m-tot-eve:KICKOFF_60M",
    ]);
    assert.match(teamInbox[0].title, /킥오프 1시간 전/);

    // 25 minutes before kickoff is outside a 10-minute lead.
    assert.deepEqual(await notifications.listByUser("user-short-lead", 10), []);

    // Club taken from a cached lineup elsewhere; the fixture itself has no lineup.
    const clubInbox = await notifications.listByUser("user-club-player", 10);
    assert.deepEqual(clubInbox.map((n) => n.fixtureId), ["m-tot-eve"]);

    // Listed by id in the fixture's own lineup.
    const lineupInbox = await notifications.listByUser("user-lineup-player", 10);
    assert.deepEqual(lineupInbox.map((n) => `${n.fixtureId}:${n.triggerType}`), [
      "m-liv-ful:KICKOFF_10M",
    ]);

    // user-league: 2 reminders x 2 browsers, user-team: 1 x 1 browser.
    assert.equal(sent.length, 5);
    assert.equal(summary.pushesSent, 2);
    assert.equal(summary.expiredSubscriptionsRemoved, 2);
    assert.deepEqual(
      (await subscriptions.listByUserIds(["user-league", "user-team"])).map((s) => s.endpoint),
      [`${FCM}ok`]
    );
    const pushed = sent.find((s) => s.endpoint === `${FCM}ok`);
    assert.ok(pushed);
    assert.equal(pushed.payload.url, "/");
    assert.match(String(pushed.payload.title), /킥오프 30분 전/);
    assert.ok(pushed.ttl >= 60 && pushed.ttl <= 25 * 60);
  });

  it("creates no duplicate reminders when run twice", async () => {
    await runKickoffNotificationDispatch(deps());
    const sentAfterFirst = sent.length;
    const second = await runKickoffNotificationDispatch(deps({ nowMs: NOW_MS + 5 * MINUTE }));
    assert.equal(second.notificationsCreated, 0);
    assert.equal(second.pushesSent, 0);
    assert.equal(sent.length, sentAfterFirst);
    assert.equal((await notifications.listByUser("user-league", 10)).length, 2);
    assert.equal(fetchCalls, 0);
  });

  it("fires a shorter lead once the fixture enters its window", async () => {
    const summary = await runKickoffNotificationDispatch(deps({ nowMs: NOW_MS + 20 * MINUTE }));
    const inbox = await notifications.listByUser("user-short-lead", 10);
    assert.deepEqual(inbox.map((n) => `${n.fixtureId}:${n.triggerType}`), [
      "m-ars-che:KICKOFF_10M",
    ]);
    assert.ok(summary.notificationsCreated >= 1);
  });

  it("writes in-app reminders without sending pushes when VAPID is unset", async () => {
    const summary = await runKickoffNotificationDispatch(deps({ webPushConfig: null }));
    assert.equal(summary.notificationsCreated, 5);
    assert.equal(summary.pushesSent, 0);
    assert.equal(sent.length, 0);
    assert.equal((await subscriptions.listByUser("user-league")).length, 2);
  });

  it("reads tomorrow's KST list for kickoffs just after midnight", async () => {
    // 2026-12-17 23:40 KST.
    const lateNight = Date.UTC(2026, 11, 17, 14, 40, 0);
    assert.deepEqual(kstDateKeysForDispatch(lateNight), ["2026-12-17", "2026-12-18"]);
    await fixtureCache.setMatchesByDate({
      date: "2026-12-18",
      matches: [fixture("m-after-midnight", ARS, CHE, lateNight + 30 * MINUTE)],
      status: "PRE",
      fetchedAtMs: lateNight,
      ttlMs: 60 * MINUTE,
    });
    await runKickoffNotificationDispatch(deps({ nowMs: lateNight }));
    const inbox = await notifications.listByUser("user-league", 10);
    assert.deepEqual(inbox.map((n) => n.fixtureId), ["m-after-midnight"]);
  });
});
