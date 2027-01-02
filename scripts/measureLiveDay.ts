/**
 * Watches a running app during real matches: loads the match list like a browser, prices the
 * players with the store's code, and orders some of them at the shown price as throwaway users.
 *
 *   node --experimental-strip-types [--env-file=.env.local] scripts/measureLiveDay.ts \
 *     --url=http://localhost:3000 --minutes=120 [--every=20] [--orders=3] [--out=.cache/live-day.jsonl]
 *
 * The app must run on this computer without a login provider and without a database, so that no
 * order reaches real wallets. With `API_FOOTBALL_KEY` the summary also has the calls used by the
 * whole account meanwhile (`/status`, which is not counted by the provider).
 */
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isRegularTimeOver, resolveTradingStatus } from "../src/lib/matchMarket.ts";
import { resolveMatchClock } from "../src/lib/matchSync.ts";
import { resolveOrderBlock } from "../src/lib/orderAvailability.ts";
import { getCircuitBreakerRemainingSec } from "../src/lib/orderGate.ts";
import { API_FOOTBALL_BASE_URL } from "../src/lib/providers/ApiFootballProvider.ts";
import {
  computeMatchPlayerSync,
  type MatchPlayerSyncInput,
} from "../src/store/slices/syncMatchPlayers.ts";
import type { Match, Player } from "../src/types/index.ts";
import {
  summarizeLiveDay,
  type LiveMatchState,
  type LiveOrder,
  type LivePoll,
} from "./pricing/liveDay.ts";

const { values } = parseArgs({
  options: {
    url: { type: "string", default: "http://localhost:3000" },
    minutes: { type: "string", default: "10" },
    every: { type: "string", default: "20" },
    orders: { type: "string", default: "3" },
    out: { type: "string", default: ".cache/live-day.jsonl" },
  },
});
const baseUrl = new URL(values.url);
const endMs = Date.now() + Number(values.minutes) * 60_000;
const ordersPerMatch = Number(values.orders);
const runId = `live-${Date.now().toString(36)}`;
let orderCount = 0;

/** Stops unless the app keeps wallets only on this computer. */
async function assertThrowawayApp(): Promise<void> {
  if (!["localhost", "127.0.0.1"].includes(baseUrl.hostname)) {
    throw new Error("Only an app on this computer may be measured.");
  }
  const response = await fetch(new URL(`/api/portfolio?userId=${runId}`, baseUrl));
  const body = (await response.json().catch(() => null)) as { source?: string } | null;
  if (response.status !== 200 || !body?.source || body.source === "postgres") {
    throw new Error(
      `The app must run without a login provider and a database (answer ${response.status}, storage ${body?.source ?? "unknown"}).`
    );
  }
}

/** Calls that the account has used today, or null without a key. */
async function readUsedCalls(): Promise<number | null> {
  const key = process.env.API_FOOTBALL_KEY?.trim();
  if (!key) return null;
  const response = await fetch(`${API_FOOTBALL_BASE_URL}/status`, {
    headers: { "x-apisports-key": key },
  });
  const body = (await response.json()) as { response?: { requests?: { current?: number } } };
  return body.response?.requests?.current ?? null;
}

/** The store of a browser that has been open since the start. */
const store: Omit<MatchPlayerSyncInput, "incomingMatches"> = {
  players: [],
  playerPrices: {},
  matches: [],
  todayMatches: [],
  activeMatchContext: null,
};

async function loadMatches(): Promise<{ bytes: number; isStale: boolean; loadMs: number }> {
  const startedAtMs = Date.now();
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" }).format(startedAtMs);
  const response = await fetch(new URL(`/api/matches?date=${date}`, baseUrl));
  const text = await response.text();
  const body = JSON.parse(text) as { source: string; matches: Match[]; staleFallback?: boolean };
  if (body.source !== "API_FOOTBALL") throw new Error(`No real feed: ${body.source}`);
  const nowMs = Date.now();
  Object.assign(store, computeMatchPlayerSync({ ...store, incomingMatches: body.matches, nowMs }));
  return { bytes: Buffer.byteLength(text), isStale: body.staleFallback === true, loadMs: nowMs - startedAtMs };
}

const shownPlayer = (id: string) => store.players.find((player) => player.id === id);

async function placeOrder(match: Match, player: Player): Promise<LiveOrder> {
  const basePrice = player.basePrice ?? player.initialPrice;
  const shownPrice = player.currentPrice;
  const isBlocked = resolveOrderBlock({
    match,
    status: resolveTradingStatus(match),
    side: "BUY",
    basePrice,
    currentPrice: shownPrice,
    isPriceFinal: player.isPriceFinal,
  });
  const isHalted = getCircuitBreakerRemainingSec(player.lastMajorEventAt, Date.now()) > 0;
  orderCount += 1;
  const response = await fetch(new URL("/api/orders", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: `${runId}-${orderCount}`,
      nickname: "live check",
      idempotencyKey: `${runId}-${orderCount}`,
      side: "BUY",
      playerId: player.id,
      quantity: 1,
      matchStatus: "LIVE",
      basePrice,
      currentPrice: shownPrice,
      matchContext: {
        matchId: match.id,
        status: "LIVE",
        homeScore: match.homeTeam.score ?? 0,
        awayScore: match.awayTeam.score ?? 0,
      },
    }),
  });
  const body = (await response.json()) as { code?: string; executedPrice?: number };
  const order: LiveOrder = {
    matchId: match.id,
    playerId: player.id,
    shownPrice,
    expected: isBlocked ? "refused" : isHalted ? "halted" : "filled",
    httpStatus: response.status,
    ...(response.status === 200 ? { executedPrice: body.executedPrice } : { code: body.code }),
  };
  if (response.status === 200 && body.executedPrice !== shownPrice) {
    await loadMatches();
    order.priceAfterReload = shownPlayer(player.id)?.currentPrice;
  }
  return order;
}

/** The biggest riser, the biggest faller, and others in turn. */
function pickPlayers(match: Match): Player[] {
  const players = store.players.filter(({ pricedMatchId }) => pricedMatchId === match.id);
  const change = ({ currentPrice, basePrice, initialPrice }: Player) =>
    currentPrice / (basePrice ?? initialPrice);
  const byChange = [...players].sort((a, b) => change(b) - change(a));
  const others = byChange.slice(1, -1);
  const turn = Array.from(
    { length: Math.max(0, ordersPerMatch - 2) },
    (_, index) => others[(orderCount * 7 + index * 11) % Math.max(1, others.length)]
  );
  return [...new Set([byChange[0], byChange.at(-1), ...turn])]
    .filter((player) => player !== undefined)
    .slice(0, ordersPerMatch);
}

function describeMatch(match: Match): LiveMatchState {
  const { homeTeam, awayTeam, pricingFacts } = match;
  const [home, away] = [homeTeam.score ?? 0, awayTeam.score ?? 0];
  return {
    id: match.id,
    label: `${homeTeam.name} ${home}-${away} ${awayTeam.name}`,
    goals: home + away,
    pricedGoals: pricingFacts ? pricingFacts.score.home + pricingFacts.score.away : null,
    isSettling: match.isScoreSettling === true,
    isLive: resolveMatchClock(match).isLive && !isRegularTimeOver(match),
  };
}

await assertThrowawayApp();
mkdirSync(dirname(values.out), { recursive: true });
writeFileSync(values.out, "");
const callsBefore = await readUsedCalls();
const polls: LivePoll[] = [];
while (Date.now() < endMs) {
  const atMs = Date.now();
  try {
    const loaded = await loadMatches();
    const states = store.matches.map(describeMatch);
    const live = store.matches.filter((_, index) => states[index].isLive);
    const orders = await Promise.all(
      live.flatMap((match) => pickPlayers(match).map((player) => placeOrder(match, player)))
    );
    const poll: LivePoll = { atMs, ...loaded, matches: states, orders };
    polls.push(poll);
    appendFileSync(values.out, `${JSON.stringify(poll)}\n`);
  } catch (err) {
    process.stderr.write(`${new Date(atMs).toISOString()} ${err instanceof Error ? err.message : err}\n`);
  }
  await sleep(Math.max(1_000, atMs + Number(values.every) * 1_000 - Date.now()));
}
const callsAfter = await readUsedCalls();
const calls = callsBefore === null || callsAfter === null ? null : callsAfter - callsBefore;
process.stdout.write(`${JSON.stringify({ ...summarizeLiveDay(polls), calls }, null, 2)}\n`);
