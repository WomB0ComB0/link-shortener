import { describe, expect, it, vi } from "vitest";

vi.mock("h3", () => ({
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));

import { requireUserId } from "./require-user";

describe("requireUserId", () => {
	it("returns the user the auth middleware set", () => {
		expect(requireUserId({ context: { user: { id: "key-owner" } } } as never)).toBe(
			"key-owner",
		);
	});

	it("ignores session credentials the middleware did not accept", () => {
		// A signed but revoked token must not get past the middleware's check here
		const event = {
			context: {},
			node: { req: { headers: { cookie: "links_session=signed.but-revoked" } } },
		};
		expect(() => requireUserId(event as never)).toThrow(
			expect.objectContaining({ statusCode: 401 }),
		);
	});

	it("throws 401 when there is no authenticated user", () => {
		expect(() => requireUserId({ context: {} } as never)).toThrow(
			expect.objectContaining({ statusCode: 401 }),
		);
		expect(() => requireUserId({} as never)).toThrow(
			expect.objectContaining({ statusCode: 401 }),
		);
	});
});
