/**
 * TLA-ts formal model of the fixed `app/composables/use-auth.ts` (`useAuth`).
 *
 * Models monotonic `authEpoch` (represented exactly without wraparound as
 * `refreshInvalidated`, set whenever `setSession` or `logout` advances `authEpoch`)
 * plus the `loggingOut` guard.
 *
 * Safety invariant `uiSessionMatchesServerWhenQuiescent` is IDENTICAL to the pre-fix model.
 */

type SessionUser = "none" | "u1";
type RefreshPhase = "idle" | "sent" | "resp_u1" | "resp_401" | "resp_err";
type LogoutPhase = "idle" | "sent";

// Server-side session truth (starts signed-in and synced)
let srvUser: SessionUser = "u1";

// Client `useAuth()` state
let uiUser: SessionUser = "u1";
let loggingOut = false;

let refreshPhase: RefreshPhase = "idle";
let refreshInvalidated = false;
let logoutPhase: LogoutPhase = "idle";

// --- `refreshUser()` ---

export const startRefreshUser = () => {
	if (refreshPhase !== "idle" || loggingOut) return;
	refreshInvalidated = false;
	refreshPhase = "sent";
};

export const serverProcessMe = (networkErr: boolean) => {
	if (refreshPhase !== "sent") return;
	if (networkErr) {
		refreshPhase = "resp_err";
	} else if (srvUser === "u1") {
		refreshPhase = "resp_u1";
	} else {
		refreshPhase = "resp_401";
	}
};

export const clientFinishRefreshUser = () => {
	if (
		refreshPhase !== "resp_u1" &&
		refreshPhase !== "resp_401" &&
		refreshPhase !== "resp_err"
	) {
		return;
	}
	if (!refreshInvalidated && !loggingOut) {
		if (refreshPhase === "resp_u1") {
			uiUser = "u1";
		} else if (refreshPhase === "resp_401") {
			uiUser = "none";
		}
	}
	refreshPhase = "idle";
	refreshInvalidated = false;
};

// --- `setSession(user)` (after login completes on server) ---

export const loginAndSetSession = () => {
	if (srvUser === "u1" || logoutPhase !== "idle") return;
	// `authEpoch.value += 1` invalidates any in-flight `refreshUser()`
	if (refreshPhase !== "idle") refreshInvalidated = true;
	srvUser = "u1";
	uiUser = "u1";
};

// --- `logout()` ---

export const startLogout = () => {
	if (logoutPhase !== "idle") return;
	if (uiUser === "none" && srvUser === "none") return;
	// `authEpoch.value += 1` invalidates any in-flight `refreshUser()`
	if (refreshPhase !== "idle") refreshInvalidated = true;
	loggingOut = true;
	uiUser = "none";
	logoutPhase = "sent";
};

export const finishLogoutOnServer = () => {
	if (logoutPhase !== "sent") return;
	srvUser = "none";
	loggingOut = false;
	logoutPhase = "idle";
};

// --- Safety Invariant (IDENTICAL to pre-fix model!) ---

export const uiSessionMatchesServerWhenQuiescent = (): boolean => {
	if (refreshPhase !== "idle" || logoutPhase !== "idle") return true;
	return uiUser === srvUser;
};
