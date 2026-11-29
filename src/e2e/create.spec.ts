import { expect, type Page, test } from "@playwright/test";

const SESSION_COOKIE = "links_session";
// Shown once the page has hydrated and confirmed the session
const SIGNED_IN_STATUS = "Signed in · links are saved to your account";

/**
 * Sign the browser in: a session cookie for the app origin plus the `/api/auth/me`
 * answer the page uses to decide that a user is signed in.
 */
async function signIn(page: Page): Promise<void> {
	await page.context().addCookies([
		{
			name: SESSION_COOKIE,
			value: "signed-session-token-123",
			url: "http://127.0.0.1:3000",
			httpOnly: true,
			sameSite: "Lax",
		},
	]);
	await page.route("**/api/auth/me", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				id: "550e8400-e29b-41d4-a716-446655440000",
				email: "user@example.com",
				displayName: "Test User",
				photoUrl: null,
				createdAt: "2026-01-01T00:00:00.000Z",
			}),
		});
	});
}

async function signOut(page: Page): Promise<void> {
	await page.route("**/api/auth/me", async (route) => {
		await route.fulfill({
			status: 401,
			contentType: "application/json",
			body: JSON.stringify({ message: "Not authenticated" }),
		});
	});
}

async function stubRecentLinks(page: Page): Promise<void> {
	await page.route("**/api/links/public**", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: "[]",
		});
	});
}

test("signed-out visitors are told to sign in and cannot submit", async ({
	page,
}) => {
	await signOut(page);
	await stubRecentLinks(page);
	let createCalls = 0;
	await page.route("**/api/links/create", async (route) => {
		createCalls += 1;
		await route.abort();
	});

	await page.goto("/create");

	await expect(
		page.getByRole("heading", { name: "Create Short Link" }),
	).toBeVisible();
	await expect(page.getByText("Sign in required")).toBeVisible();
	const signInLink = page.getByRole("link", { name: "Sign in to create links" });
	await expect(signInLink).toBeVisible();
	await expect(signInLink).toHaveAttribute("href", "/auth");
	await expect(page.locator("#masterPassword")).toHaveCount(0);

	await page.locator("#originalUrl").fill("https://example.com");
	const submit = page.getByRole("button", { name: "Create Short Link" });
	await expect(submit).toBeDisabled();
	await page.locator("#originalUrl").press("Enter");
	await expect(submit).toBeDisabled();
	expect(createCalls).toBe(0);
});

test("signed-in users see the form without a sign-in prompt", async ({
	page,
}) => {
	await signIn(page);
	await stubRecentLinks(page);

	await page.goto("/create");

	await expect(page.getByText(SIGNED_IN_STATUS)).toBeVisible();
	await expect(page.getByText("Sign in required")).toHaveCount(0);
	await expect(page.locator("#masterPassword")).toHaveCount(0);
	const submit = page.getByRole("button", { name: "Create Short Link" });
	await expect(submit).toBeDisabled();
	await page.locator("#originalUrl").fill("https://example.com");
	await expect(page.locator("#originalUrl")).toHaveValue("https://example.com");
	await expect(submit).toBeEnabled();
});

test("successful link creation uses the session and renders the generated short link", async ({
	page,
}) => {
	await signIn(page);
	await stubRecentLinks(page);
	await page.route("**/api/links/create", async (route) => {
		const request = route.request();
		expect(request.postDataJSON()).toEqual({
			originalUrl: "https://example.com",
		});
		const headers = await request.allHeaders();
		expect(headers["x-master-password"]).toBeUndefined();
		expect(headers.authorization).toBeUndefined();
		expect(headers.cookie).toContain(`${SESSION_COOKIE}=`);
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				id: "550e8400-e29b-41d4-a716-446655440000",
				shortUrl: "abc123",
				originalUrl: "https://example.com",
				customAlias: null,
				createdAt: "2026-01-01T00:00:00.000Z",
			}),
		});
	});

	await page.goto("/create");
	await expect(page.getByText(SIGNED_IN_STATUS)).toBeVisible();
	await page.locator("#originalUrl").fill("https://example.com");
	const submit = page.getByRole("button", { name: "Create Short Link" });
	await expect(submit).toBeEnabled();
	await submit.click();

	await expect(page.getByText("Link created successfully!")).toBeVisible();
	await expect(page.locator("input[readonly]")).toHaveValue(/\/abc123$/);
});

test("failed link creation keeps the form and displays the HTTP error", async ({
	page,
}) => {
	await signIn(page);
	await stubRecentLinks(page);
	await page.route("**/api/links/create", async (route) => {
		await route.fulfill({
			status: 422,
			contentType: "application/json",
			body: JSON.stringify({ message: "URL verification failed" }),
		});
	});

	await page.goto("/create");
	await expect(page.getByText(SIGNED_IN_STATUS)).toBeVisible();
	await page.locator("#originalUrl").fill("https://blocked.example");
	const submit = page.getByRole("button", { name: "Create Short Link" });
	await expect(submit).toBeEnabled();
	await submit.click();

	await expect(page.getByText(/HTTP 422/)).toBeVisible();
	await expect(page.getByText("Link created successfully!")).not.toBeVisible();
});

test("security violation renders risk score and per-stage check statuses", async ({
	page,
}) => {
	await signIn(page);
	await stubRecentLinks(page);
	await page.route("**/api/links/create", async (route) => {
		await route.fulfill({
			status: 403,
			contentType: "application/json",
			body: JSON.stringify({
				statusCode: 403,
				statusMessage: "Security Violation",
				message:
					"URL failed security verification: Potential phishing detected (65% confidence)",
				data: {
					verification: {
						isVerified: false,
						overallRisk: "critical",
						riskScore: 85,
						checks: {
							url: { passed: true, warnings: 0 },
							dns: { passed: true, warnings: 0 },
							ssl: { passed: true, warnings: 0 },
							redirects: { passed: true, warnings: 0 },
							phishing: { passed: false, warnings: 0 },
							malware: { passed: true, warnings: 0 },
						},
					},
				},
			}),
		});
	});

	await page.goto("/create");
	await expect(page.getByText(SIGNED_IN_STATUS)).toBeVisible();
	await page.locator("#originalUrl").fill("https://paypa1.com/login");
	const submit = page.getByRole("button", { name: "Create Short Link" });
	await expect(submit).toBeEnabled();
	await submit.click();

	await expect(page.getByText(/Potential phishing detected/)).toBeVisible();
	await expect(page.getByText("Risk 85/100")).toBeVisible();
	await expect(
		page.locator("li", { hasText: "Phishing & homograph heuristics" }).getByText("Blocked"),
	).toBeVisible();
	await expect(
		page.locator("li", { hasText: "URL format & SSRF guard" }).getByText("Verified"),
	).toBeVisible();
});

test("an expired session shows the sign-in prompt without marking pipeline checks as blocked", async ({
	page,
}) => {
	await stubRecentLinks(page);
	let signedIn = true;
	await page.route("**/api/auth/me", async (route) => {
		await route.fulfill(
			signedIn
				? {
						status: 200,
						contentType: "application/json",
						body: JSON.stringify({
							id: "550e8400-e29b-41d4-a716-446655440000",
							email: "user@example.com",
						}),
					}
				: {
						status: 401,
						contentType: "application/json",
						body: JSON.stringify({ message: "Not authenticated" }),
					},
		);
	});
	await page.route("**/api/links/create", async (route) => {
		signedIn = false;
		await route.fulfill({
			status: 401,
			contentType: "application/json",
			body: JSON.stringify({
				statusCode: 401,
				statusMessage: "Unauthorized",
				message:
					"Authentication required: sign in, or send a Bearer session token or sk_ API key",
			}),
		});
	});

	await page.goto("/create");
	await expect(page.getByText(SIGNED_IN_STATUS)).toBeVisible();
	await page.locator("#originalUrl").fill("https://mikeodnis.dev/projects");
	const submit = page.getByRole("button", { name: "Create Short Link" });
	await expect(submit).toBeEnabled();
	await submit.click();

	await expect(page.getByText(/HTTP 401/)).toBeVisible();
	await expect(page.getByText("Sign in required")).toBeVisible();
	await expect(submit).toBeDisabled();
	await expect(
		page.locator("li", { hasText: "URL format & SSRF guard" }).getByText("Valid syntax"),
	).toBeVisible();
	await expect(page.getByText("Blocked")).toHaveCount(0);
});

test("listing a link on the public feed is opt-in and sent only when checked", async ({
	page,
}) => {
	await signIn(page);
	await stubRecentLinks(page);
	const bodies: unknown[] = [];
	await page.route("**/api/links/create", async (route) => {
		bodies.push(route.request().postDataJSON());
		await route.fulfill({
			status: 200,
			contentType: "application/json",
			body: JSON.stringify({
				id: "550e8400-e29b-41d4-a716-446655440000",
				shortUrl: "abc123",
				originalUrl: "https://example.com/",
				createdAt: "2026-01-01T00:00:00.000Z",
				isPublic: true,
			}),
		});
	});

	await page.goto("/create");
	await expect(page.getByText(SIGNED_IN_STATUS)).toBeVisible();
	const optIn = page.getByLabel("List on the public feed");
	await expect(optIn).not.toBeChecked();
	await optIn.check();
	await page.locator("#originalUrl").fill("https://example.com/");
	await page.getByRole("button", { name: "Create Short Link" }).click();

	await expect(page.getByText("Link created successfully!")).toBeVisible();
	expect(bodies).toEqual([{ originalUrl: "https://example.com/", isPublic: true }]);
	// The form resets to private for the next link
	await expect(optIn).not.toBeChecked();
});

test("a failed session lookup offers a retry instead of the sign-in prompt", async ({
	page,
}) => {
	await stubRecentLinks(page);
	let meStatus = 503;
	await page.route("**/api/auth/me", async (route) => {
		await route.fulfill(
			meStatus === 200
				? {
						status: 200,
						contentType: "application/json",
						body: JSON.stringify({
							id: "550e8400-e29b-41d4-a716-446655440000",
							email: "user@example.com",
						}),
					}
				: {
						status: meStatus,
						contentType: "application/json",
						body: JSON.stringify({ message: "Service Unavailable" }),
					},
		);
	});

	await page.goto("/create");

	await expect(page.getByText("Could not check your session").first()).toBeVisible();
	await expect(page.getByText("Sign in required")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Create Short Link" })).toBeDisabled();

	meStatus = 200;
	await page.getByRole("button", { name: "Retry" }).click();

	await expect(page.getByText(SIGNED_IN_STATUS)).toBeVisible();
	await expect(page.getByText("Could not check your session")).toHaveCount(0);
});
