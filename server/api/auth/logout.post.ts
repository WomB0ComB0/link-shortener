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
 * Logout endpoint
 * POST /api/auth/logout
 *
 * Revokes every session of the signed-in user (bumps `session_version`, so copies of
 * the token stop working too) and clears the session cookie.
 */

import { defineEventHandler } from "h3";
import {
	clearSessionCookie,
	readSessionClaim,
	revokeUserSessions,
} from "../../utils/auth";

export default defineEventHandler(async (event) => {
	const claim = readSessionClaim(event);
	const revoked = claim
		? await revokeUserSessions(claim.payload.userId, claim.payload.ver)
		: false;
	clearSessionCookie(event);
	return { success: true, revoked };
});
