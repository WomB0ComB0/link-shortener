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
import { getUserIdFromHeaders } from "./auth";

/**
 * The caller's user ID: set by the auth middleware for a session or an `sk_` key, or
 * read from the session on the request. Throws `401` when there is none, so a link
 * handler never runs without an owner to check.
 */
export function requireUserId(event: H3Event): string {
	const userId = event.context?.user?.id ?? getUserIdFromHeaders(event);
	if (!userId) {
		throw createError({
			statusCode: 401,
			statusMessage: "Unauthorized",
			message: "Authentication required",
		});
	}
	return userId;
}
