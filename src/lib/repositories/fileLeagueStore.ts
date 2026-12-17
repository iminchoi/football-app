import fs from "node:fs";
import path from "node:path";
import type { LeagueVisibility } from "../leagues.ts";

/**
 * Shared file + `globalThis` store for demo/offline leagues and memberships.
 * Both `FileLeagueRepository` and `FileLedgerRepository` read/write through
 * this module so `/api/leagues`, `/api/portfolio`, and `/api/orders` stay in
 * sync across Next.js route bundles and cold restarts without circular imports.
 */

export interface FileLeagueRow {
  id: string;
  name: string;
  ownerId: string;
  inviteCode: string;
  visibility: LeagueVisibility;
  competitionScope: string[];
  startingBalance: number;
  maxMembers: number;
  startsAt: string;
  joinDeadline: string;
  endsAt: string;
  finalizedAt: string | null;
  createdAt: string;
}

export interface FileLeagueMemberRow {
  id: number;
  leagueId: string;
  userId: string;
  walletId: string;
  joinedAt: string;
  kickedAt: string | null;
  firstFillAt: string | null;
  finalRank: number | null;
  finalTotalValue: number | null;
  finalReturnPct: number | null;
}

/** Top-3 finish badge; mirrors `user_badges` (one per user and league). */
export interface FileUserBadgeRow {
  id: number;
  userId: string;
  leagueId: string;
  rank: number;
  grantedAt: string;
}

export interface FileLeagueDiskPayload {
  version: 1;
  nextMemberId: number;
  leagues: Record<string, FileLeagueRow>;
  members: FileLeagueMemberRow[];
  /** Absent in files written before badges existed; normalized to `[]`. */
  badges: FileUserBadgeRow[];
}

export interface FileLeagueOrderContext {
  member: FileLeagueMemberRow;
  league: FileLeagueRow;
}

interface GlobalFileLeagueRegistry {
  memoryStoreByPath: Map<string, FileLeagueDiskPayload>;
  locksByPath: Map<string, Promise<void>>;
}

const GLOBAL_FILE_LEAGUE_REGISTRY_SYMBOL = Symbol.for(
  "pitchtrade.fileLeagueStoreRegistry"
);

function getGlobalFileLeagueRegistry(): GlobalFileLeagueRegistry {
  const g = globalThis as Record<symbol, GlobalFileLeagueRegistry | undefined>;
  if (!g[GLOBAL_FILE_LEAGUE_REGISTRY_SYMBOL]) {
    g[GLOBAL_FILE_LEAGUE_REGISTRY_SYMBOL] = {
      memoryStoreByPath: new Map<string, FileLeagueDiskPayload>(),
      locksByPath: new Map<string, Promise<void>>(),
    };
  }
  return g[GLOBAL_FILE_LEAGUE_REGISTRY_SYMBOL]!;
}

export function getDefaultLeagueFilePath(): string {
  return path.join(process.cwd(), ".cache", "leagues.json");
}

/**
 * Derive the companion league file path for a ledger file path.
 * The default `.cache/trade-ledger.json` pairs with `.cache/leagues.json`;
 * custom paths (such as per-test temp files) pair with `<ledgerPath>.leagues.json`
 * so isolated tests never collide.
 */
export function resolveLeagueFilePathForLedger(ledgerFilePath: string): string {
  const defaultLedgerPath = path.join(process.cwd(), ".cache", "trade-ledger.json");
  if (path.resolve(ledgerFilePath) === path.resolve(defaultLedgerPath)) {
    return getDefaultLeagueFilePath();
  }
  return `${ledgerFilePath}.leagues.json`;
}

function emptyPayload(): FileLeagueDiskPayload {
  return {
    version: 1,
    nextMemberId: 1,
    leagues: {},
    members: [],
    badges: [],
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeFileLeaguePayload(raw: unknown): FileLeagueDiskPayload {
  const out = emptyPayload();
  if (!isPlainRecord(raw)) return out;

  if (
    typeof raw.nextMemberId === "number" &&
    Number.isInteger(raw.nextMemberId) &&
    raw.nextMemberId >= 1
  ) {
    out.nextMemberId = raw.nextMemberId;
  }

  if (isPlainRecord(raw.leagues)) {
    for (const value of Object.values(raw.leagues)) {
      if (
        !isPlainRecord(value) ||
        typeof value.id !== "string" ||
        typeof value.name !== "string" ||
        typeof value.ownerId !== "string" ||
        typeof value.inviteCode !== "string" ||
        (value.visibility !== "public" && value.visibility !== "private") ||
        typeof value.startingBalance !== "number" ||
        typeof value.maxMembers !== "number" ||
        typeof value.startsAt !== "string" ||
        typeof value.joinDeadline !== "string" ||
        typeof value.endsAt !== "string" ||
        typeof value.createdAt !== "string"
      ) {
        continue;
      }
      out.leagues[value.id] = {
        id: value.id,
        name: value.name,
        ownerId: value.ownerId,
        inviteCode: value.inviteCode,
        visibility: value.visibility,
        competitionScope: Array.isArray(value.competitionScope)
          ? value.competitionScope.filter((c): c is string => typeof c === "string")
          : [],
        startingBalance: value.startingBalance,
        maxMembers: value.maxMembers,
        startsAt: value.startsAt,
        joinDeadline: value.joinDeadline,
        endsAt: value.endsAt,
        finalizedAt:
          typeof value.finalizedAt === "string" ? value.finalizedAt : null,
        createdAt: value.createdAt,
      };
    }
  }

  if (Array.isArray(raw.members)) {
    let maxId = out.nextMemberId - 1;
    for (const entry of raw.members) {
      if (
        !isPlainRecord(entry) ||
        typeof entry.id !== "number" ||
        typeof entry.leagueId !== "string" ||
        typeof entry.userId !== "string" ||
        typeof entry.walletId !== "string" ||
        typeof entry.joinedAt !== "string"
      ) {
        continue;
      }
      if (entry.id > maxId) maxId = entry.id;
      out.members.push({
        id: entry.id,
        leagueId: entry.leagueId,
        userId: entry.userId,
        walletId: entry.walletId,
        joinedAt: entry.joinedAt,
        kickedAt: typeof entry.kickedAt === "string" ? entry.kickedAt : null,
        firstFillAt:
          typeof entry.firstFillAt === "string" ? entry.firstFillAt : null,
        finalRank: typeof entry.finalRank === "number" ? entry.finalRank : null,
        finalTotalValue:
          typeof entry.finalTotalValue === "number"
            ? entry.finalTotalValue
            : null,
        finalReturnPct:
          typeof entry.finalReturnPct === "number"
            ? entry.finalReturnPct
            : null,
      });
    }
    if (maxId >= out.nextMemberId) {
      out.nextMemberId = maxId + 1;
    }
  }

  if (Array.isArray(raw.badges)) {
    const seen = new Set<string>();
    for (const entry of raw.badges) {
      if (
        !isPlainRecord(entry) ||
        typeof entry.id !== "number" ||
        typeof entry.userId !== "string" ||
        typeof entry.leagueId !== "string" ||
        typeof entry.rank !== "number" ||
        typeof entry.grantedAt !== "string"
      ) {
        continue;
      }
      const key = `${entry.userId}::${entry.leagueId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.badges.push({
        id: entry.id,
        userId: entry.userId,
        leagueId: entry.leagueId,
        rank: entry.rank,
        grantedAt: entry.grantedAt,
      });
    }
  }

  return out;
}

export async function withFileLeagueLock<T>(
  filePath: string,
  fn: () => Promise<T> | T
): Promise<T> {
  const registry = getGlobalFileLeagueRegistry();
  const prev = registry.locksByPath.get(filePath) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => next);
  registry.locksByPath.set(filePath, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (registry.locksByPath.get(filePath) === chained) {
      registry.locksByPath.delete(filePath);
    }
  }
}

export function readFileLeagueStore(filePath: string): FileLeagueDiskPayload {
  const registry = getGlobalFileLeagueRegistry();
  const mem = registry.memoryStoreByPath.get(filePath);
  if (mem) {
    return structuredClone(mem);
  }

  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = normalizeFileLeaguePayload(JSON.parse(raw));
      registry.memoryStoreByPath.set(filePath, structuredClone(parsed));
      return parsed;
    }
  } catch {
    // Corrupt or unreadable file falls back cleanly to empty store
  }

  return emptyPayload();
}

/** Payload accepted by `writeFileLeagueStore`; `badges` may be omitted (written as `[]`). */
export type FileLeagueWritePayload = Omit<FileLeagueDiskPayload, "badges"> & {
  badges?: FileUserBadgeRow[];
};

export function writeFileLeagueStore(
  filePath: string,
  payload: FileLeagueWritePayload
): void {
  const registry = getGlobalFileLeagueRegistry();
  const snapshot: FileLeagueDiskPayload = structuredClone({
    ...payload,
    badges: payload.badges ?? [],
  });
  registry.memoryStoreByPath.set(filePath, snapshot);
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(filePath, JSON.stringify(snapshot, null, 2), "utf8");
  } catch {
    // In read-only sandboxes, in-memory mirror preserves deterministic state
  }
}

/** Look up the membership and league for a league wallet id. */
export function findFileLeagueOrderContext(
  filePath: string,
  walletId: string
): FileLeagueOrderContext | null {
  const store = readFileLeagueStore(filePath);
  const member = store.members.find((m) => m.walletId === walletId);
  if (!member) return null;
  const league = store.leagues[member.leagueId];
  if (!league) return null;
  return { member, league };
}

/**
 * Atomically set `firstFillAt` on a member row when still null.
 * Returns true if the field was written, false if already set or missing.
 */
export function markFileLeagueFirstFillIfUnset(
  filePath: string,
  walletId: string,
  nowIso: string
): boolean {
  const store = readFileLeagueStore(filePath);
  const member = store.members.find((m) => m.walletId === walletId);
  if (!member || member.firstFillAt !== null) {
    return false;
  }
  member.firstFillAt = nowIso;
  writeFileLeagueStore(filePath, store);
  return true;
}

export function clearFileLeagueStoreForTesting(filePath?: string): void {
  const registry = getGlobalFileLeagueRegistry();
  if (filePath) {
    registry.memoryStoreByPath.delete(filePath);
  } else {
    registry.memoryStoreByPath.clear();
  }
}
