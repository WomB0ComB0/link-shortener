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

import { computed, onMounted } from "vue";
import { useAuth } from "./use-auth";
import { useFetcher } from "./use-fetcher";

export type LinkHealthStatus =
	| "reachable"
	| "unavailable"
	| "temporary"
	| "unknown";

export interface LinkHealthEntry {
	readonly status: LinkHealthStatus;
	readonly checkedAt: string;
}

/** Browser-safe canonicalization matching server/link-health/url.ts */
export function normalizeHealthUrl(value: unknown): string | null {
	if (
		typeof value !== "string" ||
		value.length > 2048 ||
		/[\u0000-\u001f\u007f\\]/u.test(value)
	) {
		return null;
	}
	const input = value.trim();
	if (!/^https?:\/\//iu.test(input)) return null;
	try {
		const url = new URL(input);
		if (!["http:", "https:"].includes(url.protocol) || url.port) return null;
		if (url.username !== "" || url.password !== "") return null;
		url.hash = "";
		return url.href.length <= 2048 ? url.href : null;
	} catch {
		return null;
	}
}

type LinkHealthScope = "public" | "all";

const inFlight: Partial<Record<LinkHealthScope, Promise<void>>> = {};
const scopeEpoch: Record<LinkHealthScope, number> = { public: 0, all: 0 };

/**
 * Shared client link-health store (one fetch per scope per session across all
 * LinkCards). Everyone gets the public feed's health; signed-in users also get
 * their own links (`scope=all`, answered only for the caller's links).
 */
export function useLinkHealth() {
	const entries = useState<Record<string, LinkHealthEntry>>(
		"link_health_entries",
		() => ({}),
	);
	const loadedScopes = useState<Partial<Record<LinkHealthScope, boolean>>>(
		"link_health_loaded_scopes",
		() => ({}),
	);
	const { isAuthenticated } = useAuth();
	const { get: fetchGet } = useFetcher();

	function loadScope(scope: LinkHealthScope, force: boolean): Promise<void> {
		if (loadedScopes.value[scope] && !force) return Promise.resolve();
		const pending = inFlight[scope];
		if (pending && !force) return pending;

		const myEpoch = ++scopeEpoch[scope];
		const request = (async () => {
			try {
				const res = await fetchGet<{ links?: Record<string, LinkHealthEntry> }>(
					"/api/links/health",
					{ retries: 0, timeout: 5000 },
					{ scope },
				);
				if (scopeEpoch[scope] !== myEpoch) return;
				if (res && typeof res.links === "object" && res.links !== null) {
					entries.value = { ...entries.value, ...res.links };
				}
				loadedScopes.value = { ...loadedScopes.value, [scope]: true };
			} catch {
				// Supplementary indicator only: never disrupt link rendering
			} finally {
				if (inFlight[scope] === request) {
					inFlight[scope] = undefined;
				}
			}
		})();
		inFlight[scope] = request;
		return request;
	}

	async function load(force = false): Promise<void> {
		if (!import.meta.client) return;
		const scopes: LinkHealthScope[] = isAuthenticated.value
			? ["public", "all"]
			: ["public"];
		await Promise.all(scopes.map((scope) => loadScope(scope, force)));
	}

	onMounted(() => {
		void load();
	});

	function getEntry(rawUrl: string | null | undefined): {
		url: string | null;
		entry: LinkHealthEntry | null;
	} {
		const url = normalizeHealthUrl(rawUrl);
		if (!url) return { url: null, entry: null };
		const entry = entries.value[url] ?? null;
		return { url, entry };
	}

	return {
		entries,
		/** True once the public feed's health has loaded. */
		loaded: computed(() => Boolean(loadedScopes.value.public)),
		load,
		getEntry,
	};
}
