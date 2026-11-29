import { describe, expect, it } from "vitest";
import {
	hasReservedAliasPrefix,
	isReservedAlias,
	RESERVED_ALIASES,
} from "./index";

describe("reserved aliases", () => {
	it("reserves the paths Nuxt, Nitro, and the host serve internally", () => {
		for (const internal of [
			"__nuxt_error",
			"__nuxt_island",
			"__nuxt",
			"_nuxt",
			"_payload",
			"_fonts",
			"_ipx",
			"_vercel",
			"_nitro",
			"__nitro",
			"_openapi",
			"_scalar",
			"_swagger",
			".well-known",
		]) {
			expect(RESERVED_ALIASES.has(internal), internal).toBe(true);
			expect(isReservedAlias(internal), internal).toBe(true);
		}
	});

	it("reserves app pages and server routes", () => {
		for (const route of [
			"api",
			"auth",
			"create",
			"dashboard",
			"keys",
			"offline",
			"opengraph-image",
			"twitter-image",
		]) {
			expect(isReservedAlias(route), route).toBe(true);
		}
	});

	it("treats any leading underscore or dot as reserved, including unknown names", () => {
		expect(hasReservedAliasPrefix("_")).toBe(true);
		expect(hasReservedAliasPrefix("_anything")).toBe(true);
		expect(hasReservedAliasPrefix(".env")).toBe(true);
		expect(isReservedAlias("__some_future_internal")).toBe(true);
		expect(isReservedAlias("_x")).toBe(true);
	});

	it("matches reserved names case-insensitively", () => {
		expect(isReservedAlias("__NUXT_ERROR")).toBe(true);
		expect(isReservedAlias("Dashboard")).toBe(true);
		expect(isReservedAlias("API")).toBe(true);
	});

	it("leaves ordinary aliases and generated codes alone", () => {
		expect(isReservedAlias("my-custom_alias")).toBe(false);
		expect(isReservedAlias("launch_2026")).toBe(false);
		expect(isReservedAlias("aB92xK7")).toBe(false);
		expect(hasReservedAliasPrefix("a_b")).toBe(false);
	});
});
