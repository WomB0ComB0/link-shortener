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

import { type AuthUser, useAuth } from "../app/composables/use-auth";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("useAuth (concurrent refreshUser / logout / setSession safety)", () => {
	beforeEach(() => {
		stateStore.clear();
		fetchGetMock.mockReset();
		fetchPostMock.mockReset();
	});

	it("discards a stale /api/auth/me response that arrives after logout() (TLA-ts regression)", async () => {
		const mePending = deferred<AuthUser>();
		const logoutPending = deferred<{ success: boolean }>();
		fetchGetMock.mockReturnValueOnce(mePending.promise);
		fetchPostMock.mockReturnValueOnce(logoutPending.promise);

		const auth = useAuth();
		auth.setSession({ id: "u1", email: "user@example.com" });

		// 1. Start refreshUser() while signed in
		const refreshPromise = auth.refreshUser();

		// 2. User clicks logout before /api/auth/me returns
		const logoutPromise = auth.logout();
		expect(auth.currentUser.value).toBeNull();

		// 3. Stale /api/auth/me resolves with u1 while logout is in flight — must be discarded
		mePending.resolve({ id: "u1", email: "user@example.com" });
		await refreshPromise;
		expect(auth.currentUser.value).toBeNull();

		// 4. Logout finishes on server — user stays logged out
		logoutPending.resolve({ success: true });
		await logoutPromise;
		expect(auth.currentUser.value).toBeNull();
		expect(auth.isAuthenticated.value).toBe(false);
	});

	it("discards a stale 401 from /api/auth/me that arrives after setSession() (TLA-ts regression)", async () => {
		const mePending = deferred<AuthUser>();
		fetchGetMock.mockReturnValueOnce(mePending.promise);

		const auth = useAuth();

		// 1. Initial unauthenticated refreshUser() starts
		const refreshPromise = auth.refreshUser();

		// 2. User logs in before that /api/auth/me answers
		auth.setSession({ id: "u1", email: "user@example.com" });
		expect(auth.isAuthenticated.value).toBe(true);

		// 3. Stale 401 arrives — must NOT wipe out the freshly signed-in session
		mePending.reject(new MockFetcherError("Unauthorized", 401));
		await refreshPromise;

		expect(auth.currentUser.value).toEqual({
			id: "u1",
			email: "user@example.com",
		});
		expect(auth.isAuthenticated.value).toBe(true);
	});

	it("keeps logout guard active across overlapping logout() calls so refreshUser cannot resurrect a logged-out session (TLA-ts regression)", async () => {
		const logout1 = deferred<{ success: boolean }>();
		const logout2 = deferred<{ success: boolean }>();
		fetchPostMock
			.mockReturnValueOnce(logout1.promise)
			.mockReturnValueOnce(logout2.promise);

		const auth = useAuth();
		auth.setSession({ id: "u1", email: "user@example.com" });

		// 1. Two overlapping logout() calls start
		const p1 = auth.logout();
		const p2 = auth.logout();

		// 2. First logout finishes while second is still clearing the server cookie
		logout1.resolve({ success: true });
		await p1;

		// 3. refreshUser() while second logout is still in flight MUST NOT call /api/auth/me
		const refreshed = await auth.refreshUser();
		expect(refreshed).toBeNull();
		expect(fetchGetMock).not.toHaveBeenCalled();
		expect(auth.currentUser.value).toBeNull();

		logout2.resolve({ success: true });
		await p2;
	});

	it("does not block refreshUser() after setSession() when an older logout() is still in flight (TLA-ts regression)", async () => {
		const logout1 = deferred<{ success: boolean }>();
		fetchPostMock.mockReturnValueOnce(logout1.promise);
		fetchGetMock.mockResolvedValueOnce({
			id: "u2",
			email: "user2@example.com",
		});

		const auth = useAuth();
		auth.setSession({ id: "u1", email: "user1@example.com" });

		// 1. User logs out, then immediately signs in as u2 while logout1 is still in flight
		const p1 = auth.logout();
		auth.setSession({ id: "u2", email: "user2@example.com" });

		// 2. refreshUser() MUST NOT be blocked by the stale logout1
		const user = await auth.refreshUser();
		expect(fetchGetMock).toHaveBeenCalledTimes(1);
		expect(user).toEqual({ id: "u2", email: "user2@example.com" });

		// 3. Stale logout1 settles — u2 stays signed in
		logout1.resolve({ success: true });
		await p1;
		expect(auth.currentUser.value).toEqual({
			id: "u2",
			email: "user2@example.com",
		});
	});
});
