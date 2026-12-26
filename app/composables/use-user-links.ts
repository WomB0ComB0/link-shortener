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

import { ref } from "vue";

export interface UserLinkRow {
	id: string;
	shortUrl: string;
	originalUrl: string;
	customAlias?: string | null;
	isActive?: boolean;
	isPublic?: boolean;
	expiresAt?: string | null;
}

export interface UserLinkPatch {
	id: string;
	shortUrl: string;
	originalUrl: string;
	customAlias?: string | null;
	isActive: boolean;
	isPublic?: boolean;
	expiresAt?: string | null;
}

export interface UserLinksTransport<T extends UserLinkRow> {
	list(): Promise<T[]>;
	setActive(id: string, isActive: boolean): Promise<UserLinkPatch>;
	isBusy?: (id: string) => boolean;
}

/**
 * Race-safe state machine for the dashboard's owned links list.
 *
 * Guarantees (verified by `specs/tla/dashboard-links-lifecycle.tla.ts`):
 * - Stale `fetchUserLinks()` responses started before `clearForLogout()` never
 *   resurrect logged-out links or write stale `loadError` messages.
 * - Stale `fetchUserLinks()` responses started before local edits, deletes, pauses,
 *   or visibility changes never clobber the newer UI state.
 * - Overlapping `fetchUserLinks()` calls apply only the latest `fetchSeq` and keep
 *   `loading` true until the latest request settles.
 * - `toggleActive()` discards completions that land after `clearForLogout()`.
 */
export function useUserLinks<T extends UserLinkRow>(
	transport: UserLinksTransport<T>,
) {
	const userLinks = ref<T[]>([]);
	const loading = ref(true);
	const loadError = ref("");
	const togglingId = ref<string | null>(null);

	let fetchSeq = 0;
	let mutationEpoch = 0;
	let sessionEpoch = 0;

	function markMutated(): void {
		mutationEpoch += 1;
	}

	function clearForLogout(): void {
		sessionEpoch += 1;
		fetchSeq += 1;
		mutationEpoch += 1;
		userLinks.value = [];
		loadError.value = "";
		loading.value = false;
		togglingId.value = null;
	}

	function applyUpdated(updated: UserLinkPatch): void {
		mutationEpoch += 1;
		const index = userLinks.value.findIndex((item) => item.id === updated.id);
		if (index === -1) return;
		const current = userLinks.value[index];
		if (!current) return;
		const next = [...userLinks.value];
		next[index] = {
			...current,
			shortUrl: updated.shortUrl,
			originalUrl: updated.originalUrl,
			customAlias: updated.customAlias ?? null,
			isActive: updated.isActive,
			isPublic: updated.isPublic ?? current.isPublic,
			expiresAt: updated.expiresAt ?? null,
		};
		userLinks.value = next;
	}

	function applyDeleted(id: string): void {
		mutationEpoch += 1;
		userLinks.value = userLinks.value.filter((item) => item.id !== id);
	}

	async function fetchUserLinks(): Promise<
		{ ok: true; applied: boolean } | { ok: false; error: unknown }
	> {
		const seq = ++fetchSeq;
		const startSessionEpoch = sessionEpoch;
		const startMutationEpoch = mutationEpoch;
		loading.value = true;
		loadError.value = "";
		try {
			const links = await transport.list();
			if (
				seq !== fetchSeq ||
				startSessionEpoch !== sessionEpoch ||
				startMutationEpoch !== mutationEpoch
			) {
				return { ok: true, applied: false };
			}
			userLinks.value = Array.isArray(links) ? links : [];
			return { ok: true, applied: true };
		} catch (error) {
			if (seq !== fetchSeq || startSessionEpoch !== sessionEpoch) {
				return { ok: true, applied: false };
			}
			loadError.value =
				error instanceof Error && error.message
					? error.message
					: "Failed to load your links. Please try again.";
			return { ok: false, error };
		} finally {
			if (seq === fetchSeq && startSessionEpoch === sessionEpoch) {
				loading.value = false;
			}
		}
	}

	async function toggleActive(
		link: Pick<T, "id" | "isActive">,
	): Promise<
		| { ok: true; updated: UserLinkPatch; nextActive: boolean }
		| { ok: false; ignored?: true; error?: unknown }
	> {
		if (togglingId.value || transport.isBusy?.(link.id)) {
			return { ok: false, ignored: true };
		}
		const startSessionEpoch = sessionEpoch;
		const nextActive = link.isActive === false;
		togglingId.value = link.id;
		try {
			const updated = await transport.setActive(link.id, nextActive);
			if (startSessionEpoch !== sessionEpoch) {
				return { ok: false, ignored: true };
			}
			applyUpdated(updated);
			return { ok: true, updated, nextActive };
		} catch (error) {
			if (startSessionEpoch !== sessionEpoch) {
				return { ok: false, ignored: true };
			}
			return { ok: false, error };
		} finally {
			if (
				startSessionEpoch === sessionEpoch &&
				togglingId.value === link.id
			) {
				togglingId.value = null;
			}
		}
	}

	return {
		userLinks,
		loading,
		loadError,
		togglingId,
		fetchUserLinks,
		applyUpdated,
		applyDeleted,
		markMutated,
		toggleActive,
		clearForLogout,
	};
}
