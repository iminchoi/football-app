/**
 * Per-user sliding-window rate limiter backed by `globalThis` via `Symbol.for`
 * so separate Next.js route bundles share one counter table within a process.
 */

export interface RateLimitConfig {
  readonly bucket: string;
  readonly maxRequests: number;
  readonly windowMs: number;
  readonly message: string;
}

export type RateLimitDecision =
  | {
      allowed: true;
      remaining: number;
      resetAtMs: number;
    }
  | {
      allowed: false;
      retryAfterSec: number;
      resetAtMs: number;
      message: string;
    };

export interface RateLimiter {
  consume(
    config: RateLimitConfig,
    subjectKey: string,
    nowMs?: number
  ): RateLimitDecision;
  clear(bucket?: string): void;
}

const TEN_MINUTES_MS = 10 * 60 * 1000;

export const LEAGUE_CREATE_RATE_LIMIT: RateLimitConfig = {
  bucket: "league:create",
  maxRequests: 5,
  windowMs: TEN_MINUTES_MS,
  message: "리그 생성 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
};

export const LEAGUE_JOIN_RATE_LIMIT: RateLimitConfig = {
  bucket: "league:join",
  maxRequests: 20,
  windowMs: TEN_MINUTES_MS,
  message: "리그 참여 요청이 너무 많습니다. 잠시 후 다시 시도해주세요.",
};

export class SlidingWindowRateLimiter implements RateLimiter {
  private readonly timestampsByKey: Map<string, number[]>;

  constructor(backingMap?: Map<string, number[]>) {
    this.timestampsByKey = backingMap ?? new Map<string, number[]>();
  }

  consume(
    config: RateLimitConfig,
    subjectKey: string,
    nowMs: number = Date.now()
  ): RateLimitDecision {
    const key = `${config.bucket}::${subjectKey.trim().toLowerCase()}`;
    const cutoff = nowMs - config.windowMs;
    const prev = this.timestampsByKey.get(key) ?? [];
    const active = prev.filter((ts) => ts > cutoff);

    if (active.length >= config.maxRequests) {
      const oldest = active[0];
      const resetAtMs = oldest + config.windowMs;
      const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000));
      this.timestampsByKey.set(key, active);
      return {
        allowed: false,
        retryAfterSec,
        resetAtMs,
        message: config.message,
      };
    }

    active.push(nowMs);
    this.timestampsByKey.set(key, active);
    return {
      allowed: true,
      remaining: Math.max(0, config.maxRequests - active.length),
      resetAtMs: active[0] + config.windowMs,
    };
  }

  clear(bucket?: string): void {
    if (!bucket) {
      this.timestampsByKey.clear();
      return;
    }
    const prefix = `${bucket}::`;
    for (const key of this.timestampsByKey.keys()) {
      if (key.startsWith(prefix)) {
        this.timestampsByKey.delete(key);
      }
    }
  }
}

const GLOBAL_RATE_LIMIT_STORE_SYMBOL = Symbol.for(
  "pitchtrade.slidingWindowRateLimitStore"
);

function getGlobalRateLimitStore(): Map<string, number[]> {
  const g = globalThis as Record<symbol, Map<string, number[]> | undefined>;
  if (!g[GLOBAL_RATE_LIMIT_STORE_SYMBOL]) {
    g[GLOBAL_RATE_LIMIT_STORE_SYMBOL] = new Map<string, number[]>();
  }
  return g[GLOBAL_RATE_LIMIT_STORE_SYMBOL]!;
}

export function getDefaultRateLimiter(): SlidingWindowRateLimiter {
  return new SlidingWindowRateLimiter(getGlobalRateLimitStore());
}

export function consumeRateLimit(
  config: RateLimitConfig,
  subjectKey: string,
  nowMs: number = Date.now()
): RateLimitDecision {
  return getDefaultRateLimiter().consume(config, subjectKey, nowMs);
}

export function clearRateLimitsForTesting(bucket?: string): void {
  getDefaultRateLimiter().clear(bucket);
}
