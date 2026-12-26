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

export interface ApiKeyItem {
	id: string;
	name: string;
	key: string;
	fullKey?: string;
	created_at: string;
	is_active: boolean;
	expires_at: string | null;
	last_used_at: string | null;
}

export interface CreatedApiKeyPayload extends ApiKeyItem {
	keyPrefix?: string;
}

export interface ApiKeysTransport {
	list(): Promise<{ success: boolean; apiKeys: ApiKeyItem[] }>;
	create(name: string): Promise<{
		success: boolean;
		apiKey?: CreatedApiKeyPayload;
	}>;
	revoke(keyId: string): Promise<{ success: boolean }>;
}

function getHttpStatus(error: unknown): number | undefined {
	if (!error || typeof error !== "object") return undefined;
	const status = (error as { status?: unknown; statusCode?: unknown }).status;
	if (typeof status === "number") return status;
	const statusCode = (error as { statusCode?: unknown }).statusCode;
	return typeof statusCode === "number" ? statusCode : undefined;
}

/**
 * Race-safe state machine for API key listing, creation, and revocation.
 *
 * Guarantees (verified by `specs/tla/api-keys-lifecycle.tla.ts`):
 * - Stale `fetchApiKeys()` responses started before a newer fetch or mutation
 *   never overwrite a newly created key's one-time `fullKey` or revive a revoked key.
 * - `createApiKey()` is guarded against concurrent double-submissions.
 * - `revokeKey()` is serialized per key via `revokingIds` and converges to
 *   `is_active = false` if the server reports 404 (already revoked).
 */
export function useApiKeys(transport: ApiKeysTransport) {
	const apiKeys = ref<ApiKeyItem[]>([]);
	const loading = ref(true);
	const loadError = ref("");
	const creating = ref(false);
	const revokingIds = ref<ReadonlySet<string>>(new Set());

	let fetchSeq = 0;
	let mutationEpoch = 0;

	const setRevoking = (keyId: string, busy: boolean): void => {
		const next = new Set(revokingIds.value);
		if (busy) next.add(keyId);
		else next.delete(keyId);
		revokingIds.value = next;
	};

	const markRevoked = (keyId: string): void => {
		apiKeys.value = apiKeys.value.map((item) =>
			item.id === keyId ? { ...item, is_active: false } : item,
		);
	};

	async function fetchApiKeys(): Promise<
		{ ok: true; applied: boolean } | { ok: false; error: unknown }
	> {
		const seq = ++fetchSeq;
		const startMutationEpoch = mutationEpoch;
		loading.value = true;
		loadError.value = "";
		try {
			const response = await transport.list();
			// Discard stale snapshots if a newer fetch started or a create/revoke committed.
			if (seq !== fetchSeq || startMutationEpoch !== mutationEpoch) {
				return { ok: true, applied: false };
			}
			if (response.success) {
				apiKeys.value = response.apiKeys;
			}
			return { ok: true, applied: true };
		} catch (error) {
			if (seq !== fetchSeq) {
				return { ok: true, applied: false };
			}
			loadError.value =
				error instanceof Error && error.message
					? error.message
					: "Failed to load API keys. Please try again.";
			return { ok: false, error };
		} finally {
			if (seq === fetchSeq) {
				loading.value = false;
			}
		}
	}

	async function createApiKey(
		rawName: string,
	): Promise<
		| { ok: true; key: ApiKeyItem; plaintext: string }
		| { ok: false; ignored?: true; error?: unknown }
	> {
		const name = rawName.trim();
		if (!name || creating.value) {
			return { ok: false, ignored: true };
		}

		creating.value = true;
		try {
			const response = await transport.create(name);
			if (!response.success || !response.apiKey) {
				return { ok: false };
			}
			mutationEpoch += 1;
			const plaintext = response.apiKey.key;
			const keyWithFullKey: ApiKeyItem = {
				...response.apiKey,
				key: response.apiKey.keyPrefix || plaintext,
				fullKey: plaintext,
			};
			apiKeys.value = [keyWithFullKey, ...apiKeys.value];
			return { ok: true, key: keyWithFullKey, plaintext };
		} catch (error) {
			return { ok: false, error };
		} finally {
			creating.value = false;
		}
	}

	async function revokeKey(
		keyId: string,
	): Promise<
		| { ok: true; alreadyRevoked?: boolean }
		| { ok: false; ignored?: true; error?: unknown }
	> {
		if (revokingIds.value.has(keyId)) {
			return { ok: false, ignored: true };
		}

		setRevoking(keyId, true);
		try {
			const response = await transport.revoke(keyId);
			if (!response.success) {
				return { ok: false };
			}
			mutationEpoch += 1;
			markRevoked(keyId);
			return { ok: true };
		} catch (error) {
			// If the server already revoked this key (e.g. another tab), converge UI state.
			if (getHttpStatus(error) === 404) {
				mutationEpoch += 1;
				markRevoked(keyId);
				return { ok: true, alreadyRevoked: true };
			}
			return { ok: false, error };
		} finally {
			setRevoking(keyId, false);
		}
	}

	return {
		apiKeys,
		loading,
		loadError,
		creating,
		revokingIds,
		fetchApiKeys,
		createApiKey,
		revokeKey,
	};
}
