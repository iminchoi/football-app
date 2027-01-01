import assert from "node:assert/strict";
import { beforeEach, describe, it, mock } from "node:test";
import { MATCH_PRICING_CONFIG } from "../src/lib/matchPricingConfig.ts";
import {
  attachPricingRates,
  MemoryFixturePricingInputsRepository,
  type FixturePricingInputsRepository,
} from "../src/lib/repositories/fixturePricingInputsRepository.ts";
import type { FixtureRates, Match } from "../src/types/index.ts";
import { referenceMatch, referenceRates } from "./support/matchPricingFixture.ts";

const RATES: FixtureRates = { ...referenceRates(), version: MATCH_PRICING_CONFIG.version };

const match = (id: string, overrides: Partial<Match> = {}): Match => {
  const { pricingRates: _pricingRates, ...rest } = referenceMatch({ id, ...overrides });
  return rest;
};

describe("pricing rates of matches", () => {
  let repo: MemoryFixturePricingInputsRepository;
  let requested: number[][];
  let observed: FixturePricingInputsRepository;

  beforeEach(async () => {
    repo = new MemoryFixturePricingInputsRepository();
    requested = [];
    observed = {
      kind: "memory",
      insertIfAbsent: (inputs) => repo.insertIfAbsent(inputs),
      listByFixtureIds: (ids, version) => {
        requested.push([...ids]);
        return repo.listByFixtureIds(ids, version);
      },
    };
    for (const [fixtureId, rates] of [
      [1, RATES],
      [2, { ...RATES, version: "older" }],
      [4, RATES],
    ] as const) {
      await repo.insertIfAbsent({
        fixtureId,
        apiLeagueId: 39,
        season: 2026,
        homeMatches: 20,
        awayMatches: 20,
        rates,
        computedAtMs: 0,
      });
    }
  });

  it("come from the row of the current pricing version, and are absent without one", async () => {
    const matches = [match("af-1", { status: "LIVE" }), match("af-2"), match("af-3")];
    const [stored, older, none] = await attachPricingRates(matches, observed);
    assert.deepEqual(stored, { ...matches[0], pricingRates: RATES });
    assert.deepEqual([older, none], [matches[1], matches[2]]);
    assert.deepEqual(requested, [[1, 2, 3]], "one read for all matches");
  });

  it("are not read for matches that need none", async () => {
    const matches = [match("af-4", { status: "UPCOMING", rawStatus: "SCHEDULED" }), match("m-1")];
    assert.deepEqual(await attachPricingRates(matches, observed), matches);
    assert.deepEqual(requested, []);
  });

  it("are unknown, not neutral, when the storage cannot be read", async (t) => {
    const log = mock.method(console, "error", () => {});
    t.after(() => log.mock.restore());
    const failing: FixturePricingInputsRepository = {
      kind: "postgres",
      insertIfAbsent: async () => false,
      listByFixtureIds: async () => {
        throw new Error("connection lost");
      },
    };
    const matches = [match("af-1", { status: "LIVE" }), match("m-1"), match("af-4", { status: "UPCOMING" })];
    assert.deepEqual(await attachPricingRates(matches, failing), [
      { ...matches[0], areRatesUnknown: true },
      matches[1],
      matches[2],
    ]);
    assert.equal(log.mock.callCount(), 1);
  });

  it("take the place of what the match said before", async () => {
    const [read] = await attachPricingRates([match("af-1", { areRatesUnknown: true })], observed);
    assert.equal("areRatesUnknown" in read, false);
    const [absent] = await attachPricingRates([{ ...match("af-3"), pricingRates: RATES }], observed);
    assert.equal("pricingRates" in absent, false);
  });
});
