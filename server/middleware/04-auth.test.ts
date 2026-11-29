import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	checkCredentialLockout,
	getClientIP,
	resolveSessionUserId,
	recordCredentialFailure,
	reserveCredentialAttempt,
	verifyApiKeyFromHeaders,
} = vi.hoisted(() => ({
	checkCredentialLockout: vi.fn(),
	getClientIP: vi.fn(),
	resolveSessionUserId: vi.fn(),
	recordCredentialFailure: vi.fn(),
	reserveCredentialAttempt: vi.fn(),
	verifyApiKeyFromHeaders: vi.fn(),
}));

vi.mock("../utils/auth.js", () => ({
	resolveSessionUserId,
	verifyApiKeyFromHeaders,
}));
vi.mock("../../lib/api-guard", () => ({
	apiGuard: {
		checkCredentialLockout,
		recordCredentialFailure,
		reserveCredentialAttempt,
	},
}));
vi.mock("../../lib/get-ip", () => ({ getClientIP }));
vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	getHeader: (event: { headers?: Record<string, string> }, name: string) =>
		event.headers?.[name],
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));

import authMiddleware from "./04-auth";

const ALLOW = { kind: "allow" } as const;
const LOCKED = {
	kind: "limit",
	limit: 5,
	remaining: 0,
	reset: Date.now() + 900_000,
	windowSeconds: 900,
	policy: "credential",
} as const;

function protectedEvent(
	headers: Record<string, string>,
	path = "/api/links/create",
) {
	return {
		path,
		headers,
		node: { res: { setHeader: vi.fn() } },
	} as {
		path: string;
		headers: Record<string, string>;
		node: { res: { setHeader: ReturnType<typeof vi.fn> } };
		context?: { user?: { id: string } };
	};
}

describe("authentication middleware", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		resolveSessionUserId.mockResolvedValue(null);
		verifyApiKeyFromHeaders.mockResolvedValue(null);
		getClientIP.mockReturnValue("203.0.113.9");
		checkCredentialLockout.mockResolvedValue(ALLOW);
		recordCredentialFailure.mockResolvedValue(ALLOW);
	});

	it("allows public routes without credentials", async () => {
		await expect(
			authMiddleware({ path: "/api/links/public" } as never),
		).resolves.toBeUndefined();
		expect(checkCredentialLockout).not.toHaveBeenCalled();
	});

	it("accepts a valid session on /api/keys/* and sets event.context.user", async () => {
		resolveSessionUserId.mockResolvedValue("user-id");
		const event: { path: string; context?: { user?: { id: string } } } = {
			path: "/api/keys/list",
		};

		await expect(authMiddleware(event as never)).resolves.toBeUndefined();
		expect(event.context?.user).toEqual({ id: "user-id" });
		expect(verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(checkCredentialLockout).not.toHaveBeenCalled();
	});

	it("treats a revoked or unknown session as signed out", async () => {
		// resolveSessionUserId checks the token against session_version and answers null
		resolveSessionUserId.mockResolvedValue(null);
		const event: { path: string; context?: { user?: { id: string } } } = {
			path: "/api/keys/list",
		};

		await expect(authMiddleware(event as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(resolveSessionUserId).toHaveBeenCalledWith(event);
		expect(event.context?.user).toBeUndefined();
	});

	it("accepts hashed sk_ API keys on protected link routes without counting a failure", async () => {
		verifyApiKeyFromHeaders.mockResolvedValueOnce("api-key-user");
		const event = protectedEvent({
			authorization: "Bearer sk_valid_key_123456",
		});

		await expect(authMiddleware(event as never)).resolves.toBeUndefined();
		expect(event.context?.user).toEqual({ id: "api-key-user" });
		expect(checkCredentialLockout).toHaveBeenCalledWith("203.0.113.9");
		expect(recordCredentialFailure).not.toHaveBeenCalled();
	});

	it("rejects protected routes without authentication and without touching the credential limiter", async () => {
		await expect(
			authMiddleware(protectedEvent({}) as never),
		).rejects.toMatchObject({ statusCode: 401 });
		expect(checkCredentialLockout).not.toHaveBeenCalled();
		expect(recordCredentialFailure).not.toHaveBeenCalled();
		expect(reserveCredentialAttempt).not.toHaveBeenCalled();
	});

	it("requires authentication for URL verification", async () => {
		await expect(
			authMiddleware(
				protectedEvent({}, "/api/security/verify?url=https://example.com") as never,
			),
		).rejects.toMatchObject({ statusCode: 401 });

		resolveSessionUserId.mockResolvedValueOnce("user-id");
		const event = protectedEvent({}, "/api/security/verify");
		await expect(authMiddleware(event as never)).resolves.toBeUndefined();
		expect(event.context?.user).toEqual({ id: "user-id" });
	});

	it("protects trailing-slash spellings of protected routes", async () => {
		for (const path of [
			"/api/links/create/",
			"/api/links/update//",
			"/api/keys/create/",
		]) {
			await expect(
				authMiddleware(protectedEvent({}, path) as never),
			).rejects.toMatchObject({ statusCode: 401 });
		}
	});

	it("accepts a valid session on protected link routes without touching the credential limiter", async () => {
		resolveSessionUserId.mockResolvedValue("user-id");
		const event = protectedEvent({});

		await expect(authMiddleware(event as never)).resolves.toBeUndefined();
		expect(event.context?.user).toEqual({ id: "user-id" });
		expect(checkCredentialLockout).not.toHaveBeenCalled();
		expect(reserveCredentialAttempt).not.toHaveBeenCalled();
	});

	it.each([
		"/api/links/create",
		"/api/links/update",
		"/api/links/delete",
		"/api/links/analytics",
	])("ignores an x-master-password header on %s", async (path) => {
		const event = protectedEvent({ "x-master-password": "anything" }, path);

		await expect(authMiddleware(event as never)).rejects.toMatchObject({
			statusCode: 401,
			message: expect.stringContaining("sk_ API key"),
		});
		expect(event.context?.user).toBeUndefined();
		expect(checkCredentialLockout).not.toHaveBeenCalled();
		expect(reserveCredentialAttempt).not.toHaveBeenCalled();
		expect(recordCredentialFailure).not.toHaveBeenCalled();
	});

	it.each(["/api/keys/list", "/api/keys/create", "/api/keys/revoke"])(
		"rejects %s without a session, even with an x-master-password header",
		async (path) => {
			const attempts: Record<string, string>[] = [
				{},
				{ "x-master-password": "anything" },
			];
			for (const headers of attempts) {
				const event = protectedEvent(headers, path);
				await expect(authMiddleware(event as never)).rejects.toMatchObject({
					statusCode: 401,
					message: "Authentication required: sign in to manage API keys",
				});
				expect(event.context?.user).toBeUndefined();
			}
			expect(checkCredentialLockout).not.toHaveBeenCalled();
			expect(reserveCredentialAttempt).not.toHaveBeenCalled();
			expect(recordCredentialFailure).not.toHaveBeenCalled();
		},
	);

	it("counts a wrong sk_ key as a failed credential attempt", async () => {
		await expect(
			authMiddleware(
				protectedEvent({
					authorization: "Bearer sk_wrong_key_123456",
				}) as never,
			),
		).rejects.toMatchObject({ statusCode: 401 });
		expect(verifyApiKeyFromHeaders).toHaveBeenCalledTimes(1);
		expect(recordCredentialFailure).toHaveBeenCalledTimes(1);
		expect(recordCredentialFailure).toHaveBeenCalledWith("203.0.113.9");
	});

	it("decides on the sk_ key alone when an x-master-password header comes with it", async () => {
		verifyApiKeyFromHeaders.mockResolvedValueOnce("api-key-user");
		const valid = protectedEvent({
			authorization: "Bearer sk_valid_key_123456",
			"x-master-password": "anything",
		});
		await expect(authMiddleware(valid as never)).resolves.toBeUndefined();
		expect(valid.context?.user).toEqual({ id: "api-key-user" });
		expect(recordCredentialFailure).not.toHaveBeenCalled();

		const wrong = protectedEvent({
			authorization: "Bearer sk_wrong_key_123456",
			"x-master-password": "anything",
		});
		await expect(authMiddleware(wrong as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(wrong.context?.user).toBeUndefined();
		expect(recordCredentialFailure).toHaveBeenCalledTimes(1);
		expect(reserveCredentialAttempt).not.toHaveBeenCalled();
	});

	it("returns 429 to a locked-out client before verifying any credential", async () => {
		checkCredentialLockout.mockResolvedValue(LOCKED);

		const keyEvent = protectedEvent({
			authorization: "Bearer sk_guess_123456789",
		});
		await expect(authMiddleware(keyEvent as never)).rejects.toMatchObject({
			statusCode: 429,
		});
		expect(keyEvent.node.res.setHeader).toHaveBeenCalledWith(
			"Retry-After",
			expect.any(String),
		);

		expect(verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(recordCredentialFailure).not.toHaveBeenCalled();
	});

	it("returns 429 when a recorded sk_ key failure exceeds the budget", async () => {
		recordCredentialFailure.mockResolvedValueOnce(LOCKED);

		await expect(
			authMiddleware(
				protectedEvent({
					authorization: "Bearer sk_wrong_key_123456",
				}) as never,
			),
		).rejects.toMatchObject({ statusCode: 429 });
	});

	describe("/api/links/me", () => {
		const ME = "/api/links/me";

		it("lets anonymous requests reach the handler without touching the credential limiter", async () => {
			const event = protectedEvent({}, ME);
			await expect(authMiddleware(event as never)).resolves.toBeUndefined();
			expect(event.context?.user).toBeUndefined();
			expect(checkCredentialLockout).not.toHaveBeenCalled();
			expect(verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		});

		it("verifies a presented sk_ key and sets event.context.user", async () => {
			verifyApiKeyFromHeaders.mockResolvedValueOnce("api-key-user");
			const event = protectedEvent(
				{ authorization: "Bearer sk_valid_key_123456" },
				ME,
			);

			await expect(authMiddleware(event as never)).resolves.toBeUndefined();
			expect(event.context?.user).toEqual({ id: "api-key-user" });
			expect(checkCredentialLockout).toHaveBeenCalledWith("203.0.113.9");
			expect(recordCredentialFailure).not.toHaveBeenCalled();
		});

		it("counts a wrong sk_ key and answers 401", async () => {
			await expect(
				authMiddleware(
					protectedEvent(
						{ authorization: "Bearer sk_wrong_key_123456" },
						ME,
					) as never,
				),
			).rejects.toMatchObject({ statusCode: 401 });
			expect(recordCredentialFailure).toHaveBeenCalledWith("203.0.113.9");
		});

		it("returns 429 to a locked-out client before looking the key up", async () => {
			checkCredentialLockout.mockResolvedValueOnce(LOCKED);
			await expect(
				authMiddleware(
					protectedEvent(
						{ authorization: "Bearer sk_guess_123456789" },
						ME,
					) as never,
				),
			).rejects.toMatchObject({ statusCode: 429 });
			expect(verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		});

		it("ignores an x-master-password header", async () => {
			const event = protectedEvent({ "x-master-password": "anything" }, ME);
			await expect(authMiddleware(event as never)).resolves.toBeUndefined();
			expect(event.context?.user).toBeUndefined();
			expect(checkCredentialLockout).not.toHaveBeenCalled();
			expect(reserveCredentialAttempt).not.toHaveBeenCalled();
		});
	});

	it("keeps sk_ keys out of /api/keys/* without a key lookup or failure count", async () => {
		await expect(
			authMiddleware({
				path: "/api/keys/create",
				headers: { authorization: "Bearer sk_valid_key_123456" },
			} as never),
		).rejects.toMatchObject({ statusCode: 401 });
		expect(verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(checkCredentialLockout).not.toHaveBeenCalled();
		expect(reserveCredentialAttempt).not.toHaveBeenCalled();
	});
});
