import assert from "node:assert/strict";
import { test } from "node:test";
import { getDb } from "../src/db/index.ts";

test("the database client sends one query at a time on each connection", () => {
  // Creating the client opens no connection.
  const db = getDb("postgres://user@localhost:6543/postgres");
  assert.ok(db);
  // Supavisor in transaction mode never answers pipelined queries: they start as soon as more
  // queries are on their way than the pool has connections.
  const { options } = (db as unknown as { $client: { options: { max_pipeline: number; prepare: boolean } } }).$client;
  assert.equal(options.max_pipeline, 1);
  assert.equal(options.prepare, false);
});
