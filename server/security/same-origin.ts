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
 * Cross-site request forgery guard for state-changing API requests.
 *
 * 1. The body must be JSON. HTML forms and other CORS "simple" requests can only
 *    send form, multipart or text bodies, so they are refused with `415`.
 * 2. Without an `Authorization: Bearer <token>` header the request must come from
 *    this origin: `Sec-Fetch-Site: same-origin`, or (for browsers that do not send
 *    it) an `Origin` whose host is the request host. Anything else gets `403`. This
 *    covers login and register too, which closes login CSRF.
 *
 * Requests with a Bearer credential (`sk_` API keys, session Bearer tokens) skip the
 * origin check: a cross-site page cannot attach that header, since the API answers
 * no CORS preflight. Other schemes (Basic, Negotiate) do not, because browsers can
 * send them on their own. And when a Bearer header is present, session auth never
 * falls back to the cookie (`readSessionClaim`), so a request that skipped the check
 * is authenticated by that Bearer credential or not at all.
 */

import { bearerToken } from "../utils/bearer-token";

export const STATE_CHANGING_METHODS: ReadonlySet<string> = new Set([
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
]);

export interface RequestFacts {
	readonly method: string;
	/** Header lookup by lower-case name. */
	readonly header: (name: string) => string | undefined;
}

export type SameOriginVerdict =
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly statusCode: 403 | 415;
			readonly statusMessage: string;
			readonly message: string;
	  };

const OK: SameOriginVerdict = { ok: true };

const NOT_JSON: SameOriginVerdict = {
	ok: false,
	statusCode: 415,
	statusMessage: "Unsupported Media Type",
	message: "Send the request body as application/json",
};

const CROSS_SITE: SameOriginVerdict = {
	ok: false,
	statusCode: 403,
	statusMessage: "Forbidden",
	message:
		"Cross-site request blocked: send it from this site, or authenticate with an sk_ API key",
};

const JSON_MEDIA_TYPE = /^application\/(?:[\w.+-]+\+)?json$/i;

/** True for `application/json` and `application/<subtype>+json`, with any parameters. */
export function isJsonContentType(value: string | undefined): boolean {
	const mediaType = value?.split(";")[0]?.trim() ?? "";
	return JSON_MEDIA_TYPE.test(mediaType);
}

function hasBody(header: RequestFacts["header"]): boolean {
	const length = Number(header("content-length") ?? 0);
	return length > 0 || header("transfer-encoding") !== undefined;
}

/** Hosts this request was addressed to (Host, plus X-Forwarded-Host behind a proxy). */
function requestHosts(header: RequestFacts["header"]): string[] {
	return [header("host"), header("x-forwarded-host")?.split(",")[0]]
		.map((host) => host?.trim().toLowerCase())
		.filter((host): host is string => Boolean(host));
}

function isSameOrigin(header: RequestFacts["header"]): boolean {
	// Browsers set Sec-Fetch-Site themselves; page scripts cannot forge it
	const site = header("sec-fetch-site")?.trim().toLowerCase();
	if (site) return site === "same-origin";

	const origin = header("origin")?.trim();
	if (!origin || origin === "null") return false;
	let originHost: string;
	try {
		originHost = new URL(origin).host.toLowerCase();
	} catch {
		return false;
	}
	return requestHosts(header).includes(originHost);
}

/** Verdict for one API request; anything but POST, PUT, PATCH and DELETE passes. */
export function checkStateChangingRequest(
	request: RequestFacts,
): SameOriginVerdict {
	if (!STATE_CHANGING_METHODS.has(request.method.toUpperCase())) return OK;

	const contentType = request.header("content-type");
	if (contentType ? !isJsonContentType(contentType) : hasBody(request.header)) {
		return NOT_JSON;
	}

	if (bearerToken(request.header("authorization"))) return OK;
	return isSameOrigin(request.header) ? OK : CROSS_SITE;
}
