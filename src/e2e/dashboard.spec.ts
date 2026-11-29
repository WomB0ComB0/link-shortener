import { expect, type Page, test } from "@playwright/test";

const USER = {
	id: "550e8400-e29b-41d4-a716-446655440000",
	email: "user@example.com",
	displayName: "Test User",
	photoUrl: null,
	createdAt: "2026-01-01T00:00:00.000Z",
};

async function signIn(page: Page): Promise<void> {
	await page.route("**/api/auth/me", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify(USER),
		});
	});
}

test("the dashboard marks public links and loads health for the owner's private links", async ({
	page,
}) => {
	await signIn(page);
	await page.route("**/api/links/me", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify([
				{
					id: "550e8400-e29b-41d4-a716-446655440020",
					shortUrl: "private1",
					originalUrl: "https://docs.example.com/d/abc?invite=token",
					customAlias: null,
					createdAt: "2026-01-01T00:00:00.000Z",
					isActive: true,
					isPublic: false,
					expiresAt: null,
					totalClicks: 0,
				},
				{
					id: "550e8400-e29b-41d4-a716-446655440021",
					shortUrl: "showcase",
					originalUrl: "https://mikeodnis.dev/projects",
					customAlias: "showcase",
					createdAt: "2026-01-01T00:00:00.000Z",
					isActive: true,
					isPublic: true,
					expiresAt: null,
					totalClicks: 3,
				},
			]),
		});
	});
	const scopes: string[] = [];
	await page.route("**/api/links/health**", async (route) => {
		const scope = new URL(route.request().url()).searchParams.get("scope") ?? "";
		scopes.push(scope);
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				links:
					scope === "all"
						? {
								"https://docs.example.com/d/abc?invite=token": {
									status: "unavailable",
									checkedAt: "2026-11-22T12:00:00.000Z",
								},
							}
						: {},
			}),
		});
	});

	await page.goto("/dashboard");

	await expect(page.getByText("/private1")).toBeVisible();
	await expect(page.getByText("/showcase")).toBeVisible();
	const showcase = page.locator("article", { hasText: "/showcase" });
	await expect(showcase.getByText("Public", { exact: true })).toBeVisible();
	const privateCard = page.locator("article", { hasText: "/private1" });
	await expect(privateCard.getByText("Public", { exact: true })).toHaveCount(0);
	await expect(
		privateCard.locator('[data-link-health="unavailable"]'),
	).toBeVisible();
	expect(scopes).toContain("all");
});
