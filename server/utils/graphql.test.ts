import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	executeMutation,
	executeQuery,
	resetGraphQLClient,
} from "./graphql";

describe("server GraphQL singleton client", () => {
	const originalEndpoint = process.env.HASURA_GRAPHQL_ENDPOINT;
	const originalSecret = process.env.HASURA_GRAPHQL_ADMIN_SECRET;

	beforeEach(() => {
		resetGraphQLClient();
		process.env.HASURA_GRAPHQL_ENDPOINT = "https://hasura.example.test/v1/graphql";
		process.env.HASURA_GRAPHQL_ADMIN_SECRET = "test-admin-secret";
	});

	afterEach(() => {
		resetGraphQLClient();
		vi.restoreAllMocks();
		if (originalEndpoint === undefined) {
			delete process.env.HASURA_GRAPHQL_ENDPOINT;
		} else {
			process.env.HASURA_GRAPHQL_ENDPOINT = originalEndpoint;
		}
		if (originalSecret === undefined) {
			delete process.env.HASURA_GRAPHQL_ADMIN_SECRET;
		} else {
			process.env.HASURA_GRAPHQL_ADMIN_SECRET = originalSecret;
		}
	});

	it("executes queries and mutations without cacheExchange phantom re-executions", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
			const body = typeof init?.body === "string" ? init.body : "";
			if (body.includes("mutation")) {
				return new Response(
					JSON.stringify({
						data: {
							insert_links_one: { __typename: "links", id: "2" },
						},
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					data: {
						links: [{ __typename: "links", id: "1", code: "abc" }],
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		});

		const q1 = await executeQuery("query GetA { links { __typename id code } }");
		const q2 = await executeQuery("query GetB { links { __typename id code } }");
		const m1 = await executeMutation("mutation Create { insert_links_one { __typename id } }");

		expect(q1.error).toBeNull();
		expect(q2.error).toBeNull();
		expect(m1.error).toBeNull();
		// Strictly 3 network calls: 2 queries + 1 mutation (no cacheExchange re-execution fan-out)
		expect(fetchSpy).toHaveBeenCalledTimes(3);
	});
});
