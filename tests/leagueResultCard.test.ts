import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildLeagueResultSummaryText,
  formatCompetitionLabels,
  formatLeagueDateTime,
  formatLeaguePoints,
  formatLeagueReturnPct,
  getLeagueBadgeMeta,
  getLeagueResultHighlights,
  getLeagueReturnTone,
  getLeagueReturnToneClass,
  shouldPollLeagueDetail,
  type LeagueResultSource,
} from "../src/components/leagues/leagueUiHelpers.ts";
import {
  LIVE_SCORE_REFRESH_MS,
  type LeagueRankingEntry,
  type LeagueStatus,
} from "../src/lib/leagues.ts";

/** Light-theme hex tokens allowed by agents.md section 9. */
const LIGHT_TOKENS = new Set([
  "#F6F8F7",
  "#FFFFFF",
  "#EFF4F2",
  "#D5DDE5",
  "#CBD5E1",
  "#0F172A",
  "#475569",
  "#00985F",
  "#007A4D",
  "#ECFDF5",
  "#6EE7B7",
  "#E11D48",
  "#BE123C",
  "#FFF1F2",
  "#FDA4AF",
]);

function entry(overrides: Partial<LeagueRankingEntry>): LeagueRankingEntry {
  return {
    userId: "u-x",
    nickname: "익명",
    walletId: "w-x",
    rank: null,
    totalValue: 100_000,
    returnPct: 0,
    cashBalance: 100_000,
    holdingsValue: 0,
    firstFillAt: null,
    joinedAt: "2026-12-10T00:00:00.000Z",
    isOwner: false,
    isSelf: false,
    badgeRank: null,
    ...overrides,
  };
}

function ranked(
  rank: number,
  nickname: string,
  totalValue: number,
  returnPct: number,
  extra: Partial<LeagueRankingEntry> = {}
): LeagueRankingEntry {
  return entry({
    userId: `u-${rank}`,
    walletId: `w-${rank}`,
    nickname,
    rank,
    totalValue,
    returnPct,
    cashBalance: 50_000,
    holdingsValue: totalValue - 50_000,
    firstFillAt: `2026-12-11T0${rank}:00:00.000Z`,
    badgeRank: rank <= 3 ? rank : null,
    ...extra,
  });
}

function source(
  rankings: LeagueRankingEntry[],
  unrankedMembers: LeagueRankingEntry[],
  competitionScope: string[] = []
): LeagueResultSource {
  return {
    id: "league-1",
    name: "주말 챌린지",
    startsAt: "2026-12-12T00:00:00.000Z",
    endsAt: "2026-12-14T12:00:00.000Z",
    finalizedAt: "2026-12-14T12:05:00.000Z",
    competitionScope,
    rankings,
    unrankedMembers,
  };
}

test("league detail polls only for an active, unfinalized league with a live match in a visible tab", () => {
  const statuses: LeagueStatus[] = ["RECRUITING", "ACTIVE", "ENDED"];
  const flags = [true, false];
  let trueCount = 0;
  for (const status of statuses) {
    for (const isFinalized of flags) {
      for (const hasLiveMatch of flags) {
        for (const isDocumentVisible of flags) {
          const expected =
            status === "ACTIVE" && !isFinalized && hasLiveMatch && isDocumentVisible;
          const actual = shouldPollLeagueDetail({
            status,
            isFinalized,
            hasLiveMatch,
            isDocumentVisible,
          });
          assert.equal(
            actual,
            expected,
            `${status} finalized=${isFinalized} live=${hasLiveMatch} visible=${isDocumentVisible}`
          );
          if (actual) trueCount += 1;
        }
      }
    }
  }
  assert.equal(trueCount, 1);

  const base = {
    status: "ACTIVE" as const,
    isFinalized: false,
    hasLiveMatch: true,
    isDocumentVisible: true,
  };
  assert.equal(shouldPollLeagueDetail(base), true);
  assert.equal(shouldPollLeagueDetail({ ...base, status: "RECRUITING" }), false);
  assert.equal(shouldPollLeagueDetail({ ...base, status: "ENDED" }), false);
  assert.equal(shouldPollLeagueDetail({ ...base, isFinalized: true }), false);
  assert.equal(shouldPollLeagueDetail({ ...base, hasLiveMatch: false }), false);
  assert.equal(shouldPollLeagueDetail({ ...base, isDocumentVisible: false }), false);
});

test("league polling shares the 60-second live score refresh interval", () => {
  assert.equal(LIVE_SCORE_REFRESH_MS, 60_000);
});

test("return percent formatting signs, rounds to 2 decimals, and collapses negative zero", () => {
  assert.equal(formatLeagueReturnPct(12.34), "+12.34%");
  assert.equal(formatLeagueReturnPct(-3.5), "-3.50%");
  assert.equal(formatLeagueReturnPct(0), "0.00%");
  assert.equal(formatLeagueReturnPct(-0), "0.00%");
  assert.equal(formatLeagueReturnPct(0.004), "0.00%");
  assert.equal(formatLeagueReturnPct(-0.004), "0.00%");
  assert.equal(formatLeagueReturnPct(0.09), "+0.09%");
  assert.equal(formatLeagueReturnPct(-0.125), "-0.13%");
  assert.equal(formatLeagueReturnPct(250), "+250.00%");
  assert.equal(formatLeagueReturnPct(Number.NaN), "0.00%");

  assert.equal(getLeagueReturnTone(0.09), "up");
  assert.equal(getLeagueReturnTone(-0.01), "down");
  assert.equal(getLeagueReturnTone(-0.004), "flat");
  assert.equal(getLeagueReturnToneClass(1), "text-[#007A4D]");
  assert.equal(getLeagueReturnToneClass(-1), "text-[#BE123C]");
  assert.equal(getLeagueReturnToneClass(0), "text-[#475569]");
});

test("point formatting groups thousands and rounds to whole points", () => {
  assert.equal(formatLeaguePoints(100_000), "100,000P");
  assert.equal(formatLeaguePoints(100_090.4), "100,090P");
  assert.equal(formatLeaguePoints(1_234_567), "1,234,567P");
  assert.equal(formatLeaguePoints(0), "0P");
});

test("badge meta covers ranks 1 to 3 with light-theme tokens only", () => {
  const labels = [1, 2, 3].map((rank) => getLeagueBadgeMeta(rank));
  assert.deepEqual(
    labels.map((meta) => meta?.label),
    ["1위", "2위", "3위"]
  );
  assert.deepEqual(
    labels.map((meta) => meta?.ariaLabel),
    ["리그 1위 배지", "리그 2위 배지", "리그 3위 배지"]
  );
  const classNames = labels.map((meta) => meta?.className ?? "");
  assert.equal(new Set(classNames).size, 3, "each rank has a distinct style");
  for (const className of classNames) {
    const hexes = className.match(/#[0-9A-Fa-f]{6}/g) ?? [];
    assert.ok(hexes.length > 0);
    for (const hex of hexes) {
      assert.ok(LIGHT_TOKENS.has(hex.toUpperCase()), `${hex} is a light token`);
    }
  }

  for (const rank of [0, 4, 10, -1, 1.5, null, undefined]) {
    assert.equal(getLeagueBadgeMeta(rank), null, String(rank));
  }
});

test("result highlights pick the podium, the viewer row, and head counts", () => {
  const self = entry({ userId: "u-me", nickname: "나", isSelf: true });
  const detail = source(
    [
      ranked(1, "민수", 112_340, 12.34),
      ranked(2, "지영", 103_500, 3.5),
      ranked(3, "철수", 96_500, -3.5),
      ranked(4, "영희", 95_000, -5),
    ],
    [self]
  );
  const highlights = getLeagueResultHighlights(detail);
  assert.deepEqual(
    highlights.podium.map((item) => item.nickname),
    ["민수", "지영", "철수"]
  );
  assert.equal(highlights.self?.userId, "u-me");
  assert.equal(highlights.rankedCount, 4);
  assert.equal(highlights.participantCount, 5);
});

test("result summary lists the top-3 podium and the viewer's ranked result", () => {
  const detail = source(
    [
      ranked(1, "민수", 112_340, 12.34),
      ranked(2, "지영", 103_500, 3.5),
      ranked(3, "철수", 96_500, -3.5),
      ranked(4, "나", 100_000, 0, { isSelf: true }),
    ],
    [entry({ userId: "u-idle", nickname: "구경꾼" })],
    ["pl-2021"]
  );
  const text = buildLeagueResultSummaryText(detail);
  const lines = text.split("\n");

  assert.equal(lines[0], "[PitchTrade 친구 리그 최종 결과]");
  assert.equal(lines[1], "리그: 주말 챌린지");
  assert.equal(
    lines[2],
    `기간: ${formatLeagueDateTime(detail.startsAt)} ~ ${formatLeagueDateTime(detail.endsAt)}`
  );
  assert.equal(lines[3], `대회: ${formatCompetitionLabels(["pl-2021"]).join(", ")}`);
  assert.equal(lines[4], "참여 5명 · 순위권 4명");
  assert.ok(lines.includes("1위 민수 · 112,340P (+12.34%)"));
  assert.ok(lines.includes("2위 지영 · 103,500P (+3.50%)"));
  assert.ok(lines.includes("3위 철수 · 96,500P (-3.50%)"));
  assert.ok(!lines.some((line) => line.startsWith("4위")), "podium stops at 3rd");
  assert.equal(lines.at(-1), "내 최종 결과: 4위 · 100,000P (0.00%)");
  assert.ok(!text.includes("구경꾼"), "unranked members are not listed");
});

test("result summary handles a single trader and a viewer without fills", () => {
  const detail = source(
    [ranked(1, "민수", 100_090, 0.09)],
    [entry({ userId: "u-me", nickname: "나", isSelf: true })]
  );
  const lines = buildLeagueResultSummaryText(detail).split("\n");
  assert.equal(lines[3], "대회: 전체 대회");
  assert.equal(lines[4], "참여 2명 · 순위권 1명");
  assert.ok(lines.includes("1위 민수 · 100,090P (+0.09%)"));
  assert.ok(!lines.some((line) => line.startsWith("2위")));
  assert.equal(lines.at(-1), "내 최종 결과: 거래 없음 · 100,000P");
});

test("result summary explains an empty ranking when nobody traded", () => {
  const detail = source(
    [],
    [
      entry({ userId: "u-a", nickname: "가", isOwner: true }),
      entry({ userId: "u-b", nickname: "나", isSelf: true }),
    ]
  );
  const lines = buildLeagueResultSummaryText(detail).split("\n");
  assert.equal(lines[4], "참여 2명 · 순위권 0명");
  assert.ok(lines.includes("거래한 참여자가 없어 순위가 없습니다."));
  assert.equal(lines.at(-1), "내 최종 결과: 거래 없음 · 100,000P");
});

test("result summary omits the viewer section for a non-member viewer", () => {
  const detail = source(
    [ranked(1, "민수", 101_000, 1), ranked(2, "지영", 99_000, -1)],
    []
  );
  const text = buildLeagueResultSummaryText(detail);
  assert.ok(!text.includes("내 최종 결과"));
  assert.ok(text.endsWith("2위 지영 · 99,000P (-1.00%)"));
});

test("result summary shows the viewer's podium rank when the viewer placed top 3", () => {
  const detail = source(
    [
      ranked(1, "민수", 101_000, 1),
      ranked(2, "나", 100_000, 0, { isSelf: true }),
    ],
    []
  );
  const lines = buildLeagueResultSummaryText(detail).split("\n");
  assert.ok(lines.includes("2위 나 · 100,000P (0.00%)"));
  assert.equal(lines.at(-1), "내 최종 결과: 2위 · 100,000P (0.00%)");
});
