import { afterEach, describe, expect, it, vi } from "vitest";
import { getClientIP, getIpLocation, resolveTrustedProxy } from "./get-ip";

function eventWithHeaders(
	headers: Record<string, string>,
	remoteAddress?: string,
) {
	return {
		headers: new Headers(headers),
		node: remoteAddress ? { req: { socket: { remoteAddress } } } : undefined,
	} as never;
}

// Every header a client might send to pose as another IP
const SPOOFED = {
	"x-vercel-forwarded-for": "198.51.100.10",
	"x-real-ip": "203.0.113.2",
	"cf-connecting-ip": "203.0.113.1",
	"x-forwarded-for": "203.0.113.3, 10.0.0.1",
};

describe("trusted proxy resolution", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("uses TRUSTED_PROXY when set, case-insensitively", () => {
		expect(resolveTrustedProxy({ TRUSTED_PROXY: "cloudflare" })).toBe(
			"cloudflare",
		);
		expect(resolveTrustedProxy({ TRUSTED_PROXY: " Traefik " })).toBe("traefik");
		expect(resolveTrustedProxy({ TRUSTED_PROXY: "none", VERCEL: "1" })).toBe(
			"none",
		);
	});

	it("treats an unknown TRUSTED_PROXY value as no trusted proxy", () => {
		expect(resolveTrustedProxy({ TRUSTED_PROXY: "nginx", VERCEL: "1" })).toBe(
			"none",
		);
	});

	it("defaults to vercel on a Vercel runtime or build, and to none elsewhere", () => {
		expect(resolveTrustedProxy({ VERCEL: "1" }, {})).toBe("vercel");
		expect(resolveTrustedProxy({}, { preset: "vercel" })).toBe("vercel");
		expect(resolveTrustedProxy({}, { preset: "node-server" })).toBe("none");
		expect(resolveTrustedProxy({}, {})).toBe("none");
		// Outside a Nitro build (as here) nothing is known about the target
		expect(resolveTrustedProxy({})).toBe("none");
	});

	it("reads the dev server's own proxy in nuxt dev unless configured otherwise", () => {
		expect(resolveTrustedProxy({}, { dev: true, preset: "nitro-dev" })).toBe(
			"nitro-dev",
		);
		expect(
			resolveTrustedProxy({ TRUSTED_PROXY: "none" }, { dev: true }),
		).toBe("none");
		// Never selectable at runtime
		expect(resolveTrustedProxy({ TRUSTED_PROXY: "nitro-dev" }, {})).toBe("none");
	});

	it("reads process.env by default", () => {
		vi.stubEnv("TRUSTED_PROXY", "traefik");
		expect(resolveTrustedProxy()).toBe("traefik");
	});
});

describe("client IP helpers", () => {
	it("trusts only Vercel's headers behind Vercel", () => {
		expect(getClientIP(eventWithHeaders(SPOOFED), "vercel")).toBe(
			"198.51.100.10",
		);
		expect(
			getClientIP(
				eventWithHeaders({
					"x-real-ip": "203.0.113.2",
					"cf-connecting-ip": "127.0.0.1",
				}),
				"vercel",
			),
		).toBe("203.0.113.2");
		expect(
			getClientIP(
				eventWithHeaders({ "x-forwarded-for": "203.0.113.3, 10.0.0.1" }),
				"vercel",
			),
		).toBe("203.0.113.3");
		expect(
			getClientIP(eventWithHeaders({ "cf-connecting-ip": "203.0.113.1" }, "10.0.0.9"), "vercel"),
		).toBe("10.0.0.9");
	});

	it("trusts only cf-connecting-ip behind Cloudflare", () => {
		expect(getClientIP(eventWithHeaders(SPOOFED), "cloudflare")).toBe(
			"203.0.113.1",
		);
		expect(
			getClientIP(
				eventWithHeaders({ "x-vercel-forwarded-for": "198.51.100.10" }, "10.0.0.7"),
				"cloudflare",
			),
		).toBe("10.0.0.7");
	});

	it("trusts only x-real-ip behind Traefik and ignores spoofable platform headers", () => {
		expect(getClientIP(eventWithHeaders(SPOOFED), "traefik")).toBe(
			"203.0.113.2",
		);
		expect(
			getClientIP(
				eventWithHeaders(
					{
						"x-vercel-forwarded-for": "198.51.100.10",
						"cf-connecting-ip": "203.0.113.1",
					},
					"172.18.0.2",
				),
				"traefik",
			),
		).toBe("172.18.0.2");
	});

	it("takes the last x-forwarded-for entry from the dev server's proxy", () => {
		expect(
			getClientIP(
				eventWithHeaders({ "x-forwarded-for": "203.0.113.9, 127.0.0.1" }),
				"nitro-dev",
			),
		).toBe("127.0.0.1");
		expect(
			getClientIP(eventWithHeaders({ "x-real-ip": "203.0.113.2" }, "::1"), "nitro-dev"),
		).toBe("::1");
	});

	it("uses only the socket address without a trusted proxy", () => {
		expect(getClientIP(eventWithHeaders(SPOOFED, "198.51.100.55"), "none")).toBe(
			"198.51.100.55",
		);
		expect(getClientIP(eventWithHeaders(SPOOFED), "none")).toBe("");
	});

	it("falls back to socket remoteAddress or empty string (never 127.0.0.1 loopback bypass)", async () => {
		expect(getClientIP(eventWithHeaders({}, "198.51.100.55"), "vercel")).toBe(
			"198.51.100.55",
		);
		expect(getClientIP(eventWithHeaders({}), "vercel")).toBe("");
		await expect(getIpLocation("203.0.113.1")).resolves.toEqual({});
	});
});
