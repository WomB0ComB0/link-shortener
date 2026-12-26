/**
 * TLA-ts formal model (POST-FIX) for API key lifecycle state in
 * `app/composables/use-api-keys.ts` (`fetchApiKeys`, `createApiKey`, `revokeKey`).
 *
 * Post-fix:
 *   - `fetchApiKeys` captures `fetchSeq` + `mutationEpoch` before awaiting and discards
 *     stale snapshots if a newer fetch or any mutation (`createApiKey` / `revokeKey`)
 *     occurred while the list request was in flight.
 *   - `createApiKey` enforces an in-flight `creating` guard and `retries: 0` so a single
 *     submission creates at most one key on the server.
 *   - `revokeKey` enforces a per-key `revokingIds` guard and `retries: 0`, and treats a
 *     404 response ("already revoked") as converged (`is_active: false`) so UI never stays
 *     stuck showing an active badge for a revoked key.
 */

type Phase = "idle" | "in_flight" | "done";

export let serverK1Active = true;
export let serverCreatedCount = 0;
export let uiK1Active = true;
export let uiHasK2WithFullKey = false;

export let fetchSeq = 0;
export let mutationEpoch = 0;

export let fetchPhase: Phase = "idle";
export let fetchStartSeq = 0;
export let fetchStartMutationEpoch = 0;
export let fetchSnapshotK1Active = true;

export let createPhase: Phase = "idle";
export let revokePhase: Phase = "idle";

export function startFetch() {
	if (fetchPhase !== "idle") return;
	fetchSeq += 1;
	fetchPhase = "in_flight";
	fetchStartSeq = fetchSeq;
	fetchStartMutationEpoch = mutationEpoch;
	fetchSnapshotK1Active = serverK1Active;
}

export function finishFetch() {
	if (fetchPhase !== "in_flight") return;
	// Post-fix: only commit snapshot if no newer fetch or mutation ran in between
	if (fetchStartSeq === fetchSeq && fetchStartMutationEpoch === mutationEpoch) {
		uiK1Active = fetchSnapshotK1Active;
	}
	fetchPhase = "done";
}

export function startCreate() {
	if (createPhase !== "idle") return;
	createPhase = "in_flight";
}

export function finishCreate() {
	if (createPhase !== "in_flight") return;
	// Post-fix: in-flight creating guard + retries: 0 => at most 1 key created
	serverCreatedCount += 1;
	mutationEpoch += 1;
	uiHasK2WithFullKey = true;
	createPhase = "done";
}

export function startRevoke() {
	if (revokePhase !== "idle" || !uiK1Active) return;
	revokePhase = "in_flight";
}

export function finishRevokeOk() {
	if (revokePhase !== "in_flight" || !serverK1Active) return;
	serverK1Active = false;
	mutationEpoch += 1;
	uiK1Active = false;
	revokePhase = "done";
}

// Even if another tab revoked k1 first and this request receives 404, UI converges to revoked
export function externalRevokeThen404() {
	if (revokePhase !== "in_flight" || !serverK1Active) return;
	serverK1Active = false;
	mutationEpoch += 1;
	uiK1Active = false;
	revokePhase = "done";
}

export const noDuplicateKeyCreation = () => serverCreatedCount <= 1;
export const noRevokeRetryDesync = () =>
	!(revokePhase === "done" && !serverK1Active && uiK1Active);
export const noStaleFetchClobbersNewKey = () =>
	!(fetchPhase === "done" && createPhase === "done" && !uiHasK2WithFullKey);
export const noStaleFetchRevivesRevokedKey = () =>
	!(fetchPhase === "done" && revokePhase === "done" && !serverK1Active && uiK1Active);
