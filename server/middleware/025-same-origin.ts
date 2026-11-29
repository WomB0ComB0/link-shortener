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

import { createError, defineEventHandler, getHeader, type H3Event } from "h3";
import { normalizeRequestPath } from "../../lib/request-path";
import { checkStateChangingRequest } from "../security/same-origin";

/**
 * CSRF guard for state-changing `/api/*` requests (see `server/security/same-origin.ts`):
 * JSON bodies only, and a same-origin `Sec-Fetch-Site` or `Origin` unless the request
 * carries an `Authorization: Bearer` credential.
 *
 * Named `025-` so Nitro (which runs middleware in file-name order) refuses forged
 * requests before `03-rate-limit` charges anything to the victim's IP or account.
 */
export default defineEventHandler((event: H3Event) => {
	if (!normalizeRequestPath(event.path).startsWith("/api/")) return;

	const verdict = checkStateChangingRequest({
		method: event.node?.req?.method ?? event.method ?? "GET",
		header: (name) => getHeader(event, name),
	});
	if (verdict.ok) return;

	throw createError({
		statusCode: verdict.statusCode,
		statusMessage: verdict.statusMessage,
		message: verdict.message,
	});
});
