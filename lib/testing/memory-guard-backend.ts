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
 * Test-only in-memory stand-in for the Redis-backed API guard store.
 *
 * Each limiter policy counts with a real sliding window at its configured
 * `tokens / windowSeconds` (token-bucket policies are approximated by a window
 * of the same size), and bans are read from a mutable set of IPs. Never import
 * this from runtime code.
 */

import type { GuardBackend } from "../api-guard";
import { PERMANENT_BAN_SCORE } from "../ban-keys";
import { LocalSlidingWindowLimiter } from "../local-fallback-limiter";
import {
	type LimiterKind,
	type Limiters,
	RATE_LIMITS,
	type RateLimiter,
} from "../rate-limit";

export interface MemoryGuardBackend {
	readonly backend: GuardBackend;
	/** Normalized IPs that the ban lookup reports as permanently banned. */
	readonly bannedIps: Set<string>;
	/** Identifiers charged (`limit` calls taking tokens) per limiter, in call order. */
	readonly charged: Readonly<Record<LimiterKind, readonly string[]>>;
	/** Identifiers refunded (`limit` calls with a negative rate) per limiter, in call order. */
	readonly refunded: Readonly<Record<LimiterKind, readonly string[]>>;
}

export function createMemoryGuardBackend(
	now: () => number = Date.now,
): MemoryGuardBackend {
	const bannedIps = new Set<string>();
	const kinds = Object.keys(RATE_LIMITS) as LimiterKind[];
	const perKind = () =>
		Object.fromEntries(kinds.map((kind) => [kind, [] as string[]])) as Record<
			LimiterKind,
			string[]
		>;
	const charged = perKind();
	const refunded = perKind();

	const makeLimiter = (kind: LimiterKind): RateLimiter => {
		const cfg = RATE_LIMITS[kind];
		const windowMs = cfg.windowSeconds * 1000;
		const store = new LocalSlidingWindowLimiter();
		return {
			limit: async (identifier, options) => {
				const rate = options?.rate ?? 1;
				if (rate < 0) {
					refunded[kind].push(identifier);
					store.refund(identifier, windowMs, now(), -rate);
					return {
						...store.peek(identifier, cfg.tokens, windowMs, now()),
						success: true,
					};
				}
				charged[kind].push(identifier);
				return store.consume(identifier, cfg.tokens, windowMs, now(), rate);
			},
			getRemaining: async (identifier) => {
				const { limit, remaining, reset } = store.peek(
					identifier,
					cfg.tokens,
					windowMs,
					now(),
				);
				return { limit, remaining, reset };
			},
		};
	};

	const limiters = Object.fromEntries(
		kinds.map((kind) => [kind, makeLimiter(kind)]),
	) as Limiters;

	return {
		backend: {
			bans: {
				lookup: async (ip) => ({
					ipScore: bannedIps.has(ip) ? PERMANENT_BAN_SCORE : null,
					slowScore: null,
					cidrs: [],
				}),
			},
			limiters,
		},
		bannedIps,
		charged,
		refunded,
	};
}
