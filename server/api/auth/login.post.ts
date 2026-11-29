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
 * User login endpoint
 * POST /api/auth/login
 * Type-safe with Effect Schema
 *
 * Every attempt is charged up front to the failed-login budgets of the client IP
 * (`login`, separate from the API-key budget), of the account on this client network
 * (`account`) and of the account overall (`accountCeiling`, a higher cap with a short
 * window), and given back only when the password is right. Once any budget is spent
 * the answer is `429` without checking the password. The account is keyed by a hash
 * of the email, so guessing from one network never locks the owner out elsewhere.
 */

import { createError, defineEventHandler, readBody } from "h3";
import { apiGuard } from "../../../lib/api-guard";
import { getClientIP } from "../../../lib/get-ip";
import { GET_USER_BY_EMAIL_WITH_PASSWORD } from "../../../lib/graphql/operations";
import { AuthResponse, LoginRequest } from "../../../server/schemas/index";
import {
	generateSessionToken,
	loginAccountKey,
	setSessionCookie,
	verifyPassword,
} from "../../utils/auth";
import { executeQuery } from "../../utils/graphql";
import { rateLimitExceeded } from "../../utils/rate-limit-response";
import { withOptionalColumn, withoutLines } from "../../utils/schema-compat";

// Constant dummy scrypt hash used when an email does not exist so response timing matches
const DUMMY_PASSWORD_HASH =
	"scrypt$000102030405060708090a0b0c0d0e0f$" + "0".repeat(128);

// Before migration 006 there is no session_version; tokens then carry version 0
const LEGACY_LOGIN_QUERY = withoutLines(GET_USER_BY_EMAIL_WITH_PASSWORD, [
	"session_version",
]);

interface LoginUserRows {
	users: Array<{
		id: string;
		email: string;
		display_name: string | null;
		photo_url: string | null;
		password_hash: string;
		session_version?: number;
		created_at: string;
	}>;
}

export default defineEventHandler(async (event) => {
	const body = await readBody(event);

	// Validate request body using Effect Schema
	let validatedBody: LoginRequest;
	try {
		validatedBody = new LoginRequest(body);
	} catch (error: any) {
		throw createError({
			statusCode: 400,
			statusMessage: "Validation Error",
			message: error.message || "Invalid request body",
		});
	}

	const { email, password } = validatedBody;
	const normalizedEmail = email.toLowerCase();

	const reservation = await apiGuard.reserveLoginAttempt(
		getClientIP(event),
		{ accountKey: loginAccountKey(normalizedEmail) },
	);
	if (reservation.verdict.kind === "limit") {
		throw rateLimitExceeded(event, reservation.verdict);
	}

	try {
		// Get user by email with password hash
		const { data, error: queryError } = await withOptionalColumn(
			"users.session_version",
			() =>
				executeQuery<LoginUserRows>(GET_USER_BY_EMAIL_WITH_PASSWORD, {
					email: normalizedEmail,
				}),
			() =>
				executeQuery<LoginUserRows>(LEGACY_LOGIN_QUERY, {
					email: normalizedEmail,
				}),
		);

		if (queryError) {
			console.error("GraphQL query error:", queryError);
			// A server fault is not a failed guess
			await reservation.release();
			throw createError({
				statusCode: 500,
				statusMessage: "Failed to authenticate user",
			});
		}

		const user = data?.users?.[0];

		// Check if user exists (run dummy scrypt verification to prevent timing enumeration)
		if (!user) {
			verifyPassword(password, DUMMY_PASSWORD_HASH);
			throw createError({
				statusCode: 401,
				statusMessage: "Invalid email or password",
			});
		}

		// Verify password
		const isPasswordValid = await verifyPassword(password, user.password_hash);

		if (!isPasswordValid) {
			throw createError({
				statusCode: 401,
				statusMessage: "Invalid email or password",
			});
		}

		// Right password: give the reserved attempt back
		await reservation.release();

		// The token travels only in the HttpOnly cookie, bound to the session version
		const token = generateSessionToken(user.id, user.session_version ?? 0);
		setSessionCookie(event, token);

		// Return type-safe response
		const response = new AuthResponse({
			user: {
				id: user.id,
				email: user.email,
				displayName: user.display_name ?? null,
				photoUrl: user.photo_url ?? null,
				createdAt: new Date(user.created_at),
			},
		});

		return response;
	} catch (error: any) {
		if (error.statusCode) {
			throw error;
		}

		console.error("Login error:", error);
		await reservation.release();
		throw createError({
			statusCode: 500,
			statusMessage: "Failed to login",
		});
	}
});
