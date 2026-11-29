/**
 * Copyright 2026 Mike Odnis
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Operational readiness & lightweight observability snapshot (`GET /api/health`).
 *
 * Exempt from API rate-limiting in `lib/api-guard.ts`, so the Hasura and Redis probes
 * run at most once per `HEALTH_PROBE_TTL_MS` on each instance and every caller in
 * between gets that round's answer. Anyone gets the overall
 * status (`200 healthy` / `503 degraded`) for uptime checks. Dependency latencies,
 * cache, analytics buffer and rate-limiter metrics are returned only to callers
 * that send `Authorization: Bearer <HEALTH_METRICS_TOKEN>`, because they show
 * when Redis is degraded and the weaker local fallback limits apply.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import {
	defineEventHandler,
	getHeader,
	type H3Event,
	setResponseHeader,
	setResponseStatus,
} from "h3";
import { HEALTH_CHECK_QUERY } from "../../lib/graphql/operations";
import { getGuardRedis } from "../../lib/redis-guard";
import { clickBuffer } from "../analytics/click-buffer";
import { redirectCache } from "../cache/redirect-cache";
import { metrics } from "../observability/metrics";
import { executeQuery } from "../utils/graphql";

/** Shorter tokens are treated as unset, so a weak value never unlocks the metrics. */
export const HEALTH_METRICS_TOKEN_MIN_LENGTH = 32;

const sha256 = (value: string): Buffer =>
	createHash("sha256").update(value).digest();

/** True when the request carries the configured metrics token (constant-time compare). */
function canReadMetrics(event: H3Event): boolean {
	const expected = process.env.HEALTH_METRICS_TOKEN?.trim();
	if (!expected || expected.length < HEALTH_METRICS_TOKEN_MIN_LENGTH) {
		return false;
	}
	const header = getHeader(event, "authorization");
	if (!header?.startsWith("Bearer ")) return false;
	const provided = header.slice("Bearer ".length).trim();
	if (!provided) return false;
	return timingSafeEqual(sha256(provided), sha256(expected));
}

interface DependencyCheck {
	readonly status: "ok" | "degraded" | "unconfigured";
	readonly latencyMs?: number;
}

async function probeRedis(): Promise<DependencyCheck> {
	const redis = getGuardRedis();
	if (!redis) return { status: "unconfigured" };
	const startedAt = performance.now();
	try {
		await redis.ping();
		return {
			status: "ok",
			latencyMs: Number((performance.now() - startedAt).toFixed(2)),
		};
	} catch {
		return {
			status: "degraded",
			latencyMs: Number((performance.now() - startedAt).toFixed(2)),
		};
	}
}

async function probeHasura(): Promise<DependencyCheck> {
	const startedAt = performance.now();
	const { error } = await executeQuery(HEALTH_CHECK_QUERY);
	const latencyMs = Number((performance.now() - startedAt).toFixed(2));
	return error
		? { status: "degraded", latencyMs }
		: { status: "ok", latencyMs };
}

/** How long one round of dependency probes answers every caller. */
export const HEALTH_PROBE_TTL_MS = 15_000;

interface ProbeRound {
	readonly redis: DependencyCheck;
	readonly hasura: DependencyCheck;
	readonly checkedAt: number;
}

let lastRound: ProbeRound | null = null;
let pendingRound: Promise<ProbeRound> | null = null;

/** The latest probe round, probing again (once, for all callers) when it is stale. */
function probeDependencies(): Promise<ProbeRound> {
	if (lastRound && Date.now() - lastRound.checkedAt < HEALTH_PROBE_TTL_MS) {
		return Promise.resolve(lastRound);
	}
	pendingRound ??= Promise.all([probeRedis(), probeHasura()])
		.then(([redis, hasura]) => {
			lastRound = { redis, hasura, checkedAt: Date.now() };
			return lastRound;
		})
		.finally(() => {
			pendingRound = null;
		});
	return pendingRound;
}

/** Forget the cached probe round (tests). */
export function resetHealthProbes(): void {
	lastRound = null;
	pendingRound = null;
}

export default defineEventHandler(async (event) => {
	const { redis, hasura, checkedAt } = await probeDependencies();
	const healthy = hasura.status === "ok";

	setResponseHeader(event, "Cache-Control", "no-store");
	setResponseStatus(event, healthy ? 200 : 503);

	const summary = {
		status: healthy ? "healthy" : "degraded",
		timestamp: new Date().toISOString(),
	};
	if (!canReadMetrics(event)) {
		return summary;
	}

	return {
		...summary,
		dependencies: {
			hasura,
			redis,
			checkedAt: new Date(checkedAt).toISOString(),
		},
		cache: {
			l1Entries: redirectCache.localSize,
		},
		analytics: {
			pendingBuffer: clickBuffer.pendingCount,
		},
		metrics: metrics.snapshot(),
	};
});
