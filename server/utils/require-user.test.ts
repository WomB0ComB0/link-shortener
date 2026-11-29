import { beforeEach, describe, expect, it, vi } from "vitest";

const { getUserIdFromHeaders } = vi.hoisted(() => ({
	getUserIdFromHeaders: vi.fn(),
}));

vi.mock("./auth", () => ({ getUserIdFromHeaders }));
vi.mock("h3", () => ({
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));

import { requireUserId } from "./require-user";

describe("requireUserId", () => {
	beforeEach(() => {
		getUserIdFromHeaders.mockReset();
		getUserIdFromHeaders.mockReturnValue(null);
	});

	it("returns the user the auth middleware set", () => {
		expect(requireUserId({ context: { user: { id: "key-owner" } } } as never)).toBe(
			"key-owner",
		);
		expect(getUserIdFromHeaders).not.toHaveBeenCalled();
	});

	it("falls back to the session on the request", () => {
		getUserIdFromHeaders.mockReturnValueOnce("session-user");
		expect(requireUserId({ context: {} } as never)).toBe("session-user");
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
