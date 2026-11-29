import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
	executeQuery,
	getGuardRedis,
	getHeader,
	setResponseHeader,
	setResponseStatus,
} = vi.hoisted(() => ({
	executeQuery: vi.fn(),
	getGuardRedis: vi.fn(),
	getHeader: vi.fn(),
	setResponseHeader: vi.fn(),
	setResponseStatus: vi.fn(),
}));

vi.mock("h3", () => ({
	defineEventHandler: (handler: unknown) => handler,
	getHeader,
	setResponseHeader,
	setResponseStatus,
}));
vi.mock("../utils/graphql", () => ({ executeQuery }));
vi.mock("../../lib/redis-guard", () => ({ getGuardRedis }));

import healthHandler, {
	HEALTH_METRICS_TOKEN_MIN_LENGTH,
	HEALTH_PROBE_TTL_MS,
	resetHealthProbes,
} from "./health.get";

// Built at runtime so no token-shaped literal is committed
const metricsToken = randomBytes(24).toString("hex");

function healthyBackends(): void {
	getGuardRedis.mockReturnValueOnce({ ping: vi.fn().mockResolvedValue("PONG") });
	executeQuery.mockResolvedValueOnce({ data: { short_links: [] }, error: null });
}

describe("GET /api/health", () => {
	beforeEach(() => {
		resetHealthProbes();
		executeQuery.mockReset();
		getGuardRedis.mockReset();
		getHeader.mockReset();
		setResponseHeader.mockReset();
		setResponseStatus.mockReset();
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("returns only the overall status to anonymous callers", async () => {
		healthyBackends();
		vi.stubEnv("HEALTH_METRICS_TOKEN", metricsToken);

		const body = await healthHandler({} as never);
		expect(setResponseStatus).toHaveBeenCalledWith({}, 200);
		expect(setResponseHeader).toHaveBeenCalledWith({}, "Cache-Control", "no-store");
		expect(Object.keys(body).sort()).toEqual(["status", "timestamp"]);
		expect(body.status).toBe("healthy");
	});

	it("returns 503 degraded when Hasura is unreachable, still without internals", async () => {
		getGuardRedis.mockReturnValueOnce(null);
		executeQuery.mockResolvedValueOnce({
			data: null,
			error: new Error("timeout"),
		});

		const body = await healthHandler({} as never);
		expect(setResponseStatus).toHaveBeenCalledWith({}, 503);
		expect(body).toEqual({ status: "degraded", timestamp: expect.any(String) });
	});

	it("returns dependency latencies and metrics with the configured bearer token", async () => {
		healthyBackends();
		vi.stubEnv("HEALTH_METRICS_TOKEN", metricsToken);
		getHeader.mockReturnValue(`Bearer ${metricsToken}`);

		const body = await healthHandler({} as never);
		expect(getHeader).toHaveBeenCalledWith({}, "authorization");
		expect(body.status).toBe("healthy");
		expect(body).toMatchObject({
			dependencies: { hasura: { status: "ok" }, redis: { status: "ok" } },
		});
		expect((body as { metrics?: { redirects?: unknown } }).metrics?.redirects).toBeDefined();
	});

	it("hides metrics for a wrong token, a missing token, or a short configured token", async () => {
		const cases: Array<{ configured: string | undefined; header?: string }> = [
			{ configured: metricsToken, header: `Bearer ${metricsToken}x` },
			{ configured: metricsToken, header: metricsToken },
			{ configured: metricsToken },
			{ configured: undefined, header: "Bearer " },
			{
				configured: "a".repeat(HEALTH_METRICS_TOKEN_MIN_LENGTH - 1),
				header: `Bearer ${"a".repeat(HEALTH_METRICS_TOKEN_MIN_LENGTH - 1)}`,
			},
		];
		for (const { configured, header } of cases) {
			resetHealthProbes();
			healthyBackends();
			vi.stubEnv("HEALTH_METRICS_TOKEN", configured);
			getHeader.mockReturnValue(header);

			const body = await healthHandler({} as never);
			expect(Object.keys(body).sort()).toEqual(["status", "timestamp"]);
		}
	});

	it("probes the dependencies at most once per window, sharing one probe between callers", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			getGuardRedis.mockReturnValue({ ping: vi.fn().mockResolvedValue("PONG") });
			executeQuery.mockResolvedValue({ data: { short_links: [] }, error: null });

			const together = await Promise.all([
				healthHandler({} as never),
				healthHandler({} as never),
			]);
			await healthHandler({} as never);
			expect(executeQuery).toHaveBeenCalledTimes(1);
			expect(together.map((body) => body.status)).toEqual(["healthy", "healthy"]);

			executeQuery.mockResolvedValue({ data: null, error: new Error("down") });
			vi.advanceTimersByTime(HEALTH_PROBE_TTL_MS - 1);
			await expect(healthHandler({} as never)).resolves.toMatchObject({
				status: "healthy",
			});

			vi.advanceTimersByTime(2);
			await expect(healthHandler({} as never)).resolves.toMatchObject({
				status: "degraded",
			});
			expect(executeQuery).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});
