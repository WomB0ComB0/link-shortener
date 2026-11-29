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

import { timingSafeEqual } from "node:crypto";
import { createError, defineEventHandler, getHeader, readBody } from "h3";
import { CREATE_SHORT_LINK } from "../../../lib/graphql/operations";
import { invalidateRedirectCache } from "../../../server/cache/redirect-cache";
import {
	isReservedAlias,
	MAX_CODE_GEN_RETRIES,
} from "../../../server/constants/index";
import { metrics } from "../../../server/observability/metrics";
import {
	CreateShortLinkRequest,
	CreateShortLinkResponse,
	encodeSync,
} from "../../../server/schemas/index";
import {
	type LinkVerificationResult,
	SAFE_BROWSING_UNAVAILABLE,
	verifyLink,
} from "../../../server/security/verification-pipeline";
import { executeMutation } from "../../../server/utils/graphql";
import {
	generateShortCode,
	isUniqueViolationError,
	normalizeDestinationUrl,
} from "../../../server/utils/helpers";
import { requireUserId } from "../../../server/utils/require-user";
import {
	withOptionalColumn,
	withoutLines,
} from "../../../server/utils/schema-compat";
import { validateAsync } from "../../../server/utils/validation";

interface CreatedShortLinkRow {
	readonly id: string;
	readonly original_url: string;
	readonly short_url: string;
	readonly custom_alias: string | null;
	readonly is_public?: boolean;
	readonly created_at: string;
}

// Before migration 007 there is no is_public: links are then created private
const CREATE_SHORT_LINK_LEGACY = withoutLines(CREATE_SHORT_LINK, [
	"$isPublic: Boolean!",
	"is_public: $isPublic",
	"is_public",
]);

function isValidAdminBypass(event: Parameters<typeof getHeader>[0]): boolean {
	const configuredSecret = process.env.ADMIN_BYPASS_SECRET?.trim();
	// Require a non-empty, strong secret (>= 16 chars) and explicit opt-in header
	if (!configuredSecret || configuredSecret.length < 16) {
		return false;
	}

	const skipRequested = getHeader(event, "x-skip-verification") === "true";
	const providedSecret = getHeader(event, "x-admin-bypass")?.trim();
	if (!skipRequested || !providedSecret) {
		return false;
	}

	const expectedBuf = Buffer.from(configuredSecret, "utf8");
	const actualBuf = Buffer.from(providedSecret, "utf8");
	if (expectedBuf.length !== actualBuf.length) {
		return false;
	}

	return timingSafeEqual(expectedBuf, actualBuf);
}

function summarizeVerification(verification: LinkVerificationResult) {
	const degradedChecks = verification.summary.degradedChecks ?? [];
	const safeBrowsingSkipped = degradedChecks.includes(SAFE_BROWSING_UNAVAILABLE);
	return {
		isVerified: verification.isVerified,
		// Checks that could not answer; the link passed on the remaining ones
		degradedChecks,
		overallRisk: verification.overallRisk,
		riskScore: verification.riskScore,
		securityGrade: verification.checks.httpSecurityCheck?.securityGrade ?? "N/A",
		domainAgeDays: verification.checks.domainIntelCheck?.domainAgeDays ?? null,
		criticalIssues: verification.summary.criticalIssues,
		recommendations: verification.summary.recommendations,
		finalUrl: verification.checks.redirectCheck?.finalUrl ?? verification.url,
		redirectHops: verification.checks.redirectCheck?.hopCount ?? 0,
		checks: {
			url: {
				passed: Boolean(verification.checks.urlValidation?.isValid),
				warnings: verification.checks.urlValidation?.warnings?.length ?? 0,
			},
			dns: {
				passed: Boolean(verification.checks.dnsCheck?.isValid),
				warnings: verification.checks.dnsCheck?.warnings?.length ?? 0,
			},
			ssl: {
				passed: Boolean(verification.checks.sslCheck?.isValid),
				warnings: verification.checks.sslCheck?.warnings?.length ?? 0,
			},
			redirects: {
				passed: Boolean(verification.checks.redirectCheck?.isValid),
				warnings: verification.checks.redirectCheck?.warnings?.length ?? 0,
			},
			phishing: {
				passed: !verification.checks.phishingCheck?.isPhishing,
				warnings: verification.checks.phishingCheck?.warnings?.length ?? 0,
			},
			malware: {
				passed:
					(verification.checks.malwareCheck?.threats?.length ?? 0) === 0 &&
					(safeBrowsingSkipped ||
						(verification.checks.malwareCheck?.errors?.length ?? 0) === 0),
				degraded: safeBrowsingSkipped,
				warnings:
					(verification.checks.malwareCheck?.warnings?.length ?? 0) +
					(verification.checks.malwareCheck?.errors?.length ?? 0),
			},
			threatIntel: {
				passed: verification.checks.threatIntelCheck?.isSafe ?? true,
				warnings: verification.checks.threatIntelCheck?.warnings?.length ?? 0,
			},
			domainIntel: {
				passed: verification.checks.domainIntelCheck?.isValid ?? true,
				warnings: verification.checks.domainIntelCheck?.warnings?.length ?? 0,
			},
			httpSecurity: {
				passed: verification.checks.httpSecurityCheck?.isValid ?? true,
				warnings: verification.checks.httpSecurityCheck?.warnings?.length ?? 0,
				grade: verification.checks.httpSecurityCheck?.securityGrade ?? "N/A",
			},
		},
	};
}

export default defineEventHandler(async (event) => {
	// Set by the auth middleware for a session cookie/Bearer or an sk_ API key.
	// Never trust a client-supplied userId from the body (prevents IDOR attribution spoofing).
	const userId = requireUserId(event);

	// Read and validate request body with Effect Schema
	const rawBody = await readBody(event);
	const validatedBody = await validateAsync(CreateShortLinkRequest, rawBody);

	const { customAlias, expiresAt } = validatedBody;
	// Private unless the owner opts in to the public feed
	const isPublic = validatedBody.isPublic === true;
	const originalUrl = normalizeDestinationUrl(validatedBody.originalUrl);

	// Prevent shadowing app routes and "_"/"." framework paths (e.g. /__nuxt_error)
	if (customAlias && isReservedAlias(customAlias)) {
		throw createError({
			statusCode: 400,
			statusMessage: "Bad Request",
			message: `The custom alias "${customAlias}" is reserved. Please choose a different one.`,
		});
	}

	// Enforce expiry policy: reject past dates
	if (expiresAt && expiresAt.getTime() <= Date.now()) {
		throw createError({
			statusCode: 400,
			statusMessage: "Bad Request",
			message: "Expiration date must be in the future.",
		});
	}

	// ============================================
	// STRICT 9-STAGE SECURITY & OSINT VERIFICATION PIPELINE
	// ============================================
	const adminBypass = isValidAdminBypass(event);

	if (!adminBypass) {
		try {
			const verification: LinkVerificationResult = await verifyLink(
				originalUrl,
				{
					skipCache: false,
					timeout: 10000,
				},
			);

			event.context.verification = verification;
			const verificationSummary = summarizeVerification(verification);

			if (
				!verification.isVerified ||
				verification.overallRisk === "critical" ||
				verification.overallRisk === "high"
			) {
				const reasonList =
					verification.summary.criticalIssues.length > 0
						? verification.summary.criticalIssues.join("; ")
						: `Risk score ${verification.riskScore}/100 (${verification.overallRisk})`;

				throw createError({
					statusCode: 403,
					statusMessage: "Security Violation",
					message: `URL failed security verification: ${reasonList}`,
					data: {
						verification: verificationSummary,
					},
				});
			}

			if (verification.overallRisk === "medium") {
				console.info(`Medium-risk URL: ${originalUrl}`, {
					riskScore: verification.riskScore,
					warnings: verification.summary.recommendations,
				});
			}
		} catch (verificationError: unknown) {
			if (
				typeof verificationError === "object" &&
				verificationError !== null &&
				"statusCode" in verificationError
			) {
				throw verificationError;
			}

			// Fail closed on unexpected security pipeline failures
			console.error("Verification pipeline error:", verificationError);
			throw createError({
				statusCode: 503,
				statusMessage: "Security Verification Unavailable",
				message:
					"Unable to complete security verification for this URL. Please try again.",
			});
		}
	}

	// ============================================
	// ATOMIC INSERT WITH UNIQUE-CONSTRAINT RETRIES
	// (No TOCTOU SELECT-then-INSERT race condition)
	// ============================================
	const maxAttempts = customAlias ? 1 : MAX_CODE_GEN_RETRIES;
	let createdLink: CreatedShortLinkRow | null = null;
	let lastError: Error | null = null;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		const shortUrl = customAlias || generateShortCode();
		const variables = {
			originalUrl,
			shortUrl,
			customAlias: customAlias || null,
			userId,
			expiresAt: expiresAt ? expiresAt.toISOString() : null,
		};
		type Inserted = { insert_short_links_one: CreatedShortLinkRow };
		const { data: result, error: mutationError } = await withOptionalColumn(
			"short_links.is_public",
			() =>
				executeMutation<Inserted>(CREATE_SHORT_LINK, { ...variables, isPublic }),
			() => executeMutation<Inserted>(CREATE_SHORT_LINK_LEGACY, variables),
		);

		if (!mutationError && result?.insert_short_links_one) {
			createdLink = result.insert_short_links_one;
			break;
		}

		lastError = mutationError;
		if (isUniqueViolationError(mutationError)) {
			metrics.codeGenCollisions += 1;
			if (customAlias) {
				throw createError({
					statusCode: 409,
					statusMessage: "Conflict",
					message: `The custom alias "${customAlias}" is already taken. Please choose a different one.`,
				});
			}
			if (attempt < maxAttempts) {
				metrics.codeGenRetries += 1;
				continue;
			}
			throw createError({
				statusCode: 409,
				statusMessage: "Conflict",
				message: "Unable to allocate a unique short code. Please try again.",
			});
		}

		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to create short link",
		});
	}

	if (!createdLink) {
		console.error("Failed to create short link:", lastError);
		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to create short link",
		});
	}

	metrics.linksCreated += 1;

	// Clear any negative NOT_FOUND cache entries for this short code/alias
	await invalidateRedirectCache([
		createdLink.short_url,
		createdLink.custom_alias,
	]);

	const response = new CreateShortLinkResponse({
		id: createdLink.id,
		originalUrl: createdLink.original_url,
		shortUrl: createdLink.short_url,
		customAlias: createdLink.custom_alias || undefined,
		createdAt: new Date(createdLink.created_at),
		isPublic: createdLink.is_public === true,
	});

	const encodedResponse = encodeSync(CreateShortLinkResponse)(response);

	if (event.context.verification) {
		return {
			...encodedResponse,
			verification: summarizeVerification(event.context.verification),
		};
	}

	return encodedResponse;
});
