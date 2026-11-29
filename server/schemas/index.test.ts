import { Schema as S } from "effect";
import { describe, expect, it } from "vitest";
import { validateAsync } from "../utils/validation";
import {
	ApiKeySchema,
	CreateShortLinkRequest,
	CustomAliasSchema,
	EmailSchema,
	PasswordSchema,
	ShortUrlCodeSchema,
	UpdateShortLinkRequest,
	UUIDSchema,
	UrlSchema,
	validateCustomAlias,
} from "./index";

describe("schema validation", () => {
	it("accepts only HTTP and HTTPS URLs", () => {
		expect(() => S.decodeSync(UrlSchema)("https://example.com")).not.toThrow();
		expect(() => S.decodeSync(UrlSchema)("ftp://example.com")).toThrow();
		expect(() => S.decodeSync(UrlSchema)("not a URL")).toThrow();
	});

	it("validates aliases and short codes", () => {
		expect(() => S.decodeSync(CustomAliasSchema)("my_alias-1")).not.toThrow();
		expect(() => S.decodeSync(CustomAliasSchema)("bad alias")).toThrow();
		expect(() => S.decodeSync(ShortUrlCodeSchema)("abc123")).not.toThrow();
		expect(() => S.decodeSync(ShortUrlCodeSchema)("abc12")).toThrow();
	});

	it("rejects aliases that start with an underscore or a dot", () => {
		for (const alias of ["__nuxt_error", "_nuxt", "_fonts", "_vercel", "_", "_x"]) {
			expect(() => S.decodeSync(CustomAliasSchema)(alias), alias).toThrow(
				"cannot start with an underscore or a dot",
			);
		}
		expect(() => S.decodeSync(CustomAliasSchema)(".well-known")).toThrow();
		expect(() => S.decodeSync(CustomAliasSchema)("a_b")).not.toThrow();
	});

	it("keeps the charset message for aliases with invalid characters", () => {
		expect(() => S.decodeSync(CustomAliasSchema)("_bad alias")).toThrow(
			"contain only letters, numbers, hyphens, and underscores",
		);
	});

	it("rejects a reserved alias in create requests and drops alias fields from updates", async () => {
		await expect(
			validateAsync(CreateShortLinkRequest, {
				originalUrl: "https://example.com/page",
				customAlias: "__nuxt_error",
			}),
		).rejects.toMatchObject({ statusCode: 400 });

		// Updates cannot change a link's alias or code at all
		const update = await validateAsync(UpdateShortLinkRequest, {
			id: "550e8400-e29b-41d4-a716-446655440010",
			customAlias: "__nuxt_error",
			shortUrl: "__nuxt_error",
			isActive: true,
		});
		expect(update).not.toHaveProperty("customAlias");
		expect(update).not.toHaveProperty("shortUrl");
	});

	it("validateCustomAlias refuses prefixed and reserved names", () => {
		expect(validateCustomAlias("my-alias")).toBe(true);
		expect(validateCustomAlias("__nuxt_error")).toBe(false);
		expect(validateCustomAlias("_fonts")).toBe(false);
		expect(validateCustomAlias("dashboard")).toBe(false);
		expect(validateCustomAlias("API")).toBe(false);
	});

	it("validates UUID, email, password, and API-key formats", () => {
		expect(() =>
			S.decodeSync(UUIDSchema)("550e8400-e29b-41d4-a716-446655440000"),
		).not.toThrow();
		expect(() => S.decodeSync(UUIDSchema)("550e8400-e29b-11d4-a716-446655440000")).toThrow();
		expect(() => S.decodeSync(EmailSchema)("user@example.com")).not.toThrow();
		expect(() => S.decodeSync(EmailSchema)("user@localhost")).toThrow();
		expect(() => S.decodeSync(PasswordSchema)("StrongPassword1")).not.toThrow();
		expect(() => S.decodeSync(PasswordSchema)("StrongPass1")).toThrow();
		expect(() => S.decodeSync(PasswordSchema)("lowercase1")).toThrow();
		expect(() => S.decodeSync(ApiKeySchema)("sk_" + "a".repeat(43))).not.toThrow();
		expect(() => S.decodeSync(ApiKeySchema)("sk_short")).toThrow();
	});
});
