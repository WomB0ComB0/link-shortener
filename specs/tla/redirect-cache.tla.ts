/**
 * TLA-ts formal model of the fixed `server/cache/redirect-cache.ts` interacting with
 * `POST /api/links/create`, `PATCH /api/links/update`, and `DELETE /api/links/delete`.
 *
 * Stress-tests 2 concurrent read flights (`f1`, `f2`) — including detached flights after
 * invalidation — plus fire-and-forget `redis.set` writes and overlapping invalidations
 * (`activeInvalidations` refcount up to 2).
 *
 * Invariants are UNCHANGED from the buggy model (never weakened):
 *   - `l1ConsistentWhenQuiescent`
 *   - `l2ConsistentWhenQuiescent`
 */

type LinkVal = "absent" | "v1" | "v2" | "paused";
type CacheSlot = "empty" | LinkVal;
type FlightId = "f1" | "f2";
type FlightPhase = "idle" | "l2_read" | "l2_hit" | "db_read" | "db_done";
type WriterId = "w1" | "w2";
type WriterPhase = "idle" | "wait_l2_sets" | "inv_l2";

let db: LinkVal = "v1";
let l1: CacheSlot = "empty";
let l2: CacheSlot = "empty";

// Active `inFlight` single-flight leader (`"none"` or which flight slot currently leads)
let leader: "none" | FlightId = "none";

// Per-flight state (`activeFlights` + `FlightToken.invalidated`)
let fPhase: Record<FlightId, FlightPhase> = { f1: "idle", f2: "idle" };
let fVal: Record<FlightId, CacheSlot> = { f1: "empty", f2: "empty" };
let fInvalidated: Record<FlightId, boolean> = { f1: false, f2: false };

// Fire-and-forget `redis.set` writes (`pendingL2Sets`), one slot per flight
let pendingL2Set: Record<FlightId, CacheSlot> = { f1: "empty", f2: "empty" };

// Concurrent writers + `activeInvalidations` refcount
let wPhase: Record<WriterId, WriterPhase> = { w1: "idle", w2: "idle" };
let activeInvalidations = 0;

function hasAnyPendingL2Set(): boolean {
	return pendingL2Set.f1 !== "empty" || pendingL2Set.f2 !== "empty";
}

function canPopulate(f: FlightId): boolean {
	return !fInvalidated[f] && activeInvalidations === 0;
}

// --- Reader (`RedirectCache.resolve` / `fetchThrough`) ---

export const startResolveMissL1 = (f: FlightId) => {
	// Skip L1 when `activeInvalidations > 0`; otherwise only miss if `l1 === "empty"`
	if (activeInvalidations === 0 && l1 !== "empty") return;
	// Single-flight coalescing: only start a new flight if there is no active leader
	if (leader !== "none") return;
	if (fPhase[f] !== "idle") return;
	// Wait for previous L2 set from same flight slot to clear before reusing slot
	if (pendingL2Set[f] !== "empty") return;

	leader = f;
	fInvalidated[f] = false;
	fVal[f] = "empty";
	// `fetchThrough`: only read L2 if `canPopulateCache()` is true; else go straight to DB
	if (canPopulate(f)) {
		fPhase[f] = "l2_read";
	} else {
		fPhase[f] = "db_read";
	}
};

export const flightReadL2 = (f: FlightId) => {
	if (fPhase[f] !== "l2_read") return;
	if (l2 !== "empty") {
		fVal[f] = l2;
		fPhase[f] = "l2_hit";
	} else {
		fPhase[f] = "db_read";
	}
};

export const flightFinishL2Hit = (f: FlightId) => {
	if (fPhase[f] !== "l2_hit") return;
	if (canPopulate(f)) {
		l1 = fVal[f];
	}
	if (leader === f) leader = "none";
	fPhase[f] = "idle";
	fVal[f] = "empty";
	fInvalidated[f] = false;
};

export const flightReadDb = (f: FlightId) => {
	if (fPhase[f] !== "db_read") return;
	fVal[f] = db;
	fPhase[f] = "db_done";
};

export const flightFinishDb = (f: FlightId) => {
	if (fPhase[f] !== "db_done") return;
	if (canPopulate(f)) {
		l1 = fVal[f];
		// Tracked fire-and-forget `redis.set(...)`
		pendingL2Set[f] = fVal[f];
	}
	if (leader === f) leader = "none";
	fPhase[f] = "idle";
	fVal[f] = "empty";
	fInvalidated[f] = false;
};

export const pendingL2SetCommits = (f: FlightId) => {
	if (pendingL2Set[f] === "empty") return;
	l2 = pendingL2Set[f];
	pendingL2Set[f] = "empty";
};

// --- L1 TTL expiry ---

export const expireL1 = () => {
	if (l1 === "empty") return;
	l1 = "empty";
};

// --- Writers (`create` / `update` / `delete` + `invalidate`) ---

export const writeDbAndStartInvalidate = (w: WriterId, nextVal: LinkVal) => {
	if (wPhase[w] !== "idle") return;
	if (nextVal === db) return;
	db = nextVal;

	// Synchronous prefix of `invalidate()`:
	activeInvalidations += 1;
	l1 = "empty";
	leader = "none"; // `this.inFlight.delete(code)`
	if (fPhase.f1 !== "idle") fInvalidated.f1 = true;
	if (fPhase.f2 !== "idle") fInvalidated.f2 = true;

	// Wait for any already-dispatched `pendingL2Sets` before `redis.del`
	if (hasAnyPendingL2Set()) {
		wPhase[w] = "wait_l2_sets";
	} else {
		wPhase[w] = "inv_l2";
	}
};

export const advanceInvalidateAfterL2Sets = (w: WriterId) => {
	if (wPhase[w] !== "wait_l2_sets") return;
	// `await Promise.allSettled(pendingSets)` completes once pending sets settle
	if (hasAnyPendingL2Set()) return;
	wPhase[w] = "inv_l2";
};

export const finishInvalidateL2 = (w: WriterId) => {
	if (wPhase[w] !== "inv_l2") return;
	l2 = "empty";
	wPhase[w] = "idle";
	activeInvalidations -= 1;
};

// --- Safety Invariants (IDENTICAL to pre-fix model!) ---

export const l1ConsistentWhenQuiescent = (): boolean => {
	if (
		wPhase.w1 !== "idle" ||
		wPhase.w2 !== "idle" ||
		fPhase.f1 !== "idle" ||
		fPhase.f2 !== "idle" ||
		hasAnyPendingL2Set()
	) {
		return true;
	}
	return l1 === "empty" || l1 === db;
};

export const l2ConsistentWhenQuiescent = (): boolean => {
	if (
		wPhase.w1 !== "idle" ||
		wPhase.w2 !== "idle" ||
		fPhase.f1 !== "idle" ||
		fPhase.f2 !== "idle" ||
		hasAnyPendingL2Set()
	) {
		return true;
	}
	return l2 === "empty" || l2 === db;
};
