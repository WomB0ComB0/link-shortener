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

/**
 * Bounded In-Process Sliding-Window Counter Fallback Limiter.
 *
 * Implements the weighted two-window sliding counter algorithm (avoids
 * fixed-window boundary bursts with O(1) memory per key) with strict
 * cardinality cap (`maxEntries`, LRU eviction).
 *
 * Used automatically when the shared Redis store times out, errors, or is
 * circuit-broken so sensitive routes (`auth`, `create`, `verify`) never
 * degrade into completely unthrottled traffic.
 */

export interface LocalLimitResult {
	readonly success: boolean;
	readonly limit: number;
	readonly remaining: number;
	readonly reset: number;
}

interface WindowEntry {
	windowStart: number;
	prevCount: number;
	currCount: number;
}

/**
 * Carry `existing` into the window starting at `currentWindowStart` (fresh entry if stale).
 * Never regresses backwards in time: if a late/stale timestamp arrives for an older window,
 * keep `existing` intact so newer window counts can never be wiped.
 */
function rollWindow(
	existing: WindowEntry | undefined,
	currentWindowStart: number,
	windowMs: number,
): WindowEntry {
	if (existing && currentWindowStart <= existing.windowStart) {
		return existing;
	}
	if (existing?.windowStart === currentWindowStart - windowMs) {
		return {
			windowStart: currentWindowStart,
			prevCount: existing.currCount,
			currCount: 0,
		};
	}
	return { windowStart: currentWindowStart, prevCount: 0, currCount: 0 };
}

/** Share of the previous window still inside the sliding window at `nowMs`. */
function previousWindowWeight(
	nowMs: number,
	currentWindowStart: number,
	windowMs: number,
): number {
	const elapsed = Math.max(0, nowMs - currentWindowStart);
	return Math.max(0, 1 - elapsed / windowMs);
}

/**
 * Earliest time `cost` more fits under `limit` if no other traffic arrives: later in
 * this window once the previous window's weight has decayed enough, or else in the
 * next window once this window's count (then the previous one) has.
 */
function earliestRetry(
	entry: WindowEntry,
	limit: number,
	windowMs: number,
	cost: number,
): number {
	const room = limit - cost;
	if (entry.currCount <= room) {
		const decay =
			entry.prevCount > 0
				? 1 - (room - entry.currCount) / entry.prevCount
				: 0;
		return Math.ceil(entry.windowStart + windowMs * Math.max(0, decay));
	}
	const decay = 1 - Math.max(0, room) / entry.currCount;
	return Math.ceil(entry.windowStart + windowMs * (1 + decay));
}

export class LocalSlidingWindowLimiter {
	private readonly buckets = new Map<string, WindowEntry>();
	private readonly maxEntries: number;

	constructor(maxEntries = 2048) {
		this.maxEntries = maxEntries;
	}

	/**
	 * Evaluate and consume `cost` (default 1) against `key` for `(limit, windowMs)`.
	 */
	consume(
		key: string,
		limit: number,
		windowMs: number,
		nowMs = Date.now(),
		cost = 1,
	): LocalLimitResult {
		const effectiveLimit = Math.max(1, limit);
		const currentWindowStart = Math.floor(nowMs / windowMs) * windowMs;

		const existing = this.buckets.get(key);
		const entry = rollWindow(existing, currentWindowStart, windowMs);
		const effectiveNowMs = Math.max(nowMs, entry.windowStart);
		const reset = entry.windowStart + windowMs;
		if (existing) {
			// Refresh LRU position
			this.buckets.delete(key);
		}

		const prevWeight = previousWindowWeight(
			effectiveNowMs,
			entry.windowStart,
			windowMs,
		);
		const estimatedBefore = entry.prevCount * prevWeight + entry.currCount;

		if (estimatedBefore + cost > effectiveLimit) {
			this.insertBounded(key, entry);
			return {
				success: false,
				limit: effectiveLimit,
				remaining: 0,
				// A denial reports when a retry fits, which can be after the window ends
				reset: earliestRetry(entry, effectiveLimit, windowMs, cost),
			};
		}

		entry.currCount += cost;
		this.insertBounded(key, entry);

		const remaining = Math.max(
			0,
			Math.floor(effectiveLimit - (entry.prevCount * prevWeight + entry.currCount)),
		);

		return {
			success: true,
			limit: effectiveLimit,
			remaining,
			reset,
		};
	}

	/**
	 * Read `key` for `(limit, windowMs)` without consuming or touching LRU order.
	 * `success` reports whether `cost` (default 1) more would currently be allowed.
	 */
	peek(
		key: string,
		limit: number,
		windowMs: number,
		nowMs = Date.now(),
		cost = 1,
	): LocalLimitResult {
		const effectiveLimit = Math.max(1, limit);
		const currentWindowStart = Math.floor(nowMs / windowMs) * windowMs;
		const entry = rollWindow(
			this.buckets.get(key),
			currentWindowStart,
			windowMs,
		);
		const effectiveNowMs = Math.max(nowMs, entry.windowStart);
		const prevWeight = previousWindowWeight(
			effectiveNowMs,
			entry.windowStart,
			windowMs,
		);
		const used = entry.prevCount * prevWeight + entry.currCount;
		const success = used + cost <= effectiveLimit;

		return {
			success,
			limit: effectiveLimit,
			remaining: Math.max(0, Math.floor(effectiveLimit - used)),
			reset: success
				? entry.windowStart + windowMs
				: earliestRetry(entry, effectiveLimit, windowMs, cost),
		};
	}

	/**
	 * Give back `cost` (default 1) consumed for `key` in the current window, without
	 * touching LRU order. Tokens taken in an earlier window are not refunded, and the
	 * count never drops below zero, so a refund can never add budget.
	 */
	refund(key: string, windowMs: number, nowMs = Date.now(), cost = 1): void {
		const entry = this.buckets.get(key);
		const currentWindowStart = Math.floor(nowMs / windowMs) * windowMs;
		if (!entry || entry.windowStart !== currentWindowStart) return;
		this.buckets.set(key, {
			...entry,
			currCount: Math.max(0, entry.currCount - cost),
		});
	}

	private insertBounded(key: string, entry: WindowEntry): void {
		if (this.buckets.size >= this.maxEntries) {
			const oldestKey = this.buckets.keys().next().value;
			if (oldestKey !== undefined) {
				this.buckets.delete(oldestKey);
			}
		}
		this.buckets.set(key, entry);
	}

	get size(): number {
		return this.buckets.size;
	}

	clear(): void {
		this.buckets.clear();
	}
}
