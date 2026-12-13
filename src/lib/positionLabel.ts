import { getPositionLine, type PositionLine } from "../types/index.ts";

interface PositionLabelPair {
  /** Standard tactical code for dense surfaces: pitch cards, list rows, chips. */
  code: string;
  /** Natural Korean label for headers, detail views, and tooltips. */
  full: string;
}

const LINE_LABELS: Record<PositionLine, PositionLabelPair> = {
  GK: { code: "GK", full: "골키퍼" },
  DF: { code: "DF", full: "수비수" },
  MF: { code: "MF", full: "미드필더" },
  FW: { code: "FW", full: "공격수" },
};

/**
 * Detailed position codes. Codes follow the broadcast/FM convention so they stay
 * 2~3 characters wide on 5-player pitch rows; side variants of one central role
 * collapse to that role's code (`LCB` -> `CB`, `LDM` -> `CDM`, `LS` -> `ST`).
 * Codes outside this table fall back to their position line (`LINE_LABELS`).
 */
const POSITION_LABELS: Record<string, PositionLabelPair> = {
  GK: LINE_LABELS.GK,
  CB: { code: "CB", full: "센터백" },
  LCB: { code: "CB", full: "센터백" },
  RCB: { code: "CB", full: "센터백" },
  LB: { code: "LB", full: "왼쪽 풀백" },
  RB: { code: "RB", full: "오른쪽 풀백" },
  WB: { code: "WB", full: "윙백" },
  LWB: { code: "LWB", full: "왼쪽 윙백" },
  RWB: { code: "RWB", full: "오른쪽 윙백" },
  DM: { code: "CDM", full: "수비형 미드필더" },
  CDM: { code: "CDM", full: "수비형 미드필더" },
  LDM: { code: "CDM", full: "수비형 미드필더" },
  RDM: { code: "CDM", full: "수비형 미드필더" },
  CM: { code: "CM", full: "중앙 미드필더" },
  LCM: { code: "CM", full: "중앙 미드필더" },
  RCM: { code: "CM", full: "중앙 미드필더" },
  LM: { code: "LM", full: "왼쪽 미드필더" },
  RM: { code: "RM", full: "오른쪽 미드필더" },
  AM: { code: "CAM", full: "공격형 미드필더" },
  CAM: { code: "CAM", full: "공격형 미드필더" },
  LAM: { code: "LAM", full: "왼쪽 공격형 미드필더" },
  RAM: { code: "RAM", full: "오른쪽 공격형 미드필더" },
  LW: { code: "LW", full: "왼쪽 윙어" },
  RW: { code: "RW", full: "오른쪽 윙어" },
  ST: { code: "ST", full: "스트라이커" },
  LS: { code: "ST", full: "스트라이커" },
  RS: { code: "ST", full: "스트라이커" },
  CF: { code: "CF", full: "센터포워드" },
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
 * Standard tactical code for a position (e.g. "LDM" -> "CDM", "Goalkeeper" -> "GK").
 * Use on dense surfaces where width is limited.
 */
export function getPositionCode(pos?: string): string {
  return resolvePositionLabels(pos).code;
}

/**
 * Natural Korean label for a position (e.g. "LAM" -> "왼쪽 공격형 미드필더").
 * Use in headers, detail views, and tooltips.
 */
export function getPositionFullLabel(pos?: string): string {
  return resolvePositionLabels(pos).full;
}

/**
 * Soft badge classes per position line. Hues avoid the price-action green/red so
 * the line color never reads as a price move: GK amber, DF sky, MF indigo, FW orange.
 */
const LINE_BADGE_CLASSES: Record<PositionLine, string> = {
  GK: "border-amber-300 bg-amber-50 text-amber-800",
  DF: "border-sky-300 bg-sky-50 text-sky-800",
  MF: "border-indigo-300 bg-indigo-50 text-indigo-800",
  FW: "border-orange-300 bg-orange-50 text-orange-800",
};

export function getPositionLineBadgeClass(pos?: string): string {
  return LINE_BADGE_CLASSES[getPositionLine(pos)];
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
