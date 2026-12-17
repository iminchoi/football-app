import type { LeagueRankingEntry } from "@/lib/leagues";
import {
  formatCompetitionLabels,
  formatLeagueDateTime,
  formatLeaguePoints,
  formatLeagueReturnPct,
  getLeagueResultHighlights,
  getLeagueReturnTone,
  type LeagueResultSource,
} from "./leagueUiHelpers";

/**
 * Draws the finalized-league result card with the browser Canvas 2D API and
 * encodes it as PNG. Uses no image library; colors are the light-theme tokens
 * from agents.md section 9.
 */

/** Device-pixel multiplier: the PNG is 2x the logical layout below. */
const SCALE = 2;
const WIDTH = 640;
const OUTER = 24;
const PAD = 32;
const CONTENT_X = OUTER + PAD;
const CONTENT_W = WIDTH - 2 * (OUTER + PAD);

const BRAND_H = 32;
const NAME_LINE_H = 36;
const NAME_MAX_LINES = 2;
const META_LINE_H = 22;
const META_LINES = 3;
const SECTION_TITLE_H = 18;
const ROW_H = 64;
const ROW_GAP = 10;
const PODIUM_SLOTS = 3;
const SELF_BOX_H = 76;
const FOOTER_H = 18;

const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "Pretendard", "Apple SD Gothic Neo", "Malgun Gothic", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

const COLOR = {
  canvas: "#F6F8F7",
  card: "#FFFFFF",
  subBar: "#EFF4F2",
  border: "#D5DDE5",
  neutralBorder: "#CBD5E1",
  title: "#0F172A",
  label: "#475569",
  rise: "#00985F",
  riseText: "#007A4D",
  riseSoft: "#ECFDF5",
  riseBorder: "#6EE7B7",
  fall: "#E11D48",
} as const;

interface PillStyle {
  fill: string;
  stroke: string;
  text: string;
}

/** Mirrors `getLeagueBadgeMeta` classes in `leagueUiHelpers.ts`. */
const PILL_BY_RANK: Record<number, PillStyle> = {
  1: { fill: COLOR.rise, stroke: COLOR.rise, text: COLOR.card },
  2: { fill: COLOR.riseSoft, stroke: COLOR.riseBorder, text: COLOR.riseText },
  3: { fill: COLOR.subBar, stroke: COLOR.neutralBorder, text: COLOR.title },
};

function font(weight: number, size: number): string {
  return `${weight} ${size}px ${FONT_STACK}`;
}

function returnColor(pct: number): string {
  const tone = getLeagueReturnTone(pct);
  if (tone === "up") return COLOR.rise;
  if (tone === "down") return COLOR.fall;
  return COLOR.label;
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string,
  stroke?: { color: string; width: number }
): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  if (stroke) {
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.stroke();
  }
}

/** Shorten `text` with a trailing ellipsis until it fits `maxWidth`. */
function fitText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(`${chars.slice(0, mid).join("")}…`).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return `${chars.slice(0, lo).join("")}…`;
}

/** Character-wise wrap (names often have no spaces); the last line is ellipsized. */
function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const chars = Array.from(text);
  const lines: string[] = [];
  let current = "";
  for (let i = 0; i < chars.length; i += 1) {
    const next = current + chars[i];
    if (current && ctx.measureText(next).width > maxWidth) {
      if (lines.length === maxLines - 1) {
        lines.push(fitText(ctx, current + chars.slice(i).join(""), maxWidth));
        return lines;
      }
      lines.push(current);
      current = chars[i];
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/** Draw a rank pill with its left edge at `x`, vertically centered on `cy`; returns its width. */
function drawRankPill(
  ctx: CanvasRenderingContext2D,
  rank: number,
  x: number,
  cy: number
): number {
  const style = PILL_BY_RANK[rank] ?? PILL_BY_RANK[3];
  const label = `${rank}위`;
  ctx.font = font(900, 14);
  const width = Math.ceil(ctx.measureText(label).width) + 20;
  const height = 26;
  roundedRect(ctx, x, cy - height / 2, width, height, 7, style.fill, {
    color: style.stroke,
    width: 1,
  });
  ctx.fillStyle = style.text;
  ctx.textAlign = "left";
  ctx.fillText(label, x + 10, cy + 1);
  return width;
}

function drawPodiumRow(
  ctx: CanvasRenderingContext2D,
  rank: number,
  entry: LeagueRankingEntry | null,
  y: number
): void {
  const isWinner = rank === 1 && entry !== null;
  roundedRect(
    ctx,
    CONTENT_X,
    y,
    CONTENT_W,
    ROW_H,
    14,
    isWinner ? COLOR.riseSoft : COLOR.canvas,
    { color: isWinner ? COLOR.riseBorder : COLOR.border, width: 1 }
  );
  const cy = y + ROW_H / 2;
  const pillW = drawRankPill(ctx, rank, CONTENT_X + 16, cy);
  const nameX = CONTENT_X + 16 + pillW + 12;
  const rightX = CONTENT_X + CONTENT_W - 16;

  if (!entry) {
    ctx.font = font(700, 15);
    ctx.fillStyle = COLOR.label;
    ctx.textAlign = "left";
    ctx.fillText("해당 없음", nameX, cy + 1);
    return;
  }

  const valueText = formatLeaguePoints(entry.totalValue);
  const pctText = formatLeagueReturnPct(entry.returnPct);
  ctx.font = font(800, 17);
  const valueW = ctx.measureText(valueText).width;
  ctx.font = font(800, 14);
  const pctW = ctx.measureText(pctText).width;
  const rightColumnW = Math.max(valueW, pctW);

  ctx.font = font(800, 17);
  ctx.fillStyle = COLOR.title;
  ctx.textAlign = "left";
  ctx.fillText(
    fitText(ctx, entry.nickname, rightX - rightColumnW - 16 - nameX),
    nameX,
    cy + 1
  );

  ctx.textAlign = "right";
  ctx.fillStyle = COLOR.title;
  ctx.fillText(valueText, rightX, y + 24);
  ctx.font = font(800, 14);
  ctx.fillStyle = returnColor(entry.returnPct);
  ctx.fillText(pctText, rightX, y + 45);
}

function drawSelfBox(
  ctx: CanvasRenderingContext2D,
  self: LeagueRankingEntry,
  y: number
): void {
  roundedRect(ctx, CONTENT_X, y, CONTENT_W, SELF_BOX_H, 14, COLOR.card, {
    color: COLOR.rise,
    width: 1.5,
  });
  const leftX = CONTENT_X + 16;
  const rightX = CONTENT_X + CONTENT_W - 16;

  ctx.textAlign = "left";
  ctx.font = font(800, 13);
  ctx.fillStyle = COLOR.riseText;
  ctx.fillText("내 최종 결과", leftX, y + 22);

  ctx.font = font(900, 22);
  ctx.fillStyle = self.rank === null ? COLOR.label : COLOR.title;
  ctx.fillText(self.rank === null ? "거래 없음" : `${self.rank}위`, leftX, y + 50);

  ctx.textAlign = "right";
  ctx.font = font(800, 17);
  ctx.fillStyle = COLOR.title;
  ctx.fillText(formatLeaguePoints(self.totalValue), rightX, y + 30);
  if (self.rank !== null) {
    ctx.font = font(800, 14);
    ctx.fillStyle = returnColor(self.returnPct);
    ctx.fillText(formatLeagueReturnPct(self.returnPct), rightX, y + 52);
  }
}

/** Draw the result card and encode it as a 2x PNG `Blob`. */
export async function renderLeagueResultCardPng(
  detail: LeagueResultSource
): Promise<Blob> {
  try {
    await document.fonts.ready;
  } catch {
    // Fall back to whatever fonts are already available.
  }

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context is unavailable");

  const { podium, self, rankedCount, participantCount } =
    getLeagueResultHighlights(detail);

  ctx.font = font(900, 28);
  const nameLines = wrapText(ctx, detail.name, CONTENT_W, NAME_MAX_LINES);
  const podiumHeight =
    podium.length === 0 ? ROW_H : PODIUM_SLOTS * ROW_H + (PODIUM_SLOTS - 1) * ROW_GAP;
  const contentHeight =
    BRAND_H +
    24 +
    nameLines.length * NAME_LINE_H +
    12 +
    META_LINES * META_LINE_H +
    20 +
    1 +
    20 +
    SECTION_TITLE_H +
    12 +
    podiumHeight +
    (self ? 20 + SELF_BOX_H : 0) +
    24 +
    FOOTER_H;
  const height = contentHeight + 2 * (OUTER + PAD);

  canvas.width = WIDTH * SCALE;
  canvas.height = height * SCALE;
  ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  ctx.textBaseline = "middle";

  ctx.fillStyle = COLOR.canvas;
  ctx.fillRect(0, 0, WIDTH, height);
  roundedRect(ctx, OUTER, OUTER, WIDTH - 2 * OUTER, height - 2 * OUTER, 24, COLOR.card, {
    color: COLOR.border,
    width: 1,
  });

  let y = OUTER + PAD;

  // Brand row
  roundedRect(ctx, CONTENT_X, y, BRAND_H, BRAND_H, 9, COLOR.rise);
  ctx.font = font(900, 13);
  ctx.fillStyle = COLOR.card;
  ctx.textAlign = "center";
  ctx.fillText("PT", CONTENT_X + BRAND_H / 2, y + BRAND_H / 2 + 1);
  ctx.font = font(900, 17);
  ctx.fillStyle = COLOR.title;
  ctx.textAlign = "left";
  ctx.fillText("PitchTrade", CONTENT_X + BRAND_H + 10, y + BRAND_H / 2 + 1);
  ctx.font = font(800, 13);
  ctx.fillStyle = COLOR.riseText;
  ctx.textAlign = "right";
  ctx.fillText("친구 리그 최종 결과", CONTENT_X + CONTENT_W, y + BRAND_H / 2 + 1);
  y += BRAND_H + 24;

  // League name
  ctx.font = font(900, 28);
  ctx.fillStyle = COLOR.title;
  ctx.textAlign = "left";
  for (const line of nameLines) {
    ctx.fillText(line, CONTENT_X, y + NAME_LINE_H / 2);
    y += NAME_LINE_H;
  }
  y += 12;

  // Period, competitions, head counts
  ctx.font = font(600, 14);
  ctx.fillStyle = COLOR.label;
  const metaLines = [
    `기간  ${formatLeagueDateTime(detail.startsAt)} ~ ${formatLeagueDateTime(detail.endsAt)}`,
    `대회  ${formatCompetitionLabels(detail.competitionScope).join(" · ")}`,
    `참여 ${participantCount}명 · 순위권 ${rankedCount}명`,
  ];
  for (const line of metaLines) {
    ctx.fillText(fitText(ctx, line, CONTENT_W), CONTENT_X, y + META_LINE_H / 2);
    y += META_LINE_H;
  }
  y += 20;

  ctx.fillStyle = COLOR.subBar;
  ctx.fillRect(CONTENT_X, y, CONTENT_W, 1);
  y += 1 + 20;

  ctx.font = font(900, 13);
  ctx.fillStyle = COLOR.label;
  ctx.fillText("TOP 3", CONTENT_X, y + SECTION_TITLE_H / 2);
  y += SECTION_TITLE_H + 12;

  if (podium.length === 0) {
    roundedRect(ctx, CONTENT_X, y, CONTENT_W, ROW_H, 14, COLOR.canvas, {
      color: COLOR.border,
      width: 1,
    });
    ctx.font = font(700, 15);
    ctx.fillStyle = COLOR.label;
    ctx.textAlign = "center";
    ctx.fillText(
      "거래한 참여자가 없어 순위가 없습니다",
      CONTENT_X + CONTENT_W / 2,
      y + ROW_H / 2 + 1
    );
    ctx.textAlign = "left";
    y += ROW_H;
  } else {
    for (let rank = 1; rank <= PODIUM_SLOTS; rank += 1) {
      const entry = podium.find((item) => item.rank === rank) ?? null;
      drawPodiumRow(ctx, rank, entry, y);
      y += ROW_H + (rank < PODIUM_SLOTS ? ROW_GAP : 0);
    }
  }

  if (self) {
    y += 20;
    drawSelfBox(ctx, self, y);
    y += SELF_BOX_H;
  }
  y += 24;

  ctx.font = font(600, 12);
  ctx.fillStyle = COLOR.label;
  ctx.textAlign = "left";
  const footer = detail.finalizedAt
    ? `확정 ${formatLeagueDateTime(detail.finalizedAt)} · PitchTrade 가상 포인트(PT) 기준`
    : "PitchTrade 가상 포인트(PT) 기준";
  ctx.fillText(fitText(ctx, footer, CONTENT_W), CONTENT_X, y + FOOTER_H / 2);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("PNG encoding failed"));
    }, "image/png");
  });
}

/** File name for a downloaded result card, e.g. `pitchtrade-league-<id>.png`. */
export function buildLeagueResultCardFileName(detail: Pick<LeagueResultSource, "id">): string {
  const safeId = detail.id.replace(/[^A-Za-z0-9_-]/g, "");
  return `pitchtrade-league-${safeId || "result"}.png`;
}

/** Trigger a browser download of `blob` through a temporary object URL. */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
