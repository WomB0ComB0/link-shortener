import { beforeEach, describe, expect, it, vi } from "vitest";
import { metrics } from "../observability/metrics";
import {
	classifyUserAgent,
	ClickAnalyticsBuffer,
	sanitizeReferrer,
} from "./click-buffer";

describe("ClickAnalyticsBuffer (non-blocking, privacy-preserving, batched)", () => {
	beforeEach(() => {
		metrics.reset();
	});

	it("classifies user agents into coarse device classes", () => {
		expect(classifyUserAgent("Googlebot/2.1")).toBe("bot");
		expect(classifyUserAgent("curl/8.6.0")).toBe("bot");
		expect(
			classifyUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 Mobile)"),
		).toBe("mobile");
		expect(classifyUserAgent("Mozilla/5.0 (iPad; CPU OS 17_0)")).toBe("tablet");
		expect(
			classifyUserAgent("Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0"),
		).toBe("desktop");
		expect(classifyUserAgent(null)).toBe("other");
	});

	it("strips query parameters and fragments from referrers", () => {
		expect(
			sanitizeReferrer("https://news.ycombinator.com/item?id=123&token=abc#top"),
		).toBe("https://news.ycombinator.com/item");
		expect(sanitizeReferrer("javascript:alert(1)")).toBeNull();
		expect(sanitizeReferrer("not-a-url")).toBeNull();
	});

	it("batches clicks into a single insert, strips raw IPs, and drops under backpressure", async () => {
		const persistBatch = vi.fn().mockResolvedValue({ error: null });
		const buffer = new ClickAnalyticsBuffer({
			maxBufferSize: 3,
			batchSize: 10,
			flushIntervalMs: 60_000,
			persistBatch,
		});

		expect(
			buffer.enqueue({
				shortLinkId: "id-1",
				userAgent: "Mozilla/5.0 Chrome/130",
				referrer: "https://example.org/post?secret=1",
				country: "US",
				city: "NYC",
			}),
		).toBe(true);
		expect(buffer.enqueue({ shortLinkId: "id-2" })).toBe(true);
		expect(buffer.enqueue({ shortLinkId: "id-3" })).toBe(true);
		// 4th event exceeds maxBufferSize=3 -> dropped cleanly without throwing
		expect(buffer.enqueue({ shortLinkId: "id-4" })).toBe(false);
		expect(metrics.analyticsDropped).toBe(1);

		const count = await buffer.flush();
		expect(count).toBe(3);
		expect(persistBatch).toHaveBeenCalledTimes(1);
		const rows = persistBatch.mock.calls[0]?.[0];
		expect(rows).toHaveLength(3);
		expect(rows[0]).toEqual({
			short_link_id: "id-1",
			user_agent: "[desktop] Mozilla/5.0 Chrome/130",
			referrer: "https://example.org/post",
			ip_address: null,
			country: "US",
			city: "NYC",
		});
		expect(metrics.analyticsFlushed).toBe(3);
		buffer.clear();
	});

	it("preserves flush mutual exclusion when clear() is called mid-flush (TLA-ts regression)", async () => {
		let activePersists = 0;
		let maxConcurrentPersists = 0;
		let releaseFirst!: () => void;

		const persistBatch = vi.fn(async () => {
			activePersists += 1;
			maxConcurrentPersists = Math.max(maxConcurrentPersists, activePersists);
			if (persistBatch.mock.calls.length === 1) {
				await new Promise<void>((resolve) => {
					releaseFirst = resolve;
				});
			}
			activePersists -= 1;
			return { error: null };
		});

		const buffer = new ClickAnalyticsBuffer({
			maxBufferSize: 10,
			batchSize: 2,
			flushIntervalMs: 60_000,
			persistBatch,
		});

		// Trigger an in-flight flush (batch of 2)
		buffer.enqueue({ shortLinkId: "a1" });
		buffer.enqueue({ shortLinkId: "a2" });
		expect(persistBatch).toHaveBeenCalledTimes(1);

		// Call clear() while batch 1 is still awaiting persistBatch
		buffer.clear();

		// Enqueue a new batch while batch 1 is still in flight — must NOT start overlapping persistBatch
		buffer.enqueue({ shortLinkId: "b1" });
		buffer.enqueue({ shortLinkId: "b2" });
		expect(persistBatch).toHaveBeenCalledTimes(1);
		expect(maxConcurrentPersists).toBe(1);

		// Finish batch 1; stale cleared generation must not be counted as post-clear flushed
		releaseFirst();
		await Promise.resolve();
		await Promise.resolve();
		expect(metrics.analyticsFlushed).toBe(0);
		expect(buffer.pendingCount).toBe(2);

		// Now a subsequent flush persists the post-clear batch cleanly
		const flushed = await buffer.flush();
		expect(flushed).toBe(2);
		expect(maxConcurrentPersists).toBe(1);
		expect(metrics.analyticsFlushed).toBe(2);
		buffer.clear();
	});
});
