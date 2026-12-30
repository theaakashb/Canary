// What the admin API answers, as far as the page uses it. Fields marked
// optional are newer than some servers: when one is missing, the page leaves
// its part out instead of guessing.

export type ApiState = "up" | "degraded" | "down";

export interface ApiShares {
  up: number;
  degraded: number;
  down: number;
}

export interface ApiFigure {
  up_ms: number;
  degraded_ms: number;
  down_ms: number;
}

export interface ApiResult {
  at: number;
  status: ApiState;
  message: string;
  latency_ms: number | null;
}

/** What a check on request answers. `result` is null when Canary could not tell, or the monitor was changed meanwhile. */
export interface ApiCheck {
  result: ApiResult | null;
  monitor: ApiMonitor;
}

export interface ApiSubCheck {
  name: string;
  state: ApiState;
  message: string;
  updated_at: number;
  ttl_seconds: number | null;
  expires_at: number | null;
}

export interface ApiAlertFailure {
  at: number;
  alerts: number;
  error: string;
  /** How many of them the fallback email told instead. */
  emailed?: number;
}

export interface ApiMonitor {
  id: string;
  name: string;
  type: "pull" | "push";
  interval_seconds: number;
  grace_seconds: number;
  url: string | null;
  method: string;
  expected_status: number | null;
  timeout_ms: number;
  latency_threshold_ms: number | null;
  follow_redirects: boolean;
  ignore_tls: boolean;
  basic_auth_set?: boolean;
  request_header_names?: string[];
  keyword?: string | null;
  keyword_inverted?: boolean;
  json_path?: string | null;
  json_value?: string | null;
  /** Failed checks in a row until down; null for a push monitor. */
  failures_for_down?: number | null;
  /** Shown on the public status page while that is on. */
  on_public_page?: boolean;
  fail_count?: number;
  push_token: string | null;
  notify_type: "telegram" | "webhook" | "discord" | "slack" | "ntfy" | "gotify" | "email" | null;
  notify_webhook_url_set: boolean;
  notify_ntfy_token_set?: boolean;
  notify_gotify_token_set?: boolean;
  notify_email_password_set?: boolean;
  notify_email_host?: string | null;
  notify_email_port?: number | null;
  notify_email_user?: string | null;
  notify_email_from?: string | null;
  notify_email_to?: string | null;
  /** Stands for the ntfy or Gotify server without naming it. */
  notify_server_mark?: string | null;
  notify_telegram_bot_token_set: boolean;
  notify_telegram_chat_id: string | null;
  notify_telegram_thread_id: string | null;
  notify_telegram_silent: boolean;
  /** Hours between reminders while down; null or absent means none. */
  remind_hours?: number | null;
  paused: boolean;
  paused_until: number | null;
  push_limit_per_hour: number;
  state: ApiState | null;
  own_state: ApiState | null;
  own_message: string | null;
  own_at: number | null;
  subchecks: ApiSubCheck[];
  results: ApiResult[];
  deadline_at: number | null;
  created_at: number;
  /** Differs after every change, a result included. It says nothing about which of two is newer. */
  rev: string;
  alert_failure?: ApiAlertFailure | null;
  // Groups and thirty days.
  group?: string | null;
  /** True when copied from the main Canary. */
  copied?: boolean;
  /** True when copied and the copy is on, so it is read-only here. */
  read_only?: boolean;
  days_start?: number;
  days?: (ApiFigure | null)[];
  uptime_30d?: ApiShares | null;
  // Maintenance windows.
  pause_reason?: "manual" | "maintenance" | null;
  maintenance?: { id: string; name: string; ends_at: number } | null;
}

export interface ApiMaintenanceWindow {
  id: string;
  name: string;
  monitor_ids: string[] | null;
  mode: "once" | "repeating";
  starts_at: number | null;
  ends_at: number | null;
  weekdays: number[] | null;
  local_start: string | null;
  duration_seconds: number | null;
  timezone: string | null;
  /** False when switched off. */
  enabled?: boolean;
  /** The occurrence active now, or null. */
  current: { starts_at: number; ends_at: number } | null;
  /** True when copied from the main Canary. */
  copied?: boolean;
  /** True when copied and the copy is on, so it is read-only here. */
  read_only?: boolean;
  created_at: number;
  updated_at: number;
}

export interface ApiHistory {
  hours_start: number;
  /** 168 clock hours, oldest first; null where there was no data. */
  hours: (ApiFigure | null)[];
  days_start: number;
  /** 365 UTC days, oldest first; null where there was no data. */
  days: (ApiFigure | null)[];
}

export interface ApiChange {
  at: number;
  from: ApiState | null;
  to: ApiState;
  message: string | null;
  since_change_ms: number | null;
}

export interface ApiUptime {
  uptime: { "24h": ApiShares | null; "7d": ApiShares | null; "30d": ApiShares | null };
  changes: ApiChange[];
}

export interface ApiMeter {
  used: number;
  allowed: number | null;
}

export interface ApiInstallation {
  platform: "cloudflare" | "node";
  min_interval_seconds: number;
  max_timeout_ms: number;
  max_push_limit_per_hour: number;
  web_checks_per_minute?: ApiMeter;
  results_per_minute?: ApiMeter;
  keyword_checks_per_minute?: ApiMeter;
  keyword_body_limit_bytes?: number;
  unverified_certificates: boolean;
  heartbeat_configured?: boolean;
  /** Home addresses this Canary has a route to (Cloudflare only). */
  home_routes?: string[];
}

export interface ApiSyncSkipped {
  name: string;
  reason: "home" | "self-signed" | "backup" | "unknown" | "port" | "old-backup" | "login";
}

export interface ApiSyncStatus {
  configured: boolean;
  token_problem: string | null;
  url_problem?: string | null;
  show?: boolean;
  has_settings?: boolean;
  role: "main" | "backup";
  last_copy_at: number | null;
  last_attempt_at: number | null;
  error: { code: string; message: string } | null;
  pending_confirm: { main_id: string; empty: boolean; at: number } | null;
  skipped: ApiSyncSkipped[];
  keep?: { name: string; since: number; kept: boolean }[];
  unheard_push: string[];
  monitors: number | null;
  windows: number | null;
  stale: boolean;
  channel_problem?: string | null;
}

export interface ApiAgent {
  enabled: boolean;
  url_origin: string | null;
  secret_set: boolean;
  daily_limit: number;
  last: { at: number; ok: boolean | null; error: string | null } | null;
}

/** The saved fallback email. The password is never in it. */
export interface ApiFallbackEmail {
  notify_email_password_set: boolean;
  notify_email_host: string;
  notify_email_port: number;
  notify_email_user: string | null;
  notify_email_from: string;
  notify_email_to: string;
}

export type Visibility = "off" | "status" | "details";

export interface PublicMonitor {
  name: string;
  state: ApiState | null;
  uptime: ApiShares;
  message?: string | null;
  checks?: { name: string; state: ApiState; message: string }[];
  /** Sent only when a history length is chosen. */
  no_data_days?: number;
}
