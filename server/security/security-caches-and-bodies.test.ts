import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDomainIntel, clearDomainIntelCache } from "./domain-intel-checker";
import { checkThreatIntel, clearThreatIntelCache } from "./threat-intel-checker";

function trackedErrorResponse(status: number, onCancel: () => void): Response {
	return new Response(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("error body"));
				controller.close();
			},
			cancel: onCancel,
		}),
		{ status },
	);
}

describe("security checkers non-OK body cancellation (TLA-ts verified)", () => {
	const originalUrlhausKey = process.env.URLHAUS_AUTH_KEY;

	beforeEach(() => {
		clearThreatIntelCache();
		clearDomainIntelCache();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		if (originalUrlhausKey === undefined) {
			delete process.env.URLHAUS_AUTH_KEY;
		} else {
			process.env.URLHAUS_AUTH_KEY = originalUrlhausKey;
		}
	});

	it("cancels Cloudflare DoH and URLhaus response bodies on non-OK status", async () => {
		process.env.URLHAUS_AUTH_KEY = "test-key";
		const cancelledUrls: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request) => {
				const url = String(input);
				return trackedErrorResponse(503, () => {
					cancelledUrls.push(url);
				});
			}),
		);

		await checkThreatIntel("https://example.org/test", {
			skipCache: true,
			timeoutMs: 1000,
			domainResolvedInDns: false,
		});

		expect(cancelledUrls.some((u) => u.includes("security.cloudflare-dns.com"))).toBe(true);
		expect(cancelledUrls.some((u) => u.includes("urlhaus-api.abuse.ch"))).toBe(true);
	});

	it("cancels RDAP and DNSSEC DoH response bodies on non-OK status", async () => {
		const cancelledUrls: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: string | URL | Request) => {
				const url = String(input);
				return trackedErrorResponse(502, () => {
					cancelledUrls.push(url);
				});
			}),
		);

		await checkDomainIntel("example.org", { skipCache: true, timeoutMs: 1000 });

		expect(cancelledUrls.some((u) => u.includes("rdap.org"))).toBe(true);
		expect(cancelledUrls.some((u) => u.includes("cloudflare-dns.com"))).toBe(true);
	});
});
