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
 * User registration endpoint
 * POST /api/auth/register
 * Type-safe with Effect Schema
 *
 * Answers `202` with the same body whether or not the email already has an account,
 * and never signs the caller in, so the endpoint cannot be used to find out which
 * emails are registered. The password is hashed on both paths so timing matches too.
 * The client signs in with `POST /api/auth/login` afterwards; login failures are
 * budgeted per client IP and per account.
 */

import { createError, defineEventHandler, readBody, setResponseStatus } from "h3";
import { CREATE_USER } from "../../../lib/graphql/operations";
import { RegisterRequest } from "../../../server/schemas/index";
import { hashPassword } from "../../../server/utils/auth";
import { executeMutation } from "../../../server/utils/graphql";
import { isUniqueViolationError } from "../../../server/utils/helpers";

/** The only success body, identical for new and already-registered emails. */
export const REGISTRATION_ACCEPTED = {
	success: true,
	message: "Registration received. Sign in with your email and password.",
} as const;

export default defineEventHandler(async (event) => {
	const body = await readBody(event);

	// Validate and decode request body using Effect Schema
	let validatedBody: RegisterRequest;
	try {
		validatedBody = new RegisterRequest(body);
	} catch (error: any) {
		throw createError({
			statusCode: 400,
			statusMessage: "Validation Error",
			message: error.message || "Invalid request body",
		});
	}

	const { email, password, displayName } = validatedBody;

	// Hash first on every path, so an existing email answers no faster
	const passwordHash = hashPassword(password);

	// The unique constraint on users.email decides whether the email is new
	const { data: result, error: mutationError } = await executeMutation<{
		insert_users_one: { id: string } | null;
	}>(CREATE_USER, {
		email: email.toLowerCase(),
		displayName: displayName || null,
		passwordHash,
	});

	if (mutationError && !isUniqueViolationError(mutationError)) {
		console.error("Registration failed:", mutationError);
		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to create user",
		});
	}

	if (!mutationError && !result?.insert_users_one) {
		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to create user",
		});
	}

	setResponseStatus(event, 202);
	return REGISTRATION_ACCEPTED;
});
