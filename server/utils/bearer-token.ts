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
 * The credential in an `Authorization: Bearer <token>` header, or `null` when the
 * header is missing, uses another scheme (Basic, Negotiate, ...), or carries no token.
 *
 * The same-origin guard skips its origin check only when this returns a token, and
 * session auth then ignores the cookie, so a request that skipped the check can only
 * be authenticated by that Bearer credential (an `sk_` key or a session token).
 */
export function bearerToken(header: string | null | undefined): string | null {
	if (!header?.startsWith("Bearer ")) return null;
	const token = header.slice("Bearer ".length).trim();
	return token || null;
}
