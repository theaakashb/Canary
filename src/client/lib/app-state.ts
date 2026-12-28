// The admin page's data and session handling, apart from the drawing: reading
// the monitors with a queue and an abort, dropping answers from before a
// sign-out, and signing out with a reason when it fails. The page's component
// only binds these to the screen, so the rules are tested with a fake API.

import { ApiError } from "./api.ts";
import type { Route } from "./route.ts";
import {
  INITIAL_MODEL,
  actionExpired,
  adminDisabled,
  answerAccepted,
  applySessionState,
  refreshSucceeded,
  refreshUnauthorized,
  signOutWith,
  signedOut,
  type SessionModel,
  type SessionState,
} from "./session.ts";
import type { ApiCheck, ApiInstallation, ApiMonitor, ApiResult } from "./types.ts";

export interface AppData {
  monitors?: ApiMonitor[];
  /** When the monitors were last read. */
  updatedAt?: number;
  /** The last read failed: lost contact (status 0) or a server error. */
  error?: ApiError;
  /** Facts and limits; null when this Canary does not report them. */
  installation?: ApiInstallation | null;
  /** The monitor id of each check that was asked for and has not come back. */
  checking?: readonly string[];
  /**
   * By monitor id, the last check that was asked for, if it failed: nothing is
   * stored about it. It counts while the monitor is as it was then (`rev`).
   */
  failed?: Readonly<Record<string, { rev: string; result: ApiResult } | undefined>>;
}

export interface AppDeps {
  monitors(signal?: AbortSignal): Promise<ApiMonitor[]>;
  installation?(): Promise<ApiInstallation>;
  check?(id: string): Promise<ApiCheck>;
  signOut(): Promise<void>;
  /** The reason in the page's words for a failed sign-out. */
  describe(error: unknown): string;
}

export class AppController {
  model: SessionModel = INITIAL_MODEL;
  data: AppData = {};
  private busy = false;
  private queued = false;
  /** Counts what was put into or taken out of the list here. */
  private changes = 0;
  private seq = 0;
  /** By monitor id, how many checks were asked for: an older one that comes back late says nothing about the last. */
  private readonly asked: Record<string, number> = {};
  private controller?: AbortController;
  private route: Route = { page: "monitors" };
  onChange?: () => void;
  private readonly deps: AppDeps;

  constructor(deps: AppDeps) {
    this.deps = deps;
  }

  setRoute(route: Route): void {
    this.route = route;
  }

  private notify(): void {
    this.onChange?.();
  }

  /**
   * Apply a session state. Signing out (or the token being disabled) moves the
   * epoch on, aborts the request in flight and clears the page's data, so
   * nothing from before the sign-out can come back on screen.
   */
  applySession(next: SessionState): void {
    const { model, cleared } = applySessionState(this.model, next);
    this.model = model;
    if (cleared) {
      this.controller?.abort();
      this.controller = undefined;
      this.busy = false;
      this.queued = false;
      this.seq++;
      this.data = {};
    }
    this.notify();
  }

  /**
   * Read the monitors. A request asked for while one is running is queued and
   * runs as soon as it finishes; signing out aborts the running one, so a
   * sign-in afterwards starts at once instead of waiting for it.
   */
  async refresh(): Promise<void> {
    if (this.busy) {
      this.queued = true;
      return;
    }
    this.busy = true;
    const id = ++this.seq;
    const startedAt = this.model.epoch;
    const changes = this.changes;
    const controller = new AbortController();
    this.controller = controller;
    try {
      const monitors = await this.deps.monitors(controller.signal);
      // A slow answer that arrives after signing out must never bring the list back.
      if (!answerAccepted(this.model, startedAt)) return;
      this.applySession(refreshSucceeded());
      // A list read before a monitor was changed here would undo the change on screen: read again.
      if (changes !== this.changes) {
        this.queued = true;
        return;
      }
      this.data = { ...this.data, monitors, updatedAt: Date.now(), error: undefined };
      this.notify();
    } catch (error) {
      // A request that was cancelled (signing out) is not an error to show; nor is any answer from before a sign-out.
      if (!answerAccepted(this.model, startedAt)) return;
      if (error instanceof ApiError && error.code === "aborted") return;
      if (error instanceof ApiError && error.status === 401) {
        // A refresh never replaces an open form: sign in again in a dialog over
        // it. On any address opened or reloaded while signed out, show the sign-in page.
        this.applySession(refreshUnauthorized(this.model.state, this.route));
      } else if (error instanceof ApiError && error.code === "admin_disabled") this.applySession(adminDisabled());
      else {
        this.data = { ...this.data, error: error instanceof ApiError ? error : new ApiError(0, "offline", String(error)) };
        this.notify();
      }
    } finally {
      // Only the refresh that is still the current one may release the busy flag;
      // an aborted request from before a sign-out must not disturb the new one.
      if (this.seq === id) {
        this.controller = undefined;
        this.busy = false;
        if (this.queued) {
          this.queued = false;
          void this.refresh();
        }
      }
    }
  }

  loadInstallation(): void {
    if (!this.deps.installation) return;
    const startedAt = this.model.epoch;
    this.deps.installation().then(
      (installation) => {
        if (!answerAccepted(this.model, startedAt)) return;
        this.data = { ...this.data, installation };
        this.notify();
      },
      (error: unknown) => {
        // An older Canary has no such route: leave its parts out.
        if (error instanceof ApiError && error.status === 404 && answerAccepted(this.model, startedAt)) {
          this.data = { ...this.data, installation: null };
          this.notify();
        }
      },
    );
  }

  /** Sign out. Returns why it failed, or undefined when signed out; a failure keeps the session and data. */
  async signOut(): Promise<string | undefined> {
    const failed = await signOutWith(() => this.deps.signOut(), this.deps.describe);
    if (failed) return failed;
    this.applySession(signedOut());
    return undefined;
  }

  sessionExpired(): void {
    this.applySession(actionExpired(this.model.state));
  }

  setData(patch: Partial<AppData>): void {
    this.data = { ...this.data, ...patch };
    this.notify();
  }

  put(m: ApiMonitor): void {
    const monitors = this.data.monitors?.some((x) => x.id === m.id) ? this.data.monitors.map((x) => (x.id === m.id ? m : x)) : [...(this.data.monitors ?? []), m];
    this.changes++;
    this.setData({ monitors });
  }

  /**
   * Check a monitor now and show its result. The answer is newer than what was
   * shown when it was asked for. If the page shows something else by now,
   * nobody can tell which is newer, and only the list read behind it counts.
   */
  async check(id: string): Promise<ApiCheck> {
    const startedAt = this.model.epoch;
    const shownRev = () => this.data.monitors?.find((x) => x.id === id)?.rev;
    const before = shownRev();
    const turn = (this.asked[id] = (this.asked[id] ?? 0) + 1);
    this.setData({ checking: [...(this.data.checking ?? []), id], failed: { ...this.data.failed, [id]: undefined } });
    try {
      const checked = await this.deps.check!(id);
      const { result, monitor } = checked;
      if (answerAccepted(this.model, startedAt)) {
        if (before !== undefined && shownRev() === before) this.put(monitor);
        if (result?.status === "down" && this.asked[id] === turn) this.setData({ failed: { ...this.data.failed, [id]: { rev: monitor.rev, result } } });
      }
      return checked;
    } finally {
      if (answerAccepted(this.model, startedAt)) {
        const checking = [...(this.data.checking ?? [])];
        checking.splice(checking.indexOf(id), 1);
        this.setData({ checking });
        void this.refresh();
      }
    }
  }

  drop(id: string): void {
    this.changes++;
    this.setData({ monitors: this.data.monitors?.filter((x) => x.id !== id) });
  }
}
