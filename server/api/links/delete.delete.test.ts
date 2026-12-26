import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	getQuery,
	readBody,
	executeQuery,
	executeMutation,
	invalidateRedirectCache,
} = vi.hoisted(() => ({
	getQuery: vi.fn(),
	readBody: vi.fn(),
	executeQuery: vi.fn(),
	executeMutation: vi.fn(),
	invalidateRedirectCache: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
	getQuery,
	readBody,
}));
vi.mock("../../../server/utils/graphql", () => ({
	executeQuery,
	executeMutation,
}));
vi.mock("../../../server/cache/redirect-cache", () => ({
	invalidateRedirectCache,
}));

import deleteHandler from "./delete.delete";

const LINK_ID = "550e8400-e29b-41d4-a716-446655440020";

describe("DELETE /api/links/delete", () => {
	beforeEach(() => {
		getQuery.mockReset();
		readBody.mockReset();
		executeQuery.mockReset();
		executeMutation.mockReset();
		invalidateRedirectCache.mockClear();
	});

	it("deletes an owner's link and invalidates cache keys", async () => {
		getQuery.mockReturnValueOnce({ id: LINK_ID });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "del1234",
					custom_alias: "old-alias",
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: {
				delete_short_links_by_pk: {
					id: LINK_ID,
					short_url: "del1234",
					custom_alias: "old-alias",
				},
			},
			error: null,
		});

		const res = await deleteHandler({
			context: { user: { id: "owner-1" } },
		} as never);

		expect(res).toEqual({ deleted: true, id: LINK_ID, shortUrl: "del1234" });
		expect(invalidateRedirectCache).toHaveBeenCalledWith([
			"del1234",
			"old-alias",
		]);
	});

	it("rejects requests without an authenticated user before loading the link", async () => {
		getQuery.mockReturnValueOnce({ id: LINK_ID });

		await expect(deleteHandler({ context: {} } as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(executeQuery).not.toHaveBeenCalled();
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("refuses to delete a link that has no owner", async () => {
		getQuery.mockReturnValueOnce({ id: LINK_ID });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: null,
					short_url: "legacy1",
					custom_alias: null,
				},
			},
			error: null,
		});

		await expect(
			deleteHandler({ context: { user: { id: "any-user" } } } as never),
		).rejects.toMatchObject({ statusCode: 403 });
		expect(executeMutation).not.toHaveBeenCalled();
		expect(invalidateRedirectCache).not.toHaveBeenCalled();
	});

	it("forbids non-owners from deleting someone else's link", async () => {
		getQuery.mockReturnValueOnce({ id: LINK_ID });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "del1234",
					custom_alias: null,
				},
			},
			error: null,
		});

		await expect(
			deleteHandler({ context: { user: { id: "attacker" } } } as never),
		).rejects.toMatchObject({ statusCode: 403 });
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("returns 404 and cleans redirect cache when row is concurrently deleted between read and delete (TLA-ts verified)", async () => {
		getQuery.mockReturnValueOnce({ id: LINK_ID });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "del1234",
					custom_alias: "old-alias",
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: { delete_short_links_by_pk: null },
			error: null,
		});

		await expect(
			deleteHandler({ context: { user: { id: "owner-1" } } } as never),
		).rejects.toMatchObject({ statusCode: 404 });
		expect(invalidateRedirectCache).toHaveBeenCalledWith([
			"del1234",
			"old-alias",
		]);
	});

	it("returns 500 when the delete mutation fails with a database error", async () => {
		getQuery.mockReturnValueOnce({ id: LINK_ID });
		executeQuery.mockResolvedValueOnce({
			data: {
				short_links_by_pk: {
					id: LINK_ID,
					user_id: "owner-1",
					short_url: "del1234",
					custom_alias: null,
				},
			},
			error: null,
		});
		executeMutation.mockResolvedValueOnce({
			data: null,
			error: new Error("connection lost"),
		});

		await expect(
			deleteHandler({ context: { user: { id: "owner-1" } } } as never),
		).rejects.toMatchObject({ statusCode: 500 });
	});
});
