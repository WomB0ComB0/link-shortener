/**
 * TLA-ts formal model of `app/composables/use-auth.ts` (`logout`, `setSession`, `refreshUser`)
 * (post-fix: epoch-bound `logoutInFlightEpoch`).
 *
 * Models:
 *   - Two overlapping `logout()` calls (`lo1`, `lo2`)
 *   - `setSession(userB)` re-login while an older logout is in flight
 *   - `refreshUser()` calling `/api/auth/me`
 *
 * Safety invariants:
 *   1. `noLoggedOutResurrection`: While the latest intent is logged-out (`intent === 'out'`),
 *      `currentUser` stays `'none'`.
 *   2. `reloginNotBlockedByStaleLogout`: After `setSession(uB)`, an older in-flight logout
 *      never blocks `refreshUser()`.
 */

type User = 'none' | 'uA' | 'uB';
type LogoutId = 'lo1' | 'lo2';
type LogoutPhase = 'idle' | 'in_flight' | 'done';
type RefreshPhase = 'idle' | 'in_flight' | 'done';

export let currentUser: User = 'uA';
export let serverCookie: User = 'uA';
export let intent: 'in' | 'out' = 'in';
export let authEpoch = 0;
export let logoutInFlightEpoch = 0;

export let loPhase: Record<LogoutId, LogoutPhase> = { lo1: 'idle', lo2: 'idle' };
export let loEpoch: Record<LogoutId, number> = { lo1: 0, lo2: 0 };

export let refPhase: RefreshPhase = 'idle';
export let refEpoch = 0;
export let refSawUser: User = 'none';
export let refreshBlockedWhileSignedIn = false;

const isLoggingOut = () => logoutInFlightEpoch !== 0 && logoutInFlightEpoch === authEpoch;

// --- Actions ---

export const startLogout = (id: LogoutId) => {
  if (loPhase[id] !== 'idle') return;
  if (authEpoch >= 4) return;
  authEpoch += 1;
  logoutInFlightEpoch = authEpoch;
  currentUser = 'none';
  intent = 'out';
  loPhase[id] = 'in_flight';
  loEpoch[id] = authEpoch;
};

export const finishLogout = (id: LogoutId) => {
  if (loPhase[id] !== 'in_flight') return;
  if (loEpoch[id] === authEpoch) {
    serverCookie = 'none';
  }
  if (logoutInFlightEpoch === loEpoch[id]) {
    logoutInFlightEpoch = 0;
  }
  loPhase[id] = 'done';
};

export const setSessionB = () => {
  if (authEpoch >= 4) return;
  authEpoch += 1;
  logoutInFlightEpoch = 0;
  currentUser = 'uB';
  serverCookie = 'uB';
  intent = 'in';
};

export const startRefresh = () => {
  if (refPhase !== 'idle') return;
  if (isLoggingOut()) {
    if (intent === 'in') refreshBlockedWhileSignedIn = true;
    return;
  }
  if (authEpoch >= 4) return;
  authEpoch += 1;
  refEpoch = authEpoch;
  refSawUser = serverCookie;
  refPhase = 'in_flight';
};

export const finishRefresh = () => {
  if (refPhase !== 'in_flight') return;
  if (authEpoch === refEpoch && !isLoggingOut()) {
    currentUser = refSawUser;
  }
  refPhase = 'done';
};

// --- Safety Invariants ---

export const noLoggedOutResurrection = () => !(intent === 'out' && currentUser !== 'none');

export const reloginNotBlockedByStaleLogout = () => !refreshBlockedWhileSignedIn;
