import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	getQuery,
	loadUserLinkCatalog,
	readLinkHealth,
	refreshLinkHealth,
	resolveSessionUserId,
	setResponseHeader,
} = vi.hoisted(() => ({
	getQuery: vi.fn(),
	loadUserLinkCatalog: vi.fn(),
	readLinkHealth: vi.fn(),
	refreshLinkHealth: vi.fn(),
	resolveSessionUserId: vi.fn(),
	setResponseHeader: vi.fn(),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	createError: (input: Record<string, unknown>) =>
		Object.assign(new Error(String(input.message)), input),
	getQuery,
	setResponseHeader,
}));
vi.mock("../../link-health/runtime", () => ({
	readLinkHealth,
	refreshLinkHealth,
}));
vi.mock("../../link-health/catalog", () => ({ loadUserLinkCatalog }));
vi.mock("../../utils/auth", () => ({ resolveSessionUserId }));

import healthHandler from "./health.get";

describe("GET /api/links/health endpoint", () => {
	beforeEach(() => {
		getQuery.mockReset();
		setResponseHeader.mockReset();
		readLinkHealth.mockReset();
		refreshLinkHealth.mockReset();
		resolveSessionUserId.mockReset();
		loadUserLinkCatalog.mockReset();
	});

	it("refuses scope=all without a signed-in session", async () => {
		getQuery.mockReturnValue({ scope: "all" });
		resolveSessionUserId.mockResolvedValueOnce(null);

		await expect(healthHandler({} as never)).rejects.toMatchObject({
			statusCode: 401,
		});
		expect(readLinkHealth).not.toHaveBeenCalled();
		expect(refreshLinkHealth).not.toHaveBeenCalled();
		expect(setResponseHeader).not.toHaveBeenCalled();
	});

	it("returns only the caller's own links for scope=all, never cached publicly", async () => {
		getQuery.mockReturnValue({ scope: "all" });
		resolveSessionUserId.mockResolvedValueOnce("owner-1");
		loadUserLinkCatalog.mockResolvedValueOnce(["https://example.com/private?k=1"]);
		readLinkHealth.mockResolvedValueOnce({ links: {} });
		refreshLinkHealth.mockResolvedValueOnce(0);

		await healthHandler({ waitUntil: vi.fn() } as never);

		expect(loadUserLinkCatalog).toHaveBeenCalledWith("owner-1");
		expect(readLinkHealth).toHaveBeenCalledWith("all", [
			"https://example.com/private?k=1",
		]);
		expect(setResponseHeader).toHaveBeenCalledWith(
			expect.anything(),
			"Cache-Control",
			"private, no-store",
		);
	});

	it("serves the public scope to anonymous callers without a session lookup", async () => {
		getQuery.mockReturnValue({ scope: "public" });
		readLinkHealth.mockResolvedValueOnce({ links: {} });
		refreshLinkHealth.mockResolvedValueOnce(0);

		await healthHandler({ waitUntil: vi.fn() } as never);

		expect(readLinkHealth).toHaveBeenCalledWith("public");
		expect(resolveSessionUserId).not.toHaveBeenCalled();
	});

	it("returns cached link health, sets SWR cache headers, and schedules background refresh", async () => {
		getQuery.mockReturnValue({});
		readLinkHealth.mockResolvedValueOnce({
			links: {
				"https://mikeodnis.dev/projects": {
					status: "reachable",
					checkedAt: "2026-11-22T12:00:00.000Z",
				},
			},
		});
		refreshLinkHealth.mockResolvedValueOnce(1);
		const waitUntil = vi.fn();

		const result = await healthHandler({ waitUntil } as never);

		expect(result.links["https://mikeodnis.dev/projects"]?.status).toBe(
			"reachable",
		);
		expect(setResponseHeader).toHaveBeenCalledWith(
			expect.anything(),
			"Cache-Control",
			"public, max-age=0, s-maxage=30, stale-while-revalidate=30",
		);
		expect(waitUntil).toHaveBeenCalledTimes(1);
	});

	it("prefers Vercel request-context waitUntil over Nitro's event.waitUntil", async () => {
		getQuery.mockReturnValue({});
		readLinkHealth.mockResolvedValueOnce({ links: {} });
		refreshLinkHealth.mockResolvedValueOnce(1);

		const vercelWaitUntil = vi.fn();
		const nitroWaitUntil = vi.fn();
		const sym = Symbol.for("@vercel/request-context");
		const prev = (globalThis as Record<PropertyKey, unknown>)[sym];
		(globalThis as Record<PropertyKey, unknown>)[sym] = {
			get: () => ({ waitUntil: vercelWaitUntil }),
		};

		try {
			await healthHandler({ waitUntil: nitroWaitUntil } as never);
			expect(vercelWaitUntil).toHaveBeenCalledTimes(1);
			expect(nitroWaitUntil).not.toHaveBeenCalled();
		} finally {
			if (prev === undefined) {
				delete (globalThis as Record<PropertyKey, unknown>)[sym];
			} else {
				(globalThis as Record<PropertyKey, unknown>)[sym] = prev;
			}
		}
	});
});
