import {
  buildActiveMatchContext,
  type ActiveMatchContext,
  type ApiLineupPlayer,
  type Match,
  type MatchStatus,
  type Player,
  type TeamInfo,
} from "../types/index.ts";
import { isCircuitBreakerActive } from "./orderGate.ts";
import { doesPlayerNameMatch } from "./playerDisplayName.ts";
import { resolveMatchTeamColors } from "./teamColors.ts";

export const PINNED_TODAY_FIXTURE_IDS = ["m-new-ars"] as const;

/**
 * Display priority for league groups on the Matches tab:
 * 1. EPL  2. La Liga  3. Bundesliga  4. Serie A  5. Ligue 1  6. A-Match / International
 * Remaining leagues preserve their existing order after A-Match.
 */
export function getLeagueDisplayOrder(
  leagueId: string,
  isInternational?: boolean
): number {
  const id = (leagueId || "").trim().toLowerCase();
  if (id === "pl-2021" || id === "epl" || id === "pl") return 1;
  if (id === "pd" || id === "laliga") return 2;
  if (id === "bl1" || id === "bundesliga") return 3;
  if (id === "sa" || id === "seriea" || id === "serie") return 4;
  if (id === "fl1" || id === "ligue1") return 5;
  if (
    isInternational ||
    id === "amatch" ||
    id === "wc" ||
    id === "ec" ||
    id === "nl" ||
    id === "ca"
  ) {
    return 6;
  }
  return 100;
}

export const COUNTRY_NAME_KO_MAP: Record<string, string> = {
  egypt: "이집트",
  england: "잉글랜드",
  scotland: "스코틀랜드",
  wales: "웨일스",
  spain: "스페인",
  germany: "독일",
  italy: "이탈리아",
  france: "프랑스",
  netherlands: "네덜란드",
  portugal: "포르투갈",
  belgium: "벨기에",
  turkey: "튀르키예",
  turkiye: "튀르키예",
  greece: "그리스",
  russia: "러시아",
  ukraine: "우크라이나",
  switzerland: "스위스",
  austria: "오스트리아",
  denmark: "덴마크",
  norway: "노르웨이",
  sweden: "스웨덴",
  poland: "폴란드",
  croatia: "크로아티아",
  serbia: "세르비아",
  "czech republic": "체코",
  "czech-republic": "체코",
  israel: "이스라엘",
  bahrain: "바레인",
  "saudi arabia": "사우디아라비아",
  "saudi-arabia": "사우디아라비아",
  uae: "아랍에미리트",
  "united arab emirates": "아랍에미리트",
  "united-arab-emirates": "아랍에미리트",
  qatar: "카타르",
  "south korea": "대한민국",
  "south-korea": "대한민국",
  "korea republic": "대한민국",
  japan: "일본",
  china: "중국",
  australia: "호주",
  usa: "미국",
  "united states": "미국",
  mexico: "멕시코",
  brazil: "브라질",
  argentina: "아르헨티나",
  colombia: "콜롬비아",
  chile: "칠레",
  uruguay: "우루과이",
  morocco: "모로코",
  algeria: "알제리",
  tunisia: "튀니지",
  "south africa": "남아공",
  "south-africa": "남아공",
  ghana: "가나",
  kenya: "케냐",
  nigeria: "나이지리아",
  uganda: "우간다",
  belarus: "벨라루스",
  kazakhstan: "카자흐스탄",
  malaysia: "말레이시아",
  thailand: "태국",
  indonesia: "인도네시아",
  vietnam: "베트남",
  india: "인도",
  kuwait: "쿠웨이트",
  iran: "이란",
  iraq: "이라크",
  jordan: "요르단",
  oman: "오만",
  uzbekistan: "우즈베키스탄",
  romania: "루마니아",
  bulgaria: "불가리아",
  hungary: "헝가리",
  slovakia: "슬로바키아",
  slovenia: "슬로베니아",
  finland: "핀란드",
  iceland: "아이슬란드",
  ireland: "아일랜드",
  "northern ireland": "북아일랜드",
  "northern-ireland": "북아일랜드",
  cyprus: "키프로스",
  ecuador: "에콰도르",
  peru: "페루",
  paraguay: "파라과이",
  venezuela: "베네수엘라",
  bolivia: "볼리비아",
  canada: "캐나다",
  "costa rica": "코스타리카",
  "costa-rica": "코스타리카",
  cameroon: "카메룬",
  senegal: "세네갈",
  "ivory coast": "코트디부아르",
  "ivory-coast": "코트디부아르",
  "new zealand": "뉴질랜드",
  "new-zealand": "뉴질랜드",
  bosnia: "보스니아",
  albania: "알바니아",
  georgia: "조지아",
  armenia: "아르메니아",
  azerbaijan: "아제르바이잔",
  estonia: "에스토니아",
  latvia: "라트비아",
  lithuania: "리투아니아",
  malta: "말타",
  luxembourg: "룩셈부르크",
  world: "국제",
};

const ENGLISH_PREMIER_LEAGUE_IDS = new Set(["pl-2021", "epl", "pl"]);
const ITALY_SERIE_A_IDS = new Set(["sa", "seriea", "serie"]);
const FRANCE_LIGUE_1_IDS = new Set(["fl1", "ligue1"]);

const GENERIC_FOREIGN_LEAGUE_KO: ReadonlyArray<{
  pattern: RegExp;
  koName: string;
}> = [
  { pattern: /^super\s*league$/i, koName: "슈퍼리그" },
  { pattern: /^(first\s*division|division\s*1)$/i, koName: "1부 리그" },
  { pattern: /^primera\s*divisi[oó]n$/i, koName: "프리메라 디비시온" },
  { pattern: /^liga\s*1$/i, koName: "리가 1" },
];

/**
 * Normalize league name and country for display so identically named foreign
 * competitions (e.g., Egypt's "Premier League" `af-league-233`) cannot be
 * mistaken for the English Premier League, Serie A, or Ligue 1 even when a
 * surface omits the country label.
 */
export function formatDisplayLeagueMeta(
  leagueId: string,
  leagueName: string,
  leagueCountry: string
): { leagueName: string; leagueCountry: string } {
  const id = (leagueId || "").trim().toLowerCase();
  const rawName = (leagueName || "").trim();
  const rawCountry = (leagueCountry || "").trim();
  const countryKey = rawCountry.toLowerCase().replace(/\s+/g, " ");
  const koCountry = COUNTRY_NAME_KO_MAP[countryKey] ?? rawCountry;
  const isKoreanCountry = /[가-힣]/.test(koCountry);
  const hasSpecificCountry =
    Boolean(koCountry) &&
    koCountry !== "국제" &&
    koCountry !== "유럽" &&
    countryKey !== "world" &&
    countryKey !== "europe";

  const alreadyMentionsCountry =
    hasSpecificCountry &&
    (rawName.includes(koCountry) ||
      (rawCountry.length >= 3 &&
        rawName.toLowerCase().includes(rawCountry.toLowerCase())));

  let displayName = rawName || "유럽 리그";

  if (
    !ENGLISH_PREMIER_LEAGUE_IDS.has(id) &&
    (/^(premier\s*league|프리미어\s*리그)$/i.test(rawName) ||
      (id.startsWith("af-league-") && /^premier\s*league$/i.test(rawName)))
  ) {
    displayName = hasSpecificCountry
      ? isKoreanCountry
        ? `${koCountry} 프리미어리그`
        : `${rawCountry} Premier League`
      : "해외 프리미어리그";
  } else if (
    !ITALY_SERIE_A_IDS.has(id) &&
    /^(serie\s*a|세리에\s*a)$/i.test(rawName)
  ) {
    displayName = hasSpecificCountry
      ? isKoreanCountry
        ? `${koCountry} 세리에 A`
        : `${rawCountry} Serie A`
      : "해외 세리에 A";
  } else if (
    !FRANCE_LIGUE_1_IDS.has(id) &&
    /^(ligue\s*1|리그\s*1)$/i.test(rawName)
  ) {
    displayName = hasSpecificCountry
      ? isKoreanCountry
        ? `${koCountry} 리그 1`
        : `${rawCountry} Ligue 1`
      : "해외 리그 1";
  } else if (id.startsWith("af-league-") && hasSpecificCountry && !alreadyMentionsCountry) {
    const generic = GENERIC_FOREIGN_LEAGUE_KO.find((g) => g.pattern.test(rawName));
    if (generic) {
      displayName = isKoreanCountry
        ? `${koCountry} ${generic.koName}`
        : `${rawCountry} ${rawName}`;
    }
  }

  return {
    leagueName: displayName,
    leagueCountry: koCountry || "국제",
  };
}

export type MatchClockPhase = "PRE" | "1H" | "HT" | "2H" | "FT";

export interface ResolvedMatchClock {
  status: MatchStatus;
  phase: MatchClockPhase;
  minute: number;
  kickoffTime: string;
  isLive: boolean;
  isHalfTime: boolean;
  isFinished: boolean;
  isUpcoming: boolean;
  /** Compact pill label: "PRE" | "1H 38'" | "HT" | "2H 72'" | "FT" */
  shortLabel: string;
  /** Schedule card & lineup modal label: kickoffTime | "전반 38'" | "하프타임 (HT)" | "후반 72'" | "경기 종료 (FT)" */
  cardLabel: string;
  /** Chart tab label: "경기 예정 (PRE)" | "LIVE 1H 38'" | "LIVE HT" | "LIVE 2H 72'" | "당일 경기 (FT)" */
  chartLabel: string;
}

export interface ResolvedMatchScore {
  homeScore: number;
  awayScore: number;
  hasScore: boolean;
  /** "vs" for PRE, "${homeScore} : ${awayScore}" for LIVE/FT */
  display: string;
}

const CANONICAL_TEAM_ALIAS_MAP: Record<string, string> = {
  // Premier League
  new: "NEW",
  newcastle: "NEW",
  "newcastle united": "NEW",
  "newcastle utd": "NEW",
  뉴캐슬: "NEW",
  "뉴캐슬 유나이티드": "NEW",

  ars: "ARS",
  arsenal: "ARS",
  아스날: "ARS",
  아스널: "ARS",

  tot: "TOT",
  spurs: "TOT",
  tottenham: "TOT",
  "tottenham hotspur": "TOT",
  토트넘: "TOT",
  "토트넘 홋스퍼": "TOT",

  mci: "MCI",
  "man city": "MCI",
  "manchester city": "MCI",
  맨시티: "MCI",
  "맨체스터 시티": "MCI",

  liv: "LIV",
  liverpool: "LIV",
  리버풀: "LIV",

  che: "CHE",
  chelsea: "CHE",
  첼시: "CHE",

  mun: "MUN",
  "man utd": "MUN",
  "man united": "MUN",
  "manchester united": "MUN",
  맨유: "MUN",
  "맨체스터 유나이티드": "MUN",

  // European clubs
  rma: "RMA",
  "real madrid": "RMA",
  "레알 마드리드": "RMA",

  bay: "BAY",
  bayern: "BAY",
  "bayern munich": "BAY",
  "bayern munchen": "BAY",
  "바이에른 뮌헨": "BAY",

  psg: "PSG",
  "paris sg": "PSG",
  "paris saint-germain": "PSG",
  "paris saint germain": "PSG",
  "파리 생제르맹": "PSG",

  bar: "BAR",
  barca: "BAR",
  barcelona: "BAR",
  바르셀로나: "BAR",

  int: "INT",
  inter: "INT",
  "inter milan": "INT",
  internazionale: "INT",
  "internazionale milano": "INT",
  인테르: "INT",
  "인테르 밀란": "INT",

  juv: "JUV",
  juventus: "JUV",
  유벤투스: "JUV",

  atm: "ATM",
  "atletico madrid": "ATM",
  "atlético madrid": "ATM",
  "아틀레티코 마드리드": "ATM",

  nap: "NAP",
  napoli: "NAP",
  "ssc napoli": "NAP",
  나폴리: "NAP",

  ath: "ATH",
  "athletic club": "ATH",
  "athletic bilbao": "ATH",
  "아틀레틱 빌바오": "ATH",

  rso: "RSO",
  "real sociedad": "RSO",
  "레알 소시에다드": "RSO",

  get: "GET",
  getafe: "GET",
  "getafe cf": "GET",
  헤타페: "GET",

  leg: "LEG",
  leganes: "LEG",
  "leganés": "LEG",
  레가네스: "LEG",

  bvb: "BVB",
  dortmund: "BVB",
  "borussia dortmund": "BVB",
  도르트문트: "BVB",

  rbl: "RBL",
  "rb leipzig": "RBL",
  라이프치히: "RBL",
  "rb 라이프치히": "RBL",

  sge: "SGE",
  frankfurt: "SGE",
  "eintracht frankfurt": "SGE",
  프랑크푸르트: "SGE",
  "아인트라흐트 프랑크푸르트": "SGE",

  hof: "HOF",
  hoffenheim: "HOF",
  "tsg hoffenheim": "HOF",
  "1899 hoffenheim": "HOF",
  호펜하임: "HOF",

  aug: "AUG",
  augsburg: "AUG",
  "fc augsburg": "AUG",
  아우크스부르크: "AUG",

  hsv: "HSV",
  hamburg: "HSV",
  "hamburger sv": "HSV",
  함부르크: "HSV",

  m05: "M05",
  mainz: "M05",
  "mainz 05": "M05",
  마인츠: "M05",

  bmg: "BMG",
  monchengladbach: "BMG",
  "borussia monchengladbach": "BMG",
  묀헨글라트바흐: "BMG",

  cry: "CRY",
  "crystal palace": "CRY",
  "크리스탈 팰리스": "CRY",

  avl: "AVL",
  "aston villa": "AVL",
  "애스턴 빌라": "AVL",
  "아스톤 빌라": "AVL",

  ful: "FUL",
  fulham: "FUL",
  풀럼: "FUL",

  bre: "BRE",
  brentford: "BRE",
  브렌트퍼드: "BRE",

  eve: "EVE",
  everton: "EVE",
  에버튼: "EVE",

  bha: "BHA",
  brighton: "BHA",
  브라이튼: "BHA",

  bou: "BOU",
  bournemouth: "BOU",
  "afc bournemouth": "BOU",
  본머스: "BOU",

  ips: "IPS",
  ipswich: "IPS",
  "ipswich town": "IPS",
  "입스위치 타운": "IPS",

  lil: "LIL",
  lille: "LIL",
  "losc lille": "LIL",
  릴: "LIL",

  gen: "GEN",
  genoa: "GEN",
  제노아: "GEN",

  cag: "CAG",
  cagliari: "CAG",
  칼리아리: "CAG",

  fcp: "FCP",
  "por-fc": "FCP",
  porto: "FCP",
  "fc porto": "FCP",
  "fc 포르투": "FCP",

  gal: "GAL",
  galatasaray: "GAL",
  갈라타사라이: "GAL",

  tra: "TRA",
  trabzonspor: "TRA",
  트라브존스포르: "TRA",

  s04: "S04",
  schalke: "S04",
  "schalke 04": "S04",
  "fc schalke 04": "S04",
  "샬케 04": "S04",

  lafc: "LAFC",
  "los angeles fc": "LAFC",
  "로스앤젤레스 fc": "LAFC",

  uls: "ULS",
  "ulsan hd": "ULS",
  "울산 hd": "ULS",

  dhc: "DHC",
  dae: "DHC",
  "daejeon citizen": "DHC",
  "daejeon hana citizen": "DHC",
  "대전 하나 시티즌": "DHC",

  ver: "VER",
  tok: "VER",
  "tokyo verdy": "VER",
  "도쿄 베르디": "VER",

  ssp: "SSP",
  shi: "SSP",
  "shimizu s-pulse": "SSP",
  "shimizu s pulse": "SSP",
  "시미즈 에스펄스": "SSP",

  hul: "HUL",
  "hull city": "HUL",
  "hull city afc": "HUL",
  "헐 시티": "HUL",

  cov: "COV",
  coventry: "COV",
  "coventry city": "COV",
  코번트리: "COV",
  "코번트리 시티": "COV",

  브렌트포드: "BRE",

  // National teams
  kor: "KOR",
  "south korea": "KOR",
  "korea republic": "KOR",
  "republic of korea": "KOR",
  대한민국: "KOR",
  한국: "KOR",

  jpn: "JPN",
  japan: "JPN",
  일본: "JPN",

  eng: "ENG",
  england: "ENG",
  잉글랜드: "ENG",

  esp: "ESP",
  spain: "ESP",
  스페인: "ESP",

  por: "POR",
  prt: "POR",
  portugal: "POR",
  포르투갈: "POR",

  nor: "NOR",
  norway: "NOR",
  노르웨이: "NOR",

  fra: "FRA",
  france: "FRA",
  프랑스: "FRA",

  ger: "GER",
  deu: "GER",
  germany: "GER",
  독일: "GER",

  bra: "BRA",
  brazil: "BRA",
  브라질: "BRA",

  arg: "ARG",
  argentina: "ARG",
  아르헨티나: "ARG",

  ita: "ITA",
  italy: "ITA",
  이탈리아: "ITA",

  ned: "NED",
  nld: "NED",
  netherlands: "NED",
  네덜란드: "NED",

  bel: "BEL",
  belgium: "BEL",
  벨기에: "BEL",
};

function cleanTeamToken(raw?: string): string {
  if (!raw) return "";
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function stripClubSuffixes(token: string): string {
  return token
    .replace(/^(fc|afc|cf|sc|ac|bc|ssc|as)\s+/i, "")
    .replace(/\s+(fc|afc|cf|sc|ac|bc)$/i, "")
    .trim();
}

export function canonicalizeTeamKey(
  team?: Pick<TeamInfo, "id" | "name" | "shortName"> | null
): string {
  if (!team) return "";
  // Check full/stripped club name before shortName/id so shared TLAs (e.g. "FCB" for
  // FC Barcelona vs FC Bayern Munich) always disambiguate cleanly.
  const nameToken = cleanTeamToken(team.name);
  const strippedName = nameToken ? stripClubSuffixes(nameToken) : "";
  const shortToken = cleanTeamToken(team.shortName);
  const idToken = cleanTeamToken(team.id);

  for (const token of [nameToken, strippedName, shortToken, idToken]) {
    if (!token) continue;
    const mapped = CANONICAL_TEAM_ALIAS_MAP[token];
    if (mapped) return mapped;
  }

  if (/^[a-z0-9]{2,4}$/.test(shortToken)) return shortToken.toUpperCase();
  if (/^[a-z0-9]{2,6}$/.test(idToken)) return idToken.toUpperCase();

  return (
    strippedName.replace(/[^a-z0-9가-힣]+/g, "-").toUpperCase() || "UNKNOWN"
  );
}

export function getCanonicalTeamPairKey(
  match: Pick<Match, "homeTeam" | "awayTeam">
): string {
  return `${canonicalizeTeamKey(match.homeTeam)}::${canonicalizeTeamKey(
    match.awayTeam
  )}`;
}

export function toLocalDateStr(date: Date): string {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function parseLocalDateStr(dateStr: string): Date {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

const KST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Date in Korea, which names the match lists of the server, on a device in any time zone. */
export function toKstDateStr(date: Date): string {
  return KST_DATE_FORMATTER.format(date);
}

function toUtcDateStr(utcDateStr?: string): string | null {
  if (!utcDateStr) return null;
  const slice = utcDateStr.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(slice) ? slice : null;
}

function getMatchDateCandidates(match: Match): string[] {
  const dates: string[] = [];
  if (!match.utcDate) return dates;
  const utc = toUtcDateStr(match.utcDate);
  if (utc) dates.push(utc);
  const dt = new Date(match.utcDate);
  if (!Number.isNaN(dt.getTime())) {
    const kst = toKstDateStr(dt);
    if (!dates.includes(kst)) dates.push(kst);
    const local = toLocalDateStr(dt);
    if (!dates.includes(local)) dates.push(local);
  }
  return dates;
}

export function isApiBackedMatchId(matchId: string): boolean {
  return matchId.startsWith("fd-") || matchId.startsWith("af-");
}

export function isApiBackedMatch(match: Match): boolean {
  return isApiBackedMatchId(match.id) || Boolean(match.utcDate);
}

/**
 * Determine whether two Match objects represent the exact same fixture
 * (matching by ID or canonical team pair + compatible date/fixture identity).
 */
export function isSameMatchFixture(
  a: Match,
  b: Match,
  isTodayOrDateStr?: boolean | string
): boolean {
  if (a.id === b.id) return true;
  if (getCanonicalTeamPairKey(a) !== getCanonicalTeamPairKey(b)) return false;

  const contextDateStr =
    typeof isTodayOrDateStr === "string" ? isTodayOrDateStr : undefined;
  const isToday = isTodayOrDateStr === true || Boolean(contextDateStr);

  const aDates = getMatchDateCandidates(a);
  const bDates = getMatchDateCandidates(b);

  if (aDates.length > 0 && bDates.length > 0) {
    return aDates.some((d) => bDates.includes(d));
  }

  if (aDates.length > 0 && bDates.length === 0) {
    if (b.dateKey && b.dateKey !== "TODAY") return false;
    if (contextDateStr) return aDates.includes(contextDateStr);
    return isToday || !b.dateKey;
  }

  if (bDates.length > 0 && aDates.length === 0) {
    if (a.dateKey && a.dateKey !== "TODAY") return false;
    if (contextDateStr) return bDates.includes(contextDateStr);
    return isToday || !a.dateKey;
  }

  if (a.dateKey && b.dateKey) {
    return a.dateKey === b.dateKey;
  }

  return true;
}

function stripLineupMatchEvents(
  list?: ApiLineupPlayer[]
): ApiLineupPlayer[] | undefined {
  if (!Array.isArray(list) || list.length === 0) return undefined;
  return list.map((entry) => ({
    ...(entry.id !== undefined ? { id: entry.id } : {}),
    ...(entry.externalId !== undefined ? { externalId: entry.externalId } : {}),
    name: entry.name,
    ...(entry.position !== undefined ? { position: entry.position } : {}),
    ...(entry.shirtNumber !== undefined
      ? { shirtNumber: entry.shirtNumber }
      : {}),
    ...(entry.team !== undefined ? { team: entry.team } : {}),
    ...(entry.nationalTeam !== undefined
      ? { nationalTeam: entry.nationalTeam }
      : {}),
    ...(entry.age !== undefined ? { age: entry.age } : {}),
    ...(entry.basePrice !== undefined ? { basePrice: entry.basePrice } : {}),
    ...(entry.isCaptain !== undefined ? { isCaptain: entry.isCaptain } : {}),
    ...(entry.rating !== undefined ? { rating: entry.rating } : {}),
  }));
}

/**
 * `match` with the settled facts and the halt of `earlier`, when both show the same running
 * match and `match` has no facts of its own: without them it could not be priced. The age of
 * the detail belongs to the facts, so it comes along; an order then asks for newer data.
 */
export function keepMatchFacts(match: Match, earlier: Match): Match {
  const { pricingFacts, unsettled, haltedAtMs, stoppagePlayed, detailFetchedAtMs } = earlier;
  if (
    match.id !== earlier.id ||
    match.pricingFacts ||
    match.unsettled ||
    match.isScoreSettling ||
    !(pricingFacts || unsettled) ||
    !resolveMatchClock(match).isLive ||
    !resolveMatchClock(earlier).isLive
  ) {
    return match;
  }
  const kept: Match = {
    ...match,
    ...(pricingFacts ? { pricingFacts } : {}),
    ...(unsettled ? { unsettled } : {}),
    ...(haltedAtMs !== undefined ? { haltedAtMs } : {}),
    ...(stoppagePlayed ? { stoppagePlayed } : {}),
  };
  if (detailFetchedAtMs === undefined) delete kept.detailFetchedAtMs;
  else kept.detailFetchedAtMs = detailFetchedAtMs;
  return kept;
}

/**
 * `match` with the details that only `other` has: lineups, benches, events, prices, and rates.
 * Clock, status, and score stay those of `match`, and so does everything it knows itself.
 * Details of a running match never enter a finished one: they end before its last minutes.
 * Returns the same object when nothing is missing.
 */
function addMissingDetail(match: Match, other: Match): Match {
  const { isFinished, isUpcoming } = resolveMatchClock(match);
  if (isFinished && !resolveMatchClock(other).isFinished) return match;
  const lacksLineup = (["homeTeam", "awayTeam"] as const).some((side) =>
    (["lineup", "bench"] as const).some(
      (key) => !match[side][key]?.length && other[side][key]?.length
    )
  );
  // After a fetched detail an empty list means that there are no events.
  const lacksEvents =
    !isUpcoming &&
    match.providerMode !== "SCORE_ONLY" &&
    !match.detailFetched &&
    !match.events?.length &&
    Boolean(other.events?.length);
  const lacksFacts = isFinished
    ? !match.pricingFacts && other.pricingFacts !== undefined
    : keepMatchFacts(match, other) !== match;
  const lacksRates = !match.pricingRates && other.pricingRates !== undefined;
  const lacksTimeline = isFinished && !match.scoringTimeline && other.scoringTimeline;
  // An empty lineup is final only for the status it was fetched in.
  const lacksFetched =
    !match.detailFetched && other.detailFetched === true && match.rawStatus === other.rawStatus;
  if (!(lacksLineup || lacksEvents || lacksFacts || lacksRates || lacksTimeline || lacksFetched)) {
    return match;
  }
  const merged = enrichMatchFromFixture(match, other);
  return {
    ...merged,
    events: lacksEvents ? merged.events : match.events,
    ...(lacksFacts
      ? {
          pricingFacts: other.pricingFacts,
          stoppagePlayed: other.stoppagePlayed,
          ...(other.isScoreSettling ? { isScoreSettling: true } : {}),
        }
      : {}),
    ...(lacksRates ? { pricingRates: other.pricingRates, areRatesUnknown: undefined } : {}),
    ...(lacksTimeline ? { scoringTimeline: other.scoringTimeline } : {}),
    ...(lacksFetched ? { detailFetched: true } : {}),
  };
}

/**
 * Enrich an authoritative primary match record (e.g., live API match) with
 * structural metadata from a matching fixture record without overwriting live
 * clock, status, score, or polluting `SCORE_ONLY` data with dummy replay events. A running
 * match without settled facts keeps those of the fixture (`keepMatchFacts`).
 */
export function enrichMatchFromFixture(primary: Match, fixture: Match): Match {
  const isPrimaryScoreOnly = primary.providerMode === "SCORE_ONLY";
  const isolateFixtureEvents =
    isPrimaryScoreOnly ||
    resolveMatchClock(primary).isUpcoming ||
    (isApiBackedMatch(primary) && !isApiBackedMatch(fixture));

  const homeManager =
    primary.homeManager?.trim() ||
    primary.homeTeam.manager?.trim() ||
    fixture.homeManager?.trim() ||
    fixture.homeTeam.manager?.trim() ||
    undefined;
  const awayManager =
    primary.awayManager?.trim() ||
    primary.awayTeam.manager?.trim() ||
    fixture.awayManager?.trim() ||
    fixture.awayTeam.manager?.trim() ||
    undefined;

  const mergeTeamLineup = (
    primaryList?: ApiLineupPlayer[],
    fixtureList?: ApiLineupPlayer[]
  ): ApiLineupPlayer[] | undefined => {
    if (Array.isArray(primaryList) && primaryList.length > 0) {
      return primaryList;
    }
    if (!Array.isArray(fixtureList) || fixtureList.length === 0) {
      return primaryList;
    }
    return isolateFixtureEvents
      ? stripLineupMatchEvents(fixtureList)
      : fixtureList;
  };

  const homeLineup = mergeTeamLineup(
    primary.homeTeam.lineup,
    fixture.homeTeam.lineup
  );
  const homeBench = mergeTeamLineup(
    primary.homeTeam.bench,
    fixture.homeTeam.bench
  );
  const awayLineup = mergeTeamLineup(
    primary.awayTeam.lineup,
    fixture.awayTeam.lineup
  );
  const awayBench = mergeTeamLineup(
    primary.awayTeam.bench,
    fixture.awayTeam.bench
  );

  // Keep live SCORE_ONLY, UPCOMING, and API-backed matches isolated from static fixture events
  const mergedEvents = isolateFixtureEvents
    ? primary.events
    : Array.isArray(primary.events) && primary.events.length > 0
    ? primary.events
    : fixture.events;

  const hasEnrichedLineups =
    Boolean(homeLineup && homeLineup.length > 0) ||
    Boolean(awayLineup && awayLineup.length > 0);

  return {
    ...keepMatchFacts(primary, fixture),
    ...(primary.utcDate ?? fixture.utcDate
      ? { utcDate: primary.utcDate ?? fixture.utcDate }
      : {}),
    ...(primary.leagueEmblem ?? fixture.leagueEmblem
      ? { leagueEmblem: primary.leagueEmblem ?? fixture.leagueEmblem }
      : {}),
    ...(primary.usesDummyLineup !== undefined
      ? { usesDummyLineup: hasEnrichedLineups ? false : primary.usesDummyLineup }
      : {}),
    ...(homeManager ? { homeManager } : {}),
    ...(awayManager ? { awayManager } : {}),
    homeTeam: {
      ...primary.homeTeam,
      ...(primary.homeTeam.crest ?? fixture.homeTeam.crest
        ? { crest: primary.homeTeam.crest ?? fixture.homeTeam.crest }
        : {}),
      formation:
        primary.usesDummyLineup && fixture.homeTeam.formation
          ? fixture.homeTeam.formation
          : primary.homeTeam.formation ?? fixture.homeTeam.formation,
      ...(homeManager ? { manager: homeManager } : {}),
      ...(homeLineup ? { lineup: homeLineup } : {}),
      ...(homeBench ? { bench: homeBench } : {}),
    },
    awayTeam: {
      ...primary.awayTeam,
      ...(primary.awayTeam.crest ?? fixture.awayTeam.crest
        ? { crest: primary.awayTeam.crest ?? fixture.awayTeam.crest }
        : {}),
      formation:
        primary.usesDummyLineup && fixture.awayTeam.formation
          ? fixture.awayTeam.formation
          : primary.awayTeam.formation ?? fixture.awayTeam.formation,
      ...(awayManager ? { manager: awayManager } : {}),
      ...(awayLineup ? { lineup: awayLineup } : {}),
      ...(awayBench ? { bench: awayBench } : {}),
    },
    ...(mergedEvents ? { events: mergedEvents } : {}),
  };
}

/**
 * Deduplicate matches by exact ID or canonical team pair + date identity.
 * API-backed matches take precedence as primary while static metadata is
 * merged from secondary fixture records.
 */
export function deduplicateMatches(
  matches: Match[],
  isTodayOrDateStr?: boolean | string
): Match[] {
  const result: Match[] = [];
  const indexById = new Map<string, number>();
  const indicesByPairKey = new Map<string, number[]>();

  for (const candidate of matches) {
    let existingIdx = indexById.get(candidate.id) ?? -1;
    const pairKey = getCanonicalTeamPairKey(candidate);
    if (existingIdx === -1) {
      const bucket = indicesByPairKey.get(pairKey);
      if (bucket) {
        for (const idx of bucket) {
          if (isSameMatchFixture(result[idx], candidate, isTodayOrDateStr)) {
            existingIdx = idx;
            break;
          }
        }
      }
    }

    if (existingIdx === -1) {
      const newIdx = result.length;
      result.push(candidate);
      indexById.set(candidate.id, newIdx);
      const bucket = indicesByPairKey.get(pairKey);
      if (bucket) {
        bucket.push(newIdx);
      } else {
        indicesByPairKey.set(pairKey, [newIdx]);
      }
      continue;
    }

    const existing = result[existingIdx];
    const candidatePreferred =
      isApiBackedMatch(candidate) && !isApiBackedMatch(existing);
    const merged = candidatePreferred
      ? enrichMatchFromFixture(candidate, existing)
      : enrichMatchFromFixture(existing, candidate);
    result[existingIdx] = merged;
    indexById.set(merged.id, existingIdx);
  }

  return result;
}

/**
 * Guarantee pinned today-only fixtures (such as `m-new-ars` Newcastle vs Arsenal)
 * merge into an existing matching fixture when present (preventing duplicate
 * match cards for the same game), or stay cleanly separated when no matching
 * fixture exists in the live/API list.
 */
export function mergePinnedFixturesForToday(
  fetchedMatches: Match[],
  fixturePool: Match[],
  isToday: boolean,
  todayDateStr?: string
): Match[] {
  const deduped = deduplicateMatches(
    fetchedMatches,
    isToday ? todayDateStr ?? true : false
  );
  if (!isToday) return deduped;

  const plApiSample = deduped.find((m) => m.leagueId === "pl-2021");
  const result = [...deduped];
  const pinnedToInsert: Match[] = [];

  for (const pinnedId of PINNED_TODAY_FIXTURE_IDS) {
    const fixture = fixturePool.find((m) => m.id === pinnedId);
    if (!fixture) continue;

    const existingIdx = result.findIndex((existing) =>
      isSameMatchFixture(existing, fixture, todayDateStr ?? true)
    );

    if (existingIdx !== -1) {
      result[existingIdx] = enrichMatchFromFixture(
        result[existingIdx],
        fixture
      );
      continue;
    }

    pinnedToInsert.push(
      plApiSample
        ? {
            ...fixture,
            leagueId: "pl-2021",
            ...(plApiSample.leagueEmblem
              ? { leagueEmblem: plApiSample.leagueEmblem }
              : {}),
          }
        : fixture
    );
  }

  if (pinnedToInsert.length === 0) return result;
  return [...pinnedToInsert, ...result];
}

/**
 * How long after kickoff a match may still be in play: 90 minutes plus half-time,
 * stoppage time, extra time, penalties, and delays. Late kickoffs (e.g. 23:00 KST)
 * cross midnight inside this window, so they still belong to the next day's list
 * and must not be forced to FT just because their kickoff date is in the past.
 */
export const MATCH_IN_PLAY_WINDOW_MS = 4 * 60 * 60 * 1000;

/** Previous-day matches can still be in play only during the early hours (KST). */
const OVERNIGHT_CARRYOVER_LAST_KST_HOUR = 6;

const KST_HOUR_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Seoul",
  hour: "numeric",
  hourCycle: "h23",
});

/** True when `utcDate` (ISO kickoff) is no more than `MATCH_IN_PLAY_WINDOW_MS` before `nowMs`. */
export function isKickoffWithinInPlayWindow(
  utcDate: string | undefined,
  nowMs: number
): boolean {
  if (!utcDate) return false;
  const kickoffMs = Date.parse(utcDate);
  if (Number.isNaN(kickoffMs)) return false;
  return kickoffMs <= nowMs && nowMs - kickoffMs < MATCH_IN_PLAY_WINDOW_MS;
}

export function isWithinInPlayWindow(match: Match, nowMs: number): boolean {
  return isKickoffWithinInPlayWindow(match.utcDate, nowMs);
}

/**
 * Whether today's list should also pull the previous day's fixtures, so a match that
 * kicked off late yesterday and is still running stays visible after midnight.
 */
export function shouldIncludePreviousDayCarryover(
  requestedDateStr: string,
  todayStr: string,
  nowMs: number
): boolean {
  if (requestedDateStr !== todayStr) return false;
  const kstHour = Number(KST_HOUR_FORMATTER.format(new Date(nowMs)));
  return kstHour < OVERNIGHT_CARRYOVER_LAST_KST_HOUR;
}

/**
 * Previous-day matches to show on today's list: ones still LIVE, plus ones that
 * kicked off within the in-play window (so a just-finished late game keeps its FT
 * card for a while instead of vanishing at the final whistle).
 */
export function selectOvernightCarryoverMatches(
  previousDayMatches: Match[],
  nowMs: number
): Match[] {
  return previousDayMatches.filter(
    (m) => m.status === "LIVE" || isWithinInPlayWindow(m, nowMs)
  );
}

/** Time between two requests of the page for today's matches while one of them can change. */
export const LIVE_MATCH_POLL_MS = 20_000;
/** The server requests a match from this long before its kickoff on (`refreshPlan.ts`). */
const POLL_BEFORE_KICKOFF_MS = 60_000;

/**
 * Whether any real (API-backed) match may be changing right now: LIVE, or listed as UPCOMING
 * from a minute before its kickoff to the end of the in-play window. Drives the live-score
 * refresh so idle days and demo fixtures cause no extra requests.
 */
export function hasLiveApiMatch(matches: readonly Match[], nowMs: number): boolean {
  return matches.some((m) => {
    if (!isApiBackedMatch(m)) return false;
    if (m.status === "LIVE") return true;
    return m.status === "UPCOMING" && isWithinInPlayWindow(m, nowMs + POLL_BEFORE_KICKOFF_MS);
  });
}

/**
 * Text of the market badge: the age of the newest data of a running real match, the countdown
 * to the next price change of demo matches, or null when no price can change. Short, because
 * the header is full.
 */
export function describeMarketUpdate(
  matches: readonly Match[],
  secondsToNextTick: number,
  nowMs: number
): string | null {
  const dataTimes = matches.flatMap((match) =>
    isApiBackedMatch(match) && resolveMatchClock(match).isLive && match.dataAtMs !== undefined
      ? [match.dataAtMs]
      : []
  );
  if (dataTimes.length > 0) {
    const ageSec = Math.max(0, Math.floor((nowMs - Math.max(...dataTimes)) / 1000));
    return ageSec < 100 ? `${ageSec}초 전` : `${Math.floor(ageSec / 60)}분 전`;
  }
  return matches.some((match) => !isApiBackedMatch(match)) ? `${secondsToNextTick}s` : null;
}

/**
 * Force every match dated before today to FT. Demo/A-Match fallbacks reuse the same
 * LIVE fixtures for any requested date, so their date is the requested date; real API
 * matches use their own kickoff date (`utcDate`) and keep their provider status while
 * still inside the in-play window after kickoff.
 */
export function finalizePastMatches(
  list: Match[],
  requestedDateStr: string,
  todayStr: string,
  useKickoffDate: boolean,
  nowMs: number = Date.now()
): Match[] {
  return list.map((m) => {
    const candidates = useKickoffDate ? getMatchDateCandidates(m) : [];
    const isStrictlyPast =
      candidates.length > 0
        ? candidates.every((d) => d < todayStr) && !isWithinInPlayWindow(m, nowMs)
        : requestedDateStr < todayStr;
    if (!isStrictlyPast || m.status === "FT") return m;
    return {
      ...m,
      status: "FT",
      rawStatus: "FINISHED",
      minute: 90,
      kickoffTime: "종료",
      highlightText: `경기 종료 (${m.homeTeam.score ?? 0} : ${
        m.awayTeam.score ?? 0
      })`,
    };
  });
}

/**
 * Force every match dated after today to UPCOMING (PRE) with scores/minutes cleared
 * so fallback fixtures or future dates never appear as LIVE or FT.
 */
export function normalizeFutureMatches(
  list: Match[],
  requestedDateStr: string,
  todayStr: string,
  useKickoffDate: boolean
): Match[] {
  return list.map((m) => {
    const candidates = useKickoffDate ? getMatchDateCandidates(m) : [];
    const isStrictlyFuture =
      candidates.length > 0
        ? candidates.every((d) => d > todayStr)
        : requestedDateStr > todayStr;
    if (!isStrictlyFuture) return m;
    const clock = resolveMatchClock(m);
    const homeLineup = stripLineupMatchEvents(m.homeTeam.lineup);
    const homeBench = stripLineupMatchEvents(m.homeTeam.bench);
    const awayLineup = stripLineupMatchEvents(m.awayTeam.lineup);
    const awayBench = stripLineupMatchEvents(m.awayTeam.bench);
    if (
      clock.isUpcoming &&
      m.minute === undefined &&
      m.homeTeam.score === undefined &&
      m.awayTeam.score === undefined &&
      m.events === undefined &&
      !m.homeTeam.lineup &&
      !m.awayTeam.lineup
    ) {
      return m;
    }
    const nextKickoff =
      m.kickoffTime && m.kickoffTime !== "종료" ? m.kickoffTime : "예정";
    return {
      ...m,
      status: "UPCOMING",
      rawStatus: "SCHEDULED",
      minute: undefined,
      kickoffTime: nextKickoff,
      homeTeam: {
        ...m.homeTeam,
        score: undefined,
        ...(homeLineup ? { lineup: homeLineup } : {}),
        ...(homeBench ? { bench: homeBench } : {}),
      },
      awayTeam: {
        ...m.awayTeam,
        score: undefined,
        ...(awayLineup ? { lineup: awayLineup } : {}),
        ...(awayBench ? { bench: awayBench } : {}),
      },
      events: undefined,
      highlightText: `킥오프 ${nextKickoff} (예정)`,
    };
  });
}

/**
 * Single match-merge path shared by MatchesTabView and useTradeStore.fetchTodayMatches.
 */
export function resolveFetchedMatchesForDate(params: {
  source?: string;
  matches: Match[] | null;
  fallbackMatches: Match[];
  fixturePool: Match[];
  requestedDateStr: string;
  todayStr: string;
  /** Current time; defaults to `Date.now()`. */
  nowMs?: number;
}): Match[] {
  const {
    source,
    matches,
    fallbackMatches,
    fixturePool,
    requestedDateStr,
    todayStr,
    nowMs = Date.now(),
  } = params;
  const isToday = requestedDateStr === todayStr;

  if (source === "API_FOOTBALL") {
    const finalized = normalizeFutureMatches(
      finalizePastMatches(
        Array.isArray(matches) ? matches : [],
        requestedDateStr,
        todayStr,
        true,
        nowMs
      ),
      requestedDateStr,
      todayStr,
      true
    );
    // Real API-Football mode must never inject fake demo LIVE fixtures (e.g. m-new-ars).
    return deduplicateMatches(finalized, isToday ? requestedDateStr : false);
  }

  if (source === "FOOTBALL_DATA_API") {
    const finalized = normalizeFutureMatches(
      finalizePastMatches(
        Array.isArray(matches) ? matches : [],
        requestedDateStr,
        todayStr,
        true,
        nowMs
      ),
      requestedDateStr,
      todayStr,
      true
    );
    return mergePinnedFixturesForToday(
      finalized,
      fixturePool,
      isToday,
      requestedDateStr
    );
  }

  if (source === "AMATCH_FALLBACK") {
    const finalized = normalizeFutureMatches(
      finalizePastMatches(
        Array.isArray(matches) ? matches : fallbackMatches,
        requestedDateStr,
        todayStr,
        false
      ),
      requestedDateStr,
      todayStr,
      false
    );
    return mergePinnedFixturesForToday(
      finalized,
      fixturePool,
      isToday,
      requestedDateStr
    );
  }

  const diffDays = Math.round(
    (parseLocalDateStr(requestedDateStr).getTime() -
      parseLocalDateStr(todayStr).getTime()) /
      (1000 * 60 * 60 * 24)
  );
  const targetKey =
    diffDays <= -1
      ? "YESTERDAY"
      : diffDays === 0
      ? "TODAY"
      : diffDays === 1
      ? "TOMORROW"
      : "WEEKEND";

  const baseFallback =
    Array.isArray(matches) && matches.length > 0 ? matches : fallbackMatches;
  const filteredMock = baseFallback.filter((m) => m.dateKey === targetKey);
  const resolvedFallback = normalizeFutureMatches(
    finalizePastMatches(
      filteredMock.length > 0 ? filteredMock : baseFallback,
      requestedDateStr,
      todayStr,
      false
    ),
    requestedDateStr,
    todayStr,
    false
  );

  return mergePinnedFixturesForToday(
    resolvedFallback,
    fixturePool,
    isToday,
    requestedDateStr
  );
}

/**
 * Overlay live store match clock/score onto a display match card while keeping
 * finished (FT) and date-scoped non-API UPCOMING cards locked, and never letting
 * a dummy store match overwrite a live API `SCORE_ONLY` match's score or clock.
 */
export function resolveSyncedMatch(
  match: Match,
  storeMatches: Match[],
  todayDateStr: string = toKstDateStr(new Date())
): Match {
  const matchClock = resolveMatchClock(match);
  if (matchClock.isFinished) {
    // The detail of a finished real match is requested on demand and is then only in the store.
    const stored = isApiBackedMatch(match)
      ? storeMatches.find(({ id }) => id === match.id)
      : undefined;
    if (!stored || !resolveMatchClock(stored).isFinished) return match;
    // A score can still be corrected after the end.
    return (stored.dataAtMs ?? 0) > (match.dataAtMs ?? Infinity)
      ? addMissingDetail(stored, match)
      : addMissingDetail(match, stored);
  }

  const exact = storeMatches.find((s) => s.id === match.id);
  const found =
    exact ??
    storeMatches.find(
      (s) =>
        isSameMatchFixture(match, s, todayDateStr) &&
        (!isApiBackedMatch(match) || isApiBackedMatch(s))
    );

  if (!found) return match;
  // The detail of a match in the list of another day is only in that list.
  const canonical =
    found === exact && isApiBackedMatch(match) ? addMissingDetail(found, match) : found;

  if (
    !isApiBackedMatch(match) &&
    matchClock.isUpcoming &&
    !resolveMatchClock(canonical).isUpcoming
  ) {
    return match;
  }

  return {
    ...canonical,
    leagueId: match.leagueId,
    ...(match.leagueEmblem
      ? { leagueEmblem: match.leagueEmblem }
      : canonical.leagueEmblem
      ? { leagueEmblem: canonical.leagueEmblem }
      : {}),
    homeTeam: {
      ...canonical.homeTeam,
      ...(match.homeTeam.crest && !canonical.homeTeam.crest
        ? { crest: match.homeTeam.crest }
        : {}),
    },
    awayTeam: {
      ...canonical.awayTeam,
      ...(match.awayTeam.crest && !canonical.awayTeam.crest
        ? { crest: match.awayTeam.crest }
        : {}),
    },
  };
}

function buildMatchSnapshotFromContext(
  ctx: ActiveMatchContext,
  template?: Match
): Match {
  const status: MatchStatus =
    ctx.status === "FT" ? "FT" : ctx.status === "PRE" ? "UPCOMING" : "LIVE";
  const rawStatus =
    ctx.rawStatus ??
    (status === "FT"
      ? "FINISHED"
      : status === "UPCOMING"
      ? "SCHEDULED"
      : "IN_PLAY");

  if (template) {
    return {
      ...template,
      status,
      rawStatus,
      minute: status === "FT" ? ctx.minute ?? 90 : ctx.minute ?? template.minute,
      kickoffTime: ctx.kickoffTime || template.kickoffTime,
      homeTeam: {
        ...template.homeTeam,
        score: ctx.homeScore,
      },
      awayTeam: {
        ...template.awayTeam,
        score: ctx.awayScore,
      },
    };
  }

  const resolvedColors = resolveMatchTeamColors(
    { id: ctx.homeTeam.toLowerCase(), name: ctx.homeTeam, shortName: ctx.homeTeam },
    { id: ctx.awayTeam.toLowerCase(), name: ctx.awayTeam, shortName: ctx.awayTeam }
  );

  return {
    id: ctx.matchId,
    leagueId: "other",
    leagueName: ctx.competition,
    leagueCountry: "",
    status,
    rawStatus,
    minute: status === "FT" ? ctx.minute ?? 90 : ctx.minute,
    kickoffTime: ctx.kickoffTime,
    homeTeam: {
      id: ctx.homeTeam.toLowerCase(),
      name: ctx.homeTeam,
      shortName: ctx.homeTeam,
      color: resolvedColors.homeColor,
      score: ctx.homeScore,
    },
    awayTeam: {
      id: ctx.awayTeam.toLowerCase(),
      name: ctx.awayTeam,
      shortName: ctx.awayTeam,
      color: resolvedColors.awayColor,
      score: ctx.awayScore,
    },
  };
}

/**
 * Resolve the live store Match corresponding to an ActiveMatchContext.
 * Preserves finalized past-date FT contexts and date-scoped PRE contexts
 * even if the store holds a live copy for the same fallback fixture ID.
 */
export function resolveSyncedMatchFromContext(
  activeMatchContext: ActiveMatchContext | null | undefined,
  storeMatches: Match[]
): Match | undefined {
  if (!activeMatchContext) return undefined;

  const byId = storeMatches.find((m) => m.id === activeMatchContext.matchId);
  if (byId) {
    const byIdClock = resolveMatchClock(byId);
    if (activeMatchContext.status === "FT" && !byIdClock.isFinished) {
      return buildMatchSnapshotFromContext(activeMatchContext, byId);
    }
    if (
      activeMatchContext.status === "PRE" &&
      !isApiBackedMatch(byId) &&
      !byIdClock.isUpcoming
    ) {
      return buildMatchSnapshotFromContext(activeMatchContext, byId);
    }
    return byId;
  }

  if (
    activeMatchContext.status === "FT" ||
    activeMatchContext.status === "PRE"
  ) {
    return buildMatchSnapshotFromContext(activeMatchContext);
  }

  const targetHome = canonicalizeTeamKey({
    id: activeMatchContext.homeTeam,
    name: activeMatchContext.homeTeam,
    shortName: activeMatchContext.homeTeam,
  });
  const targetAway = canonicalizeTeamKey({
    id: activeMatchContext.awayTeam,
    name: activeMatchContext.awayTeam,
    shortName: activeMatchContext.awayTeam,
  });

  const pairMatches = (m: Match) =>
    canonicalizeTeamKey(m.homeTeam) === targetHome &&
    canonicalizeTeamKey(m.awayTeam) === targetAway;

  return (
    storeMatches.find((m) => resolveMatchClock(m).isLive && pairMatches(m)) ??
    storeMatches.find(pairMatches) ??
    // Without it an order form would take orders for an interrupted match of another date.
    (activeMatchContext.rawStatus === SUSPENDED_RAW_STATUS
      ? buildMatchSnapshotFromContext(activeMatchContext)
      : undefined)
  );
}

/**
 * Resolve the single authoritative live Match object for a player across
 * chart, header, and order views.
 */
/**
 * Return today's authoritative match pool once fetched; fall back to `matches`
 * before initial hydration (or in isolated unit tests that seed `matches` only).
 */
export function resolveActiveTodayMatches(
  matches: Match[],
  todayMatches: Match[],
  hasFetchedTodayMatches: boolean
): Match[] {
  return hasFetchedTodayMatches ? todayMatches : matches;
}

/**
 * True when `match` carries a confirmed non-dummy roster for the player's side
 * (or overall) and `player` does not appear in either starters or bench.
 */
export function isPlayerExcludedByConfirmedLineup(
  player: Player,
  match: Match
): boolean {
  if (match.usesDummyLineup) return false;
  const pKey = canonicalizeTeamKey({
    id: player.teamId,
    name: player.teamName,
    shortName: player.teamShort,
  });
  const matchedTeams = [match.homeTeam, match.awayTeam].filter((team) => {
    const tKey = canonicalizeTeamKey(team);
    return pKey !== "UNKNOWN" && tKey === pKey;
  });
  const teamsToCheck =
    matchedTeams.length > 0 ? matchedTeams : [match.homeTeam, match.awayTeam];
  const roster = teamsToCheck.flatMap((team) => [
    ...(Array.isArray(team.lineup) ? team.lineup : []),
    ...(Array.isArray(team.bench) ? team.bench : []),
  ]);
  if (roster.length === 0) return false;

  const pIdNorm = player.id.trim().toLowerCase();
  const inRoster = roster.some((entry) => {
    const rawId =
      entry.id !== undefined && entry.id !== null
        ? String(entry.id).trim().toLowerCase()
        : "";
    if (
      rawId &&
      (rawId === pIdNorm ||
        `af-p-${rawId}` === pIdNorm ||
        `api-p-${rawId}` === pIdNorm)
    ) {
      return true;
    }
    return Boolean(entry.name && doesPlayerNameMatch(player, entry.name));
  });
  return !inRoster;
}

export function resolveMatchForPlayerView(params: {
  player: Player;
  storeMatches: Match[];
  activeMatchContext?: ActiveMatchContext | null;
  belongsToMatch?: (player: Player, match: Match) => boolean;
}): Match | undefined {
  const { player, storeMatches, activeMatchContext, belongsToMatch } = params;

  const matcher =
    belongsToMatch ??
    ((p: Player, m: Match) => {
      const pKey = canonicalizeTeamKey({
        id: p.teamId,
        name: p.teamName,
        shortName: p.teamShort,
      });
      if (!pKey || pKey === "UNKNOWN") return false;
      return (
        canonicalizeTeamKey(m.homeTeam) === pKey ||
        canonicalizeTeamKey(m.awayTeam) === pKey
      );
    });

  const direct = storeMatches.find((m) => m.id === player.matchId);

  // A running real match that lists the player sets the price, as it does for orders. The
  // player's own fixture can be another one: national-team matches never rebind `matchId`.
  if (!direct || !resolveMatchClock(direct).isLive) {
    const running = storeMatches.find(
      (m) =>
        isApiBackedMatch(m) &&
        resolveMatchClock(m).isLive &&
        [m.homeTeam, m.awayTeam].some(({ lineup }) => lineup?.length) &&
        matcher(player, m) &&
        !isPlayerExcludedByConfirmedLineup(player, m)
    );
    if (running) return running;
  }

  if (activeMatchContext) {
    const byCtx = resolveSyncedMatchFromContext(
      activeMatchContext,
      storeMatches
    );
    // The player's own fixture (`player.matchId`) drives its price ticks, so a
    // context pointing at a different fixture of the same team must not replace
    // it; otherwise quote, clock, and chart would describe different matches.
    if (
      byCtx &&
      (player.matchId === byCtx.id ||
        (matcher(player, byCtx) &&
          (!direct || isSameMatchFixture(direct, byCtx))))
    ) {
      return byCtx;
    }
  }

  if (direct) return direct;

  const liveMatch = storeMatches.find(
    (m) =>
      resolveMatchClock(m).isLive &&
      matcher(player, m) &&
      !isPlayerExcludedByConfirmedLineup(player, m)
  );
  if (liveMatch) return liveMatch;

  return storeMatches.find(
    (m) => matcher(player, m) && !isPlayerExcludedByConfirmedLineup(player, m)
  );
}

function formatClockMinute(minute: number): string {
  const safe = Math.max(0, Math.min(95, Math.round(minute)));
  if (safe > 90) return `90+${safe - 90}'`;
  return `${safe}'`;
}

/** `rawStatus` of an interrupted or abandoned match. */
export const SUSPENDED_RAW_STATUS = "SUSPENDED";

/** Labels of the live states in which no minute is shown. */
const LIVE_STATE_LABELS: Readonly<Record<string, string>> = {
  [SUSPENDED_RAW_STATUS]: "경기 중단",
  ET: "연장전",
  BT: "연장 휴식",
  P: "승부차기",
};

/**
 * Single source of truth for match clock (PRE / 1H / HT / 2H / FT) across
 * schedule cards, lineup/pitch view, market overview, charts, and header.
 * When `match` is provided, its own fields are strictly authoritative;
 * `fallbackContext` is only consulted when `match` is absent.
 */
export function resolveMatchClock(
  match?: Match | null,
  fallbackContext?: ActiveMatchContext | null
): ResolvedMatchClock {
  if (!match && !fallbackContext) {
    return {
      status: "UPCOMING",
      phase: "PRE",
      minute: 0,
      kickoffTime: "일정 없음",
      isLive: false,
      isHalfTime: false,
      isFinished: false,
      isUpcoming: true,
      shortLabel: "PRE",
      cardLabel: "경기 없음",
      chartLabel: "경기 예정 없음",
    };
  }

  const rawStatus = (
    match ? match.rawStatus ?? "" : fallbackContext?.rawStatus ?? ""
  )
    .trim()
    .toUpperCase();

  const isFinished = match
    ? match.status === "FT" ||
      rawStatus === "FINISHED" ||
      rawStatus === "AWARDED"
    : fallbackContext?.status === "FT" ||
      rawStatus === "FINISHED" ||
      rawStatus === "AWARDED";

  const isUpcoming =
    !isFinished &&
    (match
      ? match.status === "UPCOMING" ||
        rawStatus === "TIMED" ||
        rawStatus === "SCHEDULED" ||
        rawStatus === "POSTPONED"
      : fallbackContext?.status === "PRE" ||
        rawStatus === "TIMED" ||
        rawStatus === "SCHEDULED" ||
        rawStatus === "POSTPONED");

  const kickoffTime = match
    ? match.kickoffTime || "예정"
    : fallbackContext?.kickoffTime || "예정";

  if (isFinished) {
    return {
      status: "FT",
      phase: "FT",
      minute: 90,
      kickoffTime: "종료",
      isLive: false,
      isHalfTime: false,
      isFinished: true,
      isUpcoming: false,
      shortLabel: "FT",
      cardLabel: "경기 종료 (FT)",
      chartLabel: "당일 경기 (FT)",
    };
  }

  if (isUpcoming) {
    return {
      status: "UPCOMING",
      phase: "PRE",
      minute: 0,
      kickoffTime,
      isLive: false,
      isHalfTime: false,
      isFinished: false,
      isUpcoming: true,
      shortLabel: "PRE",
      cardLabel: kickoffTime,
      chartLabel: "경기 예정 (PRE)",
    };
  }

  const isPausedHalfTime =
    rawStatus === "PAUSED" ||
    rawStatus === "HT" ||
    rawStatus === "HALF_TIME";

  if (isPausedHalfTime) {
    return {
      status: "LIVE",
      phase: "HT",
      minute: 45,
      kickoffTime,
      isLive: true,
      isHalfTime: true,
      isFinished: false,
      isUpcoming: false,
      shortLabel: "HT",
      cardLabel: "하프타임 (HT)",
      chartLabel: "LIVE HT",
    };
  }

  const rawMin = match ? match.minute ?? 45 : fallbackContext?.minute ?? 45;
  const minute = Math.max(1, Math.min(95, Math.round(rawMin)));
  const phase: MatchClockPhase = minute <= 45 ? "1H" : "2H";
  const minText = formatClockMinute(minute);
  const stateLabel = LIVE_STATE_LABELS[rawStatus];

  return {
    status: "LIVE",
    phase,
    minute,
    kickoffTime,
    isLive: true,
    isHalfTime: false,
    isFinished: false,
    isUpcoming: false,
    shortLabel: stateLabel ?? `${phase} ${minText}`,
    cardLabel: stateLabel ?? (phase === "1H" ? `전반 ${minText}` : `후반 ${minText}`),
    chartLabel: stateLabel ?? `LIVE ${phase} ${minText}`,
  };
}

const MINUTE_MS = 60_000;

function getProviderHalfEnd(match: Match, minute: number): number {
  const raw = (match.rawStatus ?? "").toUpperCase();
  if (raw === "1H") return 45;
  if (raw === "2H") return 90;
  return minute <= 45 ? 45 : 90;
}

/**
 * Display minute of a live API-backed match: the provider's last reported minute
 * plus whole minutes of wall-clock time since it was true, held at the end of
 * the current half (or at the reported minute once it is already past that, as in
 * stoppage time) until the next provider refresh. It stands still while the provider
 * gives no running clock. Every view reads the same stored match, so the today list
 * and the date tab always agree.
 */
export function extrapolateProviderMinute(
  match: Match,
  nowMs: number
): number | undefined {
  const base = match.providerMinute;
  if (base === undefined || match.clockSyncedAtMs === undefined) {
    return match.minute;
  }
  const clock = resolveMatchClock({ ...match, minute: base });
  const rawStatus = (match.rawStatus ?? "").toUpperCase();
  if (!clock.isLive || clock.isHalfTime || rawStatus in LIVE_STATE_LABELS || rawStatus === "LIVE") {
    return base;
  }
  const elapsed = Math.max(
    0,
    Math.floor((nowMs - match.clockSyncedAtMs) / MINUTE_MS)
  );
  const halfEnd = Math.max(getProviderHalfEnd(match, base), base);
  return Math.min(halfEnd, base + elapsed);
}

/**
 * Record an incoming provider snapshot's live minute, which was true `dataAgeMs` ago;
 * without an age it counts as current. A snapshot known to be older, if only by network
 * jitter, changes nothing but adds the details that the stored match lacks. Otherwise the
 * stored clock wins while the status is unchanged and the incoming minute is not ahead of
 * the stored display minute. A halt is kept as client time.
 */
export function stampProviderClock(
  incoming: Match,
  previous: Match | undefined,
  nowMs: number
): Match {
  const dataAtMs =
    incoming.dataAgeMs === undefined ? previous?.dataAtMs : nowMs - incoming.dataAgeMs;
  // A stored time in the future means that the device clock was set back since.
  if (
    previous?.dataAtMs !== undefined &&
    dataAtMs !== undefined &&
    dataAtMs < previous.dataAtMs &&
    previous.dataAtMs <= nowMs
  ) {
    return addMissingDetail(
      previous,
      incoming.haltAgeMs === undefined
        ? incoming
        : { ...incoming, haltedAtMs: nowMs - incoming.haltAgeMs }
    );
  }
  // Only settled facts can tell that a running halt is over.
  const isHaltKept =
    incoming.dataAgeMs === undefined ||
    (!incoming.pricingFacts && isCircuitBreakerActive(previous?.haltedAtMs, nowMs));
  const haltedAtMs =
    incoming.haltAgeMs !== undefined
      ? nowMs - incoming.haltAgeMs
      : isHaltKept
        ? previous?.haltedAtMs
        : undefined;
  const received: Match = {
    ...incoming,
    ...(dataAtMs !== undefined ? { dataAtMs } : {}),
    ...(haltedAtMs !== undefined ? { haltedAtMs } : {}),
  };
  if (incoming.minute === undefined || !resolveMatchClock(incoming).isLive) {
    return received;
  }
  const stamped: Match = {
    ...received,
    providerMinute: incoming.minute,
    clockSyncedAtMs: nowMs - (incoming.dataAgeMs ?? 0),
  };
  const minute = extrapolateProviderMinute(stamped, nowMs) ?? incoming.minute;
  if (previous?.clockSyncedAtMs !== undefined && previous.rawStatus === incoming.rawStatus) {
    const shown = extrapolateProviderMinute(previous, nowMs) ?? 0;
    if (minute <= shown) {
      return {
        ...received,
        minute: shown,
        providerMinute: previous.providerMinute,
        clockSyncedAtMs: previous.clockSyncedAtMs,
      };
    }
  }
  return { ...stamped, minute };
}

/**
 * Single source of truth for scoreboard (`homeScore : awayScore` or `vs`).
 */
export function resolveMatchScore(
  match?: Match | null,
  fallbackContext?: ActiveMatchContext | null
): ResolvedMatchScore {
  const clock = resolveMatchClock(match, fallbackContext);
  const homeScore = match
    ? match.homeTeam?.score ?? 0
    : fallbackContext?.homeScore ?? 0;
  const awayScore = match
    ? match.awayTeam?.score ?? 0
    : fallbackContext?.awayScore ?? 0;

  return {
    homeScore,
    awayScore,
    hasScore: !clock.isUpcoming,
    display: clock.isUpcoming ? "vs" : `${homeScore} : ${awayScore}`,
  };
}

/**
 * Sync an existing ActiveMatchContext against the latest store match list.
 */
export function syncActiveMatchContext(
  currentContext: ActiveMatchContext | null,
  storeMatches: Match[],
  replacedIdMap?: Map<string, string>
): ActiveMatchContext | null {
  if (!currentContext) return null;
  const mappedId =
    replacedIdMap?.get(currentContext.matchId) ?? currentContext.matchId;
  const synced = resolveSyncedMatchFromContext(
    mappedId === currentContext.matchId
      ? currentContext
      : { ...currentContext, matchId: mappedId },
    storeMatches
  );
  return synced ? buildActiveMatchContext(synced) : currentContext;
}
