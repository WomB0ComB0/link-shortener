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

import type { H3Event } from "h3";
import { createError, defineEventHandler, getHeader } from "h3";
import { apiGuard } from "../../lib/api-guard";
import { getClientIP } from "../../lib/get-ip";
import { normalizeRequestPath } from "../../lib/request-path";
import {
	resolveSessionUserId,
	verifyApiKeyFromHeaders,
} from "../utils/auth.js";
import { rateLimitExceeded } from "../utils/rate-limit-response";

// Session-only routes (API keys cannot manage other API keys)
const SESSION_ONLY_ROUTES = [
	"/api/keys/list",
	"/api/keys/create",
	"/api/keys/revoke",
] as const;

// Protected link routes (session or API key). URL verification is included because
// every call spends outbound probes and the Safe Browsing lookup quota.
const PROTECTED_LINK_ROUTES = [
	"/api/links/create",
	"/api/links/update",
	"/api/links/delete",
	"/api/links/analytics",
	"/api/security/verify",
] as const;

// Routes whose handlers accept a session or an `sk_` key and answer anonymous callers
// themselves. A presented key is verified here so wrong keys count against the
// credential budget.
const API_KEY_ROUTES = ["/api/links/me"] as const;

const AUTH_REQUIRED_MESSAGE =
	"Authentication required: sign in, or send a Bearer session token or sk_ API key";

const KEY_MANAGEMENT_AUTH_MESSAGE =
	"Authentication required: sign in to manage API keys";

function setAuthenticatedUser(event: H3Event, userId: string): void {
	event.context = {
		...(event.context ?? {}),
		user: { id: userId },
	};
}

function unauthorized(message: string) {
	return createError({
		statusCode: 401,
		statusMessage: "Unauthorized",
		message,
	});
}

/** True when the request presents an `sk_` API key, valid or not. */
function presentsApiKey(event: H3Event): boolean {
	const authHeader = getHeader(event, "authorization");
	return Boolean(
		authHeader?.startsWith("Bearer ") &&
			authHeader.slice("Bearer ".length).trim().startsWith("sk_"),
	);
}

/**
 * Refuse before verifying anything once this client IP has used up its
 * failed-credential budget, so a locked-out client learns nothing from new guesses.
 */
async function assertCredentialAttemptAllowed(
	event: H3Event,
	clientIp: string,
): Promise<void> {
	const verdict = await apiGuard.checkCredentialLockout(clientIp);
	if (verdict.kind === "limit") {
		throw rateLimitExceeded(event, verdict);
	}
}

/** Count one failed credential attempt; throws `429` once the budget is exceeded. */
async function recordCredentialFailure(
	event: H3Event,
	clientIp: string,
): Promise<void> {
	const verdict = await apiGuard.recordCredentialFailure(clientIp);
	if (verdict.kind === "limit") {
		throw rateLimitExceeded(event, verdict);
	}
}

/**
 * Verify a presented `sk_` key. Keys are high-entropy, so the lockout is checked
 * first and only failures are counted, which keeps parallel key clients unthrottled.
 */
async function authorizeApiKey(
	event: H3Event,
	clientIp: string,
	unauthorizedMessage: string,
): Promise<void> {
	await assertCredentialAttemptAllowed(event, clientIp);
	const keyUserId = await verifyApiKeyFromHeaders(event);
	if (keyUserId) {
		setAuthenticatedUser(event, keyUserId);
		return;
	}
	await recordCredentialFailure(event, clientIp);
	throw unauthorized(unauthorizedMessage);
}

/** Protected link routes without a session: an active hashed `sk_` key is required. */
async function authorizeLinkRoute(event: H3Event): Promise<void> {
	if (!presentsApiKey(event)) {
		throw unauthorized(AUTH_REQUIRED_MESSAGE);
	}
	await authorizeApiKey(event, getClientIP(event), AUTH_REQUIRED_MESSAGE);
}

const matchesAny = (path: string, routes: readonly string[]): boolean =>
	routes.some((route) => path.startsWith(route));

/**
 * Authentication middleware for protected API routes.
 *
 * Runs after `03-rate-limit` (Nitro orders middleware by file name), so banned and
 * rate-limited clients are rejected before any credential is checked.
 *
 * Least-privilege rules:
 * - Sessions count only while not revoked (their version matches `session_version`).
 * - `/api/keys/*`: requires an interactive user session (HttpOnly cookie or session Bearer);
 *   `sk_` API keys cannot mint/revoke other API keys, and nothing else is accepted.
 * - `/api/links/*` protected routes: accept a session cookie/Bearer or an active hashed
 *   `sk_` API key.
 * - `/api/links/me`: a presented `sk_` key is verified here; anonymous requests reach the
 *   handler, which answers `401`.
 *
 * Failed `sk_` key attempts are budgeted per client IP (`credential` policy): the lockout
 * is checked before the lookup and each wrong key is counted after it. Once the budget
 * is spent, further attempts get `429` without being verified.
 */
export default defineEventHandler(async (event: H3Event) => {
	const path = normalizeRequestPath(event.path);

	const isSessionOnly = matchesAny(path, SESSION_ONLY_ROUTES);
	const isProtectedLink = matchesAny(path, PROTECTED_LINK_ROUTES);
	const isApiKeyRoute = matchesAny(path, API_KEY_ROUTES);

	if (!isSessionOnly && !isProtectedLink && !isApiKeyRoute) {
		return;
	}

	// Signature, expiry and revocation (session_version) are all checked here
	const sessionUserId = await resolveSessionUserId(event);
	if (sessionUserId) {
		setAuthenticatedUser(event, sessionUserId);
		return;
	}

	if (isApiKeyRoute) {
		if (presentsApiKey(event)) {
			await authorizeApiKey(
				event,
				getClientIP(event),
				"Authentication required",
			);
		}
		return;
	}

	if (isSessionOnly) {
		throw unauthorized(KEY_MANAGEMENT_AUTH_MESSAGE);
	}
	await authorizeLinkRoute(event);
});
