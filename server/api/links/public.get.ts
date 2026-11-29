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
 * Public link feed (`GET /api/links/public`), shown on the home and create pages.
 *
 * Lists only active links whose owners opted in (`is_public`), and shows their
 * destinations without query string, fragment or credentials, which often carry
 * share tokens. Before migration 007 adds `is_public`, the feed is empty.
 */

import { defineEventHandler, getQuery } from "h3";
import { publicLinkUrl } from "../../../server/link-health/url";
import { executeQuery } from "../../../server/utils/graphql";
import {
	isMissingColumnError,
	reportMissingColumn,
} from "../../../server/utils/schema-compat";

const PUBLIC_FEED_FILTER = "{is_active: {_eq: true}, is_public: {_eq: true}}";

const GET_PUBLIC_LINKS = `
  query GetPublicLinks($limit: Int!) {
    short_links(
      where: ${PUBLIC_FEED_FILTER}
      order_by: {created_at: desc}
      limit: $limit
    ) {
      id
      short_url
      original_url
      custom_alias
      created_at
      clicks_aggregate {
        aggregate {
          count
        }
      }
    }
  }
`;

const GET_PUBLIC_LINKS_FLAT = `
  query GetPublicLinksFlat($limit: Int!) {
    short_links(
      where: ${PUBLIC_FEED_FILTER}
      order_by: {created_at: desc}
      limit: $limit
    ) {
      id
      short_url
      original_url
      custom_alias
      created_at
    }
  }
`;

const GET_CLICKS_FOR_LINKS = `
  query GetClicksForLinks($ids: [uuid!]!) {
    clicks(where: {short_link_id: {_in: $ids}}) {
      short_link_id
    }
  }
`;

const isMissingRelationshipError = (error: unknown): boolean =>
	error instanceof Error && error.message.includes("clicks_aggregate");

interface PublicLinkRow {
	readonly id: string;
	readonly short_url: string;
	readonly original_url: string;
	readonly custom_alias: string | null;
	readonly created_at: string;
}

/** Public shape of a feed entry; links whose destination cannot be parsed are left out. */
function toPublicLinks(
	rows: readonly PublicLinkRow[],
	clicksOf: (row: PublicLinkRow) => number,
) {
	return rows.flatMap((link) => {
		const originalUrl = publicLinkUrl(link.original_url);
		return originalUrl
			? [
					{
						id: link.id,
						shortUrl: link.short_url,
						originalUrl,
						customAlias: link.custom_alias,
						createdAt: link.created_at,
						totalClicks: clicksOf(link),
					},
				]
			: [];
	});
}

const MIN_PUBLIC_LIMIT = 1;
const DEFAULT_PUBLIC_LIMIT = 12;
const MAX_PUBLIC_LIMIT = 50;

export default defineEventHandler(async (event) => {
	const query = getQuery(event);
	const rawLimit = Number(query.limit);
	const limit =
		Number.isFinite(rawLimit) && rawLimit > 0
			? Math.min(Math.max(Math.trunc(rawLimit), MIN_PUBLIC_LIMIT), MAX_PUBLIC_LIMIT)
			: DEFAULT_PUBLIC_LIMIT;

	const { data, error } = await executeQuery<{
		short_links: Array<
			PublicLinkRow & {
				clicks_aggregate: {
					aggregate: {
						count: number;
					};
				};
			}
		>;
	}>(GET_PUBLIC_LINKS, { limit });

	if (!error && data) {
		const clicks = new Map(
			data.short_links.map((link) => [
				link.id,
				link.clicks_aggregate.aggregate.count,
			]),
		);
		return toPublicLinks(data.short_links, (link) => clicks.get(link.id) ?? 0);
	}

	if (!isMissingRelationshipError(error)) {
		if (isMissingColumnError(error, "short_links.is_public")) {
			reportMissingColumn("short_links.is_public");
		}
		return [];
	}

	const { data: flatData, error: flatError } = await executeQuery<{
		short_links: PublicLinkRow[];
	}>(GET_PUBLIC_LINKS_FLAT, { limit });

	if (flatError || !flatData) {
		return [];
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

	return toPublicLinks(flatData.short_links, (link) => counts.get(link.id) ?? 0);
});
