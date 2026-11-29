import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeQuery } = vi.hoisted(() => ({
	executeQuery: vi.fn(),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));
vi.mock("../../utils/graphql", () => ({ executeQuery }));

import { resetSchemaCompat } from "../../utils/schema-compat";
import myLinksHandler from "./me.get";

const USER_EVENT = { context: { user: { id: "user-id" } } } as never;

describe("user links endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetSchemaCompat();
	});

	it("requires a user verified by the auth middleware", async () => {
		await expect(myLinksHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		// Credentials on the request itself are never read here
		await expect(
			myLinksHandler({
				context: {},
				node: { req: { headers: { cookie: "links_session=signed.but-revoked" } } },
			} as never),
		).rejects.toMatchObject({ statusCode: 401 });
		expect(executeQuery).not.toHaveBeenCalled();
	});

	it("uses the user that the auth middleware verified from an API key", async () => {
		executeQuery.mockResolvedValueOnce({
			data: { short_links: [] },
			error: null,
		});

		await expect(
			myLinksHandler({ context: { user: { id: "key-owner" } } } as never),
		).resolves.toEqual([]);
		expect(executeQuery).toHaveBeenCalledWith(expect.any(String), {
			userId: "key-owner",
		});
	});

	it("maps links and click totals", async () => {
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links: [
					{
						id: "link-id",
						short_url: "abc123",
						original_url: "https://example.com",
						custom_alias: "example",
						created_at: "2026-01-01T00:00:00.000Z",
						is_active: true,
						expires_at: null,
						clicks_aggregate: { aggregate: { count: 7 } },
					},
				],
			},
			error: null,
		});

		await expect(myLinksHandler(USER_EVENT)).resolves.toEqual([
			{
				id: "link-id",
				shortUrl: "abc123",
				originalUrl: "https://example.com",
				customAlias: "example",
				createdAt: "2026-01-01T00:00:00.000Z",
				isActive: true,
				isPublic: false,
				expiresAt: null,
				totalClicks: 7,
			},
		]);
	});

	it("surfaces database failures", async () => {
		executeQuery.mockResolvedValueOnce({ data: null, error: new Error("down") });

		await expect(myLinksHandler(USER_EVENT)).rejects.toMatchObject({
			statusCode: 500,
		});
	});

	it("lists links as private before migration 007", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			executeQuery
				.mockResolvedValueOnce({ data: null, error: new Error("[GraphQL] field 'is_public' not found in type: 'short_links'") })
				.mockResolvedValueOnce({
					data: {
						short_links: [
							{
								id: "link-id",
								short_url: "abc123",
								original_url: "https://example.com",
								custom_alias: null,
								created_at: "2026-01-01T00:00:00.000Z",
								is_active: true,
								expires_at: null,
								clicks_aggregate: { aggregate: { count: 2 } },
							},
						],
					},
					error: null,
				});

			await expect(myLinksHandler(USER_EVENT)).resolves.toEqual([
				expect.objectContaining({ id: "link-id", isPublic: false, totalClicks: 2 }),
			]);
			expect(executeQuery.mock.calls[1]?.[0]).not.toContain("is_public");
		} finally {
			logged.mockRestore();
		}
	});
});
