import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	COLUMN_RECHECK_MS,
	isColumnKnownMissing,
	isMissingColumnError,
	resetSchemaCompat,
	withOptionalColumn,
	withoutLines,
} from "./schema-compat";

const missing = (field: string, type: string) =>
	new Error(`[GraphQL] field '${field}' not found in type: '${type}'`);

describe("missing-column detection", () => {
	it("recognizes Hasura's field-not-found answers for the column's table", () => {
		expect(
			isMissingColumnError(
				missing("session_version", "users"),
				"users.session_version",
			),
		).toBe(true);
		for (const type of [
			"short_links",
			"short_links_bool_exp",
			"short_links_insert_input",
			"short_links_set_input",
		]) {
			expect(
				isMissingColumnError(missing("is_public", type), "short_links.is_public"),
				type,
			).toBe(true);
		}
		// Older Hasura quotes the field with double quotes
		expect(
			isMissingColumnError(
				new Error(`field "is_public" not found in type: 'short_links'`),
				"short_links.is_public",
			),
		).toBe(true);
	});

	it("ignores other errors, fields and tables", () => {
		expect(isMissingColumnError(null, "users.session_version")).toBe(false);
		expect(
			isMissingColumnError(new Error("timeout"), "users.session_version"),
		).toBe(false);
		expect(
			isMissingColumnError(
				missing("clicks_aggregate", "short_links"),
				"short_links.is_public",
			),
		).toBe(false);
		expect(
			isMissingColumnError(missing("is_public", "users"), "short_links.is_public"),
		).toBe(false);
	});
});

describe("withOptionalColumn", () => {
	let logged: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		resetSchemaCompat();
		vi.useFakeTimers({ toFake: ["Date"] });
		logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
		vi.spyOn(console, "info").mockImplementation(() => undefined);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("uses the current query while the column exists", async () => {
		const current = vi.fn().mockResolvedValue({ data: { ok: 1 }, error: null });
		const legacy = vi.fn();

		await expect(
			withOptionalColumn("users.session_version", current, legacy),
		).resolves.toEqual({ data: { ok: 1 }, error: null, legacyUsed: false });
		expect(legacy).not.toHaveBeenCalled();
		expect(logged).not.toHaveBeenCalled();
	});

	it("falls back once the column is missing, logs the migration once, and retries later", async () => {
		const current = vi
			.fn()
			.mockResolvedValue({ data: null, error: missing("is_public", "short_links") });
		const legacy = vi.fn().mockResolvedValue({ data: { rows: [] }, error: null });

		await expect(
			withOptionalColumn("short_links.is_public", current, legacy),
		).resolves.toEqual({ data: { rows: [] }, error: null, legacyUsed: true });
		expect(isColumnKnownMissing("short_links.is_public")).toBe(true);
		expect(logged).toHaveBeenCalledTimes(1);
		expect(String(logged.mock.calls[0]?.[0])).toContain(
			"migrations/007_add_short_link_visibility.sql",
		);

		// Known missing: the legacy query runs directly
		await withOptionalColumn("short_links.is_public", current, legacy);
		expect(current).toHaveBeenCalledTimes(1);
		expect(legacy).toHaveBeenCalledTimes(2);

		// After the recheck window the current query is tried again
		vi.advanceTimersByTime(COLUMN_RECHECK_MS);
		current.mockResolvedValue({ data: { rows: [1] }, error: null });
		await expect(
			withOptionalColumn("short_links.is_public", current, legacy),
		).resolves.toMatchObject({ legacyUsed: false, data: { rows: [1] } });
		expect(isColumnKnownMissing("short_links.is_public")).toBe(false);
		expect(logged).toHaveBeenCalledTimes(1);
	});

	it("passes other errors through without falling back", async () => {
		const failure = new Error("connection refused");
		const legacy = vi.fn();

		await expect(
			withOptionalColumn(
				"users.session_version",
				async () => ({ data: null, error: failure }),
				legacy,
			),
		).resolves.toEqual({ data: null, error: failure, legacyUsed: false });
		expect(legacy).not.toHaveBeenCalled();
	});
});

describe("withoutLines", () => {
	const operation = `
  query Q {
    short_links(where: { is_public: { _eq: true } }) {
      id
      is_public
    }
  }
`;

	it("drops only whole matching lines, never a filter", () => {
		const legacy = withoutLines(operation, ["is_public"]);
		expect(legacy).toContain("where: { is_public: { _eq: true } }");
		expect(legacy).not.toMatch(/^\s*is_public\s*$/m);
		expect(legacy).toContain("      id");
	});

	it("refuses a line the operation does not have", () => {
		expect(() => withoutLines(operation, ["session_version"])).toThrow(
			/no line "session_version"/,
		);
	});
});
