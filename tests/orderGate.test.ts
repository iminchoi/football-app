import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  API_LATENCY_BUFFER_SEC,
  getCircuitBreakerRemainingSec,
  isCircuitBreakerActive,
  validateTradeOrder,
} from "../src/lib/orderGate.ts";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import { WEIGHTS } from "../src/lib/weights.ts";

describe("orderGate circuit breaker", () => {
  it("uses a 30-second API latency buffer by default", () => {
    assert.equal(API_LATENCY_BUFFER_SEC, 30);
  });

  it("blocks orders within 30 seconds of a major event and unlocks after 30 seconds", () => {
    const detectedAt = 1_700_000_000_000;

    assert.equal(isCircuitBreakerActive(detectedAt, detectedAt + 5_000), true);
    assert.equal(
      getCircuitBreakerRemainingSec(detectedAt, detectedAt + 5_000),
      25
    );

    assert.equal(isCircuitBreakerActive(detectedAt, detectedAt + 29_500), true);
    assert.equal(
      getCircuitBreakerRemainingSec(detectedAt, detectedAt + 29_500),
      1
    );

    assert.equal(isCircuitBreakerActive(detectedAt, detectedAt + 30_000), false);
    assert.equal(
      getCircuitBreakerRemainingSec(detectedAt, detectedAt + 30_000),
      0
    );
  });

  it("ignores non-major events when evaluating event arrays", () => {
    const detectedAt = 1_700_000_000_000;
    const events = [
      { type: "KEY_PLAY" as const, triggeredAt: detectedAt },
      { type: "YELLOW_CARD" as const, triggeredAt: detectedAt },
    ];
    assert.equal(isCircuitBreakerActive(events, detectedAt + 1_000), false);

    const goalEvents = [
      ...events,
      { type: "GOAL" as const, triggeredAt: detectedAt },
    ];
    assert.equal(isCircuitBreakerActive(goalEvents, detectedAt + 1_000), true);
  });
});

describe("validateTradeOrder price rules", () => {
  const order = {
    matchStatus: "LIVE" as const,
    basePrice: 10_000,
    quantity: 1,
    cash: 1_000_000,
    holdingQuantity: 5,
    nowMs: 1_700_000_000_000,
  };
  const check = (side: "BUY" | "SELL", currentPrice: number, extra = {}) =>
    validateTradeOrder({ ...order, side, currentPrice, ...extra });

  it("takes the limit of 30% from the pricing rules", () => {
    assert.equal(WEIGHTS.CAP_LIMIT, MATCH_PRICING_CONFIG.priceLimit);
    assert.equal(check("BUY", 12_990).allowed, true);
    assert.equal(check("BUY", 13_000).allowed, false);
    assert.match(check("BUY", 13_000).message ?? "", /상한가\(\+30%\)/);
    assert.equal(check("SELL", 13_000).allowed, true);
    assert.equal(check("SELL", 7_010).allowed, true);
    assert.equal(check("SELL", 7_000).allowed, false);
    assert.match(check("SELL", 7_000).message ?? "", /하한가\(-30%\)/);
    assert.equal(check("BUY", 7_000).allowed, true);
  });

  it("allows only sales, at any price, once the price is final", () => {
    const final = { isPriceFinal: true };
    for (const price of [7_000, 9_000, 10_000, 13_000]) {
      const buy = check("BUY", price, final);
      assert.equal(buy.allowed, false);
      assert.match(buy.message ?? "", /매도만/);
      assert.equal(buy.shortOf, undefined);
      assert.deepEqual(check("SELL", price, final), { allowed: true, executedPrice: price });
    }
  });

  it("keeps the other checks for a final price", () => {
    const final = { isPriceFinal: true };
    assert.equal(check("SELL", 9_000, { ...final, matchStatus: "FT" }).allowed, false);
    assert.equal(check("SELL", 9_000, { ...final, lastMajorEventAt: order.nowMs }).allowed, false);
    assert.equal(check("SELL", 9_000, { ...final, holdingQuantity: 0 }).shortOf, "HOLDINGS");
  });

  it("names what is missing instead of leaving it to the message", () => {
    assert.equal(check("BUY", 10_000, { cash: 9_990 }).shortOf, "FUNDS");
    assert.equal(check("SELL", 10_000, { holdingQuantity: 0 }).shortOf, "HOLDINGS");
    assert.equal(check("BUY", 13_000, { cash: 0 }).shortOf, undefined);
  });
});
