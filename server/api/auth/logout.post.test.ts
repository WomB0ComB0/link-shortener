import { beforeEach, describe, expect, it, vi } from "vitest";

const { clearSessionCookie, readSessionClaim, revokeUserSessions } =
	vi.hoisted(() => ({
		clearSessionCookie: vi.fn(),
		readSessionClaim: vi.fn(),
		revokeUserSessions: vi.fn(),
	}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
}));
vi.mock("../../utils/auth", () => ({
	clearSessionCookie,
	readSessionClaim,
	revokeUserSessions,
}));

import logoutHandler from "./logout.post";

const USER_ID = "550e8400-e29b-41d4-a716-446655440000";

describe("logout endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("revokes the user's sessions and clears the HttpOnly cookie", async () => {
		readSessionClaim.mockReturnValueOnce({
			token: "signed-session-token-123",
			payload: { userId: USER_ID, ver: 7, iat: 1, exp: 2 },
		});
		revokeUserSessions.mockResolvedValueOnce(true);
		const event = {} as never;

		await expect(logoutHandler(event)).resolves.toEqual({
			success: true,
			revoked: true,
		});
		expect(revokeUserSessions).toHaveBeenCalledWith(USER_ID, 7);
		expect(clearSessionCookie).toHaveBeenCalledWith(event);
	});

	it("still clears the cookie when revocation fails", async () => {
		readSessionClaim.mockReturnValueOnce({
			token: "signed-session-token-123",
			payload: { userId: USER_ID, ver: 7, iat: 1, exp: 2 },
		});
		revokeUserSessions.mockResolvedValueOnce(false);

		await expect(logoutHandler({} as never)).resolves.toEqual({
			success: true,
			revoked: false,
		});
		expect(clearSessionCookie).toHaveBeenCalledTimes(1);
	});

	it("clears the cookie without a database write when there is no session", async () => {
		readSessionClaim.mockReturnValueOnce(null);

		await expect(logoutHandler({} as never)).resolves.toEqual({
			success: true,
			revoked: false,
		});
		expect(revokeUserSessions).not.toHaveBeenCalled();
		expect(clearSessionCookie).toHaveBeenCalledTimes(1);
	});
});
