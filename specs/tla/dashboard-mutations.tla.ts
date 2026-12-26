/**
 * TLA-ts formal model of the fixed concurrent link mutations in `app/pages/dashboard.vue`,
 * `app/composables/use-link-visibility.ts`, `app/components/LinksGrid.vue`,
 * `app/components/LinkEditModal.vue`, and `app/components/LinkDeleteModal.vue`.
 *
 * Models per-link mutual exclusion (`isLinkBusy()`) shared across all 4 mutation paths.
 * Safety invariant `uiMatchesServerWhenQuiescent` is IDENTICAL to the pre-fix model.
 */

type UrlVal = "u1" | "u2";
type OpPhase = "idle" | "sent" | "resp_ok" | "resp_err";

// Server state (Hasura/Postgres)
let srvExists = true;
let srvActive = true;
let srvPublic = false;
let srvUrl: UrlVal = "u1";

// Client UI state (`userLinks[0]`)
let uiExists = true;
let uiActive = true;
let uiPublic = false;
let uiUrl: UrlVal = "u1";

// 1. Visibility switch (`useLinkVisibility`)
let visPhase: OpPhase = "idle";
let visTarget = false;
let visPrev = false;
let visRespPublic = false;

// 2. Quick Pause/Resume (`handleToggleActive`)
let togglePhase: OpPhase = "idle";
let toggleTarget = false;
let toggleRespActive = true;
let toggleRespPublic = false;
let toggleRespUrl: UrlVal = "u1";

// 3. Edit Modal (`LinkEditModal`)
let editPhase: OpPhase = "idle";
let editTargetActive = true;
let editTargetPublic = false;
let editTargetUrl: UrlVal = "u1";
let editRespActive = true;
let editRespPublic = false;
let editRespUrl: UrlVal = "u1";

// 4. Delete Modal (`LinkDeleteModal`)
let deletePhase: OpPhase = "idle";

/** Shared per-link busy predicate (`busyLinkIds.has(id)` in `dashboard.vue` / `LinksGrid.vue`). */
function isLinkBusy(): boolean {
	return (
		visPhase !== "idle" ||
		togglePhase !== "idle" ||
		editPhase !== "idle" ||
		deletePhase !== "idle"
	);
}

// --- 1. Visibility toggle actions ---

export const startVisibilityToggle = () => {
	if (!uiExists || isLinkBusy()) return;
	visPrev = uiPublic;
	visTarget = !uiPublic;
	uiPublic = visTarget; // optimistic update
	visPhase = "sent";
};

export const serverProcessVisibility = (fail: boolean) => {
	if (visPhase !== "sent") return;
	if (fail || !srvExists) {
		visPhase = "resp_err";
		return;
	}
	srvPublic = visTarget;
	visRespPublic = srvPublic;
	visPhase = "resp_ok";
};

export const clientFinishVisibility = () => {
	if (visPhase === "resp_ok") {
		if (uiExists) {
			uiPublic = visRespPublic;
		}
		visPhase = "idle";
	} else if (visPhase === "resp_err") {
		if (uiExists) {
			uiPublic = visPrev;
		}
		visPhase = "idle";
	}
};

// --- 2. Quick Pause/Resume actions ---

export const startToggleActive = () => {
	if (!uiExists || isLinkBusy()) return;
	toggleTarget = !uiActive;
	togglePhase = "sent";
};

export const serverProcessToggleActive = (fail: boolean) => {
	if (togglePhase !== "sent") return;
	if (fail || !srvExists) {
		togglePhase = "resp_err";
		return;
	}
	srvActive = toggleTarget;
	toggleRespActive = srvActive;
	toggleRespPublic = srvPublic;
	toggleRespUrl = srvUrl;
	togglePhase = "resp_ok";
};

export const clientFinishToggleActive = () => {
	if (togglePhase === "resp_ok") {
		if (uiExists) {
			uiActive = toggleRespActive;
			uiPublic = toggleRespPublic;
			uiUrl = toggleRespUrl;
		}
		togglePhase = "idle";
	} else if (togglePhase === "resp_err") {
		togglePhase = "idle";
	}
};

// --- 3. Edit Modal actions ---

export const startEditModal = (nextPublic: boolean, nextUrl: UrlVal) => {
	if (!uiExists || isLinkBusy()) return;
	if (nextPublic === uiPublic && nextUrl === uiUrl) return;
	editTargetActive = uiActive;
	editTargetPublic = nextPublic;
	editTargetUrl = nextUrl;
	editPhase = "sent";
};

export const serverProcessEdit = (fail: boolean) => {
	if (editPhase !== "sent") return;
	if (fail || !srvExists) {
		editPhase = "resp_err";
		return;
	}
	srvActive = editTargetActive;
	srvPublic = editTargetPublic;
	srvUrl = editTargetUrl;
	editRespActive = srvActive;
	editRespPublic = srvPublic;
	editRespUrl = srvUrl;
	editPhase = "resp_ok";
};

export const clientFinishEdit = () => {
	if (editPhase === "resp_ok") {
		if (uiExists) {
			uiActive = editRespActive;
			uiPublic = editRespPublic;
			uiUrl = editRespUrl;
		}
		editPhase = "idle";
	} else if (editPhase === "resp_err") {
		editPhase = "idle";
	}
};

// --- 4. Delete Modal actions ---

export const startDeleteModal = () => {
	if (!uiExists || isLinkBusy()) return;
	deletePhase = "sent";
};

export const serverProcessDelete = (fail: boolean) => {
	if (deletePhase !== "sent") return;
	if (fail || !srvExists) {
		deletePhase = "resp_err";
		return;
	}
	srvExists = false;
	deletePhase = "resp_ok";
};

export const clientFinishDelete = () => {
	if (deletePhase === "resp_ok") {
		uiExists = false;
		deletePhase = "idle";
	} else if (deletePhase === "resp_err") {
		deletePhase = "idle";
	}
};

// --- Safety Invariant (IDENTICAL to pre-fix model!) ---

export const uiMatchesServerWhenQuiescent = (): boolean => {
	if (
		visPhase !== "idle" ||
		togglePhase !== "idle" ||
		editPhase !== "idle" ||
		deletePhase !== "idle"
	) {
		return true;
	}
	if (uiExists !== srvExists) return false;
	if (!srvExists) return true;
	return uiActive === srvActive && uiPublic === srvPublic && uiUrl === srvUrl;
};
