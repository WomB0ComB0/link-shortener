import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanMiddleware } from "nitropack/core";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RATE_LIMITS } from "../../lib/rate-limit";
import {
	createMemoryGuardBackend,
	type MemoryGuardBackend,
} from "../../lib/testing/memory-guard-backend";

const harness = vi.hoisted(() => ({
	memory: null as { backend: unknown } | null,
	getUserIdFromHeaders: vi.fn(),
	verifyApiKeyFromHeaders: vi.fn(),
	verifyMasterPassword: vi.fn(),
}));

// Real guard logic, backed by an in-memory store instead of Redis
vi.mock("../../lib/api-guard", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../lib/api-guard")>();
	return {
		...actual,
		apiGuard: actual.createApiGuard({
			getBackend: () =>
				(harness.memory?.backend ?? null) as ReturnType<
					Parameters<typeof actual.createApiGuard>[0]["getBackend"]
				>,
		}),
	};
});
vi.mock("../utils/auth", () => ({
	getUserIdFromHeaders: harness.getUserIdFromHeaders,
	verifyApiKeyFromHeaders: harness.verifyApiKeyFromHeaders,
}));
vi.mock("../utils/helpers.js", () => ({
	verifyMasterPassword: harness.verifyMasterPassword,
}));
vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	getHeader: (event: { headers: Headers }, name: string) =>
		event.headers.get(name) ?? undefined,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));

type Middleware = (event: unknown) => Promise<unknown>;

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Mirrors the test-file entry of Nuxt's default `ignore` list (`@nuxt/schema`), which
// Nuxt passes to Nitro so test files never become middleware. `nitropack/core` is the
// Nitro bundled with `nuxt` (not a direct dependency).
const NUXT_TEST_FILE_IGNORE = ["**/*.{spec,test}.{js,cts,mts,ts,jsx,tsx}"];
const CHAIN_MODULES: Record<string, () => Promise<{ default: Middleware }>> = {
	"03-rate-limit.ts": () => import("./03-rate-limit") as never,
	"04-auth.ts": () => import("./04-auth") as never,
};

const VALID_KEY = "sk_test_valid_key_0123456789";
const CORRECT_PASSWORD = "correct-test-password";

/** File names in the order Nitro registers them, using nitropack's own scanner. */
async function nitroMiddlewareOrder(): Promise<string[]> {
	const nitro = {
		options: { scanDirs: [SERVER_DIR], ignore: NUXT_TEST_FILE_IGNORE },
		logger: console,
	} as unknown as Parameters<typeof scanMiddleware>[0];
	const scanned = await scanMiddleware(nitro);
	return scanned.map((entry) => basename(entry.handler));
}

function apiRequest(
	method: string,
	path: string,
	ip: string,
	headers: Record<string, string> = {},
) {
	return {
		path,
		headers: new Headers({ "x-vercel-forwarded-for": ip, ...headers }),
		node: { req: { method }, res: { setHeader: vi.fn() } },
		context: {} as { user?: { id: string } },
	};
}

let chain: Middleware[] = [];
let memory: MemoryGuardBackend;

async function runChain(event: ReturnType<typeof apiRequest>): Promise<void> {
	for (const middleware of chain) {
		await middleware(event);
	}
}

async function statusOf(event: ReturnType<typeof apiRequest>) {
	try {
		await runChain(event);
		return 200;
	} catch (error) {
		return (error as { statusCode?: number }).statusCode;
	}
}

describe("rate-limit + auth middleware chain", () => {
	beforeAll(async () => {
		const order = await nitroMiddlewareOrder();
		chain = await Promise.all(
			order.flatMap((file) => {
				const load = CHAIN_MODULES[file];
				return load ? [load().then((mod) => mod.default)] : [];
			}),
		);
	});

	beforeEach(() => {
		vi.clearAllMocks();
		memory = createMemoryGuardBackend();
		harness.memory = memory;
		harness.getUserIdFromHeaders.mockReturnValue(null);
		harness.verifyApiKeyFromHeaders.mockImplementation(
			async (event: { headers: Headers }) =>
				event.headers.get("authorization") === `Bearer ${VALID_KEY}`
					? "key-owner"
					: null,
		);
		harness.verifyMasterPassword.mockImplementation(
			(password: string) => password === CORRECT_PASSWORD,
		);
	});

	it("registers rate limiting before auth in Nitro's middleware order", async () => {
		await expect(nitroMiddlewareOrder()).resolves.toEqual([
			"00-security-headers.ts",
			"01-request-id.ts",
			"02-shortlink-redirect.ts",
			"03-rate-limit.ts",
			"04-auth.ts",
		]);
		expect(chain).toHaveLength(2);
	});

	it("answers repeated wrong admin credentials from one IP with 429, then stops verifying", async () => {
		const ip = "203.0.113.21";
		const budget = RATE_LIMITS.credential.tokens;
		const statuses = [];
		for (let i = 0; i <= budget; i++) {
			statuses.push(
				await statusOf(
					apiRequest("DELETE", "/api/links/delete", ip, {
						"x-master-password": `wrong-${i}`,
					}),
				),
			);
		}

		expect(statuses).toEqual([...Array(budget).fill(403), 429]);
		// Locked out: even the right password is refused without being checked
		await expect(
			statusOf(
				apiRequest("DELETE", "/api/links/delete", ip, {
					"x-master-password": CORRECT_PASSWORD,
				}),
			),
		).resolves.toBe(429);
		expect(harness.verifyMasterPassword).toHaveBeenCalledTimes(budget);
		// Another client IP is unaffected
		await expect(
			statusOf(
				apiRequest("DELETE", "/api/links/delete", "203.0.113.22", {
					"x-master-password": CORRECT_PASSWORD,
				}),
			),
		).resolves.toBe(200);
	});

	it("verifies no more master passwords than the budget when guesses arrive in parallel", async () => {
		const ip = "203.0.113.27";
		const budget = RATE_LIMITS.credential.tokens;
		// The whole burst fits the route's own IP limit, so only the credential budget applies
		const burst = RATE_LIMITS.api.tokens;

		const statuses = await Promise.all(
			Array.from({ length: burst }, (_, i) =>
				statusOf(
					apiRequest("DELETE", "/api/links/delete", ip, {
						"x-master-password": `wrong-${i}`,
					}),
				),
			),
		);

		expect(harness.verifyMasterPassword).toHaveBeenCalledTimes(budget);
		expect(statuses.filter((status) => status === 403)).toHaveLength(budget);
		expect(statuses.filter((status) => status === 429)).toHaveLength(
			burst - budget,
		);
	});

	it("gives the attempt back when the master password is right", async () => {
		const ip = "203.0.113.28";
		const budget = RATE_LIMITS.credential.tokens;

		for (let i = 0; i < budget + 2; i++) {
			await expect(
				statusOf(
					apiRequest("DELETE", "/api/links/delete", ip, {
						"x-master-password": CORRECT_PASSWORD,
					}),
				),
			).resolves.toBe(200);
		}
		expect(memory.refunded.credential).toHaveLength(budget + 2);

		// Successful logins left the whole failure budget in place
		const statuses = [];
		for (let i = 0; i <= budget; i++) {
			statuses.push(
				await statusOf(
					apiRequest("DELETE", "/api/links/delete", ip, {
						"x-master-password": `wrong-${i}`,
					}),
				),
			);
		}
		expect(statuses).toEqual([...Array(budget).fill(403), 429]);
	});

	it("answers repeated wrong sk_ keys from one IP with 429 and stops looking them up", async () => {
		const ip = "203.0.113.23";
		const budget = RATE_LIMITS.credential.tokens;
		const statuses = [];
		for (let i = 0; i <= budget; i++) {
			statuses.push(
				await statusOf(
					apiRequest("POST", "/api/links/create", ip, {
						authorization: `Bearer sk_random_guess_${i}_0123456789`,
					}),
				),
			);
		}

		expect(statuses).toEqual([...Array(budget).fill(401), 429]);
		expect(harness.verifyApiKeyFromHeaders).toHaveBeenCalledTimes(budget);
	});

	it("counts wrong sk_ keys on /api/links/me against the same budget", async () => {
		const ip = "203.0.113.29";
		const budget = RATE_LIMITS.credential.tokens;
		const statuses = [];
		for (let i = 0; i <= budget; i++) {
			statuses.push(
				await statusOf(
					apiRequest("GET", "/api/links/me", ip, {
						authorization: `Bearer sk_random_me_${i}_0123456789`,
					}),
				),
			);
		}

		expect(statuses).toEqual([...Array(budget).fill(401), 429]);
		expect(harness.verifyApiKeyFromHeaders).toHaveBeenCalledTimes(budget);
		// The budget is per client IP across routes, not per route
		await expect(
			statusOf(
				apiRequest("DELETE", "/api/links/delete", ip, {
					"x-master-password": CORRECT_PASSWORD,
				}),
			),
		).resolves.toBe(429);

		const keyed = apiRequest("GET", "/api/links/me", "203.0.113.30", {
			authorization: `Bearer ${VALID_KEY}`,
		});
		await expect(runChain(keyed)).resolves.toBeUndefined();
		expect(keyed.context.user).toEqual({ id: "key-owner" });
	});

	it("blocks a banned IP on a protected route before any credential is checked", async () => {
		const ip = "203.0.113.24";
		memory.bannedIps.add(ip);

		const attempts: Record<string, string>[] = [
			{},
			{ "x-master-password": "guess" },
			{ authorization: "Bearer sk_random_guess_0123456789" },
		];
		for (const headers of attempts) {
			await expect(
				runChain(apiRequest("POST", "/api/links/create", ip, headers)),
			).rejects.toMatchObject({ statusCode: 403, message: "Access denied" });
		}
		expect(harness.verifyMasterPassword).not.toHaveBeenCalled();
		expect(harness.verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(memory.charged.credential).toHaveLength(0);
	});

	it("does not reset auth or verify limits when a random sk_ key is sent per request", async () => {
		const ip = "203.0.113.25";
		for (const [method, path, policy] of [
			["POST", "/api/auth/login", "auth"],
			["GET", "/api/security/verify?url=https://example.com", "verify"],
		] as const) {
			const budget = RATE_LIMITS[policy].tokens;
			const statuses = [];
			for (let i = 0; i <= budget; i++) {
				statuses.push(
					await statusOf(
						apiRequest(method, path, ip, {
							authorization: `Bearer sk_random_${policy}_${i}_0123456789`,
						}),
					),
				);
			}
			expect(statuses).toEqual([...Array(budget).fill(200), 429]);
			expect(new Set(memory.charged[policy])).toEqual(new Set([ip]));
		}
	});

	it("keeps legitimate verified-key traffic working without spending the failure budget", async () => {
		const ip = "203.0.113.26";
		const budget = RATE_LIMITS.create.tokens;

		for (let i = 0; i < budget; i++) {
			const event = apiRequest("POST", "/api/links/create", ip, {
				authorization: `Bearer ${VALID_KEY}`,
			});
			await expect(runChain(event)).resolves.toBeUndefined();
			expect(event.context.user).toEqual({ id: "key-owner" });
			expect(event.node.res.setHeader).toHaveBeenCalledWith(
				"RateLimit-Limit",
				String(budget),
			);
		}

		expect(memory.charged.credential).toHaveLength(0);
		// Both the client-IP and the per-key bucket were charged on every request
		expect(new Set(memory.charged.create)).toEqual(
			new Set([ip, expect.stringMatching(/^apikey:[0-9a-f]{16}$/)]),
		);
		await expect(
			statusOf(
				apiRequest("POST", "/api/links/create", ip, {
					authorization: `Bearer ${VALID_KEY}`,
				}),
			),
		).resolves.toBe(429);
	});
});
