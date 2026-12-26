import { describe, expect, it } from "vitest";
import { LocalSlidingWindowLimiter } from "./local-fallback-limiter";

describe("LocalSlidingWindowLimiter (bounded weighted sliding-window counter)", () => {
	it("enforces limit accurately and prevents fixed-window boundary bursts", () => {
		const limiter = new LocalSlidingWindowLimiter(100);
		const windowMs = 10_000;

		// Send 4 requests near the end of window 1 (t = 19_000, 90% through [10_000, 20_000))
		for (let i = 0; i < 4; i++) {
			expect(limiter.consume("auth:ip:1", 4, windowMs, 19_000).success).toBe(
				true,
			);
		}
		expect(limiter.consume("auth:ip:1", 4, windowMs, 19_500).success).toBe(
			false,
		);

		// Immediately after window boundary (t = 20_500 -> 95% weight on prev window of 4 = 3.8)
		// Fixed-window would allow 4 more (8 in 1s!); sliding-window counter blocks immediately!
		const boundaryAttempt = limiter.consume("auth:ip:1", 4, windowMs, 20_500);
		expect(boundaryAttempt.success).toBe(false);
		expect(boundaryAttempt.remaining).toBe(0);

		// Halfway through next window (t = 25_000 -> 50% weight on prev 4 = 2.0 -> 2 remaining)
		expect(limiter.consume("auth:ip:1", 4, windowMs, 25_000).success).toBe(
			true,
		);
		expect(limiter.consume("auth:ip:1", 4, windowMs, 25_000).success).toBe(
			true,
		);
		expect(limiter.consume("auth:ip:1", 4, windowMs, 25_000).success).toBe(
			false,
		);
	});

	it("peeks without consuming and agrees with consume on the next decision", () => {
		const limiter = new LocalSlidingWindowLimiter(100);
		const windowMs = 60_000;

		expect(limiter.peek("credential:ip", 2, windowMs, 1000)).toMatchObject({
			success: true,
			remaining: 2,
		});
		expect(limiter.size).toBe(0);

		limiter.consume("credential:ip", 2, windowMs, 1000);
		expect(limiter.peek("credential:ip", 2, windowMs, 1000)).toMatchObject({
			success: true,
			remaining: 1,
		});
		limiter.consume("credential:ip", 2, windowMs, 1000);

		const peeked = limiter.peek("credential:ip", 2, windowMs, 1000);
		expect(peeked).toMatchObject({ success: false, remaining: 0 });
		expect(limiter.peek("credential:ip", 2, windowMs, 1000)).toEqual(peeked);
		expect(limiter.consume("credential:ip", 2, windowMs, 1000).success).toBe(
			false,
		);
	});

	it("reports the exact time a retry fits when it denies", () => {
		const limiter = new LocalSlidingWindowLimiter(100);
		const windowMs = 10_000;
		for (let i = 0; i < 4; i++) limiter.consume("ip", 4, windowMs, 19_000);

		// Full current window: the retry fits once 1/4 of the next window has passed
		// (4 * 0.75 + 1 <= 4), i.e. after the fixed window's end at 20_000
		const denied = limiter.consume("ip", 4, windowMs, 19_500);
		expect(denied).toMatchObject({ success: false, reset: 22_500 });
		expect(limiter.peek("ip", 4, windowMs, 19_500).reset).toBe(22_500);
		expect(limiter.consume("ip", 4, windowMs, 20_000).success).toBe(false);
		expect(limiter.consume("ip", 4, windowMs, 22_499).success).toBe(false);
		expect(limiter.consume("ip", 4, windowMs, 22_500).success).toBe(true);
	});

	it("refunds within the current window only and never below zero", () => {
		const limiter = new LocalSlidingWindowLimiter(100);
		const windowMs = 60_000;

		limiter.consume("credential:ip", 2, windowMs, 1000);
		limiter.consume("credential:ip", 2, windowMs, 1000);
		expect(limiter.peek("credential:ip", 2, windowMs, 1000).success).toBe(false);

		limiter.refund("credential:ip", windowMs, 2000);
		expect(limiter.peek("credential:ip", 2, windowMs, 2000)).toMatchObject({
			success: true,
			remaining: 1,
		});
		limiter.refund("credential:ip", windowMs, 2000);
		limiter.refund("credential:ip", windowMs, 2000);
		expect(limiter.peek("credential:ip", 2, windowMs, 2000).remaining).toBe(2);

		// A token from the previous window stays counted
		limiter.consume("credential:ip", 2, windowMs, 59_000);
		limiter.refund("credential:ip", windowMs, 61_000);
		expect(limiter.peek("credential:ip", 2, windowMs, 61_000).remaining).toBe(1);

		// Unknown keys are ignored without creating an entry
		const size = limiter.size;
		limiter.refund("unknown", windowMs, 2000);
		expect(limiter.size).toBe(size);
	});

	it("enforces maxEntries LRU cardinality bound", () => {
		const limiter = new LocalSlidingWindowLimiter(3);
		limiter.consume("k1", 5, 60_000, 1000);
		limiter.consume("k2", 5, 60_000, 1000);
		limiter.consume("k3", 5, 60_000, 1000);
		limiter.consume("k4", 5, 60_000, 1000);
		expect(limiter.size).toBe(3);
	});

	it("never regresses windowStart or wipes newer counts on out-of-order timestamps (TLA-ts regression)", () => {
		const limiter = new LocalSlidingWindowLimiter(100);
		const windowMs = 10_000;

		// Fill Window 1 ([10_000, 20_000)) to the limit of 2
		expect(limiter.consume("auth:ip:1", 2, windowMs, 11_000).success).toBe(true);
		expect(limiter.consume("auth:ip:1", 2, windowMs, 11_500).success).toBe(true);
		expect(limiter.consume("auth:ip:1", 2, windowMs, 11_500).success).toBe(false);

		// A delayed/stale timestamp from Window 0 (9_500) must NOT wipe Window 1's counter
		const staleAttempt = limiter.consume("auth:ip:1", 2, windowMs, 9_500);
		expect(staleAttempt.success).toBe(false);

		// Window 1 must remain enforced at 2/2
		expect(limiter.consume("auth:ip:1", 2, windowMs, 12_000).success).toBe(false);
	});
});
