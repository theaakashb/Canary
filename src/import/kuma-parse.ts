// Readers for Uptime Kuma databases (v1 and v2 SQLite) and the v1 JSON backup.
// Everything here treats the input as untrusted data: only the tables and
// columns needed are read, and only a problem with the file as a whole
// (wrong file, corrupt database, missing tables or columns, oversized input)
// stops the import. A problem with one monitor's own fields is carried as
// `rowError` and becomes a skipped monitor; a problem with a notification is
// carried as `configError` and becomes an unimported notification. Error
// messages never quote file content.
//
// Column sets were checked against Uptime Kuma's own source on 2026-12-23:
// v1.23.16 (db/kuma.db plus db/patch-*.sql, applied by server/database.js) and
// v2.2.0 (db/kuma.db, db/old_migrations/*.sql and db/knex_migrations/*.js).
// The v2-only optional columns are read only when the database has them.

import {
  KumaImportError,
  KUMA_SHRINK_GUIDANCE,
  MAX_DATABASE_BYTES,
  MAX_JSON_BYTES,
  type KumaImportOptions,
  type KumaSourceFormat,
  type SqlJsDatabase,
  type SqlJsStatic,
} from "./kuma-types.ts";

/**
 * Raw field values are kept as `unknown` on purpose: each monitor's fields are
 * validated in the preview, against only the fields its own type uses, so one
 * unreadable field skips that monitor instead of aborting the import.
 */
export interface RawMonitor {
  id: string;
  /** A safe reason this row could not be identified at all. */
  rowError: string | null;
  name: unknown;
  /** The monitor's own active flag as stored (a group parent is not folded in). */
  active: unknown;
  /** False when the monitor or any group it sits in was paused. */
  effectiveActive: boolean;
  interval: unknown;
  keyword: unknown;
  invertKeyword: unknown;
  url: unknown;
  type: unknown;
  maxretries: unknown;
  ignoreTls: unknown;
  upsideDown: unknown;
  maxRedirects: unknown;
  /** Parsed accepted status codes (JSON backup), or null when the raw text is used. */
  acceptedStatusCodes: unknown;
  /** Raw accepted status codes: JSON text (database) or an array (backup). */
  acceptedStatusCodesRaw: unknown;
  timeout: unknown;
  retryInterval: unknown;
  pushToken: unknown;
  method: unknown;
  body: unknown;
  headers: unknown;
  basicAuthUser: unknown;
  basicAuthPass: unknown;
  authMethod: unknown;
  proxyId: unknown;
  expiryNotification: unknown;
  resendInterval: unknown;
  parent: unknown;
  oauthClientSecret: unknown;
  tlsCa: unknown;
  tlsCert: unknown;
  tlsKey: unknown;
  /** Columns some versions lack, by column name; present only when the file has them. */
  optional: Record<string, unknown>;
  groupNames: string[];
  notificationIds: string[];
  /** Maintenance windows linked to this monitor (database), by title. */
  maintenanceTitles: string[];
  /** A backup's `maintenance` flag: under maintenance when it was exported. */
  underMaintenance: boolean;
}

export interface RawNotification {
  id: string;
  name: unknown;
  active: unknown;
  config: Record<string, unknown> | null;
  /** A safe reason the config could not be read; the notification is not imported. */
  configError: string | null;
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

/** Bytes needed to tell a SQLite database from a JSON backup. */
export const HEADER_BYTES = SQLITE_HEADER.length;

export function startsWithSqliteHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SQLITE_HEADER.length) return false;
  for (let i = 0; i < SQLITE_HEADER.length; i++) {
    if (bytes[i] !== SQLITE_HEADER[i]) return false;
  }
  return true;
}

const REQUIRED_TABLES = ["monitor", "notification", "monitor_notification", "monitor_group", "group"] as const;

/** Columns present in both v1.23.16 and v2.2.0; the reader selects all of them. */
const REQUIRED_MONITOR_COLUMNS = [
  "id",
  "name",
  "active",
  "interval",
  "keyword",
  "invert_keyword",
  "url",
  "type",
  "maxretries",
  "ignore_tls",
  "upside_down",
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
  "auth_method",
  "proxy_id",
  "expiry_notification",
  "resend_interval",
  "parent",
  "oauth_client_secret",
  "tls_ca",
  "tls_cert",
  "tls_key",
] as const;

/** Port and JSON settings, and result-changing v2-only columns; read only when present. */
const OPTIONAL_MONITOR_COLUMNS = [
  "hostname",
  "port",
  "json_path",
  "expected_value",
  "json_path_operator",
  "smtp_security",
  "expected_tls_alert",
  "conditions",
  "cache_bust",
  "ip_family",
  "retry_only_on_status_code_failure",
  "remote_browser",
  "oauth_audience",
  "domain_expiry_notification",
] as const;

const REQUIRED_COLUMNS: Record<(typeof REQUIRED_TABLES)[number], readonly string[]> = {
  monitor: REQUIRED_MONITOR_COLUMNS,
  notification: ["id", "name", "config", "active"],
  monitor_notification: ["monitor_id", "notification_id"],
  monitor_group: ["monitor_id", "group_id"],
  group: ["id", "name"],
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function bytesToMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export function toBytes(input: Uint8Array | ArrayBuffer | ArrayBufferView): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
}

function checkSize(bytes: Uint8Array, limit: number, label: string, guidance: boolean): void {
  if (bytes.byteLength > limit) {
    throw new KumaImportError(
      "file_too_large",
      `${label} is ${bytesToMiB(bytes.byteLength)}; the import limit is ${bytesToMiB(limit)}.` +
        (guidance ? ` ${KUMA_SHRINK_GUIDANCE}` : ""),
    );
  }
}

export function lenientBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value !== 0;
  return null;
}

function lenientType(value: unknown): string | null {
  return typeof value === "string" ? value.trim().toLowerCase() : null;
}

function lenientId(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "string" && value.length > 0) return value;
  return null;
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

function validateSchema(db: SqlJsDatabase): {
  format: KumaSourceFormat;
  monitorColumns: Set<string>;
  hasMaintenance: boolean;
} {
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
  return {
    format,
    monitorColumns: new Set(tableColumns(db, "monitor")),
    hasMaintenance: tables.has("monitor_maintenance") && tables.has("maintenance"),
  };
}

function parseDbLinks(
  rows: Record<string, unknown>[],
  otherColumn: string,
): Map<string, string[]> {
  const links = new Map<string, string[]>();
  for (const row of rows) {
    const monitorId = lenientId(row.monitor_id);
    const otherId = lenientId(row[otherColumn]);
    if (monitorId === null || otherId === null) continue;
    const list = links.get(monitorId);
    if (list === undefined) links.set(monitorId, [otherId]);
    else list.push(otherId);
  }
  return links;
}

function parseDbGroups(rows: Record<string, unknown>[]): Map<string, string> {
  const groups = new Map<string, string>();
  for (const row of rows) {
    const id = lenientId(row.id);
    if (id === null || typeof row.name !== "string") continue;
    const name = row.name.trim();
    if (name.length > 0) groups.set(id, name);
  }
  return groups;
}

function readNotificationConfig(value: unknown): { config: Record<string, unknown> | null; error: string | null } {
  if (value === null || value === undefined) return { config: {}, error: null };
  if (typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array)) {
    return { config: value as Record<string, unknown>, error: null };
  }
  if (typeof value !== "string") return { config: null, error: "config is not text" };
  if (value.trim().length === 0) return { config: {}, error: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // Never quote the file content in the error.
    return { config: null, error: "config is not valid JSON" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { config: null, error: "config is not a JSON object" };
  }
  return { config: parsed as Record<string, unknown>, error: null };
}

function parseDbNotifications(rows: Record<string, unknown>[]): Map<string, RawNotification> {
  const notifications = new Map<string, RawNotification>();
  for (const row of rows) {
    const id = lenientId(row.id);
    if (id === null) continue;
    const read = readNotificationConfig(row.config);
    notifications.set(id, {
      id,
      name: typeof row.name === "string" ? row.name : null,
      active: row.active ?? null,
      config: read.config,
      configError: read.error,
    });
  }
  return notifications;
}

/**
 * False when the monitor itself, or any group it sits in, was paused. The
 * parent chain is walked with a cycle guard, the way Uptime Kuma's own
 * `isActive` folds group parents in.
 */
function computeEffectiveActive(
  monitor: RawMonitor,
  byId: Map<string, RawMonitor>,
  flags: Map<string, { type: string | null; active: boolean | null }>,
): boolean {
  if (lenientBoolean(monitor.active) === false) return false;
  const seen = new Set<string>();
  let parentId = lenientId(monitor.parent);
  while (parentId !== null && !seen.has(parentId) && seen.size < 100) {
    seen.add(parentId);
    const flag = flags.get(parentId);
    if (flag !== undefined && flag.type === "group" && flag.active === false) return false;
    const parentRow = byId.get(parentId);
    if (parentRow === undefined) break;
    parentId = lenientId(parentRow.parent);
  }
  return true;
}

function dbMonitorRow(
  row: Record<string, unknown>,
  index: number,
  monitorColumns: Set<string>,
  groupsByMonitor: Map<string, string[]>,
  notificationsByMonitor: Map<string, string[]>,
  maintenanceByMonitor: Map<string, string[]>,
): RawMonitor {
  const rawId = lenientId(row.id);
  const rowError = rawId === null ? `Monitor row ${index + 1} has no readable id.` : null;
  const id = rawId ?? `row:${index + 1}`;
  const optional: Record<string, unknown> = {};
  for (const column of OPTIONAL_MONITOR_COLUMNS) {
    if (monitorColumns.has(column)) optional[column] = row[column] ?? null;
  }
  const monitor: RawMonitor = {
    id,
    rowError,
    name: row.name ?? null,
    active: row.active ?? null,
    effectiveActive: true,
    interval: row.interval ?? null,
    keyword: row.keyword ?? null,
    invertKeyword: row.invertKeyword ?? row.invert_keyword ?? null,
    url: row.url ?? null,
    type: row.type ?? null,
    maxretries: row.maxretries ?? null,
    ignoreTls: row.ignore_tls ?? null,
    upsideDown: row.upside_down ?? null,
    maxRedirects: row.maxredirects ?? null,
    acceptedStatusCodes: null,
    acceptedStatusCodesRaw: row.accepted_statuscodes_json ?? null,
    timeout: row.timeout ?? null,
    retryInterval: row.retry_interval ?? null,
    pushToken: row.push_token ?? null,
    method: row.method ?? null,
    body: row.body ?? null,
    headers: row.headers ?? null,
    basicAuthUser: row.basic_auth_user ?? null,
    basicAuthPass: row.basic_auth_pass ?? null,
    authMethod: row.auth_method ?? null,
    proxyId: row.proxy_id ?? null,
    expiryNotification: row.expiry_notification ?? null,
    resendInterval: row.resend_interval ?? null,
    parent: row.parent ?? null,
    oauthClientSecret: row.oauth_client_secret ?? null,
    tlsCa: row.tls_ca ?? null,
    tlsCert: row.tls_cert ?? null,
    tlsKey: row.tls_key ?? null,
    optional,
    groupNames: groupsByMonitor.get(id) ?? [],
    notificationIds: notificationsByMonitor.get(id) ?? [],
    maintenanceTitles: maintenanceByMonitor.get(id) ?? [],
    underMaintenance: false,
  };
  return monitor;
}

async function loadSqlJs(options: KumaImportOptions): Promise<SqlJsStatic> {
  if (options.loadSqlJs !== undefined) return options.loadSqlJs();
  const imported = (await import("sql.js")) as unknown as
    | { default?: (config?: unknown) => Promise<SqlJsStatic> }
    | ((config?: unknown) => Promise<SqlJsStatic>);
  const init = typeof imported === "function" ? imported : imported.default;
  if (typeof init !== "function") {
    throw new KumaImportError("invalid_database", "The database reader could not be loaded. Reload the page and try again.");
  }
  return init(options.sqlJsConfig);
}

function readDatabaseBytes(input: Uint8Array | ArrayBuffer | ArrayBufferView, options: KumaImportOptions): Uint8Array {
  const bytes = toBytes(input);
  checkSize(bytes, options.maxDatabaseBytes ?? MAX_DATABASE_BYTES, "Database file", true);
  if (bytes.byteLength < 100) {
    throw new KumaImportError("invalid_file", "File is too short to be a SQLite database.");
  }
  return bytes;
}

/** `input` starts with the SQLite header: readKumaSnapshot checks it first. */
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
    let monitorColumns: Set<string>;
    let hasMaintenance: boolean;
    try {
      const schema = validateSchema(db);
      format = schema.format;
      monitorColumns = schema.monitorColumns;
      hasMaintenance = schema.hasMaintenance;
    } catch (error) {
      if (error instanceof KumaImportError) throw error;
      throw new KumaImportError("invalid_database", `Could not read the database schema: ${messageOf(error)}`);
    }

    const groups = parseDbGroups(queryRows(db, 'SELECT id, name FROM "group" ORDER BY id ASC'));
    const groupNames = [...groups.values()];

    const groupsByMonitor = new Map<string, string[]>();
    for (const [monitorId, groupIds] of parseDbLinks(
      queryRows(db, "SELECT monitor_id, group_id FROM monitor_group ORDER BY group_id ASC"),
      "group_id",
    )) {
      const names = groupIds
        .map((groupId) => groups.get(groupId))
        .filter((name): name is string => name !== undefined);
      if (names.length > 0) groupsByMonitor.set(monitorId, [...new Set(names)]);
    }

    const notifications = parseDbNotifications(
      queryRows(db, "SELECT id, name, config, active FROM notification ORDER BY id ASC"),
    );

    const notificationsByMonitor = parseDbLinks(
      queryRows(db, "SELECT monitor_id, notification_id FROM monitor_notification ORDER BY notification_id ASC"),
      "notification_id",
    );

    // Maintenance windows (1.23.16: patch-maintenance-table2.sql; 2.2.0:
    // knex_init_db.js). Optional: an older or partial database just has none.
    const maintenanceByMonitor = new Map<string, string[]>();
    if (hasMaintenance) {
      const rows = queryRows(
        db,
        "SELECT mm.monitor_id AS monitor_id, m.title AS title FROM monitor_maintenance mm " +
          "JOIN maintenance m ON m.id = mm.maintenance_id ORDER BY m.id ASC",
      );
      const seenTitles = new Map<string, Set<string>>();
      for (const row of rows) {
        const monitorId = lenientId(row.monitor_id);
        if (monitorId === null) continue;
        const title = typeof row.title === "string" && row.title.trim().length > 0 ? row.title.trim() : "untitled";
        const seen = seenTitles.get(monitorId);
        if (seen === undefined) {
          seenTitles.set(monitorId, new Set([title]));
          maintenanceByMonitor.set(monitorId, [title]);
        } else if (!seen.has(title)) {
          seen.add(title);
          maintenanceByMonitor.get(monitorId)!.push(title);
        }
      }
    }

    const selected = [...REQUIRED_MONITOR_COLUMNS, ...OPTIONAL_MONITOR_COLUMNS.filter((column) => monitorColumns.has(column))];
    const monitorRows = queryRows(db, `SELECT ${selected.join(", ")} FROM monitor ORDER BY id ASC`);
    const monitors = monitorRows.map((row, index) =>
      dbMonitorRow(row, index, monitorColumns, groupsByMonitor, notificationsByMonitor, maintenanceByMonitor),
    );

    // Fold paused group parents into each monitor's effective active flag, the
    // way Uptime Kuma's own `isActive` does, so a database and a backup of the
    // same instance report the same paused state.
    const byId = new Map(monitors.map((monitor) => [monitor.id, monitor]));
    const flags = new Map(
      monitors.map((monitor) => [
        monitor.id,
        { type: lenientType(monitor.type), active: lenientBoolean(monitor.active) },
      ]),
    );
    for (const monitor of monitors) monitor.effectiveActive = computeEffectiveActive(monitor, byId, flags);

    // A monitor is also under maintenance when a group it sits in is
    // (Monitor.isUnderMaintenance walks the parents at 1.23.16 and 2.2.0).
    for (const monitor of monitors) {
      const titles = [...(maintenanceByMonitor.get(monitor.id) ?? [])];
      const titleSet = new Set(titles);
      const seen = new Set<string>();
      let parentId = lenientId(monitor.parent);
      while (parentId !== null && !seen.has(parentId) && seen.size < 100) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (parent === undefined) break;
        const groupName = typeof parent.name === "string" && parent.name.trim().length > 0 ? parent.name.trim() : `id ${parentId}`;
        for (const title of maintenanceByMonitor.get(parentId) ?? []) {
          const label = `${title} (on group "${groupName}")`;
          if (!titleSet.has(label)) {
            titleSet.add(label);
            titles.push(label);
          }
        }
        parentId = lenientId(parent.parent);
      }
      monitor.maintenanceTitles = titles;
    }

    return { sourceFormat: format, monitors, notifications, groupNames };
  } finally {
    try {
      db.close();
    } catch {
      // Closing an already-closed or partially opened database is harmless.
    }
  }
}

function backupMonitor(entry: unknown, index: number): RawMonitor {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return {
      id: `row:${index + 1}`,
      rowError: `monitorList[${index}] is not an object.`,
      name: null,
      active: null,
      effectiveActive: true,
      interval: null,
      keyword: null,
      invertKeyword: null,
      url: null,
      type: null,
      maxretries: null,
      ignoreTls: null,
      upsideDown: null,
      maxRedirects: null,
      acceptedStatusCodes: null,
      acceptedStatusCodesRaw: null,
      timeout: null,
      retryInterval: null,
      pushToken: null,
      method: null,
      body: null,
      headers: null,
      basicAuthUser: null,
      basicAuthPass: null,
      authMethod: null,
      proxyId: null,
      expiryNotification: null,
      resendInterval: null,
      parent: null,
      oauthClientSecret: null,
      tlsCa: null,
      tlsCert: null,
      tlsKey: null,
      optional: {},
      groupNames: [],
      notificationIds: [],
      maintenanceTitles: [],
      underMaintenance: false,
    };
  }
  const row = entry as Record<string, unknown>;
  const rawId = lenientId(row.id);
  const id = rawId ?? `row:${index + 1}`;
  const accepted = row.accepted_statuscodes ?? row.accepted_statuscodes_json ?? null;
  const active = row.active ?? null;
  const notificationIds: string[] = [];
  const notificationList = row.notificationIDList;
  if (typeof notificationList === "object" && notificationList !== null && !Array.isArray(notificationList)) {
    for (const [key, enabled] of Object.entries(notificationList)) {
      const flag = lenientBoolean(enabled);
      if (flag === true) notificationIds.push(key);
    }
  } else if (Array.isArray(notificationList)) {
    for (const item of notificationList) {
      const parsed = lenientId(item);
      if (parsed !== null) notificationIds.push(parsed);
    }
  }
  // `toJSON` reports `active` with group parents already folded in, so a
  // backup and a database of the same instance agree.
  const effectiveActive = lenientBoolean(active) ?? true;
  return {
    id,
    rowError: rawId === null ? `monitorList[${index}] has no readable id.` : null,
    name: row.name ?? null,
    active,
    effectiveActive,
    interval: row.interval ?? null,
    keyword: row.keyword ?? null,
    invertKeyword: row.invertKeyword ?? row.invert_keyword ?? null,
    url: row.url ?? null,
    type: row.type ?? null,
    maxretries: row.maxretries ?? row.maxRetries ?? null,
    ignoreTls: row.ignoreTls ?? row.ignore_tls ?? null,
    upsideDown: row.upsideDown ?? row.upside_down ?? null,
    maxRedirects: row.maxredirects ?? null,
    acceptedStatusCodes: Array.isArray(accepted) ? accepted : null,
    acceptedStatusCodesRaw: accepted,
    timeout: row.timeout ?? null,
    retryInterval: row.retryInterval ?? row.retry_interval ?? null,
    pushToken: row.pushToken ?? row.push_token ?? null,
    method: row.method ?? null,
    body: row.body ?? null,
    headers: row.headers ?? null,
    basicAuthUser: row.basic_auth_user ?? null,
    basicAuthPass: row.basic_auth_pass ?? null,
    // A backup from before login methods has only a user name, which Uptime Kuma's own update makes "basic".
    authMethod: row.authMethod ?? row.auth_method ?? (!("authMethod" in row) && !("auth_method" in row) && row.basic_auth_user ? "basic" : null),
    proxyId: row.proxyId ?? row.proxy_id ?? null,
    expiryNotification: row.expiryNotification ?? row.expiry_notification ?? null,
    resendInterval: row.resendInterval ?? row.resend_interval ?? null,
    parent: row.parent ?? null,
    oauthClientSecret: row.oauth_client_secret ?? null,
    tlsCa: row.tlsCa ?? row.tls_ca ?? null,
    tlsCert: row.tlsCert ?? row.tls_cert ?? null,
    tlsKey: row.tlsKey ?? row.tls_key ?? null,
    optional: {
      hostname: row.hostname,
      port: row.port,
      json_path: row.jsonPath ?? row.json_path,
      expected_value: row.expectedValue ?? row.expected_value,
    },
    groupNames: [],
    notificationIds,
    maintenanceTitles: [],
    underMaintenance: lenientBoolean(row.maintenance) === true,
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
    checkSize(bytes, options.maxJsonBytes ?? MAX_JSON_BYTES, "Backup file", false);
    try {
      text = new TextDecoder("utf-8").decode(bytes);
    } catch (error) {
      throw new KumaImportError("invalid_json", `Could not read the backup file as UTF-8: ${messageOf(error)}`);
    }
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never quote the file content in the error.
    throw new KumaImportError("invalid_json", "File is not valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new KumaImportError("invalid_value", "Backup file must contain a JSON object.");
  }
  const root = parsed as Record<string, unknown>;
  if (
    root.version !== undefined &&
    root.version !== null &&
    typeof root.version !== "string" &&
    typeof root.version !== "number"
  ) {
    throw new KumaImportError("unexpected_type", 'Backup "version" is not text.');
  }
  const monitorList = root.monitorList;
  if (!Array.isArray(monitorList)) {
    throw new KumaImportError(
      "missing_table",
      'Backup file is missing the "monitorList" array; expected an Uptime Kuma v1 JSON backup.',
    );
  }
  const notificationList = root.notificationList;
  if (notificationList !== undefined && notificationList !== null && !Array.isArray(notificationList)) {
    throw new KumaImportError("unexpected_type", 'Backup "notificationList" must be an array.');
  }

  const notifications = new Map<string, RawNotification>();
  (notificationList ?? []).forEach((entry: unknown) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return;
    const row = entry as Record<string, unknown>;
    const id = lenientId(row.id);
    if (id === null) return;
    const read = readNotificationConfig(row.config);
    notifications.set(id, {
      id,
      name: typeof row.name === "string" ? row.name : null,
      active: row.active ?? null,
      config: read.config,
      configError: read.error,
    });
  });

  const monitors = monitorList.map((entry, index) => backupMonitor(entry, index));
  return { sourceFormat: "kuma-backup-v1", monitors, notifications, groupNames: [] };
}
