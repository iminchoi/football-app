import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createStore } from "zustand/vanilla";
import type { PitchTradeDb } from "../src/db/index.ts";
import { wallets, type DbWallet } from "../src/db/schema.ts";
import {
  AUTH_FEEDBACK_MESSAGES,
  resolveAuthErrorMessage,
  resolveAuthNoticeMessage,
  sanitizeAuthRedirectPath,
  translateSupabaseAuthError,
} from "../src/lib/supabase/authHelpers.ts";
import {
  FileLedgerRepository,
  PostgresLedgerRepository,
} from "../src/lib/repositories/ledgerRepository.ts";
import { createTradeStoreCreator } from "../src/store/slices/composeTradeStore.ts";

describe("sanitizeAuthRedirectPath", () => {
  it("keeps internal paths, including query and hash", () => {
    assert.equal(sanitizeAuthRedirectPath("/"), "/");
    assert.equal(
      sanitizeAuthRedirectPath("/auth/reset-password"),
      "/auth/reset-password"
    );
    assert.equal(
      sanitizeAuthRedirectPath("/?tab=market&x=1#top"),
      "/?tab=market&x=1#top"
    );
  });

  it("falls back for external, protocol-relative, backslash, and control-char targets", () => {
    const blocked = [
      "//evil.com",
      "//evil.com/path",
      "https://evil.com",
      "http://evil.com/",
      "javascript:alert(1)",
      "/\\evil.com",
      "/\\/evil.com",
      "/\t/evil.com",
      "/foo\r\nSet-Cookie: x=1",
      "/foo\nbar",
      "evil.com",
      "  //evil.com",
    ];
    for (const candidate of blocked) {
      assert.equal(
        sanitizeAuthRedirectPath(candidate),
        "/",
        `must block ${JSON.stringify(candidate)}`
      );
    }
  });

  it("returns the fallback for empty or missing values", () => {
    assert.equal(sanitizeAuthRedirectPath(""), "/");
    assert.equal(sanitizeAuthRedirectPath("   "), "/");
    assert.equal(sanitizeAuthRedirectPath(null), "/");
    assert.equal(sanitizeAuthRedirectPath(undefined), "/");
    assert.equal(sanitizeAuthRedirectPath("//evil.com", "/safe"), "/safe");
  });
});

describe("translateSupabaseAuthError", () => {
  it("translates the original login/signup patterns", () => {
    assert.match(
      translateSupabaseAuthError("Invalid login credentials"),
      /일치하지 않습니다/
    );
    assert.match(translateSupabaseAuthError("Email not confirmed"), /이메일 인증/);
    assert.match(translateSupabaseAuthError("User already registered"), /이미 가입된/);
    assert.match(
      translateSupabaseAuthError("Password should be at least 6 characters."),
      /최소 6자/
    );
    assert.match(
      translateSupabaseAuthError("Unable to validate email address: invalid format"),
      /이메일 형식/
    );
    assert.match(
      translateSupabaseAuthError("email rate limit exceeded"),
      /요청이 너무 많습니다/
    );
  });

  it("translates OAuth, link, linking, and password-change errors", () => {
    assert.match(translateSupabaseAuthError("access_denied"), /취소/);
    assert.match(
      translateSupabaseAuthError("Unsupported provider: provider is not enabled"),
      /Google 로그인을 처리하지 못했습니다/
    );
    assert.match(
      translateSupabaseAuthError("Email link is invalid or has expired"),
      /만료/
    );
    assert.match(translateSupabaseAuthError("Manual linking is disabled"), /연동 기능/);
    assert.match(
      translateSupabaseAuthError(
        "New password should be different from the old password."
      ),
      /다른 새 비밀번호/
    );
    assert.match(
      translateSupabaseAuthError("Identity is already linked to another user"),
      /이미 다른 PitchTrade 계정/
    );
    assert.match(
      translateSupabaseAuthError("User must have at least 2 identities after unlinking"),
      /1개뿐/
    );
    assert.match(
      translateSupabaseAuthError(
        "A user with this email address has already been registered"
      ),
      /다른 계정에서 사용 중/
    );
  });

  it("passes unknown messages through and covers empty input", () => {
    assert.equal(translateSupabaseAuthError("Something odd"), "Something odd");
    assert.equal(translateSupabaseAuthError(""), "인증 처리 중 오류가 발생했습니다.");
  });
});

describe("auth feedback whitelist", () => {
  it("maps every defined code to its Korean copy", () => {
    for (const [code, message] of Object.entries(AUTH_FEEDBACK_MESSAGES.notice)) {
      assert.equal(resolveAuthNoticeMessage(code), message);
      assert.equal(resolveAuthErrorMessage(code), null);
    }
    for (const [code, message] of Object.entries(AUTH_FEEDBACK_MESSAGES.error)) {
      assert.equal(resolveAuthErrorMessage(code), message);
      assert.equal(resolveAuthNoticeMessage(code), null);
    }
  });

  it("rejects arbitrary, inherited, and empty codes", () => {
    const rejected = [
      "계정이 정지되었습니다. evil.example 에서 재인증하세요",
      "toString",
      "__proto__",
      "constructor",
      "PASSWORD_UPDATED",
      "",
      null,
      undefined,
    ];
    for (const code of rejected) {
      assert.equal(resolveAuthNoticeMessage(code), null);
      assert.equal(resolveAuthErrorMessage(code), null);
    }
  });
});

function makeTempLedgerPath(label: string): string {
  return path.join(
    os.tmpdir(),
    `pitchtrade-authflow-${label}-${process.pid}-${Date.now()}.json`
  );
}

function readLedgerFile(filePath: string): {
  tradeAccounts: Record<string, { user: { email: string } }>;
} {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

describe("FileLedgerRepository.ensureUser email sync", () => {
  it("syncs a changed email, persists it, and ignores missing/blank emails", async () => {
    const filePath = makeTempLedgerPath("file-sync");
    try {
      const repo = new FileLedgerRepository({ ledgerFilePath: filePath });
      const created = await repo.ensureUser({
        userId: "supa-user-a",
        email: "old@example.com",
        nickname: "A",
      });
      assert.equal(created.email, "old@example.com");

      const updated = await repo.ensureUser({
        userId: "supa-user-a",
        email: "  New@Example.com ",
      });
      assert.equal(updated.email, "new@example.com");
      assert.equal(updated.cashBalance, created.cashBalance);
      assert.equal(
        readLedgerFile(filePath).tradeAccounts["supa-user-a"].user.email,
        "new@example.com",
        "updated email must be written to disk"
      );

      const omitted = await repo.ensureUser({ userId: "supa-user-a" });
      assert.equal(omitted.email, "new@example.com");
      const blank = await repo.ensureUser({ userId: "supa-user-a", email: "   " });
      assert.equal(blank.email, "new@example.com");
    } finally {
      fs.rmSync(filePath, { force: true });
    }
  });

  it("keeps the stored row when the address belongs to another account", async () => {
    const filePath = makeTempLedgerPath("file-dup");
    try {
      const repo = new FileLedgerRepository({ ledgerFilePath: filePath });
      await repo.ensureUser({ userId: "supa-user-a", email: "a@example.com" });
      await repo.ensureUser({ userId: "supa-user-b", email: "b@example.com" });

      const result = await repo.ensureUser({
        userId: "supa-user-b",
        email: "a@example.com",
      });
      assert.equal(result.email, "b@example.com");
      const disk = readLedgerFile(filePath);
      assert.equal(disk.tradeAccounts["supa-user-a"].user.email, "a@example.com");
      assert.equal(disk.tradeAccounts["supa-user-b"].user.email, "b@example.com");
    } finally {
      fs.rmSync(filePath, { force: true });
    }
  });
});

interface MockUserRow {
  id: string;
  email: string;
  nickname: string;
  cashBalance: number;
  createdAt: Date;
}

const MOCK_DEFAULT_WALLET_ID = "w-supa-user-a";

/**
 * Minimal Drizzle stand-in for `ensureUser` on an existing user with a default
 * wallet: `select().from(users | wallets).where().limit()` and
 * `update().set().where()`.
 */
function createEnsureUserMockDb(
  row: MockUserRow,
  updateError?: unknown
): { db: PitchTradeDb; updates: Array<{ email?: string }> } {
  const updates: Array<{ email?: string }> = [];
  const defaultWallet: DbWallet = {
    id: MOCK_DEFAULT_WALLET_ID,
    userId: row.id,
    type: "default",
    leagueId: null,
    cashBalance: 95_000,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  };
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: () => ({
          limit: async () =>
            table === wallets ? [{ ...defaultWallet }] : [{ ...row }],
        }),
      }),
    }),
    update: () => ({
      set: (values: { email?: string }) => ({
        where: async () => {
          if (updateError) throw updateError;
          updates.push(values);
          if (values.email) row.email = values.email;
          return [];
        },
      }),
    }),
  } as unknown as PitchTradeDb;
  return { db, updates };
}

function makeRow(): MockUserRow {
  return {
    id: "supa-user-a",
    email: "old@example.com",
    nickname: "A",
    // Legacy column; balances are read from the default wallet (95,000 P).
    cashBalance: 100_000,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  };
}

describe("PostgresLedgerRepository.ensureUser email sync", () => {
  it("updates a changed email and returns the new value", async () => {
    const { db, updates } = createEnsureUserMockDb(makeRow());
    const repo = new PostgresLedgerRepository(db);
    const result = await repo.ensureUser({
      userId: "supa-user-a",
      email: "New@Example.com",
    });
    assert.deepEqual(updates, [{ email: "new@example.com" }]);
    assert.equal(result.email, "new@example.com");
    assert.equal(result.cashBalance, 95_000);
    assert.equal(result.defaultWalletId, MOCK_DEFAULT_WALLET_ID);
  });

  it("never touches the email when it is missing, blank, or unchanged", async () => {
    for (const email of [undefined, "", "   ", "OLD@example.com"]) {
      const { db, updates } = createEnsureUserMockDb(makeRow());
      const repo = new PostgresLedgerRepository(db);
      const result = await repo.ensureUser({ userId: "supa-user-a", email });
      assert.equal(updates.length, 0, `no update for ${JSON.stringify(email)}`);
      assert.equal(result.email, "old@example.com");
    }
  });

  it("returns the existing row on a UNIQUE violation (direct or wrapped 23505)", async () => {
    const direct = Object.assign(new Error("duplicate key value"), { code: "23505" });
    const wrapped = new Error("Failed query", { cause: direct });
    for (const err of [direct, wrapped]) {
      const { db } = createEnsureUserMockDb(makeRow(), err);
      const repo = new PostgresLedgerRepository(db);
      const result = await repo.ensureUser({
        userId: "supa-user-a",
        email: "taken@example.com",
      });
      assert.equal(result.email, "old@example.com");
      assert.equal(result.id, "supa-user-a");
    }
  });

  it("still surfaces non-unique database errors", async () => {
    const { db } = createEnsureUserMockDb(
      makeRow(),
      Object.assign(new Error("connection reset"), { code: "08006" })
    );
    const repo = new PostgresLedgerRepository(db);
    await assert.rejects(
      repo.ensureUser({ userId: "supa-user-a", email: "new@example.com" }),
      /connection reset/
    );
  });
});

describe("syncAuthSessionFromServer force option", () => {
  function createStoreWithFetch() {
    return createStore(
      createTradeStoreCreator({
        initialCash: 100_000,
        initialMatches: [],
        initialPlayers: [],
      })
    );
  }

  function authMeResponse(email: string): Response {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        authEnabled: true,
        user: {
          id: "supa-user-a",
          name: "A",
          role: "user",
          cash: 100_000,
          email,
        },
      }),
    } as Response;
  }

  it("starts a fresh request and ignores the older in-flight response", async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    const pendingAuthMe: Array<(res: Response) => void> = [];
    globalThis.fetch = ((url: string | URL | Request) => {
      if (String(url).startsWith("/api/auth/me")) {
        return new Promise<Response>((resolve) => pendingAuthMe.push(resolve));
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          source: "file",
          cashBalance: 100_000,
          holdings: {},
          entries: [],
        }),
      } as Response);
    }) as typeof fetch;

    try {
      const store = createStoreWithFetch();
      const staleSync = store.getState().syncAuthSessionFromServer();
      const joined = store.getState().syncAuthSessionFromServer();
      assert.equal(pendingAuthMe.length, 1, "non-forced call joins the in-flight request");

      const forcedSync = store.getState().syncAuthSessionFromServer({ force: true });
      assert.equal(pendingAuthMe.length, 2, "forced call issues its own request");

      pendingAuthMe[1](authMeResponse("new@example.com"));
      await forcedSync;
      assert.equal(store.getState().user?.email, "new@example.com");

      pendingAuthMe[0](authMeResponse("old@example.com"));
      await Promise.all([staleSync, joined]);
      assert.equal(
        store.getState().user?.email,
        "new@example.com",
        "older response must not overwrite the forced result"
      );

      // authEpoch still wins: a forced sync resolving after signOutAll is discarded.
      const afterSignOut = store.getState().syncAuthSessionFromServer({ force: true });
      await store.getState().signOutAll();
      pendingAuthMe[2](authMeResponse("late@example.com"));
      await afterSignOut;
      assert.equal(store.getState().user, null);
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("hydrates portfolio, leagues, and follows in parallel and skips squad-feed outside SQUAD tab", async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    const requestedUrls: string[] = [];
    const pendingPortfolio: Array<(res: Response) => void> = [];
    globalThis.fetch = ((url: string | URL | Request) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target.startsWith("/api/auth/me")) {
        return Promise.resolve(authMeResponse("parallel@example.com"));
      }
      if (target.startsWith("/api/portfolio")) {
        return new Promise<Response>((resolve) => {
          pendingPortfolio.push(resolve);
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, leagues: [], follows: [], posts: [] }),
      } as Response);
    }) as typeof fetch;

    try {
      const store = createStoreWithFetch();
      const syncPromise = store.getState().syncAuthSessionFromServer();
      // Let `/api/auth/me` resolve while `/api/portfolio` is still pending.
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(pendingPortfolio.length, 1);
      assert.ok(
        requestedUrls.some((u) => u.startsWith("/api/leagues?mine=1")),
        "leagues hydration must start in parallel without waiting for portfolio"
      );
      assert.ok(
        requestedUrls.some((u) => u.startsWith("/api/follows")),
        "follows sync must start in parallel without waiting for portfolio"
      );
      assert.equal(
        requestedUrls.some((u) => u.startsWith("/api/squad-feed")),
        false,
        "squad-feed must not be fetched while on the default MATCHES tab"
      );

      pendingPortfolio[0]({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          source: "file",
          cashBalance: 100_000,
          holdings: {},
          entries: [],
        }),
      } as Response);
      await syncPromise;
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });

  it("falls back to hydrating portfolio and leagues when /api/auth/me fails for a persisted Supabase user", async () => {
    const prevWindow = globalThis.window;
    const prevFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "window", {
      value: { localStorage: { removeItem: () => {} } },
      configurable: true,
    });
    const requestedUrls: string[] = [];
    globalThis.fetch = ((url: string | URL | Request) => {
      const target = String(url);
      requestedUrls.push(target);
      if (target.startsWith("/api/auth/me")) {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({ success: false }),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          source: "file",
          cashBalance: 120_000,
          holdings: {},
          entries: [],
          leagues: [],
        }),
      } as Response);
    }) as typeof fetch;

    try {
      const store = createStoreWithFetch();
      store.setState({
        user: {
          id: "persisted@example.com",
          name: "Persisted",
          role: "user",
          cash: 50_000,
          authProvider: "supabase",
        },
      });
      await store.getState().syncAuthSessionFromServer();
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.ok(
        requestedUrls.some((u) => u.startsWith("/api/portfolio")),
        "portfolio hydration must still run when /api/auth/me fails"
      );
      assert.ok(
        requestedUrls.some((u) => u.startsWith("/api/leagues?mine=1")),
        "leagues hydration must still run when /api/auth/me fails"
      );
    } finally {
      Object.defineProperty(globalThis, "window", {
        value: prevWindow,
        configurable: true,
      });
      globalThis.fetch = prevFetch;
    }
  });
});
