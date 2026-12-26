import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const stateStore = new Map<string, ReturnType<typeof ref>>();
const fetchGetMock = vi.fn();
const fetchPostMock = vi.fn();

class MockFetcherError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

vi.stubGlobal("useState", <T>(key: string, init: () => T) => {
	let existing = stateStore.get(key);
	if (!existing) {
		existing = ref(init());
		stateStore.set(key, existing);
	}
	return existing;
});

vi.stubGlobal("window", {});
vi.stubGlobal("localStorage", {
	removeItem: vi.fn(),
});

vi.mock("../app/composables/use-fetcher", () => ({
	useFetcher: () => ({
		get: fetchGetMock,
		post: fetchPostMock,
		FetcherError: MockFetcherError,
	}),
}));

import { useAuth } from "../app/composables/use-auth";
import { useLinkHealth } from "../app/composables/use-link-health";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}

describe("useLinkHealth (cross-user private link isolation, TLA-ts regression)", () => {
	beforeEach(() => {
		stateStore.clear();
		fetchGetMock.mockReset();
		fetchPostMock.mockReset();
	});

	it("discards an in-flight scope=all response after logout and never coalesces a new user onto it", async () => {
		const auth = useAuth();
		const health = useLinkHealth();

		const publicRes = {
			links: {
				"https://public.example/": {
					status: "reachable" as const,
					checkedAt: "2026-12-25T00:00:00.000Z",
				},
			},
		};
		const userAPrivate = deferred<{ links: Record<string, { status: string; checkedAt: string }> }>();
		const userBPrivate = {
			links: {
				"https://private-b.example/": {
					status: "unavailable" as const,
					checkedAt: "2026-12-25T00:00:00.000Z",
				},
			},
		};

		fetchGetMock.mockImplementation(
			async (_url: string, _opts: unknown, params?: { scope?: string }) => {
				if (params?.scope === "public") return publicRes;
				if (auth.currentUser.value?.id === "uA") return userAPrivate.promise;
				return userBPrivate;
			},
		);

		// 1. User A signs in and starts loading link health
		auth.setSession({ id: "uA", email: "a@example.com" });
		const loadA = health.load();

		// 2. User A logs out and User B signs in while User A's scope=all request is still in flight
		fetchPostMock.mockResolvedValueOnce({ success: true });
		await auth.logout();
		expect(health.getEntry("https://private-a.example/").entry).toBeNull();

		auth.setSession({ id: "uB", email: "b@example.com" });
		await health.load();

		// 3. User B must see User B's private entry, not coalesce onto User A's flight
		expect(health.getEntry("https://private-b.example/").entry?.status).toBe(
			"unavailable",
		);

		// 4. Stale User A scope=all response arrives — must be discarded and never leak into User B
		userAPrivate.resolve({
			links: {
				"https://private-a.example/": {
					status: "unavailable",
					checkedAt: "2026-12-25T00:00:00.000Z",
				},
			},
		});
		await loadA;

		expect(health.getEntry("https://private-a.example/").entry).toBeNull();
		expect(health.getEntry("https://private-b.example/").entry?.status).toBe(
			"unavailable",
		);
		expect(health.getEntry("https://public.example/").entry?.status).toBe(
			"reachable",
		);
	});
});
