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

export interface PageCard {
	readonly title: string;
	readonly description: string;
}

/**
 * Title and description of every page that uses a dynamic `/api/og` card.
 *
 * Pages pass these to `usePageSeo`, and `/api/og` renders only these cards (looked
 * up by title), so the endpoint cannot be used to mint branded images with
 * arbitrary text. Add a page here before giving it a page card.
 */
export const PAGE_CARDS = {
	auth: {
		title: "Sign In",
		description:
			"Sign in or create an account to manage short links, custom aliases, and API keys.",
	},
	create: {
		title: "Create Short Link",
		description:
			"Shorten and security-verify a destination URL with 6-stage phishing, malware, SSL, and DNS checks.",
	},
	dashboard: {
		title: "Dashboard",
		description:
			"Manage your short links, monitor destination health, and inspect click analytics.",
	},
	keys: {
		title: "API Keys",
		description:
			"Mint and revoke hashed sk_ API keys for programmatic link shortening on links.mikeodnis.dev.",
	},
	offline: {
		title: "Offline",
		description: "You are currently offline.",
	},
} as const satisfies Record<string, PageCard>;

/** The registered card whose title matches exactly, or `null`. */
export function findPageCard(title: string): PageCard | null {
	return (
		Object.values(PAGE_CARDS).find((card) => card.title === title) ?? null
	);
}
