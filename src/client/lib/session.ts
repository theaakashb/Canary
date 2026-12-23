// The page's session state: signed in or not, the sign-in dialog over an open
// form, and whether the person cancelled that dialog for later refreshes.
// Kept as plain functions so the rules are tested without a browser.

import { onUnauthorized, type Route } from "./route.ts";

export type Auth = "unknown" | "in" | "out" | "unset";

export interface SessionState {
  auth: Auth;
  /** The sign-in dialog is open over an open form. */
  expired: boolean;
  /** The person pressed Cancel in that dialog: refreshes leave the form alone until they act. */
  dismissed: boolean;
}

export const INITIAL_SESSION: SessionState = { auth: "unknown", expired: false, dismissed: false };

/** A refresh succeeded: the person is signed in. */
export function refreshSucceeded(): SessionState {
  return { auth: "in", expired: false, dismissed: false };
}

/** A refresh got 401. Only a form already open (signed in) gets the dialog; any other address shows the sign-in page. */
export function refreshUnauthorized(s: SessionState, route: Route): SessionState {
  if (onUnauthorized(route, s.auth === "in") === "sign-in-dialog") {
    return { ...s, expired: s.expired || !s.dismissed };
  }
  return { auth: "out", expired: false, dismissed: false };
}

/** The API refused because Canary has no admin token configured. */
export function adminDisabled(): SessionState {
  return { auth: "unset", expired: false, dismissed: false };
}

/** An action (Save, Pause, opening Settings) got 401: sign in again in the dialog, keeping the open form. */
export function actionExpired(s: SessionState): SessionState {
  return { ...s, expired: true, dismissed: false };
}

/** Cancel in the sign-in dialog: close it and leave the form alone on later refreshes. */
export function dialogCancelled(s: SessionState): SessionState {
  return { ...s, expired: false, dismissed: true };
}

/** Signed in through the dialog: it closes and refreshes work again. */
export function dialogSignedIn(): SessionState {
  return { auth: "in", expired: false, dismissed: false };
}

/** Signed out: nothing from before may be shown. */
export function signedOut(): SessionState {
  return { auth: "out", expired: false, dismissed: false };
}

/**
 * Requests started before a sign-out must be ignored when they answer, so a
 * slow list cannot bring private data back on screen after signing out.
 */
export function nextEpoch(epoch: number): number {
  return epoch + 1;
}

export function isStaleAnswer(startedAt: number, epoch: number): boolean {
  return startedAt !== epoch;
}

/** The session state together with the epoch its requests belong to. */
export interface SessionModel {
  state: SessionState;
  epoch: number;
}

export const INITIAL_MODEL: SessionModel = { state: INITIAL_SESSION, epoch: 0 };

/**
 * Apply a new session state. Signing out (or the token being disabled) moves
 * the epoch on and clears the page's data, so answers to requests that started
 * before it are dropped.
 */
export function applySessionState(model: SessionModel, next: SessionState): { model: SessionModel; cleared: boolean } {
  const cleared = next.auth !== model.state.auth && (next.auth === "out" || next.auth === "unset");
  return { model: { state: next, epoch: cleared ? nextEpoch(model.epoch) : model.epoch }, cleared };
}

/** Whether an answer to a request started in `startedAt` may still be shown. */
export function answerAccepted(model: SessionModel, startedAt: number): boolean {
  return !isStaleAnswer(startedAt, model.epoch);
}

/**
 * Sign out, reporting a failure instead of pretending it worked. Returns why
 * it failed, or undefined when signed out. A failure with no description still
 * gets a reason, so the page never shows an empty message.
 */
export async function signOutWith(request: () => Promise<void>, describe: (error: unknown) => string): Promise<string | undefined> {
  try {
    await request();
    return undefined;
  } catch (error) {
    return describe(error) || "Signing out failed. Check the connection and try again.";
  }
}
