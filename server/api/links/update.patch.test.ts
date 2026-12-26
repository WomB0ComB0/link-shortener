import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	readBody,
	executeQuery,
	executeMutation,
	verifyLink,
	invalidateRedirectCache,
} = vi.hoisted(() => ({
	readBody: vi.fn(),
	executeQuery: vi.fn(),
	executeMutation: vi.fn(),
	verifyLink: vi.fn(),
	invalidateRedirectCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
	readBody,
}));
vi.mock("../../../server/utils/graphql", () => ({
	executeQuery,
	executeMutation,
}));
vi.mock("../../../server/security/verification-pipeline", () => ({ verifyLink }));
vi.mock("../../../server/cache/redirect-cache", () => ({
	invalidateRedirectCache,
}));

import { resetSchemaCompat } from "../../../server/utils/schema-compat";
import updateHandler from "./update.patch";

const LINK_ID = "550e8400-e29b-41d4-a716-446655440010";

describe("PATCH /api/links/update", () => {
	beforeEach(() => {
		readBody.mockReset();
		executeQuery.mockReset();
		executeMutation.mockReset();
		verifyLink.mockReset();
		invalidateRedirectCache.mockClear();
		resetSchemaCompat();
	});

	it("rejects requests without an authenticated user before loading the link", async () => {
		await expect(updateHandler({ context: {} } as never)).rejects.toMatchObject(
			{
				statusCode: 401,
			},
		);
		expect(readBody).not.toHaveBeenCalled();
		expect(executeQuery).not.toHaveBeenCalled();
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("refuses to update a link that has no owner", async () => {
		readBody.mockResolvedValueOnce({
			id: LINK_ID,
			originalUrl: "https://example.org/takeover",
		});
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: null,
					short_url: "legacy1",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2025-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		await expect(
			updateHandler({ context: { user: { id: "any-user" } } } as never),
		).rejects.toMatchObject({ statusCode: 403 });
		expect(verifyLink).not.toHaveBeenCalled();
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("rejects non-owners with 403", async () => {
		readBody.mockResolvedValueOnce({ id: LINK_ID, isActive: false });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		await expect(
			updateHandler({ context: { user: { id: "other-user" } } } as never),
		).rejects.toMatchObject({ statusCode: 403 });
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("toggles public-feed visibility without re-verifying the destination", async () => {
		readBody.mockResolvedValueOnce({ id: LINK_ID, isPublic: true });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				update_short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					is_public: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const res = await updateHandler({
			context: { user: { id: "owner-1" } },
		} as never);

		expect(verifyLink).not.toHaveBeenCalled();
		expect(executeMutation).toHaveBeenCalledWith(expect.any(String), {
			id: LINK_ID,
			changes: { is_public: true },
		});
		expect(res.isPublic).toBe(true);
	});

	it("re-verifies edited destination URLs, updates DB first, and invalidates redirect cache", async () => {
		readBody.mockResolvedValueOnce({
			id: LINK_ID,
			originalUrl: "HTTPS://EXAMPLE.ORG/new-target",
			isActive: false,
		});
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: "promo",
					original_url: "https://example.com/old",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});
		verifyLink.mockResolvedValueOnce({
			isVerified: true,
			overallRisk: "safe",
			riskScore: 0,
			summary: { criticalIssues: [] },
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				update_short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: "promo",
					original_url: "https://example.org/new-target",
					is_active: false,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const res = await updateHandler({
			context: { user: { id: "owner-1" } },
		} as never);

		expect(verifyLink).toHaveBeenCalledWith(
			"https://example.org/new-target",
			expect.any(Object),
		);
		expect(res.isActive).toBe(false);
		expect(res).not.toHaveProperty("degradedChecks");
		expect(invalidateRedirectCache).toHaveBeenCalledWith([
			"abc1234",
			"promo",
			"abc1234",
			"promo",
		]);
	});

	it("reports checks that could not answer when a new destination passed without them", async () => {
		readBody.mockResolvedValueOnce({
			id: LINK_ID,
			originalUrl: "https://example.org/next",
		});
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com/old",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});
		verifyLink.mockResolvedValueOnce({
			isVerified: true,
			overallRisk: "low",
			riskScore: 10,
			summary: { criticalIssues: [], degradedChecks: ["safe-browsing"] },
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				update_short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.org/next",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const res = await updateHandler({
			context: { user: { id: "owner-1" } },
		} as never);

		expect(res).toMatchObject({
			originalUrl: "https://example.org/next",
			degradedChecks: ["safe-browsing"],
		});
	});

	it("before migration 007, still updates other fields but refuses to list a link", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const owned = {
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		};
		try {
			readBody.mockResolvedValueOnce({ id: LINK_ID, isPublic: true });
			executeQuery.mockResolvedValueOnce(owned);
			executeMutation.mockResolvedValueOnce({
				data: null,
				error: new Error(
					"[GraphQL] field 'is_public' not found in type: 'short_links'",
				),
			});
			await expect(
				updateHandler({ context: { user: { id: "owner-1" } } } as never),
			).rejects.toMatchObject({ statusCode: 503 });
			expect(executeMutation).toHaveBeenCalledTimes(1);

			readBody.mockResolvedValueOnce({ id: LINK_ID, isActive: false });
			executeQuery.mockResolvedValueOnce(owned);
			executeMutation.mockResolvedValueOnce({
				data: {
					update_short_links_by_pk: {
						...owned.data.short_links_by_pk,
						is_active: false,
					},
				},
				error: null,
			});
			const res = await updateHandler({
				context: { user: { id: "owner-1" } },
			} as never);

			expect(res).toMatchObject({ isActive: false, isPublic: false });
			expect(executeMutation.mock.calls[1]?.[0]).not.toContain("is_public");
		} finally {
			logged.mockRestore();
		}
	});

	it("never writes an alias or code, so an update cannot move a link onto a reserved path", async () => {
		readBody.mockResolvedValueOnce({
			id: LINK_ID,
			customAlias: "__nuxt_error",
			shortUrl: "__nuxt_error",
			isActive: false,
		});
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: "promo",
					original_url: "https://example.com/old",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				update_short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: "promo",
					original_url: "https://example.com/old",
					is_active: false,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		await updateHandler({ context: { user: { id: "owner-1" } } } as never);

		expect(executeMutation).toHaveBeenCalledWith(expect.any(String), {
			id: LINK_ID,
			changes: { is_active: false },
		});
	});

	it("rejects a body whose only field is an alias change", async () => {
		readBody.mockResolvedValueOnce({ id: LINK_ID, customAlias: "__nuxt_error" });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com/old",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		await expect(
			updateHandler({ context: { user: { id: "owner-1" } } } as never),
		).rejects.toMatchObject({ statusCode: 400 });
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("clears expiresAt to null and rejects new expiration dates in the past", async () => {
		readBody.mockResolvedValueOnce({ id: LINK_ID, expiresAt: null });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: "2030-01-01T00:00:00.000Z",
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				update_short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		const cleared = await updateHandler({
			context: { user: { id: "owner-1" } },
		} as never);
		expect(cleared.expiresAt).toBeUndefined();
		expect(executeMutation).toHaveBeenCalledWith(expect.any(String), {
			id: LINK_ID,
			changes: { expires_at: null },
		});

		readBody.mockResolvedValueOnce({
			id: LINK_ID,
			expiresAt: "2020-01-01T00:00:00.000Z",
		});
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});

		await expect(
			updateHandler({ context: { user: { id: "owner-1" } } } as never),
		).rejects.toMatchObject({ statusCode: 400 });
	});

	it("returns 404 and cleans redirect cache when row is concurrently deleted before update (TLA-ts verified)", async () => {
		readBody.mockResolvedValueOnce({
			id: LINK_ID,
			isActive: false,
		});
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: "promo",
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: { update_short_links_by_pk: null },
			error: null,
		});

		await expect(
			updateHandler({ context: { user: { id: "owner-1" } } } as never),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(invalidateRedirectCache).toHaveBeenCalledWith(["abc1234", "promo"]);
	});

	it("returns 500 when the update mutation fails with a database error", async () => {
		readBody.mockResolvedValueOnce({
			id: LINK_ID,
			isActive: false,
		});
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "abc1234",
					custom_alias: null,
					original_url: "https://example.com",
					is_active: true,
					expires_at: null,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: null,
			error: new Error("db timeout"),
		});

		await expect(
			updateHandler({ context: { user: { id: "owner-1" } } } as never),
		).rejects.toMatchObject({ statusCode: 500 });
	});
});
