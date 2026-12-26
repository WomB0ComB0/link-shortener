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
 * Distributed per-request ban and rate-limit API guard.
 *
 * Runs one parallel Redis round trip per API request:
 * - Pipelined read of `bans:ip`, `bans:slow`, and active `bans:cidr` ranges
 * - Concurrent distributed rate-limit check (Token Bucket for bursty reads,
 *   Sliding Window for strict/expensive/auth routes). Every request is charged to
 *   its normalized client-IP bucket; policies with `identityBucket` also charge a
 *   per-identity bucket (`user:<id>` or `apikey:<hash>`) and the stricter result wins.
 *   `auth`, `verify`, and slow mode are keyed by client IP only. On Redis every bucket
 *   is charged in the same round trip, so a request one bucket denies still spends the
 *   others; the local fallback checks the IP bucket first.
 * - Credential budgets: wrong API keys per client IP (`credential` policy) use a
 *   non-consuming pre-check plus a per-failure counter. `reserveLoginAttempt` (password
 *   logins) instead charges an attempt up front to its own per-IP bucket (`login`), so
 *   mistyped passwords never lock out API keys, and with an account key also to that
 *   account's strict per-network bucket (`account`) and its higher overall ceiling
 *   (`accountCeiling`), refunding all of them on success.
 *
 * Resilient failure handling:
 * - Raced against a strict 300ms time budget with a circuit breaker
 *   (2 consecutive failures -> 30s cooldown).
 * - When Redis times out, errors, or the circuit breaker is open, falls back
 *   to an in-process bounded sliding-window counter (`LocalSlidingWindowLimiter`)
 *   with strict per-instance caps on sensitive routes (`auth`, `create`, `verify`)
 *   so Redis hiccups never stall traffic AND never disable brute-force protection.
 */

import type { Redis } from "@upstash/redis";
import { BAN_KEYS, isActiveScore, MAX_ACTIVE_CIDRS } from "./ban-keys";
import { isLoopbackExempt } from "./get-ip";
import { findMatchingCidr, isLoopbackIp, normalizeIp, rateLimitKey } from "./ip";
import { LocalSlidingWindowLimiter } from "./local-fallback-limiter";
import {
	getLimiters,
	type LimiterKind,
	type Limiters,
	RATE_LIMITS,
	type RateLimitResult,
} from "./rate-limit";
import { GUARD_BUDGET_MS, getGuardRedis } from "./redis-guard";
import { normalizeRequestPath } from "./request-path";

/** Cooldown duration (ms) once Redis failures reach threshold. */
export const GUARD_COOLDOWN_MS = 30_000;

/** Consecutive failed/timed-out lookups before opening the circuit breaker. */
export const GUARD_FAILURE_THRESHOLD = 2;

/** Fallback rate-limit identifier when client IP is missing/unparseable. */
export const UNKNOWN_CLIENT_KEY = "unknown";

export interface BanLookupResult {
	readonly ipScore: unknown;
	readonly slowScore: unknown;
	readonly cidrs: readonly unknown[];
}

export interface BanLookup {
	lookup(
		ip: string,
		now: number,
		maxCidrs: number,
	): Promise<BanLookupResult>;
}

export interface GuardBackend {
	readonly bans: BanLookup;
	readonly limiters: Limiters;
}

export interface GuardHeaders {
	readonly limit: number;
	readonly remaining: number;
	readonly reset: number;
	readonly windowSeconds?: number;
	readonly policy?: LimiterKind;
	readonly fallback?: boolean;
}

export type GuardVerdict =
	| { readonly kind: "allow"; readonly rateLimit?: GuardHeaders }
	| { readonly kind: "ban" }
	| {
			readonly kind: "limit";
			readonly limit: number;
			readonly remaining: number;
			readonly reset: number;
			readonly windowSeconds?: number;
			readonly policy?: LimiterKind;
			readonly fallback?: boolean;
	  };

/** Route-level policies returned by `classifyRequest`. */
export type RouteLimiterKind = Exclude<
	LimiterKind,
	"slow" | "credential" | "login" | "account" | "accountCeiling" | "verifyAccount"
>;

/**
 * Failed-credential budgets: wrong API keys per client IP (`credential`), wrong
 * passwords per client IP (`login`), per account and client network (`account`), and
 * per account overall (`accountCeiling`).
 */
type CredentialKind = Extract<
	LimiterKind,
	"credential" | "login" | "account" | "accountCeiling"
>;

/** Credential budgets keyed by the client IP alone. */
type ClientCredentialKind = Extract<CredentialKind, "credential" | "login">;

/** Budgets charged per authenticated account by a handler (see `chargeAccountBudget`). */
export type AccountBudgetKind = Extract<LimiterKind, "verifyAccount">;

/** Buckets keyed by something other than the route's client IP. */
type KeyedKind = CredentialKind | AccountBudgetKind;

export interface GuardPolicy {
	readonly checkBans: boolean;
	readonly limiter: RouteLimiterKind;
}

export interface GuardRequest {
	readonly method: string;
	readonly pathname: string;
	readonly clientIp: string;
	/**
	 * Optional identity-scoped rate-limit key (e.g. `user:<id>` or `apikey:<sha256-prefix>`).
	 * Adds a per-identity bucket on policies with `identityBucket`; the client-IP bucket
	 * is always charged as well. NEVER pass a raw bearer token or raw API key.
	 */
	readonly identityKey?: string;
}

export interface GuardTelemetryEvent {
	readonly policy: LimiterKind;
	readonly verdict: GuardVerdict["kind"];
	readonly durationMs: number;
	readonly storeError?: boolean;
	readonly storeTimeout?: boolean;
	readonly circuitOpened?: boolean;
	readonly usedLocalFallback?: boolean;
}

export interface ApiGuardOptions {
	readonly getBackend: () => GuardBackend | null;
	readonly now?: () => number;
	readonly budgetMs?: number;
	readonly cooldownMs?: number;
	readonly failureThreshold?: number;
	readonly report?: (error: unknown) => void;
	readonly onEvent?: (event: GuardTelemetryEvent) => void;
	/** Enable bounded in-process fallback when Redis is degraded/circuit-open (default: true). */
	readonly enableLocalFallback?: boolean;
	/**
	 * Let loopback clients skip rate limits, bans and the per-IP credential budgets
	 * (default: dev builds only, see `isLoopbackExempt`). Per-account login budgets
	 * apply either way.
	 */
	readonly exemptLoopback?: boolean;
}

export interface CredentialAttemptOptions {
	/**
	 * Opaque per-account key (for example a hash of the normalized sign-in email).
	 * The attempt is then also charged to the account's bucket for this client network
	 * (`account`) and to its overall ceiling (`accountCeiling`), so guesses spread over
	 * many IPs stay capped while one network cannot lock the account out for everyone.
	 * NEVER pass a raw email or credential.
	 */
	readonly accountKey?: string;
}

/** One login attempt charged up front by `reserveLoginAttempt`. */
export interface CredentialReservation {
	/** `limit` when the budget was already spent; nothing was charged then. */
	readonly verdict: GuardVerdict;
	/**
	 * Give the attempt back once the credential checks out. Safe to call more than
	 * once and never throws; a no-op when nothing was charged.
	 */
	release(): Promise<void>;
}

export interface ApiGuard {
	/** Never throws: on any internal failure falls back safely. */
	check(request: GuardRequest): Promise<GuardVerdict>;
	/**
	 * Non-consuming check of the wrong-API-key budget for `clientIp`.
	 * Returns `limit` once the budget is used up, so callers can refuse before
	 * verifying anything. Never throws.
	 */
	checkCredentialLockout(clientIp: string): Promise<GuardVerdict>;
	/**
	 * Record one wrong API key for `clientIp`.
	 * Returns `limit` when the attempt exceeds the budget. Never throws.
	 */
	recordCredentialFailure(clientIp: string): Promise<GuardVerdict>;
	/**
	 * Charge one password login attempt for `clientIp` (and for `options.accountKey`,
	 * if given) before verifying it, atomic on the shared store, so parallel attempts
	 * can never exceed any budget. When any budget is spent nothing stays charged and
	 * the verdict is `limit`. Release the reservation when the password is right.
	 * Never throws.
	 */
	reserveLoginAttempt(
		clientIp: string,
		options?: CredentialAttemptOptions,
	): Promise<CredentialReservation>;
	/**
	 * Charge one request to `kind`'s budget for an authenticated account, for example
	 * `user:<id>` once auth has run. Returns `limit` once that budget is spent (nothing
	 * is charged then). Never throws. NEVER pass a raw credential.
	 */
	chargeAccountBudget(
		kind: AccountBudgetKind,
		accountKey: string,
	): Promise<GuardVerdict>;
}

export class GuardTimeoutError extends Error {
	constructor(budgetMs: number) {
		super(`API guard lookup exceeded ${budgetMs} ms`);
		this.name = "GuardTimeoutError";
	}
}

const ALLOW: GuardVerdict = { kind: "allow" };
const BAN: GuardVerdict = { kind: "ban" };
const NOT_LISTED: BanLookupResult = {
	ipScore: null,
	slowScore: null,
	cidrs: [],
};
const TIMED_OUT = Symbol("timed-out");

const isUnder = (pathname: string, prefix: string): boolean =>
	pathname === prefix || pathname.startsWith(`${prefix}/`);

const API_RESERVED_FIRST_SEGMENTS = new Set([
	"admin",
	"auth",
	"health",
	"keys",
	"links",
	"og",
	"security",
]);

/**
 * Classify an incoming request into its guard policy, or `null` if unguarded.
 *
 * The path is normalized first (query dropped, repeated and trailing slashes removed),
 * because the router still dispatches `/api/links/create/` to the create handler.
 *
 * - Non-API routes, CORS preflights (`OPTIONS`), `/api/health`, and `/api/og` are unguarded.
 * - `/api/admin/*` skips ban/slow lists (prevents operator lockout) and uses `auth`.
 * - `/api/auth/*` uses `auth` (5 req / 10s, strict sliding window, keyed by client IP),
 *   except the session read (`GET /api/auth/me`) and `POST /api/auth/logout`, which use
 *   `api` so signed-in users on a shared IP do not compete with login/register attempts.
 * - `/api/links/create` and `PATCH /api/links/update` use `create` (10 req / 60s, runs 9-stage verifier).
 * - `/api/security/verify` uses `verify` (15 req / 60s, runs 9-stage OSINT verifier).
 * - `/api/links/analytics` uses `ai` (20 req / 24h).
 * - `/api/<code>` redirect hot path uses `redirect` (100 req / 60s, token bucket).
 * - All other `/api/*` routes use `api` (30 req / 60s, token bucket).
 */
export function classifyRequest(
	method: string,
	rawPathname: string,
): GuardPolicy | null {
	const pathname = normalizeRequestPath(rawPathname);
	if (!pathname.startsWith("/api/")) return null;
	const upperMethod = method.toUpperCase();
	if (upperMethod === "OPTIONS") return null;
	if (isUnder(pathname, "/api/health")) return null;
	if (isUnder(pathname, "/api/og")) return null;
	if (isUnder(pathname, "/api/admin")) {
		return { checkBans: false, limiter: "auth" };
	}
	if (isUnder(pathname, "/api/auth")) {
		const isSessionRead =
			pathname === "/api/auth/me" &&
			(upperMethod === "GET" || upperMethod === "HEAD");
		const isLogout = pathname === "/api/auth/logout" && upperMethod === "POST";
		return {
			checkBans: true,
			limiter: isSessionRead || isLogout ? "api" : "auth",
		};
	}
	if (
		pathname === "/api/links/create" ||
		(pathname === "/api/links/update" && upperMethod === "PATCH")
	) {
		return { checkBans: true, limiter: "create" };
	}
	if (isUnder(pathname, "/api/security/verify")) {
		return { checkBans: true, limiter: "verify" };
	}
	if (isUnder(pathname, "/api/links/analytics")) {
		return { checkBans: true, limiter: "ai" };
	}
	const rest = pathname.slice("/api/".length);
	if (
		(upperMethod === "GET" || upperMethod === "HEAD") &&
		rest.length > 0 &&
		!rest.includes("/") &&
		!API_RESERVED_FIRST_SEGMENTS.has(rest.toLowerCase())
	) {
		return { checkBans: true, limiter: "redirect" };
	}
	return { checkBans: true, limiter: "api" };
}

function toLimitVerdict(
	result: RateLimitResult,
	policy: LimiterKind,
	fallback = false,
): GuardVerdict {
	return {
		kind: "limit",
		limit: result.limit,
		remaining: Math.max(0, result.remaining),
		reset: result.reset,
		windowSeconds: RATE_LIMITS[policy].windowSeconds,
		policy,
		...(fallback ? { fallback: true } : {}),
	};
}

function attempt<T>(call: () => Promise<T>): Promise<T> {
	try {
		return call();
	} catch (error) {
		return Promise.reject(error);
	}
}

interface Evaluation {
	readonly verdict: GuardVerdict;
	readonly failed: boolean;
	readonly error?: unknown;
}

type StoreOutcome<T> =
	| { readonly ok: true; readonly value: T }
	| {
			readonly ok: false;
			readonly storeTimeout?: boolean;
			readonly storeError?: boolean;
			readonly circuitOpened?: boolean;
	  };

const STORE_UNAVAILABLE: StoreOutcome<never> = { ok: false };

/** Where a consumed credential attempt was counted, for a later refund. */
interface CredentialCharge {
	readonly kind: KeyedKind;
	readonly store: "shared" | "local";
	readonly key: string;
	/** End of the fixed window the token was taken in. */
	readonly reset: number;
}

interface CredentialOutcome {
	readonly verdict: GuardVerdict;
	readonly charge?: CredentialCharge;
}

/** Client-IP bucket key (IPv6 collapsed to its /64); charged on every guarded request. */
function clientBucketKey(ip: string | null): string {
	return ip ? rateLimitKey(ip) : UNKNOWN_CLIENT_KEY;
}

/** `clientBucketKey` of a raw client address; never throws. */
function clientNetworkKey(clientIp: string): string {
	try {
		return clientBucketKey(normalizeIp(clientIp));
	} catch {
		return UNKNOWN_CLIENT_KEY;
	}
}

/**
 * Buckets charged for `kind`: always the client-IP bucket, plus the identity bucket
 * when the policy opts in. An identity can add a limit but never replace the IP one.
 */
function bucketKeys(
	kind: LimiterKind,
	ip: string | null,
	identityKey: string | undefined,
): readonly [string, ...string[]] {
	const ipKey = clientBucketKey(ip);
	const identity = RATE_LIMITS[kind].identityBucket
		? identityKey?.trim()
		: undefined;
	return identity && identity !== ipKey ? [ipKey, identity] : [ipKey];
}

/**
 * Most restrictive of several bucket results: any denial beats an allowance
 * (latest reset among denials), otherwise the fewest remaining tokens.
 */
function strictest<T extends RateLimitResult>(
	results: readonly [T, ...T[]],
): T {
	const [first, ...rest] = results;
	return rest.reduce((worst, next) => {
		if (worst.success !== next.success) return next.success ? worst : next;
		if (!next.success) return next.reset > worst.reset ? next : worst;
		return next.remaining < worst.remaining ? next : worst;
	}, first);
}

function toAllowVerdict(
	result: RateLimitResult,
	policy: LimiterKind,
	fallback = false,
): GuardVerdict {
	return {
		kind: "allow",
		rateLimit: {
			limit: result.limit,
			remaining: result.remaining,
			reset: result.reset,
			windowSeconds: RATE_LIMITS[policy].windowSeconds,
			policy,
			...(fallback ? { fallback: true } : {}),
		},
	};
}

async function evaluate(
	{ bans, limiters }: GuardBackend,
	policy: GuardPolicy,
	ip: string | null,
	identityKey: string | undefined,
	now: number,
): Promise<Evaluation> {
	const ipKey = clientBucketKey(ip);
	const banIp = policy.checkBans ? ip : null;
	const limiter = limiters[policy.limiter];

	// Run pipelined ban lookup and every bucket check concurrently (1 RTT). Each bucket
	// is charged even when another one denies the request.
	const [[banRead], limitReads] = await Promise.all([
		Promise.allSettled([
			banIp
				? attempt(() => bans.lookup(banIp, now, MAX_ACTIVE_CIDRS))
				: Promise.resolve(NOT_LISTED),
		]),
		Promise.allSettled(
			bucketKeys(policy.limiter, ip, identityKey).map((key) =>
				attempt(() => limiter.limit(key)),
			),
		),
	]);

	const rejected = [banRead, ...limitReads].find(
		(r) => r.status === "rejected",
	);
	const failure = rejected
		? { failed: true, error: rejected.reason }
		: { failed: false };
	const { ipScore, slowScore, cidrs } =
		banRead.status === "fulfilled" ? banRead.value : NOT_LISTED;

	if (banIp) {
		const ipBanned = isActiveScore(ipScore, now);
		const cidr = ipBanned ? null : findMatchingCidr(banIp, cidrs);
		if (ipBanned || cidr) {
			console.info("Blocked banned client", {
				ip: banIp,
				...(cidr ? { cidr } : {}),
			});
			return { verdict: BAN, ...failure };
		}
	}

	const answered = limitReads.flatMap((r) =>
		r.status === "fulfilled" ? [r.value] : [],
	);
	const [firstDenied, ...moreDenied] = answered.filter((r) => !r.success);
	if (firstDenied) {
		return {
			verdict: toLimitVerdict(
				strictest([firstDenied, ...moreDenied]),
				policy.limiter,
			),
			...failure,
		};
	}

	if (banIp && isActiveScore(slowScore, now)) {
		try {
			// Slow mode is an IP-level sanction: key it by IP so no header can sidestep it
			const slowed = await limiters.slow.limit(ipKey);
			if (!slowed.success) {
				return { verdict: toLimitVerdict(slowed, "slow"), ...failure };
			}
			return { verdict: toAllowVerdict(slowed, "slow"), ...failure };
		} catch (error) {
			return {
				verdict: ALLOW,
				...(failure.failed ? failure : { failed: true, error }),
			};
		}
	}

	// Headers only when every bucket answered; otherwise `check` falls back locally
	const [firstAnswered, ...moreAnswered] = answered;
	if (!firstAnswered || answered.length !== limitReads.length) {
		return { verdict: { kind: "allow" }, ...failure };
	}
	return {
		verdict: toAllowVerdict(
			strictest([firstAnswered, ...moreAnswered]),
			policy.limiter,
		),
		...failure,
	};
}

/**
 * Create an API guard instance with timeout budget, circuit breaker,
 * per-policy local fallback limiter, and observability hooks.
 */
export function createApiGuard({
	getBackend,
	now = () => Date.now(),
	budgetMs = GUARD_BUDGET_MS,
	cooldownMs = GUARD_COOLDOWN_MS,
	failureThreshold = GUARD_FAILURE_THRESHOLD,
	report,
	onEvent,
	enableLocalFallback = true,
	exemptLoopback = isLoopbackExempt(),
}: ApiGuardOptions): ApiGuard {
	let skipUntil = 0;
	let consecutiveFailures = 0;
	const localLimiter = new LocalSlidingWindowLimiter(2048);
	const isExemptClient = (ip: string | null): boolean =>
		exemptLoopback && ip !== null && isLoopbackIp(ip);

	const emitEvent = (event: GuardTelemetryEvent): void => {
		if (!onEvent) return;
		try {
			onEvent(event);
		} catch {
			// Observability must never affect request flow.
		}
	};

	const evaluateLocalFallback = (
		policy: GuardPolicy,
		ip: string | null,
		identityKey: string | undefined,
		at: number,
	): GuardVerdict => {
		if (!enableLocalFallback) return ALLOW;
		const kind = policy.limiter;
		const cfg = RATE_LIMITS[kind];
		const [ipKey, ...identityKeys] = bucketKeys(kind, ip, identityKey);
		const consume = (key: string) =>
			localLimiter.consume(
				`${kind}:${key}`,
				cfg.localFallbackLimit,
				cfg.windowSeconds * 1000,
				at,
			);

		// Client-IP bucket first, so here a request the IP bucket denies never charges the
		// identity bucket (the Redis path charges all buckets in one round trip instead)
		const ipResult = consume(ipKey);
		if (!ipResult.success) {
			return toLimitVerdict(ipResult, kind, true);
		}
		const local = strictest([ipResult, ...identityKeys.map(consume)]);
		return local.success
			? toAllowVerdict(local, kind, true)
			: toLimitVerdict(local, kind, true);
	};

	const trip = (error: unknown, at: number): boolean => {
		consecutiveFailures += 1;
		if (consecutiveFailures < failureThreshold) {
			console.warn("API guard lookup failed; activating fallback", {
				consecutiveFailures,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
		const alreadyOpen = now() < skipUntil;
		skipUntil = Math.max(skipUntil, at + cooldownMs);
		if (alreadyOpen) return false;
		console.warn(
			"API guard circuit open; falling back to in-process limiter for cooldown window",
			{
				cooldownMs,
				error: error instanceof Error ? error.message : String(error),
			},
		);
		if (report) {
			try {
				report(error);
			} catch {
				// Reporting must never affect request flow.
			}
		}
		return true;
	};

	const check = async (request: GuardRequest): Promise<GuardVerdict> => {
		let policy: GuardPolicy | null;
		let ip: string | null;
		let backend: GuardBackend | null;
		const startedAt = now();
		const perfStart = performance.now();

		try {
			policy = classifyRequest(request.method, request.pathname);
			if (!policy) return ALLOW;
			ip = normalizeIp(request.clientIp);
			if (isExemptClient(ip)) return ALLOW;

			if (startedAt < skipUntil) {
				const fallbackVerdict = evaluateLocalFallback(
					policy,
					ip,
					request.identityKey,
					startedAt,
				);
				emitEvent({
					policy: policy.limiter,
					verdict: fallbackVerdict.kind,
					durationMs: performance.now() - perfStart,
					usedLocalFallback: enableLocalFallback,
				});
				return fallbackVerdict;
			}

			backend = getBackend();
			if (!backend) {
				const fallbackVerdict = evaluateLocalFallback(
					policy,
					ip,
					request.identityKey,
					startedAt,
				);
				emitEvent({
					policy: policy.limiter,
					verdict: fallbackVerdict.kind,
					durationMs: performance.now() - perfStart,
					usedLocalFallback: enableLocalFallback,
				});
				return fallbackVerdict;
			}
		} catch (error) {
			console.error("API guard could not inspect request", error);
			return ALLOW;
		}

		const lookup = evaluate(
			backend,
			policy,
			ip,
			request.identityKey,
			startedAt,
		);
		// Prevent unhandled rejection if deadline wins the race
		lookup.catch(() => undefined);

		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(TIMED_OUT), budgetMs);
		});

		try {
			const outcome = await Promise.race([lookup, deadline]);
			if (outcome === TIMED_OUT) {
				const fallbackAt = now();
				const circuitOpened = trip(new GuardTimeoutError(budgetMs), fallbackAt);
				const fallbackVerdict = evaluateLocalFallback(
					policy,
					ip,
					request.identityKey,
					fallbackAt,
				);
				emitEvent({
					policy: policy.limiter,
					verdict: fallbackVerdict.kind,
					durationMs: performance.now() - perfStart,
					storeTimeout: true,
					circuitOpened,
					usedLocalFallback: enableLocalFallback,
				});
				return fallbackVerdict;
			}

			let circuitOpened = false;
			const completedAt = now();
			if (outcome.failed) {
				circuitOpened = trip(outcome.error, completedAt);
			} else {
				consecutiveFailures = 0;
			}

			// If the Redis limiter call itself failed (no rateLimit headers produced), protect with local fallback
			if (
				outcome.failed &&
				outcome.verdict.kind === "allow" &&
				!outcome.verdict.rateLimit
			) {
				const fallbackVerdict = evaluateLocalFallback(
					policy,
					ip,
					request.identityKey,
					completedAt,
				);
				emitEvent({
					policy: policy.limiter,
					verdict: fallbackVerdict.kind,
					durationMs: performance.now() - perfStart,
					storeError: true,
					circuitOpened,
					usedLocalFallback: enableLocalFallback,
				});
				return fallbackVerdict;
			}

			emitEvent({
				policy: policy.limiter,
				verdict: outcome.verdict.kind,
				durationMs: performance.now() - perfStart,
				storeError: outcome.failed || undefined,
				circuitOpened: circuitOpened || undefined,
			});
			return outcome.verdict;
		} catch (error) {
			const fallbackAt = now();
			const circuitOpened = trip(error, fallbackAt);
			const fallbackVerdict = evaluateLocalFallback(
				policy,
				ip,
				request.identityKey,
				fallbackAt,
			);
			emitEvent({
				policy: policy.limiter,
				verdict: fallbackVerdict.kind,
				durationMs: performance.now() - perfStart,
				storeError: true,
				circuitOpened,
				usedLocalFallback: enableLocalFallback,
			});
			return fallbackVerdict;
		} finally {
			clearTimeout(timer);
		}
	};

	/**
	 * Run one call against the shared store under the same time budget and circuit
	 * breaker as `check`. Never rejects: resolves `ok: false` when the store is
	 * missing, circuit-open, slow, or failing so the caller can use the local fallback.
	 */
	const runOnStore = async <T>(
		call: (backend: GuardBackend) => Promise<T>,
		at: number,
	): Promise<StoreOutcome<T>> => {
		if (at < skipUntil) return STORE_UNAVAILABLE;
		let backend: GuardBackend | null;
		try {
			backend = getBackend();
		} catch (error) {
			console.error("API guard could not resolve its store", error);
			return { ok: false, storeError: true };
		}
		if (!backend) return STORE_UNAVAILABLE;

		const store = backend;
		const lookup = attempt(() => call(store));
		// Prevent unhandled rejection if deadline wins the race
		lookup.catch(() => undefined);

		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
			timer = setTimeout(() => resolve(TIMED_OUT), budgetMs);
		});

		try {
			const outcome = await Promise.race([lookup, deadline]);
			if (outcome === TIMED_OUT) {
				return {
					ok: false,
					storeTimeout: true,
					circuitOpened: trip(new GuardTimeoutError(budgetMs), now()),
				};
			}
			consecutiveFailures = 0;
			return { ok: true, value: outcome as T };
		} catch (error) {
			return { ok: false, storeError: true, circuitOpened: trip(error, now()) };
		} finally {
			clearTimeout(timer);
		}
	};

	const windowMsOf = (kind: KeyedKind): number =>
		RATE_LIMITS[kind].windowSeconds * 1000;

	/**
	 * One keyed bucket (see `KeyedKind`). `peek` reads without consuming; `consume`
	 * charges one attempt and reports where it was charged so a reservation can refund
	 * the same bucket.
	 */
	const evaluateKeyedBucket = async (
		kind: KeyedKind,
		key: string,
		mode: "peek" | "consume",
	): Promise<CredentialOutcome> => {
		const startedAt = now();
		const perfStart = performance.now();

		try {
			const localKey = `${kind}:${key}`;
			const cfg = RATE_LIMITS[kind];
			const windowMs = windowMsOf(kind);

			const stored = await runOnStore(
				async ({ limiters }): Promise<RateLimitResult> => {
					if (mode === "consume") return limiters[kind].limit(key);
					const snapshot = await limiters[kind].getRemaining(key);
					return { ...snapshot, success: snapshot.remaining > 0 };
				},
				startedAt,
			);

			const localResult = (): RateLimitResult | null => {
				if (!enableLocalFallback) return null;
				const fallbackAt = now();
				return mode === "consume"
					? localLimiter.consume(
							localKey,
							cfg.localFallbackLimit,
							windowMs,
							fallbackAt,
						)
					: localLimiter.peek(
							localKey,
							cfg.localFallbackLimit,
							windowMs,
							fallbackAt,
						);
			};

			// Explicit `=== false` keeps the union narrowing valid under non-strict tsconfigs
			const fallback = stored.ok === false;
			const result = stored.ok === true ? stored.value : localResult();
			const verdict = !result
				? ALLOW
				: result.success
					? toAllowVerdict(result, kind, fallback)
					: toLimitVerdict(result, kind, fallback);
			// A denied attempt is never charged, by Upstash or by the local limiter
			const charge: CredentialCharge | undefined =
				mode === "consume" && result?.success
					? fallback
						? { kind, store: "local", key: localKey, reset: result.reset }
						: { kind, store: "shared", key, reset: result.reset }
					: undefined;

			emitEvent({
				policy: kind,
				verdict: verdict.kind,
				durationMs: performance.now() - perfStart,
				...(stored.ok === false
					? {
							storeTimeout: stored.storeTimeout,
							storeError: stored.storeError,
							circuitOpened: stored.circuitOpened,
							usedLocalFallback: enableLocalFallback,
						}
					: {}),
			});
			return { verdict, ...(charge ? { charge } : {}) };
		} catch (error) {
			console.error("API guard could not evaluate a keyed budget", error);
			return { verdict: ALLOW };
		}
	};

	/** A per-client-IP credential budget; exempt loopback clients are not limited. */
	const evaluateClientCredential = async (
		kind: ClientCredentialKind,
		clientIp: string,
		mode: "peek" | "consume",
	): Promise<CredentialOutcome> => {
		try {
			const ip = normalizeIp(clientIp);
			if (isExemptClient(ip)) return { verdict: ALLOW };
			return await evaluateKeyedBucket(kind, clientBucketKey(ip), mode);
		} catch (error) {
			console.error("API guard could not evaluate credential attempt", error);
			return { verdict: ALLOW };
		}
	};

	/** Refund one reserved credential attempt to the bucket that was charged. */
	const refundCredential = async (charge: CredentialCharge): Promise<void> => {
		const at = now();
		// Only well inside the fixed window that took the token (the store picks its own
		// window at call time), so a refund never lands in a newer window and adds budget
		if (at + budgetMs >= charge.reset) return;
		try {
			if (charge.store === "local") {
				localLimiter.refund(charge.key, windowMsOf(charge.kind), at);
				return;
			}
			// If the store is unavailable the attempt stays counted, which fails safe
			await runOnStore(
				({ limiters }) => limiters[charge.kind].limit(charge.key, { rate: -1 }),
				at,
			);
		} catch (error) {
			console.error("API guard could not refund credential attempt", error);
		}
	};

	const refundAll = async (
		charges: readonly CredentialCharge[],
	): Promise<void> => {
		await Promise.all(charges.map(refundCredential));
	};

	const reserveLoginAttempt = async (
		clientIp: string,
		options: CredentialAttemptOptions = {},
	): Promise<CredentialReservation> => {
		const refused = (verdict: GuardVerdict): CredentialReservation => ({
			verdict,
			release: async () => undefined,
		});

		const byIp = await evaluateClientCredential("login", clientIp, "consume");
		if (byIp.verdict.kind === "limit") return refused(byIp.verdict);
		const charges: CredentialCharge[] = byIp.charge ? [byIp.charge] : [];

		const accountKey = options.accountKey?.trim();
		// Strictest first, one at a time: a guess the per-network budget refuses never
		// reaches the shared ceiling, so only fresh networks can fill it
		const accountBuckets: ReadonlyArray<readonly [CredentialKind, string]> =
			accountKey
				? [
						["account", `${accountKey}:${clientNetworkKey(clientIp)}`],
						["accountCeiling", accountKey],
					]
				: [];
		for (const [kind, key] of accountBuckets) {
			const outcome = await evaluateKeyedBucket(kind, key, "consume");
			if (outcome.verdict.kind === "limit") {
				// Refused before anything is checked, so earlier attempts are given back
				await refundAll(charges);
				return refused(outcome.verdict);
			}
			if (outcome.charge) charges.push(outcome.charge);
		}

		let pending: readonly CredentialCharge[] = charges;
		return {
			verdict: byIp.verdict,
			release: async () => {
				const toRefund = pending;
				pending = [];
				await refundAll(toRefund);
			},
		};
	};

	return {
		check,
		checkCredentialLockout: async (clientIp) =>
			(await evaluateClientCredential("credential", clientIp, "peek")).verdict,
		recordCredentialFailure: async (clientIp) =>
			(await evaluateClientCredential("credential", clientIp, "consume"))
				.verdict,
		reserveLoginAttempt,
		chargeAccountBudget: async (kind, accountKey) => {
			const key = accountKey.trim();
			if (!key) return ALLOW;
			return (await evaluateKeyedBucket(kind, key, "consume")).verdict;
		},
	};
}

/**
 * Single-HTTP-pipeline Redis ban lookup (ip score + slow score + active CIDRs).
 */
export function redisBanLookup(redis: Redis): BanLookup {
	return {
		lookup: async (ip, now, maxCidrs) => {
			const [ipScore, slowScore, cidrs] = await redis
				.pipeline()
				.zscore(BAN_KEYS.ip, ip)
				.zscore(BAN_KEYS.slow, ip)
				.zrange(BAN_KEYS.cidr, `(${now}` as `(${number}`, "+inf", {
					byScore: true,
					offset: 0,
					count: maxCidrs,
				})
				.exec<[unknown, unknown, unknown[]]>();
			return { ipScore, slowScore, cidrs: Array.isArray(cidrs) ? cidrs : [] };
		},
	};
}

let defaultBackend: GuardBackend | null | undefined;
let telemetryListener: ((event: GuardTelemetryEvent) => void) | null = null;

/** Register a global telemetry observer for the default production `apiGuard`. */
export function setApiGuardTelemetryListener(
	listener: ((event: GuardTelemetryEvent) => void) | null,
): void {
	telemetryListener = listener;
}

function getDefaultBackend(): GuardBackend | null {
	if (defaultBackend !== undefined) return defaultBackend;
	const redis = getGuardRedis();
	defaultBackend = redis
		? { bans: redisBanLookup(redis), limiters: getLimiters(redis) }
		: null;
	return defaultBackend;
}

/** Default production API guard backed by the dedicated guard Redis client. */
export const apiGuard: ApiGuard = createApiGuard({
	getBackend: getDefaultBackend,
	onEvent: (event) => {
		telemetryListener?.(event);
	},
});
