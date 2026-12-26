import { Cause, Effect, Exit, Layer, Schema } from "effect";
import { HttpClient, type HttpClientResponse } from "effect/http";
import { describe, expect, it, vi } from "vitest";
import {
	FetcherError,
	ValidationError,
	createApiResponseSchema,
	createPaginatedSchema,
	get,
} from "./fetcher";

describe("fetcher utilities", () => {
	it("preserves useful HTTP error context", () => {
		const error = new FetcherError("Not found", "/api/items", 404, {
			error: "missing",
		}, 1);

		expect(error.name).toBe("FetcherError");
		expect(error.toString()).toContain("Status: 404");
		expect(error.url).toBe("/api/items");
		expect(error.responseData).toEqual({ error: "missing" });
	});

	it("preserves response validation context and callbacks", () => {
		const onError = vi.fn();
		const error = new ValidationError(
			"Response validation failed",
			"/api/items",
			"data: expected number",
			{ data: "wrong" },
			2,
		);

		onError(error);
		expect(onError).toHaveBeenCalledWith(error);
		expect(error.getProblemsString()).toContain("expected number");
		expect(error.toString()).toContain("Attempt: 2");
	});

	it("creates schemas for paginated and wrapped API responses", async () => {
		const item = Schema.Struct({ id: Schema.Number });
		const page = createPaginatedSchema(item);
		const response = createApiResponseSchema(item);

		await expect(
			Effect.runPromise(
				Schema.decodeUnknownEffect(page)({
					data: [{ id: 1 }],
					pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
				}),
			),
		).resolves.toEqual({
			data: [{ id: 1 }],
			pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 },
		});
		await expect(
			Effect.runPromise(
				Schema.decodeUnknownEffect(response)({
					success: true,
					data: { id: 1 },
					message: "ok",
				}),
			),
		).resolves.toEqual({ success: true, data: { id: 1 }, message: "ok" });
	});
});

function makeMockClientLayer(
	execute: () => Effect.Effect<HttpClientResponse.HttpClientResponse, unknown>,
) {
	return Layer.succeed(HttpClient.HttpClient, {
		execute,
	} as unknown as HttpClient.HttpClient);
}

function makeFakeResponse(opts: {
	status: number;
	json?: Effect.Effect<unknown, unknown>;
	text?: Effect.Effect<string, unknown>;
}): HttpClientResponse.HttpClientResponse {
	return {
		status: opts.status,
		headers: { "Content-Type": "application/json" },
		json: opts.json ?? Effect.succeed({}),
		text: opts.text ?? Effect.succeed(""),
	} as unknown as HttpClientResponse.HttpClientResponse;
}

describe("fetcher lifecycle (TLA-ts verified)", () => {
	it("invokes onError exactly once on non-retryable 4xx without retrying", async () => {
		const onError = vi.fn();
		let calls = 0;
		const layer = makeMockClientLayer(() => {
			calls += 1;
			return Effect.succeed(
				makeFakeResponse({
					status: 404,
					text: Effect.succeed(JSON.stringify({ message: "Not found" })),
				}),
			);
		});

		const exit = await Effect.runPromiseExit(
			Effect.provide(
				get("https://example.test/missing", { retries: 2, retryDelay: 5, onError }),
				layer,
			),
		);

		expect(Exit.isFailure(exit)).toBe(true);
		expect(calls).toBe(1);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(Cause.squash(exit.cause)).toBeInstanceOf(FetcherError);
	});

	it("invokes onError exactly once on ValidationError without retrying", async () => {
		const onError = vi.fn();
		let calls = 0;
		const layer = makeMockClientLayer(() => {
			calls += 1;
			return Effect.succeed(
				makeFakeResponse({
					status: 200,
					json: Effect.succeed({ id: "not-a-number" }),
				}),
			);
		});

		const exit = await Effect.runPromiseExit(
			Effect.provide(
				get("https://example.test/invalid", {
					retries: 2,
					retryDelay: 5,
					schema: Schema.Struct({ id: Schema.Number }),
					onError,
				}),
				layer,
			),
		);

		expect(Exit.isFailure(exit)).toBe(true);
		expect(calls).toBe(1);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(Cause.squash(exit.cause)).toBeInstanceOf(ValidationError);
	});

	it("does not invoke onError when a transient 5xx succeeds on retry", async () => {
		const onError = vi.fn();
		let calls = 0;
		const layer = makeMockClientLayer(() => {
			calls += 1;
			if (calls === 1) {
				return Effect.succeed(
					makeFakeResponse({
						status: 503,
						text: Effect.succeed("upstream busy"),
					}),
				);
			}
			return Effect.succeed(
				makeFakeResponse({
					status: 200,
					json: Effect.succeed({ ok: true }),
				}),
			);
		});

		const data = await Effect.runPromise(
			Effect.provide(
				get<{ ok: boolean }>("https://example.test/flaky", {
					retries: 1,
					retryDelay: 5,
					onError,
				}),
				layer,
			),
		);

		expect(data).toEqual({ ok: true });
		expect(calls).toBe(2);
		expect(onError).toHaveBeenCalledTimes(0);
	});

	it("invokes onError exactly once when all retries exhaust on 5xx", async () => {
		const onError = vi.fn();
		let calls = 0;
		const layer = makeMockClientLayer(() => {
			calls += 1;
			return Effect.succeed(
				makeFakeResponse({
					status: 500,
					text: Effect.succeed("boom"),
				}),
			);
		});

		const exit = await Effect.runPromiseExit(
			Effect.provide(
				get("https://example.test/down", { retries: 1, retryDelay: 5, onError }),
				layer,
			),
		);

		expect(Exit.isFailure(exit)).toBe(true);
		expect(calls).toBe(2);
		expect(onError).toHaveBeenCalledTimes(1);
	});

	it("times out a stalled response body read instead of hanging forever", async () => {
		const onError = vi.fn();
		const layer = makeMockClientLayer(() =>
			Effect.succeed(
				makeFakeResponse({
					status: 200,
					json: Effect.never,
				}),
			),
		);

		const exit = await Effect.runPromiseExit(
			Effect.provide(
				get("https://example.test/stalled-body", {
					retries: 0,
					timeout: 40,
					onError,
				}),
				layer,
			),
		);

		expect(Exit.isFailure(exit)).toBe(true);
		const err = Cause.squash(exit.cause);
		expect(err).toBeInstanceOf(FetcherError);
		expect((err as FetcherError).message).toBe("Request timed out");
		expect(onError).toHaveBeenCalledTimes(1);
	});
});
