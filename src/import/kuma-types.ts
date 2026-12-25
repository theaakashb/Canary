// Public types and limits for the Uptime Kuma importer (parser and planner).
// This module is shared by the browser import page and tests; it uses no
// Node-only APIs.

export type ImportTarget = "cloudflare" | "node";

export type KumaSourceFormat = "kuma-db-v1" | "kuma-db-v2" | "kuma-backup-v1";

/**
 * The subset of Canary's `POST /api/v1/monitors` body that the importer
 * produces. Only fields accepted by the create API are included.
 */
export interface CreateMonitorRequest {
  name: string;
  type: "push" | "pull";
  interval_seconds: number;
  grace_seconds: number;
  url?: string;
  method?: string;
  expected_status?: number | null;
  timeout_ms?: number;
  /** Sent only when it differs from Canary's default. */
  failures_for_down?: number;
  follow_redirects?: boolean;
  /** Exact, case-sensitive text that must appear in the response body. */
  keyword?: string;
  /** Down when the keyword appears. */
  keyword_inverted?: boolean;
  /** Dotted path into a JSON answer, with the value it must have. */
  json_path?: string;
  json_value?: string;
  /** Sent only for the Docker/Node target; the API refuses it on Cloudflare. */
  ignore_tls?: boolean;
  /** A login and headers, only with secret opt-in. */
  basic_auth?: { username: string; password: string };
  request_headers?: { name: string; value: string }[];
  notify_type?: "telegram" | "webhook" | "discord" | "ntfy" | "gotify";
  notify_webhook_url?: string;
  notify_telegram_bot_token?: string;
  notify_telegram_chat_id?: string;
  notify_telegram_thread_id?: string;
  notify_telegram_silent?: boolean;
  notify_ntfy_token?: string;
  notify_gotify_token?: string;
  /** Sent only with a notify_type; the API refuses it without one. */
  remind_hours?: number;
  /** An existing push token to keep, only with secret opt-in. */
  push_token?: string;
}

export interface MonitorChange {
  field: string;
  from: unknown;
  to: unknown;
  reason: string;
}

export interface BasicAuthSecret {
  user: string;
  password: string;
}

/** Presence flags for secrets, with values only when the caller opted in. */
export interface SecretReport {
  pushToken: boolean;
  telegramBotToken: boolean;
  webhookUrl: boolean;
  /** A Discord webhook address, or an ntfy or Gotify address or token. */
  alertChannel?: boolean;
  basicAuth: boolean;
  headers: boolean;
  /** The monitor URL contains a username/password. */
  urlCredentials: boolean;
  /** The monitor URL contains query parameters, whose values are secrets. */
  urlQuery: boolean;
  oauthClientSecret: boolean;
  clientCertificate: boolean;
  values?: {
    pushToken?: string;
    telegramBotToken?: string;
    webhookUrl?: string;
    basicAuth?: BasicAuthSecret;
    headers?: string;
    /** The full original URL, credentials and query included. */
    url?: string;
    oauthClientSecret?: string;
    clientCertificate?: { cert: string; key: string };
  };
}

export type PairRole = "main" | "health";

export interface MonitorPreview {
  sourceId: string;
  name: string;
  sourceType: string;
  action: "create" | "skip";
  /** Whether the monitor was paused in Uptime Kuma (itself or through a group). */
  paused: boolean;
  /**
   * Uptime Kuma ignored TLS errors for this monitor (ignore_tls). For the
   * Docker/Node target the draft carries `ignore_tls: true`; Cloudflare cannot
   * skip certificate verification, so there it is only marked here.
   */
  ignoreTls: boolean;
  /**
   * Push monitors: seconds from the last push until Uptime Kuma alerted
   * (interval plus its retries), or null for other monitors.
   */
  kumaAlertAfterSeconds: number | null;
  skipReason: string | null;
  /** The request body for this monitor, with secrets only if opted in. */
  draft: CreateMonitorRequest | null;
  changes: MonitorChange[];
  warnings: string[];
  /** Settings and features Canary cannot store, or API fields that do not exist. */
  gaps: string[];
  secrets: SecretReport;
  pairId: string | null;
  pairRole: PairRole | null;
}

export interface PairSuggestion {
  id: string;
  mainSourceId: string;
  mainName: string;
  healthSourceId: string;
  healthName: string;
  subCheckName: string;
  /**
   * Suggested sub-check TTL for the health sender: the longer of twice the
   * health monitor's Uptime Kuma interval and the time until Uptime Kuma
   * alerted (interval plus retries), so Canary never alerts sooner.
   */
  subCheckTtlSeconds: number;
  /** Seconds from the last health push until Uptime Kuma alerted. */
  healthKumaAlertAfterSeconds: number;
  /** The Health half was paused in Uptime Kuma; no active sub-check is suggested. */
  healthPaused: boolean;
  senderChange: string;
}

export interface KumaPreview {
  sourceFormat: KumaSourceFormat;
  target: ImportTarget;
  includeSecrets: boolean;
  monitors: MonitorPreview[];
  pairSuggestions: PairSuggestion[];
  warnings: string[];
  gaps: string[];
  summary: {
    total: number;
    create: number;
    skip: number;
    pairs: number;
  };
}

export interface JoinedPairSummary extends PairSuggestion {
  /** How the health sender has to change after the two monitors are joined. */
  senderAction: string;
  /** What happened to the health half's notification: kept, dropped, or absent. */
  notificationAction: string | null;
  /** Which half was paused in Uptime Kuma. */
  pausedFrom: "main" | "health" | "both" | null;
  /** Settings of the health half that the joined monitor does not carry. */
  droppedFromHealth: string[];
}

export interface PlannedRequest {
  sourceIds: string[];
  body: CreateMonitorRequest;
  joinedPair: JoinedPairSummary | null;
  /**
   * Pause the monitor right after creating it, before the next create. For a
   * joined pair this follows the main half only; a paused Health half is
   * listed in `joinedPair`. Paused monitors come first in `requests`, so each
   * is paused before the active ones fill the Cloudflare check budget.
   */
  paused: boolean;
  /** Uptime Kuma ignored TLS errors (ignore_tls); in `body` only for the Docker/Node target. */
  ignoreTls: boolean;
}

export interface ImportPlan {
  requests: PlannedRequest[];
  joinedPairs: JoinedPairSummary[];
  skipped: { sourceId: string; name: string; reason: string }[];
  warnings: string[];
  gaps: string[];
}

export interface KumaSqlJsConfig {
  locateFile?: (file: string, prefix?: string) => string;
  wasmBinary?: Uint8Array;
}

export interface SqlJsStatement {
  step(): boolean;
  getAsObject(): Record<string, unknown>;
  free(): void;
}

export interface SqlJsDatabase {
  exec(sql: string): { columns: string[]; values: unknown[][] }[];
  prepare(sql: string): SqlJsStatement;
  close(): void;
}

export interface SqlJsStatic {
  Database: new (data?: Uint8Array | null) => SqlJsDatabase;
}

export type LoadSqlJs = () => Promise<SqlJsStatic>;

export interface KumaImportOptions {
  /** Target the requests will be sent to; controls the minimum interval and private-host warnings. */
  target: ImportTarget;
  /** Include secret values in the preview and request bodies. Defaults to false. */
  includeSecrets?: boolean;
  /**
   * Keep Uptime Kuma push tokens on push monitors. Defaults to the value of
   * `includeSecrets`, so callers that only have one opt-in keep both together.
   */
  includePushTokens?: boolean;
  /** Override how sql.js is loaded (the import page supplies the WASM URL). */
  loadSqlJs?: LoadSqlJs;
  /** Passed to sql.js when the default loader is used. */
  sqlJsConfig?: KumaSqlJsConfig;
  /** Override the database size limit (bytes), mainly for tests. */
  maxDatabaseBytes?: number;
  /** Override the JSON backup size limit (bytes), mainly for tests. */
  maxJsonBytes?: number;
}

export interface BuildRequestOptions {
  /**
   * Confirmed Watchdog-style pair joins. `true` joins every suggestion, an
   * array joins only the named pair ids, and false/undefined joins none.
   */
  joinPairs?: boolean | readonly string[];
}

export type KumaErrorCode =
  | "invalid_file"
  | "file_too_large"
  | "invalid_database"
  | "missing_table"
  | "missing_column"
  | "unexpected_type"
  | "invalid_value"
  | "invalid_json"
  | "invalid_options";

export class KumaImportError extends Error {
  readonly code: KumaErrorCode;

  constructor(code: KumaErrorCode, message: string) {
    super(message);
    this.name = "KumaImportError";
    this.code = code;
  }
}

export interface TargetImportLimits {
  target: ImportTarget;
  targetLabel: string;
  minIntervalSeconds: number;
  maxIntervalSeconds: number;
  maxTimeoutMs: number;
  maxRedirects: number;
  allowPrivateTargets: boolean;
  maxPullPerMinute: number | null;
  maxTotalPerMinute: number | null;
  maxKeywordPerMinute: number | null;
  keywordBodyLimitBytes: number;
}

/**
 * sql.js loads the whole file into WASM memory, so the limit keeps a browser
 * tab's memory use reasonable. Larger databases can be shrunk losslessly for
 * the import (history is not imported) with KUMA_SHRINK_GUIDANCE.
 */
export const MAX_DATABASE_BYTES = 192 * 1024 * 1024;

/** Read-only on the live database: SQLite's online backup writes only the copy. */
export const KUMA_SAFE_COPY_COMMAND = "sqlite3 -readonly /app/data/kuma.db \".backup '/tmp/kuma-copy.db'\"";
/** Runs on the copy only. History is not imported, so all of it can go. */
export const KUMA_SHRINK_COPY_COMMAND = 'sqlite3 /tmp/kuma-copy.db "DELETE FROM heartbeat; VACUUM;"';

export const KUMA_SHRINK_GUIDANCE =
  "Never change the live kuma.db. First make a consistent copy with " +
  KUMA_SAFE_COPY_COMMAND +
  ", then shrink only the copy with " +
  KUMA_SHRINK_COPY_COMMAND +
  ", and import /tmp/kuma-copy.db. History is not imported, so emptying heartbeat in the copy loses nothing for the import.";
export const MAX_JSON_BYTES = 32 * 1024 * 1024;
export const MAX_NAME_LENGTH = 200;
export const MAX_URL_LENGTH = 2048;
export const MAX_CHAT_ID_LENGTH = 128;
export const MAX_SECRET_LENGTH = 512;
export const MAX_PUSH_TOKEN_LENGTH = 512;

export function importLimitsFor(target: ImportTarget): TargetImportLimits {
  if (target === "node") {
    return {
      target,
      targetLabel: "Docker/Node",
      minIntervalSeconds: 10,
      maxIntervalSeconds: 31_536_000,
      // NODE_LIMITS.maxTimeoutMs in src/scheduler/limits.ts; docs/http-checks.md.
      maxTimeoutMs: 30_000,
      maxRedirects: 3,
      allowPrivateTargets: true,
      maxPullPerMinute: null,
      maxTotalPerMinute: null,
      maxKeywordPerMinute: null,
      keywordBodyLimitBytes: 1_048_576,
    };
  }
  return {
    target: "cloudflare",
    targetLabel: "Cloudflare",
    minIntervalSeconds: 60,
    maxIntervalSeconds: 31_536_000,
    // CLOUDFLARE_LIMITS.maxTimeoutMs in src/scheduler/limits.ts.
    maxTimeoutMs: 8_000,
    maxRedirects: 3,
    allowPrivateTargets: false,
    maxPullPerMinute: 40,
    maxTotalPerMinute: 50,
    maxKeywordPerMinute: 4,
    keywordBodyLimitBytes: 65_536,
  };
}

/**
 * Shown by the import page: Uptime Kuma runs SQLite in WAL mode (v1.23.16 and
 * v2.2.0 both set PRAGMA journal_mode = WAL), so copying kuma.db while it is
 * running can miss recent changes still in the -wal file. SQLite's backup
 * command takes a consistent copy without stopping Uptime Kuma.
 */
export const KUMA_EXPORT_GUIDANCE =
  "Uptime Kuma runs SQLite in WAL mode, so a plain copy of kuma.db can miss recent changes. " +
  "Export a consistent copy from the running instance with " +
  KUMA_SAFE_COPY_COMMAND +
  " (it only reads kuma.db and writes the copy), then copy /tmp/kuma-copy.db out of the container. " +
  "If Uptime Kuma is stopped, run the same command on its kuma.db: it reads any kuma.db-wal file left after an unclean stop, " +
  "so the single copy holds every change. " +
  "If the copy is too large to import, shrink the copy, never the live kuma.db, with " +
  KUMA_SHRINK_COPY_COMMAND +
  "; monitor history is not imported, so this loses nothing for the import. " +
  "-readonly still creates a kuma.db-shm file next to kuma.db, so run the command where the data folder is writable, " +
  "for example inside the container; on a read-only mount it fails and leaves an empty copy.";

export const SUPPORTED_PUSH_SUFFIX = " health";
export const DEFAULT_SUBCHECK_NAME = "health";
