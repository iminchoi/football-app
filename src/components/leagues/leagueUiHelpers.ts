import { getCompetitionName } from "@/lib/competitions";
import type { LeagueStatus } from "@/lib/leagues";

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
