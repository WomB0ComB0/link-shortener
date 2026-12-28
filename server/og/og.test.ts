import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PWA_MANIFEST, THEME_COLOR } from "../../app/config/pwa";
import { PAGE_CARDS } from "../../app/constants/page-cards";
import { buildOgImageUrl } from "../../app/composables/use-page-seo";
import { createPageCard, createSiteCard } from "./cards";
import { OG_IMAGE_SIZE, SITE_TAGLINE } from "./constants";
import { clearOgRenderCache, renderCardCached, renderOgPng } from "./render";
import { clipText, fitDescription, fitTitle, readPageCard } from "./text";

function readPngDimensions(png: Uint8Array): { width: number; height: number } {
	// PNG signature: 89 50 4E 47 0D 0A 1A 0A; IHDR width at bytes 16..19, height at 20..23
	const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
	for (let i = 0; i < sig.length; i++) {
		expect(png[i]).toBe(sig[i]);
	}
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	return {
		width: view.getUint32(16, false),
		height: view.getUint32(20, false),
	};
}

describe("Dynamic OpenGraph cards & Live Console PWA manifest", () => {
	it("fits and clips page titles and descriptions safely", () => {
		expect(fitTitle("Dashboard")).toEqual({ text: "Dashboard", fontSize: 104 });
		expect(fitTitle("Create Short Link")).toEqual({
			text: "Create Short Link",
			fontSize: 80,
		});
		const longTitle = fitTitle(
			"A very long page heading that needs to step down to the smallest title font size safely",
		);
		expect(longTitle.fontSize).toBe(64);
		expect(longTitle.text.length).toBeLessThanOrEqual(80);
		expect(longTitle.text.endsWith("…")).toBe(true);

		const longDesc = "word ".repeat(50).trim();
		expect(fitDescription(longDesc, longTitle).length).toBeLessThanOrEqual(110);
		expect(clipText("short text", 50)).toBe("short text");

		expect(readPageCard(new URLSearchParams())).toBeNull();
		expect(readPageCard(new URLSearchParams("title=   \n\t  "))).toBeNull();
	});

	it("renders only registered page cards, with their registered description", () => {
		expect(readPageCard(new URLSearchParams("title=API+Keys"))).toEqual({
			title: PAGE_CARDS.keys.title,
			description: PAGE_CARDS.keys.description,
		});
		// The description in the query is ignored for a registered title
		expect(
			readPageCard(
				new URLSearchParams("title=Sign+In&description=Your+account+is+locked"),
			),
		).toEqual(PAGE_CARDS.auth);
		// Unknown titles fall back to the site card (null)
		expect(
			readPageCard(new URLSearchParams("title=Account+suspended+-+verify+now")),
		).toBeNull();
		expect(readPageCard(new URLSearchParams("title=sign+in"))).toBeNull();
	});

	it("registers every page that uses a dynamic OG card", () => {
		const root = process.cwd();
		for (const page of ["auth", "create", "dashboard", "keys", "offline"]) {
			const source = readFileSync(join(root, `app/pages/${page}.vue`), "utf8");
			expect(source, page).toContain(`...PAGE_CARDS.${page},`);
		}
		for (const card of Object.values(PAGE_CARDS)) {
			expect(card.title.length).toBeLessThanOrEqual(80);
			expect(card.description.length).toBeLessThanOrEqual(160);
		}
	});

	it("builds canonical OG image URLs for site and subpages", () => {
		expect(
			buildOgImageUrl({
				title: "Links - Mike Odnis",
				description: SITE_TAGLINE,
				useSiteCard: true,
			}),
		).toBe("https://links.mikeodnis.dev/opengraph-image");

		expect(
			buildOgImageUrl({
				title: "Dashboard",
				description: "Manage your short links.",
			}),
		).toBe(
			"https://links.mikeodnis.dev/api/og?title=Dashboard&description=Manage+your+short+links.",
		);
	});

	it("renders valid 1200x630 PNGs for both SiteCard and dynamic PageCard", async () => {
		clearOgRenderCache();

		const siteCard = createSiteCard();
		expect(
			(siteCard.props.style as Record<string, unknown>).boxSizing,
		).toBe("border-box");

		const sitePng = await renderOgPng(siteCard);
		expect(readPngDimensions(sitePng)).toEqual(OG_IMAGE_SIZE);
		expect(sitePng.byteLength).toBeGreaterThan(5_000);

		const pagePng = await renderOgPng(
			createPageCard({
				title: "Create Short Link",
				description: "Shorten and security-verify a destination URL.",
			}),
		);
		expect(readPngDimensions(pagePng)).toEqual(OG_IMAGE_SIZE);
		expect(pagePng.byteLength).toBeGreaterThan(5_000);

		// Verify LRU cache returns identical bytes on repeat render
		const c1 = await renderCardCached({
			title: "API Keys",
			description: "Manage programmatic API keys.",
		});
		const c2 = await renderCardCached({
			title: "API Keys",
			description: "Manage programmatic API keys.",
		});
		expect(c1).toBe(c2);
	});

	it("coalesces concurrent renders per key and ignores detached pre-clear writes (TLA-ts regression)", async () => {
		clearOgRenderCache();
		let renderCalls = 0;
		let releaseFirst!: (bytes: Uint8Array) => void;
		const firstBytes = new Uint8Array([1, 2, 3]);
		const freshBytes = new Uint8Array([4, 5, 6]);

		const stubRenderer = async () => {
			renderCalls += 1;
			if (renderCalls === 1) {
				return new Promise<Uint8Array>((resolve) => {
					releaseFirst = resolve;
				});
			}
			return freshBytes;
		};

		const page = { title: "Concurrent", description: "Single-flight test" };
		const p1 = renderCardCached(page, stubRenderer);
		const p2 = renderCardCached(page, stubRenderer);
		expect(renderCalls).toBe(1);

		// Clearing the cache detaches the in-flight render; a new request renders fresh bytes
		clearOgRenderCache();
		const fresh = await renderCardCached(page, stubRenderer);
		expect(fresh).toBe(freshBytes);
		expect(renderCalls).toBe(2);

		// Resolving the detached pre-clear render must not overwrite the cached fresh bytes
		releaseFirst(firstBytes);
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(r1).toBe(firstBytes);
		expect(r2).toBe(firstBytes);

		const after = await renderCardCached(page, stubRenderer);
		expect(after).toBe(freshBytes);
		expect(renderCalls).toBe(2);
		clearOgRenderCache();
	});

	it("keeps PWA manifests synced with Live Console palette and existing disk icons", () => {
		const root = process.cwd();
		const manifestJson = JSON.parse(
			readFileSync(join(root, "public/manifest.json"), "utf8"),
		);
		const manifestWeb = JSON.parse(
			readFileSync(join(root, "public/manifest.webmanifest"), "utf8"),
		);

		expect(manifestJson).toEqual(manifestWeb);
		expect(manifestJson.theme_color).toBe(THEME_COLOR);
		expect(manifestJson.background_color).toBe(THEME_COLOR);
		expect(PWA_MANIFEST.theme_color).toBe("#0c0c14");
		expect(PWA_MANIFEST.share_target.action).toBe("/create");

		for (const icon of PWA_MANIFEST.icons) {
			const iconPath = join(root, "public", icon.src);
			expect(existsSync(iconPath), `Missing icon on disk: ${icon.src}`).toBe(
				true,
			);
		}
		for (const shortcut of PWA_MANIFEST.shortcuts) {
			for (const icon of shortcut.icons) {
				const iconPath = join(root, "public", icon.src);
				expect(
					existsSync(iconPath),
					`Missing shortcut icon on disk: ${icon.src}`,
				).toBe(true);
			}
		}
	});
});
