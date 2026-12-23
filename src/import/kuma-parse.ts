// Readers for Uptime Kuma databases (v1 and v2 SQLite) and the v1 JSON backup.
// Everything here treats the input as untrusted data: only the tables and
// columns needed are read, and malformed files produce a KumaImportError.
//
// Column sets were checked against Uptime Kuma's own source on 2026-12-23:
// v1.23.16 (db/kuma.db plus db/patch-*.sql, applied by server/database.js) and
// v2.2.0 (db/kuma.db, db/old_migrations/*.sql and db/knex_migrations/*.js).

import {
  KumaImportError,
  MAX_DATABASE_BYTES,
  MAX_JSON_BYTES,
  type KumaImportOptions,
  type KumaSourceFormat,
  type SqlJsDatabase,
  type SqlJsStatic,
} from "./kuma-types.ts";

export interface RawMonitor {
  id: string;
  name: string;
  active: boolean;
  interval: number;
  url: string | null;
  type: string;
  maxRetries: number;
  ignoreTls: boolean;
  maxRedirects: number;
  acceptedStatusCodes: string[];
  acceptedStatusCodesRaw: string;
  timeout: number;
  retryInterval: number;
  pushToken: string | null;
  method: string;
  body: string | null;
  headers: string | null;
  basicAuthUser: string | null;
  basicAuthPass: string | null;
  groupNames: string[];
  notificationIds: string[];
}

export interface RawNotification {
  id: string;
  name: string;
  active: boolean;
  config: Record<string, unknown>;
}

export interface RawSnapshot {
  sourceFormat: KumaSourceFormat;
  monitors: RawMonitor[];
  notifications: Map<string, RawNotification>;
  groupNames: string[];
}

const SQLITE_HEADER = [
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
];

const REQUIRED_TABLES = ["monitor", "notification", "monitor_notification", "monitor_group", "group"] as const;

const REQUIRED_COLUMNS: Record<(typeof REQUIRED_TABLES)[number], readonly string[]> = {
  monitor: [
    "id",
    "name",
    "active",
    "interval",
    "url",
    "type",
    "maxretries",
    "ignore_tls",
    "maxredirects",
    "accepted_statuscodes_json",
    "timeout",
    "retry_interval",
    "push_token",
    "method",
    "body",
    "headers",
    "basic_auth_user",
    "basic_auth_pass",
  ],
  notification: ["id", "name", "config", "active"],
  monitor_notification: ["monitor_id", "notification_id"],
  monitor_group: ["monitor_id", "group_id"],
  group: ["id", "name"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
}

function describeValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (value instanceof Uint8Array) return "blob";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function typeError(context: string, column: string, expected: string, value: unknown): KumaImportError {
  return new KumaImportError(
    "unexpected_type",
    `${context}: "${column}" has an unexpected type (${describeValue(value)}); expected ${expected}.`,
  );
}

function valueError(context: string, column: string, message: string): KumaImportError {
  return new KumaImportError("invalid_value", `${context}: "${column}" ${message}.`);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function bytesToMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function toBytes(input: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

function checkSize(bytes: Uint8Array, limit: number, label: string): void {
  if (bytes.byteLength > limit) {
    throw new KumaImportError(
      "file_too_large",
      `${label} is ${bytesToMiB(bytes.byteLength)}; the import limit is ${bytesToMiB(limit)}.`,
    );
  }
}

function readTextOrNull(value: unknown, context: string, column: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw typeError(context, column, "text or null", value);
  return value;
}

function readRequiredText(value: unknown, context: string, column: string): string {
  if (typeof value !== "string") throw typeError(context, column, "text", value);
  return value;
}

function readOptionalText(value: unknown, context: string, column: string, fallback: string): string {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") throw typeError(context, column, "text or null", value);
  return value;
}

function readNumber(value: unknown, context: string, column: string, fallback?: number): number {
  if (value === null || value === undefined) {
    if (fallback !== undefined) return fallback;
    throw typeError(context, column, "a number", value);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw typeError(context, column, "a finite number", value);
  }
  return value;
}

function readInteger(value: unknown, context: string, column: string, fallback?: number): number {
  const number = readNumber(value, context, column, fallback);
  if (!Number.isInteger(number)) throw valueError(context, column, "must be an integer");
  return number;
}

function readBoolean(value: unknown, context: string, column: string, fallback: boolean): boolean {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
  throw typeError(context, column, "a boolean or number", value);
}

function readId(value: unknown, context: string, column: string): string {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.length > 0) return value;
  throw typeError(context, column, "a number or text id", value);
}

function parseStatusCodesText(text: string, context: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KumaImportError("invalid_json", `${context}: accepted status codes are not valid JSON.`);
  }
  return validateStatusCodes(parsed, context);
}

function validateStatusCodes(value: unknown, context: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new KumaImportError(
      "invalid_value",
      `${context}: accepted status codes must be a non-empty array of strings such as "200-299".`,
    );
  }
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      throw new KumaImportError(
        "unexpected_type",
        `${context}: accepted status code entry has an unexpected type (${describeValue(entry)}); expected text.`,
      );
    }
    const trimmed = entry.trim();
    const single = /^(\d{3})$/.exec(trimmed);
    const range = /^(\d{3})-(\d{3})$/.exec(trimmed);
    if (single === null && range === null) {
      throw new KumaImportError(
        "invalid_value",
        `${context}: accepted status code "${trimmed}" is not a three-digit code or range.`,
      );
    }
    if (single !== null) {
      const code = Number(single[1]);
      if (code < 100 || code > 599) throw valueError(context, "accepted_statuscodes_json", `contains out-of-range code ${code}`);
    } else if (range !== null) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start < 100 || end > 599 || start > end) {
        throw valueError(context, "accepted_statuscodes_json", `contains invalid range ${trimmed}`);
      }
    }
    result.push(trimmed);
  }
  return result;
}

function readHeaders(value: unknown, context: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    try {
      JSON.parse(trimmed);
    } catch {
      throw new KumaImportError("invalid_json", `${context}: "headers" is not valid JSON.`);
    }
    return trimmed;
  }
  if (isRecord(value) || Array.isArray(value)) return JSON.stringify(value);
  throw typeError(context, "headers", "JSON text or null", value);
}

function readNotificationConfig(value: unknown, context: string): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (isRecord(value)) return value;
  if (typeof value !== "string") throw typeError(context, "config", "JSON text", value);
  if (value.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new KumaImportError("invalid_json", `${context}: notification config is not valid JSON.`);
  }
  if (!isRecord(parsed)) {
    throw new KumaImportError("invalid_value", `${context}: notification config must be a JSON object.`);
  }
  return parsed;
}

function queryRows(db: SqlJsDatabase, sql: string): Record<string, unknown>[] {
  let statement;
  try {
    statement = db.prepare(sql);
  } catch (error) {
    throw new KumaImportError("invalid_database", `Could not read the database: ${messageOf(error)}`);
  }
  const rows: Record<string, unknown>[] = [];
  try {
    while (statement.step()) rows.push(statement.getAsObject());
  } catch (error) {
    throw new KumaImportError("invalid_database", `Could not read the database: ${messageOf(error)}`);
  } finally {
    statement.free();
  }
  return rows;
}

function tableNames(db: SqlJsDatabase): string[] {
  const rows = queryRows(db, "SELECT name FROM sqlite_master WHERE type = 'table'");
  const names: string[] = [];
  for (const row of rows) {
    if (typeof row.name === "string") names.push(row.name);
  }
  return names;
}

function tableColumns(db: SqlJsDatabase, table: string): string[] {
  const rows = queryRows(db, `PRAGMA table_info("${table}")`);
  const columns: string[] = [];
  for (const row of rows) {
    if (typeof row.name === "string") columns.push(row.name);
  }
  return columns;
}

function validateSchema(db: SqlJsDatabase): { format: KumaSourceFormat; tables: Set<string> } {
  const tables = new Set(tableNames(db));
  const missingTables = REQUIRED_TABLES.filter((table) => !tables.has(table));
  if (missingTables.length > 0) {
    throw new KumaImportError(
      "missing_table",
      `This database is missing required Uptime Kuma table(s): ${missingTables.join(", ")}.`,
    );
  }
  for (const table of REQUIRED_TABLES) {
    const columns = new Set(tableColumns(db, table));
    const missing = REQUIRED_COLUMNS[table].filter((column) => !columns.has(column));
    if (missing.length > 0) {
      throw new KumaImportError(
        "missing_column",
        `Table "${table}" is missing required Uptime Kuma column(s): ${missing.join(", ")}.`,
      );
    }
  }
  // Knex's migration table is present in Uptime Kuma 2 and absent in v1.
  const format: KumaSourceFormat = tables.has("knex_migrations") ? "kuma-db-v2" : "kuma-db-v1";
  return { format, tables };
}

function parseDbMonitorRow(
  row: Record<string, unknown>,
  index: number,
  groupsByMonitor: Map<string, string[]>,
  notificationsByMonitor: Map<string, string[]>,
): RawMonitor {
  const rawId = row.id;
  let context = `monitor row ${index + 1}`;
  if (rawId !== null && rawId !== undefined) {
    if (typeof rawId !== "number" && typeof rawId !== "string") {
      throw typeError(context, "id", "a number or text id", rawId);
    }
    context = `monitor id ${String(rawId)}`;
  }
  const id = readId(rawId, context, "id");
  const name = readTextOrNull(row.name, context, "name") ?? "";
  const active = readBoolean(row.active, context, "active", true);
  const interval = readInteger(row.interval, context, "interval");
  if (interval <= 0) throw valueError(context, "interval", "must be positive");
  const url = readTextOrNull(row.url, context, "url");
  const type = readOptionalText(row.type, context, "type", "");
  const maxRetries = readInteger(row.maxretries, context, "maxretries", 0);
  if (maxRetries < 0) throw valueError(context, "maxretries", "must not be negative");
  const ignoreTls = readBoolean(row.ignore_tls, context, "ignore_tls", false);
  const maxRedirects = readInteger(row.maxredirects, context, "maxredirects", 10);
  const acceptedRaw = readTextOrNull(row.accepted_statuscodes_json, context, "accepted_statuscodes_json");
  const acceptedText = acceptedRaw === null || acceptedRaw.trim().length === 0 ? '["200-299"]' : acceptedRaw;
  const acceptedStatusCodes = parseStatusCodesText(acceptedText, context);
  const timeout = readNumber(row.timeout, context, "timeout", 0);
  if (timeout < 0) throw valueError(context, "timeout", "must not be negative");
  const retryInterval = readInteger(row.retry_interval, context, "retry_interval", 0);
  if (retryInterval < 0) throw valueError(context, "retry_interval", "must not be negative");
  const pushToken = readTextOrNull(row.push_token, context, "push_token");
  const method = readOptionalText(row.method, context, "method", "GET");
  const body = readTextOrNull(row.body, context, "body");
  const headers = readHeaders(row.headers, context);
  const basicAuthUser = readTextOrNull(row.basic_auth_user, context, "basic_auth_user");
  const basicAuthPass = readTextOrNull(row.basic_auth_pass, context, "basic_auth_pass");

  return {
    id,
    name,
    active,
    interval,
    url,
    type,
    maxRetries,
    ignoreTls,
    maxRedirects,
    acceptedStatusCodes,
    acceptedStatusCodesRaw: acceptedText,
    timeout,
    retryInterval,
    pushToken,
    method,
    body,
    headers,
    basicAuthUser,
    basicAuthPass,
    groupNames: groupsByMonitor.get(id) ?? [],
    notificationIds: notificationsByMonitor.get(id) ?? [],
  };
}

function parseDbNotifications(rows: Record<string, unknown>[]): Map<string, RawNotification> {
  const notifications = new Map<string, RawNotification>();
  rows.forEach((row, index) => {
    let context = `notification row ${index + 1}`;
    if (typeof row.id === "number" || typeof row.id === "string") context = `notification id ${String(row.id)}`;
    const id = readId(row.id, context, "id");
    const name = readTextOrNull(row.name, context, "name") ?? "";
    const active = readBoolean(row.active, context, "active", true);
    const config = readNotificationConfig(row.config, context);
    notifications.set(id, { id, name, active, config });
  });
  return notifications;
}

function parseDbLinks(
  rows: Record<string, unknown>[],
  otherColumn: string,
  context: string,
): Map<string, string[]> {
  const links = new Map<string, string[]>();
  rows.forEach((row, index) => {
    const rowContext = `${context} row ${index + 1}`;
    const monitorId = readId(row.monitor_id, rowContext, "monitor_id");
    const otherId = readId(row[otherColumn], rowContext, otherColumn);
    const list = links.get(monitorId);
    if (list === undefined) links.set(monitorId, [otherId]);
    else list.push(otherId);
  });
  return links;
}

function parseDbGroups(rows: Record<string, unknown>[]): Map<string, string> {
  const groups = new Map<string, string>();
  rows.forEach((row, index) => {
    let context = `group row ${index + 1}`;
    if (typeof row.id === "number" || typeof row.id === "string") context = `group id ${String(row.id)}`;
    const id = readId(row.id, context, "id");
    const name = readRequiredText(row.name, context, "name").trim();
    groups.set(id, name);
  });
  return groups;
}

async function loadSqlJs(options: KumaImportOptions): Promise<SqlJsStatic> {
  if (options.loadSqlJs !== undefined) return options.loadSqlJs();
  const imported = (await import("sql.js")) as unknown as
    | { default?: (config?: unknown) => Promise<SqlJsStatic> }
    | ((config?: unknown) => Promise<SqlJsStatic>);
  const init = typeof imported === "function" ? imported : imported.default;
  if (typeof init !== "function") {
    throw new KumaImportError("invalid_database", "Could not load sql.js.");
  }
  return init(options.sqlJsConfig);
}

function readDatabaseBytes(input: Uint8Array | ArrayBuffer | ArrayBufferView, options: KumaImportOptions): Uint8Array {
  const bytes = toBytes(input);
  checkSize(bytes, options.maxDatabaseBytes ?? MAX_DATABASE_BYTES, "Database file");
  if (bytes.byteLength < 100) {
    throw new KumaImportError("invalid_file", "File is too short to be a SQLite database.");
  }
  for (let i = 0; i < SQLITE_HEADER.length; i++) {
    if (bytes[i] !== SQLITE_HEADER[i]) {
      throw new KumaImportError(
        "invalid_file",
        "File is not a SQLite database (missing the SQLite header). Choose an Uptime Kuma kuma.db or a v1 JSON backup.",
      );
    }
  }
  return bytes;
}

export async function readDatabase(
  input: Uint8Array | ArrayBuffer | ArrayBufferView,
  options: KumaImportOptions,
): Promise<RawSnapshot> {
  const bytes = readDatabaseBytes(input, options);
  const SQL = await loadSqlJs(options);
  let db: SqlJsDatabase;
  try {
    db = new SQL.Database(bytes);
  } catch (error) {
    throw new KumaImportError("invalid_database", `Could not open the SQLite database: ${messageOf(error)}`);
  }
  try {
    let format: KumaSourceFormat;
    try {
      format = validateSchema(db).format;
    } catch (error) {
      if (error instanceof KumaImportError) throw error;
      throw new KumaImportError("invalid_database", `Could not read the database schema: ${messageOf(error)}`);
    }

    const groupRows = queryRows(db, 'SELECT id, name FROM "group" ORDER BY id ASC');
    const groups = parseDbGroups(groupRows);
    const groupNames = [...groups.values()].filter((name) => name.length > 0);

    const monitorGroupLinks = parseDbLinks(
      queryRows(db, "SELECT monitor_id, group_id FROM monitor_group ORDER BY group_id ASC"),
      "group_id",
      "monitor_group",
    );
    const groupsByMonitor = new Map<string, string[]>();
    for (const [monitorId, groupIds] of monitorGroupLinks) {
      const names = groupIds.map((groupId) => groups.get(groupId)).filter((name): name is string => name !== undefined && name.length > 0);
      if (names.length > 0) groupsByMonitor.set(monitorId, [...new Set(names)]);
    }

    const notificationRows = queryRows(db, "SELECT id, name, config, active FROM notification ORDER BY id ASC");
    const notifications = parseDbNotifications(notificationRows);

    const monitorNotificationLinks = parseDbLinks(
      queryRows(db, "SELECT monitor_id, notification_id FROM monitor_notification ORDER BY notification_id ASC"),
      "notification_id",
      "monitor_notification",
    );

    const monitorRows = queryRows(
      db,
      `SELECT id, name, active, interval, url, type, maxretries, ignore_tls, maxredirects,
              accepted_statuscodes_json, timeout, retry_interval, push_token, method, body,
              headers, basic_auth_user, basic_auth_pass
       FROM monitor ORDER BY id ASC`,
    );
    const monitors = monitorRows.map((row, index) =>
      parseDbMonitorRow(row, index, groupsByMonitor, monitorNotificationLinks),
    );

    return { sourceFormat: format, monitors, notifications, groupNames };
  } finally {
    try {
      db.close();
    } catch {
      // Closing an already-closed or partially opened database is harmless.
    }
  }
}

function backupMonitor(row: unknown, index: number): RawMonitor {
  if (!isRecord(row)) {
    throw new KumaImportError(
      "unexpected_type",
      `monitorList[${index}] has an unexpected type (${describeValue(row)}); expected an object.`,
    );
  }
  let context = `monitorList[${index}]`;
  if (typeof row.id === "number" || typeof row.id === "string") context = `monitor id ${String(row.id)}`;
  const id = readId(row.id, context, "id");
  const name = readTextOrNull(row.name, context, "name") ?? "";
  const active = readBoolean(row.active, context, "active", true);
  const interval = readInteger(row.interval, context, "interval");
  if (interval <= 0) throw valueError(context, "interval", "must be positive");
  const url = readTextOrNull(row.url, context, "url");
  const type = readOptionalText(row.type, context, "type", "");
  const maxRetries = readInteger(row.maxretries ?? row.maxRetries, context, "maxretries", 0);
  if (maxRetries < 0) throw valueError(context, "maxretries", "must not be negative");
  const ignoreTls = readBoolean(row.ignoreTls ?? row.ignore_tls, context, "ignoreTls", false);
  const maxRedirects = readInteger(row.maxredirects, context, "maxredirects", 10);
  let acceptedStatusCodes: string[];
  let acceptedStatusCodesRaw: string;
  const acceptedValue = row.accepted_statuscodes ?? row.accepted_statuscodes_json;
  if (typeof acceptedValue === "string") {
    acceptedStatusCodesRaw = acceptedValue.trim().length === 0 ? '["200-299"]' : acceptedValue;
    acceptedStatusCodes = parseStatusCodesText(acceptedStatusCodesRaw, context);
  } else if (acceptedValue === undefined || acceptedValue === null) {
    acceptedStatusCodes = ["200-299"];
    acceptedStatusCodesRaw = '["200-299"]';
  } else {
    acceptedStatusCodes = validateStatusCodes(acceptedValue, context);
    acceptedStatusCodesRaw = JSON.stringify(acceptedStatusCodes);
  }
  const timeout = readNumber(row.timeout, context, "timeout", 0);
  if (timeout < 0) throw valueError(context, "timeout", "must not be negative");
  const retryInterval = readInteger(row.retryInterval ?? row.retry_interval, context, "retryInterval", 0);
  if (retryInterval < 0) throw valueError(context, "retryInterval", "must not be negative");
  const pushToken = readTextOrNull(row.pushToken ?? row.push_token, context, "pushToken");
  const method = readOptionalText(row.method, context, "method", "GET");
  const body = readTextOrNull(row.body, context, "body");
  const headers = readHeaders(row.headers, context);
  const basicAuthUser = readTextOrNull(row.basic_auth_user, context, "basic_auth_user");
  const basicAuthPass = readTextOrNull(row.basic_auth_pass, context, "basic_auth_pass");

  const notificationIds: string[] = [];
  const notificationList = row.notificationIDList;
  if (notificationList !== undefined && notificationList !== null) {
    if (isRecord(notificationList)) {
      for (const [key, enabled] of Object.entries(notificationList)) {
        if (typeof enabled !== "boolean" && typeof enabled !== "number") {
          throw typeError(context, "notificationIDList", "an object of booleans", enabled);
        }
        if (enabled as boolean | number) notificationIds.push(key);
      }
    } else if (Array.isArray(notificationList)) {
      for (const entry of notificationList) notificationIds.push(readId(entry, context, "notificationIDList"));
    } else {
      throw typeError(context, "notificationIDList", "an object of booleans", notificationList);
    }
  }

  return {
    id,
    name,
    active,
    interval,
    url,
    type,
    maxRetries,
    ignoreTls,
    maxRedirects,
    acceptedStatusCodes,
    acceptedStatusCodesRaw,
    timeout,
    retryInterval,
    pushToken,
    method,
    body,
    headers,
    basicAuthUser,
    basicAuthPass,
    groupNames: [],
    notificationIds,
  };
}

export function readBackupJson(
  input: string | Uint8Array | ArrayBuffer | ArrayBufferView,
  options: KumaImportOptions,
): RawSnapshot {
  let text: string;
  if (typeof input === "string") {
    if (input.length > (options.maxJsonBytes ?? MAX_JSON_BYTES)) {
      throw new KumaImportError(
        "file_too_large",
        `Backup file is larger than the import limit of ${bytesToMiB(options.maxJsonBytes ?? MAX_JSON_BYTES)}.`,
      );
    }
    text = input;
  } else {
    const bytes = toBytes(input);
    checkSize(bytes, options.maxJsonBytes ?? MAX_JSON_BYTES, "Backup file");
    try {
      text = new TextDecoder("utf-8").decode(bytes);
    } catch (error) {
      throw new KumaImportError("invalid_json", `Could not read the backup file as UTF-8: ${messageOf(error)}`);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new KumaImportError("invalid_json", `File is not valid JSON: ${messageOf(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new KumaImportError("invalid_value", "Backup file must contain a JSON object.");
  }
  if (parsed.version !== undefined && parsed.version !== null && typeof parsed.version !== "string" && typeof parsed.version !== "number") {
    throw new KumaImportError("unexpected_type", `Backup "version" has an unexpected type (${describeValue(parsed.version)}); expected text.`);
  }
  const monitorList = parsed.monitorList;
  if (!Array.isArray(monitorList)) {
    throw new KumaImportError(
      "missing_table",
      'Backup file is missing the "monitorList" array; expected an Uptime Kuma v1 JSON backup.',
    );
  }
  const notificationList = parsed.notificationList;
  if (notificationList !== undefined && notificationList !== null && !Array.isArray(notificationList)) {
    throw new KumaImportError("unexpected_type", 'Backup "notificationList" must be an array.');
  }

  const notifications = new Map<string, RawNotification>();
  (notificationList ?? []).forEach((entry: unknown, index: number) => {
    if (!isRecord(entry)) {
      throw new KumaImportError(
        "unexpected_type",
        `notificationList[${index}] has an unexpected type (${describeValue(entry)}); expected an object.`,
      );
    }
    let context = `notificationList[${index}]`;
    if (typeof entry.id === "number" || typeof entry.id === "string") context = `notification id ${String(entry.id)}`;
    const id = readId(entry.id, context, "id");
    const name = readTextOrNull(entry.name, context, "name") ?? "";
    const active = readBoolean(entry.active, context, "active", true);
    const config = readNotificationConfig(entry.config, context);
    notifications.set(id, { id, name, active, config });
  });

  const monitors = monitorList.map((entry, index) => backupMonitor(entry, index));
  return { sourceFormat: "kuma-backup-v1", monitors, notifications, groupNames: [] };
}
