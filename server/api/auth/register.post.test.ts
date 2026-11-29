import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMutation, hashPassword, readBody, setResponseStatus } =
	vi.hoisted(() => ({
		executeMutation: vi.fn(),
		hashPassword: vi.fn(),
		readBody: vi.fn(),
		setResponseStatus: vi.fn(),
	}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	readBody,
	setResponseStatus,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));
vi.mock("../../utils/graphql", () => ({ executeMutation }));
vi.mock("../../utils/auth", () => ({ hashPassword }));

import registerHandler, { REGISTRATION_ACCEPTED } from "./register.post";

const NEW_USER = {
	data: {
		insert_users_one: { id: "550e8400-e29b-41d4-a716-446655440000" },
	},
	error: null,
};

const DUPLICATE_EMAIL = {
	data: null,
	error: new Error(
		'Uniqueness violation. duplicate key value violates unique constraint "users_email_key"',
	),
};

function registration(email = "USER@example.com") {
	readBody.mockResolvedValueOnce({
		email,
		password: "StrongPassword1",
		displayName: "User",
	});
}

describe("register endpoint", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		hashPassword.mockReturnValue("hashed-password");
	});

	it("rejects invalid registration data", async () => {
		readBody.mockResolvedValueOnce({
			email: "invalid",
			password: "weak",
			displayName: "",
		});

		await expect(registerHandler({} as never)).rejects.toMatchObject({
			statusCode: 400,
		});
		expect(executeMutation).not.toHaveBeenCalled();
	});

	it("creates a new user and answers 202 without signing anyone in", async () => {
		registration();
		executeMutation.mockResolvedValueOnce(NEW_USER);

		const result = await registerHandler({} as never);

		expect(result).toEqual(REGISTRATION_ACCEPTED);
		expect(result).not.toHaveProperty("token");
		expect(setResponseStatus).toHaveBeenCalledWith({}, 202);
		expect(executeMutation).toHaveBeenCalledWith(expect.any(String), {
			email: "user@example.com",
			displayName: "User",
			passwordHash: "hashed-password",
		});
	});

	it("answers an already-registered email exactly like a new one", async () => {
		registration();
		executeMutation.mockResolvedValueOnce(NEW_USER);
		const fresh = await registerHandler({} as never);

		registration();
		executeMutation.mockResolvedValueOnce(DUPLICATE_EMAIL);
		const existing = await registerHandler({} as never);

		expect(existing).toEqual(fresh);
		expect(setResponseStatus.mock.calls).toEqual([
			[{}, 202],
			[{}, 202],
		]);
		// The password is hashed on both paths so timing does not differ
		expect(hashPassword).toHaveBeenCalledTimes(2);
	});

	it("answers 500 on other database errors", async () => {
		registration();
		executeMutation.mockResolvedValueOnce({
			data: null,
			error: new Error("connection refused"),
		});

		await expect(registerHandler({} as never)).rejects.toMatchObject({
			statusCode: 500,
		});
		expect(setResponseStatus).not.toHaveBeenCalled();
	});
});
