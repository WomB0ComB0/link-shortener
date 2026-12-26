/**
 * TLA-ts formal model of `app/composables/use-link-health.ts` (`loadScope`).
 *
 * Models two concurrent fetches (`r1`, `r2`) for one scope when `force = true`
 * overlaps an existing in-flight fetch, verifying:
 *   1. `inFlightPointsToActive`: `inFlight` is never cleared prematurely by a superseded fetch.
 *   2. `neverRegressesFromV2ToV1`: once fresher `"v2"` data has been committed to `uiVal`,
 *      an older superseded `"v1"` response can never overwrite it back to `"v1"`.
 */

type ReqId = "r1" | "r2";
type Val = "empty" | "v1" | "v2";
type ReqPhase = "idle" | "sent" | "resp";

let srvVal: Val = "v1";
let uiVal: Val = "empty";
let sawV2 = false;

let inFlightLeader: "none" | ReqId = "none";
let phase: Record<ReqId, ReqPhase> = { r1: "idle", r2: "idle" };
let stale: Record<ReqId, boolean> = { r1: false, r2: false };
let respVal: Record<ReqId, Val> = { r1: "empty", r2: "empty" };

export const serverUpdatesHealth = () => {
	if (srvVal === "v2") return;
	srvVal = "v2";
};

export const startLoad = (r: ReqId, force: boolean) => {
	if (phase[r] !== "idle") return;
	if (!force && (uiVal !== "empty" || inFlightLeader !== "none")) return;
	if (phase.r1 !== "idle") stale.r1 = true;
	if (phase.r2 !== "idle") stale.r2 = true;
	phase[r] = "sent";
	stale[r] = false;
	respVal[r] = "empty";
	inFlightLeader = r;
};

export const serverResponds = (r: ReqId) => {
	if (phase[r] !== "sent") return;
	respVal[r] = srvVal;
	phase[r] = "resp";
};

export const clientFinishes = (r: ReqId) => {
	if (phase[r] !== "resp") return;
	if (!stale[r]) {
		uiVal = respVal[r];
		if (uiVal === "v2") sawV2 = true;
	}
	if (inFlightLeader === r) {
		inFlightLeader = "none";
	}
	phase[r] = "idle";
	stale[r] = false;
	respVal[r] = "empty";
};

// --- Safety Invariants ---

export const inFlightPointsToActive = (): boolean =>
	inFlightLeader === "none" || phase[inFlightLeader] !== "idle";

export const neverRegressesFromV2ToV1 = (): boolean => !sawV2 || uiVal === "v2";
