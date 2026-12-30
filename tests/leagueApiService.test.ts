import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthenticatedUser } from "../src/lib/supabase/config.ts";
import {
  handleLeagueDetailGet,
  handleLeagueInvitePreviewGet,
  handleLeagueJoinPost,
  handleLeagueKickPost,
  handleLeaguesGet,
  handleLeaguesPost,
} from "../src/lib/leagues/leagueApiService.ts";
import {
  LEAGUE_CREATE_RATE_LIMIT,
  LEAGUE_JOIN_RATE_LIMIT,
  SlidingWindowRateLimiter,
} from "../src/lib/rateLimit.ts";
import { FileLeagueRepository } from "../src/lib/repositories/leagueRepository.ts";
import { FileLedgerRepository } from "../src/lib/repositories/ledgerRepository.ts";
import { clearFileLeagueStoreForTesting } from "../src/lib/repositories/fileLeagueStore.ts";
import type { LeagueDetail, LeagueInvitePreview, LeagueSummary } from "../src/lib/leagues.ts";

const USER_A: AuthenticatedUser = {
  id: "aaaa1111-1111-4111-8111-111111111111",
  email: "alice@example.com",
  nickname: "앨리스",
  role: "user",
};

const USER_B: AuthenticatedUser = {
  id: "bbbb2222-2222-4222-8222-222222222222",
  email: "bob@example.com",
  nickname: "밥",
  role: "user",
};

const BASE_NOW = Date.parse("2026-12-18T00:00:00Z");
const START_ISO = "2026-12-20T00:00:00.000Z";
const MID_ISO = "2026-12-25T00:00:00.000Z";
const END_ISO = "2026-12-30T00:00:00.000Z";

function createTestRepo(tag: string) {
  const ledgerPath = path.join(os.tmpdir(), `pitchtrade-league-api-${tag}.json`);
  const leaguePath = `${ledgerPath}.leagues.json`;
  const cleanup = () => {
    FileLedgerRepository.clearMemoryForTesting(ledgerPath);
    clearFileLeagueStoreForTesting(leaguePath);
    for (const fp of [ledgerPath, leaguePath]) {
      try {
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      } catch {
        // ignore cleanup errors
      }
    }
  };
  cleanup();
  const ledgerRepo = new FileLedgerRepository({ ledgerFilePath: ledgerPath });
  const leagueRepo = new FileLeagueRepository({ ledgerRepo });
  return { leagueRepo, ledgerRepo, cleanup };
}

function validCreatePayload(overrides: Record<string, unknown> = {}) {
  return {
    name: "주말 EPL 리그",
    visibility: "private",
    competitionScope: ["epl"],
    maxMembers: 20,
    startsAt: START_ISO,
    joinDeadline: MID_ISO,
    endsAt: END_ISO,
    ...overrides,
  };
}

test("1. Protected league endpoints enforce 401 BEFORE body/query parsing, and 403 impersonation BEFORE 400 validation", async () => {
  const { leagueRepo, cleanup } = createTestRepo("auth-order");
  const limiter = new SlidingWindowRateLimiter();
  const unauth = { authConfigured: true, sessionUser: null };
  const sessionA = { authConfigured: true, sessionUser: USER_A };

  try {
    // Unauthenticated with broken/non-object bodies & bad query -> 401 (never 400)
    assert.equal(
      (
        await handleLeaguesPost({
          auth: unauth,
          repo: leagueRepo,
          body: "not-an-object",
          rateLimiter: limiter,
          nowMs: BASE_NOW,
        })
      ).status,
      401
    );
    assert.equal(
      (
        await handleLeagueJoinPost({
          auth: unauth,
          repo: leagueRepo,
          body: null,
          rateLimiter: limiter,
          nowMs: BASE_NOW,
        })
      ).status,
      401
    );
    assert.equal(
      (
        await handleLeagueKickPost({
          auth: unauth,
          repo: leagueRepo,
          leagueId: "",
          body: 12345,
          nowMs: BASE_NOW,
        })
      ).status,
      401
    );
    assert.equal(
      (
        await handleLeaguesGet({
          auth: unauth,
          repo: leagueRepo,
          mine: "1",
          limit: "invalid-limit",
          nowMs: BASE_NOW,
        })
      ).status,
      401
    );

    // Impersonation (403) wins over malformed payload/query (400)
    const spoofedCreate = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: { userId: USER_B.id, name: "", startsAt: "bad" },
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(spoofedCreate.status, 403);
    assert.equal(spoofedCreate.body.code, "FORBIDDEN");

    const spoofedJoin = await handleLeagueJoinPost({
      auth: sessionA,
      repo: leagueRepo,
      body: { userId: USER_B.id, inviteCode: "BAD" },
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(spoofedJoin.status, 403);

    const spoofedKick = await handleLeagueKickPost({
      auth: sessionA,
      repo: leagueRepo,
      leagueId: "",
      body: { userId: USER_B.id },
      nowMs: BASE_NOW,
    });
    assert.equal(spoofedKick.status, 403);

    const spoofedMine = await handleLeaguesGet({
      auth: sessionA,
      repo: leagueRepo,
      mine: "1",
      requestedUserId: USER_B.id,
      limit: "not-a-number",
      nowMs: BASE_NOW,
    });
    assert.equal(spoofedMine.status, 403);
  } finally {
    cleanup();
  }
});

test("2. Input validation rejects unsupported competitions, past-midpoint joinDeadline, invalid invite codes, and empty payloads (400)", async () => {
  const { leagueRepo, cleanup } = createTestRepo("validation");
  const limiter = new SlidingWindowRateLimiter();
  const sessionA = { authConfigured: true, sessionUser: USER_A };

  try {
    // Unsupported competition id
    const badComp = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({ competitionScope: ["af-league-999"] }),
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(badComp.status, 400);
    assert.equal(badComp.body.code, "INVALID_INPUT");

    // joinDeadline beyond midpoint
    const badDeadline = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({ joinDeadline: "2026-12-26T00:00:00.000Z" }),
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(badDeadline.status, 400);

    // Invalid maxMembers
    const badMax = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({ maxMembers: 1 }),
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(badMax.status, 400);

    // Already-ended league (endsAt <= nowMs) -> 400 INVALID_INPUT
    const pastEnded = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({
        startsAt: "2026-12-10T00:00:00.000Z",
        joinDeadline: "2026-12-10T00:00:00.000Z",
        endsAt: "2026-12-18T00:00:00.000Z", // equals BASE_NOW
      }),
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(pastEnded.status, 400);
    assert.equal(pastEnded.body.code, "INVALID_INPUT");

    // League starting immediately (startsAt < nowMs < endsAt) is still allowed
    const immediateStart = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({
        name: "즉시 시작 리그",
        startsAt: "2026-12-17T23:00:00.000Z",
        joinDeadline: "2026-12-17T23:00:00.000Z",
        endsAt: END_ISO,
      }),
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(immediateStart.status, 201);

    // Join missing both inviteCode and leagueId
    const emptyJoin = await handleLeagueJoinPost({
      auth: sessionA,
      repo: leagueRepo,
      body: {},
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });
    assert.equal(emptyJoin.status, 400);

    // Structurally malformed invite code (wrong length / symbols) -> 400 INVALID_INPUT
    for (const malformed of ["SHORT", "ABCDEFG", "AB!@#$"]) {
      const badPreview = await handleLeagueInvitePreviewGet({
        auth: { authConfigured: true, sessionUser: null },
        repo: leagueRepo,
        inviteCode: malformed,
        nowMs: BASE_NOW,
      });
      assert.equal(badPreview.status, 400, malformed);
    }

    // 6-char alphanumeric codes containing excluded chars (NOPE00) and nonexistent valid codes (ZZZZ99)
    // both return 404 NOT_FOUND consistently on preview and join
    for (const missingCode of ["NOPE00", "ABC0EF", "ZZZZ99"]) {
      const missingPreview = await handleLeagueInvitePreviewGet({
        auth: { authConfigured: true, sessionUser: null },
        repo: leagueRepo,
        inviteCode: missingCode,
        nowMs: BASE_NOW,
      });
      assert.equal(missingPreview.status, 404, `preview ${missingCode}`);
      assert.equal(missingPreview.body.code, "NOT_FOUND");

      const missingJoin = await handleLeagueJoinPost({
        auth: sessionA,
        repo: leagueRepo,
        body: { inviteCode: missingCode },
        rateLimiter: limiter,
        nowMs: BASE_NOW,
      });
      assert.equal(missingJoin.status, 404, `join ${missingCode}`);
      assert.equal(missingJoin.body.code, "NOT_FOUND");
    }
  } finally {
    cleanup();
  }
});

test("3. Rate limits return 429 + Retry-After for create and join, and reset after sliding window elapses", async () => {
  const { leagueRepo, cleanup } = createTestRepo("rate-limit");
  const limiter = new SlidingWindowRateLimiter();
  const sessionA = { authConfigured: true, sessionUser: USER_A };
  const sessionB = { authConfigured: true, sessionUser: USER_B };

  try {
    // Exhaust LEAGUE_CREATE_RATE_LIMIT (5 requests within 10 min)
    // Use short non-overlapping ended leagues or let 4th/5th hit 409 cap — rate limit runs before repo
    let inviteCode = "";
    for (let i = 0; i < LEAGUE_CREATE_RATE_LIMIT.maxRequests; i += 1) {
      const res = await handleLeaguesPost({
        auth: sessionA,
        repo: leagueRepo,
        body: validCreatePayload({ name: `생성 ${i + 1}` }),
        rateLimiter: limiter,
        nowMs: BASE_NOW + i * 1_000,
      });
      if (i === 0) {
        assert.equal(res.status, 201);
        inviteCode = (res.body.league as LeagueDetail).inviteCode;
      }
      assert.notEqual(res.status, 429);
    }

    const sixthCreate = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({ name: "생성 6" }),
      rateLimiter: limiter,
      nowMs: BASE_NOW + 10_000,
    });
    assert.equal(sixthCreate.status, 429);
    assert.equal(sixthCreate.body.code, "RATE_LIMITED");
    assert.ok(Number(sixthCreate.headers?.["Retry-After"]) >= 1);
    assert.ok(typeof sixthCreate.body.message === "string" && sixthCreate.body.message.length > 0);

    // After sliding window passes (10 min + 1s), create is allowed again (not 429)
    const afterWindowCreate = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({ name: "윈도우 이후" }),
      rateLimiter: limiter,
      nowMs: BASE_NOW + LEAGUE_CREATE_RATE_LIMIT.windowMs + 1_000,
    });
    assert.notEqual(afterWindowCreate.status, 429);

    // Exhaust LEAGUE_JOIN_RATE_LIMIT (20 requests within 10 min) for USER_B
    for (let i = 0; i < LEAGUE_JOIN_RATE_LIMIT.maxRequests; i += 1) {
      const res = await handleLeagueJoinPost({
        auth: sessionB,
        repo: leagueRepo,
        body: { inviteCode },
        rateLimiter: limiter,
        nowMs: BASE_NOW + i * 1_000,
      });
      assert.notEqual(res.status, 429);
    }

    const overJoin = await handleLeagueJoinPost({
      auth: sessionB,
      repo: leagueRepo,
      body: { inviteCode },
      rateLimiter: limiter,
      nowMs: BASE_NOW + 30_000,
    });
    assert.equal(overJoin.status, 429);
    assert.equal(overJoin.body.code, "RATE_LIMITED");
    assert.ok(Number(overJoin.headers?.["Retry-After"]) >= 1);

    // After window elapses, join is no longer 429
    const afterWindowJoin = await handleLeagueJoinPost({
      auth: sessionB,
      repo: leagueRepo,
      body: { inviteCode },
      rateLimiter: limiter,
      nowMs: BASE_NOW + LEAGUE_JOIN_RATE_LIMIT.windowMs + 1_000,
    });
    assert.notEqual(afterWindowJoin.status, 429);
  } finally {
    cleanup();
  }
});

test("4. Public list and invite preview allow unauthenticated 200, and body nowMs is strictly ignored", async () => {
  const { leagueRepo, cleanup } = createTestRepo("public-and-clock");
  const limiter = new SlidingWindowRateLimiter();
  const unauth = { authConfigured: true, sessionUser: null };
  const sessionA = { authConfigured: true, sessionUser: USER_A };
  const sessionB = { authConfigured: true, sessionUser: USER_B };

  try {
    // Public leagues that exist already stay listed; the API creates no new ones.
    const createdPub = await leagueRepo.createLeague({
      ownerId: USER_A.id,
      ownerNickname: USER_A.nickname,
      name: "공개 리그",
      visibility: "public",
      competitionScope: [],
      maxMembers: 20,
      startsAt: new Date(START_ISO),
      joinDeadline: new Date(MID_ISO),
      endsAt: new Date(END_ISO),
      nowMs: BASE_NOW,
    });
    assert.ok(createdPub.ok);
    const pubLeague = createdPub.league;

    // Inject a forged far-future `nowMs` inside the HTTP body: server MUST ignore it!
    const createdPriv = await handleLeaguesPost({
      auth: sessionA,
      repo: leagueRepo,
      body: validCreatePayload({
        name: "클록 테스트 비공개 리그",
        nowMs: Date.parse("2030-01-01T00:00:00Z"),
      }),
      rateLimiter: limiter,
      nowMs: BASE_NOW + 1_000,
    });
    assert.equal(createdPriv.status, 201);
    const privLeague = createdPriv.body.league as LeagueDetail;
    // If body.nowMs had been trusted, status would be ENDED and createdAt would be 2030
    assert.equal(privLeague.status, "RECRUITING");
    assert.equal(privLeague.createdAt, new Date(BASE_NOW + 1_000).toISOString());

    // Unauthenticated GET /api/leagues -> 200 with public league only
    const pubListRes = await handleLeaguesGet({
      auth: unauth,
      repo: leagueRepo,
      nowMs: BASE_NOW + 2_000,
    });
    assert.equal(pubListRes.status, 200);
    const listed = pubListRes.body.leagues as LeagueSummary[];
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, pubLeague.id);

    // Unauthenticated GET /api/leagues/invite/[code] -> 200 safe metadata (even for private)
    const previewRes = await handleLeagueInvitePreviewGet({
      auth: unauth,
      repo: leagueRepo,
      inviteCode: privLeague.inviteCode.toLowerCase(),
      nowMs: BASE_NOW + 2_000,
    });
    assert.equal(previewRes.status, 200);
    const preview = previewRes.body.league as LeagueInvitePreview;
    assert.equal(preview.id, privLeague.id);
    assert.equal(preview.visibility, "private");
    assert.equal(preview.isMember, undefined);

    // Unauthenticated GET /api/leagues/[id]: public -> 200, private -> 401
    assert.equal(
      (
        await handleLeagueDetailGet({
          auth: unauth,
          repo: leagueRepo,
          leagueId: pubLeague.id,
          nowMs: BASE_NOW + 2_000,
        })
      ).status,
      200
    );
    assert.equal(
      (
        await handleLeagueDetailGet({
          auth: unauth,
          repo: leagueRepo,
          leagueId: privLeague.id,
          nowMs: BASE_NOW + 2_000,
        })
      ).status,
      401
    );

    // Join ignores client-forged past `nowMs` in body when real server time is past joinDeadline
    const spoofedPastJoin = await handleLeagueJoinPost({
      auth: sessionB,
      repo: leagueRepo,
      body: {
        inviteCode: privLeague.inviteCode,
        nowMs: BASE_NOW, // forged early timestamp
      },
      rateLimiter: limiter,
      nowMs: Date.parse(MID_ISO) + 1_000, // real server time is past deadline
    });
    assert.equal(spoofedPastJoin.status, 422);
    assert.equal(spoofedPastJoin.body.code, "UNPROCESSABLE");
  } finally {
    cleanup();
  }
});

test("5. A new public league is refused with 422, is not stored, and costs no rate-limit slot", async () => {
  const { leagueRepo, cleanup } = createTestRepo("public-closed");
  const limiter = new SlidingWindowRateLimiter();
  const auth = { authConfigured: true, sessionUser: USER_A };
  const create = (overrides: Record<string, unknown>) =>
    handleLeaguesPost({
      auth,
      repo: leagueRepo,
      body: validCreatePayload(overrides),
      rateLimiter: limiter,
      nowMs: BASE_NOW,
    });

  try {
    for (let i = 0; i <= LEAGUE_CREATE_RATE_LIMIT.maxRequests; i += 1) {
      const refused = await create({ visibility: "public" });
      assert.equal(refused.status, 422);
      assert.equal(refused.body.code, "PUBLIC_LEAGUES_CLOSED");
      assert.match(String(refused.body.message), /비공개 리그/);
    }
    const mine = await handleLeaguesGet({ auth, repo: leagueRepo, mine: "1", nowMs: BASE_NOW });
    assert.deepEqual(mine.body.leagues, []);

    // Without a choice the league is private.
    const created = await create({ visibility: undefined });
    assert.equal(created.status, 201);
    assert.equal((created.body.league as LeagueDetail).visibility, "private");
  } finally {
    cleanup();
  }
});
