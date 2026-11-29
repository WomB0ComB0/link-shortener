/**
 * Copyright 2025 Mike Odnis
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
 * Link Security Verification Endpoint
 * Allows users to check URL security before creating a short link.
 *
 * Needs a session or an `sk_` key (enforced by the auth middleware). Besides the
 * per-IP `verify` limit, each account may run `verifyAccount` checks per hour, since
 * every check can spend Safe Browsing lookups from the shared quota.
 */

import { createError, defineEventHandler, getQuery } from "h3";
import { apiGuard } from "../../../lib/api-guard";
import { verifyLink } from "../../../server/security/verification-pipeline";
import { rateLimitExceeded } from "../../utils/rate-limit-response";
import { requireUserId } from "../../utils/require-user";

export default defineEventHandler(async (event) => {
	const userId = requireUserId(event);
	const query = getQuery(event);
	const url = query.url as string;

	if (!url) {
		throw createError({
			statusCode: 400,
			statusMessage: "Bad Request",
			message: "URL parameter is required",
		});
	}

	// Validate URL format & allowed protocols
	try {
		const parsed = new URL(url);
		if (!["http:", "https:"].includes(parsed.protocol)) {
			throw createError({
				statusCode: 400,
				statusMessage: "Bad Request",
				message: "Only HTTP and HTTPS URLs can be verified",
			});
		}
	} catch (err: any) {
		if (err?.statusCode) {
			throw err;
		}
		throw createError({
			statusCode: 400,
			statusMessage: "Bad Request",
			message: "Invalid URL format",
		});
	}

	// Charged only for a well-formed URL that is about to be checked
	const budget = await apiGuard.chargeAccountBudget(
		"verifyAccount",
		`user:${userId}`,
	);
	if (budget.kind === "limit") {
		throw rateLimitExceeded(event, budget);
	}

	try {
		const verification = await verifyLink(url, {
			skipCache: false,
		});

		return {
			success: true,
			verification,
		};
	} catch (error: any) {
		throw createError({
			statusCode: 500,
			statusMessage: "Verification Failed",
			message: error.message || "Failed to verify URL",
		});
	}
});
