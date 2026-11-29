/**
 * Copyright 2025 Mike Odnis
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
 * Distributed Upstash Redis rate limiters cached per Redis client.
 *
 * Algorithm selection per route class:
 * - Token Bucket (`Ratelimit.tokenBucket`) for burst-tolerant reads (`redirect`, `api`)
 * - Sliding Window (`Ratelimit.slidingWindow`) for strict / expensive / auth routes
 *   (`auth`, `create`, `verify`, `ai`, `slow`) and failed credential attempts
 *   (`credential`: API keys per client IP; `login`: passwords per client IP;
 *   `account`: passwords per sign-in email and client network; `accountCeiling`:
 *   passwords per sign-in email from everywhere) and per-account budgets
 *   (`verifyAccount`: URL checks per signed-in account)
 *
 * Keying: every policy charges the client-IP bucket. Policies with `identityBucket`
 * additionally charge a per-identity bucket (`user:<id>` / `apikey:<hash>`), so a
 * caller-supplied identity can only add limits, never replace the IP bucket.
 *
 * Matches production tuning:
 * - `analytics: false` (prevents writing unbounded `ratelimit:*:events:*` keys)
 * - `timeout: 0` (the API guard races the full lookup against its own 300ms budget)
 * - WeakMap cache keeps Ratelimit's in-memory blocked-identifier cache across requests
 */

import { Ratelimit } from "@upstash/ratelimit";
import type { Redis } from "@upstash/redis";

export type LimiterKind =
	| "api"
	| "auth"
	| "create"
	| "verify"
	| "redirect"
	| "ai"
	| "slow"
	| "credential"
	| "login"
	| "account"
	| "accountCeiling"
	| "verifyAccount";

export type LimiterAlgorithm = "sliding-window" | "token-bucket";
export type LimiterFailureMode = "local-fallback" | "local-strict";

export interface RateLimitResult {
	readonly success: boolean;
	readonly limit: number;
	readonly remaining: number;
	readonly reset: number;
}

/** Remaining budget read without consuming a token. */
export type RateLimitSnapshot = Omit<RateLimitResult, "success">;

export interface RateLimitOptions {
	/**
	 * Tokens to take (default 1). A negative rate gives tokens back without a limit
	 * check; only sliding-window policies support it (used to refund login attempts).
	 */
	readonly rate?: number;
}

export interface RateLimiter {
	/** Consume `options.rate` tokens (default 1) for `identifier`. */
	limit(
		identifier: string,
		options?: RateLimitOptions,
	): Promise<RateLimitResult>;
	/** Read the remaining budget for `identifier` without consuming a token. */
	getRemaining(identifier: string): Promise<RateLimitSnapshot>;
}

export type Limiters = Record<LimiterKind, RateLimiter>;

export interface RateLimitPolicyConfig {
	readonly tokens: number;
	readonly window: `${number} s`;
	readonly windowSeconds: number;
	readonly prefix: `ratelimit:${string}`;
	readonly algorithm: LimiterAlgorithm;
	readonly refillRate?: number;
	readonly refillInterval?: `${number} s`;
	readonly failureMode: LimiterFailureMode;
	/** Per-instance fallback cap when Redis is unavailable/circuit-open. */
	readonly localFallbackLimit: number;
	/**
	 * When true, a request carrying an identity (`user:<id>` / `apikey:<hash>`) is charged
	 * to a per-identity bucket in addition to (never instead of) its client-IP bucket.
	 */
	readonly identityBucket: boolean;
}

/** Policy & Redis key prefix for each route class. */
export const RATE_LIMITS = {
	api: {
		tokens: 30,
		window: "60 s",
		windowSeconds: 60,
		prefix: "ratelimit:api",
		algorithm: "token-bucket",
		refillRate: 15,
		refillInterval: "30 s",
		failureMode: "local-fallback",
		localFallbackLimit: 30,
		identityBucket: true,
	},
	auth: {
		tokens: 5,
		window: "10 s",
		windowSeconds: 10,
		prefix: "ratelimit:auth",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 3,
		identityBucket: false,
	},
	create: {
		tokens: 10,
		window: "60 s",
		windowSeconds: 60,
		prefix: "ratelimit:create",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 5,
		identityBucket: true,
	},
	verify: {
		tokens: 15,
		window: "60 s",
		windowSeconds: 60,
		prefix: "ratelimit:verify",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 8,
		identityBucket: false,
	},
	redirect: {
		tokens: 100,
		window: "60 s",
		windowSeconds: 60,
		prefix: "ratelimit:redirect",
		algorithm: "token-bucket",
		refillRate: 50,
		refillInterval: "30 s",
		failureMode: "local-fallback",
		localFallbackLimit: 100,
		identityBucket: true,
	},
	ai: {
		tokens: 20,
		window: "86400 s",
		windowSeconds: 86_400,
		prefix: "ratelimit:ai",
		algorithm: "sliding-window",
		failureMode: "local-fallback",
		localFallbackLimit: 10,
		identityBucket: true,
	},
	slow: {
		tokens: 1,
		window: "30 s",
		windowSeconds: 30,
		prefix: "ratelimit:slowmode",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 1,
		identityBucket: false,
	},
	// Wrong `sk_` API keys per client IP, recorded after each failed lookup. Password
	// logins have their own `login` bucket, so mistyped passwords never lock out valid
	// keys on the same IP. A 429's reset (end of the current fixed window) is when the
	// next attempt is accepted at the latest, not when the full budget returns.
	credential: {
		tokens: 5,
		window: "900 s",
		windowSeconds: 900,
		prefix: "ratelimit:credential",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 3,
		identityBucket: false,
	},
	// Password sign-in budgets. Every attempt is reserved up front with
	// `reserveLoginAttempt` (in this order: `login`, `account`, `accountCeiling`) and
	// refunded when the password is right; a bucket that refuses gives back the ones
	// charged before it, so a refused guess never spends a later bucket.
	//
	// Failed logins per client IP (IPv6 per /64) across all accounts: caps how many
	// accounts one network can try. Twice the per-account budget, so a few people
	// behind one NAT can each mistype a password.
	login: {
		tokens: 10,
		window: "900 s",
		windowSeconds: 900,
		prefix: "ratelimit:login",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 5,
		identityBucket: false,
	},
	// Failed logins per account (a keyed hash of the normalized email) AND client
	// network: the strict guessing budget. Spending it locks only that network out of
	// that account, so a guesser elsewhere cannot lock the owner out with it.
	account: {
		tokens: 5,
		window: "900 s",
		windowSeconds: 900,
		prefix: "ratelimit:account-net",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 3,
		identityBucket: false,
	},
	// Failed logins per account from all networks together: the hard cap on guesses
	// spread over many IPs, at most 50 per 5 minutes (600 an hour). Ten times the
	// per-network budget, so refusing the owner takes at least 10 networks within
	// 5 minutes and about 30 to keep it up (each adds only 5 per 15 minutes), and the
	// short window lets the owner back in within 5 to 10 minutes after guessing stops.
	accountCeiling: {
		tokens: 50,
		window: "300 s",
		windowSeconds: 300,
		prefix: "ratelimit:account-all",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 25,
		identityBucket: false,
	},
	// URL checks (`/api/security/verify`) per signed-in account, charged by the handler
	// after authentication on top of the per-IP `verify` limit. Every check can spend
	// several Safe Browsing lookups, and accounts are free to create, so this keeps one
	// account from spending the shared quota. Link creation runs the same checks and
	// is budgeted by `create` instead.
	verifyAccount: {
		tokens: 20,
		window: "3600 s",
		windowSeconds: 3600,
		prefix: "ratelimit:verify-account",
		algorithm: "sliding-window",
		failureMode: "local-strict",
		localFallbackLimit: 10,
		identityBucket: false,
	},
} as const satisfies Record<LimiterKind, RateLimitPolicyConfig>;

const cache = new WeakMap<Redis, Limiters>();

function createLimiter(redis: Redis, kind: LimiterKind): Ratelimit {
	const cfg: RateLimitPolicyConfig = RATE_LIMITS[kind];
	const algorithm =
		cfg.algorithm === "token-bucket" && cfg.refillRate && cfg.refillInterval
			? Ratelimit.tokenBucket(cfg.refillRate, cfg.refillInterval, cfg.tokens)
			: Ratelimit.slidingWindow(cfg.tokens, cfg.window);

	return new Ratelimit({
		redis,
		limiter: algorithm,
		prefix: cfg.prefix,
		analytics: false,
		timeout: 0,
	});
}

/**
 * Build or retrieve the rate limiters bound to `redis`.
 */
export function getLimiters(redis: Redis): Limiters {
	const existing = cache.get(redis);
	if (existing) return existing;

	const limiters: Limiters = {
		api: createLimiter(redis, "api"),
		auth: createLimiter(redis, "auth"),
		create: createLimiter(redis, "create"),
		verify: createLimiter(redis, "verify"),
		redirect: createLimiter(redis, "redirect"),
		ai: createLimiter(redis, "ai"),
		slow: createLimiter(redis, "slow"),
		credential: createLimiter(redis, "credential"),
		login: createLimiter(redis, "login"),
		account: createLimiter(redis, "account"),
		accountCeiling: createLimiter(redis, "accountCeiling"),
		verifyAccount: createLimiter(redis, "verifyAccount"),
	};
	cache.set(redis, limiters);
	return limiters;
}

/**
 * Format a rate-limit reset timestamp (ms or seconds) for human-readable errors.
 */
export function getRateLimitReset(reset: number): string {
	// Upstash Ratelimit returns reset in milliseconds; support seconds too if < 1e12
	const ms = reset < 1_000_000_000_000 ? reset * 1000 : reset;
	return new Date(ms).toLocaleString();
}

export interface RateLimitHeaderInfo {
	readonly limit: number;
	readonly remaining: number;
	readonly reset: number;
	readonly windowSeconds?: number;
}

/**
 * Build both standard IETF draft `RateLimit-*` + `RateLimit-Policy` headers
 * (delta-seconds reset) and legacy `X-RateLimit-*` headers (+ RFC 9110 `Retry-After` on 429).
 */
export function buildRateLimitHeaders(
	info: RateLimitHeaderInfo,
	options: { isLimited?: boolean; nowMs?: number } = {},
): Record<string, string> {
	const nowMs = options.nowMs ?? Date.now();
	const resetMs =
		info.reset < 1_000_000_000_000 ? info.reset * 1000 : info.reset;
	const deltaSeconds = Math.max(1, Math.ceil((resetMs - nowMs) / 1000));
	const remaining = Math.max(0, info.remaining);

	const headers: Record<string, string> = {
		"RateLimit-Limit": String(info.limit),
		"RateLimit-Remaining": String(remaining),
		"RateLimit-Reset": String(deltaSeconds),
		"X-RateLimit-Limit": String(info.limit),
		"X-RateLimit-Remaining": String(remaining),
		"X-RateLimit-Reset": String(info.reset),
	};

	if (info.windowSeconds && info.windowSeconds > 0) {
		headers["RateLimit-Policy"] = `${info.limit};w=${info.windowSeconds}`;
	}

	if (options.isLimited) {
		headers["Retry-After"] = String(deltaSeconds);
	}

	return headers;
}
