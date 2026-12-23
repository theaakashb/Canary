import type { DbAdapter } from "../db/types.ts";

export type ApiTarget = "cloudflare" | "node";

/** Bindings and environment the API reads from `c.env`. */
export interface ApiBindings {
  DB?: DbAdapter;
  /** Admin Bearer token; at least 32 characters. Worker secret or environment variable. */
  ADMIN_TOKEN?: string;
  /** Set by the Node entrypoint; defaults to the Cloudflare target when absent. */
  TARGET?: ApiTarget;
  /** The self-heartbeat's URL. The API only says whether it is set, never what it is. */
  HEARTBEAT_URL?: string;
}

export type AdminAuthVia = "bearer" | "cookie";

export interface ApiEnv {
  Bindings: ApiBindings;
  Variables: {
    authVia: AdminAuthVia;
  };
}
