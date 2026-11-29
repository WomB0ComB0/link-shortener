import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(join(root, file), "utf8");

describe("runtime config exposure", () => {
	it("ships no Firebase web config in the public runtime config", () => {
		// Public runtime config is serialized into every HTML page
		expect(read("nuxt.config.ts")).not.toMatch(/FB_[A-Z_]+/);
		expect(read(".env.example")).not.toMatch(/NUXT_PUBLIC_FB_/);
		expect(read("env.d.ts")).not.toMatch(/NUXT_PUBLIC_FB_/);
	});
});
