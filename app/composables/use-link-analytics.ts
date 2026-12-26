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

/**
 * Race-safe analytics loader for `LinkAnalytics.vue`.
 *
 * Guarantees (verified by `specs/tla/link-analytics-modal.tla.ts`):
 * - Switching to another link or closing the modal invalidates any in-flight
 *   request so Link A's analytics can never render under Link B's header or clear
 *   Link B's loading indicator early.
 */
export function useLinkAnalytics<T = unknown>(
	fetcher: (shortLinkId: string) => Promise<T>,
) {
	const loading = ref(false);
	const error = ref("");
	const analytics = ref<T | null>(null);

	let requestSeq = 0;
	let activeLinkId: string | null = null;

	function reset(): void {
		requestSeq += 1;
		activeLinkId = null;
		loading.value = false;
		error.value = "";
		analytics.value = null;
	}

	async function load(
		shortLinkId: string,
	): Promise<{ ok: true; applied: boolean } | { ok: false; applied: boolean }> {
		const seq = ++requestSeq;
		activeLinkId = shortLinkId;
		loading.value = true;
		error.value = "";
		analytics.value = null;

		try {
			const data = await fetcher(shortLinkId);
			if (seq !== requestSeq || activeLinkId !== shortLinkId) {
				return { ok: true, applied: false };
			}
			analytics.value = data;
			return { ok: true, applied: true };
		} catch (err: unknown) {
			if (seq !== requestSeq || activeLinkId !== shortLinkId) {
				return { ok: false, applied: false };
			}
			error.value =
				err instanceof Error && err.message
					? err.message
					: "Failed to fetch analytics";
			return { ok: false, applied: true };
		} finally {
			if (seq === requestSeq && activeLinkId === shortLinkId) {
				loading.value = false;
			}
		}
	}

	return {
		loading,
		error,
		analytics,
		load,
		reset,
	};
}
