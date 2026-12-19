/**
 * Canonical club & national-team color master with perceptual clash detection
 * and automatic away-kit fallback for match displays.
 *
 * Rules:
 * 1. Home team always uses its authentic primary club color.
 * 2. Away team uses its primary color unless it clashes perceptually with the
 *    home team's color, in which case it switches to its away (or third) kit.
 * 3. Unknown clubs fall back to a deterministic name/ID hash and are still
 *    clash-checked against the home color so two teams never look identical.
 * 4. Light kits (e.g., yellow/white) expose dark ink + subtle border via
 *    `getTeamBadgeStyle` so jersey numbers remain legible on light surfaces.
 */

export interface ClubColorSpec {
  primary: string;
  away: string;
  third?: string;
}

export interface TeamColorIdentityInput {
  id?: string | number | null;
  name?: string | null;
  shortName?: string | null;
  fallbackColor?: string | null;
}

export interface ResolvedMatchTeamColors {
  homeColor: string;
  awayColor: string;
  awayUsedAlternate: boolean;
}

export interface TeamBadgeContrastStyle {
  backgroundColor: string;
  color: string;
  borderColor?: string;
}

const HEX_6_RE = /^#?[0-9a-fA-F]{6}$/;
const HEX_3_RE = /^#?[0-9a-fA-F]{3}$/;

export function normalizeHexColor(hex?: string | null): string | null {
  if (!hex || typeof hex !== "string") return null;
  const trimmed = hex.trim();
  if (HEX_6_RE.test(trimmed)) {
    return `#${trimmed.replace(/^#/, "").toUpperCase()}`;
  }
  if (HEX_3_RE.test(trimmed)) {
    const raw = trimmed.replace(/^#/, "").toUpperCase();
    return `#${raw[0]}${raw[0]}${raw[1]}${raw[1]}${raw[2]}${raw[2]}`;
  }
  return null;
}

function hexToRgb(hex: string): [number, number, number] {
  const norm = normalizeHexColor(hex) ?? "#1E293B";
  const r = parseInt(norm.slice(1, 3), 16);
  const g = parseInt(norm.slice(3, 5), 16);
  const b = parseInt(norm.slice(5, 7), 16);
  return [r, g, b];
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h * 60, s, l];
}

/**
 * Redmean weighted Euclidean RGB distance (0..~765).
 * Approximates human perceptual difference between jersey colors without heavy math.
 */
export function computePerceptualColorDistance(hexA: string, hexB: string): number {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  const rMean = (r1 + r2) / 2;
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(
    (2 + rMean / 256) * dr * dr +
      4 * dg * dg +
      (2 + (255 - rMean) / 256) * db * db
  );
}

/**
 * Determine whether two team colors are visually too close to distinguish
 * cleanly in a match header, switcher dot, or pitch jersey badge.
 */
export function areTeamColorsClashing(hexA: string, hexB: string): boolean {
  const normA = normalizeHexColor(hexA);
  const normB = normalizeHexColor(hexB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const dist = computePerceptualColorDistance(normA, normB);
  if (dist < 165) return true;

  const [h1, s1, l1] = rgbToHsl(...hexToRgb(normA));
  const [h2, s2, l2] = rgbToHsl(...hexToRgb(normB));

  // Two dark neutrals (e.g. black vs dark charcoal/navy) clash on small badges
  if (l1 < 0.22 && l2 < 0.22 && dist < 210) return true;

  // Two saturated colors in the same hue family (e.g. bright red vs crimson)
  if (s1 >= 0.35 && s2 >= 0.35) {
    const rawHueDiff = Math.abs(h1 - h2);
    const hueDiff = Math.min(rawHueDiff, 360 - rawHueDiff);
    if (hueDiff < 24 && Math.abs(l1 - l2) < 0.22) {
      return true;
    }
  }

  return false;
}

/**
 * True when a hex color is bright enough that white text loses readability
 * (e.g. Dortmund yellow #FDE100, Lazio sky #87D8F7, white kits #F8FAFC).
 */
export function isLightTeamColor(hex?: string | null): boolean {
  const norm = normalizeHexColor(hex);
  if (!norm) return false;
  const [r, g, b] = hexToRgb(norm);
  return (r * 299 + g * 587 + b * 114) / 1000 > 175;
}

/**
 * Contrast-safe inline CSS style for solid jersey number badges and club dots.
 */
export function getTeamBadgeStyle(hex?: string | null): TeamBadgeContrastStyle {
  const bg = normalizeHexColor(hex) ?? "#1E293B";
  if (isLightTeamColor(bg)) {
    return {
      backgroundColor: bg,
      color: "#0F172A",
      borderColor: "rgba(15, 23, 42, 0.24)",
    };
  }
  return {
    backgroundColor: bg,
    color: "#FFFFFF",
  };
}

// ---------------------------------------------------------------------------
// Authentic Club & National Team Master Color Registry
// ---------------------------------------------------------------------------

interface ClubRegistryEntry {
  spec: ClubColorSpec;
  aliases: readonly string[];
}

const CLUB_COLOR_REGISTRY: readonly ClubRegistryEntry[] = [
  // ---- Premier League ----
  { spec: { primary: "#EF0107", away: "#1E293B", third: "#0F766E" }, aliases: ["arsenal", "arsenal fc", "아스날", "아스널"] },
  { spec: { primary: "#670E36", away: "#95BFE5", third: "#1E293B" }, aliases: ["aston villa", "애스턴 빌라", "아스톤 빌라"] },
  { spec: { primary: "#DA291C", away: "#18181B", third: "#0EA5E9" }, aliases: ["bournemouth", "afc bournemouth", "본머스"] },
  { spec: { primary: "#D20000", away: "#EAB308", third: "#1E293B" }, aliases: ["brentford", "brentford fc", "브렌트포드", "브렌트퍼드"] },
  { spec: { primary: "#0057B8", away: "#FACC15", third: "#18181B" }, aliases: ["brighton", "brighton hove albion", "brighton and hove albion", "브라이튼"] },
  { spec: { primary: "#034694", away: "#FACC15", third: "#18181B" }, aliases: ["chelsea", "chelsea fc", "첼시"] },
  { spec: { primary: "#1B458F", away: "#FACC15", third: "#18181B" }, aliases: ["crystal palace", "크리스탈 팰리스"] },
  { spec: { primary: "#003399", away: "#18181B", third: "#FACC15" }, aliases: ["everton", "에버튼", "에버턴"] },
  { spec: { primary: "#18181B", away: "#E11D48", third: "#0284C7" }, aliases: ["fulham", "풀럼"] },
  { spec: { primary: "#0044A9", away: "#1E293B", third: "#DC2626" }, aliases: ["ipswich", "ipswich town", "입스위치", "입스위치 타운"] },
  { spec: { primary: "#38BDF8", away: "#1E3A8A", third: "#18181B" }, aliases: ["coventry city", "coventry city fc", "코번트리 시티", "코번트리"] },
  { spec: { primary: "#003090", away: "#FACC15", third: "#18181B" }, aliases: ["leicester", "leicester city", "레스터", "레스터 시티"] },
  { spec: { primary: "#C8102E", away: "#0F766E", third: "#1E293B" }, aliases: ["liverpool", "liverpool fc", "리버풀"] },
  { spec: { primary: "#6CABDD", away: "#1C2C5B", third: "#7A263A" }, aliases: ["manchester city", "man city", "맨체스터 시티", "맨시티"] },
  { spec: { primary: "#DA291C", away: "#1E3A8A", third: "#18181B" }, aliases: ["manchester united", "man united", "man utd", "맨체스터 유나이티드", "맨유"] },
  { spec: { primary: "#241F20", away: "#007A4D", third: "#1D4ED8" }, aliases: ["newcastle", "newcastle united", "뉴캐슬", "뉴캐슬 유나이티드"] },
  { spec: { primary: "#DD0000", away: "#1E3A8A", third: "#18181B" }, aliases: ["nottingham forest", "노팅엄", "노팅엄 포레스트"] },
  { spec: { primary: "#D71920", away: "#FACC15", third: "#1E293B" }, aliases: ["southampton", "사우샘프턴"] },
  { spec: { primary: "#132257", away: "#6CABDD", third: "#0F766E" }, aliases: ["tottenham", "tottenham hotspur", "spurs", "토트넘", "토트넘 홋스퍼"] },
  { spec: { primary: "#7A263A", away: "#1BB1E7", third: "#18181B" }, aliases: ["west ham", "west ham united", "웨스트햄"] },
  { spec: { primary: "#FDB913", away: "#18181B", third: "#0F766E" }, aliases: ["wolves", "wolverhampton", "wolverhampton wanderers", "울버햄튼", "울버햄프턴"] },
  { spec: { primary: "#6C1D45", away: "#6CABDD", third: "#18181B" }, aliases: ["burnley", "번리"] },
  { spec: { primary: "#1D428A", away: "#FACC15", third: "#18181B" }, aliases: ["leeds", "leeds united", "리즈", "리즈 유나이티드"] },
  { spec: { primary: "#EB172B", away: "#1E3A8A", third: "#18181B" }, aliases: ["sunderland", "선덜랜드"] },
  { spec: { primary: "#E51937", away: "#1E293B", third: "#FACC15" }, aliases: ["sheffield united", "sheffield utd", "셰필드 유나이티드"] },

  // ---- La Liga ----
  { spec: { primary: "#00529F", away: "#F59E0B", third: "#18181B" }, aliases: ["real madrid", "레알 마드리드"] },
  { spec: { primary: "#A50044", away: "#004D98", third: "#18181B" }, aliases: ["barcelona", "fc barcelona", "바르셀로나", "fc 바르셀로나"] },
  { spec: { primary: "#CB3524", away: "#1B365D", third: "#0F766E" }, aliases: ["atletico madrid", "atlético madrid", "atletico de madrid", "아틀레티코 마드리드"] },
  { spec: { primary: "#EE2523", away: "#18181B", third: "#0057B8" }, aliases: ["athletic club", "athletic bilbao", "아틀레틱 빌바오", "빌바오"] },
  { spec: { primary: "#0067B1", away: "#18181B", third: "#EA580C" }, aliases: ["real sociedad", "레알 소시에다드"] },
  { spec: { primary: "#FDE100", away: "#005187", third: "#18181B" }, aliases: ["villarreal", "비야레알"] },
  { spec: { primary: "#0BB363", away: "#1E293B", third: "#7C3AED" }, aliases: ["real betis", "betis", "레알 베티스", "베티스"] },
  { spec: { primary: "#D40026", away: "#1E293B", third: "#0284C7" }, aliases: ["sevilla", "sevilla fc", "세비야"] },
  { spec: { primary: "#F97316", away: "#18181B", third: "#1D4ED8" }, aliases: ["valencia", "valencia cf", "발렌시아"] },
  { spec: { primary: "#CD2534", away: "#1E3A8A", third: "#18181B" }, aliases: ["girona", "girona fc", "지로나"] },
  { spec: { primary: "#74B9E8", away: "#1E293B", third: "#BE123C" }, aliases: ["celta vigo", "rc celta", "셀타 비고"] },
  { spec: { primary: "#D91A21", away: "#1E3A8A", third: "#18181B" }, aliases: ["osasuna", "오사수나"] },
  { spec: { primary: "#E20613", away: "#18181B", third: "#0284C7" }, aliases: ["mallorca", "rcd mallorca", "마요르카"] },
  { spec: { primary: "#E53027", away: "#18181B", third: "#0EA5E9" }, aliases: ["rayo vallecano", "라요 바예카노"] },
  { spec: { primary: "#005999", away: "#E11D48", third: "#18181B" }, aliases: ["getafe", "헤타페"] },
  { spec: { primary: "#007FC8", away: "#1E293B", third: "#E11D48" }, aliases: ["espanyol", "rcd espanyol", "에스파뇰"] },
  { spec: { primary: "#FACC15", away: "#004D98", third: "#18181B" }, aliases: ["las palmas", "ud las palmas", "라스팔마스"] },
  { spec: { primary: "#0057A8", away: "#18181B", third: "#DC2626" }, aliases: ["alaves", "alavés", "deportivo alaves", "알라베스"] },
  { spec: { primary: "#004D98", away: "#B91C1C", third: "#18181B" }, aliases: ["levante", "levante ud", "레반테"] },
  { spec: { primary: "#00843D", away: "#18181B", third: "#1D4ED8" }, aliases: ["elche", "elche cf", "엘체"] },
  { spec: { primary: "#5B2D86", away: "#FACC15", third: "#18181B" }, aliases: ["valladolid", "real valladolid", "바야돌리드"] },
  { spec: { primary: "#005BAC", away: "#16A34A", third: "#18181B" }, aliases: ["leganes", "leganés", "레가네스"] },
  { spec: { primary: "#004C97", away: "#FACC15", third: "#18181B" }, aliases: ["oviedo", "real oviedo", "오비에도"] },

  // ---- Bundesliga ----
  { spec: { primary: "#DC052D", away: "#1E293B", third: "#005CA9" }, aliases: ["bayern munich", "fc bayern munich", "bayern munchen", "fc bayern münchen", "바이에른 뮌헨", "뮌헨"] },
  { spec: { primary: "#FDE100", away: "#18181B", third: "#334155" }, aliases: ["borussia dortmund", "dortmund", "bvb", "도르트문트", "보루시아 도르트문트"] },
  { spec: { primary: "#E32221", away: "#18181B", third: "#0284C7" }, aliases: ["bayer leverkusen", "leverkusen", "레버쿠젠", "바이어 레버쿠젠"] },
  { spec: { primary: "#DD0741", away: "#1D3557", third: "#18181B" }, aliases: ["rb leipzig", "leipzig", "라이프치히"] },
  { spec: { primary: "#E32219", away: "#1E293B", third: "#005CA9" }, aliases: ["vfb stuttgart", "stuttgart", "슈투트가르트"] },
  { spec: { primary: "#D4011D", away: "#EAB308", third: "#1E293B" }, aliases: ["union berlin", "1 fc union berlin", "fc union berlin", "우니온 베를린"] },
  { spec: { primary: "#18181B", away: "#E1000F", third: "#0284C7" }, aliases: ["eintracht frankfurt", "frankfurt", "프랑크푸르트"] },
  { spec: { primary: "#18181B", away: "#E30613", third: "#0F766E" }, aliases: ["sc freiburg", "freiburg", "프라이부르크"] },
  { spec: { primary: "#65B32E", away: "#1E293B", third: "#0284C7" }, aliases: ["vfl wolfsburg", "wolfsburg", "볼프스부르크"] },
  { spec: { primary: "#18181B", away: "#16A34A", third: "#0284C7" }, aliases: ["borussia monchengladbach", "borussia mönchengladbach", "monchengladbach", "묀헨글라트바흐"] },
  { spec: { primary: "#1D9053", away: "#1E293B", third: "#F97316" }, aliases: ["werder bremen", "sv werder bremen", "브레멘", "베르더 브레멘"] },
  { spec: { primary: "#1961B5", away: "#1E293B", third: "#EA580C" }, aliases: ["hoffenheim", "tsg hoffenheim", "1899 hoffenheim", "호펜하임"] },
  { spec: { primary: "#C3141E", away: "#1E3A8A", third: "#18181B" }, aliases: ["mainz", "mainz 05", "fsv mainz 05", "1 fsv mainz 05", "마인츠"] },
  { spec: { primary: "#BA3733", away: "#166534", third: "#18181B" }, aliases: ["augsburg", "fc augsburg", "아우크스부르크"] },
  { spec: { primary: "#E30613", away: "#003D8F", third: "#18181B" }, aliases: ["heidenheim", "fc heidenheim", "1 fc heidenheim", "하이덴하임"] },
  { spec: { primary: "#624839", away: "#18181B", third: "#D97706" }, aliases: ["st pauli", "fc st pauli", "장크트파울리"] },
  { spec: { primary: "#005CA9", away: "#E30613", third: "#18181B" }, aliases: ["holstein kiel", "kiel", "홀슈타인 킬"] },
  { spec: { primary: "#005CA9", away: "#1E293B", third: "#DC2626" }, aliases: ["bochum", "vfl bochum", "보훔"] },
  { spec: { primary: "#005CA9", away: "#18181B", third: "#DC2626" }, aliases: ["hamburger sv", "hsv", "hamburg", "함부르크"] },
  { spec: { primary: "#ED1C24", away: "#18181B", third: "#0284C7" }, aliases: ["fc koln", "1 fc koln", "1 fc köln", "cologne", "쾰른"] },

  // ---- Serie A ----
  { spec: { primary: "#010E80", away: "#FACC15", third: "#18181B" }, aliases: ["inter", "inter milan", "internazionale", "인테르", "인터 밀란"] },
  { spec: { primary: "#FB090B", away: "#18181B", third: "#0F766E" }, aliases: ["ac milan", "milan", "ac 밀란", "밀란"] },
  { spec: { primary: "#18181B", away: "#FACC15", third: "#0284C7" }, aliases: ["juventus", "유벤투스"] },
  { spec: { primary: "#0087D1", away: "#1E293B", third: "#BE123C" }, aliases: ["napoli", "ssc napoli", "나폴리"] },
  { spec: { primary: "#8E1F2F", away: "#F59E0B", third: "#18181B" }, aliases: ["as roma", "roma", "로마", "as 로마"] },
  { spec: { primary: "#87D8F7", away: "#1E3A8A", third: "#18181B" }, aliases: ["lazio", "ss lazio", "라치오"] },
  { spec: { primary: "#1E71B8", away: "#18181B", third: "#EA580C" }, aliases: ["atalanta", "아탈란타"] },
  { spec: { primary: "#482E92", away: "#18181B", third: "#FACC15" }, aliases: ["fiorentina", "피오렌티나"] },
  { spec: { primary: "#1A2F48", away: "#A21C26", third: "#18181B" }, aliases: ["bologna", "볼로냐"] },
  { spec: { primary: "#8A1E03", away: "#1E293B", third: "#0284C7" }, aliases: ["torino", "토리노"] },
  { spec: { primary: "#18181B", away: "#F59E0B", third: "#0284C7" }, aliases: ["udinese", "우디네세"] },
  { spec: { primary: "#A61C31", away: "#003366", third: "#18181B" }, aliases: ["genoa", "제노아"] },
  { spec: { primary: "#002350", away: "#A81B2C", third: "#18181B" }, aliases: ["cagliari", "칼리아리"] },
  { spec: { primary: "#FACC15", away: "#1E3A8A", third: "#18181B" }, aliases: ["parma", "파르마"] },
  { spec: { primary: "#00579C", away: "#1E293B", third: "#DC2626" }, aliases: ["empoli", "엠폴리"] },
  { spec: { primary: "#FACC15", away: "#C8102E", third: "#18181B" }, aliases: ["lecce", "레체"] },
  { spec: { primary: "#003399", away: "#FACC15", third: "#18181B" }, aliases: ["verona", "hellas verona", "베로나"] },
  { spec: { primary: "#004A99", away: "#1E293B", third: "#16A34A" }, aliases: ["como", "como 1907", "코모"] },
  { spec: { primary: "#E30613", away: "#1E293B", third: "#0284C7" }, aliases: ["monza", "ac monza", "몬차"] },
  { spec: { primary: "#18181B", away: "#F97316", third: "#008057" }, aliases: ["venezia", "베네치아"] },
  { spec: { primary: "#00A752", away: "#18181B", third: "#0284C7" }, aliases: ["sassuolo", "사수올로"] },

  // ---- Ligue 1 ----
  { spec: { primary: "#004170", away: "#DA291C", third: "#18181B" }, aliases: ["paris saint germain", "paris saint-germain", "psg", "파리 생제르맹"] },
  { spec: { primary: "#2FAEE0", away: "#1E293B", third: "#D97706" }, aliases: ["marseille", "olympique marseille", "olympique de marseille", "마르세유"] },
  { spec: { primary: "#14387F", away: "#DA291C", third: "#18181B" }, aliases: ["lyon", "olympique lyonnais", "리옹"] },
  { spec: { primary: "#E51B22", away: "#1E293B", third: "#0F766E" }, aliases: ["monaco", "as monaco", "모나코"] },
  { spec: { primary: "#E01E13", away: "#1E3A8A", third: "#18181B" }, aliases: ["lille", "losc lille", "릴"] },
  { spec: { primary: "#D40026", away: "#18181B", third: "#0284C7" }, aliases: ["nice", "ogc nice", "니스"] },
  { spec: { primary: "#FACC15", away: "#C8102E", third: "#18181B" }, aliases: ["lens", "rc lens", "랑스"] },
  { spec: { primary: "#E4002B", away: "#18181B", third: "#0284C7" }, aliases: ["rennes", "stade rennais", "렌"] },
  { spec: { primary: "#009FE3", away: "#1E293B", third: "#DC2626" }, aliases: ["strasbourg", "rc strasbourg", "스트라스부르"] },
  { spec: { primary: "#FDE100", away: "#009A44", third: "#18181B" }, aliases: ["nantes", "fc nantes", "낭트"] },
  { spec: { primary: "#E2001A", away: "#1E293B", third: "#0284C7" }, aliases: ["brest", "stade brestois", "stade brestois 29", "브레스트"] },
  { spec: { primary: "#5B2D86", away: "#1E293B", third: "#FACC15" }, aliases: ["toulouse", "툴루즈"] },
  { spec: { primary: "#D71920", away: "#1E293B", third: "#0284C7" }, aliases: ["reims", "stade de reims", "랭스"] },
  { spec: { primary: "#003A70", away: "#F97316", third: "#18181B" }, aliases: ["montpellier", "몽펠리에"] },
  { spec: { primary: "#0055A4", away: "#1E293B", third: "#16A34A" }, aliases: ["auxerre", "aj auxerre", "오세르"] },
  { spec: { primary: "#004E9E", away: "#60A5FA", third: "#18181B" }, aliases: ["le havre", "르아브르"] },
  { spec: { primary: "#18181B", away: "#64748B", third: "#0284C7" }, aliases: ["angers", "angers sco", "앙제"] },
  { spec: { primary: "#009A44", away: "#1E293B", third: "#FACC15" }, aliases: ["saint etienne", "as saint etienne", "생테티엔"] },

  // ---- Eredivisie / Primeira Liga / Other UCL Regulars ----
  { spec: { primary: "#D2122E", away: "#1E3A8A", third: "#18181B" }, aliases: ["ajax", "afc ajax", "아약스"] },
  { spec: { primary: "#ED1C24", away: "#1E293B", third: "#0284C7" }, aliases: ["psv", "psv eindhoven", "에인트호번"] },
  { spec: { primary: "#E30613", away: "#166534", third: "#18181B" }, aliases: ["feyenoord", "페예노르트"] },
  { spec: { primary: "#DB0021", away: "#1E293B", third: "#0284C7" }, aliases: ["az alkmaar", "alkmaar", "알크마르"] },
  { spec: { primary: "#E83030", away: "#1E293B", third: "#FACC15" }, aliases: ["benfica", "sl benfica", "벤피카"] },
  { spec: { primary: "#00428C", away: "#FACC15", third: "#18181B" }, aliases: ["fc porto", "porto", "포르투"] },
  { spec: { primary: "#008057", away: "#18181B", third: "#FACC15" }, aliases: ["sporting cp", "sporting lisbon", "sporting", "스포르팅"] },
  { spec: { primary: "#C8102E", away: "#1E293B", third: "#0284C7" }, aliases: ["braga", "sc braga", "브라가"] },
  { spec: { primary: "#018749", away: "#18181B", third: "#FACC15" }, aliases: ["celtic", "셀틱"] },
  { spec: { primary: "#1B458F", away: "#E11D48", third: "#18181B" }, aliases: ["rangers", "레인저스"] },
  { spec: { primary: "#A90432", away: "#FDB912", third: "#18181B" }, aliases: ["galatasaray", "갈라타사라이"] },
  { spec: { primary: "#00205B", away: "#FDE100", third: "#18181B" }, aliases: ["fenerbahce", "fenerbahçe", "페네르바체"] },
  { spec: { primary: "#005CA9", away: "#18181B", third: "#FACC15" }, aliases: ["club brugge", "club brugge kv", "클뤼프 브뤼허"] },
  { spec: { primary: "#F97316", away: "#18181B", third: "#0284C7" }, aliases: ["shakhtar", "shakhtar donetsk", "샤흐타르"] },
  { spec: { primary: "#D71920", away: "#1E3A8A", third: "#18181B" }, aliases: ["salzburg", "red bull salzburg", "rb salzburg", "잘츠부르크"] },
  { spec: { primary: "#005CA9", away: "#FACC15", third: "#18181B" }, aliases: ["dinamo zagreb", "디나모 자그레브"] },
  { spec: { primary: "#E30613", away: "#1E3A8A", third: "#18181B" }, aliases: ["crvena zvezda", "red star belgrade", "츠르베나 즈베즈다"] },
  { spec: { primary: "#FACC15", away: "#18181B", third: "#0284C7" }, aliases: ["young boys", "bsc young boys", "영 보이즈"] },
  { spec: { primary: "#D80027", away: "#1E293B", third: "#0284C7" }, aliases: ["sparta praha", "sparta prague", "스파르타 프라하"] },
  { spec: { primary: "#6E1B2B", away: "#38BDF8", third: "#18181B" }, aliases: ["trabzonspor", "트라브존스포르"] },
  { spec: { primary: "#004D9D", away: "#1E293B", third: "#16A34A" }, aliases: ["schalke 04", "fc schalke 04", "샬케 04"] },
  { spec: { primary: "#F5A12D", away: "#18181B", third: "#0284C7" }, aliases: ["hull city", "hull city afc", "헐 시티"] },
  { spec: { primary: "#E03A3E", away: "#1E293B", third: "#0284C7" }, aliases: ["stoke city", "stoke city fc", "스토크 시티"] },
  { spec: { primary: "#18181B", away: "#C39E6D", third: "#475569" }, aliases: ["lafc", "los angeles fc", "로스앤젤레스 fc"] },
  { spec: { primary: "#FACC15", away: "#1E3A8A", third: "#18181B" }, aliases: ["al nassr", "al-nassr", "알나스르"] },
  { spec: { primary: "#004EA2", away: "#FACC15", third: "#18181B" }, aliases: ["ulsan hd", "ulsan hd fc", "울산 hd"] },
  { spec: { primary: "#00664F", away: "#7B1E3B", third: "#18181B" }, aliases: ["daejeon hana citizen", "daejeon citizen", "대전 하나 시티즌"] },
  { spec: { primary: "#00693E", away: "#1E293B", third: "#FACC15" }, aliases: ["tokyo verdy", "도쿄 베르디"] },
  { spec: { primary: "#F37021", away: "#1E3A8A", third: "#18181B" }, aliases: ["shimizu s-pulse", "shimizu s pulse", "시미즈 에스펄스"] },

  // ---- National Teams (A-Match / World Cup / Euro) ----
  { spec: { primary: "#E6002D", away: "#18181B", third: "#0047A0" }, aliases: ["south korea", "korea republic", "korea", "대한민국", "한국"] },
  { spec: { primary: "#00005B", away: "#0EA5E9", third: "#18181B" }, aliases: ["japan", "일본"] },
  { spec: { primary: "#002395", away: "#1E293B", third: "#DC2626" }, aliases: ["france", "프랑스"] },
  { spec: { primary: "#1E3A8A", away: "#C8102E", third: "#18181B" }, aliases: ["england", "잉글랜드"] },
  { spec: { primary: "#AA151B", away: "#FACC15", third: "#1E3A8A" }, aliases: ["spain", "스페인"] },
  { spec: { primary: "#18181B", away: "#7C3AED", third: "#DC2626" }, aliases: ["germany", "독일"] },
  { spec: { primary: "#FACC15", away: "#004D98", third: "#009C3B" }, aliases: ["brazil", "브라질"] },
  { spec: { primary: "#6CABDD", away: "#1E3A8A", third: "#18181B" }, aliases: ["argentina", "아르헨티나"] },
  { spec: { primary: "#DA291C", away: "#006600", third: "#1E293B" }, aliases: ["portugal", "포르투갈"] },
  { spec: { primary: "#F97316", away: "#1E3A8A", third: "#18181B" }, aliases: ["netherlands", "네덜란드"] },
  { spec: { primary: "#0064AA", away: "#1E293B", third: "#16A34A" }, aliases: ["italy", "이탈리아"] },
  { spec: { primary: "#C8102E", away: "#60A5FA", third: "#18181B" }, aliases: ["belgium", "벨기에"] },
  { spec: { primary: "#E30613", away: "#1E3A8A", third: "#18181B" }, aliases: ["croatia", "크로아티아"] },
  { spec: { primary: "#5BC2E7", away: "#18181B", third: "#1E3A8A" }, aliases: ["uruguay", "우루과이"] },
  { spec: { primary: "#002868", away: "#BF0A30", third: "#18181B" }, aliases: ["usa", "united states", "미국"] },
  { spec: { primary: "#006847", away: "#18181B", third: "#CE1126" }, aliases: ["mexico", "멕시코"] },
  { spec: { primary: "#FACC15", away: "#1E3A8A", third: "#CE1126" }, aliases: ["colombia", "콜롬비아"] },
  { spec: { primary: "#C1272D", away: "#006233", third: "#18181B" }, aliases: ["morocco", "모로코"] },
];

// Curated high-contrast fallback palette for unlisted clubs (well-spaced hues)
const FALLBACK_PALETTE: readonly string[] = [
  "#1E3A8A", // deep royal blue
  "#DC2626", // vivid crimson
  "#0F766E", // deep teal
  "#D97706", // warm amber
  "#6D28D9", // royal violet
  "#0284C7", // azure
  "#BE123C", // rose crimson
  "#15803D", // pitch green
  "#1E293B", // slate charcoal
  "#EA580C", // burnt orange
];

export function normalizeClubKey(raw?: string | null): string {
  if (!raw) return "";
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[.'’\-_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const CLUB_PREFIX_RE =
  /^(?:1\s+|(?:fc|afc|cf|sc|ac|as|ss|ssc|sv|tsg|vfb|vfl|rb|fsv|bsc|rcd|ud|cd|sd|ca|ogc|losc|sk|fk|jk|bk|if|nk|gnk|us|uc|ec|se|cr)\s+)+/i;
const CLUB_SUFFIX_RE =
  /(?:\s+(?:fc|afc|cf|sc|ac|as|ss|ssc|sv|bc|fk|sk|bk|if|kv|cp|club|deportivo))+$/i;

export function stripClubAffixes(normalizedKey: string): string {
  return normalizedKey
    .replace(CLUB_PREFIX_RE, "")
    .replace(CLUB_SUFFIX_RE, "")
    .trim();
}

const EXACT_ALIAS_MAP = new Map<string, ClubRegistryEntry>();

for (const entry of CLUB_COLOR_REGISTRY) {
  for (const alias of entry.aliases) {
    const key = normalizeClubKey(alias);
    if (!key) continue;
    EXACT_ALIAS_MAP.set(key, entry);
    const stripped = stripClubAffixes(key);
    if (stripped && stripped.length >= 4 && !EXACT_ALIAS_MAP.has(stripped)) {
      EXACT_ALIAS_MAP.set(stripped, entry);
    }
  }
}

function fnv1aHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function lookupClubRegistryEntry(
  team: TeamColorIdentityInput
): ClubRegistryEntry | null {
  const candidates = [
    normalizeClubKey(team.name),
    normalizeClubKey(team.shortName),
    typeof team.id === "string" ? normalizeClubKey(team.id) : "",
  ].filter(Boolean);

  for (const key of candidates) {
    const exact = EXACT_ALIAS_MAP.get(key);
    if (exact) return exact;
    const stripped = stripClubAffixes(key);
    if (stripped && stripped !== key) {
      const strippedExact = EXACT_ALIAS_MAP.get(stripped);
      if (strippedExact) return strippedExact;
    }
  }

  return null;
}

/**
 * Look up a club's canonical primary/away/third color spec from name, shortName, or id.
 */
export function lookupClubColorSpec(
  team: TeamColorIdentityInput
): ClubColorSpec | null {
  return lookupClubRegistryEntry(team)?.spec ?? null;
}

/**
 * Canonical English key of a registered club or national team (the first
 * registry alias, e.g. "manchester city" for "맨시티" or "Man City"), or null.
 */
export function lookupCanonicalClubKey(team: TeamColorIdentityInput): string | null {
  return lookupClubRegistryEntry(team)?.aliases[0] ?? null;
}

function buildFallbackSpec(team: TeamColorIdentityInput): ClubColorSpec {
  const seed =
    normalizeClubKey(team.name) ||
    normalizeClubKey(team.shortName) ||
    String(team.id ?? "club");
  const idx = fnv1aHash(seed) % FALLBACK_PALETTE.length;
  const primary = FALLBACK_PALETTE[idx];
  // Offset by 4 slots in the well-spaced palette so primary & away always contrast
  const away = FALLBACK_PALETTE[(idx + 4) % FALLBACK_PALETTE.length];
  const third = FALLBACK_PALETTE[(idx + 7) % FALLBACK_PALETTE.length];
  return { primary, away, third };
}

/**
 * Resolve a single team's authentic primary color (used outside a head-to-head match context).
 */
export function resolveClubPrimaryColor(team: TeamColorIdentityInput): string {
  const known = lookupClubColorSpec(team);
  if (known) return known.primary;
  const validFallback = normalizeHexColor(team.fallbackColor);
  if (validFallback) return validFallback;
  return buildFallbackSpec(team).primary;
}

/**
 * Resolve authentic home & away colors for a head-to-head match.
 * Guarantees home uses its primary color and away automatically switches to its
 * away/third kit (or maximum-contrast fallback) whenever the two colors clash.
 */
export function resolveMatchTeamColors(
  homeTeam: TeamColorIdentityInput,
  awayTeam: TeamColorIdentityInput
): ResolvedMatchTeamColors {
  const homeSpec = lookupClubColorSpec(homeTeam) ?? buildFallbackSpec(homeTeam);
  const awaySpec = lookupClubColorSpec(awayTeam) ?? buildFallbackSpec(awayTeam);

  const homeColor = homeSpec.primary;

  if (!areTeamColorsClashing(homeColor, awaySpec.primary)) {
    return {
      homeColor,
      awayColor: awaySpec.primary,
      awayUsedAlternate: false,
    };
  }

  if (!areTeamColorsClashing(homeColor, awaySpec.away)) {
    return {
      homeColor,
      awayColor: awaySpec.away,
      awayUsedAlternate: true,
    };
  }

  if (awaySpec.third && !areTeamColorsClashing(homeColor, awaySpec.third)) {
    return {
      homeColor,
      awayColor: awaySpec.third,
      awayUsedAlternate: true,
    };
  }

  // Last resort: pick the highest perceptual-distance color from the fallback palette
  let bestColor = FALLBACK_PALETTE[0];
  let bestDist = -1;
  for (const candidate of FALLBACK_PALETTE) {
    const dist = computePerceptualColorDistance(homeColor, candidate);
    if (dist > bestDist) {
      bestDist = dist;
      bestColor = candidate;
    }
  }

  return {
    homeColor,
    awayColor: bestColor,
    awayUsedAlternate: true,
  };
}
