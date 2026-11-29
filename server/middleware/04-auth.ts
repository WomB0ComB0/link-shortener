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
import { apiGuard, type CredentialReservation } from "../../lib/api-guard";
import { getClientIP } from "../../lib/get-ip";
import {
	getUserIdFromHeaders,
	verifyApiKeyFromHeaders,
} from "../utils/auth.js";
import { verifyMasterPassword } from "../utils/helpers.js";
import { rateLimitExceeded } from "../utils/rate-limit-response";

// Session-only routes (API keys cannot manage other API keys)
const SESSION_ONLY_ROUTES = [
	"/api/keys/list",
	"/api/keys/create",
	"/api/keys/revoke",
] as const;

// Protected link routes (session, API key, or master password)
const PROTECTED_LINK_ROUTES = [
	"/api/links/create",
	"/api/links/update",
	"/api/links/delete",
	"/api/links/analytics",
] as const;

// Routes whose handlers accept a session or an `sk_` key (never the master password).
// A presented key is verified here so wrong keys count against the credential budget.
const API_KEY_ROUTES = ["/api/links/me"] as const;

const AUTH_REQUIRED_MESSAGE =
	"Authentication required: provide a session cookie, Bearer token/API key, or x-master-password header";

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
 * Charge one credential attempt before the master password is verified, so parallel
 * guesses can never exceed the budget; throws `429` without verifying once it is spent.
 * The caller releases the reservation only when the credential is valid.
 */
async function reserveCredentialAttempt(
	event: H3Event,
	clientIp: string,
): Promise<CredentialReservation> {
	const reservation = await apiGuard.reserveCredentialAttempt(clientIp);
	if (reservation.verdict.kind === "limit") {
		throw rateLimitExceeded(event, reservation.verdict);
	}
	return reservation;
}

function invalidMasterPassword() {
	return createError({
		statusCode: 403,
		statusMessage: "Forbidden",
		message: "Invalid master password",
	});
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

/** `/api/keys/*` without a session: only the master password is accepted. */
async function authorizeKeyManagement(
	event: H3Event,
	masterPassword: string | undefined,
): Promise<void> {
	// Preserve explicit master-password rejection behavior if provided, otherwise 401
	if (!masterPassword) {
		throw unauthorized("Authentication required: sign in to manage API keys");
	}

	const reservation = await reserveCredentialAttempt(
		event,
		getClientIP(event),
	);
	if (!verifyMasterPassword(masterPassword)) {
		throw invalidMasterPassword();
	}
	await reservation.release();
}

/** Protected link routes without a session: active hashed `sk_` key or master password. */
async function authorizeLinkRoute(
	event: H3Event,
	masterPassword: string | undefined,
): Promise<void> {
	const hasApiKey = presentsApiKey(event);
	if (!hasApiKey && !masterPassword) {
		throw unauthorized(AUTH_REQUIRED_MESSAGE);
	}

	const clientIp = getClientIP(event);
	if (!masterPassword) {
		await authorizeApiKey(event, clientIp, AUTH_REQUIRED_MESSAGE);
		return;
	}

	// The reserved attempt is the failure record: it is only given back on success
	const reservation = await reserveCredentialAttempt(event, clientIp);
	const keyUserId = hasApiKey ? await verifyApiKeyFromHeaders(event) : null;
	if (keyUserId) {
		await reservation.release();
		setAuthenticatedUser(event, keyUserId);
		return;
	}
	if (!verifyMasterPassword(masterPassword)) {
		throw invalidMasterPassword();
	}
	await reservation.release();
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
 * - `/api/keys/*`: requires an interactive user session (HttpOnly cookie or session Bearer);
 *   `sk_` API keys cannot mint/revoke other API keys.
 * - `/api/links/*` protected routes: accept session cookie/Bearer, active hashed `sk_` API key,
 *   or `x-master-password` header.
 * - `/api/links/me`: a presented `sk_` key is verified here (the master password is not
 *   accepted); anonymous requests reach the handler, which answers `401`.
 *
 * Credential attempts are budgeted per client IP (`credential` policy). Each
 * master-password attempt takes a slot before it is verified and gets it back on
 * success; wrong API keys are counted after their lookup. Once the budget is spent,
 * further attempts get `429` without being verified.
 */
export default defineEventHandler(async (event: H3Event) => {
	const path = (event.path || "").split("?")[0] || "";

	const isSessionOnly = matchesAny(path, SESSION_ONLY_ROUTES);
	const isProtectedLink = matchesAny(path, PROTECTED_LINK_ROUTES);
	const isApiKeyRoute = matchesAny(path, API_KEY_ROUTES);

	if (!isSessionOnly && !isProtectedLink && !isApiKeyRoute) {
		return;
	}

	const sessionUserId = getUserIdFromHeaders(event);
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

	const masterPassword = getHeader(event, "x-master-password");
	if (isSessionOnly) {
		await authorizeKeyManagement(event, masterPassword);
		return;
	}
	await authorizeLinkRoute(event, masterPassword);
});
