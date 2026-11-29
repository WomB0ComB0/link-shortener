import { describe, expect, it } from "vitest";
import {
	generateApiKey,
	generateShortCode,
	isValidAlias,
	isValidEmail,
	isValidUrl,
	isValidUUID,
} from "./helpers";

describe("server helpers", () => {
	it("generates short codes with the requested format", () => {
		const code = generateShortCode(12);

		expect(code).toMatch(/^[a-zA-Z0-9]{12}$/);
	});

	it("generates API keys with the documented format", () => {
		expect(generateApiKey()).toMatch(/^sk_[A-Za-z0-9_-]{43}$/);
	});

	it("delegates validation to the shared schemas", () => {
		expect(isValidUrl("https://example.com/path")).toBe(true);
		expect(isValidUrl("javascript:alert(1)")).toBe(false);
		expect(isValidAlias("my-link_1")).toBe(true);
		expect(isValidAlias("bad alias")).toBe(false);
		expect(isValidEmail("user@example.com")).toBe(true);
		expect(isValidEmail("not-an-email")).toBe(false);
		expect(isValidUUID("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
		expect(isValidUUID("not-a-uuid")).toBe(false);
	});
});
