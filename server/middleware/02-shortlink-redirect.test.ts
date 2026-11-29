import { beforeEach, describe, expect, it, vi } from "vitest";

const { check, handleShortLinkRedirect } = vi.hoisted(() => ({
	check: vi.fn(),
	handleShortLinkRedirect: vi.fn(),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
}));
vi.mock("../../lib/api-guard", () => ({ apiGuard: { check } }));
vi.mock("../../lib/get-ip", () => ({ getClientIP: () => "198.51.100.10" }));
vi.mock("../utils/redirect", () => ({ handleShortLinkRedirect }));

import redirectMiddleware, {
	extractShortCodeFromPath,
} from "./02-shortlink-redirect";

describe("single-hop shortlink redirect middleware", () => {
	beforeEach(() => {
		check.mockReset();
		handleShortLinkRedirect.mockReset();
	});

	it("skips reserved app pages, multi-segment paths, and static assets", () => {
		expect(extractShortCodeFromPath("/")).toBeNull();
		expect(extractShortCodeFromPath("/dashboard")).toBeNull();
		expect(extractShortCodeFromPath("/create")).toBeNull();
		expect(extractShortCodeFromPath("/keys")).toBeNull();
		expect(extractShortCodeFromPath("/auth")).toBeNull();
		expect(extractShortCodeFromPath("/api/abc123")).toBeNull();
		expect(extractShortCodeFromPath("/_nuxt/chunk.js")).toBeNull();
		expect(extractShortCodeFromPath("/favicon.ico")).toBeNull();
		expect(extractShortCodeFromPath("/manifest.json")).toBeNull();
		expect(extractShortCodeFromPath("/aB92xK7")).toBe("aB92xK7");
		expect(extractShortCodeFromPath("/my-custom_alias")).toBe("my-custom_alias");
	});

	it("never treats framework-internal or underscore-prefixed paths as short codes", () => {
		for (const path of [
			"/__nuxt_error",
			"/__nuxt_island",
			"/__nuxt",
			"/_nuxt",
			"/_payload",
			"/_fonts",
			"/_ipx",
			"/_vercel",
			"/_nitro",
			"/_",
			"/_unknown_internal",
			"/.well-known",
		]) {
			expect(extractShortCodeFromPath(path), path).toBeNull();
		}
		// Reserved names are matched case-insensitively
		expect(extractShortCodeFromPath("/API")).toBeNull();
		expect(extractShortCodeFromPath("/Dashboard")).toBeNull();
	});

	it("lets Nuxt's internal error render request through without a lookup or rate-limit charge", async () => {
		const event = {
			path: "/__nuxt_error?url=%2Fmissing&statusCode=404&statusMessage=Not+Found",
			node: { req: { method: "GET" }, res: { setHeader: vi.fn() } },
		};

		await expect(redirectMiddleware(event as never)).resolves.toBeUndefined();
		expect(check).not.toHaveBeenCalled();
		expect(handleShortLinkRedirect).not.toHaveBeenCalled();
	});

	it("passes non-redirect routes through to Nuxt SSR", async () => {
		const res = await redirectMiddleware({
			path: "/dashboard",
			node: { req: { method: "GET" } },
		} as never);
		expect(res).toBeUndefined();
		expect(handleShortLinkRedirect).not.toHaveBeenCalled();
	});

	it("enforces apiGuard and dispatches single-hop redirect for short codes", async () => {
		check.mockResolvedValueOnce({ kind: "allow" });
		handleShortLinkRedirect.mockResolvedValueOnce("302-sent");

		const event = {
			path: "/aB92xK7?utm_source=test",
			node: { req: { method: "GET" }, res: { setHeader: vi.fn() } },
		};
		const res = await redirectMiddleware(event as never);
		expect(res).toBe("302-sent");
		expect(check).toHaveBeenCalledWith({
			method: "GET",
			pathname: "/api/aB92xK7",
			clientIp: "198.51.100.10",
		});
		expect(handleShortLinkRedirect).toHaveBeenCalledWith(event, "aB92xK7");
	});

	it("answers 429 with Retry-After when the redirect bucket is spent", async () => {
		check.mockResolvedValueOnce({
			kind: "limit",
			limit: 100,
			remaining: 0,
			reset: Date.now() + 30_000,
			windowSeconds: 60,
			policy: "redirect",
		});
		const event = {
			path: "/aB92xK7",
			node: { req: { method: "GET" }, res: { setHeader: vi.fn() } },
		};

		await expect(redirectMiddleware(event as never)).rejects.toMatchObject({
			statusCode: 429,
			data: { limit: 100, remaining: 0 },
		});
		expect(event.node.res.setHeader).toHaveBeenCalledWith(
			"Retry-After",
			expect.any(String),
		);
		expect(handleShortLinkRedirect).not.toHaveBeenCalled();
	});
});
