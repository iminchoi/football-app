/**
 * Single source of truth for supported football competitions (major club leagues
 * and national-team tournaments) used by match display filtering, league scopes,
 * and server order verification.
 */

export interface CompetitionCatalogEntry {
  readonly id: SupportedCompetitionId;
  readonly name: string;
}

export const SUPPORTED_COMPETITIONS = [
  { id: "pl-2021", name: "프리미어리그" },
  { id: "pd", name: "라리가" },
  { id: "bl1", name: "분데스리가" },
  { id: "sa", name: "세리에 A" },
  { id: "fl1", name: "리그 1" },
  { id: "cl", name: "UEFA 챔피언스리그" },
  { id: "ded", name: "에레디비시" },
  { id: "ppl", name: "프리메이라리가" },
  { id: "elc", name: "챔피언십" },
  { id: "wc", name: "FIFA 월드컵 / 예선" },
  { id: "ec", name: "UEFA 유로 챔피언십" },
  { id: "nl", name: "UEFA 네이션스리그" },
  { id: "ca", name: "코파 아메리카" },
  { id: "amatch", name: "A매치" },
] as const;

export type SupportedCompetitionId =
  (typeof SUPPORTED_COMPETITIONS)[number]["id"];

export const SUPPORTED_COMPETITION_IDS: readonly SupportedCompetitionId[] =
  SUPPORTED_COMPETITIONS.map((entry) => entry.id);

const SUPPORTED_COMPETITION_ID_SET: ReadonlySet<string> = new Set(
  SUPPORTED_COMPETITION_IDS
);

const COMPETITION_NAME_BY_ID: ReadonlyMap<string, string> = new Map(
  SUPPORTED_COMPETITIONS.map((entry) => [entry.id, entry.name])
);

/**
 * Aliases used by demo fixtures (`epl`, `ucl`, `serie`) and upstream providers
 * (`UNL` from football-data.org, short names like `pl`/`laliga`).
 */
const COMPETITION_ID_ALIASES: Readonly<Record<string, SupportedCompetitionId>> = {
  epl: "pl-2021",
  pl: "pl-2021",
  ucl: "cl",
  laliga: "pd",
  bundesliga: "bl1",
  seriea: "sa",
  serie: "sa",
  ligue1: "fl1",
  unl: "nl",
};

/** Normalize a raw competition id into its canonical lowercase identifier. */
export function normalizeCompetitionId(rawCompetitionId: string): string {
  const cleaned = rawCompetitionId.trim().toLowerCase();
  return COMPETITION_ID_ALIASES[cleaned] ?? cleaned;
}

/** True when `competitionId` resolves to one of the 14 supported competitions. */
export function isSupportedCompetitionId(
  competitionId: string | undefined | null
): competitionId is SupportedCompetitionId {
  if (!competitionId) return false;
  return SUPPORTED_COMPETITION_ID_SET.has(normalizeCompetitionId(competitionId));
}

/** Return the Korean display name for a supported competition, or `null`. */
export function getCompetitionName(
  competitionId: string | undefined | null
): string | null {
  if (!competitionId) return null;
  return COMPETITION_NAME_BY_ID.get(normalizeCompetitionId(competitionId)) ?? null;
}
