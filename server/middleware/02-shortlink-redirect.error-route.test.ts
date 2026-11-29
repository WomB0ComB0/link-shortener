/**
 * Regression: Nuxt renders every HTML error page by fetching `/__nuxt_error`
 * in-process through the full h3 app, middleware included, and copies that
 * response's status and headers onto the outer error response. The short-link
 * middleware must never answer that request, even when a stored row uses the
 * code, or every error page would become a redirect to that row's destination.
 *
 * Runs the real h3 app with the real middleware and redirect handler; only the
 * guard, analytics, and cache backends are stubbed.
 */
import { createApp, toWebHandler } from "h3";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { check, resolve } = vi.hoisted(() => ({
	check: vi.fn(),
	resolve: vi.fn(),
}));

vi.mock("../../lib/api-guard", () => ({ apiGuard: { check } }));
vi.mock("../analytics/click-buffer", () => ({ enqueueClick: vi.fn() }));
vi.mock("../cache/redirect-cache", () => ({ redirectCache: { resolve } }));

import shortlinkRedirect from "./02-shortlink-redirect";

const DESTINATION = "https://destination.example/landing";
const ERROR_PAGE = "<html>app error page</html>";

function activeRow(code: string) {
	return {
		status: "ok",
		tier: "l1-hit",
		entry: {
			kind: "found",
			id: "6f1c2b9a-8e4d-4f30-92ab-45cd00000001",
			shortUrl: code,
			customAlias: code,
			originalUrl: DESTINATION,
			isActive: true,
			expiresAt: null,
		},
	};
}

function buildApp() {
	const app = createApp();
	app.use(shortlinkRedirect);
	// Stand-in for Nuxt's /__nuxt_error renderer, registered after middleware as Nitro does
	app.use("/__nuxt_error", () => ERROR_PAGE);
	return toWebHandler(app);
}

/** Same shape as the in-process fetch in @nuxt/nitro-server's error handler. */
function nuxtErrorRender(statusCode: number) {
	return new Request(
		`http://localhost/__nuxt_error?url=%2Fmissing&statusCode=${statusCode}&statusMessage=Not+Found`,
		{ headers: { accept: "text/html" }, redirect: "manual" },
	);
}

describe("Nuxt error route vs. short-link redirects", () => {
	beforeEach(() => {
		check.mockReset();
		resolve.mockReset();
		check.mockResolvedValue({ kind: "allow" });
		// Every code resolves, as if a row for "__nuxt_error" already existed
		resolve.mockImplementation(async (code: string) => activeRow(code));
	});

	it.each([403, 404, 410, 503])(
		"renders the %i error page instead of redirecting to a stored row's destination",
		async (statusCode) => {
			const res = await buildApp()(nuxtErrorRender(statusCode));

			expect(res.status).toBe(200);
			expect(res.headers.get("location")).toBeNull();
			await expect(res.text()).resolves.toBe(ERROR_PAGE);
			// No lookup and no redirect-bucket token spent on the internal request
			expect(resolve).not.toHaveBeenCalled();
			expect(check).not.toHaveBeenCalled();
		},
	);

	it("still redirects ordinary short codes through the same app", async () => {
		const res = await buildApp()(
			new Request("http://localhost/aB92xK7", { redirect: "manual" }),
		);

		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe(DESTINATION);
		expect(resolve).toHaveBeenCalledWith("aB92xK7");
	});
});
