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

import { createError, type H3Event } from "h3";

/**
 * The caller's user ID, as set by the auth middleware after checking a session (not
 * revoked) or an `sk_` key. Throws `401` when there is none, so a link handler never
 * runs without an owner to check. The request's own headers are never trusted here.
 */
export function requireUserId(event: H3Event): string {
	const userId = event.context?.user?.id;
	if (!userId) {
		throw createError({
			statusCode: 401,
			statusMessage: "Unauthorized",
			message: "Authentication required",
		});
	}
	return userId;
}
