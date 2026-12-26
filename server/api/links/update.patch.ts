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
 * Owner-authorized link update endpoint (`PATCH /api/links/update`).
 *
 * Follows DB-first write + immediate cache invalidation:
 * - Re-runs the 9-stage `verifyLink` security pipeline when `originalUrl` changes.
 * - Never writes `short_url` or `custom_alias` so links cannot move onto reserved paths.
 * - Updates Hasura/Postgres first.
 * - Invalidates both L1 in-process LRU and L2 Redis keys (`short:<code>`).
 */

import { createError, defineEventHandler, readBody } from "h3";
import {
	GET_SHORT_LINK_BY_ID,
	UPDATE_SHORT_LINK,
} from "../../../lib/graphql/operations";
import { invalidateRedirectCache } from "../../../server/cache/redirect-cache";
import { metrics } from "../../../server/observability/metrics";
import { UpdateShortLinkRequest } from "../../../server/schemas/index";
import { verifyLink } from "../../../server/security/verification-pipeline";
import { executeMutation, executeQuery } from "../../../server/utils/graphql";
import { normalizeDestinationUrl } from "../../../server/utils/helpers";
import { requireUserId } from "../../../server/utils/require-user";
import {
	withOptionalColumn,
	withoutLines,
} from "../../../server/utils/schema-compat";
import { validateAsync } from "../../../server/utils/validation";

// Before migration 007 there is no is_public: other fields can still be updated
const UPDATE_SHORT_LINK_LEGACY = withoutLines(UPDATE_SHORT_LINK, ["is_public"]);

interface ShortLinkRow {
	readonly id: string;
	readonly user_id: string | null;
	readonly short_url: string;
	readonly original_url: string;
	readonly custom_alias: string | null;
	readonly is_active: boolean;
	readonly is_public?: boolean;
	readonly expires_at: string | null;
	readonly created_at: string;
}

export default defineEventHandler(async (event) => {
	const authenticatedUserId = requireUserId(event);

	const rawBody = await readBody(event);
	const body = await validateAsync(UpdateShortLinkRequest, rawBody);

	const { data: existingData, error: lookupError } = await executeQuery<{
		short_links_by_pk: ShortLinkRow | null;
	}>(GET_SHORT_LINK_BY_ID, { id: body.id });

	if (lookupError) {
		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to load short link",
		});
	}

	const existing = existingData?.short_links_by_pk;
	if (!existing) {
		throw createError({
			statusCode: 404,
			statusMessage: "Not Found",
			message: "Short link not found",
		});
	}

	if (existing.user_id !== authenticatedUserId) {
		throw createError({
			statusCode: 403,
			statusMessage: "Forbidden",
			message: "You do not have permission to update this short link",
		});
	}

	const changes: Record<string, unknown> = {};
	// Checks that could not answer while re-verifying (the link passed on the rest)
	let degradedChecks: readonly string[] = [];

	if (body.originalUrl !== undefined) {
		const normalized = normalizeDestinationUrl(body.originalUrl);
		let verification: Awaited<ReturnType<typeof verifyLink>>;
		try {
			verification = await verifyLink(normalized, {
				skipCache: false,
				timeout: 10_000,
			});
		} catch (verificationError: unknown) {
			if (
				typeof verificationError === "object" &&
				verificationError !== null &&
				"statusCode" in verificationError
			) {
				throw verificationError;
			}
			throw createError({
				statusCode: 503,
				statusMessage: "Security Verification Unavailable",
				message:
					"Unable to complete security verification for this URL. Please try again.",
			});
		}
		if (
			!verification.isVerified ||
			verification.overallRisk === "critical" ||
			verification.overallRisk === "high"
		) {
			const reason =
				verification.summary.criticalIssues.join("; ") ||
				`Risk score ${verification.riskScore}/100 (${verification.overallRisk})`;
			throw createError({
				statusCode: 403,
				statusMessage: "Security Violation",
				message: `Destination URL failed security verification: ${reason}`,
			});
		}
		changes.original_url = normalized;
		degradedChecks = verification.summary.degradedChecks ?? [];
	}

	if (body.isActive !== undefined) {
		changes.is_active = body.isActive;
	}

	if (body.expiresAt !== undefined) {
		if (body.expiresAt === null) {
			changes.expires_at = null;
		} else {
			const iso = body.expiresAt.toISOString();
			if (
				iso !== existing.expires_at &&
				body.expiresAt.getTime() <= Date.now()
			) {
				throw createError({
					statusCode: 400,
					statusMessage: "Bad Request",
					message: "Expiration date must be in the future.",
				});
			}
			changes.expires_at = iso;
		}
	}

	if (body.isPublic !== undefined) {
		changes.is_public = body.isPublic;
	}

	if (Object.keys(changes).length === 0) {
		throw createError({
			statusCode: 400,
			statusMessage: "Bad Request",
			message:
				"Provide at least one field to update (originalUrl, isActive, expiresAt, isPublic)",
		});
	}

	// Write DB first, then invalidate cache keys
	type Updated = { update_short_links_by_pk: ShortLinkRow | null };
	const variables = { id: body.id, changes };
	const listingRequested = "is_public" in changes;
	const {
		data: updatedData,
		error: updateError,
		legacyUsed,
	} = await withOptionalColumn(
		"short_links.is_public",
		() => executeMutation<Updated>(UPDATE_SHORT_LINK, variables),
		async () =>
			listingRequested
				? { data: null, error: null }
				: executeMutation<Updated>(UPDATE_SHORT_LINK_LEGACY, variables),
	);

	if (legacyUsed && listingRequested) {
		throw createError({
			statusCode: 503,
			statusMessage: "Service Unavailable",
			message:
				"Listing links publicly is not available yet: the database needs an update",
		});
	}

	if (updateError) {
		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to update short link",
		});
	}

	if (!updatedData?.update_short_links_by_pk) {
		// Row was concurrently deleted after ownership check; ensure cache is clean and return 404.
		await invalidateRedirectCache([existing.short_url, existing.custom_alias]);
		throw createError({
			statusCode: 404,
			statusMessage: "Not Found",
			message: "Short link not found",
		});
	}

	const updated = updatedData.update_short_links_by_pk;
	metrics.linksUpdated += 1;

	await invalidateRedirectCache([
		existing.short_url,
		existing.custom_alias,
		updated.short_url,
		updated.custom_alias,
	]);

	return {
		id: updated.id,
		shortUrl: updated.short_url,
		originalUrl: updated.original_url,
		customAlias: updated.custom_alias ?? undefined,
		isActive: updated.is_active,
		isPublic: updated.is_public === true,
		expiresAt: updated.expires_at ?? undefined,
		createdAt: updated.created_at,
		...(degradedChecks.length > 0 ? { degradedChecks } : {}),
	};
});
