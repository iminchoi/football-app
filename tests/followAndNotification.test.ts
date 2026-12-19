import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createStore } from "zustand/vanilla";
import type { PitchTradeDb } from "../src/db/index.ts";
import { notificationLogs, userFollows } from "../src/db/schema.ts";
import type { Match, Player, TeamInfo } from "../src/types/index.ts";
import {
  doesMatchMatchFollows,
  normalizeFollowLeagueId,
  normalizeFollowTeamId,
  reconcileWatchlistAndFollows,
  type FollowRecord,
} from "../src/lib/follow.ts";
import {
  MemoryFollowRepository,
  PostgresFollowRepository,
} from "../src/lib/repositories/followRepository.ts";
import {
  MemoryNotificationRepository,
  PostgresNotificationRepository,
} from "../src/lib/repositories/notificationRepository.ts";
import {
  handleFollowsDelete,
  handleFollowsGet,
  handleFollowsPatch,
  handleFollowsPost,
  handleNotificationsGet,
  handleNotificationsPatch,
} from "../src/lib/follow/followApiService.ts";
import type { AuthRequestContext } from "../src/lib/auth/apiAuthService.ts";
import {
  createTradeStoreCreator,
  mergePersistedTradeStoreState,
} from "../src/store/slices/composeTradeStore.ts";

const NOW_MS = Date.UTC(2026, 11, 17, 9, 0, 0);

function team(name: string, shortName: string, extra: Partial<TeamInfo> = {}): TeamInfo {
  return { id: shortName.toLowerCase(), name, shortName, color: "#475569", ...extra };
}

function match(overrides: Partial<Match> & Pick<Match, "id" | "homeTeam" | "awayTeam">): Match {
  return {
    leagueId: "pl-2021",
    leagueName: "Premier League",
    leagueCountry: "England",
    status: "UPCOMING",
    kickoffTime: "21:00",
    ...overrides,
  };
}

function follow(
  targetType: FollowRecord["targetType"],
  targetId: string,
  targetName = targetId
): FollowRecord {
  return {
    targetType,
    targetId,
    targetName,
    notifyMinutesBefore: 30,
    createdAt: new Date(NOW_MS).toISOString(),
  };
}

type LookupPlayer = Pick<Player, "id" | "name" | "englishName" | "teamName" | "matchId">;

function lookupPlayer(overrides: Partial<LookupPlayer> & Pick<LookupPlayer, "id">): LookupPlayer {
  return { name: "", englishName: "", teamName: "", matchId: "", ...overrides };
}

describe("follow id normalization", () => {
  it("maps demo and provider league ids to one canonical id", () => {
    assert.equal(normalizeFollowLeagueId("epl"), "pl-2021");
    assert.equal(normalizeFollowLeagueId("EPL"), "pl-2021");
    assert.equal(normalizeFollowLeagueId("pl-2021"), "pl-2021");
    assert.equal(normalizeFollowLeagueId("ucl"), "cl");
    assert.equal(normalizeFollowLeagueId("serie"), "sa");
    // A same-named foreign league keeps its own id.
    assert.equal(normalizeFollowLeagueId("af-league-233"), "af-league-233");
  });

  it("keys teams by name so shared three-letter codes never collide", () => {
    assert.equal(normalizeFollowTeamId("Arsenal"), normalizeFollowTeamId("Arsenal FC"));
    assert.equal(
      normalizeFollowTeamId("FC Bayern München"),
      normalizeFollowTeamId("Bayern Munich")
    );
    assert.notEqual(
      normalizeFollowTeamId("FC Barcelona"),
      normalizeFollowTeamId("FC Bayern München")
    );
    assert.notEqual(
      normalizeFollowTeamId("Real Madrid"),
      normalizeFollowTeamId("Real Madrid Castilla")
    );
    assert.equal(normalizeFollowTeamId(""), "");
    assert.equal(normalizeFollowTeamId("   "), "");
  });
});

describe("doesMatchMatchFollows", () => {
  const barcaVsSevilla = match({
    id: "m-bar",
    leagueId: "pd",
    homeTeam: team("FC Barcelona", "FCB"),
    awayTeam: team("Sevilla FC", "SEV"),
  });
  const bayernVsDortmund = match({
    id: "m-bay",
    leagueId: "bl1",
    homeTeam: team("FC Bayern München", "FCB"),
    awayTeam: team("Borussia Dortmund", "BVB"),
  });
  const spursVsArsenal = match({
    id: "m-tot",
    leagueId: "epl",
    homeTeam: team("Tottenham Hotspur", "TOT"),
    awayTeam: team("Arsenal", "ARS", {
      lineup: [{ id: 1100, name: "Bukayo Saka" }],
      bench: [{ id: 2200, name: "Kai Havertz" }],
    }),
  });

  it("returns false without follows or without any related follow", () => {
    assert.equal(doesMatchMatchFollows(barcaVsSevilla, [], []), false);
    assert.equal(
      doesMatchMatchFollows(barcaVsSevilla, [follow("LEAGUE", "bl1")], []),
      false
    );
  });

  it("matches league follows across demo and provider ids", () => {
    assert.equal(
      doesMatchMatchFollows(spursVsArsenal, [follow("LEAGUE", "pl-2021")], []),
      true
    );
    assert.equal(
      doesMatchMatchFollows(
        { ...spursVsArsenal, leagueId: "pl-2021" },
        [follow("LEAGUE", "epl")],
        []
      ),
      true
    );
  });

  it("matches team follows on either side without TLA collisions", () => {
    const barcaFollow = follow("TEAM", normalizeFollowTeamId("FC Barcelona"));
    assert.equal(doesMatchMatchFollows(barcaVsSevilla, [barcaFollow], []), true);
    assert.equal(doesMatchMatchFollows(bayernVsDortmund, [barcaFollow], []), false);
    const sevillaFollow = follow("TEAM", normalizeFollowTeamId("Sevilla"));
    assert.equal(doesMatchMatchFollows(barcaVsSevilla, [sevillaFollow], []), true);
  });

  it("matches player follows by club, bound match, lineup, or bench", () => {
    const players = [
      lookupPlayer({ id: "p-son", name: "손흥민", teamName: "Tottenham Hotspur" }),
      lookupPlayer({ id: "p-kane", name: "해리 케인", teamName: "Bayern Munich" }),
      lookupPlayer({ id: "p-bound", name: "바운드", teamName: "Elsewhere FC", matchId: "m-bar" }),
    ];
    assert.equal(
      doesMatchMatchFollows(spursVsArsenal, [follow("PLAYER", "p-son")], players),
      true,
      "club plays in the match"
    );
    assert.equal(
      doesMatchMatchFollows(bayernVsDortmund, [follow("PLAYER", "p-kane")], players),
      true
    );
    assert.equal(
      doesMatchMatchFollows(barcaVsSevilla, [follow("PLAYER", "p-kane")], players),
      false
    );
    assert.equal(
      doesMatchMatchFollows(barcaVsSevilla, [follow("PLAYER", "p-bound")], players),
      true,
      "player bound to the match id"
    );
    assert.equal(
      doesMatchMatchFollows(spursVsArsenal, [follow("PLAYER", "af-p-1100", "Bukayo Saka")], []),
      true,
      "starting lineup by provider id"
    );
    assert.equal(
      doesMatchMatchFollows(spursVsArsenal, [follow("PLAYER", "af-p-9999", "Kai Havertz")], []),
      true,
      "bench by name when the player is not in the store"
    );
    assert.equal(
      doesMatchMatchFollows(barcaVsSevilla, [follow("PLAYER", "af-p-1100", "Bukayo Saka")], []),
      false
    );
  });
});

describe("reconcileWatchlistAndFollows", () => {
  it("restores the watchlist <-> PLAYER follow mirror both ways", () => {
    const result = reconcileWatchlistAndFollows({
      watchlist: ["p-son", "p-son", "p-saka"],
      follows: [follow("PLAYER", "p-kane"), follow("LEAGUE", "epl")],
      resolvePlayerName: (id) => (id === "p-saka" ? "부카요 사카" : ""),
      notifyMinutesBefore: 60,
      nowIso: new Date(NOW_MS).toISOString(),
    });
    assert.deepEqual(result.watchlist, ["p-son", "p-saka", "p-kane"]);
    const players = result.follows.filter((f) => f.targetType === "PLAYER");
    assert.deepEqual(
      players.map((f) => [f.targetId, f.targetName]).sort(),
      [
        ["p-kane", "p-kane"],
        ["p-saka", "부카요 사카"],
        ["p-son", "p-son"],
      ]
    );
    assert.equal(players.find((f) => f.targetId === "p-saka")?.notifyMinutesBefore, 60);
    assert.ok(
      result.follows.some((f) => f.targetType === "LEAGUE" && f.targetId === "pl-2021"),
      "league id normalized while sanitizing"
    );
  });
});

describe("MemoryFollowRepository", () => {
  it("upserts, merges with server values winning, updates lead time, and deletes", async () => {
    const repo = new MemoryFollowRepository();
    await repo.upsertFollow(
      "User-A",
      { targetType: "TEAM", targetId: "ARS", targetName: "Arsenal", notifyMinutesBefore: 10 },
      NOW_MS
    );
    const merged = await repo.bulkUpsertFollows(
      "user-a",
      [
        { targetType: "TEAM", targetId: "ARS", targetName: "Arsenal FC", notifyMinutesBefore: 60 },
        { targetType: "PLAYER", targetId: "p-son", targetName: "손흥민" },
      ],
      NOW_MS + 1000
    );
    assert.equal(merged.length, 2);
    const ars = merged.find((f) => f.targetId === "ARS");
    assert.equal(ars?.notifyMinutesBefore, 10, "existing row untouched by merge");
    assert.equal(ars?.targetName, "Arsenal");
    assert.equal(merged.find((f) => f.targetId === "p-son")?.notifyMinutesBefore, 30);

    const renamed = await repo.upsertFollow(
      "user-a",
      { targetType: "TEAM", targetId: "ARS", targetName: "Arsenal FC" },
      NOW_MS
    );
    assert.equal(renamed.targetName, "Arsenal FC");
    assert.equal(renamed.notifyMinutesBefore, 10, "lead time kept when omitted");

    assert.equal(
      await repo.updateNotifyMinutes("user-a", 60, { targetType: "TEAM", targetId: "ARS" }),
      1
    );
    assert.equal(await repo.updateNotifyMinutes("USER-A", 10), 2);
    assert.ok((await repo.listByUser("user-a")).every((f) => f.notifyMinutesBefore === 10));

    assert.equal(
      await repo.deleteFollow("user-a", { targetType: "PLAYER", targetId: "p-son" }),
      true
    );
    assert.equal(
      await repo.deleteFollow("user-a", { targetType: "PLAYER", targetId: "p-son" }),
      false
    );
    assert.deepEqual(await repo.listByUser("user-b"), []);
  });
});

interface FollowDbCalls {
  inserted: unknown[];
  conflicts: Array<{ kind: "update" | "nothing"; target: unknown; set?: unknown }>;
  updates: unknown[];
  deletes: number;
}

function followDbRow(values: Record<string, unknown>): typeof userFollows.$inferSelect {
  return {
    id: 1,
    userId: String(values.userId),
    targetType: values.targetType as FollowRecord["targetType"],
    targetId: String(values.targetId),
    targetName: String(values.targetName),
    notifyMinutesBefore: Number(values.notifyMinutesBefore),
    createdAt: values.createdAt as Date,
  };
}

function createFollowMockDb(listRows: Array<typeof userFollows.$inferSelect>): {
  db: PitchTradeDb;
  calls: FollowDbCalls;
} {
  const calls: FollowDbCalls = { inserted: [], conflicts: [], updates: [], deletes: 0 };
  const db = {
    insert: () => ({
      values: (values: Record<string, unknown> | Array<Record<string, unknown>>) => {
        calls.inserted.push(values);
        return {
          onConflictDoUpdate: (cfg: { target: unknown; set: unknown }) => {
            calls.conflicts.push({ kind: "update", target: cfg.target, set: cfg.set });
            return {
              returning: async () => [followDbRow(values as Record<string, unknown>)],
            };
          },
          onConflictDoNothing: async (cfg: { target: unknown }) => {
            calls.conflicts.push({ kind: "nothing", target: cfg.target });
            return [];
          },
        };
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: async () => listRows }),
      }),
    }),
    update: () => ({
      set: (values: unknown) => ({
        where: () => ({
          returning: async () => {
            calls.updates.push(values);
            return [{ id: 1 }, { id: 2 }];
          },
        }),
      }),
    }),
    delete: () => ({
      where: () => ({
        returning: async () => {
          calls.deletes += 1;
          return [{ id: 1 }];
        },
      }),
    }),
  } as unknown as PitchTradeDb;
  return { db, calls };
}

describe("PostgresFollowRepository (mock db)", () => {
  it("upserts on the (user, type, target) unique key with a normalized user id", async () => {
    const { db, calls } = createFollowMockDb([]);
    const repo = new PostgresFollowRepository(db);
    const saved = await repo.upsertFollow(
      "Supa-User-A",
      { targetType: "LEAGUE", targetId: "pl-2021", targetName: "프리미어리그" },
      NOW_MS
    );
    const inserted = calls.inserted[0] as Record<string, unknown>;
    assert.equal(inserted.userId, "supa-user-a");
    assert.equal(inserted.notifyMinutesBefore, 30);
    assert.equal(calls.conflicts[0].kind, "update");
    assert.deepEqual(calls.conflicts[0].target, [
      userFollows.userId,
      userFollows.targetType,
      userFollows.targetId,
    ]);
    assert.deepEqual(calls.conflicts[0].set, { targetName: "프리미어리그" });
    assert.equal(saved.createdAt, new Date(NOW_MS).toISOString());
  });

  it("merges a batch with ON CONFLICT DO NOTHING and returns the stored list", async () => {
    const stored = followDbRow({
      userId: "supa-user-a",
      targetType: "TEAM",
      targetId: "ARS",
      targetName: "Arsenal",
      notifyMinutesBefore: 45,
      createdAt: new Date(NOW_MS),
    });
    const { db, calls } = createFollowMockDb([stored]);
    const repo = new PostgresFollowRepository(db);
    const list = await repo.bulkUpsertFollows(
      "supa-user-a",
      [{ targetType: "TEAM", targetId: "ARS", targetName: "Arsenal" }],
      NOW_MS
    );
    assert.equal(calls.conflicts[0].kind, "nothing");
    assert.equal((calls.inserted[0] as unknown[]).length, 1);
    assert.equal(list.length, 1);
    assert.equal(list[0].notifyMinutesBefore, 30, "out-of-range stored value falls back to default");

    const empty = createFollowMockDb([]);
    await new PostgresFollowRepository(empty.db).bulkUpsertFollows("supa-user-a", [], NOW_MS);
    assert.equal(empty.calls.inserted.length, 0, "empty batch skips the insert");
  });

  it("reports changed and deleted row counts", async () => {
    const { db, calls } = createFollowMockDb([]);
    const repo = new PostgresFollowRepository(db);
    assert.equal(await repo.updateNotifyMinutes("supa-user-a", 60), 2);
    assert.deepEqual(calls.updates, [{ notifyMinutesBefore: 60 }]);
    assert.equal(
      await repo.deleteFollow("supa-user-a", { targetType: "PLAYER", targetId: "p-son" }),
      true
    );
    assert.equal(calls.deletes, 1);
  });
});

describe("notification repositories", () => {
  it("memory: ignores duplicate (user, fixture, trigger) and tracks read state", async () => {
    const repo = new MemoryNotificationRepository();
    const base = {
      userId: "User-A",
      fixtureId: "af-1001",
      triggerType: "KICKOFF_REMINDER",
      title: "곧 킥오프",
      body: "30분 뒤 아스널 경기가 시작됩니다.",
      sentAtMs: NOW_MS,
    };
    const first = await repo.createIfNotExists(base);
    assert.equal(first.created, true);
    assert.equal(first.notification?.targetUrl, "/");
    const duplicate = await repo.createIfNotExists({ ...base, userId: "user-a", title: "다시" });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.notification, null);
    await repo.createIfNotExists({ ...base, fixtureId: "af-1002", sentAtMs: NOW_MS + 60_000 });
    await repo.createIfNotExists({ ...base, userId: "user-b" });

    const list = await repo.listByUser("user-a", 10);
    assert.deepEqual(list.map((n) => n.fixtureId), ["af-1002", "af-1001"], "newest first");
    assert.equal((await repo.listByUser("user-a", 1)).length, 1);
    assert.equal(await repo.countUnread("user-a"), 2);

    assert.equal(await repo.markRead("user-a", [list[1].id], NOW_MS), 1);
    assert.equal(await repo.markRead("user-a", [list[1].id], NOW_MS), 0, "already read");
    assert.equal(await repo.countUnread("user-a"), 1);
    assert.equal(await repo.markRead("user-a", "ALL", NOW_MS), 1);
    assert.equal(await repo.countUnread("user-a"), 0);
    assert.equal(await repo.countUnread("user-b"), 1, "other users untouched");
  });

  it("postgres: reports duplicates from ON CONFLICT DO NOTHING on the unique key", async () => {
    const conflictTargets: unknown[] = [];
    let returned: Array<typeof notificationLogs.$inferSelect> = [];
    let updateCalls = 0;
    const db = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: (cfg: { target: unknown }) => {
            conflictTargets.push(cfg.target);
            return { returning: async () => returned };
          },
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              updateCalls += 1;
              return [{ id: 7 }];
            },
          }),
        }),
      }),
    } as unknown as PitchTradeDb;
    const repo = new PostgresNotificationRepository(db);
    const input = {
      userId: "Supa-User-A",
      fixtureId: "af-1001",
      triggerType: "KICKOFF_REMINDER",
      title: "곧 킥오프",
      body: "본문",
      sentAtMs: NOW_MS,
    };

    returned = [
      {
        id: 7,
        userId: "supa-user-a",
        fixtureId: "af-1001",
        triggerType: "KICKOFF_REMINDER",
        title: "곧 킥오프",
        body: "본문",
        targetUrl: "/",
        readAt: null,
        sentAt: new Date(NOW_MS),
      },
    ];
    const created = await repo.createIfNotExists(input);
    assert.equal(created.created, true);
    assert.equal(created.notification?.sentAt, new Date(NOW_MS).toISOString());
    assert.deepEqual(conflictTargets[0], [
      notificationLogs.userId,
      notificationLogs.fixtureId,
      notificationLogs.triggerType,
    ]);

    returned = [];
    const duplicate = await repo.createIfNotExists(input);
    assert.deepEqual(duplicate, { created: false, notification: null });

    assert.equal(await repo.markRead("supa-user-a", [], NOW_MS), 0);
    assert.equal(updateCalls, 0, "empty id list skips the update");
    assert.equal(await repo.markRead("supa-user-a", [7], NOW_MS), 1);
  });
});

const NO_SESSION: AuthRequestContext = { authConfigured: true, sessionUser: null };
const SESSION_A: AuthRequestContext = {
  authConfigured: true,
  sessionUser: { id: "supa-user-a", email: "a@example.com", nickname: "A", role: "user" },
};
const FALLBACK: AuthRequestContext = { authConfigured: false, sessionUser: null };

describe("follow & notification API services", () => {
  it("rejects missing sessions with 401 before reading any input", async () => {
    const follows = new MemoryFollowRepository();
    const notifications = new MemoryNotificationRepository();
    let ensured = 0;
    const ensureOwner = async () => {
      ensured += 1;
    };
    const responses = [
      await handleFollowsGet({ auth: NO_SESSION, repo: follows, requestedUserId: "%%" }),
      await handleFollowsPost({ auth: NO_SESSION, repo: follows, body: "not-json", ensureOwner }),
      await handleFollowsPost({
        auth: NO_SESSION,
        repo: follows,
        body: { targetType: "BAD", notifyMinutesBefore: 15 },
        ensureOwner,
      }),
      await handleFollowsPatch({ auth: NO_SESSION, repo: follows, body: { notifyMinutesBefore: 15 } }),
      await handleFollowsDelete({ auth: NO_SESSION, repo: follows, targetType: "BAD" }),
      await handleNotificationsGet({ auth: NO_SESSION, repo: notifications, limit: "abc" }),
      await handleNotificationsPatch({ auth: NO_SESSION, repo: notifications, body: [] }),
    ];
    for (const res of responses) {
      assert.equal(res.status, 401);
      assert.equal(res.body.code, "AUTH_REQUIRED");
    }
    assert.equal(ensured, 0);
    assert.deepEqual(
      await handleFollowsGet({ auth: FALLBACK, repo: follows }).then((r) => r.status),
      401,
      "fallback mode without a user id is unauthenticated"
    );
  });

  it("rejects impersonation with 403 before validating input", async () => {
    const repo = new MemoryFollowRepository();
    const res = await handleFollowsPost({
      auth: SESSION_A,
      repo,
      body: { userId: "someone-else", targetType: "BAD" },
    });
    assert.equal(res.status, 403);
    const del = await handleFollowsDelete({
      auth: SESSION_A,
      repo,
      requestedUserId: "someone-else",
      targetType: "TEAM",
      targetId: "ARS",
    });
    assert.equal(del.status, 403);
  });

  it("accepts only 10, 30, or 60 minute lead times", async () => {
    const repo = new MemoryFollowRepository();
    for (const value of [0, 15, 61, "30", null]) {
      const patch = await handleFollowsPatch({
        auth: SESSION_A,
        repo,
        body: { notifyMinutesBefore: value },
      });
      assert.equal(patch.status, 400, `PATCH ${String(value)}`);
    }
    const post = await handleFollowsPost({
      auth: SESSION_A,
      repo,
      body: { targetType: "TEAM", targetId: "ARS", targetName: "Arsenal", notifyMinutesBefore: 45 },
    });
    assert.equal(post.status, 400);
    const batch = await handleFollowsPost({
      auth: SESSION_A,
      repo,
      body: {
        follows: [
          { targetType: "TEAM", targetId: "ARS", targetName: "Arsenal" },
          { targetType: "TEAM", targetId: "CHE", targetName: "Chelsea", notifyMinutesBefore: 5 },
        ],
      },
    });
    assert.equal(batch.status, 400);
    assert.deepEqual(await repo.listByUser("supa-user-a"), [], "invalid batch writes nothing");

    for (const value of [10, 30, 60]) {
      const ok = await handleFollowsPatch({
        auth: SESSION_A,
        repo,
        body: { notifyMinutesBefore: value },
      });
      assert.equal(ok.status, 200);
    }
  });

  it("creates, merges, lists, updates, and deletes follows for the session user", async () => {
    const repo = new MemoryFollowRepository();
    const owners: string[] = [];
    const ensureOwner = async (actor: { id: string }) => {
      owners.push(actor.id);
    };
    const single = await handleFollowsPost({
      auth: SESSION_A,
      repo,
      body: { targetType: "LEAGUE", targetId: "EPL", targetName: "프리미어리그", nowMs: 1 },
      ensureOwner,
      nowMs: NOW_MS,
    });
    assert.equal(single.status, 200);
    const created = single.body.follow as FollowRecord;
    assert.equal(created.targetId, "pl-2021", "league id normalized on the server");
    assert.equal(created.createdAt, new Date(NOW_MS).toISOString(), "body nowMs is ignored");
    assert.deepEqual(owners, ["supa-user-a"]);

    const merged = await handleFollowsPost({
      auth: SESSION_A,
      repo,
      body: {
        follows: [
          { targetType: "LEAGUE", targetId: "pl-2021", targetName: "PL" },
          { targetType: "PLAYER", targetId: "p-son", targetName: "손흥민" },
          { targetType: "PLAYER", targetId: "p-son", targetName: "손흥민" },
        ],
      },
      nowMs: NOW_MS,
    });
    assert.equal(merged.status, 200);
    assert.equal((merged.body.follows as FollowRecord[]).length, 2);

    const patched = await handleFollowsPatch({
      auth: SESSION_A,
      repo,
      body: { notifyMinutesBefore: 60, targetType: "PLAYER", targetId: "p-son" },
    });
    assert.equal(patched.body.updated, 1);

    const listed = await handleFollowsGet({ auth: SESSION_A, repo });
    const list = listed.body.follows as FollowRecord[];
    assert.equal(list.find((f) => f.targetId === "p-son")?.notifyMinutesBefore, 60);
    assert.equal(list.find((f) => f.targetId === "pl-2021")?.notifyMinutesBefore, 30);

    const deleted = await handleFollowsDelete({
      auth: SESSION_A,
      repo,
      targetType: "LEAGUE",
      targetId: "epl",
    });
    assert.equal(deleted.body.removed, true);
    const bad = await handleFollowsDelete({ auth: SESSION_A, repo, targetType: "TEAM", targetId: " " });
    assert.equal(bad.status, 400);
  });

  it("lists notifications and marks them read by id or all", async () => {
    const repo = new MemoryNotificationRepository();
    for (const fixtureId of ["af-1", "af-2", "af-3"]) {
      await repo.createIfNotExists({
        userId: "supa-user-a",
        fixtureId,
        triggerType: "KICKOFF_REMINDER",
        title: "곧 킥오프",
        body: fixtureId,
        sentAtMs: NOW_MS,
      });
    }
    const listed = await handleNotificationsGet({ auth: SESSION_A, repo, limit: "2" });
    assert.equal(listed.status, 200);
    assert.equal((listed.body.notifications as unknown[]).length, 2);
    assert.equal(listed.body.unreadCount, 3);
    assert.equal(
      (await handleNotificationsGet({ auth: SESSION_A, repo, limit: "500" })).status,
      400
    );

    for (const body of [{}, { ids: [] }, { ids: [0] }, { ids: ["1"] }, { all: "true" }]) {
      const res = await handleNotificationsPatch({ auth: SESSION_A, repo, body });
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    const one = await handleNotificationsPatch({ auth: SESSION_A, repo, body: { ids: [1, 1] } });
    assert.deepEqual([one.body.marked, one.body.unreadCount], [1, 2]);
    const all = await handleNotificationsPatch({ auth: SESSION_A, repo, body: { all: true } });
    assert.deepEqual([all.body.marked, all.body.unreadCount], [2, 0]);
  });
});

// ---------------------------------------------------------------------------
// Store: watchlist <-> PLAYER follow mirror, server merge, and session guards
// ---------------------------------------------------------------------------

function createTestStore() {
  return createStore(
    createTradeStoreCreator({
      initialCash: 100_000,
      initialMatches: [],
      initialPlayers: [],
    })
  );
}

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

let prevWindow: unknown;
let prevFetch: typeof fetch;

function installNetwork(
  handler: (call: FetchCall) => Promise<Response> | Response | undefined
): FetchCall[] {
  const calls: FetchCall[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const custom = handler(call);
    if (custom) return Promise.resolve(custom);
    return Promise.resolve(
      jsonResponse({ success: true, cashBalance: 100_000, holdings: {}, entries: [] })
    );
  }) as typeof fetch;
  return calls;
}

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: async () => body } as Response;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
}

describe("follow store slice", () => {
  beforeEach(() => {
    prevWindow = globalThis.window;
    prevFetch = globalThis.fetch;
  });
  afterEach(() => {
    Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
    globalThis.fetch = prevFetch;
  });

  it("keeps watchlist stars and PLAYER follows in sync in both directions", () => {
    const store = createTestStore();
    store.getState().signup("FanA", "pass1234", "팬A");

    store.getState().toggleWatchlist("p-son");
    assert.deepEqual(store.getState().watchlist, ["p-son"]);
    assert.deepEqual(
      store.getState().follows.map((f) => [f.targetType, f.targetId]),
      [["PLAYER", "p-son"]]
    );

    assert.equal(
      store.getState().toggleFollow({ targetType: "PLAYER", targetId: "p-saka", targetName: "사카" }),
      true
    );
    assert.deepEqual(store.getState().watchlist, ["p-son", "p-saka"]);

    store.getState().toggleFollow({ targetType: "PLAYER", targetId: "p-son", targetName: "손흥민" });
    store.getState().toggleWatchlist("p-saka");
    assert.deepEqual(store.getState().watchlist, []);
    assert.deepEqual(store.getState().follows, []);

    // A watched id without a follow record (old storage) still toggles off in one tap.
    store.setState({ watchlist: ["p-kane"], follows: [] });
    store.getState().toggleWatchlist("p-kane");
    assert.deepEqual(store.getState().watchlist, []);

    store.getState().toggleFollow({ targetType: "LEAGUE", targetId: "epl", targetName: "프리미어리그" });
    assert.equal(store.getState().follows[0].targetId, "pl-2021");
    assert.deepEqual(store.getState().watchlist, [], "non-player follows never touch the watchlist");
    assert.equal(
      store.getState().accounts["fana"]?.follows?.[0]?.targetId,
      "pl-2021",
      "follows saved to the local account"
    );
  });

  it("shows a toast for every follow and unfollow", async () => {
    const { useToastStore } = await import("../src/store/useToastStore.ts");
    const store = createTestStore();
    store.getState().signup("FanA", "pass1234", "팬A");

    store.getState().toggleFollow({ targetType: "TEAM", targetId: "ARS", targetName: "Arsenal" });
    assert.equal(useToastStore.getState().toast?.tone, "success");
    assert.match(useToastStore.getState().toast?.message ?? "", /Arsenal/);

    store.getState().toggleWatchlist("p-son");
    store.getState().toggleWatchlist("p-son");
    assert.equal(useToastStore.getState().toast?.tone, "neutral");
    assert.match(useToastStore.getState().toast?.message ?? "", /^팔로우 해제/);
  });

  it("applies the default lead time and restores follows per local account", () => {
    const store = createTestStore();
    store.getState().signup("FanA", "pass1234", "팬A");
    store.getState().setDefaultNotifyMinutes(60);
    store.getState().toggleFollow({ targetType: "TEAM", targetId: "ARS", targetName: "Arsenal" });
    store.getState().toggleWatchlist("p-son");
    assert.ok(store.getState().follows.every((f) => f.notifyMinutesBefore === 60));
    store.getState().setDefaultNotifyMinutes(10);
    assert.ok(store.getState().follows.every((f) => f.notifyMinutesBefore === 10));

    store.getState().signup("FanB", "pass1234", "팬B");
    assert.deepEqual(store.getState().follows, []);
    assert.deepEqual(store.getState().watchlist, []);

    store.getState().login("FanA", "pass1234");
    assert.deepEqual(
      store.getState().follows.map((f) => f.targetId).sort(),
      ["ARS", "p-son"]
    );
    assert.deepEqual(store.getState().watchlist, ["p-son"]);
  });

  it("rebuilds PLAYER follows from storage written before follows existed", () => {
    const store = createTestStore();
    const merged = mergePersistedTradeStoreState(
      { watchlist: ["p-son", 7], defaultNotifyMinutes: 99 },
      store.getState()
    );
    assert.deepEqual(merged.watchlist, ["p-son"]);
    assert.deepEqual(merged.follows.map((f) => [f.targetType, f.targetId]), [["PLAYER", "p-son"]]);
    assert.equal(merged.defaultNotifyMinutes, 30, "invalid persisted lead time ignored");

    const withFollows = mergePersistedTradeStoreState(
      {
        watchlist: [],
        follows: [follow("PLAYER", "p-saka"), follow("TEAM", "ARS"), { targetType: "BAD" }],
        defaultNotifyMinutes: 10,
      },
      store.getState()
    );
    assert.deepEqual(withFollows.watchlist, ["p-saka"]);
    assert.equal(withFollows.follows.length, 2);
    assert.equal(withFollows.defaultNotifyMinutes, 10);
  });

  it("merges guest follows into the account on login and adopts the server list", async () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
    const calls = installNetwork((call) => {
      if (call.url.startsWith("/api/auth/me")) {
        return jsonResponse({
          success: true,
          authEnabled: true,
          user: { id: "supa-user-a", name: "A", role: "user", cash: 100_000, email: "a@example.com" },
        });
      }
      if (call.url === "/api/follows" && call.method === "POST") {
        const sent = (call.body as { follows?: FollowRecord[] }).follows ?? [];
        return jsonResponse({
          success: true,
          follows: [
            ...sent.map((f) => ({ ...f, notifyMinutesBefore: 10, createdAt: "2026-12-17T00:00:00.000Z" })),
            { ...follow("PLAYER", "p-kane", "해리 케인"), notifyMinutesBefore: 10 },
          ],
        });
      }
      if (call.url === "/api/notifications" && call.method === "PATCH") {
        return jsonResponse({ success: true, marked: 1, unreadCount: 0 });
      }
      if (call.url.startsWith("/api/notifications")) {
        return jsonResponse({
          success: true,
          notifications: [
            {
              id: 3,
              fixtureId: "af-1",
              triggerType: "KICKOFF_REMINDER",
              title: "곧 킥오프",
              body: "본문",
              targetUrl: "/",
              readAt: null,
              sentAt: "2026-12-17T00:00:00.000Z",
            },
          ],
          unreadCount: 1,
        });
      }
      return undefined;
    });
    const store = createTestStore();
    store.getState().toggleWatchlist("p-son");
    store.getState().toggleFollow({ targetType: "TEAM", targetId: "ARS", targetName: "Arsenal" });
    assert.equal(calls.length, 0, "guest toggles stay local");

    await store.getState().syncAuthSessionFromServer();
    await flush();

    const batch = calls.find((c) => c.url === "/api/follows" && c.method === "POST");
    assert.ok(batch, "batch merge request sent");
    const sent = batch!.body as { userId: string; follows: FollowRecord[] };
    assert.equal(sent.userId, "supa-user-a");
    assert.deepEqual(sent.follows.map((f) => f.targetId).sort(), ["ARS", "p-son"]);
    assert.deepEqual(store.getState().watchlist, ["p-son", "p-kane"]);
    assert.equal(store.getState().follows.length, 3);
    assert.equal(store.getState().defaultNotifyMinutes, 10, "shared server lead time adopted");
    assert.equal(store.getState().unreadNotificationCount, 1);

    await store.getState().markNotificationsRead([3]);
    assert.equal(store.getState().unreadNotificationCount, 0);
    assert.notEqual(store.getState().notifications[0].readAt, null);
    const patch = calls.find((c) => c.url === "/api/notifications" && c.method === "PATCH");
    assert.deepEqual(patch?.body, { userId: "supa-user-a", ids: [3] });
  });

  it("discards a follow sync response after sign-out or an account switch (authEpoch guard)", async () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
    const pending: Array<(res: Response) => void> = [];
    installNetwork((call) => {
      if (call.url.startsWith("/api/follows") && call.method === "POST" &&
        Array.isArray((call.body as { follows?: unknown }).follows)) {
        return undefined;
      }
      if (call.url.startsWith("/api/follows")) {
        return new Promise<Response>((resolve) => pending.push(resolve));
      }
      return undefined;
    });
    const store = createTestStore();
    store.getState().signup("FanA", "pass1234", "팬A");
    await flush();
    pending.length = 0;

    const afterSignOut = store.getState().syncFollowsWithServer();
    await flush();
    assert.equal(pending.length, 1);
    await store.getState().signOutAll();
    pending[0](jsonResponse({ success: true, follows: [follow("TEAM", "ARS")] }));
    await afterSignOut;
    assert.deepEqual(store.getState().follows, [], "late response must not restore follows");
    assert.deepEqual(store.getState().watchlist, []);

    store.getState().signup("FanB", "pass1234", "팬B");
    await flush();
    pending.length = 0;
    const staleSync = store.getState().syncFollowsWithServer();
    await flush();
    store.getState().signup("FanC", "pass1234", "팬C");
    pending[0](jsonResponse({ success: true, follows: [follow("PLAYER", "p-son")] }));
    await staleSync;
    assert.equal(store.getState().user?.id, "FanC");
    assert.deepEqual(store.getState().watchlist, [], "FanB's list never reaches FanC");
  });

  it("keeps follows toggled on this device while the merge request is in flight", async () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
    const merge: { resolve?: (res: Response) => void } = {};
    installNetwork((call) => {
      if (call.url === "/api/follows" && call.method === "POST" &&
        Array.isArray((call.body as { follows?: unknown }).follows)) {
        return new Promise<Response>((resolve) => {
          merge.resolve = resolve;
        });
      }
      return undefined;
    });
    const store = createTestStore();
    store.getState().signup("FanA", "pass1234", "팬A");
    store.getState().toggleWatchlist("p-son");
    await flush();

    const sync = store.getState().syncFollowsWithServer();
    await flush();
    assert.ok(merge.resolve, "merge request pending");
    store.getState().toggleWatchlist("p-son");
    store.getState().toggleWatchlist("p-saka");
    merge.resolve!(
      jsonResponse({
        success: true,
        follows: [follow("PLAYER", "p-son"), follow("TEAM", "ARS")],
      })
    );
    await sync;
    assert.deepEqual(store.getState().watchlist, ["p-saka"], "unfollow during the request wins");
    assert.deepEqual(
      store.getState().follows.map((f) => f.targetId).sort(),
      ["ARS", "p-saka"]
    );
  });

  it("sends follow writes in order and clears notifications on sign-out", async () => {
    Object.defineProperty(globalThis, "window", { value: {}, configurable: true });
    const calls = installNetwork(() => undefined);
    const store = createTestStore();
    store.getState().signup("FanA", "pass1234", "팬A");
    await flush();
    calls.length = 0;

    store.getState().toggleFollow({ targetType: "TEAM", targetId: "ARS", targetName: "Arsenal" });
    store.getState().toggleFollow({ targetType: "TEAM", targetId: "ARS", targetName: "Arsenal" });
    store.getState().setDefaultNotifyMinutes(60);
    await flush();
    assert.deepEqual(
      calls.map((c) => c.method),
      ["POST", "DELETE", "PATCH"]
    );
    assert.ok(calls[1].url.includes("targetType=TEAM") && calls[1].url.includes("targetId=ARS"));
    assert.deepEqual(calls[2].body, { userId: "FanA", notifyMinutesBefore: 60 });

    store.setState({
      notifications: [
        {
          id: 1,
          fixtureId: "af-1",
          triggerType: "KICKOFF_REMINDER",
          title: "t",
          body: "b",
          targetUrl: "/",
          readAt: null,
          sentAt: "2026-12-17T00:00:00.000Z",
        },
      ],
      unreadNotificationCount: 1,
    });
    await store.getState().signOutAll();
    assert.deepEqual(store.getState().notifications, []);
    assert.equal(store.getState().unreadNotificationCount, 0);
    assert.deepEqual(store.getState().follows, []);
  });
});

it("follow toast copy names the target and the notify lead time", async () => {
  const { buildFollowToastMessage } = await import("../src/lib/follow.ts");
  assert.equal(
    buildFollowToastMessage({ targetType: "TEAM", targetName: "Arsenal", followed: true, notifyMinutesBefore: 30 }),
    "✓ 팔로우 완료: Arsenal의 경기를 시작 30분 전에 알려드릴게요."
  );
  assert.equal(
    buildFollowToastMessage({ targetType: "PLAYER", targetName: "손흥민", followed: false, notifyMinutesBefore: 60 }),
    "팔로우 해제: 손흥민 선수의 경기 알림을 더 이상 보내지 않습니다."
  );
});
