import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { checkMalware } = vi.hoisted(() => ({ checkMalware: vi.fn() }));

vi.mock("./malware-checker", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./malware-checker")>();
	return { ...actual, checkMalware };
});

import { MalwareCheckResult } from "./malware-checker";
import {
	clearVerificationCache,
	getCacheStats,
	isSafeBrowsingRequired,
	SAFE_BROWSING_UNAVAILABLE,
	verifyLink,
} from "./verification-pipeline";

// Everything but the Safe Browsing stage is skipped
const ONLY_MALWARE = {
	skipDns: true,
	skipSsl: true,
	skipRedirects: true,
	skipPhishing: true,
	skipThreatIntel: true,
	skipDomainIntel: true,
	skipHttpSecurity: true,
	skipCache: true,
} as const;

function lookupFailed(url: string) {
	return new MalwareCheckResult({
		isSafe: false,
		url,
		threats: [],
		checkedBy: ["Google Safe Browsing"],
		errors: ["Safe Browsing API rate limit exceeded"],
		warnings: [],
		checkTime: 1,
	});
}

describe("Safe Browsing failure policy", () => {
	beforeEach(() => {
		clearVerificationCache();
		checkMalware.mockReset();
		checkMalware.mockImplementation(async (url: string) => lookupFailed(url));
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("requires Safe Browsing only when explicitly turned on", () => {
		expect(isSafeBrowsingRequired({})).toBe(false);
		expect(isSafeBrowsingRequired({ SECURITY_REQUIRE_SAFE_BROWSING: "" })).toBe(
			false,
		);
		expect(
			isSafeBrowsingRequired({ SECURITY_REQUIRE_SAFE_BROWSING: "false" }),
		).toBe(false);
		expect(
			isSafeBrowsingRequired({ SECURITY_REQUIRE_SAFE_BROWSING: " TRUE " }),
		).toBe(true);
	});

	it("passes a URL on the remaining checks, flagged and logged, when the lookup fails", async () => {
		vi.stubEnv("SECURITY_REQUIRE_SAFE_BROWSING", undefined);
		const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

		try {
			const result = await verifyLink("https://example.com/page?t=1", ONLY_MALWARE);

			expect(checkMalware).toHaveBeenCalledTimes(1);
			expect(result.isVerified).toBe(true);
			expect(result.summary.totalErrors).toBe(0);
			expect(result.summary.totalWarnings).toBeGreaterThan(0);
			expect(result.summary.degradedChecks).toEqual([SAFE_BROWSING_UNAVAILABLE]);
			expect(logged).toHaveBeenCalledTimes(1);
			const line = JSON.stringify(logged.mock.calls[0]);
			expect(line).toContain("[security] Safe Browsing unavailable");
			// The URL (and any token in it) stays out of the log
			expect(line).not.toContain("example.com");
		} finally {
			logged.mockRestore();
		}
	});

	it("blocks a URL when the lookup fails and Safe Browsing is required", async () => {
		vi.stubEnv("SECURITY_REQUIRE_SAFE_BROWSING", "true");

		const result = await verifyLink("https://example.com/page", ONLY_MALWARE);

		expect(result.isVerified).toBe(false);
		expect(result.summary.totalErrors).toBeGreaterThan(0);
		expect(result.summary.degradedChecks).toBeUndefined();
	});

	it("keeps a result without Safe Browsing only briefly, then looks it up again", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const { skipCache: _skip, ...cached } = ONLY_MALWARE;
			await verifyLink("https://example.com/retry", cached);
			await verifyLink("https://example.com/retry", cached);
			expect(checkMalware).toHaveBeenCalledTimes(1);

			checkMalware.mockImplementation(
				async (url: string) =>
					new MalwareCheckResult({
						isSafe: true,
						url,
						threats: [],
						checkedBy: ["Google Safe Browsing"],
						errors: [],
						warnings: [],
						checkTime: 1,
					}),
			);
			vi.advanceTimersByTime(61_000);
			const fresh = await verifyLink("https://example.com/retry", cached);
			expect(checkMalware).toHaveBeenCalledTimes(2);
			expect(fresh.summary.degradedChecks).toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("caches URLs that differ only by fragment under one entry", async () => {
		const { skipCache: _skip, ...cached } = ONLY_MALWARE;

		await verifyLink("https://example.com/doc#one", cached);
		const second = await verifyLink("https://example.com/doc#two", cached);

		expect(second.metadata.cached).toBe(true);
		expect(checkMalware).toHaveBeenCalledTimes(1);
		expect(getCacheStats().keys).toBe(1);
	});
});
