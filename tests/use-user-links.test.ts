import { describe, expect, it, vi } from "vitest";
import {
	useUserLinks,
	type UserLinkPatch,
	type UserLinkRow,
} from "../app/composables/use-user-links";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const makeLink = (overrides: Partial<UserLinkRow> = {}): UserLinkRow => ({
	id: "link-1",
	shortUrl: "alpha",
	originalUrl: "https://example.com",
	customAlias: null,
	isActive: true,
	isPublic: false,
	expiresAt: null,
	...overrides,
});

describe("useUserLinks (TLA-ts regressions)", () => {
	it("discards a stale fetchUserLinks response after clearForLogout", async () => {
		const listDeferred = deferred<UserLinkRow[]>();
		const store = useUserLinks<UserLinkRow>({
			list: vi.fn(() => listDeferred.promise),
			setActive: vi.fn(),
		});

		const pending = store.fetchUserLinks();
		store.clearForLogout();

		listDeferred.resolve([makeLink()]);
		await expect(pending).resolves.toEqual({ ok: true, applied: false });
		expect(store.userLinks.value).toEqual([]);
		expect(store.loading.value).toBe(false);
	});

	it("discards a stale fetchUserLinks response so deleted or updated links are not reverted", async () => {
		const listDeferred = deferred<UserLinkRow[]>();
		const store = useUserLinks<UserLinkRow>({
			list: vi.fn(() => listDeferred.promise),
			setActive: vi.fn(),
		});
		store.userLinks.value = [makeLink()];

		const pending = store.fetchUserLinks();
		store.applyDeleted("link-1");
		expect(store.userLinks.value).toEqual([]);

		// Older snapshot still includes link-1 — must not resurrect it.
		listDeferred.resolve([makeLink()]);
		await expect(pending).resolves.toEqual({ ok: true, applied: false });
		expect(store.userLinks.value).toEqual([]);
	});

	it("keeps the newer fetchUserLinks snapshot and loading state when reloads overlap", async () => {
		const first = deferred<UserLinkRow[]>();
		const second = deferred<UserLinkRow[]>();
		const list = vi
			.fn<() => Promise<UserLinkRow[]>>()
			.mockReturnValueOnce(first.promise)
			.mockReturnValueOnce(second.promise);

		const store = useUserLinks<UserLinkRow>({
			list,
			setActive: vi.fn(),
		});

		const p1 = store.fetchUserLinks();
		const p2 = store.fetchUserLinks();

		// Older first request settles while second is still running: must not clear loading or overwrite.
		first.resolve([makeLink({ id: "stale" })]);
		await expect(p1).resolves.toEqual({ ok: true, applied: false });
		expect(store.loading.value).toBe(true);
		expect(store.userLinks.value).toEqual([]);

		second.resolve([makeLink({ id: "fresh" })]);
		await expect(p2).resolves.toEqual({ ok: true, applied: true });
		expect(store.loading.value).toBe(false);
		expect(store.userLinks.value.map((l) => l.id)).toEqual(["fresh"]);
	});

	it("ignores a late toggleActive response after clearForLogout", async () => {
		const patchDeferred = deferred<UserLinkPatch>();
		const store = useUserLinks<UserLinkRow>({
			list: vi.fn(async () => []),
			setActive: vi.fn(() => patchDeferred.promise),
		});
		const row = makeLink();
		store.userLinks.value = [row];

		const pending = store.toggleActive(row);
		store.clearForLogout();

		patchDeferred.resolve({
			id: row.id,
			shortUrl: row.shortUrl,
			originalUrl: row.originalUrl,
			isActive: false,
		});
		await expect(pending).resolves.toEqual({ ok: false, ignored: true });
		expect(store.userLinks.value).toEqual([]);
		expect(store.togglingId.value).toBeNull();
	});
});
