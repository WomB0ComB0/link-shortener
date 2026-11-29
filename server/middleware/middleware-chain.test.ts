import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanMiddleware } from "nitropack/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RATE_LIMITS } from "../../lib/rate-limit";
import {
	createMemoryGuardBackend,
	type MemoryGuardBackend,
} from "../../lib/testing/memory-guard-backend";

const harness = vi.hoisted(() => ({
	memory: null as { backend: unknown } | null,
	getUserIdFromHeaders: vi.fn(),
	resolveSessionUserId: vi.fn(),
	verifyApiKeyFromHeaders: vi.fn(),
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
	resolveSessionUserId: harness.resolveSessionUserId,
	verifyApiKeyFromHeaders: harness.verifyApiKeyFromHeaders,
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
	"025-same-origin.ts": () => import("./025-same-origin") as never,
	"03-rate-limit.ts": () => import("./03-rate-limit") as never,
	"04-auth.ts": () => import("./04-auth") as never,
};

const VALID_KEY = "sk_test_valid_key_0123456789";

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
		// Same-origin by default, as the app's own fetches are
		headers: new Headers({
			"x-vercel-forwarded-for": ip,
			"sec-fetch-site": "same-origin",
			...headers,
		}),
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
		// The requests below carry Vercel's client-IP header
		vi.stubEnv("TRUSTED_PROXY", "vercel");
		const order = await nitroMiddlewareOrder();
		chain = await Promise.all(
			order.flatMap((file) => {
				const load = CHAIN_MODULES[file];
				return load ? [load().then((mod) => mod.default)] : [];
			}),
		);
	});

	afterAll(() => {
		vi.unstubAllEnvs();
	});

	beforeEach(() => {
		vi.clearAllMocks();
		memory = createMemoryGuardBackend();
		harness.memory = memory;
		harness.getUserIdFromHeaders.mockReturnValue(null);
		harness.resolveSessionUserId.mockResolvedValue(null);
		harness.verifyApiKeyFromHeaders.mockImplementation(
			async (event: { headers: Headers }) =>
				event.headers.get("authorization") === `Bearer ${VALID_KEY}`
					? "key-owner"
					: null,
		);
	});

	it("registers the same-origin guard, then rate limiting, then auth in Nitro's middleware order", async () => {
		await expect(nitroMiddlewareOrder()).resolves.toEqual([
			"00-security-headers.ts",
			"01-request-id.ts",
			"02-shortlink-redirect.ts",
			"025-same-origin.ts",
			"03-rate-limit.ts",
			"04-auth.ts",
		]);
		expect(chain).toHaveLength(3);
	});

	it("refuses forged cross-site writes before charging any rate-limit or credential budget", async () => {
		const ip = "203.0.113.31";
		const forged: Array<[string, string, Record<string, string>, number]> = [
			// HTML form login (login CSRF)
			[
				"POST",
				"/api/auth/login",
				{
					"sec-fetch-site": "cross-site",
					"content-type": "application/x-www-form-urlencoded",
					"content-length": "40",
				},
				415,
			],
			// JSON from another site, or from a sibling subdomain
			[
				"POST",
				"/api/auth/register",
				{ "sec-fetch-site": "cross-site", "content-type": "application/json" },
				403,
			],
			[
				"POST",
				"/api/keys/create",
				{ "sec-fetch-site": "same-site", "content-type": "application/json" },
				403,
			],
			["POST", "/api/auth/logout", { "sec-fetch-site": "same-site" }, 403],
		];
		for (const [method, path, headers, status] of forged) {
			await expect(
				statusOf(apiRequest(method, path, ip, headers)),
				path,
			).resolves.toBe(status);
		}
		expect(Object.values(memory.charged).flat()).toHaveLength(0);
		expect(harness.resolveSessionUserId).not.toHaveBeenCalled();
	});

	it("ignores x-master-password on link routes without spending the credential budget", async () => {
		const ip = "203.0.113.21";
		const budget = RATE_LIMITS.credential.tokens;
		const statuses = [];
		for (let i = 0; i <= budget; i++) {
			const event = apiRequest("DELETE", "/api/links/delete", ip, {
				"x-master-password": `guess-${i}`,
			});
			statuses.push(await statusOf(event));
			expect(event.context.user).toBeUndefined();
		}

		expect(statuses).toEqual(Array(budget + 1).fill(401));
		expect(memory.charged.credential).toHaveLength(0);
		// The same client can still authenticate with a real key
		const keyed = apiRequest("DELETE", "/api/links/delete", ip, {
			authorization: `Bearer ${VALID_KEY}`,
			"x-master-password": "guess",
		});
		await expect(runChain(keyed)).resolves.toBeUndefined();
		expect(keyed.context.user).toEqual({ id: "key-owner" });
	});

	it("rejects /api/keys/* without a session, whatever credential headers come with it", async () => {
		const ip = "203.0.113.27";
		const attempts: Record<string, string>[] = [
			{},
			{ "x-master-password": "guess" },
			{ authorization: `Bearer ${VALID_KEY}` },
		];
		for (const [method, path] of [
			["GET", "/api/keys/list"],
			["POST", "/api/keys/create"],
			["POST", "/api/keys/revoke"],
		] as const) {
			for (const headers of attempts) {
				const event = apiRequest(method, path, ip, headers);
				await expect(statusOf(event)).resolves.toBe(401);
				expect(event.context.user).toBeUndefined();
			}
		}
		expect(harness.verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(memory.charged.credential).toHaveLength(0);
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
		// The budget is per client IP across routes: even a valid key is refused unchecked
		await expect(
			statusOf(
				apiRequest("DELETE", "/api/links/delete", ip, {
					authorization: `Bearer ${VALID_KEY}`,
				}),
			),
		).resolves.toBe(429);
		expect(harness.verifyApiKeyFromHeaders).toHaveBeenCalledTimes(budget);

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
			{ authorization: "Bearer sk_random_guess_0123456789" },
		];
		for (const headers of attempts) {
			await expect(
				runChain(apiRequest("POST", "/api/links/create", ip, headers)),
			).rejects.toMatchObject({ statusCode: 403, message: "Access denied" });
		}
		expect(harness.verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(memory.charged.credential).toHaveLength(0);
	});

	it("does not reset auth or verify limits when a random sk_ key is sent per request", async () => {
		const ip = "203.0.113.25";
		for (const [method, path, policy] of [
			["POST", "/api/auth/login", "auth"],
			["GET", "/api/security/verify?url=https://example.com", "verify"],
		] as const) {
			// Verification needs a signed-in caller; the random key rides along unused
			harness.resolveSessionUserId.mockResolvedValue(
				policy === "verify" ? "session-user" : null,
			);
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

	it("requires a session or a valid sk_ key for URL verification", async () => {
		const ip = "203.0.113.32";
		const path = "/api/security/verify?url=https://example.com";

		await expect(statusOf(apiRequest("GET", path, ip))).resolves.toBe(401);
		await expect(
			statusOf(
				apiRequest("GET", path, ip, {
					// Built at runtime so no key-shaped literal lands in the repo
					authorization: `Bearer sk_${"g".repeat(43)}`,
				}),
			),
		).resolves.toBe(401);
		expect(memory.charged.credential).toEqual([ip]);

		const keyed = apiRequest("GET", path, ip, {
			authorization: `Bearer ${VALID_KEY}`,
		});
		await expect(runChain(keyed)).resolves.toBeUndefined();
		expect(keyed.context.user).toEqual({ id: "key-owner" });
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
