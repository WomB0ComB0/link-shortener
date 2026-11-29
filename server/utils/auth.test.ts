import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { executeMutation, executeQuery } = vi.hoisted(() => ({
	executeMutation: vi.fn(),
	executeQuery: vi.fn(),
}));
vi.mock("./graphql", () => ({ executeMutation, executeQuery }));

import {
	generateSessionToken,
	getUserIdFromHeaders,
	hashPassword,
	isCurrentSession,
	isValidEmail,
	isValidPassword,
	loginAccountKey,
	readSessionClaim,
	resolveSessionUserId,
	revokeUserSessions,
	SESSION_RENEW_AFTER_MS,
	clearSessionCookie,
	sessionCookieName,
	setSessionCookie,
	shouldRenewSession,
	verifyPassword,
	verifySessionToken,
} from "./auth";
import { generateApiKey, hashApiKey, maskApiKey } from "./helpers";
import { resetSchemaCompat } from "./schema-compat";

const userId = "550e8400-e29b-41d4-a716-446655440000";
const secret = "test-session-secret";

function encodePayload(payload: object): string {
	return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

function signedToken(payload: object): string {
	const encoded = encodePayload(payload);
	const signature = createHmac("sha256", secret)
		.update(encoded)
		.digest("base64url");
	return `${encoded}.${signature}`;
}

describe("authentication utilities", () => {
	it("hashes and verifies passwords with per-password salted scrypt and legacy SHA-256", () => {
		const hashA = hashPassword("Password1");
		const hashB = hashPassword("Password1");

		expect(hashA).toMatch(/^scrypt\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
		expect(hashA).not.toBe(hashB);
		expect(verifyPassword("Password1", hashA)).toBe(true);
		expect(verifyPassword("Password1", hashB)).toBe(true);
		expect(verifyPassword("wrong", hashA)).toBe(false);
		expect(verifyPassword("Password1", "invalid")).toBe(false);

		// Legacy SHA-256 hash backwards compatibility ("password")
		expect(
			verifyPassword(
				"password",
				"5e884898da28047151d0e56f8dc6292773603d0d6aabbdd62a11ef721d1542d8",
			),
		).toBe(true);
	});

	it("round-trips signed session tokens", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));

		const token = generateSessionToken(userId, 0);
		const decoded = verifySessionToken(token);

		expect(decoded?.userId).toBe(userId);
		expect(decoded?.ver).toBe(0);
		expect(decoded?.exp).toBeGreaterThan(decoded?.iat ?? 0);
		// Three-day lifetime
		expect((decoded?.exp ?? 0) - (decoded?.iat ?? 0)).toBe(3 * 24 * 60 * 60 * 1000);
	});

	it("rejects unsigned, tampered, malformed, and expired tokens", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));

		const valid = generateSessionToken(userId, 0);
		const [payload] = valid.split(".");
		const tampered = `${payload}.invalid-signature`;
		const unsigned = payload;
		const expired = signedToken({
			userId,
			ver: 0,
			iat: Date.now() - 10_000,
			exp: Date.now() - 1,
		});
		// Tokens issued before session versions existed carry no `ver`
		const unversioned = signedToken({
			userId,
			iat: Date.now(),
			exp: Date.now() + 60_000,
		});

		expect(verifySessionToken(unversioned)).toBeNull();
		expect(verifySessionToken(tampered)).toBeNull();
		expect(verifySessionToken(unsigned)).toBeNull();
		expect(verifySessionToken("not-a-token")).toBeNull();
		expect(verifySessionToken(expired)).toBeNull();
	});

	it("rejects token generation without a configured secret", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({}));

		expect(() => generateSessionToken(userId, 0)).toThrow(
			"JWT_SECRET must be configured",
		);
	});

	it("extracts a valid bearer user ID from request headers", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));
		const token = generateSessionToken(userId, 0);

		const event = {
			node: { req: { headers: { authorization: `Bearer ${token}` } } },
		};

		expect(getUserIdFromHeaders(event)).toBe(userId);
		expect(
			getUserIdFromHeaders({
				node: {
					req: {
						headers: { cookie: `${sessionCookieName()}=${token}` },
					},
				},
			}),
		).toBe(userId);
		expect(
			getUserIdFromHeaders({
				node: { req: { headers: { authorization: `Bearer ${generateApiKey()}` } } },
			}),
		).toBeNull();
		expect(
			getUserIdFromHeaders({
				node: { req: { headers: { authorization: "Basic credentials" } } },
			}),
		).toBeNull();
	});

	it("reads the session claim from the bearer token before the cookie", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));
		const bearer = generateSessionToken(userId, 4);

		const claim = readSessionClaim({
			node: {
				req: {
					headers: {
						authorization: `Bearer ${bearer}`,
						cookie: `${sessionCookieName()}=not-a-token`,
					},
				},
			},
		});
		expect(claim?.token).toBe(bearer);
		expect(claim?.payload.ver).toBe(4);
		expect(readSessionClaim({ node: { req: { headers: {} } } })).toBeNull();
	});

	it("never falls back to the cookie when a Bearer credential is present", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));
		const cookie = `${sessionCookieName()}=${generateSessionToken(userId, 1)}`;
		const withAuthorization = (authorization: string) => ({
			node: { req: { headers: { authorization, cookie } } },
		});

		// A Bearer header skips the origin check, so it alone must authenticate
		expect(readSessionClaim(withAuthorization("Bearer not-a-token"))).toBeNull();
		expect(
			readSessionClaim(withAuthorization(`Bearer ${generateApiKey()}`)),
		).toBeNull();
		// Other schemes go through the origin check, so the cookie still counts
		const basic = `Basic ${Buffer.from("u:p").toString("base64")}`;
		expect(readSessionClaim(withAuthorization(basic))?.payload.ver).toBe(1);
		expect(readSessionClaim(withAuthorization("Bearer "))?.payload.ver).toBe(1);
	});

	it("matches a token to the current session version only", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));
		const payload = verifySessionToken(generateSessionToken(userId, 2));
		if (!payload) throw new Error("token did not verify");

		expect(isCurrentSession(payload, 2)).toBe(true);
		expect(isCurrentSession(payload, 3)).toBe(false);
		expect(isCurrentSession(payload, undefined)).toBe(false);
		expect(isCurrentSession(payload, "2")).toBe(false);
	});

	it("renews only tokens older than the renewal age", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));
		const payload = verifySessionToken(generateSessionToken(userId, 0));
		if (!payload) throw new Error("token did not verify");

		expect(shouldRenewSession(payload, payload.iat + 1_000)).toBe(false);
		expect(
			shouldRenewSession(payload, payload.iat + SESSION_RENEW_AFTER_MS),
		).toBe(true);
	});

	it("hashes and masks API keys without exposing the secret", () => {
		const raw = generateApiKey();
		const hashed = hashApiKey(raw);
		const masked = maskApiKey(raw);

		expect(hashed).toMatch(/^[a-f0-9]{64}$/);
		expect(hashed).not.toContain(raw);
		expect(masked).toMatch(/^sk_[A-Za-z0-9_-]{4}…[A-Za-z0-9_-]{4}$/);
	});

	it("validates email and password strength", () => {
		expect(isValidEmail("user@example.com")).toBe(true);
		expect(isValidEmail("invalid")).toBe(false);
		expect(isValidPassword("StrongPassword1").valid).toBe(true);
		expect(isValidPassword("weak").valid).toBe(false);
		// 12 characters minimum
		expect(isValidPassword("StrongPass1").valid).toBe(false);
	});

	it("derives a stable, non-reversible account key from the normalized email", () => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));

		const key = loginAccountKey("User@Example.com");
		expect(key).toMatch(/^[a-f0-9]{32}$/);
		expect(key).toBe(loginAccountKey("user@example.com"));
		expect(key).not.toBe(loginAccountKey("other@example.com"));
		expect(key).not.toContain("example");

		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: `${secret}-rotated` }));
		expect(loginAccountKey("user@example.com")).not.toBe(key);
	});
});

describe("session revocation", () => {
	beforeEach(() => {
		vi.stubGlobal("useRuntimeConfig", () => ({ JWT_SECRET: secret }));
		executeQuery.mockReset();
		executeMutation.mockReset();
		resetSchemaCompat();
	});

	it("accepts version-0 sessions of existing users before migration 006", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			executeQuery
				.mockResolvedValueOnce({
					data: null,
					error: new Error(
						"[GraphQL] field 'session_version' not found in type: 'users'",
					),
				})
				.mockResolvedValueOnce({
					data: { users_by_pk: { id: userId } },
					error: null,
				});
			await expect(
				resolveSessionUserId(cookieEvent(generateSessionToken(userId, 0))),
			).resolves.toBe(userId);

			// Known missing now: one lookup without the column per request
			executeQuery.mockResolvedValueOnce({
				data: { users_by_pk: { id: userId } },
				error: null,
			});
			await expect(
				resolveSessionUserId(cookieEvent(generateSessionToken(userId, 1))),
			).resolves.toBeNull();
			executeQuery.mockResolvedValueOnce({
				data: { users_by_pk: null },
				error: null,
			});
			await expect(
				resolveSessionUserId(cookieEvent(generateSessionToken(userId, 0))),
			).resolves.toBeNull();
			expect(executeQuery).toHaveBeenCalledTimes(4);

			// Logout cannot revoke without the column, and says so
			executeMutation.mockResolvedValueOnce({
				data: null,
				error: new Error(
					"[GraphQL] field 'session_version' not found in type: 'users_bool_exp'",
				),
			});
			await expect(revokeUserSessions(userId, 0)).resolves.toBe(false);
			expect(logged).toHaveBeenCalledTimes(1);
			expect(String(logged.mock.calls[0]?.[0])).toContain(
				"migrations/006_add_session_version.sql",
			);
		} finally {
			logged.mockRestore();
		}
	});

	function cookieEvent(token: string) {
		return {
			node: { req: { headers: { cookie: `${sessionCookieName()}=${token}` } } },
		};
	}

	it("accepts a session whose version matches the user's session_version", async () => {
		executeQuery.mockResolvedValueOnce({
			data: { users_by_pk: { session_version: 3 } },
			error: null,
		});

		await expect(
			resolveSessionUserId(cookieEvent(generateSessionToken(userId, 3))),
		).resolves.toBe(userId);
		expect(executeQuery).toHaveBeenCalledWith(expect.any(String), { userId });
	});

	it("rejects a revoked session, a deleted user, and a failed lookup", async () => {
		const token = generateSessionToken(userId, 3);

		executeQuery.mockResolvedValueOnce({
			data: { users_by_pk: { session_version: 4 } },
			error: null,
		});
		await expect(resolveSessionUserId(cookieEvent(token))).resolves.toBeNull();

		executeQuery.mockResolvedValueOnce({
			data: { users_by_pk: null },
			error: null,
		});
		await expect(resolveSessionUserId(cookieEvent(token))).resolves.toBeNull();

		executeQuery.mockResolvedValueOnce({ data: null, error: new Error("down") });
		await expect(resolveSessionUserId(cookieEvent(token))).resolves.toBeNull();
	});

	it("does not query the database without a validly signed token", async () => {
		await expect(
			resolveSessionUserId(cookieEvent("forged.token-value-123")),
		).resolves.toBeNull();
		expect(executeQuery).not.toHaveBeenCalled();
	});

	it("bumps session_version only for the version the token carries", async () => {
		executeMutation.mockResolvedValueOnce({
			data: { update_users: { affected_rows: 1 } },
			error: null,
		});

		await expect(revokeUserSessions(userId, 3)).resolves.toBe(true);
		const [query, variables] = executeMutation.mock.calls[0] as [string, unknown];
		expect(query).toContain("_inc: { session_version: 1 }");
		expect(query).toContain("session_version: { _eq: $version }");
		expect(variables).toEqual({ userId, version: 3 });

		executeMutation.mockResolvedValueOnce({ data: null, error: new Error("down") });
		await expect(revokeUserSessions(userId, 3)).resolves.toBe(false);
	});

	it("reports nothing revoked when the token's version was already bumped", async () => {
		executeMutation.mockResolvedValueOnce({
			data: { update_users: { affected_rows: 0 } },
			error: null,
		});
		await expect(revokeUserSessions(userId, 2)).resolves.toBe(false);

		executeMutation.mockResolvedValueOnce({ data: {}, error: null });
		await expect(revokeUserSessions(userId, 2)).resolves.toBe(false);
	});
});

describe("session cookie", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	function responseEvent() {
		const headers: Record<string, string | string[]> = {};
		return {
			headers,
			event: {
				node: {
					req: { headers: {} },
					res: {
						getHeader: (name: string) => headers[name.toLowerCase()],
						setHeader: (name: string, value: string | string[]) => {
							headers[name.toLowerCase()] = value;
						},
					},
				},
			},
		};
	}

	const cookies = (headers: Record<string, string | string[]>) =>
		([] as string[]).concat(headers["set-cookie"] ?? []);

	it("uses a __Host- prefixed, Secure, host-only cookie in production", () => {
		vi.stubEnv("NODE_ENV", "production");
		const { event, headers } = responseEvent();

		setSessionCookie(event, "session-token-value");

		expect(sessionCookieName()).toBe("__Host-links_session");
		const [cookie] = cookies(headers);
		expect(cookie).toMatch(/^__Host-links_session=session-token-value;/);
		expect(cookie).toContain("Path=/");
		expect(cookie).toContain("Secure");
		expect(cookie).toContain("HttpOnly");
		expect(cookie).toContain("SameSite=Lax");
		expect(cookie).not.toMatch(/Domain=/i);
	});

	it("clears the same cookie name it sets", () => {
		vi.stubEnv("NODE_ENV", "production");
		const { event, headers } = responseEvent();

		clearSessionCookie(event);

		const [cookie] = cookies(headers);
		expect(cookie).toMatch(/^__Host-links_session=;/);
		expect(cookie).toContain("Max-Age=0");
	});

	it("keeps the unprefixed name for plain-HTTP development", () => {
		vi.stubEnv("NODE_ENV", "development");
		expect(sessionCookieName()).toBe("links_session");
	});
});
