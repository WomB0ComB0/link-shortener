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
 * Authentication utilities for user sessions (HttpOnly cookie + Bearer),
 * scrypt password hashing, and hashed `sk_` API key verification.
 *
 * Session tokens are HMAC-signed and carry the user's `session_version` at sign-in.
 * `resolveSessionUserId` checks that version against the database, so bumping it
 * (logout, `revokeUserSessions`) revokes every outstanding token of that user, and
 * tokens of deleted users stop working at once.
 */

import {
	createHash,
	createHmac,
	randomBytes,
	scryptSync,
	timingSafeEqual,
} from "node:crypto";
import { Schema as S } from "effect";
import { deleteCookie, getCookie, getHeader, setCookie } from "h3";
import {
	EmailSchema,
	JwtTokenSchema,
	PasswordHashSchema,
	PasswordSchema,
	SessionTokenPayload,
} from "../schemas/index";
import { bearerToken } from "./bearer-token";
import { executeMutation, executeQuery } from "./graphql";
import { hashApiKey } from "./helpers";
import {
	isMissingColumnError,
	reportMissingColumn,
	withOptionalColumn,
} from "./schema-compat";

const SESSION_COOKIE_BASE_NAME = "links_session";
/** Lifetime of a session token; active sessions are renewed (see `shouldRenewSession`). */
export const SESSION_MAX_AGE_SECONDS = 3 * 24 * 60 * 60; // 3 days
/** Age after which `/api/auth/me` re-issues the session token (sliding expiry). */
export const SESSION_RENEW_AFTER_MS = 12 * 60 * 60 * 1000; // 12 hours

const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

const LOOKUP_API_KEY_BY_HASH = `
  query LookupApiKeyByHash($keyHash: String!) {
    api_keys(
      where: { key: { _eq: $keyHash }, is_active: { _eq: true } }
      limit: 1
    ) {
      id
      user_id
      expires_at
    }
  }
`;

const GET_USER_SESSION_VERSION = `
  query GetUserSessionVersion($userId: uuid!) {
    users_by_pk(id: $userId) {
      session_version
    }
  }
`;

// Before migration 006 there is no session_version: an existing user is at version 0
const GET_USER_EXISTS = `
  query GetUserExists($userId: uuid!) {
    users_by_pk(id: $userId) {
      id
    }
  }
`;

// Conditional on the version the token carries, so a stale token cannot keep
// bumping it and signing the user out again
const REVOKE_USER_SESSIONS = `
  mutation RevokeUserSessions($userId: uuid!, $version: Int!) {
    update_users(
      where: { id: { _eq: $userId }, session_version: { _eq: $version } }
      _inc: { session_version: 1 }
    ) {
      affected_rows
    }
  }
`;

const TOUCH_API_KEY_LAST_USED = `
  mutation TouchApiKeyLastUsed($id: uuid!, $now: timestamptz!) {
    update_api_keys_by_pk(pk_columns: { id: $id }, _set: { last_used_at: $now }) {
      id
    }
  }
`;

/**
 * Hash a password using per-password random salt + scrypt (memory-hard KDF).
 * Format: `scrypt$<32-hex-salt>$<128-hex-derived-key>`
 */
export function hashPassword(password: string): string {
	const salt = randomBytes(SCRYPT_SALT_BYTES).toString("hex");
	const derived = scryptSync(
		password,
		salt,
		SCRYPT_KEY_LENGTH,
		SCRYPT_OPTIONS,
	).toString("hex");
	const hash = `scrypt$${salt}$${derived}`;
	return S.decodeSync(PasswordHashSchema)(hash);
}

/**
 * Verify a password against a salted scrypt hash or legacy SHA-256 hash in constant time.
 */
export function verifyPassword(password: string, hash: string): boolean {
	try {
		S.decodeSync(PasswordHashSchema)(hash);

		if (hash.startsWith("scrypt$")) {
			const parts = hash.split("$");
			if (parts.length !== 3) return false;
			const [, salt, expectedHex] = parts;
			if (!salt || !expectedHex) return false;

			const derived = scryptSync(
				password,
				salt,
				SCRYPT_KEY_LENGTH,
				SCRYPT_OPTIONS,
			);
			const expected = Buffer.from(expectedHex, "hex");
			if (derived.length !== expected.length) return false;
			return timingSafeEqual(derived, expected);
		}

		// Legacy unsalted SHA-256 verification (constant-time)
		const legacyHex = createHash("sha256").update(password).digest("hex");
		const actualBuf = Buffer.from(legacyHex, "hex");
		const expectedBuf = Buffer.from(hash, "hex");
		if (actualBuf.length !== expectedBuf.length) return false;
		return timingSafeEqual(actualBuf, expectedBuf);
	} catch {
		return false;
	}
}

/**
 * Generate a signed HMAC-SHA256 session token bound to the user's current
 * `session_version` (read at sign-in).
 */
export function generateSessionToken(
	userId: string,
	sessionVersion: number,
): string {
	const now = Date.now();
	const payload = new SessionTokenPayload({
		userId,
		ver: sessionVersion,
		iat: now,
		exp: now + SESSION_MAX_AGE_SECONDS * 1000,
	});

	const encodedPayload = Buffer.from(JSON.stringify(payload)).toString(
		"base64url",
	);
	const signature = createHmac("sha256", getSessionTokenSecret())
		.update(encodedPayload)
		.digest("base64url");
	const token = `${encodedPayload}.${signature}`;

	return S.decodeSync(JwtTokenSchema)(token);
}

/**
 * Verify and decode a signed session token in constant time.
 */
export function verifySessionToken(token: string): SessionTokenPayload | null {
	try {
		S.decodeSync(JwtTokenSchema)(token);

		const parts = token.split(".");
		if (parts.length !== 2) {
			return null;
		}
		const [encodedPayload, encodedSignature] = parts;
		if (!encodedPayload || !encodedSignature) {
			return null;
		}

		const expectedSignature = createHmac("sha256", getSessionTokenSecret())
			.update(encodedPayload)
			.digest("base64url");
		const providedSignature = Buffer.from(encodedSignature, "base64url");
		const expectedSignatureBuffer = Buffer.from(expectedSignature, "base64url");

		if (
			providedSignature.length !== expectedSignatureBuffer.length ||
			!timingSafeEqual(providedSignature, expectedSignatureBuffer)
		) {
			return null;
		}

		const decoded = JSON.parse(
			Buffer.from(encodedPayload, "base64url").toString(),
		);
		const payload = S.decodeSync(SessionTokenPayload)(decoded);

		if (payload.exp < Date.now()) {
			return null;
		}

		return payload;
	} catch {
		return null;
	}
}

/**
 * Rate-limit key for password attempts on one account: a keyed hash of the
 * normalized email, so Redis keys never hold the address and cannot be reversed
 * with a dictionary of emails.
 */
export function loginAccountKey(email: string): string {
	return createHmac("sha256", getSessionTokenSecret())
		.update(`login-account:${email.trim().toLowerCase()}`)
		.digest("hex")
		.slice(0, 32);
}

function getSessionTokenSecret(): string {
	const secret = useRuntimeConfig().JWT_SECRET || process.env.JWT_SECRET;
	if (!secret) {
		throw new Error("JWT_SECRET must be configured");
	}
	return secret;
}

const usesSecureCookies = (): boolean => process.env.NODE_ENV === "production";

/**
 * Session cookie name. In production it carries the `__Host-` prefix, so browsers
 * accept it only when Secure, host-only and `Path=/`, and a sibling subdomain can
 * neither plant nor overwrite it. Plain-HTTP dev servers keep the unprefixed name.
 */
export function sessionCookieName(): string {
	return usesSecureCookies()
		? `__Host-${SESSION_COOKIE_BASE_NAME}`
		: SESSION_COOKIE_BASE_NAME;
}

/**
 * Attach the signed session token as an HttpOnly, SameSite=Lax cookie.
 */
export function setSessionCookie(event: any, token: string): void {
	setCookie(event, sessionCookieName(), token, {
		httpOnly: true,
		secure: usesSecureCookies(),
		sameSite: "lax",
		path: "/",
		maxAge: SESSION_MAX_AGE_SECONDS,
	});
}

/**
 * Clear the HttpOnly session cookie on logout.
 */
export function clearSessionCookie(event: any): void {
	deleteCookie(event, sessionCookieName(), {
		httpOnly: true,
		secure: usesSecureCookies(),
		sameSite: "lax",
		path: "/",
	});
}

export interface SessionClaim {
	readonly token: string;
	readonly payload: SessionTokenPayload;
}

/**
 * The validly signed, unexpired session token on the request, from either:
 * 1. `Authorization: Bearer <session-token>` header (programmatic/session clients)
 * 2. The HttpOnly session cookie (browser sessions; see `sessionCookieName`)
 *
 * With a Bearer header the cookie is never read: that header is then the request's
 * only credential (an `sk_` key is verified elsewhere), because Bearer requests skip
 * the same-origin check (`server/security/same-origin.ts`).
 *
 * Not checked against revocation; authenticate with `resolveSessionUserId`.
 */
export function readSessionClaim(event: any): SessionClaim | null {
	const bearer = bearerToken(getHeader(event, "authorization"));
	if (bearer) {
		if (bearer.startsWith("sk_")) return null;
		const payload = verifySessionToken(bearer);
		return payload ? { token: bearer, payload } : null;
	}

	const cookieToken = getCookie(event, sessionCookieName());
	if (cookieToken) {
		const payload = verifySessionToken(cookieToken);
		if (payload) return { token: cookieToken, payload };
	}

	return null;
}

/**
 * User ID claimed by a validly signed session token, without the revocation check.
 * Only for decisions that need no authentication, such as picking a rate-limit
 * bucket; use `resolveSessionUserId` to authenticate.
 */
export function getUserIdFromHeaders(event: any): string | null {
	return readSessionClaim(event)?.payload.userId ?? null;
}

/** True when the token was issued for the user's current session version. */
export function isCurrentSession(
	payload: SessionTokenPayload,
	sessionVersion: unknown,
): boolean {
	return typeof sessionVersion === "number" && payload.ver === sessionVersion;
}

/** True when an active session token is old enough to be re-issued. */
export function shouldRenewSession(
	payload: SessionTokenPayload,
	now: number = Date.now(),
): boolean {
	return now - payload.iat >= SESSION_RENEW_AFTER_MS;
}

/**
 * The session on the request if it is validly signed, unexpired, and not revoked:
 * its version must still match the user's `session_version`. A missing user, a
 * revoked token, or a failed lookup all yield `null` (fails closed).
 */
export async function resolveSession(
	event: any,
): Promise<SessionClaim | null> {
	const claim = readSessionClaim(event);
	if (!claim) return null;

	const variables = { userId: claim.payload.userId };
	const { data, error } = await withOptionalColumn<{
		users_by_pk: { session_version: number } | null;
	}>(
		"users.session_version",
		() => executeQuery(GET_USER_SESSION_VERSION, variables),
		async () => {
			const legacy = await executeQuery<{
				users_by_pk: { id: string } | null;
			}>(GET_USER_EXISTS, variables);
			return {
				data: legacy.data && {
					users_by_pk: legacy.data.users_by_pk ? { session_version: 0 } : null,
				},
				error: legacy.error,
			};
		},
	);

	if (error) {
		console.error("Session lookup failed:", error);
		return null;
	}
	const sessionVersion = data?.users_by_pk?.session_version;
	return isCurrentSession(claim.payload, sessionVersion) ? claim : null;
}

/** Authenticated session user ID (signature, expiry and revocation checked), or `null`. */
export async function resolveSessionUserId(event: any): Promise<string | null> {
	return (await resolveSession(event))?.payload.userId ?? null;
}

/**
 * Revoke every session of `userId` issued at `sessionVersion` by bumping the
 * user's `session_version`. Returns `true` only when a row was bumped: `false`
 * when the update failed, or when the version had already moved on (the token was
 * revoked before) or the user is gone.
 */
export async function revokeUserSessions(
	userId: string,
	sessionVersion: number,
): Promise<boolean> {
	const { data, error } = await executeMutation<{
		update_users: { affected_rows: number } | null;
	}>(REVOKE_USER_SESSIONS, {
		userId,
		version: sessionVersion,
	});
	if (isMissingColumnError(error, "users.session_version")) {
		reportMissingColumn("users.session_version");
		return false;
	}
	if (error) {
		console.error("Session revocation failed:", error);
		return false;
	}
	return (data?.update_users?.affected_rows ?? 0) > 0;
}

/**
 * Verify a `sk_...` API key against its SHA-256 hash in Hasura.
 * Updates `last_used_at` asynchronously without blocking the request.
 */
export async function verifyApiKeyFromHeaders(
	event: any,
): Promise<string | null> {
	const authHeader = getHeader(event, "authorization");
	if (!authHeader?.startsWith("Bearer ")) {
		return null;
	}

	const rawKey = authHeader.substring(7).trim();
	if (!rawKey.startsWith("sk_") || rawKey.length < 20) {
		return null;
	}

	const keyHash = hashApiKey(rawKey);
	const { data, error } = await executeQuery<{
		api_keys: Array<{
			id: string;
			user_id: string;
			expires_at: string | null;
		}>;
	}>(LOOKUP_API_KEY_BY_HASH, { keyHash });

	if (error || !data || data.api_keys.length === 0) {
		return null;
	}

	const record = data.api_keys[0];
	if (!record) return null;

	if (record.expires_at && new Date(record.expires_at).getTime() < Date.now()) {
		return null;
	}

	// Fire-and-forget last_used_at audit update
	executeMutation(TOUCH_API_KEY_LAST_USED, {
		id: record.id,
		now: new Date().toISOString(),
	}).catch(() => undefined);

	return record.user_id;
}

/**
 * Resolve authenticated user ID from session (cookie/Bearer) or active `sk_` API key.
 */
export async function resolveAuthenticatedUserId(
	event: any,
	options: { allowApiKey?: boolean } = { allowApiKey: true },
): Promise<string | null> {
	const sessionUserId = await resolveSessionUserId(event);
	if (sessionUserId) return sessionUserId;

	if (options.allowApiKey !== false) {
		return verifyApiKeyFromHeaders(event);
	}

	return null;
}

/**
 * Validate email format using Effect Schema
 */
export function isValidEmail(email: string): boolean {
	try {
		S.decodeSync(EmailSchema)(email);
		return true;
	} catch {
		return false;
	}
}

/**
 * Validate password strength using Effect Schema
 */
export function isValidPassword(password: string): {
	valid: boolean;
	message?: string;
} {
	try {
		S.decodeSync(PasswordSchema)(password);
		return { valid: true };
	} catch (error: any) {
		const message = error?.message || "Invalid password format";
		return { valid: false, message };
	}
}
