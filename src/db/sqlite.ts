import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { DbAdapter, DbResult, DbStatement } from "./types.ts";

function bindValue(value: unknown): SQLInputValue {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new TypeError(`Unsupported SQLite bind value: ${typeof value}`);
}

function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  return { ...row };
}

class SqliteStatement implements DbStatement {
  readonly adapter: SqliteAdapter;
  readonly query: string;
  readonly params: readonly unknown[];

  constructor(adapter: SqliteAdapter, query: string, params: readonly unknown[] = []) {
    this.adapter = adapter;
    this.query = query;
    this.params = params;
  }

  bind(...values: unknown[]): DbStatement {
    return new SqliteStatement(this.adapter, this.query, values);
  }

  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  async first<T = unknown>(colName?: string): Promise<T | null> {
    const row = this.adapter.queryOne(this.query, this.params);
    if (row === null) return null;
    if (colName !== undefined) return (row[colName] ?? null) as T | null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<DbResult<T>> {
    const rows = this.adapter.queryAll(this.query, this.params) as T[];
    return {
      success: true,
      results: rows,
      meta: {
        changes: 0,
        rows_written: 0,
        rows_read: rows.length,
        last_row_id: 0,
      },
    };
  }

  async run<T = Record<string, unknown>>(): Promise<DbResult<T>> {
    return this.adapter.runStatement(this.query, this.params) as DbResult<T>;
  }
}

/**
 * `node:sqlite` adapter for the Docker / local target. Sets WAL mode,
 * busy_timeout = 5000 and foreign keys, and runs `batch()` in one transaction.
 * `meta.rows_written` is the number of changed rows; unlike D1 it leaves out
 * index entries.
 */
export class SqliteAdapter implements DbAdapter {
  readonly target = "node" as const;
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA foreign_keys = ON");
  }

  prepare(query: string): DbStatement {
    return new SqliteStatement(this, query);
  }

  async batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]> {
    const prepared = statements.map((statement) => {
      if (!(statement instanceof SqliteStatement) || statement.adapter !== this) {
        throw new TypeError("batch() statements must come from the same adapter");
      }
      return statement;
    });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const results: DbResult<unknown>[] = [];
      for (const statement of prepared) {
        results.push(this.execute(statement));
      }
      this.db.exec("COMMIT");
      return results as DbResult<T>[];
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  /** @internal */
  queryOne(query: string, params: readonly unknown[]): Record<string, unknown> | null {
    const row = this.db
      .prepare(query)
      .get(...params.map(bindValue)) as Record<string, unknown> | undefined;
    return row === undefined ? null : plainRow(row);
  }

  /** @internal */
  queryAll(query: string, params: readonly unknown[]): Record<string, unknown>[] {
    const rows = this.db
      .prepare(query)
      .all(...params.map(bindValue)) as Record<string, unknown>[];
    return rows.map(plainRow);
  }

  /**
   * @internal
   * SQLite reports only the rows a statement changed, not index entries, so
   * `rows_written` here equals `changes` and is lower than D1's figure for
   * the same statement whenever an index is touched. Use D1 to measure the
   * write budget.
   */
  runStatement(query: string, params: readonly unknown[]): DbResult<unknown> {
    const info = this.db.prepare(query).run(...params.map(bindValue));
    const changes = Number(info.changes);
    return {
      success: true,
      results: [],
      meta: {
        changes,
        rows_written: changes,
        rows_read: 0,
        last_row_id: Number(info.lastInsertRowid),
      },
    };
  }

  private execute(statement: SqliteStatement): DbResult<unknown> {
    const sql = statement.query.trimStart().toUpperCase();
    if (sql.startsWith("SELECT") || sql.startsWith("WITH") || sql.startsWith("PRAGMA")) {
      const rows = this.queryAll(statement.query, statement.params);
      return {
        success: true,
        results: rows,
        meta: {
          changes: 0,
          rows_written: 0,
          rows_read: rows.length,
          last_row_id: 0,
        },
      };
    }
    return this.runStatement(statement.query, statement.params);
  }
}

export function createSqliteAdapter(filename: string): SqliteAdapter {
  return new SqliteAdapter(filename);
}
