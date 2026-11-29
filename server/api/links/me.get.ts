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

import { createError, defineEventHandler } from "h3";
import { GET_USER_LINKS } from "../../../lib/graphql/operations";
import { executeQuery } from "../../../server/utils/graphql";
import {
	withOptionalColumn,
	withoutLines,
} from "../../../server/utils/schema-compat";

const GET_USER_LINKS_FLAT = `
  query GetUserLinksFlat($userId: uuid!) {
    short_links(
      where: {user_id: {_eq: $userId}}
      order_by: {created_at: desc}
    ) {
      id
      short_url
      original_url
      custom_alias
      created_at
      is_active
      is_public
      expires_at
    }
  }
`;

// Before migration 007 there is no is_public: every link then reads as private
const GET_USER_LINKS_LEGACY = withoutLines(GET_USER_LINKS, ["is_public"]);
const GET_USER_LINKS_FLAT_LEGACY = withoutLines(GET_USER_LINKS_FLAT, [
	"is_public",
]);

interface UserLinkRow {
	id: string;
	short_url: string;
	original_url: string;
	custom_alias: string | null;
	created_at: string;
	is_active: boolean;
	is_public?: boolean;
	expires_at: string | null;
}

const GET_CLICKS_FOR_LINKS = `
  query GetClicksForLinks($ids: [uuid!]!) {
    clicks(where: {short_link_id: {_in: $ids}}) {
      short_link_id
    }
  }
`;

const isMissingRelationshipError = (error: unknown): boolean =>
	error instanceof Error && error.message.includes("clicks_aggregate");

export default defineEventHandler(async (event) => {
	// Set by the 04-auth middleware for a current session or a verified sk_ API key
	// (it counts wrong keys); this handler never reads credentials itself
	const userId = event.context?.user?.id;

	if (!userId) {
		throw createError({
			statusCode: 401,
			statusMessage: "Unauthorized",
			message: "Authentication required",
		});
	}

	type LinksWithCounts = {
		short_links: Array<
			UserLinkRow & { clicks_aggregate: { aggregate: { count: number } } }
		>;
	};
	const { data, error } = await withOptionalColumn(
		"short_links.is_public",
		() => executeQuery<LinksWithCounts>(GET_USER_LINKS, { userId }),
		() => executeQuery<LinksWithCounts>(GET_USER_LINKS_LEGACY, { userId }),
	);

	if (!error && data) {
		return data.short_links.map((link) => ({
			id: link.id,
			shortUrl: link.short_url,
			originalUrl: link.original_url,
			customAlias: link.custom_alias,
			createdAt: link.created_at,
			isActive: link.is_active,
			isPublic: link.is_public === true,
			expiresAt: link.expires_at,
			totalClicks: link.clicks_aggregate.aggregate.count,
		}));
	}

	if (!isMissingRelationshipError(error)) {
		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to fetch user links",
		});
	}

	type FlatLinks = { short_links: UserLinkRow[] };
	const { data: flatData, error: flatError } = await withOptionalColumn(
		"short_links.is_public",
		() => executeQuery<FlatLinks>(GET_USER_LINKS_FLAT, { userId }),
		() => executeQuery<FlatLinks>(GET_USER_LINKS_FLAT_LEGACY, { userId }),
	);

	if (flatError || !flatData) {
		throw createError({
			statusCode: 500,
			statusMessage: "Database Error",
			message: "Failed to fetch user links",
		});
	}

	const ids = flatData.short_links.map((l) => l.id);
	const counts = new Map<string, number>();

	if (ids.length > 0) {
		const { data: clicksData } = await executeQuery<{
			clicks: Array<{ short_link_id: string }>;
		}>(GET_CLICKS_FOR_LINKS, { ids });
		for (const click of clicksData?.clicks ?? []) {
			counts.set(click.short_link_id, (counts.get(click.short_link_id) ?? 0) + 1);
		}
	}

	return flatData.short_links.map((link) => ({
		id: link.id,
		shortUrl: link.short_url,
		originalUrl: link.original_url,
		customAlias: link.custom_alias,
		createdAt: link.created_at,
		isActive: link.is_active,
		isPublic: link.is_public === true,
		expiresAt: link.expires_at,
		totalClicks: counts.get(link.id) ?? 0,
	}));
});
