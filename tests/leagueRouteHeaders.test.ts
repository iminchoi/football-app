import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { NextRequest } from "next/server.js";
import { FileLeagueRepository } from "../src/lib/repositories/leagueRepository.ts";

// `next` has no `exports` map, so Node needs the file extension that Next's bundler adds.
registerHooks({
  resolve: (specifier, context, nextResolve) =>
    nextResolve(
      /^next\/(server|headers)$/.test(specifier) ? `${specifier}.js` : specifier,
      context
    ),
});

const ENV_KEYS = [
  "DATABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY",
] as const;

describe("league GET routes send Cache-Control: no-store", () => {
  const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const originalConsoleError = console.error;
  const { listPublicLeagues, getLeagueDetail } = FileLeagueRepository.prototype;

  before(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  after(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  async function getList(query = "") {
    const { GET } = await import("../src/app/api/leagues/route.ts");
    return GET(new NextRequest(`http://localhost/api/leagues${query}`));
  }

  async function getDetail(id: string) {
    const { GET } = await import("../src/app/api/leagues/[id]/route.ts");
    return GET(new NextRequest(`http://localhost/api/leagues/${id}`), {
      params: Promise.resolve({ id }),
    });
  }

  it("on success, 401, and 404 responses", async () => {
    const cases = [
      { response: await getList(), status: 200 },
      { response: await getList("?mine=1"), status: 401 },
      { response: await getDetail("lg-does-not-exist"), status: 404 },
    ];
    for (const { response, status } of cases) {
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
  });

  it("on 500 responses", async () => {
    const fail = () => Promise.reject(new Error("storage down"));
    FileLeagueRepository.prototype.listPublicLeagues = fail;
    FileLeagueRepository.prototype.getLeagueDetail = fail;
    console.error = () => {};
    try {
      for (const response of [await getList(), await getDetail("lg-1")]) {
        assert.equal(response.status, 500);
        assert.equal(response.headers.get("cache-control"), "no-store");
      }
    } finally {
      FileLeagueRepository.prototype.listPublicLeagues = listPublicLeagues;
      FileLeagueRepository.prototype.getLeagueDetail = getLeagueDetail;
      console.error = originalConsoleError;
    }
  });
});
