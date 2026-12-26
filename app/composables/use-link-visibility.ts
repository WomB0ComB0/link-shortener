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

import { type Ref, ref } from "vue";

/** The fields of an owner's link that a visibility change reads and writes. */
export interface VisibilityLink {
	readonly id: string;
	readonly shortUrl: string;
	readonly isPublic?: boolean;
}

/** What the server confirmed; `isPublic` is the stored value. */
export interface SavedVisibility {
	readonly isPublic?: boolean;
}

export type VisibilityResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly error: unknown };

/** Copy of `links` with `id`'s listing set to `isPublic`; other links untouched. */
export function withVisibility<T extends VisibilityLink>(
	links: readonly T[],
	id: string,
	isPublic: boolean,
): T[] {
	return links.map((link) =>
		link.id === id && link.isPublic !== isPublic ? { ...link, isPublic } : link,
	);
}

export interface LinkVisibilityOptions {
	/** Optional predicate reporting that another mutation is already in flight for `id`. */
	readonly isBusy?: (id: string) => boolean;
}

/**
 * Optimistic public-feed toggle for the owner's links: the card flips at once, the
 * server value wins when it answers, and a failure puts the previous value back and
 * sets `error` so the page can say what went wrong.
 *
 * `save` sends the change (for example `PATCH /api/links/update`). Changes to one
 * link are not overlapped: a second request for a busy link is ignored.
 */
export function useLinkVisibility<T extends VisibilityLink>(
	links: Ref<T[]>,
	save: (id: string, isPublic: boolean) => Promise<SavedVisibility | null | undefined>,
	options?: LinkVisibilityOptions,
) {
	const busyIds = ref<ReadonlySet<string>>(new Set());
	const error = ref("");

	const setBusy = (id: string, busy: boolean): void => {
		const next = new Set(busyIds.value);
		if (busy) next.add(id);
		else next.delete(id);
		busyIds.value = next;
	};

	async function setVisibility(
		id: string,
		isPublic: boolean,
	): Promise<VisibilityResult> {
		const link = links.value.find((candidate) => candidate.id === id);
		if (!link || busyIds.value.has(id) || options?.isBusy?.(id)) {
			return { ok: true };
		}

		const previous = link.isPublic === true;
		error.value = "";
		setBusy(id, true);
		links.value = withVisibility(links.value, id, isPublic);
		try {
			const saved = await save(id, isPublic);
			const stored =
				typeof saved?.isPublic === "boolean" ? saved.isPublic : isPublic;
			links.value = withVisibility(links.value, id, stored);
			return { ok: true };
		} catch (cause) {
			links.value = withVisibility(links.value, id, previous);
			const reason =
				cause instanceof Error && cause.message
					? cause.message
					: "Please try again.";
			error.value = `Could not ${isPublic ? "list" : "unlist"} /${link.shortUrl}: ${reason}`;
			return { ok: false, error: cause };
		} finally {
			setBusy(id, false);
		}
	}

	return { busyIds, error, setVisibility };
}
