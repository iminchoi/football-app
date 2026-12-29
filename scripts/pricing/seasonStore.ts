/**
 * Finished league seasons from API-Football, downloaded once into `.cache/backtest` (not
 * committed). An interrupted download continues with the first missing file.
 */
import fs from "node:fs/promises";
import path from "node:path";
import {
  API_FOOTBALL_BASE_URL,
  API_FOOTBALL_BATCH_IDS_LIMIT,
  getApiFootballRemainingQuota,
  recordApiFootballRemainingQuota,
  type ApiFootballRawFixtureItem,
} from "../../src/lib/providers/ApiFootballProvider.ts";

/** API season = start year. */
export const BACKTEST_SEASONS = {
  tune: 2023,
  judge: [2024, 2025],
  /** Only for `judge-extra`. */
  extra: [2016, 2017, 2018, 2019, 2020, 2021, 2022],
} as const;
/** Daily calls left for the app. */
export const BACKTEST_MIN_REMAINING_QUOTA = 2000;

const DEFAULT_ROOT_DIR = path.join(".cache", "backtest");
const TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 3;
/** At most four calls per second. */
const CALL_SPACING_MS = 250;

export interface SeasonStoreDeps {
  fetchImpl?: typeof fetch;
  rootDir?: string;
  apiKey: string;
  sleep?: (ms: number) => Promise<void>;
}

interface SeasonList {
  fixtureIds: number[];
}

interface ApiBody {
  errors?: unknown[] | Record<string, unknown>;
  response?: ApiFootballRawFixtureItem[];
}

/** The requested season, or without a request all but the extra ones; null when it is unknown. */
export function selectCollectSeasons(requested: string | undefined): readonly number[] | null {
  const { tune, judge, extra } = BACKTEST_SEASONS;
  const regular = [tune, ...judge];
  if (requested === undefined) return regular;
  const season = [...regular, ...extra].find((year) => String(year) === requested);
  return season === undefined ? null : [season];
}

const seasonName = (leagueId: number, season: number) => `${leagueId}-${season}`;

function splitIntoBatches(fixtureIds: readonly number[]): { file: string; ids: number[] }[] {
  const count = Math.ceil(fixtureIds.length / API_FOOTBALL_BATCH_IDS_LIMIT);
  return Array.from({ length: count }, (_, index) => ({
    file: `batch-${index + 1}.json`,
    ids: fixtureIds.slice(
      index * API_FOOTBALL_BATCH_IDS_LIMIT,
      (index + 1) * API_FOOTBALL_BATCH_IDS_LIMIT
    ),
  }));
}

/** Parsed file content, or null when the file does not exist. */
async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as T;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
    throw err;
  }
}

/** Renaming a finished temporary file keeps an interrupted write from looking complete. */
async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value));
  await fs.rename(temporary, file);
}

function keepBacktestFields(item: ApiFootballRawFixtureItem): ApiFootballRawFixtureItem {
  const { fixture, league, teams, goals, score, events, lineups, players } = item;
  return {
    fixture,
    league,
    teams,
    goals,
    score,
    events,
    lineups,
    players: players?.map((team) => ({
      team: { id: team.team?.id },
      players: team.players?.map(({ player, statistics }) => ({
        player: { id: player?.id },
        statistics: statistics?.map((entry) => ({
          games: { minutes: entry.games?.minutes, position: entry.games?.position },
          goals: { total: entry.goals?.total, assists: entry.goals?.assists },
        })),
      })),
    })),
  };
}

function holdsFixtures(
  batch: ApiFootballRawFixtureItem[] | null,
  ids: readonly number[]
): batch is ApiFootballRawFixtureItem[] {
  return batch?.length === ids.length && ids.every((id, index) => batch[index].fixture?.id === id);
}

function hasErrors(errors: ApiBody["errors"]): boolean {
  return errors !== undefined && errors !== null && Object.keys(errors).length > 0;
}

/** Downloads what is missing of one season; `calls` counts retries too. */
export async function collectSeason(
  leagueId: number,
  season: number,
  deps: SeasonStoreDeps
): Promise<{ fixtures: number; calls: number }> {
  const {
    apiKey,
    fetchImpl = fetch,
    rootDir = DEFAULT_ROOT_DIR,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = deps;
  const name = seasonName(leagueId, season);
  const directory = path.join(rootDir, name);
  let calls = 0;

  const request = async (query: string): Promise<ApiFootballRawFixtureItem[]> => {
    for (let attempt = 1; ; attempt += 1) {
      const remaining = getApiFootballRemainingQuota(Date.now());
      if (remaining !== null && remaining < BACKTEST_MIN_REMAINING_QUOTA) {
        throw new Error(
          `${name}: stopped with ${remaining} daily calls left (floor ${BACKTEST_MIN_REMAINING_QUOTA}). Run again after 00:00 UTC.`
        );
      }
      await sleep(CALL_SPACING_MS);
      calls += 1;
      try {
        const res = await fetchImpl(`${API_FOOTBALL_BASE_URL}/fixtures?${query}`, {
          headers: { "x-apisports-key": apiKey },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        recordApiFootballRemainingQuota(
          res.headers.get("x-ratelimit-requests-remaining"),
          Date.now()
        );
        if (res.status >= 500 && attempt < MAX_ATTEMPTS) continue;
        if (!res.ok) throw new Error(`${name}: HTTP_${res.status}`);
        // The timeout also covers the body, so it is read inside the retry loop.
        const body = (await res.json()) as ApiBody;
        if (hasErrors(body.errors)) throw new Error(`${name}: ${JSON.stringify(body.errors)}`);
        return body.response ?? [];
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === "TimeoutError";
        if (!isTimeout || attempt === MAX_ATTEMPTS) throw err;
      }
    }
  };

  const listFile = path.join(directory, "list.json");
  let list = await readJson<SeasonList>(listFile);
  if (!list) {
    const items = await request(`league=${leagueId}&season=${season}&status=FT`);
    const fixtureIds = items
      .map((item) => item.fixture?.id)
      .filter((id): id is number => typeof id === "number")
      .sort((a, b) => a - b);
    if (fixtureIds.length === 0) throw new Error(`${name}: no finished fixtures`);
    list = { fixtureIds };
    await writeJson(listFile, list);
  }

  for (const { file, ids } of splitIntoBatches(list.fixtureIds)) {
    const batchFile = path.join(directory, file);
    if (holdsFixtures(await readJson(batchFile), ids)) continue;
    const items = new Map(
      (await request(`ids=${ids.join("-")}`)).map((item) => [item.fixture?.id, item])
    );
    const missing = ids.filter((id) => !items.has(id));
    if (missing.length > 0) throw new Error(`${name}: missing fixtures ${missing.join(", ")}`);
    await writeJson(
      batchFile,
      ids.flatMap((id) => {
        const item = items.get(id);
        return item ? [keepBacktestFields(item)] : [];
      })
    );
  }
  return { fixtures: list.fixtureIds.length, calls };
}

/** Every fixture of a completely downloaded season, in id order. */
export async function loadSeason(
  leagueId: number,
  season: number,
  rootDir: string = DEFAULT_ROOT_DIR
): Promise<ApiFootballRawFixtureItem[]> {
  const name = seasonName(leagueId, season);
  const incomplete = (file: string) =>
    new Error(`Season ${name} is incomplete: ${file} is missing or does not match the list`);
  const list = await readJson<SeasonList>(path.join(rootDir, name, "list.json"));
  if (!list || list.fixtureIds.length === 0) throw incomplete("list.json");
  const batches = await Promise.all(
    splitIntoBatches(list.fixtureIds).map(async ({ file, ids }) => {
      const batch = await readJson<ApiFootballRawFixtureItem[]>(path.join(rootDir, name, file));
      if (!holdsFixtures(batch, ids)) throw incomplete(file);
      return batch;
    })
  );
  return batches.flat();
}
