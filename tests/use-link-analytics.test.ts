import { describe, expect, it, vi } from "vitest";
import { useLinkAnalytics } from "../app/composables/use-link-analytics";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("useLinkAnalytics (TLA-ts regressions)", () => {
	it("discards Link A analytics when switching to Link B and keeps B loading until B settles", async () => {
		const reqA = deferred<{ link: string; clicks: number }>();
		const reqB = deferred<{ link: string; clicks: number }>();
		const fetcher = vi
			.fn<(id: string) => Promise<{ link: string; clicks: number }>>()
			.mockReturnValueOnce(reqA.promise)
			.mockReturnValueOnce(reqB.promise);

		const state = useLinkAnalytics(fetcher);
		const pA = state.load("A");
		const pB = state.load("B");

		reqA.resolve({ link: "A", clicks: 99 });
		await expect(pA).resolves.toEqual({ ok: true, applied: false });
		expect(state.analytics.value).toBeNull();
		expect(state.loading.value).toBe(true);

		reqB.resolve({ link: "B", clicks: 7 });
		await expect(pB).resolves.toEqual({ ok: true, applied: true });
		expect(state.analytics.value).toEqual({ link: "B", clicks: 7 });
		expect(state.loading.value).toBe(false);
	});

	it("discards in-flight analytics responses and errors after modal reset()", async () => {
		const req = deferred<{ link: string }>();
		const state = useLinkAnalytics(vi.fn(() => req.promise));

		const pending = state.load("A");
		state.reset();

		req.reject(new Error("timeout"));
		await expect(pending).resolves.toEqual({ ok: false, applied: false });
		expect(state.error.value).toBe("");
		expect(state.analytics.value).toBeNull();
		expect(state.loading.value).toBe(false);
	});
});
