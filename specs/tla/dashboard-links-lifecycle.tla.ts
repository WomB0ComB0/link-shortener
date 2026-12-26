/**
 * TLA-ts formal model (POST-FIX) of dashboard links lifecycle in
 * `app/composables/use-user-links.ts` (`fetchUserLinks`, `applyUpdated`, `applyDeleted`,
 * `clearForLogout`, `toggleActive`).
 *
 * Post-fix:
 *   - `fetchSeq` increments on every `fetchUserLinks()` and `clearForLogout()`.
 *   - `mutationEpoch` increments on every local mutation (`applyUpdated`, `applyDeleted`,
 *     visibility toggle, `clearForLogout`).
 *   - `fetchUserLinks()` discards responses if `seq !== fetchSeq || startEpoch !== mutationEpoch || !signedIn`.
 */

type Phase = "idle" | "in_flight" | "done";

export let signedIn = true;
export let serverLinkExists = true;
export let uiLinkExists = true;

export let fetchSeq = 0;
export let mutationEpoch = 0;

export let fetchPhase: Phase = "idle";
export let fetchStartSeq = 0;
export let fetchStartEpoch = 0;
export let fetchSnapshotExists = true;
export let deleteDone = false;

export function startFetch() {
	if (fetchPhase !== "idle" || !signedIn) return;
	fetchSeq += 1;
	fetchPhase = "in_flight";
	fetchStartSeq = fetchSeq;
	fetchStartEpoch = mutationEpoch;
	fetchSnapshotExists = serverLinkExists;
}

export function deleteLink() {
	if (deleteDone || !signedIn) return;
	serverLinkExists = false;
	uiLinkExists = false;
	mutationEpoch += 1;
	deleteDone = true;
}

export function logout() {
	if (!signedIn) return;
	signedIn = false;
	uiLinkExists = false;
	fetchSeq += 1;
	mutationEpoch += 1;
}

export function finishFetch() {
	if (fetchPhase !== "in_flight") return;
	if (
		signedIn &&
		fetchStartSeq === fetchSeq &&
		fetchStartEpoch === mutationEpoch
	) {
		uiLinkExists = fetchSnapshotExists;
	}
	fetchPhase = "done";
}

export const noLinksVisibleAfterLogout = () => !(!signedIn && uiLinkExists);
export const noStaleFetchResurrectsDeletedLink = () =>
	!(deleteDone && uiLinkExists);
