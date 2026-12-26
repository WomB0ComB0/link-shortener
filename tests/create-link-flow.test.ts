import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const createPageSource = readFileSync(
	resolve(__dirname, "../app/pages/create.vue"),
	"utf8",
);

describe("create.vue link creation & recent feed safety (TLA-ts regression)", () => {
	it("never retries non-idempotent POST /api/links/create", () => {
		const createCall = createPageSource.slice(
			createPageSource.indexOf('"/api/links/create"'),
			createPageSource.indexOf("result.value = response;"),
		);
		expect(createCall).toContain("retries: 0");
		expect(createCall).not.toContain("retries: 1");
		expect(createCall).not.toContain("retries: 2");
	});

	it("sequences fetchRecentLinks with recentFetchSeq and guards retrySessionCheck", () => {
		expect(createPageSource).toContain("let recentFetchSeq = 0;");
		expect(createPageSource).toContain("const seq = ++recentFetchSeq;");
		expect(createPageSource).toContain("if (seq !== recentFetchSeq) return;");
		expect(createPageSource).toContain("if (seq === recentFetchSeq) {");
		expect(createPageSource).toContain("if (retryingSession.value) return;");
	});
});
