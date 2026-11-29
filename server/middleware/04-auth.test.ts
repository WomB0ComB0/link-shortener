import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	checkCredentialLockout,
	getClientIP,
	getUserIdFromHeaders,
	recordCredentialFailure,
	release,
	reserveCredentialAttempt,
	verifyApiKeyFromHeaders,
	verifyMasterPassword,
} = vi.hoisted(() => ({
	checkCredentialLockout: vi.fn(),
	getClientIP: vi.fn(),
	getUserIdFromHeaders: vi.fn(),
	recordCredentialFailure: vi.fn(),
	release: vi.fn(),
	reserveCredentialAttempt: vi.fn(),
	verifyApiKeyFromHeaders: vi.fn(),
	verifyMasterPassword: vi.fn(),
}));

vi.mock("../utils/auth.js", () => ({
	getUserIdFromHeaders,
	verifyApiKeyFromHeaders,
}));
vi.mock("../utils/helpers.js", () => ({ verifyMasterPassword }));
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
		getUserIdFromHeaders.mockReturnValue(null);
		verifyApiKeyFromHeaders.mockResolvedValue(null);
		getClientIP.mockReturnValue("203.0.113.9");
		checkCredentialLockout.mockResolvedValue(ALLOW);
		recordCredentialFailure.mockResolvedValue(ALLOW);
		release.mockResolvedValue(undefined);
		reserveCredentialAttempt.mockResolvedValue({ verdict: ALLOW, release });
	});

	it("allows public routes without credentials", async () => {
		await expect(
			authMiddleware({ path: "/api/links/public" } as never),
		).resolves.toBeUndefined();
		expect(checkCredentialLockout).not.toHaveBeenCalled();
	});

	it("accepts a valid session on /api/keys/* and sets event.context.user", async () => {
		getUserIdFromHeaders.mockReturnValue("user-id");
		const event: { path: string; context?: { user?: { id: string } } } = {
			path: "/api/keys/list",
		};

		await expect(authMiddleware(event as never)).resolves.toBeUndefined();
		expect(event.context?.user).toEqual({ id: "user-id" });
		expect(verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(checkCredentialLockout).not.toHaveBeenCalled();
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

	it("reserves an attempt before checking the master password and returns it only on success", async () => {
		verifyMasterPassword.mockImplementationOnce(() => {
			expect(reserveCredentialAttempt).toHaveBeenCalledWith("203.0.113.9");
			return true;
		});
		await expect(
			authMiddleware({
				path: "/api/keys/create",
				headers: { "x-master-password": "correct" },
			} as never),
		).resolves.toBeUndefined();
		expect(release).toHaveBeenCalledTimes(1);

		verifyMasterPassword.mockReturnValueOnce(false);
		await expect(
			authMiddleware({
				path: "/api/keys/create",
				headers: { "x-master-password": "wrong" },
			} as never),
		).rejects.toMatchObject({ statusCode: 403 });
		// The reservation itself is the failure record: kept, never released or double-counted
		expect(reserveCredentialAttempt).toHaveBeenCalledTimes(2);
		expect(release).toHaveBeenCalledTimes(1);
		expect(recordCredentialFailure).not.toHaveBeenCalled();
	});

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

	it("counts a wrong master password on protected link routes through its reservation", async () => {
		verifyMasterPassword.mockReturnValueOnce(false);
		await expect(
			authMiddleware(protectedEvent({ "x-master-password": "wrong" }) as never),
		).rejects.toMatchObject({ statusCode: 403 });
		expect(reserveCredentialAttempt).toHaveBeenCalledTimes(1);
		expect(release).not.toHaveBeenCalled();
		expect(recordCredentialFailure).not.toHaveBeenCalled();
	});

	it("releases the reservation when a valid sk_ key accompanies a master password", async () => {
		verifyApiKeyFromHeaders.mockResolvedValueOnce("api-key-user");
		const event = protectedEvent({
			authorization: "Bearer sk_valid_key_123456",
			"x-master-password": "anything",
		});

		await expect(authMiddleware(event as never)).resolves.toBeUndefined();
		expect(event.context?.user).toEqual({ id: "api-key-user" });
		expect(release).toHaveBeenCalledTimes(1);
		expect(verifyMasterPassword).not.toHaveBeenCalled();
	});

	it("returns 429 to a locked-out client before verifying any credential", async () => {
		checkCredentialLockout.mockResolvedValue(LOCKED);
		reserveCredentialAttempt.mockResolvedValue({ verdict: LOCKED, release });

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

		await expect(
			authMiddleware(protectedEvent({ "x-master-password": "guess" }) as never),
		).rejects.toMatchObject({ statusCode: 429 });
		await expect(
			authMiddleware({
				path: "/api/keys/revoke",
				headers: { "x-master-password": "guess" },
				node: { res: { setHeader: vi.fn() } },
			} as never),
		).rejects.toMatchObject({ statusCode: 429 });

		expect(verifyApiKeyFromHeaders).not.toHaveBeenCalled();
		expect(verifyMasterPassword).not.toHaveBeenCalled();
		expect(recordCredentialFailure).not.toHaveBeenCalled();
		expect(release).not.toHaveBeenCalled();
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

		it("does not accept or check the master password", async () => {
			const event = protectedEvent({ "x-master-password": "anything" }, ME);
			await expect(authMiddleware(event as never)).resolves.toBeUndefined();
			expect(event.context?.user).toBeUndefined();
			expect(verifyMasterPassword).not.toHaveBeenCalled();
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
