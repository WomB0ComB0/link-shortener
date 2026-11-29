import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }));
vi.mock("../utils/graphql", () => ({ executeQuery }));

import { loadLinkCatalog, loadUserLinkCatalog } from "./catalog";

const ROWS = {
	data: {
		short_links: [
			{ original_url: "https://docs.example.com/d/abc?invite=t0k3n#frag" },
			{ original_url: "https://example.org/page" },
			{ original_url: "ftp://ignored.example/" },
		],
	},
	error: null,
};

describe("link-health catalog", () => {
	beforeEach(() => {
		executeQuery.mockReset();
	});

	it("loads only public links for the public scope, without query or fragment", async () => {
		executeQuery.mockResolvedValueOnce(ROWS);

		await expect(loadLinkCatalog("public")).resolves.toEqual([
			"https://docs.example.com/d/abc",
			"https://example.org/page",
		]);
		const [query, variables] = executeQuery.mock.calls[0] as [string, unknown];
		expect(query).toContain("is_public: { _eq: true }");
		expect(variables).toEqual({ limit: 100 });
	});

	it("loads every active link, query kept, for background probing of the all scope", async () => {
		executeQuery.mockResolvedValueOnce(ROWS);

		await expect(loadLinkCatalog("all")).resolves.toEqual([
			"https://docs.example.com/d/abc?invite=t0k3n",
			"https://example.org/page",
		]);
		const [query, variables] = executeQuery.mock.calls[0] as [string, unknown];
		expect(query).not.toContain("is_public");
		expect(variables).toEqual({ limit: 500 });
	});

	it("loads one owner's active links", async () => {
		executeQuery.mockResolvedValueOnce(ROWS);

		const urls = await loadUserLinkCatalog("owner-1");

		expect(urls).toHaveLength(2);
		const [query, variables] = executeQuery.mock.calls[0] as [string, unknown];
		expect(query).toContain("user_id: { _eq: $userId }");
		expect(variables).toEqual({ userId: "owner-1", limit: 500 });
	});

	it("returns nothing when the query fails", async () => {
		executeQuery.mockResolvedValueOnce({ data: null, error: new Error("down") });
		await expect(loadLinkCatalog("public")).resolves.toEqual([]);
	});
});
