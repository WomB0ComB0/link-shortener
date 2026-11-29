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

import { executeQuery } from "../utils/graphql";
import type { LinkHealthScope } from "./types";
import { normalizeLinkUrl, publicLinkUrl } from "./url";

const GET_PUBLIC_LINK_URLS = `
  query GetPublicLinkUrls($limit: Int!) {
    short_links(
      where: { is_active: { _eq: true }, is_public: { _eq: true } }
      order_by: { created_at: desc }
      limit: $limit
    ) {
      original_url
    }
  }
`;

const GET_ACTIVE_LINK_URLS = `
  query GetActiveLinkUrls($limit: Int!) {
    short_links(
      where: { is_active: { _eq: true } }
      order_by: { created_at: desc }
      limit: $limit
    ) {
      original_url
    }
  }
`;

const GET_USER_LINK_URLS = `
  query GetUserLinkUrls($userId: uuid!, $limit: Int!) {
    short_links(
      where: { user_id: { _eq: $userId }, is_active: { _eq: true } }
      order_by: { created_at: desc }
      limit: $limit
    ) {
      original_url
    }
  }
`;

const PUBLIC_LIMIT = 100;
const ALL_LIMIT = 500;

async function loadUrls(
	query: string,
	variables: Record<string, unknown>,
	toKey: (originalUrl: string) => string | null,
): Promise<string[]> {
	const { data, error } = await executeQuery<{
		short_links: Array<{ original_url: string }>;
	}>(query, variables);

	if (error || !data) {
		return [];
	}

	const urls: string[] = [];
	for (const row of data.short_links) {
		const key = toKey(row.original_url);
		if (key) urls.push(key);
	}
	return urls;
}

/**
 * Canonical destination URLs to probe for `scope`. Fixed collections only, never
 * caller-supplied URLs.
 * - `public`: active links their owners listed publicly, with query and fragment
 *   stripped (the same form `/api/links/public` shows)
 * - `all`: the newest active links of every user, for background probing; read back
 *   only per owner (`loadUserLinkCatalog`)
 */
export async function loadLinkCatalog(
	scope: LinkHealthScope,
): Promise<string[]> {
	return scope === "public"
		? loadUrls(GET_PUBLIC_LINK_URLS, { limit: PUBLIC_LIMIT }, (url) =>
				normalizeLinkUrl(publicLinkUrl(url)),
			)
		: loadUrls(GET_ACTIVE_LINK_URLS, { limit: ALL_LIMIT }, normalizeLinkUrl);
}

/** Canonical destination URLs of one user's active links (for their own health view). */
export async function loadUserLinkCatalog(userId: string): Promise<string[]> {
	return loadUrls(
		GET_USER_LINK_URLS,
		{ userId, limit: ALL_LIMIT },
		normalizeLinkUrl,
	);
}
