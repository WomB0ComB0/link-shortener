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

import type { H3Event } from "h3";
import { createError } from "h3";
import type { GuardVerdict } from "../../lib/api-guard";
import {
	buildRateLimitHeaders,
	getRateLimitReset,
} from "../../lib/rate-limit";

export type LimitVerdict = Extract<GuardVerdict, { kind: "limit" }>;

/**
 * Attach IETF `RateLimit-*`, legacy `X-RateLimit-*`, and `Retry-After` headers for a
 * `limit` verdict and return the `429 Too Many Requests` error for the caller to throw.
 */
export function rateLimitExceeded(event: H3Event, verdict: LimitVerdict) {
	const headers = buildRateLimitHeaders(
		{
			limit: verdict.limit,
			remaining: verdict.remaining,
			reset: verdict.reset,
			windowSeconds: verdict.windowSeconds,
		},
		{ isLimited: true },
	);
	for (const [name, value] of Object.entries(headers)) {
		event.node?.res?.setHeader(name, value);
	}

	const resetFormatted = getRateLimitReset(verdict.reset);
	return createError({
		statusCode: 429,
		statusMessage: "Too Many Requests",
		message: `Please try again later. Reset time: ${resetFormatted}`,
		data: {
			retryAfter: resetFormatted,
			limit: verdict.limit,
			remaining: 0,
			reset: verdict.reset,
		},
	});
}
