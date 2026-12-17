// Relative `.ts` imports keep these pure helpers loadable by node tests
// (`tests/leagueResultCard.test.ts`), which cannot resolve the `@/` alias.
import { getCompetitionName } from "../../lib/competitions.ts";
import {
  LEAGUE_BADGE_MAX_RANK,
  type LeagueDetail,
  type LeagueRankingEntry,
  type LeagueStatus,
} from "../../lib/leagues.ts";

export interface LeagueStatusBadgeMeta {
  label: string;
  className: string;
}

/** Return Korean status text and PitchTrade light-theme badge classes. */
export function getLeagueStatusMeta(status: LeagueStatus): LeagueStatusBadgeMeta {
  switch (status) {
    case "ACTIVE":
      return {
        label: "진행 중",
        className: "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]",
      };
    case "RECRUITING":
      return {
        label: "모집 중",
        className: "border-[#D5DDE5] bg-[#EFF4F2] text-[#0F172A]",
      };
    case "ENDED":
      return {
        label: "종료",
        className: "border-[#CBD5E1] bg-[#F6F8F7] text-[#475569]",
      };
  }
}

/** Format an ISO timestamp in compact Korean date-time notation (`YYYY.MM.DD HH:mm`). */
export function formatLeagueDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "-";
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${year}.${month}.${day} ${hours}:${minutes}`;
}

/** Format an ISO timestamp as local `HH:mm` (ranking refresh time). */
export function formatLeagueClockTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "-";
  const d = new Date(ms);
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${hours}:${minutes}`;
}

/** Format a local Date into an `<input type="datetime-local">` value (`YYYY-MM-DDTHH:mm`). */
export function toDateTimeLocalValue(ms: number): string {
  const d = new Date(ms);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hours = String(d.getHours()).padStart(2, "0");
  const minutes = String(d.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

/** Resolve human-readable Korean labels for a league's `competitionScope`. */
export function formatCompetitionLabels(scope: readonly string[]): string[] {
  if (scope.length === 0) return ["전체 대회"];
  return scope.map((id) => getCompetitionName(id) ?? id);
}

/**
 * Fallback clipboard write using a temporary readonly textarea, restoring the
 * previously focused element without scrolling.
 */
function legacyCopy(text: string): boolean {
  const prevFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText =
    "position:fixed;top:0;left:0;opacity:0;pointer-events:none;";
  document.body.appendChild(ta);
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  prevFocus?.focus({ preventScroll: true });
  return ok;
}

/** Copy plain text to the clipboard using Clipboard API with a legacy fallback. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return legacyCopy(text);
    }
  }
  return legacyCopy(text);
}

/** Round to 2 decimals symmetrically around zero; `-0` collapses to `0`. */
function roundLeagueReturnPct(pct: number): number {
  if (!Number.isFinite(pct)) return 0;
  const rounded = (Math.sign(pct) * Math.round(Math.abs(pct) * 100)) / 100;
  return rounded === 0 ? 0 : rounded;
}

/** Format a league return as `+12.34%`, `-3.50%`, or `0.00%`. */
export function formatLeagueReturnPct(pct: number): string {
  const rounded = roundLeagueReturnPct(pct);
  if (rounded === 0) return "0.00%";
  return `${rounded > 0 ? "+" : "-"}${Math.abs(rounded).toFixed(2)}%`;
}

export type LeagueReturnTone = "up" | "down" | "flat";

/** Direction of a return as displayed (values that round to `0.00%` are flat). */
export function getLeagueReturnTone(pct: number): LeagueReturnTone {
  const rounded = roundLeagueReturnPct(pct);
  if (rounded > 0) return "up";
  if (rounded < 0) return "down";
  return "flat";
}

/** Text color class for a return: rise `#007A4D`, fall `#BE123C`, flat `#475569`. */
export function getLeagueReturnToneClass(pct: number): string {
  switch (getLeagueReturnTone(pct)) {
    case "up":
      return "text-[#007A4D]";
    case "down":
      return "text-[#BE123C]";
    case "flat":
      return "text-[#475569]";
  }
}

/** Format a point amount as `100,000P`. */
export function formatLeaguePoints(value: number): string {
  const safe = Number.isFinite(value) ? Math.round(value) : 0;
  return `${safe.toLocaleString("ko-KR")}P`;
}

export interface LeagueBadgeMeta {
  rank: number;
  /** Visible pill text, e.g. `1위`. */
  label: string;
  /** Accessible name, e.g. `리그 1위 배지`. */
  ariaLabel: string;
  /** Pill border, fill, and text classes. Uses only light-theme tokens (no medal hues). */
  className: string;
}

const LEAGUE_BADGE_CLASS_BY_RANK: Record<number, string> = {
  1: "border-[#00985F] bg-[#00985F] text-[#FFFFFF]",
  2: "border-[#6EE7B7] bg-[#ECFDF5] text-[#007A4D]",
  3: "border-[#CBD5E1] bg-[#EFF4F2] text-[#0F172A]",
};

/** Label and classes for a top-3 badge; null for any other rank. */
export function getLeagueBadgeMeta(
  rank: number | null | undefined
): LeagueBadgeMeta | null {
  if (
    typeof rank !== "number" ||
    !Number.isInteger(rank) ||
    rank < 1 ||
    rank > LEAGUE_BADGE_MAX_RANK
  ) {
    return null;
  }
  return {
    rank,
    label: `${rank}위`,
    ariaLabel: `리그 ${rank}위 배지`,
    className: LEAGUE_BADGE_CLASS_BY_RANK[rank],
  };
}

export interface LeagueDetailPollInput {
  status: LeagueStatus;
  isFinalized: boolean;
  hasLiveMatch: boolean;
  isDocumentVisible: boolean;
}

/**
 * Poll `GET /api/leagues/[id]` only while an active, unfinalized league has a
 * live fixture that can move its ranking and the tab is visible.
 */
export function shouldPollLeagueDetail(input: LeagueDetailPollInput): boolean {
  return (
    input.status === "ACTIVE" &&
    !input.isFinalized &&
    input.hasLiveMatch &&
    input.isDocumentVisible
  );
}

/** Detail fields read by the result card, its PNG, and the text summary. */
export type LeagueResultSource = Pick<
  LeagueDetail,
  | "id"
  | "name"
  | "startsAt"
  | "endsAt"
  | "finalizedAt"
  | "competitionScope"
  | "rankings"
  | "unrankedMembers"
>;

export interface LeagueResultHighlights {
  /** Ranked members holding a top-3 rank, in rank order (0 to 3 entries). */
  podium: LeagueRankingEntry[];
  /** The viewer's own row (ranked or "거래 없음"); null when not a member. */
  self: LeagueRankingEntry | null;
  rankedCount: number;
  participantCount: number;
}

/** Podium, viewer row, and head counts shared by the result card, PNG, and summary. */
export function getLeagueResultHighlights(
  detail: LeagueResultSource
): LeagueResultHighlights {
  const podium = detail.rankings.filter(
    (entry) => entry.rank !== null && entry.rank <= LEAGUE_BADGE_MAX_RANK
  );
  const self =
    detail.rankings.find((entry) => entry.isSelf) ??
    detail.unrankedMembers.find((entry) => entry.isSelf) ??
    null;
  return {
    podium,
    self,
    rankedCount: detail.rankings.length,
    participantCount: detail.rankings.length + detail.unrankedMembers.length,
  };
}

/** One-line summary of a member's final result, e.g. `2위 · 103,500P (+3.50%)`. */
export function formatLeagueFinalResultLine(entry: LeagueRankingEntry): string {
  if (entry.rank === null) {
    return `거래 없음 · ${formatLeaguePoints(entry.totalValue)}`;
  }
  return `${entry.rank}위 · ${formatLeaguePoints(entry.totalValue)} (${formatLeagueReturnPct(entry.returnPct)})`;
}

/** Korean plain-text summary of a finalized league for clipboard sharing. */
export function buildLeagueResultSummaryText(detail: LeagueResultSource): string {
  const { podium, self, rankedCount, participantCount } =
    getLeagueResultHighlights(detail);
  const lines = [
    "[PitchTrade 친구 리그 최종 결과]",
    `리그: ${detail.name}`,
    `기간: ${formatLeagueDateTime(detail.startsAt)} ~ ${formatLeagueDateTime(detail.endsAt)}`,
    `대회: ${formatCompetitionLabels(detail.competitionScope).join(", ")}`,
    `참여 ${participantCount}명 · 순위권 ${rankedCount}명`,
    "",
  ];
  if (podium.length === 0) {
    lines.push("거래한 참여자가 없어 순위가 없습니다.");
  } else {
    for (const entry of podium) {
      lines.push(
        `${entry.rank}위 ${entry.nickname} · ${formatLeaguePoints(entry.totalValue)} (${formatLeagueReturnPct(entry.returnPct)})`
      );
    }
  }
  if (self) {
    lines.push("", `내 최종 결과: ${formatLeagueFinalResultLine(self)}`);
  }
  return lines.join("\n");
}
