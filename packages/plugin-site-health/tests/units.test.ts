// Copyright 2026 GoSi Tech. Licensed under the MIT License; see LICENSE.

import type { PluginContext } from "emdash";
import { describe, expect, it } from "vitest";

import { details, emailStatus, rowText, when } from "../src/admin.js";
import { parseRecipients } from "../src/alerts.js";
import {
	afterExternal,
	afterOwnPage,
	afterOwnPath,
	isRefusedHost,
	verdict,
	type Outcome,
} from "../src/check.js";
import { searchRow, sitemapAnswers } from "../src/checklist.js";
import { entryPath, linksInData, scanHtml } from "../src/extract.js";
import { describe as words, foundOn, type LinkRow } from "../src/model.js";
import { isMidUpdate } from "../src/scan.js";
import { homeNoindex, isSitemap, readRobots } from "../src/search.js";
import { applyChange, type Alerts, type Loaded, type Summary } from "../src/state.js";
import { idFor, normalizePath, publicOrigin, shorten, toTarget } from "../src/url.js";

const SITE = "https://www.harbour.example";
const HOUR = 3_600_000;
const NOW = Date.parse("2026-10-16T10:00:00Z");

function row(extra: Partial<LinkRow> = {}): LinkRow {
	return {
		kind: "external",
		url: "https://flour.example/rye",
		host: "flour.example",
		sources: [{ c: "pages", id: "1", t: "Our starter", p: "/starter" }],
		count: 1,
		menu: false,
		content: true,
		editor: true,
		pass: 1,
		state: "pending",
		due: new Date(NOW).toISOString(),
		...extra,
	};
}

describe("addresses", () => {
	it("keeps links to this site as paths and others as full addresses", () => {
		expect(toTarget("/menu/", SITE)).toMatchObject({ url: "/menu", internal: true });
		expect(toTarget("https://harbour.example/about?x=1#team", SITE)).toMatchObject({
			url: "/about",
			internal: true,
		});
		expect(toTarget("https://Flour.example/rye#top", SITE)).toMatchObject({
			url: "https://flour.example/rye",
			internal: false,
			host: "flour.example",
		});
	});

	it("skips email, phone, anchors and EmDash's own media addresses", () => {
		for (const value of [
			"mailto:a@b.c",
			"tel:123",
			"#faq",
			"/_emdash/api/media/file/x.jpg",
			"menu",
			"",
		]) {
			expect(toTarget(value, SITE)).toBeNull();
		}
	});

	it("shortens addresses so a phone table keeps its Fix menu on screen", () => {
		expect(shorten("https://www.linkedin.com/company/harbour-street-bakery")).toBe(
			"linkedin.com/company/harbour-…",
		);
		expect(shorten("/menu")).toBe("/menu");
		expect(shorten("https://www.linkedin.com/company/harbour-street-bakery").length).toBe(30);
	});

	it("knows when a site has no public address yet", () => {
		expect(publicOrigin("")).toBeNull();
		expect(publicOrigin("http://localhost:4321")).toBeNull();
		expect(publicOrigin("http://192.168.1.4")).toBeNull();
		expect(publicOrigin(SITE)).toBe(SITE);
	});

	it("gives every address a short, stable storage id", () => {
		expect(idFor("internal", "/menu")).toBe(idFor("internal", "/menu"));
		expect(idFor("internal", "/menu")).not.toBe(idFor("external", "/menu"));
		expect(idFor("external", "https://a.example/".repeat(50)).length).toBeLessThan(16);
		expect(normalizePath("/a//b/")).toBe("/a/b");
	});
});

describe("finding links", () => {
	it("reads Portable Text links, block fields and insecure embeds", () => {
		const data = {
			title: "Home",
			body: [
				{
					_type: "block",
					children: [{ _type: "span", text: "menu", marks: ["k1"] }],
					markDefs: [{ _key: "k1", _type: "link", href: "/menu-2024" }],
				},
				{ _type: "iframe", src: "http://maps.example/embed" },
				{ _type: "image", src: "http://cdn.example/a.jpg" },
			],
			content: [
				{ _type: "marketing_hero", primary_cta_url: "/contact", secondary_cta_url: "#faq" },
			],
		};
		const found = linksInData(data, SITE).map((f) => `${f.use} ${f.url}`);
		expect(found.sort()).toEqual(
			[
				"embed http://maps.example/embed",
				"image http://cdn.example/a.jpg",
				"link /contact",
				"link /menu-2024",
			].sort(),
		);
	});

	it("reads menu and footer links and insecure items from a rendered page", () => {
		const html = `<html><header><nav><a href="/menu">Menu</a><a href='/menu-2024'>Old</a></nav></header>
			<main><a href="/not-in-menu">x</a><iframe src="http://maps.example/e"></iframe><img src="http://cdn.example/p.jpg"></main>
			<footer><a href="https://instagram.com/harbour">Instagram</a><a href="mailto:a@b.c">Mail</a></footer></html>`;
		const scan = scanHtml(html, SITE);
		expect(scan.menu.map((t) => t.url)).toEqual([
			"/menu",
			"/menu-2024",
			"https://instagram.com/harbour",
		]);
		expect(scan.active).toEqual(["http://maps.example/e"]);
		expect(scan.passive).toEqual(["http://cdn.example/p.jpg"]);
	});

	it("builds an entry's address the way EmDash does", () => {
		expect(entryPath("/{slug}", "pages", { slug: "about", id: "1" })).toBe("/about");
		expect(entryPath(null, "posts", { slug: "hello", id: "1" })).toBe("/posts/hello");
		expect(
			entryPath("/{year}/{month}/{slug}", "posts", {
				slug: "x",
				id: "1",
				publishedAt: "2026-03-04T00:00:00Z",
			}),
		).toBe("/2026/03/x");
		expect(entryPath("/{slug}", "pages", { slug: null, id: "1" })).toBeNull();
	});
});

describe("what an answer means", () => {
	const cases: Array<[string, Outcome, string]> = [
		["page there", { status: 200 }, "ok"],
		["removed", { status: 404 }, "gone"],
		["removed for good", { status: 410 }, "gone"],
		["turns checkers away", { status: 403 }, "unknown:refuses"],
		["LinkedIn", { status: 999 }, "unknown:refuses"],
		["slow down", { status: 429 }, "unknown:slow"],
		["server trouble", { status: 503 }, "server"],
		["timeout", { timedOut: true }, "unknown:timeout"],
		["no such site", { error: "getaddrinfo ENOTFOUND gone.example" }, "dead"],
		[
			"no such site, checked by the host first (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "gone.example": Hostname resolved to no addresses',
			},
			"dead",
		],
		[
			"name lookup failed (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "gone.example": Could not resolve hostname: DoH A lookup failed: rcode=3',
			},
			"dead",
		],
		[
			"private address refused by the host (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "intranet.example": Hostname resolves to a non-public IP address',
			},
			"unknown:error",
		],
		[
			"internal host refused by the host",
			{
				error:
					'Plugin "site-health": blocked fetch to "printer.local": URLs targeting internal hosts are not allowed',
			},
			"unknown:error",
		],
		["other failure", { error: "connection reset" }, "unknown:error"],
		["name lookup failed on Cloudflare", { error: "DNS lookup failed." }, "dead"],
		[
			"a lookup that failed for a moment (Node's EAI_AGAIN)",
			{ error: "getaddrinfo EAI_AGAIN gone.example" },
			"unknown:error",
		],
		["no such site, plain wording", { error: "Could not resolve host: gone.example" }, "dead"],
		["no such site, name not resolved", { error: "name not resolved" }, "dead"],
		[
			"lookup service failed for a moment: SERVFAIL (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "flour.example": Could not resolve hostname: DoH A lookup failed: rcode=2',
			},
			"unknown:error",
		],
		[
			"lookup refused by the name server: REFUSED (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "flour.example": Could not resolve hostname: DoH AAAA lookup failed: rcode=5',
			},
			"unknown:error",
		],
		[
			"lookup service answered with an error page (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "flour.example": Could not resolve hostname: DoH lookup failed: 500',
			},
			"unknown:error",
		],
		[
			"lookup service sent an unreadable answer (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "flour.example": Could not resolve hostname: DoH response missing Status field',
			},
			"unknown:error",
		],
		[
			"lookup service too slow (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "flour.example": Could not resolve hostname: This operation was aborted',
			},
			"unknown:error",
		],
		[
			"system lookup failed for a moment (EmDash 1.8 on Node)",
			{
				error:
					'Plugin "site-health": blocked fetch to "flour.example": Could not resolve hostname: getaddrinfo EAI_AGAIN flour.example',
			},
			"unknown:error",
		],
		[
			"a host with dns in its name refused for another reason (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "dnsimple.com": Hostname resolves to a non-public IP address',
			},
			"unknown:error",
		],
		[
			"a host with dns in its name, connection refused",
			{
				error:
					"request to https://opendns.example/ failed, reason: connect ECONNREFUSED 203.0.113.7:443",
			},
			"unknown:error",
		],
		[
			"a host with dns in its name, unquoted",
			{ error: "connection reset by any-dns-provider.example" },
			"unknown:error",
		],
		[
			"wildcard DNS service refused by the host (EmDash 1.8)",
			{
				error:
					'Plugin "site-health": blocked fetch to "10.0.0.1.nip.io": URLs targeting wildcard DNS services are not allowed',
			},
			"unknown:error",
		],
		["moved", { status: 301, location: "https://flour.example/rye-flour" }, "moved"],
	];
	for (const [name, outcome, expected] of cases) {
		it(name, () => {
			const result = verdict("https://flour.example/rye", outcome, "GET");
			expect(result.kind === "unknown" ? `unknown:${result.reason}` : result.kind).toBe(expected);
		});
	}

	it("knows when the host refused a private address, whatever the site is called", () => {
		const refused = (error: string) => isRefusedHost({ error });
		expect(
			refused(
				'Plugin "site-health": blocked fetch to "intranet.example": Hostname resolves to a non-public IP address',
			),
		).toBe(true);
		expect(
			refused(
				'Plugin "site-health": blocked fetch to "printer.local": URLs targeting internal hosts are not allowed',
			),
		).toBe(true);
		expect(
			refused('Plugin "site-health": blocked fetch to "private-bank.example": connection reset'),
		).toBe(false);
		expect(refused("connection reset")).toBe(false);
	});

	it("asks again with GET when HEAD is refused", () => {
		expect(verdict("https://a.example/", { status: 405 }, "HEAD").kind).toBe("retry");
		expect(verdict("https://a.example/", { status: 404 }, "HEAD").kind).toBe("retry");
	});

	it("calls a link to another site broken only on two 'removed' answers a day apart", () => {
		const first = afterExternal(row(), { kind: "gone" }, NOW);
		expect(first).toMatchObject({ state: "pending", fails: 1 });
		const soon = afterExternal(first, { kind: "gone" }, NOW + 2 * HOUR);
		expect(soon.state).toBe("pending");
		const later = afterExternal(first, { kind: "gone" }, NOW + 25 * HOUR);
		expect(later).toMatchObject({ state: "broken", reason: "gone", group: "link" });
		// One good answer clears it.
		expect(afterExternal(later, { kind: "ok" }, NOW + 26 * HOUR)).toMatchObject({ state: "ok" });
		expect(afterExternal(later, { kind: "ok" }, NOW + 26 * HOUR).reason).toBeUndefined();
	});

	it("never calls a site that turns checkers away broken", () => {
		let current = row();
		for (let day = 0; day < 30; day += 1) {
			current = afterExternal(
				current,
				{ kind: "unknown", reason: "refuses" },
				NOW + day * 24 * HOUR,
			);
			expect(current.state).toBe("unknown");
		}
	});

	it("a broken link does not flip back on one 'could not check'", () => {
		const broken = row({
			state: "broken",
			reason: "gone",
			group: "link",
			since: "2026-10-01T00:00:00Z",
		});
		expect(afterExternal(broken, { kind: "unknown", reason: "timeout" }, NOW).state).toBe("broken");
	});

	it("a page of this site is broken on the second error a minute later", () => {
		const page = row({ kind: "page", url: "/gallery", host: "", sources: [], editor: false });
		const first = afterOwnPage(page, { status: 500 }, NOW);
		expect(first.state).toBe("pending");
		expect(afterOwnPage(first, { status: 500 }, NOW + 61_000)).toMatchObject({
			state: "broken",
			reason: "page-error",
			group: "page",
		});
		expect(afterOwnPage(first, { status: 200 }, NOW + 61_000).state).toBe("ok");
	});
});

describe("words", () => {
	it("never shows an error number or a developer word", () => {
		const reasons = [
			"missing",
			"draft",
			"gone",
			"no-site",
			"server",
			"page-error",
			"insecure-active",
			"redirect",
			"insecure-image",
			"refuses",
			"slow",
			"timeout",
			"trouble",
			"no-live",
			"error",
			"not-public",
			"shortcode",
			"empty-html",
			"old-link",
			"encoded-slug",
			"no-alt",
		] as const;
		for (const reason of reasons) {
			const text = words({ kind: "external", reason, url: "x", detail: "/y" }, "x");
			expect(text).not.toMatch(
				/\b(404|410|500|5xx|403|429|http|cron|robots|sitemap|canonical|redirect)\b/i,
			);
		}
	});

	it("says where an address was found, menu first", () => {
		expect(
			foundOn(
				row({
					menu: true,
					count: 7,
					sources: [
						{ t: "Site menu", p: "", menu: true },
						{ t: "Home", p: "/" },
						{ t: "Wholesale", p: "/wholesale" },
					],
				}),
			),
		).toBe(" Found on: Site menu (every page), Home, Wholesale and 4 more.");
	});

	it("checks typed email addresses", () => {
		expect(
			parseRecipients("Ellen@Bakery.example\nstudio@web.example, ellen@bakery.example"),
		).toEqual({
			list: ["ellen@bakery.example", "studio@web.example"],
		});
		expect(parseRecipients("ellen@bakery.example\nnot-an-address")).toEqual({
			wrong: "not-an-address",
		});
	});
});

describe("phone-safe rows", () => {
	const long =
		"https://www.example-flour-mill-and-bakery-supplies.example/products/rye/organic-stoneground";
	const reasons = [
		"missing",
		"draft",
		"gone",
		"no-site",
		"server",
		"page-error",
		"insecure-active",
		"redirect",
		"moved",
		"insecure-image",
		"refuses",
		"slow",
		"timeout",
		"trouble",
		"no-live",
		"error",
		"not-public",
		"shortcode",
		"empty-html",
		"old-link",
		"encoded-slug",
		"no-alt",
	] as const;
	it("never holds a word longer than 30 characters, so the Fix menu stays on screen at 390 px", () => {
		// What is stored is already shortened: a detour's target, and the address itself when shown.
		const moved = afterExternal(
			row({ url: long }),
			{ kind: "moved", to: `${long}/new-place` },
			NOW,
		);
		for (const reason of reasons) {
			const text = rowText(
				{
					id: "x",
					kind: "external",
					url: long,
					reason,
					...(moved.detail ? { detail: moved.detail } : {}),
					sources: [{ t: "Our sourdough starter", p: "/starter" }],
					count: 1,
					menu: false,
					editor: true,
					since: "2026-10-10T00:00:00Z",
				},
				null,
			);
			for (const word of text.split(/\s+/))
				expect(word.length, `${reason}: ${word}`).toBeLessThanOrEqual(31);
		}
	});

	it("says how long ago in words, never a clock time in the wrong zone", () => {
		const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
		expect(when(at(0), NOW)).toBe("just now");
		expect(when(at(5), NOW)).toBe("5 minutes ago");
		expect(when(at(60), NOW)).toBe("an hour ago");
		expect(when(at(180), NOW)).toBe("3 hours ago");
		expect(when(at(26 * 60), NOW)).toBe("yesterday");
		expect(when(at(4 * 24 * 60), NOW)).toBe("4 days ago");
	});
});

describe("the frozen summary", () => {
	const empty: Summary = {
		pass: 1,
		finishedAt: "2026-10-16T06:10:00Z",
		pages: 4,
		links: 10,
		fix: { site: 0, page: 0, link: 0 },
		editorFix: 0,
		look: 0,
		unknown: 1,
		rows: { site: [], page: [], link: [] },
		lookRows: [],
		unknownRows: [
			{
				id: "a",
				kind: "external",
				url: "https://x.example",
				sources: [],
				count: 1,
				menu: false,
				editor: true,
			},
		],
		live: "ok",
	};

	it("moves a row between lists and keeps the counts true", () => {
		const before = row({ state: "unknown", reason: "refuses" });
		const after = row({
			state: "broken",
			reason: "gone",
			group: "link",
			since: "2026-10-16T09:00:00Z",
		});
		const next = applyChange(empty, "a", before, after);
		expect(next).toMatchObject({ fix: { link: 1 }, editorFix: 1, unknown: 0, unknownRows: [] });
		expect(next?.rows.link.map((r) => r.id)).toEqual(["a"]);
		expect(applyChange(next!, "a", after, { ...after, state: "ok" })).toMatchObject({
			fix: { link: 0 },
			editorFix: 0,
		});
		expect(applyChange(empty, "a", before, before)).toBeNull();
	});
});

describe("the Email row, worked out on every load", () => {
	const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
	function data(recipients: string[] | undefined, email?: Alerts["email"]): Loaded {
		return {
			scan: null,
			summary: null,
			queue: { hosts: {} },
			options: { outbound: true, ...(recipients ? { recipients } : {}) },
			alerts: { pending: [], sent: [], ...(email ? { email } : {}) },
			checklist: { rows: {} },
		};
	}
	const list = ["ellen@acme.test", "studio@web.example"];

	it("says there is no email service when the site has none, even after a test that worked", () => {
		const row = emailStatus(data(list, { state: "working", at: ago(2), to: 2, list }), false, NOW);
		expect(row.status).toBe("attention");
		expect(row.text).toContain("no email service");
		expect(row.text).toContain("Settings, Email");
	});

	it("needs attention when nobody is on the list, even after a test that worked", () => {
		for (const recipients of [[], undefined]) {
			const row = emailStatus(
				data(recipients, { state: "working", at: ago(2), to: 2, list }),
				true,
				NOW,
			);
			expect(row.status).toBe("attention");
			expect(row.text).toContain("Nobody is on the list");
		}
	});

	it("is not tested yet before any email, and names who gets them", () => {
		const row = emailStatus(data(list), true, NOW);
		expect(row.status).toBe("untested");
		expect(row.text).toContain("Goes to ellen@acme.test and studio@web.example.");
		expect(row.text).toContain("press Send a test email to check now");
	});

	it("works after a test to the same list, and says when", () => {
		const row = emailStatus(data(list, { state: "working", at: ago(3), to: 2, list }), true, NOW);
		expect(row.status).toBe("working");
		expect(row.text).toContain("3 hours ago");
		expect(row.text).toContain("Goes to ellen@acme.test and studio@web.example.");
	});

	it("is not tested again after the list changed", () => {
		const row = emailStatus(
			data(["ellen@acme.test"], { state: "working", at: ago(3), to: 2, list }),
			true,
			NOW,
		);
		expect(row.status).toBe("untested");
		expect(row.text).toContain("changed since");
	});

	it("tells a failure without a service from the past, never as a fact about now", () => {
		const row = emailStatus(
			data(list, {
				state: "not-set-up",
				at: ago(26),
				to: 0,
				error:
					"No email provider is configured. Install and activate an email provider plugin, then select it in Settings > Email.",
			}),
			true,
			NOW,
		);
		expect(row.status).toBe("attention");
		expect(row.text).not.toContain("Your site has no way to send email yet");
		expect(row.text).toContain("yesterday");
		expect(row.text).toContain("press Send a test email to check now");
	});

	it("names the EmDash update when the site has a service but the sandbox could not use it", () => {
		// EmDash 1.3.x on Cloudflare: sandboxed (registry) plugins got "Email is not configured"
		// even with an email service chosen; fixed in 1.4.0 (emdash-cms/emdash#4281).
		const row = emailStatus(
			data(list, { state: "not-set-up", at: ago(2), to: 0, error: "Email is not configured" }),
			true,
			NOW,
		);
		expect(row.status).toBe("attention");
		expect(row.text).toContain("EmDash 1.4.0");
		expect(row.text).toContain("press Send a test email");
		expect(row.text).not.toContain("no email service chosen");
	});

	it("tells an email service that turned the email down apart from a missing one", () => {
		const row = emailStatus(
			data(list, { state: "failed", at: ago(1), to: 0, error: "Sender not verified" }),
			true,
			NOW,
		);
		expect(row.status).toBe("attention");
		expect(row.text).toContain("could not be sent");
		expect(row.text).not.toContain("no email service");
	});

	it("keeps long lists short", () => {
		const row = emailStatus(data([...list, "a@b.example", "c@d.example"]), true, NOW);
		expect(row.text).toContain("Goes to ellen@acme.test, studio@web.example and 2 more.");
	});
});

describe("a site in the middle of an update", () => {
	it("knows EmDash's two 'database update not finished' answers", () => {
		expect(
			isMidUpdate({
				status: 503,
				headers: new Headers({ "retry-after": "60" }),
				body: "Database migrations are required. Apply the deployment migration manifest and retry.",
			}),
		).toBe(true);
		expect(
			isMidUpdate({
				status: 503,
				body: '<!doctype html><html><body><p>This site\'s database has not been migrated yet. <a href="/_emdash/admin/setup">Set up EmDash</a></p></body></html>',
			}),
		).toBe(true);
	});

	it("leaves bot protection and other errors alone", () => {
		expect(
			isMidUpdate({
				status: 503,
				headers: new Headers({ "retry-after": "60" }),
				body: "<html><title>Just a moment...</title><body>Checking your browser</body></html>",
			}),
		).toBe(false);
		expect(isMidUpdate({ status: 500, body: "Database migrations are required." })).toBe(false);
	});
});

describe("search engines and the home page", () => {
	const page = (head: string) => `<!doctype html><html><head>${head}</head><body>Hi</body></html>`;

	it("finds a noindex in the home page's meta tags, whatever the order or quotes", () => {
		expect(homeNoindex(undefined, page('<meta name="robots" content="noindex, follow">'))).toBe(
			"meta",
		);
		expect(homeNoindex(undefined, page("<meta content='NONE' name='Robots'>"))).toBe("meta");
		expect(homeNoindex(undefined, page('<meta name=googlebot content="noindex">'))).toBe("meta");
		expect(homeNoindex(undefined, page('<meta name="robots" content="index, follow">'))).toBe(null);
		// Another crawler's own tag is neither Google's nor everyone's.
		expect(homeNoindex(undefined, page('<meta name="bingbot" content="noindex">'))).toBe(null);
		// The word in the page's text is not a tag.
		expect(homeNoindex(undefined, "<html><body><p>noindex robots</p></body></html>")).toBe(null);
	});

	it("finds a noindex the server sends in X-Robots-Tag, for everyone or for Googlebot", () => {
		const tag = (value: string) => new Headers({ "x-robots-tag": value });
		expect(homeNoindex(tag("noindex"), "<html></html>")).toBe("header");
		expect(homeNoindex(tag("googlebot: noindex, nofollow"), "<html></html>")).toBe("header");
		expect(homeNoindex(tag("none"), "<html></html>")).toBe("header");
		expect(homeNoindex(tag("otherbot: noindex"), "<html></html>")).toBe(null);
		expect(homeNoindex(tag("noarchive"), "<html></html>")).toBe(null);
	});

	it("reads robots.txt one group of crawlers at a time", () => {
		expect(readRobots("User-agent: *\nDisallow: /\n")).toMatchObject({ google: true, all: true });
		expect(readRobots("User-agent: *\nAllow: /\n")).toMatchObject({ google: false, all: false });
		// An empty Disallow lets everything in.
		expect(readRobots("User-agent: *\nDisallow:\n")).toMatchObject({ google: false, all: false });
		// Googlebot follows its own group and ignores the one for everyone.
		expect(
			readRobots("User-agent: Googlebot\nDisallow:\n\nUser-agent: *\nDisallow: /\n"),
		).toMatchObject({ google: false, all: true });
		expect(
			readRobots(
				"# keep Google out\r\nUser-agent: googlebot\r\nDisallow: /*\r\n\r\nUser-agent: *\r\nAllow: /\r\n",
			),
		).toMatchObject({ google: true, all: false });
		// Several crawlers named on stacked lines share one group.
		expect(readRobots("User-agent: Bingbot\nUser-agent: Googlebot\nDisallow: /\n")).toMatchObject({
			google: true,
			all: false,
		});
		// Googlebot-Image is not Googlebot.
		expect(readRobots("User-agent: Googlebot-Image\nDisallow: /\n")).toMatchObject({
			google: false,
			all: false,
		});
		// Keeping out one folder, or only AI crawlers, is a choice, not a problem.
		expect(readRobots("User-agent: *\nDisallow: /_emdash/\n")).toMatchObject({
			google: false,
			all: false,
		});
		expect(
			readRobots("User-agent: GPTBot\nDisallow: /\n\nUser-agent: CCBot\nDisallow: /\n"),
		).toMatchObject({ google: false, all: false });
		// Only an Allow of the whole site opens it again; one file or folder does not.
		expect(readRobots("User-agent: *\nDisallow: /\nAllow: /\n")).toMatchObject({ all: false });
		expect(readRobots("User-agent: *\nDisallow: /\nAllow: /*\n")).toMatchObject({ all: false });
		expect(readRobots("User-agent: *\nDisallow: /\nAllow: /$\n")).toMatchObject({ all: false });
		expect(readRobots("User-agent: *\nDisallow: /\nAllow: /favicon.ico\n")).toMatchObject({
			google: true,
			all: true,
		});
		expect(readRobots("User-agent: *\nDisallow: /\nAllow: /blog\n")).toMatchObject({ all: true });
		// An Allow in another crawler's group does not open this one.
		expect(
			readRobots("User-agent: Bingbot\nAllow: /\n\nUser-agent: *\nDisallow: /\n"),
		).toMatchObject({ google: true, all: true });
	});

	it("tells a site kept out except for a few addresses from one kept out entirely", () => {
		expect(readRobots("User-agent: *\nDisallow: /\nAllow: /blog\n")).toMatchObject({
			google: true,
			all: true,
			googleSome: true,
			allSome: true,
		});
		expect(readRobots("User-agent: *\nDisallow: /\n")).toMatchObject({
			googleSome: false,
			allSome: false,
		});
		// An empty Allow lets nothing in.
		expect(readRobots("User-agent: *\nDisallow: /\nAllow:\n")).toMatchObject({ allSome: false });
		expect(
			readRobots(
				"User-agent: Googlebot\nDisallow: /\nAllow: /shop/\n\nUser-agent: *\nDisallow: /\n",
			),
		).toMatchObject({ googleSome: true, allSome: false });

		const row = (text: string) => searchRow(readRobots(text), false, true);
		expect(row("User-agent: *\nDisallow: /\nAllow: /blog\n")).toEqual({
			status: "attention",
			text: "Your site keeps search engines out of most of its pages, the home page included; only some addresses are allowed.",
		});
		expect(row("User-agent: Googlebot\nDisallow: /\nAllow: /blog\n")).toEqual({
			status: "attention",
			text: "Your site keeps Google out of most of its pages, the home page included; only some addresses are allowed. Other search engines are allowed in.",
		});
		expect(
			row("User-agent: Googlebot\nAllow: /\n\nUser-agent: *\nDisallow: /\nAllow: /blog\n"),
		).toEqual({
			status: "attention",
			text: "Your site lets Google in but keeps most other search engines out of most of its pages, the home page included.",
		});
		// Kept out entirely: the stronger words stay.
		expect(row("User-agent: *\nDisallow: /\n").text).toBe(
			"Your site tells search engines to stay away, so it will not appear in search results.",
		);
	});

	it("reads a robots.txt that starts with a byte-order mark", () => {
		expect(readRobots("﻿User-agent: *\nDisallow: /\n")).toMatchObject({
			google: true,
			all: true,
		});
		expect(
			readRobots("﻿Sitemap: https://acme.test/sitemap.xml\nUser-agent: *\nAllow: /\n").sitemaps,
		).toEqual(["https://acme.test/sitemap.xml"]);
	});

	it("reads the sitemap lines of robots.txt, made absolute", () => {
		const robots = readRobots(
			"User-agent: *\nAllow: /\n\nSitemap: https://acme.test/sitemap-index.xml\nsitemap: /second.xml # not first\n",
			"https://acme.test",
		);
		expect(robots.sitemaps).toEqual([
			"https://acme.test/sitemap-index.xml",
			"https://acme.test/second.xml",
		]);
		expect(readRobots("User-agent: *\nAllow: /\n").sitemaps).toEqual([]);
	});

	it("knows a list of pages and a list of lists when it sees one", () => {
		expect(
			isSitemap(
				'﻿<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://acme.test/sitemap-pages.xml</loc></sitemap></sitemapindex>',
			),
		).toBe(true);
		expect(
			isSitemap(
				'<?xml version="1.0"?><?xml-stylesheet href="/s.xsl"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://acme.test/</loc></url></urlset>',
			),
		).toBe(true);
		expect(isSitemap("<!doctype html><html><body>Page not found</body></html>")).toBe(false);
		expect(isSitemap("")).toBe(false);
		expect(isSitemap(undefined)).toBe(false);
	});
});

describe("the list of pages for search engines", () => {
	const SITEMAP = "https://acme.test/sitemap.xml";
	const XML =
		'<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://acme.test/</loc></url></urlset>';
	/** What the sandbox bridge throws for a body over 8 MiB (EmDash plugins/http-wire.ts). */
	const TOO_BIG = "Plugin HTTP response body exceeds the 8388608 byte limit";

	function host(answers: Record<string, Array<Response | Error>>, ops = 0) {
		const asked: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
		const counter = { ops };
		const ctx = {
			site: { url: "https://acme.test" },
			http: {
				fetch: async (url: string, init: RequestInit = {}) => {
					counter.ops += 1;
					const method = init.method ?? "GET";
					asked.push({ url, method, headers: { ...(init.headers as Record<string, string>) } });
					const next = answers[`${method} ${url}`]?.shift();
					if (!next) return new Response("Not found", { status: 404 });
					if (next instanceof Error) throw next;
					return next;
				},
			},
		} as unknown as PluginContext;
		return { ctx, asked, counter };
	}

	it("asks for the first 2 KiB only, and takes a partial or a whole answer", async () => {
		const partial = host({ [`GET ${SITEMAP}`]: [new Response(XML, { status: 206 })] });
		expect(await sitemapAnswers(partial.ctx, SITEMAP, partial.counter)).toBe(true);
		expect(partial.asked).toHaveLength(1);
		expect(partial.asked[0]?.headers.Range).toBe("bytes=0-2047");
		const whole = host({ [`GET ${SITEMAP}`]: [new Response(XML, { status: 200 })] });
		expect(await sitemapAnswers(whole.ctx, SITEMAP, whole.counter)).toBe(true);
		const page = host({ [`GET ${SITEMAP}`]: [new Response("<html><body>Hi</body></html>")] });
		expect(await sitemapAnswers(page.ctx, SITEMAP, page.counter)).toBe(false);
	});

	it("asks only whether a list too big for the sandbox is there", async () => {
		const big = host({
			[`GET ${SITEMAP}`]: [new Error(TOO_BIG)],
			[`HEAD ${SITEMAP}`]: [new Response(null, { status: 200 })],
		});
		expect(await sitemapAnswers(big.ctx, SITEMAP, big.counter)).toBe(true);
		expect(big.asked.map((r) => r.method)).toEqual(["GET", "HEAD"]);
		const gone = host({
			[`GET ${SITEMAP}`]: [new Error(TOO_BIG)],
			[`HEAD ${SITEMAP}`]: [new Response(null, { status: 404 })],
		});
		expect(await sitemapAnswers(gone.ctx, SITEMAP, gone.counter)).toBe(false);
		// Another error is still one we could not read through.
		const broken = host({ [`GET ${SITEMAP}`]: [new Error("connection reset")] });
		expect(await sitemapAnswers(broken.ctx, SITEMAP, broken.counter)).toBe(false);
		expect(broken.asked).toHaveLength(1);
	});

	it("takes a too-big answer as there when the run has no call to spare for a HEAD", async () => {
		// 6 calls before, the GET makes 7; a HEAD and the two writes after it would make 10.
		const tight = host({ [`GET ${SITEMAP}`]: [new Error(TOO_BIG)] }, 6);
		expect(await sitemapAnswers(tight.ctx, SITEMAP, tight.counter)).toBe(true);
		expect(tight.asked.map((r) => r.method)).toEqual(["GET"]);
		expect(tight.counter.ops).toBe(7);
	});

	it("counts a gzipped list as there without reading it", async () => {
		const gz = "https://acme.test/sitemap.xml.gz";
		const named = host({ [`HEAD ${gz}`]: [new Response(null, { status: 200 })] });
		expect(await sitemapAnswers(named.ctx, gz, named.counter)).toBe(true);
		expect(named.asked.map((r) => r.method)).toEqual(["HEAD"]);
		const typed = host({
			[`GET ${SITEMAP}`]: [
				new Response(new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0]), {
					headers: { "content-type": "application/x-gzip" },
				}),
			],
		});
		expect(await sitemapAnswers(typed.ctx, SITEMAP, typed.counter)).toBe(true);
		const missing = host({});
		expect(await sitemapAnswers(missing.ctx, gz, missing.counter)).toBe(false);
	});
});

describe("details for your web person", () => {
	const at = "2026-10-16T08:55:00.000Z";

	it("gives the answer's number and when, or says why there is none", () => {
		const base = { kind: "external" as const, url: "https://gone.example/rye", checkedAt: at };
		expect(details({ ...base, reason: "gone", code: 404 }, NOW)).toBe(
			"https://gone.example/rye: HTTP 404, checked an hour ago (2026-10-16 08:55 UTC).",
		);
		expect(details({ ...base, reason: "no-site" }, NOW)).toBe(
			"https://gone.example/rye: no answer, the name does not resolve (DNS), checked an hour ago (2026-10-16 08:55 UTC).",
		);
		expect(details({ kind: "internal", url: "/christmas", reason: "draft" }, NOW)).toBe(
			"/christmas: not requested, the page is not published.",
		);
		expect(
			details(
				{ kind: "insecure", url: "http://maps.example/embed", reason: "insecure-active" },
				NOW,
			),
		).toBe("http://maps.example/embed: not requested, loaded over http:// on an https page.");
		// A row kept from before the number was saved.
		expect(details({ kind: "internal", url: "/old-page", reason: "missing" }, NOW)).toBe(
			"/old-page: no page with this address.",
		);
	});

	it("keeps the answer's number on the row after each request", () => {
		const first = new Date(NOW - 2 * 24 * HOUR).toISOString();
		const gone = afterExternal(row({ fails: 1, firstFailAt: first }), { kind: "gone" }, NOW, 410);
		expect(gone).toMatchObject({ state: "broken", code: 410 });
		// A request with no answer leaves no old number behind.
		expect(afterExternal(gone, { kind: "unknown", reason: "timeout" }, NOW).code).toBeUndefined();
		expect(afterOwnPage(row({ kind: "page", url: "/x" }), { status: 500 }, NOW).code).toBe(500);
		expect(
			afterOwnPath(row({ kind: "internal", url: "/x" }), { kind: "gone" }, NOW, 404),
		).toMatchObject({ state: "broken", reason: "missing", code: 404 });
	});
});
