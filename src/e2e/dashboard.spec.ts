import { expect, type Page, test } from "@playwright/test";

const USER = {
	id: "550e8400-e29b-41d4-a716-446655440000",
	email: "user@example.com",
	displayName: "Test User",
	photoUrl: null,
	createdAt: "2026-01-01T00:00:00.000Z",
};

const PRIVATE_LINK = {
	id: "550e8400-e29b-41d4-a716-446655440020",
	shortUrl: "private1",
	originalUrl: "https://docs.example.com/d/abc?invite=token",
	customAlias: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	isActive: true,
	isPublic: false,
	expiresAt: null,
	totalClicks: 0,
};

const PUBLIC_LINK = {
	id: "550e8400-e29b-41d4-a716-446655440021",
	shortUrl: "showcase",
	originalUrl: "https://mikeodnis.dev/projects",
	customAlias: "showcase",
	createdAt: "2026-01-01T00:00:00.000Z",
	isActive: true,
	isPublic: true,
	expiresAt: null,
	totalClicks: 3,
};

/** Signed in with one private and one public link, and no health data. */
async function openDashboardWithLinks(page: Page): Promise<void> {
	await signIn(page);
	await page.route("**/api/links/me", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify([PRIVATE_LINK, PUBLIC_LINK]),
		});
	});
	await page.route("**/api/links/health**", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ links: {} }),
		});
	});
	await page.goto("/dashboard");
}

const visibilitySwitch = (page: Page, shortUrl: string) =>
	page
		.locator("article", { hasText: `/${shortUrl}` })
		.getByRole("switch", { name: /^Public/ });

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

	await expect(page.getByText("/private1", { exact: true })).toBeVisible();
	await expect(page.getByText("/showcase", { exact: true })).toBeVisible();
	const showcase = page.locator("article", { hasText: "/showcase" });
	await expect(
		showcase.getByRole("switch", { name: /^Public/ }),
	).toHaveAttribute("aria-checked", "true");
	const privateCard = page.locator("article", { hasText: "/private1" });
	await expect(
		privateCard.getByRole("switch", { name: /^Public/ }),
	).toHaveAttribute("aria-checked", "false");
	await expect(
		privateCard.locator('[data-link-health="unavailable"]'),
	).toBeVisible();
	expect(scopes).toContain("all");
});

test("the owner lists a link publicly only after confirming, and unlists it at once", async ({
	page,
}) => {
	const requests: Array<{ method: string; body: unknown; contentType?: string }> =
		[];
	await page.route("**/api/links/update", async (route) => {
		const request = route.request();
		const body = request.postDataJSON() as { id: string; isPublic: boolean };
		requests.push({
			method: request.method(),
			body,
			contentType: request.headers()["content-type"],
		});
		const link = body.id === PRIVATE_LINK.id ? PRIVATE_LINK : PUBLIC_LINK;
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ ...link, isPublic: body.isPublic }),
		});
	});
	await openDashboardWithLinks(page);

	const privateSwitch = visibilitySwitch(page, "private1");
	await privateSwitch.click();
	const dialog = page.getByRole("dialog", { name: "List this link publicly?" });
	await expect(dialog).toContainText("anyone who opens it reaches");
	await expect(dialog).toContainText(PRIVATE_LINK.originalUrl);

	// Backing out sends nothing
	await dialog.getByRole("button", { name: "Keep private" }).click();
	await expect(dialog).toBeHidden();
	await expect(privateSwitch).toHaveAttribute("aria-checked", "false");
	expect(requests).toHaveLength(0);

	await privateSwitch.click();
	const listed = page.waitForRequest("**/api/links/update");
	await dialog.getByRole("button", { name: "List publicly" }).click();
	await listed;
	await expect(privateSwitch).toHaveAttribute("aria-checked", "true");
	expect(requests).toEqual([
		{
			method: "PATCH",
			body: { id: PRIVATE_LINK.id, isPublic: true },
			contentType: expect.stringContaining("application/json"),
		},
	]);

	// Unlisting needs no confirmation
	const showcaseSwitch = visibilitySwitch(page, "showcase");
	const unlisted = page.waitForRequest("**/api/links/update");
	await showcaseSwitch.click();
	await unlisted;
	await expect(showcaseSwitch).toHaveAttribute("aria-checked", "false");
	await expect(dialog).toHaveCount(0);
	expect(requests.at(-1)).toMatchObject({
		method: "PATCH",
		body: { id: PUBLIC_LINK.id, isPublic: false },
	});
});

test("the owner can edit, pause/resume, and delete links from the dashboard", async ({
	page,
}) => {
	const patchBodies: Array<Record<string, unknown>> = [];
	const deletedIds: string[] = [];

	await page.route("**/api/links/update", async (route) => {
		const body = route.request().postDataJSON() as Record<string, unknown>;
		patchBodies.push(body);
		const base = body.id === PRIVATE_LINK.id ? PRIVATE_LINK : PUBLIC_LINK;
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				...base,
				originalUrl:
					typeof body.originalUrl === "string"
						? body.originalUrl
						: base.originalUrl,
				isActive:
					typeof body.isActive === "boolean" ? body.isActive : base.isActive,
				isPublic:
					typeof body.isPublic === "boolean" ? body.isPublic : base.isPublic,
				expiresAt:
					body.expiresAt === null
						? undefined
						: typeof body.expiresAt === "string"
							? body.expiresAt
							: base.expiresAt,
			}),
		});
	});

	await page.route("**/api/links/delete**", async (route) => {
		const id = new URL(route.request().url()).searchParams.get("id") ?? "";
		deletedIds.push(id);
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({ deleted: true, id, shortUrl: "private1" }),
		});
	});

	await openDashboardWithLinks(page);

	const privateCard = page.locator("article", { hasText: "/private1" });

	// Quick pause toggle
	const pausedReq = page.waitForRequest("**/api/links/update");
	await privateCard.getByRole("button", { name: "Pause link" }).click();
	await pausedReq;
	await expect(privateCard.getByText("Paused", { exact: true })).toBeVisible();
	expect(patchBodies.at(-1)).toEqual({ id: PRIVATE_LINK.id, isActive: false });

	// Edit destination URL via modal
	await privateCard.getByRole("button", { name: "Edit link" }).click();
	const editDialog = page.getByRole("dialog", { name: "Edit Short Link" });
	await expect(editDialog).toBeVisible();
	await editDialog
		.getByLabel(/Destination URL/i)
		.fill("https://docs.example.com/updated");
	const editReq = page.waitForRequest("**/api/links/update");
	await editDialog.getByRole("button", { name: "Save Changes" }).click();
	await editReq;
	await expect(editDialog).toBeHidden();
	await expect(
		privateCard.getByText("https://docs.example.com/updated"),
	).toBeVisible();

	// Delete via confirmation modal
	await privateCard.getByRole("button", { name: "Delete link" }).click();
	const deleteDialog = page.getByRole("dialog", { name: "Delete Short Link" });
	await expect(deleteDialog).toBeVisible();
	const deleteReq = page.waitForRequest("**/api/links/delete**");
	await deleteDialog.getByRole("button", { name: "Delete Link" }).click();
	await deleteReq;
	await expect(deleteDialog).toBeHidden();
	await expect(page.getByText("/private1", { exact: true })).toHaveCount(0);
	expect(deletedIds).toEqual([PRIVATE_LINK.id]);
});

test("a visibility change the server refuses is undone and explained", async ({
	page,
}) => {
	await page.route("**/api/links/update", async (route) => {
		await route.fulfill({
			status: 429,
			contentType: "application/json",
			body: JSON.stringify({
				statusCode: 429,
				statusMessage: "Too Many Requests",
				message: "Please try again later.",
			}),
		});
	});
	await openDashboardWithLinks(page);

	const showcaseSwitch = visibilitySwitch(page, "showcase");
	await showcaseSwitch.click();

	await expect(page.getByRole("alert")).toContainText("Could not unlist /showcase");
	await expect(showcaseSwitch).toHaveAttribute("aria-checked", "true");
	await expect(showcaseSwitch).toBeEnabled();
});
