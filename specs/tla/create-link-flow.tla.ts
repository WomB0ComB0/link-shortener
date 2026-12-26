/**
 * TLA-ts formal model (POST-FIX) of `app/pages/create.vue`:
 * single-attempt `POST /api/links/create` (`retries: 0`) and sequenced
 * `fetchRecentLinks()` (`recentFetchSeq`) preventing stale mount fetches from
 * clobbering post-create results or clearing `loadingRecent` early.
 */

type Phase = "idle" | "in_flight" | "done";

export let serverCreatedLinks = 0;
export let createPhase: Phase = "idle";

export let recentFetchSeq = 0;
export let mountFetch: Phase = "idle";
export let mountFetchSeq = 0;
export let postCreateFetch: Phase = "idle";
export let postCreateFetchSeq = 0;
export let uiHasNewLinkInRecent = false;
export let loadingRecent = false;
export let staleRecentClobberedNewLink = false;

export function startMountFetch() {
	if (mountFetch !== "idle" || createPhase !== "idle") return;
	recentFetchSeq += 1;
	mountFetch = "in_flight";
	mountFetchSeq = recentFetchSeq;
	loadingRecent = true;
}

export function startCreate() {
	if (createPhase !== "idle") return;
	createPhase = "in_flight";
}

export function finishCreateAndReloadRecent() {
	if (createPhase !== "in_flight") return;
	// Post-fix: retries: 0 => at most 1 POST /api/links/create per submit
	serverCreatedLinks += 1;
	createPhase = "done";
	recentFetchSeq += 1;
	postCreateFetch = "in_flight";
	postCreateFetchSeq = recentFetchSeq;
	loadingRecent = true;
}

export function finishPostCreateFetch() {
	if (postCreateFetch !== "in_flight") return;
	if (postCreateFetchSeq === recentFetchSeq) {
		uiHasNewLinkInRecent = true;
		loadingRecent = false;
	}
	postCreateFetch = "done";
}

export function finishMountFetch() {
	if (mountFetch !== "in_flight") return;
	if (mountFetchSeq === recentFetchSeq) {
		if (uiHasNewLinkInRecent) {
			staleRecentClobberedNewLink = true;
		}
		uiHasNewLinkInRecent = false;
		loadingRecent = false;
	}
	mountFetch = "done";
}

export const atMostOneLinkCreated = () => serverCreatedLinks <= 1;
export const noStaleRecentClobber = () => !staleRecentClobberedNewLink;
export const loadingStaysTrueWhilePostCreateInFlight = () =>
	!(postCreateFetch === "in_flight" && !loadingRecent);
