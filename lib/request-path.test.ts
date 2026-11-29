import { describe, expect, it } from "vitest";
import { normalizeRequestPath } from "./request-path";

describe("normalizeRequestPath", () => {
	it("drops the query and trailing slashes", () => {
		expect(normalizeRequestPath("/api/links/create/")).toBe("/api/links/create");
		expect(normalizeRequestPath("/api/links/create///")).toBe("/api/links/create");
		expect(normalizeRequestPath("/api/links/create/?a=1")).toBe(
			"/api/links/create",
		);
		expect(normalizeRequestPath("/api/links/create?a=/b/")).toBe(
			"/api/links/create",
		);
	});

	it("collapses repeated slashes", () => {
		expect(normalizeRequestPath("//api//links///create")).toBe(
			"/api/links/create",
		);
	});

	it("maps empty and root paths to /", () => {
		expect(normalizeRequestPath("")).toBe("/");
		expect(normalizeRequestPath(undefined)).toBe("/");
		expect(normalizeRequestPath("/")).toBe("/");
		expect(normalizeRequestPath("///")).toBe("/");
		expect(normalizeRequestPath("/?x=1")).toBe("/");
	});
});
