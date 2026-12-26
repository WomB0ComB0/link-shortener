import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import {
	useLinkVisibility,
	withVisibility,
} from "../app/composables/use-link-visibility";

interface Row {
	readonly id: string;
	readonly shortUrl: string;
	readonly isPublic?: boolean;
	readonly totalClicks: number;
}

const rows = (): Row[] => [
	{ id: "a", shortUrl: "alpha", isPublic: false, totalClicks: 1 },
	{ id: "b", shortUrl: "beta", isPublic: true, totalClicks: 2 },
];

/** A promise the test settles by hand, to look at the optimistic state in between. */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("withVisibility", () => {
	it("returns new rows without touching the input or other links", () => {
		const before = rows();
		const after = withVisibility(before, "a", true);

		expect(after).not.toBe(before);
		expect(after[0]).toEqual({ ...before[0], isPublic: true });
		expect(after[1]).toBe(before[1]);
		expect(before[0]?.isPublic).toBe(false);
	});
});

describe("useLinkVisibility", () => {
	it("flips the link at once and keeps the value the server stored", async () => {
		const links = ref(rows());
		const pending = deferred<{ isPublic: boolean }>();
		const save = vi.fn(() => pending.promise);
		const { busyIds, error, setVisibility } = useLinkVisibility(links, save);

		const result = setVisibility("a", true);
		expect(links.value[0]?.isPublic).toBe(true);
		expect(busyIds.value.has("a")).toBe(true);
		expect(save).toHaveBeenCalledWith("a", true);

		pending.resolve({ isPublic: true });
		await expect(result).resolves.toEqual({ ok: true });
		expect(links.value[0]?.isPublic).toBe(true);
		expect(busyIds.value.size).toBe(0);
		expect(error.value).toBe("");
	});

	it("puts the previous value back and explains a failure", async () => {
		const links = ref(rows());
		const failure = new Error("Too Many Requests");
		const { busyIds, error, setVisibility } = useLinkVisibility(
			links,
			vi.fn().mockRejectedValue(failure),
		);

		await expect(setVisibility("b", false)).resolves.toEqual({
			ok: false,
			error: failure,
		});
		expect(links.value[1]?.isPublic).toBe(true);
		expect(error.value).toBe("Could not unlist /beta: Too Many Requests");
		expect(busyIds.value.size).toBe(0);
	});

	it("ignores a second change while one is in flight, and unknown links", async () => {
		const links = ref(rows());
		const pending = deferred<{ isPublic: boolean }>();
		const save = vi.fn(() => pending.promise);
		const { setVisibility } = useLinkVisibility(links, save);

		const first = setVisibility("a", true);
		await setVisibility("a", false);
		await setVisibility("missing", true);
		pending.resolve({ isPublic: true });
		await first;

		expect(save).toHaveBeenCalledTimes(1);
		expect(links.value[0]?.isPublic).toBe(true);
	});

	it("keeps changes made to other links while a request was pending", async () => {
		const links = ref(rows());
		const pending = deferred<{ isPublic: boolean }>();
		const { setVisibility } = useLinkVisibility(links, () => pending.promise);

		const change = setVisibility("a", true);
		links.value = links.value.map((row) =>
			row.id === "b" ? { ...row, totalClicks: 9 } : row,
		);
		pending.reject(new Error("offline"));
		await change;

		expect(links.value[0]?.isPublic).toBe(false);
		expect(links.value[1]?.totalClicks).toBe(9);
	});

	it("ignores visibility changes while another mutation owns the link via isBusy (TLA-ts regression)", async () => {
		const links = ref(rows());
		const externalBusy = new Set<string>(["a"]);
		const save = vi.fn().mockResolvedValue({ isPublic: true });
		const { setVisibility } = useLinkVisibility(links, save, {
			isBusy: (id) => externalBusy.has(id),
		});

		await expect(setVisibility("a", true)).resolves.toEqual({ ok: true });
		expect(save).not.toHaveBeenCalled();
		expect(links.value[0]?.isPublic).toBe(false);

		// Once the external mutation finishes, visibility changes proceed normally
		externalBusy.delete("a");
		await expect(setVisibility("a", true)).resolves.toEqual({ ok: true });
		expect(save).toHaveBeenCalledTimes(1);
		expect(links.value[0]?.isPublic).toBe(true);
	});
});
