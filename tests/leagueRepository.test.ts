import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  holdings,
  leagueMembers,
  leagues,
  ledgerEntries,
  playerListings,
  users,
  wallets,
} from "../src/db/schema.ts";
import {
  INVITE_CODE_ALPHABET,
  LEAGUE_STARTING_BALANCE,
  MAX_JOINED_ACTIVE_LEAGUES,
  MAX_OWNED_ACTIVE_LEAGUES,
  computeMaxJoinDeadlineMs,
  deriveLeagueStatus,
  generateInviteCode,
  isValidInviteCode,
  validateLeagueSchedule,
} from "../src/lib/leagues.ts";
import {
  SUPPORTED_COMPETITIONS,
  isSupportedCompetitionId,
  normalizeCompetitionId,
} from "../src/lib/competitions.ts";
import {
  FileLeagueRepository,
  PostgresLeagueRepository,
  type LeagueRepository,
} from "../src/lib/repositories/leagueRepository.ts";
import {
  FileLedgerRepository,
  PostgresLedgerRepository,
} from "../src/lib/repositories/ledgerRepository.ts";
import { clearFileLeagueStoreForTesting } from "../src/lib/repositories/fileLeagueStore.ts";
import { MemoryDrizzleDb } from "./support/memoryDrizzleDb.ts";

const PG_TABLES = [
  users,
  leagues,
  wallets,
  leagueMembers,
  holdings,
  ledgerEntries,
  playerListings,
];

const BASE_NOW = Date.parse("2026-12-18T00:00:00Z");
const START_MS = Date.parse("2026-12-20T00:00:00Z");
const END_MS = Date.parse("2026-12-30T00:00:00Z"); // 10 days -> midpoint is Dec 25

function makeTempPaths(tag: string) {
  const ledgerPath = path.join(os.tmpdir(), `pitchtrade-league-repo-${tag}.json`);
  const leaguePath = `${ledgerPath}.leagues.json`;
  return {
    ledgerPath,
    leaguePath,
    cleanup() {
      FileLedgerRepository.clearMemoryForTesting(ledgerPath);
      clearFileLeagueStoreForTesting(leaguePath);
      for (const fp of [ledgerPath, leaguePath]) {
        try {
          if (fs.existsSync(fp)) fs.unlinkSync(fp);
        } catch {
          // ignore cleanup failures
        }
      }
    },
  };
}

interface RepoHarness {
  label: "postgres" | "file";
  repo: LeagueRepository;
  mem?: MemoryDrizzleDb;
  cleanup: () => void;
}

function buildHarnesses(
  tag: string,
  options?: { generateCode?: () => string }
): RepoHarness[] {
  const mem = new MemoryDrizzleDb(PG_TABLES);
  const pgRepo = new PostgresLeagueRepository(mem.asDb(), options);

  const tmp = makeTempPaths(tag);
  tmp.cleanup();
  const fileLedger = new FileLedgerRepository({ ledgerFilePath: tmp.ledgerPath });
  const fileRepo = new FileLeagueRepository({
    ledgerRepo: fileLedger,
    generateCode: options?.generateCode,
  });

  return [
    { label: "postgres", repo: pgRepo, mem, cleanup: () => {} },
    { label: "file", repo: fileRepo, cleanup: () => tmp.cleanup() },
  ];
}

test("1. Competition catalog, invite code alphabet, lifecycle derivation, and joinDeadline midpoint bounds", () => {
  assert.equal(SUPPORTED_COMPETITIONS.length, 14);
  assert.equal(normalizeCompetitionId("EPL"), "pl-2021");
  assert.equal(normalizeCompetitionId("ucl"), "cl");
  assert.equal(normalizeCompetitionId("UNL"), "nl");
  assert.equal(isSupportedCompetitionId("pl-2021"), true);
  assert.equal(isSupportedCompetitionId("epl"), true);
  assert.equal(isSupportedCompetitionId("af-league-999"), false);

  // Invite codes exclude ambiguous 0, O, 1, I
  for (let i = 0; i < 40; i += 1) {
    const code = generateInviteCode();
    assert.equal(code.length, 6);
    assert.equal(isValidInviteCode(code), true);
    assert.equal(/[0O1I]/.test(code), false);
    for (const ch of code) {
      assert.ok(INVITE_CODE_ALPHABET.includes(ch));
    }
  }
  assert.equal(isValidInviteCode("ABC0EF"), false);
  assert.equal(isValidInviteCode("ABCOEF"), false);
  assert.equal(isValidInviteCode("ABC1EF"), false);
  assert.equal(isValidInviteCode("ABCIEF"), false);

  // Lifecycle derivation
  const leagueTimes = {
    startsAt: new Date(START_MS),
    endsAt: new Date(END_MS),
    finalizedAt: null as Date | null,
  };
  assert.equal(deriveLeagueStatus(leagueTimes, START_MS - 1), "RECRUITING");
  assert.equal(deriveLeagueStatus(leagueTimes, START_MS), "ACTIVE");
  assert.equal(deriveLeagueStatus(leagueTimes, END_MS - 1), "ACTIVE");
  assert.equal(deriveLeagueStatus(leagueTimes, END_MS), "ENDED");
  assert.equal(
    deriveLeagueStatus({ ...leagueTimes, finalizedAt: new Date(START_MS + 1000) }, START_MS + 2000),
    "ENDED"
  );

  // Midpoint joinDeadline bounds
  const midpoint = computeMaxJoinDeadlineMs(START_MS, END_MS);
  assert.equal(midpoint, START_MS + Math.floor((END_MS - START_MS) / 2));

  const defaulted = validateLeagueSchedule({ startsAtMs: START_MS, endsAtMs: END_MS });
  assert.equal(defaulted.ok, true);
  if (defaulted.ok) assert.equal(defaulted.joinDeadlineMs, START_MS);

  const exactMid = validateLeagueSchedule({
    startsAtMs: START_MS,
    endsAtMs: END_MS,
    joinDeadlineMs: midpoint,
  });
  assert.equal(exactMid.ok, true);

  const pastMid = validateLeagueSchedule({
    startsAtMs: START_MS,
    endsAtMs: END_MS,
    joinDeadlineMs: midpoint + 1,
  });
  assert.equal(pastMid.ok, false);
  if (!pastMid.ok) assert.equal(pastMid.field, "joinDeadline");

  const beforeStart = validateLeagueSchedule({
    startsAtMs: START_MS,
    endsAtMs: END_MS,
    joinDeadlineMs: START_MS - 1,
  });
  assert.equal(beforeStart.ok, false);
  if (!beforeStart.ok) assert.equal(beforeStart.field, "joinDeadline");

  const inverted = validateLeagueSchedule({ startsAtMs: END_MS, endsAtMs: START_MS });
  assert.equal(inverted.ok, false);
  if (!inverted.ok) assert.equal(inverted.field, "endsAt");

  const alreadyEnded = validateLeagueSchedule({
    startsAtMs: START_MS,
    endsAtMs: END_MS,
    nowMs: END_MS,
  });
  assert.equal(alreadyEnded.ok, false);
  if (!alreadyEnded.ok) assert.equal(alreadyEnded.field, "endsAt");
});

test("2. createLeague auto-joins owner with 100,000 PT wallet and retries invite-code collisions up to 5 times", async () => {
  const sequence = ["DUP234", "DUP234", "DUP234", "OK5678"];
  let idx = 0;
  const harnesses = buildHarnesses("create-retry", {
    generateCode: () => sequence[Math.min(idx++, sequence.length - 1)],
  });

  try {
    for (const h of harnesses) {
      idx = 0;
      const first = await h.repo.createLeague({
        ownerId: "owner-1",
        ownerNickname: "방장",
        ownerEmail: "owner@example.com",
        name: "첫 번째 리그",
        visibility: "public",
        competitionScope: ["epl", "cl"],
        maxMembers: 10,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(START_MS),
        endsAt: new Date(END_MS),
        nowMs: BASE_NOW,
      });
      assert.equal(first.ok, true, h.label);
      if (!first.ok) continue;

      assert.equal(first.league.inviteCode, "DUP234");
      assert.deepEqual(first.league.competitionScope, ["pl-2021", "cl"]);
      assert.equal(first.league.startingBalance, LEAGUE_STARTING_BALANCE);
      assert.equal(first.league.memberCount, 1);
      assert.equal(first.league.isOwner, true);
      assert.equal(first.league.isMember, true);
      assert.equal(first.league.myWalletId, first.walletId);
      assert.equal(first.league.myWalletCashBalance, LEAGUE_STARTING_BALANCE);
      assert.equal(first.league.status, "RECRUITING");
      assert.equal(first.league.members.length, 1);
      assert.equal(first.league.members[0].nickname, "방장");
      assert.equal(first.league.members[0].isOwner, true);
      assert.equal("email" in first.league.members[0], false);

      // Creating an already-ended league (endsAt <= nowMs) is rejected directly by both repos
      const alreadyEndedCreate = await h.repo.createLeague({
        ownerId: "owner-1",
        name: "이미 종료된 리그",
        visibility: "public",
        competitionScope: [],
        maxMembers: 5,
        startsAt: new Date(BASE_NOW - 10_000),
        joinDeadline: new Date(BASE_NOW - 10_000),
        endsAt: new Date(BASE_NOW),
        nowMs: BASE_NOW,
      });
      assert.equal(alreadyEndedCreate.ok, false, h.label);
      if (!alreadyEndedCreate.ok) assert.equal(alreadyEndedCreate.code, "INVALID_INPUT");

      // Second creation hits DUP234 twice then succeeds on OK5678 without aborting tx
      const second = await h.repo.createLeague({
        ownerId: "owner-1",
        ownerNickname: "방장",
        name: "두 번째 리그",
        visibility: "private",
        competitionScope: [],
        maxMembers: 5,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(START_MS),
        endsAt: new Date(END_MS),
        nowMs: BASE_NOW + 1000,
      });
      assert.equal(second.ok, true, h.label);
      if (second.ok) {
        assert.equal(second.league.inviteCode, "OK5678");
      }
    }
  } finally {
    harnesses.forEach((h) => h.cleanup());
  }
});

test("3. Per-user active league caps (3 owned, 10 joined) exclude ended leagues and kicked memberships", async () => {
  const harnesses = buildHarnesses("caps");
  try {
    for (const h of harnesses) {
      // Create 3 active owned leagues for Alice -> 4th fails
      for (let i = 0; i < MAX_OWNED_ACTIVE_LEAGUES; i += 1) {
        const res = await h.repo.createLeague({
          ownerId: "alice",
          ownerNickname: "앨리스",
          name: `앨리스 리그 ${i + 1}`,
          visibility: "public",
          competitionScope: [],
          maxMembers: 10,
          startsAt: new Date(START_MS),
          joinDeadline: new Date(START_MS),
          endsAt: new Date(END_MS),
          nowMs: BASE_NOW + i,
        });
        assert.equal(res.ok, true, `${h.label} owned #${i + 1}`);
      }

      const fourthOwned = await h.repo.createLeague({
        ownerId: "alice",
        name: "앨리스 리그 4",
        visibility: "public",
        competitionScope: [],
        maxMembers: 10,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(START_MS),
        endsAt: new Date(END_MS),
        nowMs: BASE_NOW + 100,
      });
      assert.equal(fourthOwned.ok, false, h.label);
      if (!fourthOwned.ok) assert.equal(fourthOwned.code, "CONFLICT");

      // After END_MS passes, Alice's previous 3 leagues are ended -> can create again
      const afterEnd = await h.repo.createLeague({
        ownerId: "alice",
        name: "다음 시즌 리그",
        visibility: "public",
        competitionScope: [],
        maxMembers: 10,
        startsAt: new Date(END_MS + 10_000),
        joinDeadline: new Date(END_MS + 10_000),
        endsAt: new Date(END_MS + 100_000),
        nowMs: END_MS + 1,
      });
      assert.equal(afterEnd.ok, true, `${h.label} owned after previous ended`);

      // Create 11 active leagues owned by separate hosts, then have Bob join 10 -> 11th rejected
      const leagueIds: string[] = [];
      for (let i = 0; i < MAX_JOINED_ACTIVE_LEAGUES + 1; i += 1) {
        const hostId = `host-${Math.floor(i / 2)}`;
        const created = await h.repo.createLeague({
          ownerId: hostId,
          ownerNickname: hostId,
          name: `공개 리그 ${i + 1}`,
          visibility: "public",
          competitionScope: [],
          maxMembers: 10,
          startsAt: new Date(START_MS),
          joinDeadline: new Date(START_MS),
          endsAt: new Date(END_MS),
          nowMs: BASE_NOW + i,
        });
        assert.equal(created.ok, true, `${h.label} host league ${i}`);
        if (created.ok) leagueIds.push(created.league.id);
      }

      for (let i = 0; i < MAX_JOINED_ACTIVE_LEAGUES; i += 1) {
        const joined = await h.repo.joinLeague({
          userId: "bob",
          nickname: "밥",
          leagueId: leagueIds[i],
          nowMs: BASE_NOW + 500 + i,
        });
        assert.equal(joined.ok, true, `${h.label} bob join #${i + 1}`);
      }

      const eleventhJoin = await h.repo.joinLeague({
        userId: "bob",
        leagueId: leagueIds[MAX_JOINED_ACTIVE_LEAGUES],
        nowMs: BASE_NOW + 600,
      });
      assert.equal(eleventhJoin.ok, false, `${h.label} bob 11th join`);
      if (!eleventhJoin.ok) assert.equal(eleventhJoin.code, "CONFLICT");

      // Owner of league 0 kicks Bob -> Bob's active count drops to 9 -> 11th join succeeds
      const kicked = await h.repo.kickMember({
        leagueId: leagueIds[0],
        actorId: "host-0",
        targetUserId: "bob",
        nowMs: BASE_NOW + 700,
      });
      assert.equal(kicked.ok, true, `${h.label} kick bob`);

      const retryEleventh = await h.repo.joinLeague({
        userId: "bob",
        leagueId: leagueIds[MAX_JOINED_ACTIVE_LEAGUES],
        nowMs: BASE_NOW + 701,
      });
      assert.equal(retryEleventh.ok, true, `${h.label} bob join after kick`);
    }
  } finally {
    harnesses.forEach((h) => h.cleanup());
  }
});

test("4. joinLeague locks league FOR UPDATE, enforces capacity/deadline/private code/kicked rejoin, and kickMember locks wallet FOR UPDATE", async () => {
  const harnesses = buildHarnesses("join-kick");
  try {
    for (const h of harnesses) {
      const midpoint = computeMaxJoinDeadlineMs(START_MS, END_MS);
      const created = await h.repo.createLeague({
        ownerId: "owner",
        ownerNickname: "방장",
        name: "비공개 친구 리그",
        visibility: "private",
        competitionScope: ["pl-2021"],
        maxMembers: 2,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(midpoint),
        endsAt: new Date(END_MS),
        nowMs: BASE_NOW,
      });
      assert.equal(created.ok, true, h.label);
      if (!created.ok) continue;

      const leagueId = created.league.id;
      const inviteCode = created.league.inviteCode;

      // Private league rejects join by leagueId without inviteCode (403)
      const noCodeJoin = await h.repo.joinLeague({
        userId: "member-1",
        leagueId,
        nowMs: BASE_NOW + 100,
      });
      assert.equal(noCodeJoin.ok, false, h.label);
      if (!noCodeJoin.ok) assert.equal(noCodeJoin.code, "FORBIDDEN");

      // Join after joinDeadline -> 422
      const lateJoin = await h.repo.joinLeague({
        userId: "member-1",
        inviteCode,
        nowMs: midpoint,
      });
      assert.equal(lateJoin.ok, false, h.label);
      if (!lateJoin.ok) assert.equal(lateJoin.code, "UNPROCESSABLE");

      // Join before joinDeadline -> 200 (and locks leagues FOR UPDATE in Postgres)
      if (h.mem) h.mem.stats.forUpdate.length = 0;
      const okJoin = await h.repo.joinLeague({
        userId: "member-1",
        nickname: "멤버1",
        inviteCode,
        nowMs: midpoint - 1,
      });
      assert.equal(okJoin.ok, true, h.label);
      if (h.mem) {
        assert.ok(
          h.mem.stats.forUpdate.includes("leagues"),
          "joinLeague must lock leagues FOR UPDATE"
        );
      }

      // Duplicate active member -> 409
      const dupJoin = await h.repo.joinLeague({
        userId: "member-1",
        inviteCode,
        nowMs: midpoint - 1,
      });
      assert.equal(dupJoin.ok, false, h.label);
      if (!dupJoin.ok) assert.equal(dupJoin.code, "CONFLICT");

      // Capacity reached (maxMembers = 2: owner + member-1) -> 409
      const fullJoin = await h.repo.joinLeague({
        userId: "member-2",
        inviteCode,
        nowMs: midpoint - 1,
      });
      assert.equal(fullJoin.ok, false, h.label);
      if (!fullJoin.ok) assert.equal(fullJoin.code, "CONFLICT");

      // Kick validations: non-owner -> 403, self-kick -> 400
      const nonOwnerKick = await h.repo.kickMember({
        leagueId,
        actorId: "member-1",
        targetUserId: "owner",
        nowMs: START_MS + 1000,
      });
      assert.equal(nonOwnerKick.ok, false, h.label);
      if (!nonOwnerKick.ok) assert.equal(nonOwnerKick.code, "FORBIDDEN");

      const selfKick = await h.repo.kickMember({
        leagueId,
        actorId: "owner",
        targetUserId: "owner",
        nowMs: START_MS + 1000,
      });
      assert.equal(selfKick.ok, false, h.label);
      if (!selfKick.ok) assert.equal(selfKick.code, "INVALID_INPUT");

      // Valid kick locks target wallet FOR UPDATE
      if (h.mem) h.mem.stats.forUpdate.length = 0;
      const kickOk = await h.repo.kickMember({
        leagueId,
        actorId: "owner",
        targetUserId: "member-1",
        nowMs: START_MS + 1000,
      });
      assert.equal(kickOk.ok, true, h.label);
      if (h.mem) {
        assert.deepEqual(
          h.mem.stats.forUpdate,
          ["wallets"],
          "kickMember must lock target wallet FOR UPDATE"
        );
      }

      // Double kick -> 409
      const kickAgain = await h.repo.kickMember({
        leagueId,
        actorId: "owner",
        targetUserId: "member-1",
        nowMs: START_MS + 2000,
      });
      assert.equal(kickAgain.ok, false, h.label);
      if (!kickAgain.ok) assert.equal(kickAgain.code, "CONFLICT");

      // Kicked member cannot rejoin -> 403
      const kickedRejoin = await h.repo.joinLeague({
        userId: "member-1",
        inviteCode,
        nowMs: START_MS + 3000,
      });
      assert.equal(kickedRejoin.ok, false, h.label);
      if (!kickedRejoin.ok) {
        assert.equal(kickedRejoin.code, "FORBIDDEN");
        assert.equal(kickedRejoin.message, "강퇴된 리그에는 다시 참여할 수 없습니다.");
      }

      // Slot freed by kick allows member-2 to join
      const slotOpenJoin = await h.repo.joinLeague({
        userId: "member-2",
        nickname: "멤버2",
        inviteCode,
        nowMs: START_MS + 3000,
      });
      assert.equal(slotOpenJoin.ok, true, h.label);
    }
  } finally {
    harnesses.forEach((h) => h.cleanup());
  }
});

test("5. Public/private listing, detail access control (no email leakage), and invite preview metadata", async () => {
  const harnesses = buildHarnesses("reads");
  try {
    for (const h of harnesses) {
      const pub = await h.repo.createLeague({
        ownerId: "owner-pub",
        ownerNickname: "공개방장",
        ownerEmail: "secret-pub@example.com",
        name: "공개 리그",
        visibility: "public",
        competitionScope: ["pl-2021"],
        maxMembers: 5,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(computeMaxJoinDeadlineMs(START_MS, END_MS)),
        endsAt: new Date(END_MS),
        nowMs: BASE_NOW,
      });
      const priv = await h.repo.createLeague({
        ownerId: "owner-priv",
        ownerNickname: "비공개방장",
        ownerEmail: "secret-priv@example.com",
        name: "비밀 리그",
        visibility: "private",
        competitionScope: [],
        maxMembers: 5,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(computeMaxJoinDeadlineMs(START_MS, END_MS)),
        endsAt: new Date(END_MS),
        nowMs: BASE_NOW + 100,
      });
      assert.equal(pub.ok, true, h.label);
      assert.equal(priv.ok, true, h.label);
      if (!pub.ok || !priv.ok) continue;

      // Public list returns only public leagues
      const publicList = await h.repo.listPublicLeagues(BASE_NOW + 200);
      assert.equal(publicList.length, 1, h.label);
      assert.equal(publicList[0].id, pub.league.id);
      assert.equal(publicList[0].memberCount, 1);

      // Public detail works logged-out and never exposes emails
      const pubGuest = await h.repo.getLeagueDetail(pub.league.id, null, BASE_NOW + 200);
      assert.equal(pubGuest.ok, true, h.label);
      if (pubGuest.ok) {
        assert.equal(pubGuest.league.isMember, false);
        assert.equal(pubGuest.league.myWalletId, null);
        assert.equal(JSON.stringify(pubGuest.league).includes("secret-pub@example.com"), false);
      }

      // Private detail: logged-out -> 401, non-member -> 403, active member -> 200
      const privGuest = await h.repo.getLeagueDetail(priv.league.id, null, BASE_NOW + 200);
      assert.equal(privGuest.ok, false, h.label);
      if (!privGuest.ok) assert.equal(privGuest.code, "AUTH_REQUIRED");

      const privOutsider = await h.repo.getLeagueDetail(priv.league.id, "outsider", BASE_NOW + 200);
      assert.equal(privOutsider.ok, false, h.label);
      if (!privOutsider.ok) assert.equal(privOutsider.code, "FORBIDDEN");

      const privOwner = await h.repo.getLeagueDetail(priv.league.id, "owner-priv", BASE_NOW + 200);
      assert.equal(privOwner.ok, true, h.label);
      if (privOwner.ok) {
        assert.equal(privOwner.league.isOwner, true);
        assert.equal(privOwner.league.myWalletId, priv.walletId);
        assert.equal(JSON.stringify(privOwner.league).includes("secret-priv@example.com"), false);
      }

      // Invite preview works logged-out (safe metadata) and logged-in (membership flags)
      const guestPreview = await h.repo.getLeagueInvitePreview(
        priv.league.inviteCode,
        null,
        BASE_NOW + 300
      );
      assert.equal(guestPreview.ok, true, h.label);
      if (guestPreview.ok) {
        assert.equal(guestPreview.preview.id, priv.league.id);
        assert.equal(guestPreview.preview.name, "비밀 리그");
        assert.equal(guestPreview.preview.memberCount, 1);
        assert.equal(guestPreview.preview.status, "RECRUITING");
        assert.equal(guestPreview.preview.isMember, undefined);
        assert.equal(guestPreview.preview.canJoin, undefined);
      }

      const outsiderPreview = await h.repo.getLeagueInvitePreview(
        priv.league.inviteCode,
        "outsider",
        BASE_NOW + 300
      );
      assert.equal(outsiderPreview.ok, true, h.label);
      if (outsiderPreview.ok) {
        assert.equal(outsiderPreview.preview.isMember, false);
        assert.equal(outsiderPreview.preview.isKicked, false);
        assert.equal(outsiderPreview.preview.canJoin, true);
        assert.equal(outsiderPreview.preview.walletId, null);
      }

      const ownerPreview = await h.repo.getLeagueInvitePreview(
        priv.league.inviteCode,
        "owner-priv",
        BASE_NOW + 300
      );
      assert.equal(ownerPreview.ok, true, h.label);
      if (ownerPreview.ok) {
        assert.equal(ownerPreview.preview.isMember, true);
        assert.equal(ownerPreview.preview.isKicked, false);
        assert.equal(ownerPreview.preview.canJoin, false);
        assert.equal(ownerPreview.preview.walletId, priv.walletId);
      }

      // Outsider joins then gets kicked -> preview reflects isKicked=true, canJoin=false; listMyLeagues excludes kicked
      const joined = await h.repo.joinLeague({
        userId: "outsider",
        inviteCode: priv.league.inviteCode,
        nowMs: BASE_NOW + 400,
      });
      assert.equal(joined.ok, true, h.label);
      const myBeforeKick = await h.repo.listMyLeagues("outsider", BASE_NOW + 500);
      assert.equal(myBeforeKick.length, 1, h.label);
      assert.equal(myBeforeKick[0].walletCashBalance, LEAGUE_STARTING_BALANCE);

      await h.repo.kickMember({
        leagueId: priv.league.id,
        actorId: "owner-priv",
        targetUserId: "outsider",
        nowMs: BASE_NOW + 600,
      });
      const myAfterKick = await h.repo.listMyLeagues("outsider", BASE_NOW + 700);
      assert.equal(myAfterKick.length, 0, h.label);

      const kickedPreview = await h.repo.getLeagueInvitePreview(
        priv.league.inviteCode,
        "outsider",
        BASE_NOW + 700
      );
      assert.equal(kickedPreview.ok, true, h.label);
      if (kickedPreview.ok) {
        assert.equal(kickedPreview.preview.isMember, false);
        assert.equal(kickedPreview.preview.isKicked, true);
        assert.equal(kickedPreview.preview.canJoin, false);
      }

      // Ambiguous-alphabet code (NOPE00) and nonexistent valid code (ZZZZ99) both return NOT_FOUND
      for (const badCode of ["NOPE00", "ZZZZ99"]) {
        const res = await h.repo.getLeagueInvitePreview(badCode, null, BASE_NOW + 700);
        assert.equal(res.ok, false, `${h.label} preview ${badCode}`);
        if (!res.ok) assert.equal(res.code, "NOT_FOUND");
      }
    }
  } finally {
    harnesses.forEach((h) => h.cleanup());
  }
});

test("6. FileLeagueRepository and PostgresLeagueRepository reflect updated wallet cash balance after trades", async () => {
  const mem = new MemoryDrizzleDb(PG_TABLES);
  const pgLeagueRepo = new PostgresLeagueRepository(mem.asDb());
  const pgLedgerRepo = new PostgresLedgerRepository(mem.asDb());

  const tmp = makeTempPaths("balance-sync");
  tmp.cleanup();
  const fileLedgerRepo = new FileLedgerRepository({ ledgerFilePath: tmp.ledgerPath });
  const fileLeagueRepo = new FileLeagueRepository({ ledgerRepo: fileLedgerRepo });

  try {
    for (const pair of [
      { label: "postgres", leagueRepo: pgLeagueRepo, ledgerRepo: pgLedgerRepo },
      { label: "file", leagueRepo: fileLeagueRepo, ledgerRepo: fileLedgerRepo },
    ]) {
      const created = await pair.leagueRepo.createLeague({
        ownerId: "trader",
        ownerNickname: "트레이더",
        name: "잔액 동기화 리그",
        visibility: "public",
        competitionScope: [],
        maxMembers: 10,
        startsAt: new Date(START_MS),
        joinDeadline: new Date(START_MS),
        endsAt: new Date(END_MS),
        nowMs: BASE_NOW,
      });
      assert.equal(created.ok, true, pair.label);
      if (!created.ok) continue;

      const buy = await pair.ledgerRepo.executeOrder({
        userId: "trader",
        walletId: created.walletId,
        idempotencyKey: `sync-${pair.label}`,
        side: "BUY",
        playerId: "p-saka",
        quantity: 2,
        matchStatus: "LIVE",
        basePrice: 10_000,
        currentPrice: 10_000,
        nowMs: START_MS + 10_000,
      });
      assert.equal(buy.success, true, pair.label);

      const myLeagues = await pair.leagueRepo.listMyLeagues("trader", START_MS + 20_000);
      assert.equal(myLeagues.length, 1, pair.label);
      assert.equal(myLeagues[0].walletId, created.walletId);
      assert.equal(myLeagues[0].walletCashBalance, 80_000);
      assert.equal(myLeagues[0].firstFillAt, new Date(START_MS + 10_000).toISOString());
    }
  } finally {
    tmp.cleanup();
  }
});
