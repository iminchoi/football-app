/**
 * Display codes (three-letter abbreviations) for clubs and national teams.
 *
 * Resolution order in `getTeamCode`:
 * 1. `TEAM_CODES`: the code each league or federation uses in its own tables
 *    and broadcasts (Premier League `MCI`, Bundesliga `B04`, FIFA `KOR`). Keys
 *    are the canonical English key from `teamColors.ts` (so Korean names and
 *    nicknames resolve too) or the normalized English team name.
 * 2. The provider's `shortName` when it already looks like a code. Providers
 *    are inconsistent here (API-Football fixtures carry no code, so its
 *    adapter derives one, e.g. "MAN" for both Manchester clubs), which is why
 *    the table wins.
 * 3. `deriveTeamCode`, a fallback naming rule for unlisted teams.
 *
 * Codes are display-only: match/player identity keeps using the stored
 * `shortName` / `teamShort`.
 */
import {
  lookupCanonicalClubKey,
  normalizeClubKey,
  stripClubAffixes,
} from "./teamColors.ts";

export interface TeamCodeInput {
  id?: string | number | null;
  name?: string | null;
  shortName?: string | null;
}

const TEAM_CODES: Readonly<Record<string, string>> = {
  // Premier League / EFL (codes used by premierleague.com and EFL tables)
  arsenal: "ARS",
  "aston villa": "AVL",
  bournemouth: "BOU",
  brentford: "BRE",
  brighton: "BHA",
  burnley: "BUR",
  chelsea: "CHE",
  "crystal palace": "CRY",
  everton: "EVE",
  fulham: "FUL",
  "ipswich town": "IPS",
  ipswich: "IPS",
  leeds: "LEE",
  leicester: "LEI",
  liverpool: "LIV",
  "manchester city": "MCI",
  "manchester united": "MUN",
  newcastle: "NEW",
  "nottingham forest": "NFO",
  southampton: "SOU",
  sunderland: "SUN",
  tottenham: "TOT",
  "west ham": "WHU",
  wolves: "WOL",
  "sheffield united": "SHU",
  "coventry city": "COV",
  "hull city": "HUL",
  "stoke city": "STK",
  "luton town": "LUT",
  middlesbrough: "MID",
  "west bromwich albion": "WBA",
  "west brom": "WBA",
  "norwich city": "NOR",
  "sheffield wednesday": "SHW",
  "sheffield wed": "SHW",
  watford: "WAT",
  "queens park rangers": "QPR",
  "blackburn rovers": "BLA",
  millwall: "MIL",
  "swansea city": "SWA",
  "cardiff city": "CAR",
  "preston north end": "PNE",
  "derby county": "DER",
  portsmouth: "POR",
  "plymouth argyle": "PLY",
  "oxford united": "OXF",

  // LaLiga
  "real madrid": "RMA",
  barcelona: "BAR",
  "atletico madrid": "ATM",
  "athletic club": "ATH",
  "real sociedad": "RSO",
  villarreal: "VIL",
  "real betis": "BET",
  sevilla: "SEV",
  valencia: "VAL",
  girona: "GIR",
  "celta vigo": "CEL",
  osasuna: "OSA",
  mallorca: "MLL",
  "rayo vallecano": "RAY",
  getafe: "GET",
  espanyol: "ESP",
  "las palmas": "LPA",
  alaves: "ALA",
  levante: "LEV",
  elche: "ELC",
  valladolid: "VLL",
  leganes: "LEG",
  oviedo: "OVI",

  // Bundesliga (bundesliga.com three-letter names)
  "bayern munich": "FCB",
  "borussia dortmund": "BVB",
  "bayer leverkusen": "B04",
  "rb leipzig": "RBL",
  "vfb stuttgart": "VFB",
  "union berlin": "FCU",
  "eintracht frankfurt": "SGE",
  "sc freiburg": "SCF",
  "vfl wolfsburg": "WOB",
  "borussia monchengladbach": "BMG",
  "werder bremen": "SVW",
  hoffenheim: "TSG",
  mainz: "M05",
  augsburg: "FCA",
  heidenheim: "FCH",
  "st pauli": "STP",
  "holstein kiel": "KSV",
  bochum: "BOC",
  "hamburger sv": "HSV",
  "fc koln": "KOE",
  "schalke 04": "S04",

  // Serie A
  inter: "INT",
  "ac milan": "MIL",
  juventus: "JUV",
  napoli: "NAP",
  "as roma": "ROM",
  lazio: "LAZ",
  atalanta: "ATA",
  fiorentina: "FIO",
  bologna: "BOL",
  torino: "TOR",
  udinese: "UDI",
  genoa: "GEN",
  cagliari: "CAG",
  parma: "PAR",
  empoli: "EMP",
  lecce: "LEC",
  verona: "VER",
  como: "COM",
  monza: "MON",
  venezia: "VEN",
  sassuolo: "SAS",

  // Ligue 1
  "paris saint germain": "PSG",
  marseille: "MAR",
  lyon: "LYO",
  monaco: "MON",
  lille: "LIL",
  nice: "NIC",
  lens: "LEN",
  rennes: "REN",
  strasbourg: "STR",
  nantes: "NAN",
  brest: "BRE",
  toulouse: "TOU",
  reims: "REI",
  montpellier: "MTP",
  auxerre: "AUX",
  "le havre": "HAC",
  angers: "ANG",
  "saint etienne": "STE",

  // Other European clubs
  ajax: "AJA",
  psv: "PSV",
  feyenoord: "FEY",
  "az alkmaar": "AZ",
  benfica: "BEN",
  "fc porto": "POR",
  "sporting cp": "SCP",
  braga: "BRA",
  celtic: "CEL",
  rangers: "RAN",
  galatasaray: "GAL",
  fenerbahce: "FEN",

  // National teams (FIFA trigrams)
  "south korea": "KOR",
  japan: "JPN",
  france: "FRA",
  england: "ENG",
  spain: "ESP",
  germany: "GER",
  brazil: "BRA",
  argentina: "ARG",
  portugal: "POR",
  netherlands: "NED",
  italy: "ITA",
  belgium: "BEL",
  croatia: "CRO",
  uruguay: "URU",
  usa: "USA",
  mexico: "MEX",
  colombia: "COL",
  morocco: "MAR",
  norway: "NOR",
  scotland: "SCO",
  wales: "WAL",
  switzerland: "SUI",
  denmark: "DEN",
  poland: "POL",
  austria: "AUT",
  sweden: "SWE",
  serbia: "SRB",
  ukraine: "UKR",
  turkey: "TUR",
  turkiye: "TUR",
  australia: "AUS",
  "saudi arabia": "KSA",
  iran: "IRN",
  qatar: "QAT",
  china: "CHN",
  canada: "CAN",
  ecuador: "ECU",
  senegal: "SEN",
  egypt: "EGY",
};

/** Trailing words that rarely tell two clubs apart ("Leicester City" → LEI). */
const GENERIC_TRAILING_WORDS = new Set([
  "united",
  "utd",
  "city",
  "town",
  "county",
  "athletic",
  "rovers",
  "wanderers",
  "albion",
  "hotspur",
  "calcio",
]);

const CODE_LIKE_RE = /^[A-Z0-9]{2,4}$/;

/**
 * Naming rule for teams missing from `TEAM_CODES`:
 * 1. Drop club-type affixes ("FC", "AFC", "SC", ...) and trailing generic words.
 * 2. One remaining word: its first three letters ("Brentford" → BRE).
 * 3. Two or more words: first letter of the first word plus the first two
 *    letters of the second ("Real Zaragoza" → RZA).
 * Names without Latin letters (e.g. Korean) keep their first three characters.
 */
export function deriveTeamCode(name?: string | null): string {
  const normalized = normalizeClubKey(name);
  const words = (stripClubAffixes(normalized) || normalized)
    .replace(/[^a-z0-9가-힣 ]/g, "")
    .split(" ")
    .filter(Boolean);
  while (words.length > 1 && GENERIC_TRAILING_WORDS.has(words[words.length - 1])) {
    words.pop();
  }
  if (words.length === 0) return "";
  if (words.length === 1) return words[0].slice(0, 3).toUpperCase();
  return (words[0][0] + words[1].slice(0, 2)).toUpperCase();
}

function lookupTeamCode(team: TeamCodeInput): string | null {
  const canonical = lookupCanonicalClubKey({ name: team.name });
  if (canonical && TEAM_CODES[canonical]) return TEAM_CODES[canonical];
  const key = normalizeClubKey(team.name);
  return TEAM_CODES[key] ?? TEAM_CODES[stripClubAffixes(key)] ?? null;
}

/** Abbreviation shown when a team name does not fit (see the module doc). */
export function getTeamCode(team: TeamCodeInput): string {
  const known = lookupTeamCode(team);
  if (known) return known;
  const provided = (team.shortName ?? "").trim().toUpperCase();
  if (CODE_LIKE_RE.test(provided)) return provided;
  return deriveTeamCode(team.name) || provided || "-";
}
