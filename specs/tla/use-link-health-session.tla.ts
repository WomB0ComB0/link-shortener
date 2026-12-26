/**
 * TLA-ts formal model of `app/composables/use-link-health.ts` (`useLinkHealth`, post-fix)
 * across account logout and user switch (`uA -> none -> uB`).
 *
 * Models:
 *   - Two users (`uA`, `uB`) plus signed-out (`none`)
 *   - Two `scope=all` fetch flights (`f1`, `f2`)
 *   - User-isolated `privateOwnerId`, `scopeEpoch.all`, and `inFlightOwner.all`
 *
 * Safety invariants:
 *   1. `noCrossUserPrivateEntries`: When signed out (`none`) or signed in as `uB`, private
 *      link-health entries belonging to `uA` are never visible.
 *   2. `noCrossUserCoalesce`: A `scope=all` load started by `uB` never coalesces onto
 *      an in-flight `scope=all` request started by `uA`.
 */

type User = 'none' | 'uA' | 'uB';
type FlightId = 'f1' | 'f2';
type FlightPhase = 'idle' | 'in_flight' | 'done';

export let currentUser: User = 'uA';
export let privateOwnerId: User = 'none';
export let storedPrivateOwner: User = 'none';
export let loadedAll = false;
export let scopeEpochAll = 0;
export let inFlightAll: FlightId | 'none' = 'none';
export let inFlightOwnerAll: User = 'none';
export let crossUserCoalesced = false;

export let phase: Record<FlightId, FlightPhase> = { f1: 'idle', f2: 'idle' };
export let flightOwner: Record<FlightId, User> = { f1: 'none', f2: 'none' };
export let flightEpoch: Record<FlightId, number> = { f1: 0, f2: 0 };

const resetPrivate = (nextOwner: User) => {
  scopeEpochAll += 1;
  inFlightAll = 'none';
  inFlightOwnerAll = 'none';
  storedPrivateOwner = 'none';
  privateOwnerId = nextOwner;
  loadedAll = false;
};

export const signOut = () => {
  if (currentUser === 'none' || scopeEpochAll >= 5) return;
  currentUser = 'none';
  resetPrivate('none');
};

export const signInAsB = () => {
  if (currentUser === 'uB' || scopeEpochAll >= 5) return;
  currentUser = 'uB';
  resetPrivate('uB');
};

export const startLoadAll = (f: FlightId) => {
  if (phase[f] !== 'idle' || currentUser === 'none' || scopeEpochAll >= 5) return;
  if (privateOwnerId !== currentUser) {
    resetPrivate(currentUser);
  }
  if (loadedAll) return;
  if (inFlightAll !== 'none' && inFlightOwnerAll === currentUser) {
    if (flightOwner[inFlightAll] !== currentUser) {
      crossUserCoalesced = true;
    }
    return;
  }
  scopeEpochAll += 1;
  inFlightAll = f;
  inFlightOwnerAll = currentUser;
  phase[f] = 'in_flight';
  flightOwner[f] = currentUser;
  flightEpoch[f] = scopeEpochAll;
};

export const finishLoadAll = (f: FlightId) => {
  if (phase[f] !== 'in_flight') return;
  if (scopeEpochAll === flightEpoch[f] && currentUser === flightOwner[f]) {
    privateOwnerId = flightOwner[f];
    storedPrivateOwner = flightOwner[f];
    loadedAll = true;
  }
  if (inFlightAll === f) {
    inFlightAll = 'none';
    inFlightOwnerAll = 'none';
  }
  phase[f] = 'done';
};

// --- Safety Invariants ---

export const noCrossUserPrivateEntries = () => {
  // Computed `entries` only exposes `privateEntries` when `currentUser !== 'none' && privateOwnerId === currentUser`
  const visibleOwner =
    currentUser !== 'none' && privateOwnerId === currentUser ? storedPrivateOwner : 'none';
  return visibleOwner === 'none' || visibleOwner === currentUser;
};

export const noCrossUserCoalesce = () => !crossUserCoalesced;
