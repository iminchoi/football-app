import { getPositionLine } from "@/types";

const POSITION_KO_MAP: Record<string, string> = {
  GK: "골키퍼",
  LB: "좌풀백",
  LWB: "좌윙백",
  CB: "센터백",
  LCB: "센터백",
  RCB: "센터백",
  RB: "우풀백",
  RWB: "우윙백",
  DM: "수미",
  CDM: "수미",
  LDM: "수미",
  RDM: "수미",
  CM: "중미",
  LCM: "중미",
  RCM: "중미",
  LM: "좌미",
  RM: "우미",
  LAM: "좌공미",
  CAM: "공미",
  RAM: "우공미",
  LW: "좌윙",
  RW: "우윙",
  ST: "최전방",
  CF: "최전방",
  LS: "최전방",
  RS: "최전방",
  FW: "공격수",
  MF: "미드필더",
  DF: "수비수",
};

/**
 * Convert an English soccer position code (e.g. "LAM", "DM", "CB", "GK") into
 * a concise Korean tactical label for high-legibility UI display.
 */
export function getPositionKoreanLabel(pos?: string): string {
  if (!pos) return "미드필더";
  const key = pos.trim().toUpperCase();
  if (POSITION_KO_MAP[key]) return POSITION_KO_MAP[key];
  const line = getPositionLine(key);
  if (line === "GK") return "골키퍼";
  if (line === "DF") return "수비수";
  if (line === "FW") return "공격수";
  return "미드필더";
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
