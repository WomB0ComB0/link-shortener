import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	getHeader,
	readBody,
	verifyLink,
	executeMutation,
	invalidateRedirectCache,
} = vi.hoisted(() => ({
	getHeader: vi.fn(),
	readBody: vi.fn(),
	verifyLink: vi.fn(),
	executeMutation: vi.fn(),
	invalidateRedirectCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
	getHeader,
	readBody,
}));
vi.mock("../../../server/security/verification-pipeline", () => ({
	verifyLink,
	SAFE_BROWSING_UNAVAILABLE: "safe-browsing",
}));
vi.mock("../../../server/utils/graphql", () => ({
	executeMutation,
}));
vi.mock("../../../server/cache/redirect-cache", () => ({
	invalidateRedirectCache,
}));

import { metrics } from "../../../server/observability/metrics";
import { resetSchemaCompat } from "../../../server/utils/schema-compat";
import createLinkHandler from "./create.post";

/** A request the auth middleware accepted for `userId` (none when `null`). */
function makeEvent(userId: string | null = "user-123") {
	return {
		context: userId ? { user: { id: userId } } : {},
		node: { req: { headers: {} } },
	} as never;
}

function safeVerification(url = "https://example.com/page") {
	return {
		url,
		isVerified: true,
		overallRisk: "safe",
		riskScore: 0,
		checks: {
			urlValidation: { isValid: true, warnings: [] },
			dnsCheck: { isValid: true, warnings: [] },
			sslCheck: { isValid: true, warnings: [] },
			redirectCheck: { isValid: true, warnings: [], finalUrl: url, hopCount: 0 },
			phishingCheck: { isPhishing: false, warnings: [] },
			malwareCheck: { isSafe: true, threats: [], errors: [], warnings: [] },
		},
		summary: {
			totalErrors: 0,
			totalWarnings: 0,
			criticalIssues: [],
			recommendations: [],
		},
	};
}

describe("POST /api/links/create strict security & atomic insert enforcement", () => {
	beforeEach(() => {
		getHeader.mockReset();
		readBody.mockReset();
		verifyLink.mockReset();
		executeMutation.mockReset();
		invalidateRedirectCache.mockClear();
		metrics.reset();
		resetSchemaCompat();
		delete process.env.ADMIN_BYPASS_SECRET;

		readBody.mockResolvedValue({
			originalUrl: "https://example.com/page",
			customAlias: "my-alias",
		});
	});

	it("never bypasses verification when ADMIN_BYPASS_SECRET is unset or x-skip-verification is spoofed", async () => {
		getHeader.mockImplementation((_ev: unknown, name: string) =>
			name === "x-skip-verification" ? "true" : undefined,
		);
		verifyLink.mockResolvedValueOnce({
			...safeVerification(),
			isVerified: false,
			overallRisk: "critical",
			riskScore: 90,
			summary: {
				totalErrors: 1,
				totalWarnings: 0,
				criticalIssues: ["URL security check failed"],
				recommendations: [],
			},
		});

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 403,
			statusMessage: "Security Violation",
		});
		expect(verifyLink).toHaveBeenCalledTimes(1);
	});

	it("blocks high-risk and unverified URLs even for authenticated users", async () => {
		verifyLink.mockResolvedValueOnce({
			...safeVerification(),
			isVerified: false,
			overallRisk: "high",
			riskScore: 68,
			summary: {
				totalErrors: 0,
				totalWarnings: 1,
				criticalIssues: ["Potential phishing detected (65% confidence)"],
				recommendations: [],
			},
		});

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 403,
			statusMessage: "Security Violation",
		});
	});

	it("fails closed with 503 when the verification pipeline throws unexpectedly", async () => {
		verifyLink.mockRejectedValueOnce(new Error("upstream verifier crash"));

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 503,
			statusMessage: "Security Verification Unavailable",
		});
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("allows admin bypass only when a strong ADMIN_BYPASS_SECRET matches and skip header is set", async () => {
		process.env.ADMIN_BYPASS_SECRET = "super-strong-admin-bypass-secret-1234";
		getHeader.mockImplementation((_ev: unknown, name: string) => {
			if (name === "x-skip-verification") return "true";
			if (name === "x-admin-bypass") return "super-strong-admin-bypass-secret-1234";
			return undefined;
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				insert_short_links_one: {
					id: "550e8400-e29b-41d4-a716-446655440000",
					original_url: "https://example.com/page",
					short_url: "my-alias",
					custom_alias: "my-alias",
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const result = await createLinkHandler(makeEvent());

		expect(verifyLink).not.toHaveBeenCalled();
		expect(result.shortUrl).toBe("my-alias");
		expect(invalidateRedirectCache).toHaveBeenCalledWith(["my-alias", "my-alias"]);
	});

	it("blocks reserved application route names as custom aliases", async () => {
		readBody.mockResolvedValueOnce({
			originalUrl: "https://example.com/page",
			customAlias: "dashboard",
		});

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 400,
			message: expect.stringContaining("reserved"),
		});
		expect(verifyLink).not.toHaveBeenCalled();
	});

	it("rejects requests without an authenticated user before doing any work", async () => {
		await expect(createLinkHandler(makeEvent(null))).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(readBody).not.toHaveBeenCalled();
		expect(verifyLink).not.toHaveBeenCalled();
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it.each([
		"__nuxt_error",
		"__nuxt_island",
		"_nuxt",
		"_fonts",
		"_vercel",
		"_ipx",
		"_anything",
	])("refuses the framework-internal alias %s before verifying or inserting", async (alias) => {
		readBody.mockResolvedValueOnce({
			originalUrl: "https://example.com/page",
			customAlias: alias,
		});

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 400,
		});
		expect(verifyLink).not.toHaveBeenCalled();
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("refuses reserved names regardless of case", async () => {
		for (const alias of ["Dashboard", "API", "Auth"]) {
			readBody.mockResolvedValueOnce({
				originalUrl: "https://example.com/page",
				customAlias: alias,
			});
			await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
				statusCode: 400,
				message: expect.stringContaining("reserved"),
			});
		}
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("rejects an expiry in the past before running verification", async () => {
		readBody.mockResolvedValueOnce({
			originalUrl: "https://example.com/page",
			expiresAt: new Date(Date.now() - 60_000).toISOString(),
		});

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 400,
			message: expect.stringContaining("future"),
		});
		expect(verifyLink).not.toHaveBeenCalled();
	});

	it("attributes the link to the authenticated user, never a userId from the body", async () => {
		readBody.mockResolvedValueOnce({
			originalUrl: "HTTPS://EXAMPLE.COM/page",
			customAlias: "owned-link",
			userId: "550e8400-e29b-41d4-a716-446655440000",
		});
		verifyLink.mockResolvedValueOnce(safeVerification());
		executeMutation.mockResolvedValueOnce({
			data: {
				insert_short_links_one: {
					id: "550e8400-e29b-41d4-a716-446655440001",
					original_url: "https://example.com/page",
					short_url: "owned-link",
					custom_alias: "owned-link",
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const created = await createLinkHandler(makeEvent());

		expect(executeMutation).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				userId: "user-123",
				originalUrl: "https://example.com/page",
				// Private unless the owner opts in
				isPublic: false,
			}),
		);
		expect(created).toMatchObject({ isPublic: false });
	});

	it("lists a link on the public feed only when the owner opts in", async () => {
		readBody.mockResolvedValueOnce({
			originalUrl: "https://example.com/page",
			customAlias: "showcase",
			isPublic: true,
		});
		verifyLink.mockResolvedValueOnce(safeVerification());
		executeMutation.mockResolvedValueOnce({
			data: {
				insert_short_links_one: {
					id: "550e8400-e29b-41d4-a716-446655440002",
					original_url: "https://example.com/page",
					short_url: "showcase",
					custom_alias: "showcase",
					is_public: true,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const created = await createLinkHandler(makeEvent());

		expect(executeMutation).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ isPublic: true }),
		);
		expect(created).toMatchObject({ isPublic: true });
	});

	it("creates the link with a degraded flag when Safe Browsing could not answer", async () => {
		const verification = safeVerification();
		verifyLink.mockResolvedValueOnce({
			...verification,
			checks: {
				...verification.checks,
				malwareCheck: {
					isSafe: false,
					threats: [],
					errors: ["Safe Browsing API rate limit exceeded"],
					warnings: [],
				},
			},
			summary: { ...verification.summary, degradedChecks: ["safe-browsing"] },
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				insert_short_links_one: {
					id: "550e8400-e29b-41d4-a716-446655440003",
					original_url: "https://example.com/page",
					short_url: "my-alias",
					custom_alias: "my-alias",
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const created = await createLinkHandler(makeEvent());

		expect(created).toMatchObject({
			verification: {
				degradedChecks: ["safe-browsing"],
				checks: { malware: { passed: true, degraded: true, warnings: 1 } },
			},
		});
	});

	it("rejects a non-boolean isPublic", async () => {
		readBody.mockResolvedValueOnce({
			originalUrl: "https://example.com/page",
			isPublic: "yes",
		});

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 400,
		});
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("retries atomically on random code UNIQUE collisions and returns 409 on custom alias conflicts", async () => {
		// Random code: 1st INSERT collides -> retries automatically and succeeds on 2nd
		readBody.mockResolvedValueOnce({ originalUrl: "https://example.com/retry" });
		verifyLink.mockResolvedValueOnce(safeVerification("https://example.com/retry"));
		executeMutation
			.mockResolvedValueOnce({
				data: null,
				error: new Error("Uniqueness violation. duplicate key value violates unique constraint"),
			})
			.mockResolvedValueOnce({
				data: {
					insert_short_links_one: {
						id: "550e8400-e29b-41d4-a716-446655440002",
						original_url: "https://example.com/retry",
						short_url: "aB92xK7",
						custom_alias: null,
						created_at: "2026-01-01T00:00:00.000Z",
					},
				},
				error: null,
			});

		const created = await createLinkHandler(makeEvent());
		expect(created.shortUrl).toBe("aB92xK7");
		expect(executeMutation).toHaveBeenCalledTimes(2);
		expect(metrics.codeGenCollisions).toBe(1);
		expect(metrics.codeGenRetries).toBe(1);

		// Custom alias collision: fails immediately with 409 (no retries)
		executeMutation.mockReset();
		readBody.mockResolvedValueOnce({
			originalUrl: "https://example.com/taken",
			customAlias: "taken-alias",
		});
		verifyLink.mockResolvedValueOnce(safeVerification("https://example.com/taken"));
		executeMutation.mockResolvedValueOnce({
			data: null,
			error: new Error("Uniqueness violation (23505)"),
		});

		await expect(createLinkHandler(makeEvent())).rejects.toMatchObject({
			statusCode: 409,
			statusMessage: "Conflict",
		});
		expect(executeMutation).toHaveBeenCalledTimes(1);
	});

	it("creates the link as private before migration 007", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			readBody.mockResolvedValueOnce({
				originalUrl: "https://example.com/page",
				customAlias: "early",
				isPublic: true,
			});
			verifyLink.mockResolvedValueOnce(safeVerification());
			executeMutation
				.mockResolvedValueOnce({
					data: null,
					error: new Error(
						"[GraphQL] field 'is_public' not found in type: 'short_links_insert_input'",
					),
				})
				.mockResolvedValueOnce({
					data: {
						insert_short_links_one: {
							id: "550e8400-e29b-41d4-a716-446655440004",
							original_url: "https://example.com/page",
							short_url: "early",
							custom_alias: "early",
							created_at: "2026-01-01T00:00:00.000Z",
						},
					},
					error: null,
				});

			const created = await createLinkHandler(makeEvent());

			expect(created).toMatchObject({ shortUrl: "early", isPublic: false });
			const [legacyMutation, legacyVariables] = executeMutation.mock
				.calls[1] as [string, Record<string, unknown>];
			expect(legacyMutation).not.toContain("is_public");
			expect(legacyMutation).not.toContain("$isPublic");
			expect(legacyVariables).not.toHaveProperty("isPublic");
		} finally {
			logged.mockRestore();
		}
	});
});
