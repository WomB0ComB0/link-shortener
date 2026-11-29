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

	it("requires Safe Browsing unless explicitly turned off", () => {
		expect(isSafeBrowsingRequired({})).toBe(true);
		expect(isSafeBrowsingRequired({ SECURITY_REQUIRE_SAFE_BROWSING: "true" })).toBe(
			true,
		);
		expect(isSafeBrowsingRequired({ SECURITY_REQUIRE_SAFE_BROWSING: "" })).toBe(
			true,
		);
		expect(
			isSafeBrowsingRequired({ SECURITY_REQUIRE_SAFE_BROWSING: " FALSE " }),
		).toBe(false);
	});

	it("blocks a URL when the lookup fails and the variable is unset", async () => {
		vi.stubEnv("SECURITY_REQUIRE_SAFE_BROWSING", undefined);

		const result = await verifyLink("https://example.com/page", ONLY_MALWARE);

		expect(checkMalware).toHaveBeenCalledTimes(1);
		expect(result.isVerified).toBe(false);
		expect(result.summary.totalErrors).toBeGreaterThan(0);
	});

	it("downgrades lookup failures to warnings only when set to false", async () => {
		vi.stubEnv("SECURITY_REQUIRE_SAFE_BROWSING", "false");

		const result = await verifyLink("https://example.com/page", ONLY_MALWARE);

		expect(result.isVerified).toBe(true);
		expect(result.summary.totalErrors).toBe(0);
		expect(
			result.checks.malwareCheck.errors.length +
				result.summary.totalWarnings,
		).toBeGreaterThan(0);
	});

	it("caches URLs that differ only by fragment under one entry", async () => {
		vi.stubEnv("SECURITY_REQUIRE_SAFE_BROWSING", "false");
		const { skipCache: _skip, ...cached } = ONLY_MALWARE;

		await verifyLink("https://example.com/doc#one", cached);
		const second = await verifyLink("https://example.com/doc#two", cached);

		expect(second.metadata.cached).toBe(true);
		expect(checkMalware).toHaveBeenCalledTimes(1);
		expect(getCacheStats().keys).toBe(1);
	});
});
