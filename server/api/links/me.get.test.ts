import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeQuery, getUserIdFromHeaders } = vi.hoisted(() => ({
	executeQuery: vi.fn(),
	getUserIdFromHeaders: vi.fn(),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));
vi.mock("../../utils/graphql", () => ({ executeQuery }));
// Only the session lookup is exposed: API keys are verified by the 04-auth middleware
vi.mock("../../utils/auth", () => ({ getUserIdFromHeaders }));

import myLinksHandler from "./me.get";

describe("user links endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("requires authentication", async () => {
		getUserIdFromHeaders.mockReturnValueOnce(null);

		await expect(myLinksHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
	});

	it("uses the user that the auth middleware verified from an API key", async () => {
		executeQuery.mockResolvedValueOnce({
			data: { short_links: [] },
			error: null,
		});

		await expect(
			myLinksHandler({ context: { user: { id: "key-owner" } } } as never),
		).resolves.toEqual([]);
		expect(getUserIdFromHeaders).not.toHaveBeenCalled();
		expect(executeQuery).toHaveBeenCalledWith(expect.any(String), {
			userId: "key-owner",
		});
	});

	it("maps links and click totals", async () => {
		getUserIdFromHeaders.mockReturnValueOnce("user-id");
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

		await expect(myLinksHandler({} as never)).resolves.toEqual([
			{
				id: "link-id",
				shortUrl: "abc123",
				originalUrl: "https://example.com",
				customAlias: "example",
				createdAt: "2026-01-01T00:00:00.000Z",
				isActive: true,
				expiresAt: null,
				totalClicks: 7,
			},
		]);
	});

	it("surfaces database failures", async () => {
		getUserIdFromHeaders.mockReturnValueOnce("user-id");
		executeQuery.mockResolvedValueOnce({ data: null, error: new Error("down") });

		await expect(myLinksHandler({} as never)).rejects.toMatchObject({
			statusCode: 500,
		});
	});
});
