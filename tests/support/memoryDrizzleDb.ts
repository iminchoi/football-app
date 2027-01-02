/**
 * In-memory stand-in for the Drizzle query builder, for repository unit tests.
 *
 * It evaluates the real Drizzle condition objects (`eq`, `gte`, `inArray`, `and`,
 * `or`, `between`, `is null`, and literal comparisons in partial-index predicates) against stored
 * rows instead of pattern-matching parameter order, and derives primary keys,
 * unique indexes (including partial ones), defaults, and `ON DELETE CASCADE`
 * from the schema via `getTableConfig`. Supported surface: `select` (with
 * `innerJoin`, `where`, `orderBy`, `limit`, `for`), `insert` (with
 * `onConflictDoNothing`, `onConflictDoUpdate`, `returning`), `update`, `delete`,
 * `transaction` (snapshot + restore on throw), and inside one `execute` with
 * `pg_advisory_xact_lock`, which waits until the transaction holding the key ends.
 * Transactions without a lock interleave at every `await`.
 * Other SQL is rejected with an error rather than guessed.
 */
import {
  Column,
  getTableColumns,
  getTableName,
  is,
  Name,
  Param,
  SQL,
  StringChunk,
  Table,
} from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import type { PitchTradeDb } from "../../src/db/index.ts";

export type MemoryRow = Record<string, unknown>;

interface UniqueSpec {
  name: string;
  keys: string[];
  where?: SQL;
}

interface CascadeSpec {
  childTable: PgTable;
  childKeys: string[];
  parentKeys: string[];
}

type RowContext = Map<Table, MemoryRow>;

export interface MemoryDbStats {
  transactions: number;
  commits: number;
  rollbacks: number;
  /** Table name of every `SELECT ... FOR UPDATE`, in call order. */
  forUpdate: string[];
  /** Rows returned by every `SELECT ... FOR UPDATE` (their `id` values, in result order). */
  lockedRows: Array<{ table: string; ids: unknown[] }>;
  /** Key of every `pg_advisory_xact_lock`, in call order. */
  advisoryLocks: string[];
}

class UniqueViolationError extends Error {
  readonly code = "23505";
  constructor(constraint: string) {
    super(`duplicate key value violates unique constraint "${constraint}"`);
  }
}

function flatten(chunks: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const chunk of chunks) {
    if (is(chunk, SQL)) out.push(...flatten(chunk.queryChunks));
    else out.push(chunk);
  }
  return out;
}

function chunkText(chunk: unknown): string | null {
  return is(chunk, StringChunk) ? chunk.value.join("") : null;
}

function compareValues(a: unknown, b: unknown): number {
  const left = a instanceof Date ? a.getTime() : a;
  const right = b instanceof Date ? b.getTime() : b;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left).localeCompare(String(right));
}

export class MemoryDrizzleDb {
  readonly stats: MemoryDbStats = {
    transactions: 0,
    commits: 0,
    rollbacks: 0,
    forUpdate: [],
    lockedRows: [],
    advisoryLocks: [],
  };

  private readonly tables: PgTable[];
  private data = new Map<PgTable, MemoryRow[]>();
  private readonly serials = new Map<string, number>();
  /** Settles when the last transaction that asked for the key has ended. */
  private readonly advisoryLockQueue = new Map<string, Promise<void>>();
  private readonly keyByColumn = new Map<Column, string>();
  private readonly keyByQualifiedName = new Map<string, string>();
  private readonly uniqueSpecs = new Map<PgTable, UniqueSpec[]>();
  private readonly cascades = new Map<PgTable, CascadeSpec[]>();

  constructor(tables: readonly PgTable[]) {
    this.tables = [...tables];
    for (const table of this.tables) {
      this.data.set(table, []);
      const columns = getTableColumns(table);
      const keyByName = new Map<string, string>();
      for (const [key, column] of Object.entries(columns)) {
        this.keyByColumn.set(column, key);
        this.keyByQualifiedName.set(`${getTableName(table)}.${column.name}`, key);
        keyByName.set(column.name, key);
      }
      const config = getTableConfig(table);
      const specs: UniqueSpec[] = [];
      for (const [key, column] of Object.entries(columns)) {
        if (column.primary) specs.push({ name: `${config.name}_pkey`, keys: [key] });
        if (column.isUnique) specs.push({ name: `${config.name}_${column.name}_unique`, keys: [key] });
      }
      for (const primaryKey of config.primaryKeys) {
        specs.push({
          name: primaryKey.getName(),
          keys: primaryKey.columns.map((column) => this.keyOf(column)),
        });
      }
      for (const index of config.indexes) {
        if (!index.config.unique) continue;
        const keys = index.config.columns.map((c) => {
          const name = (c as { name?: string }).name ?? "";
          const key = keyByName.get(name);
          if (!key) throw new Error(`Unsupported index column in ${index.config.name}`);
          return key;
        });
        specs.push({ name: index.config.name ?? "unique_index", keys, where: index.config.where });
      }
      this.uniqueSpecs.set(table, specs);
    }
    for (const child of this.tables) {
      for (const fk of getTableConfig(child).foreignKeys) {
        if (fk.onDelete !== "cascade") continue;
        const ref = fk.reference();
        const parent = this.tables.find((t) => t === ref.foreignTable);
        if (!parent) continue;
        const list = this.cascades.get(parent) ?? [];
        list.push({
          childTable: child,
          childKeys: ref.columns.map((c) => this.keyOf(c)),
          parentKeys: ref.foreignColumns.map((c) => this.keyOf(c)),
        });
        this.cascades.set(parent, list);
      }
    }
  }

  /** Typed handle for repository constructors. */
  asDb(): PitchTradeDb {
    return this as unknown as PitchTradeDb;
  }

  rows(table: PgTable): MemoryRow[] {
    return this.tableRows(table).map((row) => ({ ...row }));
  }

  seed(table: PgTable, rows: readonly MemoryRow[]): void {
    for (const row of rows) this.insertRow(table, row, { mode: "plain" });
  }

  private tableRows(table: PgTable): MemoryRow[] {
    const rows = this.data.get(table);
    if (!rows) throw new Error(`Table not registered in memory db: ${getTableName(table)}`);
    return rows;
  }

  /**
   * Property key of a column. Index predicates hold the separate column objects
   * Drizzle builds for extra config, so those resolve by table and SQL name.
   */
  private keyOf(column: Column): string {
    const key =
      this.keyByColumn.get(column) ??
      this.keyByQualifiedName.get(`${getTableName(column.table)}.${column.name}`);
    if (!key) throw new Error(`Column not registered in memory db: ${column.name}`);
    return key;
  }

  private columnValue(column: Column, ctx: RowContext): unknown {
    const row =
      ctx.get(column.table) ??
      [...ctx].find(([table]) => getTableName(table) === getTableName(column.table))?.[1];
    if (!row) throw new Error(`Column ${column.name} is not part of this query`);
    return row[this.keyOf(column)];
  }

  private operandValue(operand: unknown, ctx: RowContext): unknown {
    if (is(operand, Param)) return operand.value;
    if (is(operand, Column)) return this.columnValue(operand, ctx);
    if (Array.isArray(operand)) return operand.map((o) => this.operandValue(o, ctx));
    return operand;
  }

  /** Evaluate `column <op> operand` comparisons that `and`, `or` and parentheses join. */
  evaluate(condition: SQL | undefined, ctx: RowContext): boolean {
    if (!condition) return true;
    // Empty chunks surround every parameter.
    const tokens = flatten(condition.queryChunks).filter((token) => chunkText(token)?.trim() !== "");
    let index = 0;
    const word = () => chunkText(tokens[index])?.trim();
    const readOr = (): boolean => {
      let result = readAnd();
      while (word() === "or") {
        index += 1;
        const next = readAnd();
        result = result || next;
      }
      return result;
    };
    const readAnd = (): boolean => {
      let result = readTerm();
      while (word() === "and") {
        index += 1;
        const next = readTerm();
        result = result && next;
      }
      return result;
    };
    const readTerm = (): boolean => {
      const text = word();
      if (text === "(") {
        index += 1;
        const result = readOr();
        if (word() !== ")") throw new Error("Unbalanced parentheses in memory db condition");
        index += 1;
        return result;
      }
      // `inArray(column, [])` renders as the literal `false`.
      if (text === "false" || text === "true") {
        index += 1;
        return text === "true";
      }
      if (text !== undefined) {
        throw new Error(`Unsupported SQL in memory db condition: "${text}"`);
      }
      return readComparison();
    };
    const readComparison = (): boolean => {
      const column = tokens[index];
      if (!is(column, Column)) throw new Error("Unsupported token in memory db condition");
      const left = this.columnValue(column, ctx);
      const opText = chunkText(tokens[index + 1]) ?? "";
      const literal = /^\s*(=|<>|>=|<=|>|<)\s*'([^']*)'\s*$/.exec(opText);
      if (literal) {
        index += 2;
        return this.compare(left, literal[1], literal[2]);
      }
      const op = opText.trim();
      if (op === "is null" || op === "is not null") {
        index += 2;
        const isNull = left === null || left === undefined;
        return op === "is null" ? isNull : !isNull;
      }
      const right = this.operandValue(tokens[index + 2], ctx);
      if (op === "between") {
        const last = this.operandValue(tokens[index + 4], ctx);
        index += 5;
        return this.compare(left, ">=", right) && this.compare(left, "<=", last);
      }
      index += 3;
      if (op === "in") {
        return Array.isArray(right) && right.some((v) => compareValues(left, v) === 0);
      }
      return this.compare(left, op, right);
    };
    const result = readOr();
    if (index < tokens.length) throw new Error("Unsupported SQL in memory db condition");
    return result;
  }

  private compare(left: unknown, op: string, right: unknown): boolean {
    if (left === null || left === undefined || right === null || right === undefined) {
      return false;
    }
    const diff = compareValues(left, right);
    switch (op) {
      case "=":
        return diff === 0;
      case "<>":
        return diff !== 0;
      case ">=":
        return diff >= 0;
      case "<=":
        return diff <= 0;
      case ">":
        return diff > 0;
      case "<":
        return diff < 0;
      default:
        throw new Error(`Unsupported operator in memory db condition: ${op}`);
    }
  }

  /**
   * Value of a `set` entry: a plain value, `sql\`${column} +/- ${n}\``, or, in
   * `onConflictDoUpdate`, `sql\`excluded.${sql.identifier(name)}\`` (`excluded` is the
   * row that could not be inserted).
   */
  private resolveSetValue(
    value: unknown,
    table: PgTable,
    row: MemoryRow,
    excluded?: MemoryRow
  ): unknown {
    if (!is(value, SQL)) return value;
    const tokens = flatten(value.queryChunks).filter(
      (t) => chunkText(t) === null || (chunkText(t) ?? "").trim() !== ""
    );
    if (excluded && chunkText(tokens[0]) === "excluded." && is(tokens[1], Name)) {
      const key = this.keyByQualifiedName.get(`${getTableName(table)}.${tokens[1].value}`);
      if (!key) throw new Error(`Unknown excluded column in memory db: ${tokens[1].value}`);
      return excluded[key];
    }
    const [column, opChunk, amount] = tokens;
    const op = chunkText(opChunk)?.trim();
    if (!is(column, Column) || (op !== "+" && op !== "-") || typeof amount !== "number") {
      throw new Error("Unsupported SQL expression in memory db update");
    }
    const ctx: RowContext = new Map([[table, row]]);
    const current = Number(this.columnValue(column, ctx));
    return op === "+" ? current + amount : current - amount;
  }

  private applyDefaults(table: PgTable, input: MemoryRow): MemoryRow {
    const row: MemoryRow = {};
    const tableName = getTableName(table);
    for (const [key, column] of Object.entries(getTableColumns(table))) {
      if (input[key] !== undefined) {
        row[key] = input[key];
        continue;
      }
      if (column.columnType === "PgSerial") {
        const next = (this.serials.get(tableName) ?? 0) + 1;
        this.serials.set(tableName, next);
        row[key] = next;
      } else if (column.defaultFn) {
        row[key] = column.defaultFn();
      } else if (column.default !== undefined) {
        if (is(column.default, SQL)) {
          const text = flatten(column.default.queryChunks)
            .map((t) => chunkText(t) ?? "")
            .join("");
          if (text.includes("now()")) row[key] = new Date();
          else if (text.includes("'[]'::jsonb")) row[key] = [];
          else throw new Error(`Unsupported SQL default for ${tableName}.${key}`);
        } else {
          row[key] = structuredClone(column.default);
        }
      } else {
        row[key] = null;
      }
    }
    return row;
  }

  private findConflict(
    table: PgTable,
    row: MemoryRow,
    specs: readonly UniqueSpec[],
    ignore?: MemoryRow
  ): { spec: UniqueSpec; existing: MemoryRow } | null {
    for (const spec of specs) {
      if (spec.keys.some((k) => row[k] === null || row[k] === undefined)) continue;
      if (spec.where && !this.evaluate(spec.where, new Map([[table, row]]))) continue;
      const existing = this.tableRows(table).find(
        (other) =>
          other !== ignore &&
          spec.keys.every((k) => compareValues(other[k], row[k]) === 0) &&
          (!spec.where || this.evaluate(spec.where, new Map([[table, other]])))
      );
      if (existing) return { spec, existing };
    }
    return null;
  }

  private insertRow(
    table: PgTable,
    input: MemoryRow,
    conflict:
      | { mode: "plain" }
      | { mode: "nothing"; targetKeys?: string[] }
      | { mode: "update"; targetKeys: string[]; set: MemoryRow; setWhere?: SQL }
  ): MemoryRow | null {
    const row = this.applyDefaults(table, input);
    const allSpecs = this.uniqueSpecs.get(table) ?? [];
    const found = this.findConflict(table, row, allSpecs);
    if (found) {
      const targetKeys = conflict.mode === "plain" ? undefined : conflict.targetKeys;
      const matchesTarget =
        conflict.mode !== "plain" &&
        (!targetKeys ||
          (targetKeys.length === found.spec.keys.length &&
            targetKeys.every((k) => found.spec.keys.includes(k))));
      if (!matchesTarget) throw new UniqueViolationError(found.spec.name);
      if (conflict.mode === "nothing") return null;
      if (conflict.mode === "update") {
        if (!this.evaluate(conflict.setWhere, new Map([[table, found.existing]]))) return null;
        for (const [key, value] of Object.entries(conflict.set)) {
          found.existing[key] = this.resolveSetValue(value, table, found.existing, row);
        }
        return found.existing;
      }
    }
    this.tableRows(table).push(row);
    return row;
  }

  private deleteRows(table: PgTable, predicate: (row: MemoryRow) => boolean): MemoryRow[] {
    const rows = this.tableRows(table);
    const removed = rows.filter(predicate);
    this.data.set(
      table,
      rows.filter((row) => !removed.includes(row))
    );
    for (const cascade of this.cascades.get(table) ?? []) {
      this.deleteRows(cascade.childTable, (child) =>
        removed.some((parent) =>
          cascade.childKeys.every(
            (k, i) => compareValues(child[k], parent[cascade.parentKeys[i]]) === 0
          )
        )
      );
    }
    return removed;
  }

  /** Value of the selected expression `jsonb_path_query_array(column, '$[*].id')`. */
  private selectItemIds(expression: unknown, ctx: RowContext): unknown[] {
    const tokens = is(expression, SQL) ? flatten(expression.queryChunks) : [];
    const column = tokens.find((token): token is Column => is(token, Column));
    const text = tokens.map((token) => chunkText(token) ?? "").join("");
    if (!column || text !== "jsonb_path_query_array(, '$[*].id')") {
      throw new Error("Only columns and the ids of jsonb items can be selected");
    }
    const items = this.columnValue(column, ctx);
    return Array.isArray(items) ? items.map(({ id }: { id: unknown }) => id) : [];
  }

  select(fields?: Record<string, unknown>) {
    return {
      from: (from: PgTable) => {
        const joins: Array<{ table: PgTable; on: SQL | undefined }> = [];
        let where: SQL | undefined;
        let order: Array<{ column: Column; desc: boolean }> = [];
        let limit: number | undefined;
        let lockForUpdate = false;
        const run = (): unknown[] => {
          let contexts: RowContext[] = this.tableRows(from).map(
            (row) => new Map<Table, MemoryRow>([[from, row]])
          );
          for (const join of joins) {
            contexts = contexts.flatMap((ctx) =>
              this.tableRows(join.table)
                .map((row) => new Map(ctx).set(join.table, row))
                .filter((next) => this.evaluate(join.on, next))
            );
          }
          contexts = contexts.filter((ctx) => this.evaluate(where, ctx));
          if (order.length > 0) {
            contexts.sort((a, b) => {
              for (const o of order) {
                const diff = compareValues(
                  this.columnValue(o.column, a),
                  this.columnValue(o.column, b)
                );
                if (diff !== 0) return o.desc ? -diff : diff;
              }
              return 0;
            });
          }
          if (limit !== undefined) contexts = contexts.slice(0, limit);
          return contexts.map((ctx) => {
            if (fields) {
              const out: MemoryRow = {};
              for (const [key, column] of Object.entries(fields)) {
                out[key] = is(column, Column)
                  ? this.columnValue(column, ctx)
                  : this.selectItemIds(column, ctx);
              }
              return out;
            }
            if (joins.length === 0) return { ...ctx.get(from) };
            const out: MemoryRow = {};
            for (const [table, row] of ctx) out[getTableName(table)] = { ...row };
            return out;
          });
        };
        const builder = {
          innerJoin: (table: PgTable, on: SQL | undefined) => {
            joins.push({ table, on });
            return builder;
          },
          where: (condition: SQL | undefined) => {
            where = condition;
            return builder;
          },
          orderBy: (...columns: unknown[]) => {
            order = columns.map((c) => {
              if (is(c, Column)) return { column: c, desc: false };
              if (is(c, SQL)) {
                const tokens = flatten(c.queryChunks);
                const column = tokens.find((t): t is Column => is(t, Column));
                const text = tokens.map((t) => chunkText(t) ?? "").join("");
                if (column) return { column, desc: text.includes("desc") };
              }
              throw new Error("Unsupported orderBy expression in memory db");
            });
            return builder;
          },
          limit: (n: number) => {
            limit = n;
            return builder;
          },
          for: (mode: string) => {
            if (mode === "update") {
              this.stats.forUpdate.push(getTableName(from));
              lockForUpdate = true;
            }
            return builder;
          },
          then: (resolve: (rows: unknown[]) => unknown, reject: (err: unknown) => unknown) => {
            try {
              const rows = run();
              if (lockForUpdate) {
                this.stats.lockedRows.push({
                  table: getTableName(from),
                  ids: rows.map((row) => (row as MemoryRow).id),
                });
              }
              return Promise.resolve(rows).then(resolve, reject);
            } catch (err) {
              return Promise.reject(err).then(resolve, reject);
            }
          },
        };
        return builder;
      },
    };
  }

  insert(table: PgTable) {
    return {
      values: (values: MemoryRow | MemoryRow[]) => {
        const list = Array.isArray(values) ? values : [values];
        const keysOf = (target: Column | Column[] | undefined): string[] | undefined =>
          target === undefined
            ? undefined
            : (Array.isArray(target) ? target : [target]).map((c) => this.keyOf(c));
        const execute = (
          conflict:
            | { mode: "plain" }
            | { mode: "nothing"; targetKeys?: string[] }
            | { mode: "update"; targetKeys: string[]; set: MemoryRow; setWhere?: SQL }
        ): MemoryRow[] =>
          list
            .map((value) => this.insertRow(table, value, conflict))
            .filter((row): row is MemoryRow => row !== null)
            .map((row) => ({ ...row }));
        const thenable = (conflict: Parameters<typeof execute>[0]) => ({
          returning: async () => execute(conflict),
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            try {
              return Promise.resolve(execute(conflict)).then(() => resolve(undefined), reject);
            } catch (err) {
              return Promise.reject(err).then(resolve, reject);
            }
          },
        });
        return {
          ...thenable({ mode: "plain" }),
          onConflictDoNothing: (config?: { target?: Column | Column[] }) =>
            thenable({ mode: "nothing", targetKeys: keysOf(config?.target) }),
          onConflictDoUpdate: (config: {
            target: Column | Column[];
            set: MemoryRow;
            setWhere?: SQL;
          }) =>
            thenable({
              mode: "update",
              targetKeys: keysOf(config.target) ?? [],
              set: config.set,
              setWhere: config.setWhere,
            }),
        };
      },
    };
  }

  update(table: PgTable) {
    return {
      set: (values: MemoryRow) => ({
        where: (condition: SQL | undefined) => {
          const execute = (): MemoryRow[] => {
            const matched = this.tableRows(table).filter((row) =>
              this.evaluate(condition, new Map([[table, row]]))
            );
            for (const row of matched) {
              const next: MemoryRow = { ...row };
              for (const [key, value] of Object.entries(values)) {
                next[key] = this.resolveSetValue(value, table, row);
              }
              const clash = this.findConflict(table, next, this.uniqueSpecs.get(table) ?? [], row);
              if (clash) throw new UniqueViolationError(clash.spec.name);
              Object.assign(row, next);
            }
            return matched.map((row) => ({ ...row }));
          };
          return {
            returning: async () => execute(),
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
              try {
                return Promise.resolve(execute()).then(() => resolve(undefined), reject);
              } catch (err) {
                return Promise.reject(err).then(resolve, reject);
              }
            },
          };
        },
      }),
    };
  }

  delete(table: PgTable) {
    return {
      where: (condition: SQL | undefined) => {
        const execute = (): MemoryRow[] =>
          this.deleteRows(table, (row) => this.evaluate(condition, new Map([[table, row]]))).map(
            (row) => ({ ...row })
          );
        return {
          returning: async () => execute(),
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
            try {
              return Promise.resolve(execute()).then(() => resolve(undefined), reject);
            } catch (err) {
              return Promise.reject(err).then(resolve, reject);
            }
          },
        };
      },
    };
  }

  async transaction<T>(fn: (tx: MemoryDrizzleDb) => Promise<T>): Promise<T> {
    this.stats.transactions += 1;
    const snapshot = new Map<PgTable, MemoryRow[]>();
    for (const [table, rows] of this.data) {
      snapshot.set(table, rows.map((row) => structuredClone(row)));
    }
    const serials = new Map(this.serials);
    const ended = Promise.withResolvers<void>();
    const tx = Object.assign(Object.create(this) as MemoryDrizzleDb, {
      execute: async (query: SQL) => {
        const tokens = flatten(query.queryChunks);
        const text = tokens.map((token) => chunkText(token) ?? "").join("");
        const keys = tokens.filter((token) => typeof token === "string");
        if (!text.includes("pg_advisory_xact_lock(") || keys.length !== 1) {
          throw new Error(`Unsupported raw SQL in memory db: "${text}"`);
        }
        const [key] = keys;
        const previous = this.advisoryLockQueue.get(key);
        this.advisoryLockQueue.set(key, ended.promise);
        this.stats.advisoryLocks.push(key);
        await previous;
      },
    });
    try {
      const result = await fn(tx);
      this.stats.commits += 1;
      return result;
    } catch (err) {
      this.data = snapshot;
      this.serials.clear();
      for (const [k, v] of serials) this.serials.set(k, v);
      this.stats.rollbacks += 1;
      throw err;
    } finally {
      ended.resolve();
    }
  }
}
