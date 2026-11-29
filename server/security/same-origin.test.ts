import { describe, expect, it } from "vitest";
import { checkStateChangingRequest, isJsonContentType } from "./same-origin";

function request(method: string, headers: Record<string, string> = {}) {
	const lower = Object.fromEntries(
		Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
	);
	return { method, header: (name: string) => lower[name] };
}

const JSON_SAME_ORIGIN = {
	host: "links.mikeodnis.dev",
	"content-type": "application/json",
	"content-length": "42",
	"sec-fetch-site": "same-origin",
	origin: "https://links.mikeodnis.dev",
};

describe("isJsonContentType", () => {
	it("accepts JSON media types with parameters", () => {
		expect(isJsonContentType("application/json")).toBe(true);
		expect(isJsonContentType("Application/JSON; charset=utf-8")).toBe(true);
		expect(isJsonContentType("application/merge-patch+json")).toBe(true);
	});

	it("rejects form, multipart, text and missing types", () => {
		expect(isJsonContentType("application/x-www-form-urlencoded")).toBe(false);
		expect(isJsonContentType("multipart/form-data; boundary=x")).toBe(false);
		expect(isJsonContentType("text/plain")).toBe(false);
		expect(isJsonContentType("application/jsonp")).toBe(false);
		expect(isJsonContentType(undefined)).toBe(false);
	});
});

describe("checkStateChangingRequest", () => {
	it("lets reads through untouched", () => {
		for (const method of ["GET", "HEAD", "OPTIONS"]) {
			expect(
				checkStateChangingRequest(
					request(method, { "sec-fetch-site": "cross-site" }),
				),
			).toEqual({ ok: true });
		}
	});

	it("accepts same-origin JSON requests from the app", () => {
		for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"]) {
			expect(checkStateChangingRequest(request(method, JSON_SAME_ORIGIN))).toEqual({
				ok: true,
			});
		}
	});

	it("refuses form, multipart and text bodies with 415, even same-origin", () => {
		for (const contentType of [
			"application/x-www-form-urlencoded",
			"multipart/form-data; boundary=----x",
			"text/plain;charset=UTF-8",
		]) {
			expect(
				checkStateChangingRequest(
					request("POST", { ...JSON_SAME_ORIGIN, "content-type": contentType }),
				),
			).toMatchObject({ ok: false, statusCode: 415 });
		}
	});

	it("refuses a body without a content type, but allows an empty bodiless request", () => {
		const { "content-type": _omit, ...noType } = JSON_SAME_ORIGIN;
		expect(checkStateChangingRequest(request("POST", noType))).toMatchObject({
			ok: false,
			statusCode: 415,
		});
		expect(
			checkStateChangingRequest(
				request("POST", { ...noType, "content-length": "0" }),
			),
		).toEqual({ ok: true });
		const { "content-length": _len, ...chunked } = noType;
		expect(
			checkStateChangingRequest(
				request("POST", { ...chunked, "transfer-encoding": "chunked" }),
			),
		).toMatchObject({ statusCode: 415 });
	});

	it("refuses cross-site and same-site requests with 403, login and register included", () => {
		for (const site of ["cross-site", "same-site", "none"]) {
			expect(
				checkStateChangingRequest(
					request("POST", { ...JSON_SAME_ORIGIN, "sec-fetch-site": site }),
				),
			).toMatchObject({ ok: false, statusCode: 403 });
		}
	});

	it("falls back to the Origin header when Sec-Fetch-Site is missing", () => {
		const { "sec-fetch-site": _site, ...legacy } = JSON_SAME_ORIGIN;
		expect(checkStateChangingRequest(request("POST", legacy))).toEqual({
			ok: true,
		});
		for (const origin of [
			"https://evil.example",
			"https://sub.links.mikeodnis.dev",
			"https://links.mikeodnis.dev.evil.example",
			"null",
			"not a url",
		]) {
			expect(
				checkStateChangingRequest(request("POST", { ...legacy, origin })),
			).toMatchObject({ ok: false, statusCode: 403 });
		}
	});

	it("matches the Origin against X-Forwarded-Host behind a proxy", () => {
		expect(
			checkStateChangingRequest(
				request("POST", {
					host: "app:3000",
					"x-forwarded-host": "links.mikeodnis.dev",
					origin: "https://links.mikeodnis.dev",
					"content-type": "application/json",
				}),
			),
		).toEqual({ ok: true });
	});

	it("refuses requests with neither Sec-Fetch-Site nor Origin", () => {
		expect(
			checkStateChangingRequest(
				request("POST", {
					host: "links.mikeodnis.dev",
					"content-type": "application/json",
				}),
			),
		).toMatchObject({ ok: false, statusCode: 403 });
	});

	it("checks the origin of requests authorized by any scheme but Bearer", () => {
		for (const authorization of [
			`Basic ${Buffer.from("u:p").toString("base64")}`,
			"Negotiate abc",
			"bearer lowercase-scheme",
			"Bearer ",
		]) {
			expect(
				checkStateChangingRequest(
					request("POST", {
						host: "links.mikeodnis.dev",
						"content-type": "application/json",
						authorization,
					}),
				),
			).toMatchObject({ ok: false, statusCode: 403 });
		}
	});

	it("lets requests with a Bearer credential skip the origin check", () => {
		expect(
			checkStateChangingRequest(
				request("POST", {
					host: "links.mikeodnis.dev",
					"content-type": "application/json",
					authorization: `Bearer sk_${"x".repeat(43)}`,
				}),
			),
		).toEqual({ ok: true });
		// ...but never the JSON-only rule
		expect(
			checkStateChangingRequest(
				request("POST", {
					"content-type": "text/plain",
					authorization: `Bearer sk_${"x".repeat(43)}`,
				}),
			),
		).toMatchObject({ statusCode: 415 });
	});
});
