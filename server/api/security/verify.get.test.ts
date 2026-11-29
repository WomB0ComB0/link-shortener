import { beforeEach, describe, expect, it, vi } from "vitest";

const { chargeAccountBudget, getQuery, verifyLink } = vi.hoisted(() => ({
	chargeAccountBudget: vi.fn(),
	getQuery: vi.fn(),
	verifyLink: vi.fn(),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	getQuery,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));
vi.mock("../../../server/security/verification-pipeline", () => ({
	verifyLink,
}));
vi.mock("../../../lib/api-guard", () => ({ apiGuard: { chargeAccountBudget } }));

import verifyHandler from "./verify.get";

/** A request the auth middleware accepted for `userId`. */
const signedIn = (userId = "user-7") =>
	({ context: { user: { id: userId } } }) as never;

describe("security verification endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		chargeAccountBudget.mockResolvedValue({ kind: "allow" });
	});

	it("refuses callers the auth middleware did not authenticate", async () => {
		getQuery.mockReturnValue({ url: "https://example.com" });

		await expect(verifyHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(chargeAccountBudget).not.toHaveBeenCalled();
		expect(verifyLink).not.toHaveBeenCalled();
	});

	it("charges the account's verify budget and refuses once it is spent", async () => {
		getQuery.mockReturnValue({ url: "https://example.com/a?x=1" });
		chargeAccountBudget.mockResolvedValueOnce({
			kind: "limit",
			limit: 20,
			remaining: 0,
			reset: Date.now() + 3_600_000,
			windowSeconds: 3600,
			policy: "verifyAccount",
		});

		await expect(verifyHandler(signedIn())).rejects.toMatchObject({
			statusCode: 429,
		});
		expect(chargeAccountBudget).toHaveBeenCalledWith(
			"verifyAccount",
			"user:user-7",
		);
		expect(verifyLink).not.toHaveBeenCalled();
	});

	it("requires a URL query parameter", async () => {
		getQuery.mockReturnValue({});

		await expect(verifyHandler(signedIn())).rejects.toMatchObject({
			statusCode: 400,
		});
	});

	it("rejects malformed and non-HTTP(S) URLs before invoking verification", async () => {
		getQuery.mockReturnValue({ url: "not a URL" });

		await expect(verifyHandler(signedIn())).rejects.toMatchObject({
			statusCode: 400,
		});

		getQuery.mockReturnValue({ url: "javascript:alert(1)" });

		await expect(verifyHandler(signedIn())).rejects.toMatchObject({
			statusCode: 400,
		});
		expect(verifyLink).not.toHaveBeenCalled();
		// Malformed input never spends the account's budget
		expect(chargeAccountBudget).not.toHaveBeenCalled();
	});

	it("returns verification results and maps failures", async () => {
		getQuery.mockReturnValue({ url: "https://example.com" });
		verifyLink.mockResolvedValueOnce({ isVerified: true });

		await expect(verifyHandler(signedIn())).resolves.toEqual({
			success: true,
			verification: { isVerified: true },
		});

		verifyLink.mockRejectedValueOnce(new Error("checker failed"));
		await expect(verifyHandler(signedIn())).rejects.toMatchObject({
			statusCode: 500,
			message: "checker failed",
		});
	});
});
