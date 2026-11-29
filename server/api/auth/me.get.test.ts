import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
	clearSessionCookie: vi.fn(),
	generateSessionToken: vi.fn(),
	readSessionClaim: vi.fn(),
	setSessionCookie: vi.fn(),
	shouldRenewSession: vi.fn(),
}));
const { executeQuery } = vi.hoisted(() => ({ executeQuery: vi.fn() }));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));
vi.mock("../../utils/graphql", () => ({ executeQuery }));
vi.mock("../../utils/auth", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../utils/auth")>();
	// Keep the real version comparison; stub cookie and token handling
	return { ...auth, isCurrentSession: actual.isCurrentSession };
});

import { resetSchemaCompat } from "../../utils/schema-compat";
import meHandler from "./me.get";

const USER_ID = "550e8400-e29b-41d4-a716-446655440000";

function claim(ver: number) {
	return {
		token: "signed-session-token-123",
		payload: { userId: USER_ID, ver, iat: Date.now(), exp: Date.now() + 1_000 },
	};
}

function userRow(sessionVersion: number) {
	return {
		data: {
			users: [
				{
					id: USER_ID,
					email: "user@example.com",
					display_name: "User",
					photo_url: null,
					session_version: sessionVersion,
					created_at: "2026-01-01T00:00:00.000Z",
				},
			],
		},
		error: null,
	};
}

describe("current-user endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetSchemaCompat();
		auth.shouldRenewSession.mockReturnValue(false);
	});

	it("requires a validly signed session", async () => {
		auth.readSessionClaim.mockReturnValueOnce(null);

		await expect(meHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(executeQuery).not.toHaveBeenCalled();
	});

	it("returns a mapped user profile for a current session", async () => {
		auth.readSessionClaim.mockReturnValueOnce(claim(2));
		executeQuery.mockResolvedValueOnce(userRow(2));

		const result = await meHandler({} as never);

		expect(result).toMatchObject({
			id: USER_ID,
			email: "user@example.com",
			displayName: "User",
			photoUrl: null,
		});
		expect(executeQuery).toHaveBeenCalledWith(expect.any(String), {
			userId: USER_ID,
		});
		expect(auth.setSessionCookie).not.toHaveBeenCalled();
		expect(auth.clearSessionCookie).not.toHaveBeenCalled();
	});

	it("answers 401 and clears the cookie for a revoked session", async () => {
		auth.readSessionClaim.mockReturnValueOnce(claim(1));
		executeQuery.mockResolvedValueOnce(userRow(2));

		await expect(meHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(auth.clearSessionCookie).toHaveBeenCalledTimes(1);
	});

	it("answers 401 and clears the cookie when the user no longer exists", async () => {
		auth.readSessionClaim.mockReturnValueOnce(claim(0));
		executeQuery.mockResolvedValueOnce({ data: { users: [] }, error: null });

		await expect(meHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(auth.clearSessionCookie).toHaveBeenCalledTimes(1);
	});

	it("re-issues an old token with the same session version", async () => {
		auth.readSessionClaim.mockReturnValueOnce(claim(5));
		auth.shouldRenewSession.mockReturnValueOnce(true);
		auth.generateSessionToken.mockReturnValueOnce("renewed-session-token-456");
		executeQuery.mockResolvedValueOnce(userRow(5));

		await meHandler({} as never);

		expect(auth.generateSessionToken).toHaveBeenCalledWith(USER_ID, 5);
		expect(auth.setSessionCookie).toHaveBeenCalledWith(
			{},
			"renewed-session-token-456",
		);
	});

	it("answers 500 when the lookup fails", async () => {
		auth.readSessionClaim.mockReturnValueOnce(claim(0));
		executeQuery.mockResolvedValueOnce({ data: null, error: new Error("down") });

		await expect(meHandler({} as never)).rejects.toMatchObject({
			statusCode: 500,
		});
		expect(auth.clearSessionCookie).not.toHaveBeenCalled();
	});

	it("treats every user as session version 0 before migration 006", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const { session_version: _dropped, ...legacyUser } =
				userRow(0).data.users[0]!;
			const missingColumn = {
				data: null,
				error: new Error(
					"[GraphQL] field 'session_version' not found in type: 'users'",
				),
			};

			auth.readSessionClaim.mockReturnValueOnce(claim(0));
			executeQuery
				.mockResolvedValueOnce(missingColumn)
				.mockResolvedValueOnce({ data: { users: [legacyUser] }, error: null });
			await expect(meHandler({} as never)).resolves.toMatchObject({
				id: USER_ID,
			});
			const legacyQuery = executeQuery.mock.calls[1]?.[0] as string;
			expect(legacyQuery).not.toContain("session_version");

			// A token from a later version is still refused
			auth.readSessionClaim.mockReturnValueOnce(claim(1));
			executeQuery.mockResolvedValueOnce({
				data: { users: [legacyUser] },
				error: null,
			});
			await expect(meHandler({} as never)).rejects.toMatchObject({
				statusCode: 401,
			});
		} finally {
			logged.mockRestore();
		}
	});
});
