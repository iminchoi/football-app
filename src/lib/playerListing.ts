/**
 * Listing rules for live-API players (`af-p-*` / `api-p-*`).
 *
 * A player's base price is decided once, when a server-loaded fixture first
 * lists him, and stored in `player_listings`. Transfers, national-team call-ups,
 * and birthdays never recompute it; only match events move the price.
 *
 * A listing is provisional only while the club league is unknown, i.e. the
 * player has been seen only in national-team matches. The first club fixture
 * recomputes and finalizes it; the first filled order also finalizes it (see
 * the ledger repositories), so nobody holds a position whose base price can
 * still move.
 *
 * Age applies the wonderkid rule only when the provider sent it at listing
 * time (API-Football lineups carry no birth date; football-data does). A
 * missing age never keeps a listing provisional, and an age seen later is
 * ignored.
 */
import {
  normalizeDetailedPosition,
  type ApiLineupPlayer,
  type Match,
  type Position,
  type TeamInfo,
} from "../types/index.ts";
import { computeAutoBasePrice } from "./marketPricingSpec.ts";

/** League id used for the formula while the club league is unknown (neutral +400 bonus). */
export const NEUTRAL_LISTING_LEAGUE_ID = "neutral";

const INTERNATIONAL_LEAGUE_IDS = new Set([
  "amatch",
  "wc",
  "ec",
  "nl",
  "unl",
  "ca",
  "afcon",
  "asian_cup",
  "copa",
]);

export interface PlayerListingFacts {
  position: Position;
  /** League of the player's club; `null` when only a national-team match listed him. */
  clubLeagueId: string | null;
  /** Age at listing; `null` when the provider gave none (no wonderkid rule). */
  age: number | null;
  /** Hash seed for the formula's variance (`<playerId>-<name>`). */
  seed: string;
}

export interface PlayerListingCandidate {
  playerId: string;
  facts: PlayerListingFacts;
}

export interface PlayerListingRecord {
  playerId: string;
  basePrice: number;
  listedLeagueId: string | null;
  listedAge: number | null;
  isProvisional: boolean;
}

/** Store id for a lineup entry; the client store and the order verifier both use it. */
export function buildCanonicalLineupPlayerId(
  item: ApiLineupPlayer,
  teamId: string,
  idx: number
): string {
  const itemIdStr = item.id !== undefined ? String(item.id).trim() : "";
  const extIdStr =
    item.externalId !== undefined ? String(item.externalId).trim() : "";
  const rawName = (item.name || "").trim();

  if (itemIdStr && !itemIdStr.startsWith("pitch-")) {
    if (
      itemIdStr.startsWith("p-") ||
      itemIdStr.startsWith("api-p-") ||
      itemIdStr.startsWith("af-p-")
    ) {
      return itemIdStr;
    }
    return `api-p-${itemIdStr}`;
  }
  if (extIdStr) {
    return `api-p-${extIdStr}`;
  }
  return `api-p-${teamId}-${idx}-${rawName
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]+/g, "-")}`;
}

/** Only fixtures from the live providers create listings; demo fixtures keep the formula. */
export function isListableMatch(match: Match): boolean {
  return match.id.startsWith("af-") || match.id.startsWith("fd-");
}

/** Only live-API player ids are listed; static demo players (`p-*`) keep their fixed price. */
export function isListablePlayerId(playerId: string): boolean {
  return playerId.startsWith("af-p-") || playerId.startsWith("api-p-");
}

/** Whether two ids mean the same player: `1100`, `af-p-1100`, and `api-p-1100` do. */
export function isSamePlayerId(a: string, b: string): boolean {
  const toNumber = (id: string) => /^(?:af-p-|api-p-)?(\d+)$/.exec(id)?.[1] ?? id;
  return a !== "" && toNumber(a) === toNumber(b);
}

export function isInternationalListingMatch(match: Match): boolean {
  if (typeof match.isInternational === "boolean") return match.isInternational;
  return INTERNATIONAL_LEAGUE_IDS.has((match.leagueId || "").trim().toLowerCase());
}

export function buildListingCandidate(params: {
  match: Match;
  entry: ApiLineupPlayer;
  playerId: string;
  position?: Position;
}): PlayerListingCandidate {
  const { match, entry, playerId } = params;
  const age =
    typeof entry.age === "number" && Number.isFinite(entry.age) && entry.age > 0
      ? Math.floor(entry.age)
      : null;
  const leagueId = (match.leagueId || "").trim().toLowerCase();
  return {
    playerId,
    facts: {
      position:
        params.position ??
        normalizeDetailedPosition(
          typeof entry.position === "string" ? entry.position : "MF"
        ),
      clubLeagueId:
        isInternationalListingMatch(match) || !leagueId ? null : leagueId,
      age,
      seed: `${playerId}-${(entry.name || "").trim()}`,
    },
  };
}

export function computeListingBasePrice(facts: PlayerListingFacts): number {
  return computeAutoBasePrice(
    facts.position,
    facts.clubLeagueId ?? NEUTRAL_LISTING_LEAGUE_ID,
    facts.age ?? undefined,
    facts.seed
  );
}

export function buildInitialListing(
  candidate: PlayerListingCandidate
): PlayerListingRecord {
  const { facts } = candidate;
  return {
    playerId: candidate.playerId,
    basePrice: computeListingBasePrice(facts),
    listedLeagueId: facts.clubLeagueId,
    listedAge: facts.age,
    isProvisional: facts.clubLeagueId === null,
  };
}

/**
 * Finalize a provisional (national-team-only) listing when the candidate comes
 * from a club fixture. The age recorded at listing is kept as is, so a later
 * fixture never adds or replaces it. Returns `null` when nothing changes.
 */
export function resolveProvisionalListingUpdate(
  existing: PlayerListingRecord,
  candidate: PlayerListingCandidate
): PlayerListingRecord | null {
  if (!existing.isProvisional || candidate.facts.clubLeagueId === null) {
    return null;
  }
  return buildInitialListing({
    playerId: existing.playerId,
    facts: { ...candidate.facts, age: existing.listedAge },
  });
}

// Within one load, prefer the entry with a club league, then one with an age.
function countKnownFacts(facts: PlayerListingFacts): number {
  return (facts.clubLeagueId !== null ? 2 : 0) + (facts.age !== null ? 1 : 0);
}

/** Listing candidates for every lineup and bench entry of live-API fixtures, one per player. */
export function collectListingCandidates(
  matches: readonly Match[]
): PlayerListingCandidate[] {
  const byId = new Map<string, PlayerListingCandidate>();
  for (const match of matches) {
    if (!isListableMatch(match)) continue;
    const sides: TeamInfo[] = [match.homeTeam, match.awayTeam].filter(Boolean);
    for (const team of sides) {
      const roster = [
        ...(Array.isArray(team.lineup) ? team.lineup : []),
        ...(Array.isArray(team.bench) ? team.bench : []),
      ];
      roster.forEach((entry, idx) => {
        if (!entry || !entry.name) return;
        const playerId = buildCanonicalLineupPlayerId(entry, team.id, idx);
        if (!isListablePlayerId(playerId)) return;
        const candidate = buildListingCandidate({ match, entry, playerId });
        const prev = byId.get(playerId);
        if (
          !prev ||
          countKnownFacts(candidate.facts) > countKnownFacts(prev.facts)
        ) {
          byId.set(playerId, candidate);
        }
      });
    }
  }
  return Array.from(byId.values());
}

/** Copy of `matches` whose lineup and bench entries carry their stored listing price. */
export function attachListedBasePrices(
  matches: readonly Match[],
  listings: ReadonlyMap<string, PlayerListingRecord>
): Match[] {
  if (listings.size === 0) return [...matches];
  const withPrices = (team: TeamInfo): TeamInfo => {
    const mapList = (list: ApiLineupPlayer[] | undefined, offset: number) =>
      Array.isArray(list)
        ? list.map((entry, idx) => {
            if (!entry || !entry.name) return entry;
            const id = buildCanonicalLineupPlayerId(entry, team.id, idx + offset);
            const listing = listings.get(id);
            return listing ? { ...entry, basePrice: listing.basePrice } : entry;
          })
        : list;
    const lineupLength = Array.isArray(team.lineup) ? team.lineup.length : 0;
    return {
      ...team,
      lineup: mapList(team.lineup, 0),
      bench: mapList(team.bench, lineupLength),
    };
  };
  return matches.map((match) =>
    isListableMatch(match)
      ? {
          ...match,
          homeTeam: withPrices(match.homeTeam),
          awayTeam: withPrices(match.awayTeam),
        }
      : match
  );
}
