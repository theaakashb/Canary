/** The small part of the D1 interface Canary uses. D1 satisfies it directly. */
export interface DbResultMeta {
  changes: number;
  rows_written: number;
  rows_read: number;
  last_row_id: number;
  [key: string]: unknown;
}

export interface DbResult<T = unknown> {
  success: true;
  results: T[];
  meta: DbResultMeta;
}

export interface DbStatement {
  bind(...values: unknown[]): DbStatement;
  first<T = unknown>(colName: string): Promise<T | null>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<DbResult<T>>;
  run<T = Record<string, unknown>>(): Promise<DbResult<T>>;
}

export interface DbAdapter {
  prepare(query: string): DbStatement;
  batch<T = unknown>(statements: DbStatement[]): Promise<DbResult<T>[]>;
  /** Set by the Node SQLite adapter; D1 leaves it unset. */
  readonly target?: "node" | "cloudflare";
}
