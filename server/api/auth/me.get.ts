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
 * User profile endpoint
 * GET /api/auth/me
 * Type-safe with Effect Schema
 *
 * Answers `401` (and clears the cookie) when the session is revoked or its user is
 * gone. An active session older than `SESSION_RENEW_AFTER_MS` gets a fresh token, so
 * sessions in use slide forward while idle ones expire.
 */

import { createError, defineEventHandler } from "h3";
import { GET_USER_BY_ID } from "../../../lib/graphql/operations";
import { UserProfileResponse } from "../../../server/schemas/index";
import {
	clearSessionCookie,
	generateSessionToken,
	isCurrentSession,
	readSessionClaim,
	setSessionCookie,
	shouldRenewSession,
} from "../../utils/auth";
import { executeQuery } from "../../utils/graphql";
import { withOptionalColumn, withoutLines } from "../../utils/schema-compat";

// Before migration 006 there is no session_version; every user is then at version 0
const LEGACY_USER_QUERY = withoutLines(GET_USER_BY_ID, ["session_version"]);

interface UserRows {
	users: Array<{
		id: string;
		email: string;
		display_name: string | null;
		photo_url: string | null;
		session_version?: number;
		created_at: string;
	}>;
}

function unauthorized() {
	return createError({
		statusCode: 401,
		statusMessage: "Unauthorized - valid token required",
	});
}

export default defineEventHandler(async (event) => {
	try {
		const claim = readSessionClaim(event);
		if (!claim) {
			throw unauthorized();
		}

		// One lookup serves the profile and the revocation check
		const variables = { userId: claim.payload.userId };
		const { data, error: queryError } = await withOptionalColumn(
			"users.session_version",
			() => executeQuery<UserRows>(GET_USER_BY_ID, variables),
			() => executeQuery<UserRows>(LEGACY_USER_QUERY, variables),
		);

		if (queryError) {
			console.error("GraphQL query error:", queryError);
			throw createError({
				statusCode: 500,
				statusMessage: "Failed to fetch user profile",
			});
		}

		const found = data?.users?.[0];
		const user = found
			? { ...found, session_version: found.session_version ?? 0 }
			: undefined;
		if (!user || !isCurrentSession(claim.payload, user.session_version)) {
			// Deleted user or revoked session: drop the dead cookie as well
			clearSessionCookie(event);
			throw unauthorized();
		}

		if (shouldRenewSession(claim.payload)) {
			setSessionCookie(event, generateSessionToken(user.id, user.session_version));
		}

		// Return type-safe response
		const response = new UserProfileResponse({
			id: user.id,
			email: user.email,
			displayName: user.display_name ?? null,
			photoUrl: user.photo_url ?? null,
			createdAt: new Date(user.created_at),
		});

		return response;
	} catch (error: any) {
		if (error.statusCode) {
			throw error;
		}

		console.error("Profile fetch error:", error);
		throw createError({
			statusCode: 500,
			statusMessage: "Failed to fetch profile",
		});
	}
});
