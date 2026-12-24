/**
 * Player profile rules for API-Football `/players/profiles` (height, birth date,
 * nationality). The endpoint's `position` field is unreliable and never read; listing
 * base prices (`src/lib/playerListing.ts`, `listedAge`) never change from profile data.
 *
 * Quota guard: the Pro plan allows 7,500 calls/day shared with fixture loading and the
 * radar job. Profile lookups stop when the provider reports fewer than
 * `PLAYER_PROFILE_MIN_REMAINING_QUOTA` remaining calls (the radar job's floor, left to
 * live matches) and are capped at `PLAYER_PROFILE_DAILY_CALL_LIMIT` per UTC day
 * (API-Football counts its daily quota per UTC day). The profile endpoint is public and
 * the count resets at UTC midnight, so one process can send two days' allowances within a
 * minute; together they stay below the plan's 300 calls per minute, with room left for
 * live matches. The cap bounds one process, not the sum over server instances.
 */
import { COUNTRY_NAME_KO_MAP } from "./matchSync.ts";

/** Profiles rarely change (height, birth date, nationality), so a found row lives 180 days. */
export const PLAYER_PROFILE_TTL_DAYS = 180;
/** Players without a profile are retried after 30 days in case the provider adds one. */
export const PLAYER_PROFILE_NOT_FOUND_TTL_DAYS = 30;
export const PLAYER_PROFILE_MIN_REMAINING_QUOTA = 1000;
export const PLAYER_PROFILE_DAILY_CALL_LIMIT = 100;

const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 3_600_000;
const MIN_HEIGHT_CM = 140;
const MAX_HEIGHT_CM = 230;
const MIN_BIRTH_YEAR = 1900;

const API_FOOTBALL_PLAYER_ID_PATTERN = /^af-p-(\d+)$/;

/** Stored profile; `fetchedAt` / `expiresAt` are epoch milliseconds. */
export interface PlayerProfileRecord {
  playerId: string;
  externalPlayerId: number;
  heightCm: number | null;
  /** `YYYY-MM-DD`. */
  birthDate: string | null;
  /** Provider's English country name. */
  nationality: string | null;
  notFound: boolean;
  fetchedAt: number;
  expiresAt: number;
}

/** Profile fields extracted from one `/players/profiles` response item. */
export interface PlayerProfileFields {
  heightCm: number | null;
  birthDate: string | null;
  nationality: string | null;
}

/** Profile as sent to the client; age is computed per request in KST. */
export interface PlayerProfileView {
  heightCm: number | null;
  birthDate: string | null;
  ageKst: number | null;
  /** Provider's English country name. */
  nationality: string | null;
  /** Korean country name when known, otherwise the English name. */
  nationalityLabel: string | null;
}

/** Numeric API-Football id of an `af-p-<digits>` player, else `null` (curated `p-*`, `af-p-Team-0`). */
export function parseApiFootballPlayerNumericId(playerId: string): number | null {
  const match = API_FOOTBALL_PLAYER_ID_PATTERN.exec(playerId);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** Whole centimeters from `"175"` (observed format) or `"182 cm"`; `null` when missing or implausible. */
export function parseHeightCm(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= MIN_HEIGHT_CM && raw <= MAX_HEIGHT_CM
      ? raw
      : null;
  }
  if (typeof raw !== "string") return null;
  const match = /^(\d{3})\s*(?:cm)?$/i.exec(raw.trim());
  if (!match) return null;
  const cm = Number(match[1]);
  return cm >= MIN_HEIGHT_CM && cm <= MAX_HEIGHT_CM ? cm : null;
}

interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

function parseCalendarDate(raw: string): CalendarDate | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

/** Normalize a provider birth date to `YYYY-MM-DD`; `null` when not a real calendar date. */
export function normalizeBirthDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return parseCalendarDate(trimmed) ? trimmed : null;
}

/**
 * Completed years since `birthDate` on today's date in Asia/Seoul (UTC+9, no DST).
 * A Feb 29 birthday counts as reached on Mar 1 in non-leap years. Returns `null` for
 * invalid dates, years before 1900, or birth dates after today.
 */
export function computeAgeKst(
  birthDate: string | null | undefined,
  now: Date = new Date()
): number | null {
  if (!birthDate) return null;
  const birth = parseCalendarDate(birthDate);
  if (!birth || birth.year < MIN_BIRTH_YEAR) return null;
  const kstNow = new Date(now.getTime() + KST_OFFSET_MS);
  const year = kstNow.getUTCFullYear();
  const month = kstNow.getUTCMonth() + 1;
  const day = kstNow.getUTCDate();
  const reachedBirthday =
    month > birth.month || (month === birth.month && day >= birth.day);
  const age = year - birth.year - (reachedBirthday ? 0 : 1);
  return age >= 0 ? age : null;
}

/** Korean country name for a provider nationality; unknown names stay in English. */
export function resolveNationalityLabel(
  nationality: string | null | undefined
): string | null {
  const raw = nationality?.trim();
  if (!raw) return null;
  const key = raw.toLowerCase().replace(/\s+/g, " ");
  return (
    COUNTRY_NAME_KO_MAP[key] ??
    COUNTRY_NAME_KO_MAP[key.replace(/-/g, " ")] ??
    COUNTRY_NAME_KO_MAP[key.replace(/ /g, "-")] ??
    raw
  );
}

/** Expiry for a fresh fetch: 180 days when found, 30 days for a negative cache entry. */
export function computeProfileExpiresAt(notFound: boolean, fetchedAtMs: number): number {
  const days = notFound ? PLAYER_PROFILE_NOT_FOUND_TTL_DAYS : PLAYER_PROFILE_TTL_DAYS;
  return fetchedAtMs + days * DAY_MS;
}

export function isPlayerProfileFresh(record: PlayerProfileRecord, nowMs: number): boolean {
  return record.expiresAt > nowMs;
}

/** Start of the UTC day containing `nowMs`; the daily profile call cap counts from here. */
export function getUtcDayStartMs(nowMs: number): number {
  return Math.floor(nowMs / DAY_MS) * DAY_MS;
}

/** `YYYY-MM-DD` of the UTC day containing `nowMs`. */
export function getUtcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function buildPlayerProfileRecord(input: {
  playerId: string;
  externalPlayerId: number;
  fields: PlayerProfileFields | null;
  fetchedAtMs: number;
}): PlayerProfileRecord {
  const notFound = input.fields === null;
  return {
    playerId: input.playerId,
    externalPlayerId: input.externalPlayerId,
    heightCm: input.fields?.heightCm ?? null,
    birthDate: input.fields?.birthDate ?? null,
    nationality: input.fields?.nationality ?? null,
    notFound,
    fetchedAt: input.fetchedAtMs,
    expiresAt: computeProfileExpiresAt(notFound, input.fetchedAtMs),
  };
}

/** Client view of a found record; `null` for negative cache entries. */
export function toPlayerProfileView(
  record: PlayerProfileRecord,
  now: Date = new Date()
): PlayerProfileView | null {
  if (record.notFound) return null;
  return {
    heightCm: record.heightCm,
    birthDate: record.birthDate,
    ageKst: computeAgeKst(record.birthDate, now),
    nationality: record.nationality,
    nationalityLabel: resolveNationalityLabel(record.nationality),
  };
}
