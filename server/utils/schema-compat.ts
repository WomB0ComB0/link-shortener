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
 * Tolerance for code deployed before its database migrations.
 *
 * When Hasura answers that a column added by a migration does not exist yet, the
 * caller runs an older query without it, so sign-in and the link routes keep working
 * (with that feature off) instead of failing. The first such answer logs one line
 * naming the migration to apply; after that the older query runs directly, and the
 * full query is tried again every `COLUMN_RECHECK_MS`, so applying the migration
 * (and reloading the Hasura metadata) takes effect without a restart.
 */

/** Columns that newer code reads, with the migration that adds each one. */
const OPTIONAL_COLUMNS = {
	"users.session_version": {
		migration: "006_add_session_version.sql",
		impact: "sessions cannot be revoked until then",
	},
	"short_links.is_public": {
		migration: "007_add_short_link_visibility.sql",
		impact: "links cannot be listed publicly until then",
	},
} as const;

export type OptionalColumn = keyof typeof OPTIONAL_COLUMNS;

/** How long a missing column is assumed missing before the full query runs again. */
export const COLUMN_RECHECK_MS = 60_000;

export interface QueryResult<T> {
	readonly data: T | null;
	readonly error: Error | null;
}

const missingSince = new Map<OptionalColumn, number>();
const reported = new Set<OptionalColumn>();

/**
 * True when `error` is Hasura reporting that `column` is not in its schema, in a
 * selection (`'users'`) or an input or filter type (`'short_links_set_input'`).
 */
export function isMissingColumnError(
	error: Error | null | undefined,
	column: OptionalColumn,
): boolean {
	if (!error) return false;
	const [table, field] = column.split(".") as [string, string];
	return new RegExp(
		`field ['"]${field}['"] not found in type: ['"]${table}(?:_[a-z_]+)?['"]`,
	).test(error.message);
}

/** Record that `column` is missing, logging which migration to apply (once). */
export function reportMissingColumn(column: OptionalColumn): void {
	missingSince.set(column, Date.now());
	if (reported.has(column)) return;
	reported.add(column);
	const { migration, impact } = OPTIONAL_COLUMNS[column];
	console.error(
		`[schema] ${column} does not exist: apply migrations/${migration} and reload the Hasura metadata. Running without it; ${impact}.`,
	);
}

/** True while `column` was reported missing less than `COLUMN_RECHECK_MS` ago. */
export function isColumnKnownMissing(column: OptionalColumn): boolean {
	const since = missingSince.get(column);
	return since !== undefined && Date.now() - since < COLUMN_RECHECK_MS;
}

function reportColumnPresent(column: OptionalColumn): void {
	if (!missingSince.delete(column)) return;
	reported.delete(column);
	console.info(`[schema] ${column} is available again`);
}

/**
 * Run `current`, which needs `column`, or `legacy` (the same operation without it)
 * when Hasura says the column is missing. `legacyUsed` tells the caller which ran.
 */
export async function withOptionalColumn<T>(
	column: OptionalColumn,
	current: () => Promise<QueryResult<T>>,
	legacy: () => Promise<QueryResult<T>>,
): Promise<QueryResult<T> & { readonly legacyUsed: boolean }> {
	if (!isColumnKnownMissing(column)) {
		const result = await current();
		if (!isMissingColumnError(result.error, column)) {
			if (!result.error) reportColumnPresent(column);
			return { ...result, legacyUsed: false };
		}
		reportMissingColumn(column);
	}
	return { ...(await legacy()), legacyUsed: true };
}

/**
 * `operation` without the lines that are exactly one of `lines` (after trimming),
 * for example the `is_public` selection. Throws when one of them is absent, so the
 * older query cannot silently drift from the current one. Only whole lines match,
 * so a filter such as `is_public: { _eq: true }` is never removed by accident.
 */
export function withoutLines(
	operation: string,
	lines: readonly string[],
): string {
	const all = operation.split("\n");
	for (const line of lines) {
		if (!all.some((candidate) => candidate.trim() === line)) {
			throw new Error(`Operation has no line "${line}" to remove`);
		}
	}
	return all.filter((candidate) => !lines.includes(candidate.trim())).join("\n");
}

/** Forget what was learned about missing columns (tests). */
export function resetSchemaCompat(): void {
	missingSince.clear();
	reported.clear();
}
