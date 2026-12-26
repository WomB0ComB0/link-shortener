import { describe, expect, it, vi } from "vitest";
import {
	classifyRequest,
	createApiGuard,
	type GuardBackend,
	type GuardTelemetryEvent,
	GuardTimeoutError,
} from "./api-guard";
import { PERMANENT_BAN_SCORE } from "./ban-keys";
import { buildRateLimitHeaders, RATE_LIMITS } from "./rate-limit";
import { GUARD_BUDGET_MS, guardRedisConfig } from "./redis-guard";
import { createMemoryGuardBackend } from "./testing/memory-guard-backend";

const randomApiKeyIdentity = (i: number) =>
	`apikey:${i.toString(16).padStart(16, "0")}`;

function makeBackend(
	overrides: Partial<{
		lookup: GuardBackend["bans"]["lookup"];
		limitResult: {
			success: boolean;
			limit: number;
			remaining: number;
			reset: number;
		};
		slowResult: {
			success: boolean;
			limit: number;
			remaining: number;
			reset: number;
		};
	}> = {},
): GuardBackend {
	const ok = overrides.limitResult ?? {
		success: true,
		limit: 30,
		remaining: 29,
		reset: Date.now() + 60_000,
	};
	const slow = overrides.slowResult ?? {
		success: true,
		limit: 1,
		remaining: 0,
		reset: Date.now() + 30_000,
	};
	const makeLimiter = (res: typeof ok) => ({
		limit: vi.fn().mockResolvedValue(res),
		getRemaining: vi.fn().mockResolvedValue({
			limit: res.limit,
			remaining: res.remaining,
			reset: res.reset,
		}),
	});
	return {
		bans: {
			lookup:
				overrides.lookup ??
				vi.fn().mockResolvedValue({ ipScore: null, slowScore: null, cidrs: [] }),
		},
		limiters: {
			api: makeLimiter(ok),
			auth: makeLimiter(ok),
			create: makeLimiter(ok),
			verify: makeLimiter(ok),
			redirect: makeLimiter(ok),
			ai: makeLimiter(ok),
			slow: makeLimiter(slow),
			credential: makeLimiter(ok),
			login: makeLimiter(ok),
			account: makeLimiter(ok),
			accountCeiling: makeLimiter(ok),
			verifyAccount: makeLimiter(ok),
		},
	};
}

describe("API guard & distributed rate limiter", () => {
	it("configures fresh per-request AbortSignal factory and zero retries", () => {
		const cfg = guardRedisConfig("https://example.upstash.io", "token");
		expect(typeof cfg.signal).toBe("function");
		expect(cfg.retry).toEqual({ retries: 0 });
		expect(cfg.readYourWrites).toBe(false);
		expect(cfg.enableTelemetry).toBe(false);
		expect(GUARD_BUDGET_MS).toBe(300);
	});

	it("classifies API routes cleanly including dedicated verify & update policies", () => {
		expect(classifyRequest("GET", "/dashboard")).toBeNull();
		expect(classifyRequest("OPTIONS", "/api/links/create")).toBeNull();
		expect(classifyRequest("GET", "/api/health")).toBeNull();
		expect(classifyRequest("GET", "/api/og")).toBeNull();
		expect(classifyRequest("GET", "/api/og?title=Dashboard")).toBeNull();
		expect(classifyRequest("POST", "/api/admin/ban")).toEqual({
			checkBans: false,
			limiter: "auth",
		});
		expect(classifyRequest("POST", "/api/auth/login")).toEqual({
			checkBans: true,
			limiter: "auth",
		});
		expect(classifyRequest("POST", "/api/auth/register")).toEqual({
			checkBans: true,
			limiter: "auth",
		});
		// Session reads and logout are ordinary API calls, not credential attempts
		expect(classifyRequest("GET", "/api/auth/me")).toEqual({
			checkBans: true,
			limiter: "api",
		});
		expect(classifyRequest("POST", "/api/auth/logout")).toEqual({
			checkBans: true,
			limiter: "api",
		});
		expect(classifyRequest("POST", "/api/auth/me")).toEqual({
			checkBans: true,
			limiter: "auth",
		});
		expect(classifyRequest("POST", "/api/links/create")).toEqual({
			checkBans: true,
			limiter: "create",
		});
		expect(classifyRequest("PATCH", "/api/links/update")).toEqual({
			checkBans: true,
			limiter: "create",
		});
		expect(classifyRequest("GET", "/api/security/verify")).toEqual({
			checkBans: true,
			limiter: "verify",
		});
		expect(classifyRequest("GET", "/api/links/analytics")).toEqual({
			checkBans: true,
			limiter: "ai",
		});
		expect(classifyRequest("GET", "/api/links/public")).toEqual({
			checkBans: true,
			limiter: "api",
		});
		expect(classifyRequest("GET", "/api/aB92xK7")).toEqual({
			checkBans: true,
			limiter: "redirect",
		});
	});

	it("classifies trailing-slash and repeated-slash spellings like the canonical path", () => {
		const create = { checkBans: true, limiter: "create" };
		expect(classifyRequest("POST", "/api/links/create/")).toEqual(create);
		expect(classifyRequest("POST", "/api/links/create//")).toEqual(create);
		expect(classifyRequest("POST", "/api/links//create")).toEqual(create);
		expect(classifyRequest("POST", "/api/links/create/?x=1")).toEqual(create);
		expect(classifyRequest("PATCH", "/api/links/update/")).toEqual(create);
		expect(classifyRequest("GET", "/api/security/verify/")).toEqual({
			checkBans: true,
			limiter: "verify",
		});
		expect(classifyRequest("GET", "/api/auth/me/")).toEqual({
			checkBans: true,
			limiter: "api",
		});
		expect(classifyRequest("POST", "/api/auth/login/")).toEqual({
			checkBans: true,
			limiter: "auth",
		});
		// A short code with a trailing slash is still a redirect lookup
		expect(classifyRequest("GET", "/api/aB92xK7/")).toEqual({
			checkBans: true,
			limiter: "redirect",
		});
	});

	it("charges both the client-IP and identity buckets while preserving IP ban checks", async () => {
		const backend = makeBackend();
		const guard = createApiGuard({ getBackend: () => backend });

		await guard.check({
			method: "POST",
			pathname: "/api/links/create",
			clientIp: "203.0.113.50",
			identityKey: "apikey:abcdef0123456789",
		});

		expect(backend.bans.lookup).toHaveBeenCalledWith(
			"203.0.113.50",
			expect.any(Number),
			expect.any(Number),
		);
		expect(backend.limiters.create.limit).toHaveBeenCalledTimes(2);
		expect(backend.limiters.create.limit).toHaveBeenCalledWith("203.0.113.50");
		expect(backend.limiters.create.limit).toHaveBeenCalledWith(
			"apikey:abcdef0123456789",
		);
	});

	it("keys auth and verify policies by client IP only, ignoring any identity", async () => {
		const backend = makeBackend();
		const guard = createApiGuard({ getBackend: () => backend });

		await guard.check({
			method: "POST",
			pathname: "/api/auth/login",
			clientIp: "203.0.113.51",
			identityKey: "apikey:abcdef0123456789",
		});
		await guard.check({
			method: "GET",
			pathname: "/api/security/verify",
			clientIp: "203.0.113.51",
			identityKey: "user:someone",
		});

		expect(vi.mocked(backend.limiters.auth.limit).mock.calls).toEqual([
			["203.0.113.51"],
		]);
		expect(vi.mocked(backend.limiters.verify.limit).mock.calls).toEqual([
			["203.0.113.51"],
		]);
	});

	it("does not let a fresh identity per request reset auth, verify, or create limits", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });

		for (const [method, pathname, policy] of [
			["POST", "/api/auth/login", "auth"],
			["GET", "/api/security/verify", "verify"],
			["POST", "/api/links/create", "create"],
		] as const) {
			const budget = RATE_LIMITS[policy].tokens;
			const verdicts = [];
			for (let i = 0; i <= budget; i++) {
				verdicts.push(
					await guard.check({
						method,
						pathname,
						clientIp: "198.51.100.77",
						identityKey: randomApiKeyIdentity(i),
					}),
				);
			}
			expect(verdicts.slice(0, budget).every((v) => v.kind === "allow")).toBe(
				true,
			);
			expect(verdicts[budget]).toMatchObject({ kind: "limit", policy });
		}
	});

	it("applies the stricter of the IP and identity buckets", async () => {
		const reset = Date.now() + 60_000;
		const backend = makeBackend();
		backend.limiters.api.limit = vi.fn(async (key: string) =>
			key.startsWith("apikey:")
				? { success: false, limit: 30, remaining: 0, reset }
				: { success: true, limit: 30, remaining: 29, reset },
		);
		const guard = createApiGuard({ getBackend: () => backend });

		await expect(
			guard.check({
				method: "GET",
				pathname: "/api/links/public",
				clientIp: "203.0.113.52",
				identityKey: "apikey:abcdef0123456789",
			}),
		).resolves.toMatchObject({ kind: "limit", policy: "api" });

		backend.limiters.api.limit = vi.fn(async (key: string) => ({
			success: true,
			limit: 30,
			remaining: key.startsWith("apikey:") ? 3 : 20,
			reset,
		}));
		await expect(
			guard.check({
				method: "GET",
				pathname: "/api/links/public",
				clientIp: "203.0.113.52",
				identityKey: "apikey:abcdef0123456789",
			}),
		).resolves.toMatchObject({
			kind: "allow",
			rateLimit: { remaining: 3, policy: "api" },
		});
	});

	it("keeps the client-IP bucket in the local fallback when Redis is unavailable", async () => {
		const guard = createApiGuard({ getBackend: () => null });
		const budget = RATE_LIMITS.create.localFallbackLimit;

		const verdicts = [];
		for (let i = 0; i <= budget; i++) {
			verdicts.push(
				await guard.check({
					method: "POST",
					pathname: "/api/links/create",
					clientIp: "198.51.100.78",
					identityKey: randomApiKeyIdentity(i),
				}),
			);
		}

		expect(verdicts.slice(0, budget).every((v) => v.kind === "allow")).toBe(
			true,
		);
		expect(verdicts[budget]).toMatchObject({
			kind: "limit",
			policy: "create",
			fallback: true,
		});
	});

	it("blocks directly banned IPs and CIDR-banned ranges", async () => {
		const ipBanned = createApiGuard({
			getBackend: () =>
				makeBackend({
					lookup: vi.fn().mockResolvedValue({
						ipScore: PERMANENT_BAN_SCORE,
						slowScore: null,
						cidrs: [],
					}),
				}),
		});
		await expect(
			ipBanned.check({
				method: "POST",
				pathname: "/api/links/create",
				clientIp: "203.0.113.5",
			}),
		).resolves.toEqual({ kind: "ban" });

		const cidrBanned = createApiGuard({
			getBackend: () =>
				makeBackend({
					lookup: vi.fn().mockResolvedValue({
						ipScore: null,
						slowScore: null,
						cidrs: ["203.0.113.0/24"],
					}),
				}),
		});
		await expect(
			cidrBanned.check({
				method: "GET",
				pathname: "/api/links/public",
				clientIp: "203.0.113.99",
			}),
		).resolves.toEqual({ kind: "ban" });
	});

	it("enforces slow-mode and sliding-window rate limits", async () => {
		const slowed = createApiGuard({
			getBackend: () =>
				makeBackend({
					lookup: vi.fn().mockResolvedValue({
						ipScore: null,
						slowScore: PERMANENT_BAN_SCORE,
						cidrs: [],
					}),
					slowResult: { success: false, limit: 1, remaining: 0, reset: 999999 },
				}),
		});
		await expect(
			slowed.check({
				method: "GET",
				pathname: "/api/links/public",
				clientIp: "198.51.100.7",
			}),
		).resolves.toMatchObject({
			kind: "limit",
			limit: 1,
			remaining: 0,
			reset: 999999,
			policy: "slow",
		});
	});

	it("keys slow mode by client IP so identities cannot sidestep it", async () => {
		const backend = makeBackend({
			lookup: vi.fn().mockResolvedValue({
				ipScore: null,
				slowScore: PERMANENT_BAN_SCORE,
				cidrs: [],
			}),
		});
		const guard = createApiGuard({ getBackend: () => backend });

		await guard.check({
			method: "GET",
			pathname: "/api/links/public",
			clientIp: "198.51.100.8",
			identityKey: "apikey:abcdef0123456789",
		});

		expect(vi.mocked(backend.limiters.slow.limit).mock.calls).toEqual([
			["198.51.100.8"],
		]);
	});

	it("opens the circuit breaker on timeouts and enforces strict local fallback on auth routes", async () => {
		let clock = 10_000;
		const lookup = vi.fn().mockImplementation(
			() => new Promise(() => undefined), // never resolves -> triggers timeout
		);
		const report = vi.fn();
		const events: GuardTelemetryEvent[] = [];
		const backend = makeBackend({ lookup });
		const guard = createApiGuard({
			getBackend: () => backend,
			now: () => clock,
			budgetMs: 15,
			cooldownMs: 30_000,
			failureThreshold: 2,
			report,
			onEvent: (ev) => events.push(ev),
		});

		const authReq = {
			method: "POST",
			pathname: "/api/auth/login",
			clientIp: "198.51.100.20",
		};

		// 1st & 2nd timeout -> trips circuit breaker, local fallback allows up to strict cap (3)
		const first = await guard.check(authReq);
		expect(first.kind).toBe("allow");
		expect(first.kind === "allow" && first.rateLimit?.fallback).toBe(true);
		expect(report).not.toHaveBeenCalled();

		clock += 100;
		const second = await guard.check(authReq);
		expect(second.kind).toBe("allow");
		expect(report).toHaveBeenCalledTimes(1);
		expect(report.mock.calls[0]?.[0]).toBeInstanceOf(GuardTimeoutError);

		// During cooldown -> skips Redis completely (lookup call count unchanged)
		const callsBeforeCooldown = lookup.mock.calls.length;
		clock += 100;
		const third = await guard.check(authReq);
		expect(third.kind).toBe("allow");
		expect(lookup.mock.calls.length).toBe(callsBeforeCooldown);

		// 4th auth request within 10s window -> local strict fallback blocks with 429!
		clock += 100;
		const fourth = await guard.check(authReq);
		expect(fourth.kind).toBe("limit");
		expect(fourth.kind === "limit" && fourth.fallback).toBe(true);
		expect(events.some((e) => e.circuitOpened)).toBe(true);
		expect(events.some((e) => e.usedLocalFallback && e.verdict === "limit")).toBe(
			true,
		);
	});

	it("locks a client IP out after its failed-credential budget without consuming on checks", async () => {
		const memory = createMemoryGuardBackend();
		const events: GuardTelemetryEvent[] = [];
		const guard = createApiGuard({
			getBackend: () => memory.backend,
			onEvent: (ev) => events.push(ev),
		});
		const ip = "203.0.113.60";
		const budget = RATE_LIMITS.credential.tokens;

		for (let i = 0; i < budget; i++) {
			await expect(guard.checkCredentialLockout(ip)).resolves.toMatchObject({
				kind: "allow",
			});
			await expect(guard.recordCredentialFailure(ip)).resolves.toMatchObject({
				kind: "allow",
			});
		}

		await expect(guard.checkCredentialLockout(ip)).resolves.toMatchObject({
			kind: "limit",
			policy: "credential",
			windowSeconds: RATE_LIMITS.credential.windowSeconds,
		});
		await expect(guard.recordCredentialFailure(ip)).resolves.toMatchObject({
			kind: "limit",
			policy: "credential",
		});
		// Lockout checks never consume: only the recorded failures were charged
		expect(memory.charged.credential).toHaveLength(budget + 1);
		expect(new Set(memory.charged.credential)).toEqual(new Set([ip]));
		// Other client IPs keep their own budget
		await expect(
			guard.checkCredentialLockout("203.0.113.61"),
		).resolves.toMatchObject({ kind: "allow" });
		expect(
			events.some((e) => e.policy === "credential" && e.verdict === "limit"),
		).toBe(true);
	});

	it("enforces the failed-credential lockout through the local fallback when Redis is down", async () => {
		const guard = createApiGuard({
			getBackend: () => ({
				...makeBackend(),
				limiters: {
					...makeBackend().limiters,
					credential: {
						limit: vi.fn().mockRejectedValue(new Error("redis down")),
						getRemaining: vi.fn().mockRejectedValue(new Error("redis down")),
					},
				},
			}),
		});
		const ip = "198.51.100.61";
		const budget = RATE_LIMITS.credential.localFallbackLimit;

		for (let i = 0; i < budget; i++) {
			await expect(guard.checkCredentialLockout(ip)).resolves.toMatchObject({
				kind: "allow",
			});
			await guard.recordCredentialFailure(ip);
		}

		await expect(guard.checkCredentialLockout(ip)).resolves.toMatchObject({
			kind: "limit",
			policy: "credential",
			fallback: true,
		});
	});

	it("reserves login attempts atomically so a parallel burst never exceeds the budget", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });
		const budget = RATE_LIMITS.login.tokens;

		const reservations = await Promise.all(
			Array.from({ length: budget * 4 }, () =>
				guard.reserveLoginAttempt("203.0.113.62"),
			),
		);

		expect(reservations.filter((r) => r.verdict.kind === "allow")).toHaveLength(
			budget,
		);
		expect(
			reservations.filter((r) => r.verdict.kind === "limit"),
		).toHaveLength(budget * 3);
		expect(reservations.at(-1)?.verdict).toMatchObject({
			kind: "limit",
			policy: "login",
		});
	});

	it("refunds a released reservation once, to the shared store that charged it", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });
		const ip = "203.0.113.63";
		const budget = RATE_LIMITS.login.tokens;

		for (let i = 0; i < budget * 2; i++) {
			const reservation = await guard.reserveLoginAttempt(ip);
			expect(reservation.verdict.kind).toBe("allow");
			await reservation.release();
			await reservation.release();
		}
		expect(memory.refunded.login).toEqual(Array(budget * 2).fill(ip));
		await expect(
			memory.backend.limiters.login.getRemaining(ip),
		).resolves.toMatchObject({ remaining: budget });

		// A denied reservation charged nothing, so releasing it refunds nothing
		for (let i = 0; i < budget; i++) await guard.reserveLoginAttempt(ip);
		const denied = await guard.reserveLoginAttempt(ip);
		expect(denied.verdict.kind).toBe("limit");
		await denied.release();
		expect(memory.refunded.login).toHaveLength(budget * 2);
	});

	it("refunds on the shared store with a negative rate on the same key", async () => {
		const backend = makeBackend();
		const guard = createApiGuard({ getBackend: () => backend });

		const reservation = await guard.reserveLoginAttempt("2001:db8::1");
		await reservation.release();

		const calls = vi.mocked(backend.limiters.login.limit).mock.calls;
		expect(calls).toHaveLength(2);
		const [[chargedKey], [refundedKey, options]] = calls as unknown as [
			[string],
			[string, { rate: number }],
		];
		expect(refundedKey).toBe(chargedKey);
		expect(options).toEqual({ rate: -1 });
	});

	it("refunds through the local fallback when the reservation was charged there", async () => {
		const guard = createApiGuard({ getBackend: () => null });
		const ip = "198.51.100.62";
		const budget = RATE_LIMITS.login.localFallbackLimit;

		for (let i = 0; i < budget * 2; i++) {
			const reservation = await guard.reserveLoginAttempt(ip);
			expect(reservation.verdict).toMatchObject({
				kind: "allow",
				rateLimit: { fallback: true },
			});
			await reservation.release();
		}
		for (let i = 0; i < budget; i++) {
			await expect(
				guard.reserveLoginAttempt(ip),
			).resolves.toMatchObject({ verdict: { kind: "allow" } });
		}
		await expect(guard.reserveLoginAttempt(ip)).resolves.toMatchObject({
			verdict: { kind: "limit", policy: "login", fallback: true },
		});
	});

	it("locks one network out of an account without locking out other networks", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });
		const accountKey = "acct-0123456789abcdef";
		const budget = RATE_LIMITS.account.tokens;
		const guesser = "2001:db8:1:2::10";

		const verdicts = [];
		for (let i = 0; i <= budget; i++) {
			const reservation = await guard.reserveLoginAttempt(guesser, {
				accountKey,
			});
			verdicts.push(reservation.verdict);
		}
		expect(verdicts.slice(0, budget).map((v) => v.kind)).toEqual(
			Array(budget).fill("allow"),
		);
		expect(verdicts.at(-1)).toMatchObject({ kind: "limit", policy: "account" });
		// Another address in the same /64 is the same network
		await expect(
			guard.reserveLoginAttempt("2001:db8:1:2::99", { accountKey }),
		).resolves.toMatchObject({ verdict: { kind: "limit", policy: "account" } });

		// The owner on another network still gets in
		await expect(
			guard.reserveLoginAttempt("198.51.100.20", { accountKey }),
		).resolves.toMatchObject({ verdict: { kind: "allow" } });
		// The guessing network can still sign in to other accounts
		await expect(
			guard.reserveLoginAttempt(guesser, { accountKey: "acct-other" }),
		).resolves.toMatchObject({ verdict: { kind: "allow" } });
		// Refused guesses gave their per-IP attempt back and never reached the ceiling
		expect(memory.charged.accountCeiling).toHaveLength(budget + 2);
		expect(memory.refunded.login).toHaveLength(2);
	});

	it("caps guesses spread over many networks with the account ceiling", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });
		const accountKey = "acct-ceiling";
		const ceiling = RATE_LIMITS.accountCeiling.tokens;

		const verdicts = [];
		for (let i = 0; i <= ceiling; i++) {
			const reservation = await guard.reserveLoginAttempt(
				`203.0.113.${100 + i}`,
				{ accountKey },
			);
			verdicts.push(reservation.verdict);
		}

		expect(verdicts.slice(0, ceiling).every((v) => v.kind === "allow")).toBe(
			true,
		);
		expect(verdicts.at(-1)).toMatchObject({
			kind: "limit",
			policy: "accountCeiling",
			windowSeconds: RATE_LIMITS.accountCeiling.windowSeconds,
		});
		// The refused attempt gave back what it had charged before the ceiling
		const last = `203.0.113.${100 + ceiling}`;
		expect(memory.refunded.login).toEqual([last]);
		expect(memory.refunded.account).toEqual([`${accountKey}:${last}`]);
		// Other accounts are unaffected
		await expect(
			guard.reserveLoginAttempt(last, { accountKey: "acct-other" }),
		).resolves.toMatchObject({ verdict: { kind: "allow" } });
	});

	it("needs many networks to fill the ceiling, and lets the owner back in once guessing stops", async () => {
		let clock = 1_800_000_000_000;
		const memory = createMemoryGuardBackend(() => clock);
		const guard = createApiGuard({
			getBackend: () => memory.backend,
			now: () => clock,
		});
		const accountKey = "acct-owner";
		const perNetwork = RATE_LIMITS.account.tokens;
		const ceiling = RATE_LIMITS.accountCeiling.tokens;
		const networksNeeded = Math.ceil(ceiling / perNetwork);

		// Each network spends its whole budget, plus refused extra guesses
		for (let n = 0; n < networksNeeded; n++) {
			for (let i = 0; i < perNetwork * 3; i++) {
				await guard.reserveLoginAttempt(`198.51.100.${n + 1}`, { accountKey });
			}
		}
		expect(memory.charged.accountCeiling).toHaveLength(ceiling);
		await expect(
			guard.reserveLoginAttempt("192.0.2.1", { accountKey }),
		).resolves.toMatchObject({
			verdict: { kind: "limit", policy: "accountCeiling" },
		});

		// Two ceiling windows later the owner signs in again
		clock += 2 * RATE_LIMITS.accountCeiling.windowSeconds * 1000;
		await expect(
			guard.reserveLoginAttempt("192.0.2.1", { accountKey }),
		).resolves.toMatchObject({ verdict: { kind: "allow" } });
	});

	it("refuses an account attempt from a locked-out IP without charging the account", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });
		const ip = "203.0.113.70";
		for (let i = 0; i < RATE_LIMITS.login.tokens; i++) {
			await guard.reserveLoginAttempt(ip);
		}

		const reservation = await guard.reserveLoginAttempt(ip, {
			accountKey: "acct-locked-ip",
		});

		expect(reservation.verdict).toMatchObject({
			kind: "limit",
			policy: "login",
		});
		expect(memory.charged.account).toHaveLength(0);
		expect(memory.charged.accountCeiling).toHaveLength(0);
	});

	it("releases the IP and both account attempts on success", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });

		const reservation = await guard.reserveLoginAttempt("203.0.113.71", {
			accountKey: "acct-release",
		});
		await reservation.release();
		await reservation.release();

		expect(memory.refunded.login).toEqual(["203.0.113.71"]);
		expect(memory.refunded.account).toEqual(["acct-release:203.0.113.71"]);
		expect(memory.refunded.accountCeiling).toEqual(["acct-release"]);
	});

	it("keeps password and API-key failures from one IP in separate budgets", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });
		const ip = "203.0.113.72";

		for (let i = 0; i < RATE_LIMITS.login.tokens; i++) {
			await guard.reserveLoginAttempt(ip);
		}
		await expect(guard.reserveLoginAttempt(ip)).resolves.toMatchObject({
			verdict: { kind: "limit", policy: "login" },
		});
		// Wrong passwords never lock out API keys on the same IP
		await expect(guard.checkCredentialLockout(ip)).resolves.toMatchObject({
			kind: "allow",
			rateLimit: { remaining: RATE_LIMITS.credential.tokens },
		});

		for (let i = 0; i < RATE_LIMITS.credential.tokens; i++) {
			await guard.recordCredentialFailure("203.0.113.73");
		}
		await expect(
			guard.checkCredentialLockout("203.0.113.73"),
		).resolves.toMatchObject({ kind: "limit", policy: "credential" });
		// ...and wrong keys never lock out password sign-in
		await expect(
			guard.reserveLoginAttempt("203.0.113.73"),
		).resolves.toMatchObject({ verdict: { kind: "allow" } });
		expect(memory.charged.credential).not.toContain(ip);
	});

	it("limits, bans and budgets loopback clients like any other outside dev builds", async () => {
		const memory = createMemoryGuardBackend();
		// The default outside a Nitro dev build (as here)
		const guard = createApiGuard({ getBackend: () => memory.backend });

		await guard.check({
			method: "POST",
			pathname: "/api/auth/login",
			clientIp: "127.0.0.1",
		});
		expect(memory.charged.auth).toEqual(["127.0.0.1"]);

		for (let i = 0; i < RATE_LIMITS.credential.tokens; i++) {
			await guard.recordCredentialFailure("::1");
		}
		await expect(guard.checkCredentialLockout("::1")).resolves.toMatchObject({
			kind: "limit",
			policy: "credential",
		});
		await guard.reserveLoginAttempt("127.0.0.1");
		expect(memory.charged.login).toEqual(["127.0.0.1"]);

		memory.bannedIps.add("127.0.0.1");
		await expect(
			guard.check({ method: "GET", pathname: "/api/links/me", clientIp: "127.0.0.1" }),
		).resolves.toEqual({ kind: "ban" });
	});

	it("exempts loopback clients from per-IP limits only when asked (dev builds)", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({
			getBackend: () => memory.backend,
			exemptLoopback: true,
		});
		memory.bannedIps.add("127.0.0.1");

		await expect(
			guard.check({ method: "POST", pathname: "/api/auth/login", clientIp: "127.0.0.1" }),
		).resolves.toEqual({ kind: "allow" });
		for (let i = 0; i < RATE_LIMITS.credential.tokens * 2; i++) {
			await guard.recordCredentialFailure("::1");
		}
		await expect(guard.checkCredentialLockout("::1")).resolves.toEqual({
			kind: "allow",
		});
		expect(memory.charged.auth).toHaveLength(0);
		expect(memory.charged.credential).toHaveLength(0);
	});

	it("still charges the account buckets for exempt loopback clients", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({
			getBackend: () => memory.backend,
			exemptLoopback: true,
		});

		await guard.reserveLoginAttempt("127.0.0.1", {
			accountKey: "acct-loopback",
		});

		expect(memory.charged.login).toHaveLength(0);
		expect(memory.charged.account).toEqual(["acct-loopback:127.0.0.1"]);
		expect(memory.charged.accountCeiling).toEqual(["acct-loopback"]);
	});

	it("enforces both account budgets through the local fallback when Redis is down", async () => {
		const guard = createApiGuard({ getBackend: () => null });
		const perNetwork = RATE_LIMITS.account.localFallbackLimit;
		for (let i = 0; i < perNetwork; i++) {
			await expect(
				guard.reserveLoginAttempt("198.51.100.70", {
					accountKey: "acct-fallback",
				}),
			).resolves.toMatchObject({ verdict: { kind: "allow" } });
		}
		await expect(
			guard.reserveLoginAttempt("198.51.100.70", {
				accountKey: "acct-fallback",
			}),
		).resolves.toMatchObject({
			verdict: { kind: "limit", policy: "account", fallback: true },
		});

		const ceiling = RATE_LIMITS.accountCeiling.localFallbackLimit;
		for (let i = 0; i < ceiling; i++) {
			await expect(
				guard.reserveLoginAttempt(`203.0.113.${10 + i}`, {
					accountKey: "acct-fallback-wide",
				}),
			).resolves.toMatchObject({ verdict: { kind: "allow" } });
		}
		await expect(
			guard.reserveLoginAttempt("203.0.113.200", {
				accountKey: "acct-fallback-wide",
			}),
		).resolves.toMatchObject({
			verdict: { kind: "limit", policy: "accountCeiling", fallback: true },
		});
	});

	it("charges a per-account budget, refusing once it is spent", async () => {
		const memory = createMemoryGuardBackend();
		const guard = createApiGuard({ getBackend: () => memory.backend });
		const budget = RATE_LIMITS.verifyAccount.tokens;

		for (let i = 0; i < budget; i++) {
			await expect(
				guard.chargeAccountBudget("verifyAccount", "user:alice"),
			).resolves.toMatchObject({ kind: "allow" });
		}
		await expect(
			guard.chargeAccountBudget("verifyAccount", "user:alice"),
		).resolves.toMatchObject({
			kind: "limit",
			policy: "verifyAccount",
			windowSeconds: RATE_LIMITS.verifyAccount.windowSeconds,
		});
		await expect(
			guard.chargeAccountBudget("verifyAccount", "user:bob"),
		).resolves.toMatchObject({ kind: "allow" });
		expect(memory.charged.verifyAccount).toHaveLength(budget + 2);
	});

	it("keeps the per-account budget through the local fallback when Redis is down", async () => {
		const guard = createApiGuard({ getBackend: () => null });
		const budget = RATE_LIMITS.verifyAccount.localFallbackLimit;
		for (let i = 0; i < budget; i++) {
			await guard.chargeAccountBudget("verifyAccount", "user:carol");
		}
		await expect(
			guard.chargeAccountBudget("verifyAccount", "user:carol"),
		).resolves.toMatchObject({
			kind: "limit",
			policy: "verifyAccount",
			fallback: true,
		});
	});

	it("does not refund a reservation taken in an earlier fixed window", async () => {
		let clock = 1_800_000_000_000;
		const memory = createMemoryGuardBackend(() => clock);
		const guard = createApiGuard({
			getBackend: () => memory.backend,
			now: () => clock,
		});

		const reservation = await guard.reserveLoginAttempt("203.0.113.64");
		expect(reservation.verdict.kind).toBe("allow");
		clock += RATE_LIMITS.login.windowSeconds * 1000;
		await reservation.release();

		expect(memory.refunded.login).toHaveLength(0);
	});

	it("does not allow a Window-0 Redis timeout to reset Window-1 local fallback limits (TLA-ts regression)", async () => {
		const windowMs = RATE_LIMITS.auth.windowSeconds * 1000;
		const limit = RATE_LIMITS.auth.localFallbackLimit;
		let clock = windowMs - 10; // near end of Window 0

		let releaseHangingStore!: () => void;
		const hangingStore = createMemoryGuardBackend(() => clock);
		const slowBackend: GuardBackend = {
			bans: {
				lookup: () =>
					new Promise((resolve) => {
						releaseHangingStore = () =>
							resolve({ ipScore: null, slowScore: null, cidrs: [] });
					}),
			},
			limiters: hangingStore.backend.limiters,
		};

		let backendAvailable = true;
		const guard = createApiGuard({
			getBackend: () => (backendAvailable ? slowBackend : null),
			now: () => clock,
			budgetMs: 25,
		});

		// Request 1 starts in Window 0 and hangs on Redis
		const timedOutReq = guard.check({
			method: "POST",
			pathname: "/api/auth/login",
			clientIp: "198.51.100.88",
		});

		// Wall clock advances into Window 1; circuit/local fallback fills Window 1 to `limit`
		clock = windowMs + 100;
		backendAvailable = false;
		for (let i = 0; i < limit; i++) {
			const res = await guard.check({
				method: "POST",
				pathname: "/api/auth/login",
				clientIp: "198.51.100.88",
			});
			expect(res.kind).toBe("allow");
		}

		// Request 1 now times out in Window 1 and falls back to localLimiter:
		// must be denied (not wipe Window 1's counter by passing stale Window-0 startedAt!)
		const fallbackVerdict = await timedOutReq;
		expect(fallbackVerdict.kind).toBe("limit");

		// Next request in Window 1 must still be denied
		const afterVerdict = await guard.check({
			method: "POST",
			pathname: "/api/auth/login",
			clientIp: "198.51.100.88",
		});
		expect(afterVerdict.kind).toBe("limit");
		releaseHangingStore?.();
	});

	it("builds standard IETF RateLimit-* + RateLimit-Policy + legacy X-RateLimit-* headers", () => {
		const nowMs = 1_700_000_000_000;
		const headers = buildRateLimitHeaders(
			{ limit: 15, remaining: 0, reset: nowMs + 42_000, windowSeconds: 60 },
			{ isLimited: true, nowMs },
		);

		expect(headers).toEqual({
			"RateLimit-Limit": "15",
			"RateLimit-Remaining": "0",
			"RateLimit-Reset": "42",
			"RateLimit-Policy": "15;w=60",
			"X-RateLimit-Limit": "15",
			"X-RateLimit-Remaining": "0",
			"X-RateLimit-Reset": String(nowMs + 42_000),
			"Retry-After": "42",
		});
	});
});
