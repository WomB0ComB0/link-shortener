/**
 * Copyright 2026 Mike Odnis
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { computed } from "vue";
import { useFetcher } from "./use-fetcher";

export interface AuthUser {
	id: string;
	email: string;
	displayName?: string | null;
	photoUrl?: string | null;
	createdAt?: string;
}

function isClientRuntime(): boolean {
	return typeof import.meta.client === "boolean"
		? import.meta.client
		: typeof window !== "undefined";
}

export function useAuth() {
	const currentUser = useState<AuthUser | null>("auth_user", () => null);
	const sessionChecked = useState<boolean>("auth_checked", () => false);
	// The last session lookup failed for a reason other than 401 (network, 5xx)
	const sessionError = useState<boolean>("auth_check_failed", () => false);
	// Monotonic generation counter to discard stale `/api/auth/me` responses that
	// finish after a newer `setSession`, `logout`, or `refreshUser` call.
	const authEpoch = useState<number>("auth_epoch", () => 0);
	const loggingOut = useState<boolean>("auth_logging_out", () => false);
	const { get: fetchGet, post: fetchPost, FetcherError } = useFetcher();

	const isAuthenticated = computed(() => Boolean(currentUser.value));

	async function refreshUser(): Promise<AuthUser | null> {
		if (!isClientRuntime() || loggingOut.value) return currentUser.value;
		const epoch = ++authEpoch.value;

		try {
			const user = await fetchGet<AuthUser>("/api/auth/me", {
				retries: 0,
				timeout: 5000,
			});
			if (authEpoch.value !== epoch || loggingOut.value) {
				return currentUser.value;
			}
			currentUser.value = user;
			sessionChecked.value = true;
			sessionError.value = false;
			return user;
		} catch (err) {
			if (authEpoch.value !== epoch || loggingOut.value) {
				return currentUser.value;
			}
			if (err instanceof FetcherError && err.status === 401) {
				currentUser.value = null;
				sessionChecked.value = true;
				sessionError.value = false;
				return null;
			}
			// Network error or 5xx: whether the user is signed in is unknown, so keep the
			// current state and let the page offer a retry instead of "sign in"
			sessionError.value = true;
			return currentUser.value;
		}
	}

	async function syncFromStorage(): Promise<void> {
		if (!isClientRuntime()) return;
		// Purge any legacy client-side token from older sessions
		localStorage.removeItem("auth_token");
		if (!currentUser.value && !sessionChecked.value) {
			await refreshUser();
		}
	}

	function setSession(user: AuthUser | null): void {
		authEpoch.value += 1;
		currentUser.value = user;
		sessionChecked.value = true;
		sessionError.value = false;
		if (isClientRuntime()) {
			localStorage.removeItem("auth_token");
		}
	}

	async function logout(): Promise<void> {
		authEpoch.value += 1;
		loggingOut.value = true;
		currentUser.value = null;
		sessionChecked.value = true;
		sessionError.value = false;
		if (isClientRuntime()) {
			localStorage.removeItem("auth_token");
			try {
				await fetchPost("/api/auth/logout", {}, { retries: 0, timeout: 5000 });
			} catch {
				// Best-effort cookie clear
			} finally {
				loggingOut.value = false;
			}
		} else {
			loggingOut.value = false;
		}
	}

	return {
		currentUser,
		isAuthenticated,
		/** True once a session lookup has answered, signed in or not. */
		sessionChecked: computed(() => sessionChecked.value),
		/** True when the last session lookup failed without an answer (network, 5xx). */
		sessionError: computed(() => sessionError.value),
		syncFromStorage,
		refreshUser,
		setSession,
		logout,
	};
}
