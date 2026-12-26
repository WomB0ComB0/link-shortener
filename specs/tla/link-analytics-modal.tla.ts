/**
 * TLA-ts formal model (POST-FIX) of `app/composables/use-link-analytics.ts`
 * (`LinkAnalytics.vue` modal lifecycle).
 *
 * Post-fix:
 *   - Every `load(linkId)` increments `requestSeq` and captures `(seq, linkId)`.
 *   - `reset()` on modal close increments `requestSeq` and clears state.
 *   - Completions commit `analytics` / `error` / `loading = false` ONLY when
 *     `seq === requestSeq && activeLinkId === linkId`.
 */

type LinkId = "none" | "A" | "B";
type Flight = "idle" | "in_flight" | "done";

export let openLink: LinkId = "A";
export let shownAnalyticsFor: LinkId = "none";
export let loading = false;
export let requestSeq = 0;

export let fetchA: Flight = "idle";
export let fetchASeq = 0;
export let fetchB: Flight = "idle";
export let fetchBSeq = 0;
export let wrongLinkAnalyticsShown = false;
export let loadingClearedWhileBInFlight = false;

export function startFetchA() {
	if (fetchA !== "idle" || openLink !== "A") return;
	requestSeq += 1;
	fetchA = "in_flight";
	fetchASeq = requestSeq;
	loading = true;
}

export function switchModalToB() {
	if (openLink !== "A") return;
	requestSeq += 1;
	openLink = "B";
	fetchB = "in_flight";
	fetchBSeq = requestSeq;
	loading = true;
	shownAnalyticsFor = "none";
}

export function closeModal() {
	if (openLink === "none") return;
	requestSeq += 1;
	openLink = "none";
	loading = false;
	shownAnalyticsFor = "none";
}

export function finishFetchA() {
	if (fetchA !== "in_flight") return;
	if (fetchASeq === requestSeq && openLink === "A") {
		shownAnalyticsFor = "A";
		if (openLink !== "A") {
			wrongLinkAnalyticsShown = true;
		}
		if (fetchB === "in_flight") {
			loadingClearedWhileBInFlight = true;
		}
		loading = false;
	}
	fetchA = "done";
}

export function finishFetchB() {
	if (fetchB !== "in_flight") return;
	if (fetchBSeq === requestSeq && openLink === "B") {
		shownAnalyticsFor = "B";
		loading = false;
	}
	fetchB = "done";
}

export const noCrossLinkAnalyticsLeak = () => !wrongLinkAnalyticsShown;
export const noPrematureLoadingClear = () => !loadingClearedWhileBInFlight;
export const shownMatchesOpenLink = () =>
	shownAnalyticsFor === "none" || shownAnalyticsFor === openLink;
