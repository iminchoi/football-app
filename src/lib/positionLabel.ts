import { getPositionLine } from "../types/index.ts";

interface PositionLabelPair {
  /** Compact label for dense surfaces: pitch cards, list rows, chips. */
  short: string;
  /** Unabbreviated label for headers, detail views, and tooltips. */
  full: string;
}

const LINE_LABELS = {
  GK: { short: "골키퍼", full: "골키퍼" },
  DF: { short: "수비수", full: "수비수" },
  MF: { short: "미드필더", full: "미드필더" },
  FW: { short: "공격수", full: "공격수" },
} as const satisfies Record<string, PositionLabelPair>;

/**
 * Detailed position codes. Short labels follow one pattern — an optional side
 * prefix (`좌`/`우`) plus the conventional Korean role abbreviation — so every
 * code renders the same label on every screen. Codes outside this table fall
 * back to their position line (`LINE_LABELS`).
 */
const POSITION_LABELS: Record<string, PositionLabelPair> = {
  GK: LINE_LABELS.GK,
  CB: { short: "센터백", full: "센터백" },
  LCB: { short: "센터백", full: "센터백" },
  RCB: { short: "센터백", full: "센터백" },
  LB: { short: "좌풀백", full: "왼쪽 풀백" },
  RB: { short: "우풀백", full: "오른쪽 풀백" },
  WB: { short: "윙백", full: "윙백" },
  LWB: { short: "좌윙백", full: "왼쪽 윙백" },
  RWB: { short: "우윙백", full: "오른쪽 윙백" },
  DM: { short: "수미", full: "수비형 미드필더" },
  CDM: { short: "수미", full: "수비형 미드필더" },
  LDM: { short: "수미", full: "수비형 미드필더" },
  RDM: { short: "수미", full: "수비형 미드필더" },
  CM: { short: "중미", full: "중앙 미드필더" },
  LCM: { short: "중미", full: "중앙 미드필더" },
  RCM: { short: "중미", full: "중앙 미드필더" },
  LM: { short: "좌미", full: "왼쪽 미드필더" },
  RM: { short: "우미", full: "오른쪽 미드필더" },
  AM: { short: "공미", full: "공격형 미드필더" },
  CAM: { short: "공미", full: "공격형 미드필더" },
  LAM: { short: "좌공미", full: "왼쪽 공격형 미드필더" },
  RAM: { short: "우공미", full: "오른쪽 공격형 미드필더" },
  LW: { short: "좌윙", full: "왼쪽 윙어" },
  RW: { short: "우윙", full: "오른쪽 윙어" },
  ST: { short: "최전방", full: "스트라이커" },
  LS: { short: "최전방", full: "스트라이커" },
  RS: { short: "최전방", full: "스트라이커" },
  CF: { short: "최전방", full: "센터포워드" },
  FW: LINE_LABELS.FW,
  MF: LINE_LABELS.MF,
  DF: LINE_LABELS.DF,
};

function resolvePositionLabels(pos?: string): PositionLabelPair {
  if (!pos) return LINE_LABELS.MF;
  const key = pos.trim().toUpperCase();
  return POSITION_LABELS[key] ?? LINE_LABELS[getPositionLine(key)];
}

/**
 * Compact Korean label for an English position code (e.g. "LAM" -> "좌공미").
 * Use on dense surfaces where width is limited.
 */
export function getPositionKoreanLabel(pos?: string): string {
  return resolvePositionLabels(pos).short;
}

/**
 * Unabbreviated Korean label for an English position code
 * (e.g. "LAM" -> "왼쪽 공격형 미드필더"). Use in headers, detail views, and tooltips.
 */
export function getPositionKoreanFullLabel(pos?: string): string {
  return resolvePositionLabels(pos).full;
}

export type PriceHeatmapTone = "SURGE" | "UP" | "FLAT" | "DOWN" | "DROP";

export interface PriceHeatmapStyles {
  tone: PriceHeatmapTone;
  /** Two-tone card top header strip (Sample G) */
  headerClass: string;
  /** Compact inline change pill (Sample A / E) */
  pillClass: string;
  /** Text-only delta color */
  textClass: string;
  /** Subtle card border accent */
  borderClass: string;
}

/**
 * Resolve unified PitchTrade light-theme heatmap color classes from % change:
 * - >= +5%: Surge (#00985F solid)
 * - > 0%: Up (#D8F5E7 / #007A4D)
 * - 0%: Flat (#EFF4F2 / #475569)
 * - <= -4%: Drop (#E11D48 solid)
 * - < 0%: Down (#FFE4E8 / #BE123C)
 */
export function getPriceHeatmapStyles(changePct: number): PriceHeatmapStyles {
  if (changePct >= 5) {
    return {
      tone: "SURGE",
      headerClass: "bg-[#00985F] text-white",
      pillClass: "bg-[#00985F] text-white border border-[#007A4D]",
      textClass: "text-[#007A4D]",
      borderClass: "border-[#00985F]/70",
    };
  }
  if (changePct > 0) {
    return {
      tone: "UP",
      headerClass: "bg-[#D8F5E7] text-[#007A4D]",
      pillClass: "bg-[#ECFDF5] text-[#007A4D] border border-[#6EE7B7]",
      textClass: "text-[#007A4D]",
      borderClass: "border-[#6EE7B7]",
    };
  }
  if (changePct <= -4) {
    return {
      tone: "DROP",
      headerClass: "bg-[#E11D48] text-white",
      pillClass: "bg-[#E11D48] text-white border border-[#BE123C]",
      textClass: "text-[#BE123C]",
      borderClass: "border-[#E11D48]/70",
    };
  }
  if (changePct < 0) {
    return {
      tone: "DOWN",
      headerClass: "bg-[#FFE4E8] text-[#BE123C]",
      pillClass: "bg-[#FFF1F2] text-[#BE123C] border border-[#FDA4AF]",
      textClass: "text-[#BE123C]",
      borderClass: "border-[#FDA4AF]",
    };
  }
  return {
    tone: "FLAT",
    headerClass: "bg-[#EFF4F2] text-[#475569]",
    pillClass: "bg-[#FFFFFF] text-[#475569] border border-[#CBD5E1]",
    textClass: "text-[#475569]",
    borderClass: "border-[#CBD5E1]",
  };
}
