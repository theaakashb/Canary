import type { MailConnect } from "../alerts/smtp.ts";
import type { DbAdapter } from "../db/types.ts";
import type { CheckTools } from "../scheduler/tick.ts";

export type ApiTarget = "cloudflare" | "node";

/** Bindings and environment the API reads from `c.env`. */
export interface ApiBindings {
  DB?: DbAdapter;
  /** Admin Bearer token; at least 32 characters. Worker secret or environment variable. */
  ADMIN_TOKEN?: string;
  /** Set by the Node entrypoint; defaults to the Cloudflare target when absent. */
  TARGET?: ApiTarget;
  /** Set by the Node entrypoint: when this process started serving, and when its last scheduler tick failed (epoch ms). */
  STARTED_AT?: number;
  TICK_FAILED_AT?: number;
  /** The self-heartbeat's URL. The API only says whether it is set, never what it is. */
  HEARTBEAT_URL?: string;
  /** Set by both entrypoints: opens the connection of an email test alert. */
  CONNECT_MAIL?: MailConnect;
  /** The separate token that opens the settings copy endpoint; unset means off. */
  SYNC_TOKEN?: string;
  /** The backup's address on the main Canary; set on the main only. */
  SYNC_URL?: string;
  /** Cloudflare only, written by the build: home origins and their bindings (see home-routes.ts). */
  HOME_ROUTES?: unknown;
  /** Set by both entrypoints: what the scheduler checks with, for a check on request. */
  CHECK_TOOLS?: () => CheckTools | Promise<CheckTools>;
}

export interface ApiEnv {
  Bindings: ApiBindings;
}
