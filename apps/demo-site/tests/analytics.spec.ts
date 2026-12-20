// Copyright 2026 GoSi Tech. Licensed under the MIT License; see LICENSE.

import {
	expect,
	test,
	type APIRequestContext,
	type Browser,
	type BrowserContext,
	type Page,
} from "@playwright/test";

import { expectHelpLine, helpLinks, setHidden } from "./help-line.js";

/**
 * Analytics & Cookies, in a real browser.
 *
 * Visitors use the plain `page` fixture, which has never signed in: a browser
 * that has opened the admin counts as staff and is never tracked. Settings are
 * changed through a second, signed-in context.
 *
 * Nothing here talks to a real tracking company. Every request to their hosts
 * is answered locally with an empty script and written down in `hits`.
 *
 * The visitor's country is forced by answering the plugin's own `geo` route:
 * `inCountry(page, "DE")`. The time zone is pinned to a non-European one, so a
 * test that forgets to set a country fails loudly instead of passing by luck.
 */

const API = "/_emdash/api/plugins/analytics-consent";
const ADMIN_PAGE =
	"/_emdash/api/setup/dev-bypass?redirect=/_emdash/admin/plugins/analytics-consent/settings";

const VENDOR_HOSTS = [
	"googletagmanager.com",
	"google-analytics.com",
	"connect.facebook.net",
	"facebook.com",
	"clarity.ms",
	"hs-scripts.com",
	"hs-analytics.net",
	"static.cloudflareinsights.com",
];

const IDS = {
	ga4: "G-TEST123456",
	ads: "AW-123456789",
	meta: "123456789012345",
	clarity: "ab12cd34ef",
	hubspot: "12345678",
};
const NO_TOOLS = {
	ga4: "",
	gtm: "",
	ads: "",
	meta: "",
	clarity: "",
	hubspot: "",
	cloudflare: "",
	plausible: "",
	umami: "",
	linkedin: "",
	tiktok: "",
};
const CLOUDFLARE_TOKEN = "0123456789abcdef0123456789abcdef";

test.use({ timezoneId: "America/Chicago" });

let adminContext: BrowserContext;
let admin: APIRequestContext;

async function signIn(browser: Browser): Promise<void> {
	adminContext = await browser.newContext();
	const page = await adminContext.newPage();
	await page.goto("/_emdash/api/setup/dev-bypass?redirect=/_emdash/admin");
	await page.close();
	admin = adminContext.request;
}

/** Submit one of the admin page's forms, exactly as the admin does. */
async function save(action: string, values: Record<string, unknown>): Promise<string> {
	const response = await admin.post(`${API}/admin`, {
		headers: { "X-EmDash-Request": "1" },
		data: { type: "form_submit", action_id: action, values },
	});
	expect(response.status()).toBe(200);
	const body = (await response.json()) as { data: { toast?: { type: string; message: string } } };
	expect(body.data.toast?.type, body.data.toast?.message).toBe("success");
	return JSON.stringify(body.data);
}

async function configure(
	tools: Record<string, unknown>,
	banner: Record<string, unknown> = {},
	advanced: Record<string, unknown> = {},
): Promise<void> {
	await save("save_tools", {
		...NO_TOOLS,
		hubspot_eu: false,
		cloudflare_wait: false,
		enquiries: true,
		...tools,
	});
	await save("save_banner", {
		audience: "europe",
		policy_url: "/privacy",
		position: "bar",
		scheme: "auto",
		settings_button: true,
		months: "6",
		...banner,
	});
	await save("save_advanced", { exclude: "", gtm_loading: "choice", ...advanced });
}

function isVendor(url: URL): boolean {
	return VENDOR_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

/** Answer every tracking host locally and return the list of what was asked for. */
async function stubVendors(context: BrowserContext): Promise<string[]> {
	const hits: string[] = [];
	await context.route(isVendor, async (route) => {
		hits.push(route.request().url());
		await route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
	});
	return hits;
}

/** Force the visitor's country, as Cloudflare would report it. `null` means unknown. */
async function inCountry(page: Page, country: string | null): Promise<void> {
	await page.route(`**${API}/geo`, async (route) => {
		await route.fulfill({ json: { success: true, data: { country } } });
	});
}

const banner = (page: Page) => page.getByRole("region", { name: "Can we use cookies?" });
const panel = (page: Page) => page.getByRole("dialog", { name: "Your cookie choices" });
const settingsButton = (page: Page) => page.getByRole("button", { name: "Cookie settings" });

/** Everything pushed to the data layer, with gtag's argument lists turned into arrays. */
async function dataLayer(page: Page): Promise<unknown[]> {
	return page.evaluate(() =>
		((window as unknown as { dataLayer?: unknown[] }).dataLayer ?? []).map((entry) =>
			Object.prototype.toString.call(entry) === "[object Arguments]"
				? Array.from(entry as ArrayLike<unknown>)
				: entry,
		),
	);
}

/** Wait until the page has stopped asking for things, so "no request" means something. */
async function settle(page: Page): Promise<void> {
	await page.waitForLoadState("networkidle");
	await page.waitForTimeout(300);
}

test.beforeAll(async ({ browser }) => {
	await signIn(browser);
});

test.afterAll(async () => {
	// Leave the shared test site with tracking off for the other test files.
	await configure({});
	await adminContext.close();
});

test.describe("a visitor who must be asked", () => {
	test.beforeAll(async () => {
		await configure(IDS);
	});

	test("nothing is requested before an answer, and Accept all loads every tool", async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);
		expect(await context.cookies()).toEqual([]);

		// Accept all and Reject all look exactly the same: neither is favoured. Choose is a quieter text button.
		const buttons = banner(page).getByRole("button");
		await expect(buttons).toHaveText(["Accept all", "Reject all", "Choose"]);
		const styles = await buttons.evaluateAll((all) =>
			all.map((button) => {
				const style = getComputedStyle(button);
				return [
					style.backgroundColor,
					style.color,
					style.fontWeight,
					style.fontSize,
					style.borderColor,
				];
			}),
		);
		expect(styles[1]).toEqual(styles[0]);
		await expect(banner(page).getByRole("link", { name: "Privacy policy" })).toHaveAttribute(
			"href",
			"/privacy",
		);

		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect(banner(page)).toBeHidden();
		await expect
			.poll(() => hits)
			.toEqual(
				expect.arrayContaining([
					`https://www.googletagmanager.com/gtag/js?id=${IDS.ga4}`,
					"https://connect.facebook.net/en_US/fbevents.js",
					`https://www.clarity.ms/tag/${IDS.clarity}`,
					`https://js.hs-scripts.com/${IDS.hubspot}.js`,
				]),
			);
		const layer = await dataLayer(page);
		expect(layer).toContainEqual([
			"consent",
			"default",
			{
				ad_storage: "denied",
				ad_user_data: "denied",
				ad_personalization: "denied",
				analytics_storage: "denied",
			},
		]);
		expect(layer).toContainEqual([
			"consent",
			"update",
			{
				ad_storage: "granted",
				ad_user_data: "granted",
				ad_personalization: "granted",
				analytics_storage: "granted",
			},
		]);
		expect(layer).toContainEqual({
			event: "cookie_consent_update",
			analytics: true,
			marketing: true,
		});
		expect(layer).toContainEqual(["config", IDS.ga4]);
		expect(layer).toContainEqual(["config", IDS.ads]);

		// The answer is remembered: the next page loads the tools without asking.
		hits.length = 0;
		await page.goto("/pricing");
		await expect(settingsButton(page)).toBeVisible();
		await expect(banner(page)).toBeHidden();
		await expect.poll(() => hits.some((url) => url.includes("gtag/js"))).toBe(true);
		const [cookie] = (await context.cookies()).filter((entry) => entry.name === "cookie_consent");
		expect(cookie?.value).toMatch(/^[a-z0-9]+\.11\.\d+\.[a-z0-9]+$/);
		// About six months.
		const days = ((cookie?.expires ?? 0) - Date.now() / 1000) / 86_400;
		expect(days).toBeGreaterThan(180);
		expect(days).toBeLessThan(185);
	});

	test("Reject all loads nothing, now or on later pages", async ({ page, context }) => {
		const hits = await stubVendors(context);
		await inCountry(page, "FR");
		await page.goto("/");
		await banner(page).getByRole("button", { name: "Reject all" }).click();
		await expect(banner(page)).toBeHidden();
		await settle(page);
		expect(hits).toEqual([]);
		expect(await dataLayer(page)).toContainEqual({
			event: "cookie_consent_update",
			analytics: false,
			marketing: false,
		});

		await page.goto("/pricing");
		await expect(settingsButton(page)).toBeVisible();
		await expect(banner(page)).toBeHidden();
		await settle(page);
		await page.reload();
		await settle(page);
		expect(hits).toEqual([]);
	});

	test("Cookie settings reopens the panel, and taking consent back stops the tools", async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		await inCountry(page, "GB");
		await page.goto("/");
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect.poll(() => hits.length).toBeGreaterThan(0);
		// A cookie a tracking tool would have set.
		await page.evaluate(() => {
			document.cookie = "_ga=GA1.1.1.1;path=/";
			document.cookie = "_fbp=fb.1.1.1;path=/";
		});

		await settingsButton(page).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page).getByRole("switch", { name: "Analytics" })).toBeChecked();
		await expect(panel(page).getByRole("switch", { name: "Marketing" })).toBeChecked();
		// Essential cookies are always on: said in words, with nothing to switch.
		await expect(panel(page)).toContainText("EssentialAlways on");
		// The tools in use are listed under the kind of cookie they belong to.
		await expect(panel(page)).toContainText("Used by: Google Analytics, Microsoft Clarity.");
		await expect(panel(page)).toContainText("Used by: Google Ads, Meta Pixel, HubSpot.");

		hits.length = 0;
		const reloaded = page.waitForEvent("load");
		await panel(page).getByRole("button", { name: "Reject all" }).click();
		await reloaded;
		await expect(settingsButton(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);
		const names = (await context.cookies()).map((cookie) => cookie.name);
		expect(names).toContain("cookie_consent");
		expect(names).not.toContain("_ga");
		expect(names).not.toContain("_fbp");

		// Any link or button the theme marks with data-cookie-settings opens the panel too.
		await page.evaluate(() => {
			const link = document.createElement("a");
			link.href = "#";
			link.textContent = "Change cookie choices";
			link.setAttribute("data-cookie-settings", "");
			document.querySelector("footer")?.append(link);
		});
		await page.getByRole("link", { name: "Change cookie choices" }).click();
		await expect(panel(page)).toBeVisible();
		await expect(panel(page).getByRole("switch", { name: "Analytics" })).not.toBeChecked();
		await page.keyboard.press("Escape");

		// The button is the approved design: a pill with a cookie icon, fixed 14 px from the screen's
		// bottom-left corner, 40 px tall.
		const pill = await settingsButton(page).evaluate((button) => {
			const box = button.getBoundingClientRect();
			return {
				position: getComputedStyle(button).position,
				left: Math.round(box.left),
				bottom: Math.round(innerHeight - box.bottom),
				height: Math.round(box.height),
				icon: !!button.querySelector("svg"),
				text: button.textContent,
			};
		});
		expect(pill).toEqual({
			position: "fixed",
			left: 14,
			bottom: 14,
			height: 40,
			icon: true,
			text: "Cookies",
		});

		// A theme link with data-cookie-settings: while it is on screen the pill steps aside, then returns.
		await page.addInitScript(() =>
			document.addEventListener("DOMContentLoaded", () => {
				const link = document.createElement("a");
				link.href = "#";
				link.textContent = "Cookie choices";
				link.setAttribute("data-cookie-settings", "");
				document.body.append(link);
			}),
		);
		await page.reload();
		await page.evaluate(() => scrollTo(0, 0));
		await expect(settingsButton(page)).toBeVisible();
		await page.getByRole("link", { name: "Cookie choices" }).scrollIntoViewIfNeeded();
		await expect(settingsButton(page)).toBeHidden();
		await page.evaluate(() => scrollTo(0, 0));
		await expect(settingsButton(page)).toBeVisible();
	});

	test("the banner works from the keyboard, with a visible focus ring", async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		await inCountry(page, "IE");
		await page.goto("/");
		await expect(banner(page)).toBeVisible();

		// The banner is the first thing Tab reaches: its policy link, then the three answers.
		await page.keyboard.press("Tab");
		await expect(banner(page).getByRole("link", { name: "Privacy policy" })).toBeFocused();
		await page.keyboard.press("Tab");
		const accept = banner(page).getByRole("button", { name: "Accept all" });
		await expect(accept).toBeFocused();
		const ring = await accept.evaluate((button) => {
			const style = getComputedStyle(button);
			return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
		});
		expect(ring.style).toBe("solid");
		expect(ring.width).toBeGreaterThanOrEqual(2);

		await page.keyboard.press("Tab");
		await expect(banner(page).getByRole("button", { name: "Reject all" })).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(banner(page).getByRole("button", { name: "Choose" })).toBeFocused();
		await page.keyboard.press("Enter");
		await expect(panel(page)).toBeVisible();

		// Escape closes the panel without an answer, and the banner is still there.
		await page.keyboard.press("Escape");
		await expect(panel(page)).toBeHidden();
		await expect(banner(page)).toBeVisible();
		await expect(banner(page).getByRole("button", { name: "Choose" })).toBeFocused();
		await page.keyboard.press("Enter");

		// Nothing is ticked in advance. Tick Analytics only, with the keyboard.
		const analytics = panel(page).getByRole("switch", { name: "Analytics" });
		const marketing = panel(page).getByRole("switch", { name: "Marketing" });
		await expect(analytics).not.toBeChecked();
		await expect(marketing).not.toBeChecked();
		await expect(analytics).toBeFocused();
		await page.keyboard.press("Space");
		await expect(analytics).toBeChecked();
		await page.keyboard.press("Tab");
		await expect(marketing).toBeFocused();
		await page.keyboard.press("Tab");
		await expect(panel(page).getByRole("button", { name: "Save my choices" })).toBeFocused();
		await page.keyboard.press("Enter");

		await expect(panel(page)).toBeHidden();
		await expect(banner(page)).toBeHidden();
		await expect.poll(() => hits.some((url) => url.includes(`gtag/js?id=${IDS.ga4}`))).toBe(true);
		await settle(page);
		// Analytics only: nothing from the marketing tools.
		expect(hits.filter((url) => /facebook|hs-scripts/.test(url))).toEqual([]);
		expect(await dataLayer(page)).not.toContainEqual(["config", IDS.ads]);
		const [cookie] = (await context.cookies()).filter((entry) => entry.name === "cookie_consent");
		expect(cookie?.value).toMatch(/\.10\./);
	});

	test("an unknown country falls back to the time zone, and unknown means ask", async ({
		browser,
	}) => {
		for (const [timezoneId, asked] of [
			["Europe/Berlin", true],
			["America/Chicago", false],
		] as const) {
			const context = await browser.newContext({ timezoneId });
			const hits = await stubVendors(context);
			const page = await context.newPage();
			await inCountry(page, null);
			await page.goto("/");
			if (asked) {
				await expect(banner(page)).toBeVisible();
				await settle(page);
				expect(hits).toEqual([]);
			} else {
				await expect(settingsButton(page)).toBeVisible();
				await expect(banner(page)).toBeHidden();
				await expect.poll(() => hits.length).toBeGreaterThan(0);
			}
			await context.close();
		}
	});
});

test.describe("a visitor who is not asked", () => {
	test.beforeAll(async () => {
		await configure(IDS);
	});

	test("with India chosen, visitors in Europe and India are asked first and nothing loads before", async ({
		page,
		context,
	}) => {
		await configure(IDS, { audience: "europe-india" });
		try {
			const hits = await stubVendors(context);
			// A new visitor each time: no earlier country answer, nothing remembered in the browser.
			const visitorFrom = async (country: string) => {
				await page.unroute(`**${API}/geo`);
				if (page.url().startsWith("http")) await page.evaluate(() => localStorage.clear());
				await inCountry(page, country);
			};
			for (const country of ["DE", "IN"]) {
				await visitorFrom(country);
				await page.goto("/");
				await expect(banner(page)).toBeVisible();
				await settle(page);
				expect(hits).toEqual([]);
			}
			// Everyone else is not asked.
			await visitorFrom("US");
			await page.goto("/");
			await expect(banner(page)).toBeHidden();
			await expect
				.poll(() => hits)
				.toEqual(
					expect.arrayContaining([`https://www.googletagmanager.com/gtag/js?id=${IDS.ga4}`]),
				);
		} finally {
			await configure(IDS);
		}
	});

	test("tools load without a banner outside Europe, and can still be turned off", async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		await inCountry(page, "US");
		await page.goto("/");
		await expect(settingsButton(page)).toBeVisible();
		await expect(banner(page)).toBeHidden();
		await expect
			.poll(() => hits)
			.toEqual(
				expect.arrayContaining([
					`https://www.googletagmanager.com/gtag/js?id=${IDS.ga4}`,
					"https://connect.facebook.net/en_US/fbevents.js",
				]),
			);

		hits.length = 0;
		await settingsButton(page).click();
		const reloaded = page.waitForEvent("load");
		await panel(page).getByRole("button", { name: "Reject all" }).click();
		await reloaded;
		await expect(settingsButton(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);
	});

	test("the admin's preview shows the banner to anyone, saves nothing and loads nothing", async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		// A visitor who would never be asked, with a previous answer: the preview still shows the banner.
		await inCountry(page, "US");
		await page.goto("/?cookie_preview=dark");
		await expect(banner(page)).toBeVisible();
		await expect(banner(page)).toContainText("Preview: nothing is saved and no tool loads.");
		expect(await page.evaluate(() => document.documentElement.style.colorScheme)).toBe("dark");
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect(banner(page)).toBeHidden();
		await settle(page);
		expect(hits).toEqual([]);
		expect((await context.cookies()).map((cookie) => cookie.name)).not.toContain("cookie_consent");
	});

	test("separate dark mode colours are used in dark mode only", async ({ page }) => {
		await configure(IDS, {
			colour_set: "own",
			color_background: "#fbf7f0",
			color_text: "#3b2a1a",
			color_accent: "#1f6f43",
			dark_background: "#102030",
			dark_text: "#f0f0f0",
			dark_accent: "#f5a0c5",
		});
		const sheet = () =>
			page.evaluate(() => {
				const root = document.getElementById("cookie-consent")!.shadowRoot!;
				const style = getComputedStyle(root.querySelector(".b")!);
				const button = getComputedStyle(root.querySelector(".p")!);
				return [style.backgroundColor, button.backgroundColor];
			});
		await page.goto("/?cookie_preview=light");
		await expect(banner(page)).toBeVisible();
		expect(await sheet()).toEqual(["rgb(251, 247, 240)", "rgb(31, 111, 67)"]);
		await page.goto("/?cookie_preview=dark");
		await expect(banner(page)).toBeVisible();
		expect(await sheet()).toEqual(["rgb(16, 32, 48)", "rgb(245, 160, 197)"]);
		await configure(IDS, { colour_set: "theme" });
	});

	test("Global Privacy Control keeps Marketing off", async ({ page, context }) => {
		await context.addInitScript(() => {
			Object.defineProperty(Navigator.prototype, "globalPrivacyControl", { get: () => true });
		});
		const hits = await stubVendors(context);
		await inCountry(page, "US");
		await page.goto("/");
		await expect.poll(() => hits.some((url) => url.includes("gtag/js"))).toBe(true);
		await settle(page);
		expect(hits.filter((url) => /facebook|hs-scripts/.test(url))).toEqual([]);

		await settingsButton(page).click();
		await expect(panel(page).getByRole("switch", { name: "Marketing" })).toBeDisabled();
		await expect(panel(page)).toContainText("Global Privacy Control");
	});

	test('"Everyone" asks outside Europe too, and "No one" never shows a banner', async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		await inCountry(page, "US");
		await save("save_banner", { audience: "everyone" });
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);

		await save("save_banner", { audience: "none" });
		await inCountry(page, "DE");
		await page.goto("/");
		await expect.poll(() => hits.some((url) => url.includes("gtag/js"))).toBe(true);
		await expect(page.locator("#cookie-consent")).toHaveCount(0);
		await save("save_banner", { audience: "europe" });
	});

	test("a menu item to /#cookie-settings, made in the admin, opens the cookie choices", async ({
		page,
		context,
	}) => {
		const MENU = "footer_support";
		// The owner adds the link in EmDash's menu editor, as the admin text tells them to.
		const editor = await adminContext.newPage();
		await editor.goto(`/_emdash/admin/menus/${MENU}`);
		const welcome = editor.getByRole("dialog", { name: /Welcome to EmDash/ });
		await editor.addLocatorHandler(welcome, async () => {
			await welcome.getByRole("button", { name: "Get Started" }).click();
		});
		// EmDash 1.8's menu editor: Add items, the source Custom link, a label and a link.
		await editor.getByRole("button", { name: "Add items" }).first().click({ timeout: 60_000 });
		const dialog = editor.getByRole("dialog", { name: "Add items" });
		await dialog.getByRole("combobox", { name: "Source" }).click();
		await editor.getByRole("option", { name: "Custom link" }).click();
		// The admin says /#cookie-settings: EmDash's menu editor up to 1.4 refused a link that starts
		// with # (1.5 takes it, and the plugin opens the choices for either).
		await dialog.getByPlaceholder("Search your site, or enter a URL").fill("/#cookie-settings");
		await dialog.getByLabel("Label").fill("Cookie settings");
		await dialog.getByRole("button", { name: "Add 1 item" }).click();
		await expect(dialog.getByText(/Enter a URL|Enter a path/)).toHaveCount(0);
		await expect(dialog).toBeHidden();
		await editor.close();
		const menu = (await (
			await admin.get(`/_emdash/api/menus/${MENU}`, { headers: { "X-EmDash-Request": "1" } })
		).json()) as { data: { items: Array<{ id: string; customUrl: string | null }> } };
		const item = menu.data.items.find((each) => each.customUrl === "/#cookie-settings");
		expect(item).toBeDefined();

		try {
			await stubVendors(context);
			await inCountry(page, "US");
			await page.goto("/pricing");
			const link = page.locator("footer").getByRole("link", { name: "Cookie settings" });
			await expect(link).toHaveAttribute("href", "/#cookie-settings");
			await page.evaluate(() => scrollTo(0, 0));
			await expect(settingsButton(page)).toBeVisible();
			// While the link is on screen the floating button steps aside.
			await link.scrollIntoViewIfNeeded();
			await expect(settingsButton(page)).toBeHidden();

			// From the keyboard: Enter on the link opens the choices on this page, with no hash left.
			await link.focus();
			await page.keyboard.press("Enter");
			await expect(panel(page)).toBeVisible();
			expect(new URL(page.url()).pathname).toBe("/pricing");
			expect(new URL(page.url()).hash).toBe("");
			await page.keyboard.press("Escape");
			await expect(panel(page)).toBeHidden();
			await link.click();
			await expect(panel(page)).toBeVisible();
			expect(page.url()).not.toContain("#");
			await page.keyboard.press("Escape");

			// Arriving with the hash, for example from a page the banner script is not on: the choices
			// open, and the address is tidied.
			await page.goto("/#cookie-settings");
			await expect(panel(page)).toBeVisible();
			expect(page.url()).not.toContain("#");
		} finally {
			// Leave the shared test site's menus as seeded.
			await admin.delete(`/_emdash/api/menus/${MENU}/items/${item!.id}`, {
				headers: { "X-EmDash-Request": "1" },
			});
		}
	});
});

test.describe("tools with their own rules", () => {
	test("Cloudflare Web Analytics starts without asking unless told to wait", async ({
		page,
		context,
	}) => {
		await configure({ cloudflare: CLOUDFLARE_TOKEN, ga4: IDS.ga4 });
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		await expect.poll(() => hits).toEqual(["https://static.cloudflareinsights.com/beacon.min.js"]);
		await expect(page.locator("script[data-cf-beacon]")).toHaveAttribute(
			"data-cf-beacon",
			JSON.stringify({ token: CLOUDFLARE_TOKEN }),
		);

		await save("save_tools", { cloudflare_wait: true });
		hits.length = 0;
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect.poll(() => hits.some((url) => url.includes("cloudflareinsights"))).toBe(true);
	});

	test("Cloudflare Web Analytics alone needs no banner at all", async ({ page, context }) => {
		await configure({ cloudflare: CLOUDFLARE_TOKEN });
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await expect.poll(() => hits.length).toBe(1);
		await expect(page.locator("#cookie-consent")).toHaveCount(0);
		expect(await context.cookies()).toEqual([]);
	});

	test("Google Tag Manager waits for an answer, then gets it in the data layer", async ({
		page,
		context,
	}) => {
		await configure({ gtm: "GTM-TEST123" });
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);

		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect
			.poll(() => hits)
			.toEqual(["https://www.googletagmanager.com/gtm.js?id=GTM-TEST123"]);
		const layer = await dataLayer(page);
		const names = layer.map((entry) =>
			Array.isArray(entry) ? entry.slice(0, 2).join(" ") : (entry as { event?: string }).event,
		);
		// The answer is in the data layer before the container starts.
		expect(names).toEqual(["consent default", "consent update", "cookie_consent_update", "gtm.js"]);
	});

	test("HubSpot loads from the data centre named in the code pasted for it", async ({
		page,
		context,
	}) => {
		const said = await save("save_tools", {
			...NO_TOOLS,
			hubspot: `<script type="text/javascript" id="hs-script-loader" async defer src="//js-na2.hs-scripts.com/${IDS.hubspot}.js"></script>`,
			hubspot_eu: false,
		});
		expect(said).toContain("US West (NA2) data centre");
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect
			.poll(() => hits.filter((url) => url.includes("hs-scripts")))
			.toEqual([`https://js-na2.hs-scripts.com/${IDS.hubspot}.js`]);
	});

	test("a changed list of tools asks again", async ({ page, context }) => {
		await configure({ ga4: IDS.ga4 });
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect(banner(page)).toBeHidden();

		await save("save_tools", { meta: IDS.meta });
		hits.length = 0;
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);
	});
});

test.describe("pages and people that are never tracked", () => {
	test.beforeAll(async () => {
		await configure(IDS, {}, { exclude: "/pricing" });
	});

	// The script is the only thing the plugin adds; this text is inside it.
	const MARK = "cookie_consent_update";

	test("nothing is added to the admin, preview links, edit mode or excluded pages", async ({
		page,
		browser,
	}) => {
		const html = async (path: string) => (await page.request.get(path)).text();
		expect(await html("/")).toContain(MARK);
		expect(await html("/contact")).toContain(MARK);
		expect(await html("/?_preview=anything")).not.toContain(MARK);
		expect(await html("/pricing")).not.toContain(MARK);
		expect(await html("/_emdash/admin")).not.toContain(MARK);
		expect(await html("/_emdash/admin/login")).not.toContain(MARK);

		// An editor in the visual editor: the server leaves the script out.
		const editor = await browser.newContext({ storageState: await adminContext.storageState() });
		expect(await (await editor.request.get("/")).text()).toContain(MARK);
		await editor.addCookies([
			{ name: "emdash-edit-mode", value: "true", url: test.info().project.use.baseURL },
		]);
		expect(await (await editor.request.get("/")).text()).not.toContain(MARK);
		await editor.close();
	});

	test("a signed-in editor sees the banner but is not tracked", async ({ browser }) => {
		const editor = await browser.newContext({
			storageState: await adminContext.storageState(),
			timezoneId: "America/Chicago",
		});
		const hits = await stubVendors(editor);
		const page = await editor.newPage();
		await inCountry(page, "DE");
		await page.goto("/");
		await expect(page.locator("#emdash-toolbar")).toHaveCount(1);
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect(banner(page)).toBeHidden();
		await settle(page);
		expect(hits).toEqual([]);
		await editor.close();
	});

	test("a browser page never contacts a tracking host on its own", async ({ page, context }) => {
		// The whole public site, before any answer: one check across every page.
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		for (const path of ["/", "/pricing", "/contact", "/lead-test", "/?_preview=anything"]) {
			await page.goto(path);
			await settle(page);
		}
		expect(hits).toEqual([]);
	});
});

test.describe("enquiries", () => {
	test.beforeAll(async () => {
		await configure({ ga4: IDS.ga4, meta: IDS.meta });
		const response = await admin.post("/_emdash/api/plugins/emdash-forms/forms/create", {
			headers: { "X-EmDash-Request": "1" },
			data: {
				name: "Lead test",
				slug: "lead-test",
				pages: [
					{
						fields: [
							{ id: "name", type: "text", label: "Your name", name: "name", required: true },
							{ id: "email", type: "email", label: "Email", name: "email", required: true },
						],
					},
				],
				settings: { spamProtection: "none", confirmationMessage: "Thanks, we will be in touch." },
			},
		});
		// 409 when a retry runs against the same database: the form is already there.
		expect([200, 409]).toContain(response.status());
	});

	test("a click on a phone or email link is counted, without the number or address", async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/contact");
		// Email links would open a mail program; the click is still seen first.
		await page.evaluate(() => {
			document.addEventListener("click", (event) => event.preventDefault());
		});

		// Before an answer: noted on the page, sent to no one.
		await page.getByRole("link", { name: /hello@acme\.example/ }).click();
		expect(await dataLayer(page)).toContainEqual({ event: "enquiry", enquiry_type: "email" });
		expect(hits).toEqual([]);

		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect.poll(() => hits.length).toBeGreaterThan(0);
		await page.getByRole("link", { name: /sales@acme\.example/ }).click();
		const layer = await dataLayer(page);
		expect(layer).toContainEqual(["event", "generate_lead", { lead_source: "email" }]);
		expect(JSON.stringify(layer)).not.toContain("acme.example");

		await page.goto("/lead-test");
		await page.evaluate(() => {
			document.addEventListener("click", (event) => event.preventDefault());
		});
		await page.getByRole("link", { name: "Call us" }).click();
		const after = await dataLayer(page);
		expect(after).toContainEqual({ event: "enquiry", enquiry_type: "phone" });
		expect(after).toContainEqual(["event", "generate_lead", { lead_source: "phone" }]);
		expect(JSON.stringify(after)).not.toContain("5550100");
	});

	test("a form sent through the forms plugin is counted as a lead, once", async ({
		page,
		context,
	}) => {
		const hits = await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/lead-test");
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect.poll(() => hits.length).toBeGreaterThan(0);

		// A refused form is not a lead.
		await page.getByRole("button", { name: "Submit" }).click();
		await page.waitForTimeout(300);
		expect(await dataLayer(page)).not.toContainEqual({ event: "enquiry", enquiry_type: "form" });

		await page.getByLabel("Your name").fill("Ada Lovelace");
		await page.getByLabel("Email").fill("ada@example.com");
		await page.getByRole("button", { name: "Submit" }).click();
		await expect(page.getByText("Thanks, we will be in touch.")).toBeVisible();

		const layer = await dataLayer(page);
		const leads = layer.filter(
			(entry) => (entry as { enquiry_type?: string }).enquiry_type === "form",
		);
		expect(leads).toEqual([{ event: "enquiry", enquiry_type: "form" }]);
		expect(layer).toContainEqual(["event", "generate_lead", { lead_source: "form" }]);
		// Meta's queue holds the Lead event until its script (stubbed here) picks it up.
		const pixel = await page.evaluate(() =>
			(window as unknown as { fbq: { queue: ArrayLike<unknown>[] } }).fbq.queue.map((call) =>
				Array.from(call),
			),
		);
		expect(pixel).toContainEqual(["track", "Lead"]);
		// What was typed never leaves the form.
		expect(JSON.stringify([layer, pixel])).not.toMatch(/Ada|example\.com/);
	});

	test("with HubSpot on, a form's hidden hutk field carries HubSpot's visitor token only after Accept all", async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4, meta: IDS.meta, hubspot: IDS.hubspot });
		try {
			await stubVendors(context);
			await inCountry(page, "DE");
			const sent: Array<Record<string, unknown>> = [];
			await page.route("**/emdash-forms/submit", async (route) => {
				sent.push((route.request().postDataJSON() as { data: Record<string, unknown> }).data);
				await route.continue();
			});
			await page.goto("/lead-test");
			await expect(banner(page)).toBeVisible();
			const token = "0123456789abcdef0123456789abcdef";
			await page.evaluate((value) => {
				document.cookie = `hubspotutk=${value};path=/`;
				const field = document.createElement("input");
				field.type = "hidden";
				field.name = "hutk";
				field.value = "left-over";
				document.querySelector("form[data-ec-form]")!.append(field);
			}, token);
			const send = async () => {
				await page.getByLabel("Your name").fill("Ada Lovelace");
				await page.getByLabel("Email").fill("ada@example.com");
				await page.getByRole("button", { name: "Submit" }).click();
				await expect.poll(() => sent.length).toBeGreaterThan(0);
				return sent.splice(0).at(-1)!.hutk;
			};
			// Before an answer the field is emptied, whatever it held.
			expect(await send()).toBe("");
			await page.goto("/lead-test");
			await banner(page).getByRole("button", { name: "Accept all" }).click();
			await page.evaluate(() => {
				const field = document.createElement("input");
				field.type = "hidden";
				field.name = "hutk";
				document.querySelector("form[data-ec-form]")!.append(field);
			});
			expect(await send()).toBe(token);
		} finally {
			await configure({ ga4: IDS.ga4, meta: IDS.meta });
		}
	});

	test("turning the setting off stops counting", async ({ page, context }) => {
		await save("save_tools", { enquiries: false });
		await stubVendors(context);
		await inCountry(page, "US");
		await page.goto("/lead-test");
		await page.evaluate(() => {
			document.addEventListener("click", (event) => event.preventDefault());
		});
		await page.getByRole("link", { name: "Call us" }).click();
		expect(JSON.stringify(await dataLayer(page))).not.toContain("enquiry");
		await save("save_tools", { enquiries: true });
	});
});

test.describe("the consent record and the admin page", () => {
	test("each answer is recorded without personal details and counted on the Status tab", async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4, clarity: IDS.clarity });
		await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		const recorded = page.waitForRequest((request) => request.url().endsWith(`${API}/record`));
		await banner(page).getByRole("button", { name: "Reject all" }).click();
		const request = await recorded;
		expect(request.method()).toBe("POST");
		expect(JSON.parse(request.postData() ?? "{}")).toEqual({
			id: expect.stringMatching(/^[a-z0-9]{8,40}$/),
			a: false,
			m: false,
			v: expect.stringMatching(/^[a-z0-9]+$/),
			country: "DE",
		});

		// The public route takes nothing but that exact shape.
		for (const data of [
			{},
			{ id: "abcdefgh", a: true, m: true, v: "x", country: "DE", ip: "1.2.3.4" },
			{ id: "<script>", a: true, m: true, v: "x", country: "DE" },
			{ id: "abcdefgh", a: "yes", m: true, v: "x", country: "DE" },
			{ id: "abcdefgh", a: true, m: true, v: "x", country: "Germany" },
		]) {
			expect((await page.request.post(`${API}/record`, { data })).status()).toBe(400);
		}
		// A well-formed answer to a banner that is not the live one is dropped.
		const stale = await page.request.post(`${API}/record`, {
			data: { id: "abcdefgh", a: true, m: true, v: "stale", country: null },
		});
		expect(await stale.json()).toEqual({ success: true, data: { saved: false } });
		expect((await page.request.get(`${API}/record`)).status()).toBe(405);

		// The Status tab counts it. No address or browser detail is stored with it.
		await expect
			.poll(async () => {
				const status = await admin.post(`${API}/admin`, {
					headers: { "X-EmDash-Request": "1" },
					data: { type: "page_load", page: "/settings" },
				});
				return JSON.stringify(await status.json());
			})
			.toMatch(/"label":"Rejected all","value":[1-9]/);
	});

	test("the geo route answers with a country or nothing, and is never cached", async ({ page }) => {
		const plain = await page.request.get(`${API}/geo`);
		expect(await plain.json()).toEqual({ success: true, data: { country: null } });
		expect(plain.headers()["cache-control"]).toBe("private, no-store");
		const cloudflare = await page.request.get(`${API}/geo`, { headers: { "cf-ipcountry": "de" } });
		expect(await cloudflare.json()).toEqual({ success: true, data: { country: "DE" } });
	});

	test("an admin adds a tool on the admin page, and a wrong ID is explained", async ({
		browser,
	}) => {
		await configure({});
		const page = await adminContext.newPage();
		await page.goto(ADMIN_PAGE);
		const welcome = page.getByRole("dialog", { name: /Welcome to EmDash/ });
		await page.addLocatorHandler(welcome, async () => {
			await welcome.getByRole("button", { name: "Get Started" }).click();
		});
		await expect(page.getByRole("tab", { name: "Status" })).toBeVisible({ timeout: 60_000 });
		await expect(page.getByText("Nothing is being tracked yet")).toBeVisible();
		// The sidebar files the page under Marketing, by the plugin's full name.
		await expect(
			page.getByRole("link", { name: "Analytics & Cookies", exact: true }),
		).toBeVisible();

		await page.getByRole("tab", { name: "Tools" }).click();
		const ga = page.getByRole("textbox", { name: /Google Analytics: Measurement ID/ });
		await ga.fill("UA-12345678-1");
		await page.getByRole("button", { name: "Save tools" }).click();
		await expect(page.getByText("Nothing was saved. Please fix this first:")).toBeVisible();
		await expect(page.getByText(/That is an old Universal Analytics ID \(UA-\)/)).toBeVisible();
		// What was typed is still there to correct.
		await expect(ga).toHaveValue("UA-12345678-1");

		await ga.fill(
			`<script async src="https://www.googletagmanager.com/gtag/js?id=${IDS.ga4}"></script>`,
		);
		await page.getByRole("button", { name: "Save tools" }).click();
		await expect(
			page.getByText("Saved. It can take a few minutes to reach visitors."),
		).toBeVisible();
		await expect(ga).toHaveValue(IDS.ga4);

		await page.getByRole("tab", { name: "Status" }).click();
		await expect(
			page.getByText(
				"Google Analytics: on. Waits for visitors in Europe and the UK to accept Analytics cookies. Loads for everyone else without asking.",
			),
		).toBeVisible();
		await expect(page.getByText("The banner has no link to your privacy policy")).toBeHidden();
		// The company behind the plugin is named only in the admin's help line at the foot.
		await expect(helpLinks(page)).toHaveCount(3);
		const words = await page.locator("main").evaluate((main) => {
			const copy = main.cloneNode(true) as HTMLElement;
			for (const link of copy.querySelectorAll('a[href^="https://moorage.dev"]')) link.remove();
			return copy.textContent ?? "";
		});
		expect(words).not.toMatch(/moorage/i);
		await page.close();

		// And the visitor's page now carries the tool.
		const visitor = await browser.newContext();
		const hits = await stubVendors(visitor);
		const site = await visitor.newPage();
		await inCountry(site, "US");
		await site.goto("/");
		await expect
			.poll(() => hits)
			.toEqual([`https://www.googletagmanager.com/gtag/js?id=${IDS.ga4}`]);
		// Everything the plugin put on the page: its script and the banner it built.
		const emitted = await site.evaluate(() => {
			const scripts = [...document.scripts].map((script) => script.textContent ?? "");
			const own = scripts.filter((code) => code.includes("cookie_consent_update"));
			return (
				own.join("") + (document.querySelector("#cookie-consent")?.shadowRoot?.innerHTML ?? "")
			);
		});
		expect(emitted).toContain("Cookie settings");
		expect(emitted).not.toMatch(/moorage/i);
		await visitor.close();
	});
});

test.describe("the Status tab", () => {
	/** A signed-in admin page on the plugin, past EmDash's first-visit welcome. */
	async function openAdmin(viewport?: { width: number; height: number }): Promise<Page> {
		const page = await adminContext.newPage();
		if (viewport) await page.setViewportSize(viewport);
		const welcome = page.getByRole("dialog", { name: /Welcome to EmDash/ });
		await page.addLocatorHandler(welcome, async () => {
			await welcome.getByRole("button", { name: "Get Started" }).click();
		});
		await page.goto(ADMIN_PAGE);
		await expect(page.getByRole("tab", { name: "Status" })).toBeVisible({ timeout: 60_000 });
		return page;
	}

	test("is two checklists with links out, the answers chart and a consent log download", async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4, clarity: IDS.clarity });
		await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await banner(page).getByRole("button", { name: "Reject all" }).click();
		await expect
			.poll(async () => {
				const status = await admin.post(`${API}/admin`, {
					headers: { "X-EmDash-Request": "1" },
					data: { type: "page_load", page: "/settings" },
				});
				return JSON.stringify(await status.json());
			})
			.toMatch(/Last answer received (just now|\d+ minutes? ago)/);

		const status = await openAdmin();
		await expect(status.getByRole("heading", { name: "Analytics & Cookies" })).toBeVisible();
		for (const name of ["Tracking", "Cookie consent", "What loads on your site"]) {
			await expect(status.getByRole("heading", { name, exact: true })).toBeVisible();
		}
		await expect(status.getByText("✓ Microsoft Clarity: on.")).toBeVisible();
		await expect(status.getByRole("link", { name: "Open Clarity" })).toHaveAttribute(
			"href",
			`https://clarity.microsoft.com/projects/view/${IDS.clarity}/dashboard`,
		);
		await expect(status.getByRole("link", { name: "Open Tag Assistant" })).toHaveAttribute(
			"href",
			"https://tagassistant.google.com/",
		);
		await expect(status.getByText("✓ Links to your privacy policy: /privacy")).toBeVisible();
		await expect(status.getByText(/Last answer received/)).toBeVisible();
		await expect(status.locator("canvas").first()).toBeVisible();

		// The download is a plain link the admin signed; it works without EmDash's header.
		const href = await status
			.getByRole("link", { name: "Download the consent log (CSV)" })
			.getAttribute("href");
		expect(href).toMatch(/\/_emdash\/api\/plugins\/analytics-consent\/export\?expires=\d+&sig=/);
		const download = await page.request.get(href!);
		expect(download.status()).toBe(200);
		expect(download.headers()["content-type"]).toBe("text/csv; charset=utf-8");
		const csv = await download.text();
		expect(csv.split("\r\n")[0]).toBe(
			"Date and time (UTC),Country,Answer,Analytics,Marketing,Banner version,Reference",
		);
		expect(csv).toMatch(
			/\r\n\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},DE,Rejected all,no,no,[a-z0-9]+,[a-z0-9]+\r\n/,
		);
		// Changed by one character, it is refused.
		const tampered = await page.request.get(href!.replace(/sig=./, "sig=A"));
		expect(tampered.status()).toBe(403);
		await status.close();
	});

	test("Check what loads fetches the site's own pages and reports on Status", async () => {
		await configure({ ga4: IDS.ga4 });
		const status = await openAdmin();
		await expect(status.getByText("Not checked yet.")).toBeVisible();
		await status.getByRole("button", { name: "Check what loads" }).click();
		await expect(status.getByText(/^Checked \d pages? (just now|1 minute ago) \(/)).toBeVisible({
			timeout: 60_000,
		});
		await expect(status.getByText("The check could not run")).toBeHidden();
		await expect(status.getByRole("button", { name: "Check again" })).toBeVisible();

		const shots = process.env.DEMO_SITE_SHOTS_DIR;
		if (shots) {
			const { growToContent } = await import("./full-shot.js");
			await growToContent(status, 1280, 900);
			await status.screenshot({ path: `${shots}/status-desktop.png`, fullPage: true });
			await growToContent(status, 390, 844);
			await status.screenshot({ path: `${shots}/status-phone.png`, fullPage: true });
		}
		await status.close();
	});

	test("the banner colours fold away under Colours, and save from there", async () => {
		await configure({ ga4: IDS.ga4 });
		// Start from the theme's colours and no colours of our own, whatever an earlier test left.
		await save("save_colours", {
			colour_set: "own",
			color_background: "",
			color_text: "",
			color_accent: "",
			dark_background: "",
			dark_text: "",
			dark_accent: "",
		});
		await save("save_colours", { colour_set: "theme" });
		const page = await openAdmin();
		await page.getByRole("tab", { name: "Banner" }).click();
		const background = page.getByRole("textbox", { name: /Banner background colour/ });
		await expect(background).toBeHidden();
		await page.getByRole("button", { name: "Colours" }).click();
		await expect(
			page.getByRole("radio", { name: "Your theme's colours (recommended)" }),
		).toBeChecked();
		// The colour boxes show only under My own colours.
		await expect(background).toBeHidden();
		await page.getByRole("radio", { name: "My own colours" }).check();
		await background.fill("#fbf7f0");
		await page.getByRole("textbox", { name: /Banner text colour/ }).fill("#3b2a1a");
		await page.getByRole("button", { name: "Save colours" }).click();
		await expect(
			page.getByText("Saved. It can take a few minutes to reach visitors."),
		).toBeVisible();
		// Still open after the save, showing what was saved.
		await expect(background).toHaveValue("#fbf7f0");
		await page.close();
		await save("save_colours", {
			colour_set: "own",
			color_background: "",
			color_text: "",
			color_accent: "",
		});
		await save("save_colours", { colour_set: "theme" });
	});

	test("a colour set chosen under Colours dresses the banner, in light and dark", async ({
		page: visitor,
	}) => {
		await configure({ ga4: IDS.ga4 });
		await save("save_colours", { colour_set: "theme" });
		const page = await openAdmin();
		await page.getByRole("tab", { name: "Banner" }).click();
		await page.getByRole("button", { name: "Colours" }).click();
		await page.getByRole("radio", { name: "Warm cream with brown buttons" }).check();
		// A set needs no colour boxes: it has its own dark version.
		await expect(page.getByRole("textbox", { name: /Banner background colour/ })).toBeHidden();
		await expect(page.getByRole("textbox", { name: /Dark mode/ })).toHaveCount(0);
		const shots = process.env.DEMO_SITE_SHOTS_DIR;
		if (shots) {
			const form = page
				.getByRole("radio", { name: "My own colours" })
				.locator("xpath=ancestor::form");
			await form.screenshot({ path: `${shots}/colours-choice-banner.png` });
		}
		await page.getByRole("button", { name: "Save colours" }).click();
		await expect(
			page.getByText("Saved. It can take a few minutes to reach visitors."),
		).toBeVisible();
		await expect(page.getByRole("radio", { name: "Warm cream with brown buttons" })).toBeChecked();
		await page.close();

		const look = () =>
			visitor.evaluate(() => {
				const root = document.getElementById("cookie-consent")!.shadowRoot!;
				const sheet = getComputedStyle(root.querySelector(".b")!);
				const button = getComputedStyle(root.querySelector(".p")!);
				return [sheet.backgroundColor, sheet.color, button.backgroundColor, button.color];
			});
		await visitor.goto("/?cookie_preview=light");
		await expect(banner(visitor)).toBeVisible();
		expect(await look()).toEqual([
			"rgb(251, 247, 240)",
			"rgb(43, 36, 32)",
			"rgb(138, 59, 18)",
			"rgb(255, 255, 255)",
		]);
		await visitor.goto("/?cookie_preview=dark");
		await expect(banner(visitor)).toBeVisible();
		expect(await look()).toEqual([
			"rgb(42, 36, 32)",
			"rgb(245, 237, 227)",
			"rgb(224, 168, 114)",
			"rgb(20, 20, 20)",
		]);

		// For the founder: every set on the banner, light and dark.
		if (shots) {
			const { COLOUR_SETS } = await import("../../../packages/plugin-analytics/src/colour-sets.js");
			await visitor.setViewportSize({ width: 1100, height: 520 });
			for (const set of COLOUR_SETS) {
				await save("save_colours", { colour_set: set.id });
				for (const scheme of ["light", "dark"] as const) {
					await visitor.emulateMedia({ colorScheme: scheme });
					await visitor.goto(`/?cookie_preview=${scheme}`);
					await expect(banner(visitor)).toBeVisible();
					await visitor.waitForTimeout(400);
					await visitor.screenshot({ path: `${shots}/banner-${set.id}-${scheme}.png` });
				}
			}
		}
		await save("save_colours", { colour_set: "theme" });
	});

	test("every tab fits a 390 px phone: tabs, fields, dropdowns and their choices", async ({
		browser,
	}) => {
		test.setTimeout(240_000);
		// The longest page there is: four tools, Tag Manager loading at once, every warning.
		await configure(
			{ ga4: IDS.ga4, gtm: "GTM-TEST123", clarity: IDS.clarity, meta: IDS.meta },
			{ policy_url: "", settings_button: false },
			{ gtm_loading: "immediate" },
		);
		await save("save_colours", { colour_set: "own" });
		const width = 390;
		const phone = await browser.newContext({
			storageState: await adminContext.storageState(),
			viewport: { width, height: 844 },
			isMobile: true,
			hasTouch: true,
		});
		const page = await phone.newPage();
		const welcome = page.getByRole("dialog", { name: /Welcome to EmDash/ });
		await page.addLocatorHandler(welcome, async () => {
			await welcome.getByRole("button", { name: "Get Started" }).click();
		});
		await page.goto(ADMIN_PAGE);
		const tabs = page.getByRole("tab");
		await expect(tabs.first()).toBeVisible({ timeout: 60_000 });
		// Order and meaning stay: Status, then the tools, the banner, and Advanced.
		expect(await tabs.allTextContents()).toEqual(["Status", "Tools", "Banner", "Advanced"]);

		/**
		 * Everything on the plugin's page that reaches past its column (the page's own margin on
		 * the left, as measured on Status, mirrored on the right), whether or not a scrolling box
		 * hides it, and any box in the page that scrolls sideways. EmDash's closed side menu (off
		 * screen to the left) and the hidden inputs behind radios and switches are not counted.
		 * Linux fonts (CI) are wider than macOS ones, so tabs and dropdowns, which never wrap,
		 * must leave 16 px to spare.
		 */
		const outside = (margin?: number) =>
			page.evaluate((baseline) => {
				const title = [...document.querySelectorAll("h1, h2")].find(
					(h) => h.textContent?.trim() === "Analytics & Cookies",
				)!;
				const left = title.getBoundingClientRect().left;
				const edge = window.innerWidth - (baseline ?? left);
				const main = title.closest("main") ?? document.body;
				const sticks = (el: Element) => {
					const r = el.getBoundingClientRect();
					if (r.width <= 1 || r.height <= 1 || r.right <= 0) return false;
					const style = getComputedStyle(el);
					if (style.visibility === "hidden" || style.display === "none") return false;
					const role = el.getAttribute("role");
					const spare = role === "tab" || role === "combobox" ? 16 : 0;
					return r.right > edge - spare + 0.5;
				};
				const name = (el: Element) =>
					`<${el.tagName.toLowerCase()}> "${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim().slice(0, 60)}"`;
				const found: string[] = [];
				if (baseline !== undefined && Math.abs(left - baseline) > 0.5) {
					found.push(`the page moved sideways: its title starts at ${Math.round(left)}`);
				}
				for (const el of main.querySelectorAll("*")) {
					const { overflowX } = getComputedStyle(el);
					if (
						(overflowX === "auto" || overflowX === "scroll") &&
						el.scrollWidth > el.clientWidth + 1
					) {
						found.push(`${name(el)} scrolls sideways (${el.scrollWidth} > ${el.clientWidth})`);
					}
					if (!sticks(el) || (el.parentElement && sticks(el.parentElement))) continue;
					const r = el.getBoundingClientRect();
					found.push(
						`${name(el)} (${Math.round(r.left)}..${Math.round(r.right)} > ${Math.round(edge)})`,
					);
				}
				if (document.documentElement.scrollWidth > window.innerWidth) {
					found.push(`page scrolls sideways: ${document.documentElement.scrollWidth}`);
				}
				return found;
			}, margin);
		/** Every dropdown on the tab, closed and with its choices open. */
		const dropdowns = async () => {
			const found: string[] = [];
			for (const box of await page.getByRole("combobox").all()) {
				if (!(await box.isVisible())) continue;
				await box.scrollIntoViewIfNeeded();
				await box.click();
				const options = page.getByRole("option");
				await expect(options.first()).toBeVisible();
				for (const option of await options.all()) {
					const r = (await option.boundingBox())!;
					if (r.x < 0 || r.x + r.width > width) {
						found.push(`choice "${await option.textContent()}" (${Math.round(r.x + r.width)})`);
					}
				}
				await page.keyboard.press("Escape");
				await expect(options).toHaveCount(0);
			}
			return found;
		};

		await expect(page.getByRole("heading", { name: "What loads on your site" })).toBeVisible();
		expect(await outside(), "Status").toEqual([]);
		const margin = await page
			.getByRole("heading", { name: "Analytics & Cookies" })
			.evaluate((h) => h.getBoundingClientRect().left);
		await page.getByRole("tab", { name: "Tools" }).click();
		await expect(page.getByRole("button", { name: "Save tools" })).toBeVisible();
		expect(await outside(margin), "Tools").toEqual([]);
		await page.getByRole("tab", { name: "Banner" }).click();
		await expect(page.getByRole("button", { name: "Save banner" })).toBeVisible();
		await page.getByRole("button", { name: "Colours" }).first().click();
		await expect(page.getByRole("textbox", { name: /Dark mode: button colour/ })).toBeVisible();
		expect(await outside(margin), "Banner").toEqual([]);
		expect(await dropdowns(), "Banner dropdowns").toEqual([]);
		await page.getByRole("tab", { name: "Advanced" }).click();
		await expect(page.getByRole("button", { name: "Save", exact: true }).first()).toBeVisible();
		expect(await outside(margin), "Advanced").toEqual([]);
		expect(await dropdowns(), "Advanced dropdowns").toEqual([]);
		await phone.close();

		await save("save_colours", {
			colour_set: "own",
			color_background: "",
			color_text: "",
			color_accent: "",
		});
		await save("save_colours", { colour_set: "theme" });
		await configure({});
	});
});

test("an admin sees the help line under every tab, and the switch under Advanced hides it", async ({
	page,
}) => {
	const guide = "add-google-analytics-and-a-cookie-banner-to-emdash";
	const open = async () => {
		await page.goto(ADMIN_PAGE);
		await expect(page.getByRole("tab", { name: "Status" })).toBeVisible({ timeout: 60_000 });
	};
	const welcome = page.getByRole("dialog", { name: /Welcome to EmDash/ });
	await page.addLocatorHandler(welcome, async () => {
		await welcome.getByRole("button", { name: "Get Started" }).click();
	});
	await open();
	await expectHelpLine(page, guide);
	await page.getByRole("tab", { name: "Banner" }).click();
	await expectHelpLine(page, guide);
	await page.getByRole("tab", { name: "Advanced" }).click();
	await expectHelpLine(page, guide);

	await setHidden(page, true);
	await expect(page.getByText("Saved. The help line is hidden.")).toBeVisible();
	await expect(helpLinks(page)).toHaveCount(0);
	await open();
	await expect(helpLinks(page)).toHaveCount(0);

	// Back as it was, for the tests after this one.
	await page.getByRole("tab", { name: "Advanced" }).click();
	await setHidden(page, false);
	await expect(page.getByText("Saved. The help line shows again.")).toBeVisible();
	await expectHelpLine(page, guide);
});

test.describe("added in 0.4", () => {
	const EMBED_HOSTS = [
		"youtube.com",
		"youtube-nocookie.com",
		"vimeo.com",
		"google.com",
		"example.com",
	];
	const isEmbed = (url: URL) =>
		EMBED_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));

	/** Answer every video, map and other embedded page locally, and note what was asked for. */
	async function stubEmbeds(context: BrowserContext): Promise<string[]> {
		const hits: string[] = [];
		await context.route(isEmbed, async (route) => {
			hits.push(route.request().url());
			await route.fulfill({ status: 200, contentType: "text/html", body: "<p>player</p>" });
		});
		return hits;
	}
	const held = (page: Page) => page.locator("[data-cc-held]");

	test("the banner names the held videos and maps, and Choose has a switch that releases them", async ({
		page,
		context,
	}) => {
		// Google Analytics only: no Marketing tools, so the videos get a purpose of their own.
		await configure({ ga4: IDS.ga4 });
		// None named yet, also on a retry.
		for (const name of ["YouTube", "Vimeo", "Google Maps"]) {
			await admin.post(`${API}/admin`, {
				headers: { "X-EmDash-Request": "1" },
				data: { type: "block_action", action_id: `forget_held:${name}` },
			});
		}
		const hits = await stubVendors(context);
		const embeds = await stubEmbeds(context);
		await inCountry(page, "DE");
		// The first view of a page with them tells the plugin which providers the site has; the
		// banner names them once an Admin says so on the Status tab.
		await page.goto("/embeds-test");
		await expect(held(page)).toHaveCount(3);
		const pending = await admin.post(`${API}/admin`, {
			headers: { "X-EmDash-Request": "1" },
			data: { type: "page_load", page: "/settings" },
		});
		expect(JSON.stringify(await pending.json())).toContain(
			"Your pages show videos or maps from YouTube, Vimeo and Google Maps",
		);
		await page.reload();
		await expect(banner(page)).not.toContainText("YouTube");
		// Not named yet: Accept all does not release them; each waits for its own Load button.
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await settle(page);
		await expect(held(page)).toHaveCount(3);
		expect(embeds.some((url) => /youtube|vimeo|google\.com\/maps/.test(url))).toBe(false);
		// That answer loaded Google Analytics; from here on only the videos' own switch is used.
		hits.splice(0);
		const naming = await admin.post(`${API}/admin`, {
			headers: { "X-EmDash-Request": "1" },
			data: { type: "block_action", action_id: "name_held" },
		});
		expect(naming.ok()).toBe(true);
		await page.reload();
		await expect(banner(page)).toContainText(
			"We would like to use analytics cookies to see how this site is used. Videos and maps from YouTube, Vimeo and Google Maps set their own cookies, so they wait for your choice. Essential cookies are always on.",
		);
		await banner(page).getByRole("button", { name: "Choose" }).click();
		await expect(panel(page)).toContainText(
			"Shows videos and maps from other sites, which set their own cookies. Used by: YouTube, Vimeo, Google Maps.",
		);
		await panel(page).getByRole("switch", { name: "Videos and maps" }).check();
		await panel(page).getByRole("button", { name: "Save my choices" }).click();
		await expect(held(page)).toHaveCount(0);
		await expect.poll(() => embeds.some((url) => url.includes("youtube.com/embed"))).toBe(true);
		await settle(page);
		expect(hits).toEqual([]);
		// The Status tab says so.
		const status = await admin.post(`${API}/admin`, {
			headers: { "X-EmDash-Request": "1" },
			data: { type: "page_load", page: "/settings" },
		});
		expect(JSON.stringify(await status.json())).toContain(
			"Videos and maps from YouTube, Vimeo and Google Maps wait until visitors allow them",
		);
	});

	test("videos and maps wait for Marketing, with a Load button for each; other embeds do not", async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4, meta: IDS.meta });
		await stubVendors(context);
		const hits = await stubEmbeds(context);
		await inCountry(page, "DE");
		await page.goto("/embeds-test");
		await expect(banner(page)).toBeVisible();
		await expect(held(page)).toHaveCount(3);
		await expect(
			page.getByText("This video is shown by YouTube, which may set cookies."),
		).toBeVisible();
		await expect(
			page.getByText("This map is shown by Google Maps, which may set cookies."),
		).toBeVisible();
		await expect(
			page.getByText("This video is shown by Vimeo, which may set cookies."),
		).toBeVisible();
		await settle(page);
		// The page that is not a video or map loads as before; nothing else does.
		expect(hits.map((url) => new URL(url).hostname)).toEqual(["example.com"]);

		await page.getByRole("button", { name: "Load the map" }).click();
		await expect(page.locator('iframe[src*="google.com/maps"]')).toHaveCount(1);
		await expect(held(page)).toHaveCount(2);
		expect(hits.some((url) => url.includes("youtube"))).toBe(false);

		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect(held(page)).toHaveCount(0);
		await expect(page.locator('iframe[src*="youtube.com/embed/dQw4w9WgXcQ"]')).toHaveCount(1);
		await expect(page.locator('iframe[src*="player.vimeo.com/video/76979871"]')).toHaveCount(1);
		await expect.poll(() => hits.some((url) => url.includes("youtube.com/embed"))).toBe(true);

		// The answer is remembered: on the next visit they load straight away.
		await page.reload();
		await expect(page.locator('iframe[src*="youtube.com/embed"]')).toHaveCount(1);
		await expect(held(page)).toHaveCount(0);
	});

	test("where nobody is asked, videos and maps render as before, with no placeholder", async ({
		page,
		context,
	}) => {
		await stubVendors(context);
		await stubEmbeds(context);
		await configure({ cloudflare: CLOUDFLARE_TOKEN });
		await page.goto("/embeds-test");
		await expect(page.locator('iframe[src*="youtube.com/embed"]')).toHaveCount(1);
		await expect(held(page)).toHaveCount(0);
		await expect(page.locator(".cc-held")).toHaveCount(0);
		await configure({});
		await page.goto("/embeds-test");
		await expect(page.locator('iframe[src*="google.com/maps"]')).toHaveCount(1);
		await expect(page.locator(".cc-held")).toHaveCount(0);
	});

	test("on a page excluded from tracking there is no banner, and videos and maps still wait", async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4 }, {}, { exclude: "/embeds-test" });
		const hits = await stubVendors(context);
		const embeds = await stubEmbeds(context);
		await inCountry(page, "DE");
		await page.goto("/embeds-test");
		await expect(held(page)).toHaveCount(3);
		await expect(page.getByRole("button", { name: "Load the video" }).first()).toBeVisible();
		await expect(banner(page)).toHaveCount(0);
		await settle(page);
		expect(embeds.some((url) => /youtube|vimeo|google/.test(url))).toBe(false);
		expect(hits).toEqual([]);
		await configure({ ga4: IDS.ga4 });
	});

	test("a visitor who is not asked gets the videos straight away", async ({ page, context }) => {
		await configure({ ga4: IDS.ga4 });
		await stubVendors(context);
		await stubEmbeds(context);
		await inCountry(page, "US");
		await page.goto("/embeds-test");
		await expect(page.locator('iframe[src*="youtube.com/embed"]')).toHaveCount(1);
		await expect(held(page)).toHaveCount(0);
		await expect(page.getByText("may set cookies")).toHaveCount(0);
	});

	test("the banner and the placeholders speak the page's language", async ({ page, context }) => {
		await configure({ ga4: IDS.ga4, meta: IDS.meta });
		await stubVendors(context);
		await stubEmbeds(context);
		await inCountry(page, "DE");
		// The same page, marked as German, as a German site's theme would mark it.
		await page.route("**/embeds-test", async (route) => {
			const response = await route.fetch();
			const html = (await response.text()).replace('<html lang="en"', '<html lang="de"');
			await route.fulfill({ response, body: html });
		});
		const words = page.waitForResponse((response) => response.url().includes(`${API}/words?l=de`));
		await page.goto("/embeds-test");
		const answer = await words;
		expect(answer.headers()["cache-control"]).toBe("public, max-age=86400");
		expect((await answer.json()).data.t.accept).toBe("Alle akzeptieren");
		const german = page.getByRole("region", { name: "Dürfen wir Cookies verwenden?" });
		await expect(german).toBeVisible();
		await expect(german).toContainText(
			"Wir möchten Statistik-Cookies verwenden, um zu sehen, wie diese Website genutzt wird, und Marketing-Cookies, um unsere Werbung zu messen. Zu Marketing gehören auch Videos und Karten von YouTube, Vimeo und Google Maps. Notwendige Cookies sind immer aktiv.",
		);
		await expect(german.getByRole("button", { name: "Alle akzeptieren" })).toBeVisible();
		await expect(german.getByRole("button", { name: "Alle ablehnen" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Video laden" }).first()).toBeVisible();
		await expect(page.getByRole("button", { name: "Karte laden" })).toBeVisible();

		// An English page shows exactly the English banner, and fetches no words.
		await page.unroute("**/embeds-test");
		const asked: string[] = [];
		page.on("request", (request) => asked.push(request.url()));
		await page.goto("/embeds-test");
		await expect(banner(page)).toBeVisible();
		await expect(banner(page).getByRole("button", { name: "Accept all" })).toBeVisible();
		expect(asked.filter((url) => url.includes("/words?"))).toEqual([]);
	});

	test("an admin's own button words are shown as typed", async ({ page, context }) => {
		await configure({ ga4: IDS.ga4 });
		await stubVendors(context);
		await inCountry(page, "DE");
		await save("save_wording", { label_accept: "Yes, that's fine", label_reject: "No, thank you" });
		await page.goto("/");
		await expect(banner(page).getByRole("button", { name: "Yes, that's fine" })).toBeVisible();
		await expect(banner(page).getByRole("button", { name: "No, thank you" })).toBeVisible();
		await save("save_wording", { label_accept: "", label_reject: "" });
		await page.goto("/");
		await expect(banner(page).getByRole("button", { name: "Accept all" })).toBeVisible();
	});

	test("with Astro's <ClientRouter />, the banner and the Cookies button stay through page changes", async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4, meta: IDS.meta });
		const hits = await stubVendors(context);
		await stubEmbeds(context);
		await inCountry(page, "DE");
		// Both pages once by hand first: the dev server may reload a page the first time it bundles the router.
		await page.goto("/embeds-test?router=1&page=2");
		await expect(banner(page)).toBeVisible();
		await page.goto("/embeds-test?router=1");
		await expect(banner(page)).toBeVisible();
		// A page change by the router, not a new page load.
		await page.evaluate(() => ((window as unknown as { soft: boolean }).soft = true));
		await page.locator("#next").click();
		await expect(page.getByRole("heading", { name: "Embeds test, page two" })).toBeVisible();
		expect(await page.evaluate(() => (window as unknown as { soft?: boolean }).soft)).toBe(true);
		await expect(banner(page)).toBeVisible();
		await expect(page.locator("html")).toHaveAttribute("data-cookie-consent", "asking");
		await expect(held(page)).toHaveCount(3);
		await settle(page);
		expect(hits).toEqual([]);

		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect(held(page)).toHaveCount(0);
		await expect.poll(() => hits.some((url) => url.includes("gtag/js"))).toBe(true);
		await page.locator("#first").click();
		await expect(page.getByRole("heading", { name: "Embeds test", exact: true })).toBeVisible();
		expect(await page.evaluate(() => (window as unknown as { soft?: boolean }).soft)).toBe(true);
		await expect(banner(page)).toBeHidden();
		// Back in the page (the small Cookies button steps aside while the page's own link is on screen).
		await expect(page.locator("#cookie-consent")).toHaveCount(1);
		await expect(page.locator('iframe[src*="youtube.com/embed"]')).toHaveCount(1);
		// The link in the new page's text opens the choices.
		await page.locator("#menu-cookies").click();
		await expect(panel(page)).toBeVisible();
	});

	test("on another address than the site's, the banner shows but no tool loads", async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4, meta: IDS.meta });
		const hits = await stubVendors(context);
		const site = new URL(test.info().project.use.baseURL ?? "http://localhost:4399");
		test.skip(site.hostname !== "localhost", "needs the site to run on localhost");
		// The same server under another name: whichever loopback address it listens on.
		let other: URL | undefined;
		for (const name of ["127.0.0.1", "[::1]"]) {
			const candidate = new URL(site);
			candidate.hostname = name;
			const ok = await page.request
				.get(new URL("/", candidate).href)
				.then((response) => response.ok())
				.catch(() => false);
			if (ok) {
				other = candidate;
				break;
			}
		}
		test.skip(!other, "the site answers on localhost only");
		await page.route(`**${API}/geo`, (route) =>
			route.fulfill({ json: { success: true, data: { country: "DE" } } }),
		);
		const recorded: string[] = [];
		page.on("request", (request) => {
			if (request.url().endsWith(`${API}/record`)) recorded.push(request.url());
		});
		await page.goto(new URL("/", other!).href);
		await expect(banner(page)).toBeVisible();
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await settle(page);
		expect(hits).toEqual([]);
		expect(recorded).toEqual([]);
	});

	test("the consent record keeps the country the server saw", async ({ page, context }) => {
		await configure({ ga4: IDS.ga4 });
		await stubVendors(context);
		await inCountry(page, "DE");
		// As Cloudflare would say where the visitor really is, whatever the browser sends.
		await page.route(`**${API}/record`, (route) =>
			route.continue({ headers: { ...route.request().headers(), "cf-ipcountry": "FR" } }),
		);
		await page.goto("/");
		const sent = page.waitForResponse((response) => response.url().endsWith(`${API}/record`));
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await sent;
		const status = await admin.post(`${API}/admin`, {
			headers: { "X-EmDash-Request": "1" },
			data: { type: "page_load", page: "/settings" },
		});
		const url = JSON.stringify(await status.json()).match(
			/https?:\/\/[^"]+\/_emdash\/api\/plugins\/analytics-consent\/export\?[^"]+/,
		)?.[0];
		expect(url).toBeDefined();
		const csv = await (await admin.get(url!)).text();
		const mine = csv.split("\r\n").filter((line) => line.includes("Accepted all"));
		expect(mine[0]).toContain(",FR,");
	});

	test('"Ask everyone again" shows the banner again to a visitor who answered', async ({
		page,
		context,
	}) => {
		await configure({ ga4: IDS.ga4 });
		await stubVendors(context);
		await inCountry(page, "DE");
		await page.goto("/");
		await banner(page).getByRole("button", { name: "Reject all" }).click();
		await page.reload();
		await expect(banner(page)).toBeHidden();
		const response = await admin.post(`${API}/admin`, {
			headers: { "X-EmDash-Request": "1" },
			data: { type: "block_action", action_id: "ask_again" },
		});
		expect(JSON.stringify(await response.json())).toContain("Every visitor will be asked again.");
		await page.reload();
		await expect(banner(page)).toBeVisible();
	});

	test("Plausible and Umami count visits without a banner; LinkedIn and TikTok wait for Marketing", async ({
		page,
		context,
	}) => {
		const hits: string[] = [];
		await context.route(
			(url) =>
				["plausible.io", "cloud.umami.is", "snap.licdn.com", "analytics.tiktok.com"].includes(
					url.hostname,
				),
			async (route) => {
				hits.push(new URL(route.request().url()).hostname);
				await route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
			},
		);
		await stubVendors(context);
		await inCountry(page, "DE");
		await configure({ plausible: "acme.test", umami: "94db1cb1-74f4-4a40-ad6c-962362670409" });
		await page.goto("/");
		await expect.poll(() => [...new Set(hits)].sort()).toEqual(["cloud.umami.is", "plausible.io"]);
		await expect(page.locator("#cookie-consent")).toHaveCount(0);

		hits.length = 0;
		await configure({ linkedin: "1234567", tiktok: "CABC123DEF456GHI789J" });
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		await settle(page);
		expect(hits).toEqual([]);
		await banner(page).getByRole("button", { name: "Accept all" }).click();
		await expect
			.poll(() => [...new Set(hits)].sort())
			.toEqual(["analytics.tiktok.com", "snap.licdn.com"]);
	});

	test("other scripts can read the answer, and hear when it changes", async ({ page, context }) => {
		await configure({ ga4: IDS.ga4, meta: IDS.meta });
		await stubVendors(context);
		await inCountry(page, "DE");
		await page.addInitScript(() => {
			const seen: unknown[] = [];
			(window as unknown as { seen: unknown[] }).seen = seen;
			document.addEventListener("cookie-consent:change", (event) =>
				seen.push((event as CustomEvent).detail),
			);
		});
		await page.goto("/");
		await expect(banner(page)).toBeVisible();
		const read = () =>
			page.evaluate(() => (window as unknown as { cookieConsent?: unknown }).cookieConsent);
		expect(await read()).toEqual({ analytics: false, marketing: false });
		await banner(page).getByRole("button", { name: "Choose" }).click();
		await panel(page).getByRole("switch", { name: "Analytics" }).check();
		await panel(page).getByRole("button", { name: "Save my choices" }).click();
		expect(await read()).toEqual({ analytics: true, marketing: false });
		expect(await page.evaluate(() => (window as unknown as { seen: unknown[] }).seen)).toEqual([
			{ analytics: false, marketing: false },
			{ analytics: true, marketing: false },
		]);
	});
});
