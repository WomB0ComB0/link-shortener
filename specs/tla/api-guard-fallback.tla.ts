/**
 * TLA-ts formal model of the fixed `lib/api-guard.ts` local fallback +
 * `lib/local-fallback-limiter.ts` across window boundaries under concurrent Redis timeouts.
 *
 * Actions and invariants are IDENTICAL to the pre-fix model (`api-guard.ts` now passes
 * fresh `now()` on fallback after `await`, and `rollWindow` never regresses backwards).
 */

type ReqId = "r1" | "r2";
type ReqPhase = "idle" | "awaiting_redis";

const LIMIT = 2;

let clock: 0 | 1 = 0;

let reqPhase: Record<ReqId, ReqPhase> = { r1: "idle", r2: "idle" };
let reqStartedWindow: Record<ReqId, 0 | 1> = { r1: 0, r2: 0 };

let bucketExists = false;
let bucketWindowStart: 0 | 1 = 0;
let bucketPrevCount = 0;
let bucketCurrCount = 0;

let allowedInWin1 = 0;
let maxBucketWindow: 0 | 1 = 0;

function rollAndConsume(callWindow: 0 | 1): boolean {
	let targetWindow: 0 | 1 = callWindow;
	let prev = 0;
	let curr = 0;
	if (bucketExists && callWindow <= bucketWindowStart) {
		targetWindow = bucketWindowStart;
		prev = bucketPrevCount;
		curr = bucketCurrCount;
	} else if (bucketExists && bucketWindowStart === callWindow - 1) {
		prev = bucketCurrCount;
		curr = 0;
	}

	const estimatedBefore = curr;
	if (estimatedBefore + 1 > LIMIT) {
		bucketExists = true;
		bucketWindowStart = targetWindow;
		if (targetWindow > maxBucketWindow) maxBucketWindow = targetWindow;
		bucketPrevCount = prev;
		bucketCurrCount = curr;
		return false;
	}

	bucketExists = true;
	bucketWindowStart = targetWindow;
	if (targetWindow > maxBucketWindow) maxBucketWindow = targetWindow;
	bucketPrevCount = prev;
	bucketCurrCount = curr + 1;
	return true;
}

export const tickToWindow1 = () => {
	if (clock === 1) return;
	clock = 1;
};

export const startRedisCall = (r: ReqId) => {
	if (reqPhase[r] !== "idle") return;
	reqPhase[r] = "awaiting_redis";
	reqStartedWindow[r] = clock;
};

export const redisTimesOutAndFallback = (r: ReqId) => {
	if (reqPhase[r] !== "awaiting_redis") return;
	// Fixed `lib/api-guard.ts`: passes fresh `now()` (`clock`) on fallback after timeout
	const ok = rollAndConsume(clock);
	if (ok && clock === 1) {
		allowedInWin1 += 1;
	}
	reqPhase[r] = "idle";
};

export const circuitOpenLocalFallback = () => {
	const ok = rollAndConsume(clock);
	if (ok && clock === 1) {
		allowedInWin1 += 1;
	}
};

// --- Safety Invariants (IDENTICAL to pre-fix model!) ---

export const bucketWindowNeverRegresses = (): boolean =>
	!bucketExists || bucketWindowStart >= maxBucketWindow;

export const window1LimitNotExceeded = (): boolean => allowedInWin1 <= LIMIT;
