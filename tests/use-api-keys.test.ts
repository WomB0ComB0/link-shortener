import { describe, expect, it, vi } from "vitest";
import {
	type ApiKeyItem,
	type CreatedApiKeyPayload,
	useApiKeys,
} from "../app/composables/use-api-keys";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const existingKey = (overrides: Partial<ApiKeyItem> = {}): ApiKeyItem => ({
	id: "key-1",
	name: "CLI key",
	key: "sk_live_****1111",
	created_at: "2026-01-01T00:00:00.000Z",
	is_active: true,
	expires_at: null,
	last_used_at: null,
	...overrides,
});

describe("useApiKeys (TLA-ts regressions)", () => {
	it("discards a stale fetchApiKeys snapshot so a newly created key keeps its one-time fullKey", async () => {
		const listDeferred = deferred<{ success: boolean; apiKeys: ApiKeyItem[] }>();
		const created: CreatedApiKeyPayload = {
			id: "key-2",
			name: "Fresh key",
			key: "sk_live_plaintext_secret_value",
			keyPrefix: "sk_live_****2222",
			created_at: "2026-01-02T00:00:00.000Z",
			is_active: true,
			expires_at: null,
			last_used_at: null,
		};

		const state = useApiKeys({
			list: vi.fn(() => listDeferred.promise),
			create: vi.fn(async () => ({ success: true, apiKey: created })),
			revoke: vi.fn(async () => ({ success: true })),
		});

		const fetchPromise = state.fetchApiKeys();
		const createRes = await state.createApiKey("Fresh key");
		expect(createRes.ok).toBe(true);
		expect(state.apiKeys.value[0]?.fullKey).toBe(
			"sk_live_plaintext_secret_value",
		);

		// Older list fetch completes later without key-2 (and never carries fullKey).
		listDeferred.resolve({ success: true, apiKeys: [existingKey()] });
		const fetchRes = await fetchPromise;
		expect(fetchRes).toEqual({ ok: true, applied: false });
		expect(state.apiKeys.value[0]?.id).toBe("key-2");
		expect(state.apiKeys.value[0]?.fullKey).toBe(
			"sk_live_plaintext_secret_value",
		);
	});

	it("discards a stale fetchApiKeys snapshot so a revoked key is never revived as active", async () => {
		const initial = existingKey();
		const listDeferred = deferred<{ success: boolean; apiKeys: ApiKeyItem[] }>();
		const state = useApiKeys({
			list: vi.fn(() => listDeferred.promise),
			create: vi.fn(async () => ({ success: false })),
			revoke: vi.fn(async () => ({ success: true })),
		});
		state.apiKeys.value = [initial];

		const fetchPromise = state.fetchApiKeys();
		const revokeRes = await state.revokeKey(initial.id);
		expect(revokeRes).toEqual({ ok: true });
		expect(state.apiKeys.value[0]?.is_active).toBe(false);

		// Older list snapshot still has is_active: true — must be ignored.
		listDeferred.resolve({
			success: true,
			apiKeys: [existingKey({ is_active: true })],
		});
		await fetchPromise;
		expect(state.apiKeys.value[0]?.is_active).toBe(false);
	});

	it("prevents concurrent double-submit in createApiKey", async () => {
		const createDeferred = deferred<{
			success: boolean;
			apiKey?: CreatedApiKeyPayload;
		}>();
		const createSpy = vi.fn(() => createDeferred.promise);
		const state = useApiKeys({
			list: vi.fn(async () => ({ success: true, apiKeys: [] })),
			create: createSpy,
			revoke: vi.fn(async () => ({ success: true })),
		});

		const first = state.createApiKey("CI token");
		const second = await state.createApiKey("CI token");
		expect(second).toEqual({ ok: false, ignored: true });
		expect(createSpy).toHaveBeenCalledTimes(1);

		createDeferred.resolve({
			success: true,
			apiKey: {
				id: "key-2",
				name: "CI token",
				key: "sk_live_once",
				keyPrefix: "sk_live_****once",
				created_at: "2026-01-02T00:00:00.000Z",
				is_active: true,
				expires_at: null,
				last_used_at: null,
			},
		});
		const firstRes = await first;
		expect(firstRes.ok).toBe(true);
		expect(state.creating.value).toBe(false);
	});

	it("serializes per-key revokeKey calls and converges UI to revoked on 404 already-revoked", async () => {
		const revokeDeferred = deferred<{ success: boolean }>();
		const revokeSpy = vi.fn(() => revokeDeferred.promise);
		const state = useApiKeys({
			list: vi.fn(async () => ({ success: true, apiKeys: [] })),
			create: vi.fn(async () => ({ success: false })),
			revoke: revokeSpy,
		});
		state.apiKeys.value = [existingKey()];

		const first = state.revokeKey("key-1");
		const second = await state.revokeKey("key-1");
		expect(second).toEqual({ ok: false, ignored: true });
		expect(revokeSpy).toHaveBeenCalledTimes(1);

		const err404 = Object.assign(new Error("API key not found or already revoked"), {
			status: 404,
		});
		revokeDeferred.reject(err404);
		const firstRes = await first;
		expect(firstRes).toEqual({ ok: true, alreadyRevoked: true });
		expect(state.apiKeys.value[0]?.is_active).toBe(false);
		expect(state.revokingIds.value.size).toBe(0);
	});
});
