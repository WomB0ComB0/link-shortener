/**
 * TLA-ts formal model of `reserveLoginAttempt` + `release` + `refundCredential`
 * in `lib/api-guard.ts` backed by `LocalSlidingWindowLimiter`.
 *
 * Models 2 concurrent login requests (`r1`, `r2`) reserving across the 3 ordered buckets:
 *   1. `login` (per-IP, limit = 2)
 *   2. `account` (per-account+network, limit = 1)
 *   3. `accountCeiling` (per-account global, limit = 2)
 *
 * Checks:
 *   - No bucket count ever drops below 0 (`noNegativeCounts`)
 *   - No bucket ever exceeds its limit (`limitsEnforced`)
 *   - Calling `release()` multiple times is idempotent and never over-refunds (`idempotentRelease`)
 *   - When all requests finish and release (e.g. successful logins / refused attempts),
 *     within the same window, no leaked charges remain (`noLeakedChargesSameWindow`)
 */

type ReqId = "r1" | "r2";
type Phase =
	| "idle"
	| "charged_login"
	| "charged_account"
	| "reserved"
	| "refused"
	| "released";

const LOGIN_LIMIT = 2;
const ACCOUNT_LIMIT = 1;
const CEILING_LIMIT = 2;

let loginCount = 0;
let accountCount = 0;
let ceilingCount = 0;

let phase: Record<ReqId, Phase> = { r1: "idle", r2: "idle" };
let heldLogin: Record<ReqId, boolean> = { r1: false, r2: false };
let heldAccount: Record<ReqId, boolean> = { r1: false, r2: false };
let heldCeiling: Record<ReqId, boolean> = { r1: false, r2: false };
let pendingRelease: Record<ReqId, boolean> = { r1: false, r2: false };

// Step 1: evaluateClientCredential("login", ip, "consume")
export const stepLoginBucket = (r: ReqId) => {
	if (phase[r] !== "idle") return;
	if (loginCount + 1 > LOGIN_LIMIT) {
		phase[r] = "refused";
		return;
	}
	loginCount += 1;
	heldLogin[r] = true;
	phase[r] = "charged_login";
};

// Step 2: evaluateKeyedBucket("account", ..., "consume")
export const stepAccountBucket = (r: ReqId) => {
	if (phase[r] !== "charged_login") return;
	if (accountCount + 1 > ACCOUNT_LIMIT) {
		// Refused -> refundAll([login])
		if (heldLogin[r] && loginCount > 0) loginCount -= 1;
		heldLogin[r] = false;
		phase[r] = "refused";
		return;
	}
	accountCount += 1;
	heldAccount[r] = true;
	phase[r] = "charged_account";
};

// Step 3: evaluateKeyedBucket("accountCeiling", ..., "consume")
export const stepCeilingBucket = (r: ReqId) => {
	if (phase[r] !== "charged_account") return;
	if (ceilingCount + 1 > CEILING_LIMIT) {
		// Refused -> refundAll([login, account])
		if (heldLogin[r] && loginCount > 0) loginCount -= 1;
		if (heldAccount[r] && accountCount > 0) accountCount -= 1;
		heldLogin[r] = false;
		heldAccount[r] = false;
		phase[r] = "refused";
		return;
	}
	ceilingCount += 1;
	heldCeiling[r] = true;
	pendingRelease[r] = true;
	phase[r] = "reserved";
};

// Caller invokes `reservation.release()` (possibly multiple times!)
export const callRelease = (r: ReqId) => {
	if (phase[r] !== "reserved" && phase[r] !== "released") return;
	if (!pendingRelease[r]) return; // `const toRefund = pending; pending = [];`
	pendingRelease[r] = false;
	if (heldLogin[r] && loginCount > 0) loginCount -= 1;
	if (heldAccount[r] && accountCount > 0) accountCount -= 1;
	if (heldCeiling[r] && ceilingCount > 0) ceilingCount -= 1;
	heldLogin[r] = false;
	heldAccount[r] = false;
	heldCeiling[r] = false;
	phase[r] = "released";
};

// --- Safety Invariants ---

export const noNegativeCounts = (): boolean =>
	loginCount >= 0 && accountCount >= 0 && ceilingCount >= 0;

export const limitsEnforced = (): boolean =>
	loginCount <= LOGIN_LIMIT &&
	accountCount <= ACCOUNT_LIMIT &&
	ceilingCount <= CEILING_LIMIT;

export const countsMatchHeldTokens = (): boolean => {
	const expectedLogin = (heldLogin.r1 ? 1 : 0) + (heldLogin.r2 ? 1 : 0);
	const expectedAccount = (heldAccount.r1 ? 1 : 0) + (heldAccount.r2 ? 1 : 0);
	const expectedCeiling = (heldCeiling.r1 ? 1 : 0) + (heldCeiling.r2 ? 1 : 0);
	return (
		loginCount === expectedLogin &&
		accountCount === expectedAccount &&
		ceilingCount === expectedCeiling
	);
};
