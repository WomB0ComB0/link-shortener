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
 * Canonical form of a request path for policy decisions (rate-limit class, auth,
 * same-origin checks): the query is dropped, repeated slashes are collapsed and
 * trailing slashes are removed.
 *
 * The router ignores one trailing slash (`/api/links/create/` still reaches the
 * create handler), so every policy must compare the same canonical path or a
 * variant spelling could land in a looser policy.
 */
export function normalizeRequestPath(rawPath: string | null | undefined): string {
	const path = (rawPath ?? "").split("?")[0] ?? "";
	const collapsed = path.replace(/\/{2,}/g, "/");
	const trimmed = collapsed.replace(/\/+$/, "");
	return trimmed || "/";
}
