/**
 * Request handler behind `GET /api/players/[id]/profile`, kept out of the route file so
 * node tests can run it. Order: validate id → only `af-p-<digits>` reaches the provider →
 * fresh stored profile (found or not-found) → quota guard → one in-flight upstream call
 * per player → store (found 180 days / not-found 30 days) → respond.
 * When the call is skipped or fails, an expired stored profile is served; without one
 * the answer is 200 with `profile: null` so the modal falls back to "정보 없음".
 */
import {
  ApiFootballProvider,
  type PlayerProfileFetchResult,
  type PlayerProfileSkipReason,
} from "./providers/ApiFootballProvider.ts";
import {
  buildPlayerProfileRecord,
  getUtcDayStartMs,
  isPlayerProfileFresh,
  parseApiFootballPlayerNumericId,
  toPlayerProfileView,
  type PlayerProfileRecord,
  type PlayerProfileView,
} from "./playerProfile.ts";
import {
  getDefaultPlayerProfileRepository,
  type PlayerProfileRepository,
} from "./repositories/playerProfileRepository.ts";
import { parsePlayerProfileIdParam } from "./validation/apiSchemas.ts";

/**
 * - `FOUND` / `NOT_FOUND`: provider answer (stored or fresh).
 * - `UNSUPPORTED`: not an `af-p-<digits>` player; the provider is never called.
 * - `UNAVAILABLE`: no stored answer and the call was skipped or failed.
 */
export type PlayerProfileStatus =
  | "FOUND"
  | "NOT_FOUND"
  | "UNSUPPORTED"
  | "UNAVAILABLE";

export type PlayerProfileUnavailableReason =
  | PlayerProfileSkipReason
  | "UPSTREAM_ERROR";

export interface PlayerProfileSuccessBody {
  success: true;
  playerId: string;
  status: PlayerProfileStatus;
  source: "cache" | "upstream" | "none";
  reason?: PlayerProfileUnavailableReason;
  profile: PlayerProfileView | null;
}

export interface PlayerProfileErrorBody {
  success: false;
  code: "INVALID_INPUT";
  message: string;
  fieldErrors: Record<string, string>;
}

export interface PlayerProfileResponse {
  status: 200 | 400;
  body: PlayerProfileSuccessBody | PlayerProfileErrorBody;
}

/** Provider surface used here; `ApiFootballProvider` in production, a stub in tests. */
export interface PlayerProfileFetcher {
  fetchPlayerProfile(
    externalPlayerId: number,
    options: { persistedFetchesToday?: number }
  ): Promise<PlayerProfileFetchResult>;
}

export interface PlayerProfileServiceDeps {
  repo?: PlayerProfileRepository;
  fetcher?: PlayerProfileFetcher;
  nowFn?: () => number;
}

type UpstreamOutcome =
  | { kind: "stored"; record: PlayerProfileRecord }
  | { kind: "unavailable"; reason: PlayerProfileUnavailableReason };

const IN_FLIGHT_SYMBOL = Symbol.for("pitchtrade.playerProfileInFlight");

// Shared through `globalThis` so concurrent requests from any route bundle merge.
function getInFlightMap(): Map<string, Promise<UpstreamOutcome>> {
  const g = globalThis as Record<
    symbol,
    Map<string, Promise<UpstreamOutcome>> | undefined
  >;
  if (!g[IN_FLIGHT_SYMBOL]) g[IN_FLIGHT_SYMBOL] = new Map();
  return g[IN_FLIGHT_SYMBOL]!;
}

export function clearPlayerProfileInFlightForTesting(): void {
  getInFlightMap().clear();
}

async function fetchAndStore(
  playerId: string,
  externalPlayerId: number,
  repo: PlayerProfileRepository,
  fetcher: PlayerProfileFetcher,
  nowFn: () => number
): Promise<UpstreamOutcome> {
  const persistedFetchesToday = await repo.countFetchedSince(
    getUtcDayStartMs(nowFn())
  );
  let result: PlayerProfileFetchResult;
  try {
    result = await fetcher.fetchPlayerProfile(externalPlayerId, {
      persistedFetchesToday,
    });
  } catch {
    // `ApiFootballError` (HTTP, timeout, plan) or a network failure.
    return { kind: "unavailable", reason: "UPSTREAM_ERROR" };
  }
  if (result.status === "SKIPPED") {
    return { kind: "unavailable", reason: result.reason };
  }
  const record = buildPlayerProfileRecord({
    playerId,
    externalPlayerId,
    fields: result.status === "FOUND" ? result.fields : null,
    fetchedAtMs: nowFn(),
  });
  await repo.saveProfile(record);
  return { kind: "stored", record };
}

function respondWithRecord(
  record: PlayerProfileRecord,
  source: "cache" | "upstream",
  nowMs: number
): PlayerProfileResponse {
  return {
    status: 200,
    body: {
      success: true,
      playerId: record.playerId,
      status: record.notFound ? "NOT_FOUND" : "FOUND",
      source,
      profile: toPlayerProfileView(record, new Date(nowMs)),
    },
  };
}

export async function handlePlayerProfileRequest(
  rawPlayerId: unknown,
  deps: PlayerProfileServiceDeps = {}
): Promise<PlayerProfileResponse> {
  const parsed = parsePlayerProfileIdParam(rawPlayerId);
  if (!parsed.ok) {
    return {
      status: 400,
      body: {
        success: false,
        code: parsed.code,
        message: parsed.message,
        fieldErrors: parsed.fieldErrors,
      },
    };
  }
  const playerId = parsed.data;
  const externalPlayerId = parseApiFootballPlayerNumericId(playerId);
  if (externalPlayerId === null) {
    return {
      status: 200,
      body: {
        success: true,
        playerId,
        status: "UNSUPPORTED",
        source: "none",
        profile: null,
      },
    };
  }

  const nowFn = deps.nowFn ?? (() => Date.now());
  const repo = deps.repo ?? getDefaultPlayerProfileRepository();
  const stored = await repo.getProfile(playerId);
  if (stored && isPlayerProfileFresh(stored, nowFn())) {
    return respondWithRecord(stored, "cache", nowFn());
  }

  const inFlight = getInFlightMap();
  let pending = inFlight.get(playerId);
  if (!pending) {
    const fetcher = deps.fetcher ?? new ApiFootballProvider();
    pending = fetchAndStore(playerId, externalPlayerId, repo, fetcher, nowFn).finally(
      () => inFlight.delete(playerId)
    );
    inFlight.set(playerId, pending);
  }
  const outcome = await pending;
  if (outcome.kind === "stored") {
    return respondWithRecord(outcome.record, "upstream", nowFn());
  }
  // Profile facts rarely change, so an expired answer beats none.
  if (stored) return respondWithRecord(stored, "cache", nowFn());
  return {
    status: 200,
    body: {
      success: true,
      playerId,
      status: "UNAVAILABLE",
      source: "none",
      reason: outcome.reason,
      profile: null,
    },
  };
}
