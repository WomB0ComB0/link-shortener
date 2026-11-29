import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	executeQuery,
	generateSessionToken,
	getClientIP,
	loginAccountKey,
	readBody,
	release,
	reserveLoginAttempt,
	setSessionCookie,
	verifyPassword,
} = vi.hoisted(() => ({
	executeQuery: vi.fn(),
	generateSessionToken: vi.fn(),
	getClientIP: vi.fn(),
	loginAccountKey: vi.fn(),
	readBody: vi.fn(),
	release: vi.fn(),
	reserveLoginAttempt: vi.fn(),
	setSessionCookie: vi.fn(),
	verifyPassword: vi.fn(),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	readBody,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));
vi.mock("../../utils/graphql", () => ({ executeQuery }));
vi.mock("../../utils/auth", () => ({
	generateSessionToken,
	loginAccountKey,
	setSessionCookie,
	verifyPassword,
}));
vi.mock("../../../lib/api-guard", () => ({
	apiGuard: { reserveLoginAttempt },
}));
vi.mock("../../../lib/get-ip", () => ({ getClientIP }));

import { resetSchemaCompat } from "../../utils/schema-compat";
import loginHandler from "./login.post";

const USER_ROW = {
	id: "550e8400-e29b-41d4-a716-446655440000",
	email: "user@example.com",
	password_hash: "hash",
	session_version: 3,
	display_name: "User",
	photo_url: null,
	created_at: "2026-01-01T00:00:00.000Z",
};

const LOCKED = {
	kind: "limit",
	limit: 5,
	remaining: 0,
	reset: Date.now() + 900_000,
	windowSeconds: 900,
	policy: "login",
} as const;

function credentials(email = "user@example.com") {
	readBody.mockResolvedValueOnce({ email, password: "StrongPassword1" });
}

describe("login endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resetSchemaCompat();
		getClientIP.mockReturnValue("203.0.113.40");
		loginAccountKey.mockImplementation((email: string) => `acct:${email}`);
		release.mockResolvedValue(undefined);
		reserveLoginAttempt.mockResolvedValue({
			verdict: { kind: "allow" },
			release,
		});
	});

	it("rejects malformed credentials without charging an attempt", async () => {
		readBody.mockResolvedValueOnce({ email: "invalid", password: "short" });

		await expect(loginHandler({} as never)).rejects.toMatchObject({
			statusCode: 400,
		});
		expect(reserveLoginAttempt).not.toHaveBeenCalled();
	});

	it("charges the attempt to the client IP and the normalized account", async () => {
		credentials("USER@Example.com");
		executeQuery.mockResolvedValueOnce({ data: { users: [] }, error: null });

		await expect(loginHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(loginAccountKey).toHaveBeenCalledWith("user@example.com");
		expect(reserveLoginAttempt).toHaveBeenCalledWith("203.0.113.40", {
			accountKey: "acct:user@example.com",
		});
	});

	it("keeps the attempt charged for unknown users and incorrect passwords", async () => {
		credentials();
		executeQuery.mockResolvedValueOnce({ data: { users: [] }, error: null });
		await expect(loginHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		// The dummy hash still runs so timing does not reveal the account
		expect(verifyPassword).toHaveBeenCalledTimes(1);

		credentials();
		executeQuery.mockResolvedValueOnce({
			data: { users: [USER_ROW] },
			error: null,
		});
		verifyPassword.mockResolvedValueOnce(false);
		await expect(loginHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});

		expect(release).not.toHaveBeenCalled();
		expect(setSessionCookie).not.toHaveBeenCalled();
	});

	it("answers 429 without looking anything up once a budget is spent", async () => {
		credentials();
		reserveLoginAttempt.mockResolvedValueOnce({
			verdict: LOCKED,
			release,
		});
		const setHeader = vi.fn();

		await expect(
			loginHandler({ node: { res: { setHeader } } } as never),
		).rejects.toMatchObject({ statusCode: 429 });
		expect(executeQuery).not.toHaveBeenCalled();
		expect(verifyPassword).not.toHaveBeenCalled();
		expect(setHeader).toHaveBeenCalledWith("Retry-After", expect.any(String));
	});

	it("gives the attempt back when the database fails", async () => {
		credentials();
		executeQuery.mockResolvedValueOnce({ data: null, error: new Error("down") });

		await expect(loginHandler({} as never)).rejects.toMatchObject({
			statusCode: 500,
		});
		expect(release).toHaveBeenCalledTimes(1);
	});

	it("returns a session response for valid credentials and gives the attempt back", async () => {
		credentials("USER@example.com");
		executeQuery.mockResolvedValueOnce({
			data: { users: [USER_ROW] },
			error: null,
		});
		verifyPassword.mockResolvedValueOnce(true);
		generateSessionToken.mockReturnValueOnce("signed-session-token-123");

		const result = await loginHandler({} as never);

		expect(release).toHaveBeenCalledTimes(1);
		// The token goes only into the HttpOnly cookie, bound to the session version
		expect(result).not.toHaveProperty("token");
		expect(result.user.email).toBe("user@example.com");
		expect(generateSessionToken).toHaveBeenCalledWith(USER_ROW.id, 3);
		expect(setSessionCookie).toHaveBeenCalledWith({}, "signed-session-token-123");
		expect(executeQuery).toHaveBeenLastCalledWith(expect.any(String), {
			email: "user@example.com",
		});
	});

	it("still signs in before migration 006, with session version 0", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			credentials();
			executeQuery
				.mockResolvedValueOnce({
					data: null,
					error: new Error(
						"[GraphQL] field 'session_version' not found in type: 'users'",
					),
				})
				.mockResolvedValueOnce({
					data: { users: [{ ...USER_ROW, session_version: undefined }] },
					error: null,
				});
			verifyPassword.mockResolvedValueOnce(true);
			generateSessionToken.mockReturnValueOnce("signed-session-token-456");

			await expect(loginHandler({} as never)).resolves.toMatchObject({
				user: { email: "user@example.com" },
			});

			const [[current], [legacy]] = executeQuery.mock.calls as [
				[string],
				[string],
			];
			expect(current).toContain("session_version");
			expect(legacy).not.toContain("session_version");
			expect(generateSessionToken).toHaveBeenCalledWith(USER_ROW.id, 0);
			expect(release).toHaveBeenCalledTimes(1);
			expect(String(logged.mock.calls.at(-1)?.[0])).toContain(
				"migrations/006_add_session_version.sql",
			);
		} finally {
			logged.mockRestore();
		}
	});
});
