// Copyright 2026 GoSi Tech. Licensed under the MIT License; see LICENSE.

import { createPluginRuntimeTestHost, type PluginRuntimeTestHost } from "@emdash-cms/plugin-test";
import type { PluginContext } from "emdash";
import { afterEach, describe, expect, it } from "vitest";

import { removeMore, type ImportState } from "../src/redirects-admin.js";
import { exportList, planImport } from "../src/redirects.js";

const PAGE = "/overview";
const FILE_NOTE =
	"Redirects from addresses ending in a file type, like .pdf or .html, work on EmDash 1.6.0 and later.";
const FOLDER_NOTE =
	"A redirect for everything under a folder does not cover files in it, like PDFs or images. Add each old file on its own.";

describe("reading a pasted list", () => {
	it("reads a plain two-column list with or without a header", () => {
		const plain = planImport("/old,/new\n/gone-page,/home", []);
		expect(plain.format).toBe("plain");
		expect(plain.ready).toEqual([
			{ source: "/old", destination: "/new", type: 301 },
			{ source: "/gone-page", destination: "/home", type: 301 },
		]);

		const headed = planImport("Old URL,New URL\n/old,/new", []);
		expect(headed.ready).toEqual([{ source: "/old", destination: "/new", type: 301 }]);
	});

	it("reads two addresses separated by a space", () => {
		expect(planImport("/old-page /new-page", []).ready).toEqual([
			{ source: "/old-page", destination: "/new-page", type: 301 },
		]);
	});

	it("reads tab-separated rows pasted from a spreadsheet", () => {
		expect(planImport("/old\t/new\t302", []).ready).toEqual([
			{ source: "/old", destination: "/new", type: 302 },
		]);
	});

	it("reads a Redirection export, translating only safe patterns", () => {
		const plan = planImport(
			[
				"source,target,regex,code",
				"/about-us/,/about,0,301",
				"^/blog/(.*)$,/news/$1,1,301",
				"^/shop/(\\d+)/(.*)$,/store/$2,1,301",
				"/temp,/sale,0,302",
			].join("\n"),
			[],
		);
		expect(plan.format).toBe("redirection");
		expect(plan.ready).toEqual([
			{ source: "/about-us", destination: "/about", type: 301 },
			{ source: "/blog/[...rest]", destination: "/news/[...rest]", type: 301 },
			{ source: "/temp", destination: "/sale", type: 302 },
		]);
		expect(plan.skipped).toEqual([
			{
				line: 4,
				source: "^/shop/(\\d+)/(.*)$",
				reason: "Uses a pattern. Add it by hand under Manage > Redirects",
			},
		]);
	});

	it("recognises a headerless Redirection export by its 0/1 column", () => {
		const plan = planImport("/a,/b,0,301\n^/c/?$,/d,1,301", []);
		expect(plan.format).toBe("redirection");
		expect(plan.ready.map((row) => row.source)).toEqual(["/a", "/c"]);
	});

	it("reads a Yoast Premium export, including pages deleted on purpose", () => {
		const plan = planImport(
			["Origin,Target,Type,Format", "old-page,new-page,301,plain", "retired,,410,plain"].join("\n"),
			[],
		);
		expect(plan.format).toBe("yoast");
		expect(plan.ready).toEqual([
			{ source: "/old-page", destination: "/new-page", type: 301 },
			{ source: "/retired", destination: "", type: 410 },
		]);
	});

	it("reads a Rank Math export, skipping inactive rows and fuzzy matches", () => {
		const plan = planImport(
			[
				"id,source,matching,destination,type,category,status,ignore",
				"1,old,exact,/new,301,,active,",
				"2,shop/,start,/store,301,,active,",
				"3,sale,contains,/offers,301,,active,",
				"4,draft,exact,/x,301,,inactive,",
			].join("\n"),
			[],
		);
		expect(plan.format).toBe("rankmath");
		expect(plan.ready).toEqual([
			{ source: "/old", destination: "/new", type: 301 },
			{ source: "/shop/[...rest]", destination: "/store", type: 301 },
		]);
		expect(plan.skipped.map((row) => row.reason)).toEqual([
			"Uses a pattern. Add it by hand under Manage > Redirects",
			"Switched off in the export",
		]);
	});

	it("strips the old domain and refuses other websites, query strings and unknown types", () => {
		const plan = planImport(
			[
				"https://old.example/a/,https://old.example/b",
				"/c,https://elsewhere.example/d",
				"/e?id=1,/f",
				"/g,/h,999",
				"/i,",
				"/j,/j/",
			].join("\n"),
			[],
		);
		expect(plan.ready).toEqual([{ source: "/a", destination: "/b", type: 301 }]);
		expect(plan.skipped.map((row) => [row.line, row.reason])).toEqual([
			[2, "Points to another website"],
			[3, "Addresses with a ? are not supported"],
			[4, "Unknown redirect type"],
			[5, "No new address"],
			[6, "Old and new address are the same"],
		]);
	});

	it("imports a full address on the site's own domain as a path, with or without www, http or https", () => {
		const plan = planImport(
			[
				"/a,https://acme.test/new-a/",
				"/b,http://www.acme.test/new-b",
				"https://www.acme.test/c,https://acme.test/new-c",
				"/d,https://ACME.test",
				"/e,https://elsewhere.example/e",
				"/f,https://shop.acme.test/f",
			].join("\n"),
			[],
			"https://www.acme.test",
		);
		expect(plan.ready).toEqual([
			{ source: "/a", destination: "/new-a", type: 301 },
			{ source: "/b", destination: "/new-b", type: 301 },
			{ source: "/c", destination: "/new-c", type: 301 },
			{ source: "/d", destination: "/", type: 301 },
		]);
		expect(plan.skipped.map((row) => [row.line, row.reason])).toEqual([
			[5, "Points to another website"],
			[6, "Points to another website"],
		]);
		// Without the site's address, a full address after a path is still another website.
		expect(planImport("/a,https://acme.test/new-a", []).skipped[0]?.reason).toBe(
			"Points to another website",
		);
	});

	it("writes the new address the way the site writes its addresses", () => {
		const list = [
			"/old-a/,/new-a/",
			"/old-b,/new-b",
			"https://old.example/old-c/,https://old.example/new-c/",
		].join("\n");
		const destinations = (trailingSlash?: "always" | "never" | "ignore") =>
			planImport(list, [], "", trailingSlash).ready.map((row) => row.destination);
		expect(destinations("always")).toEqual(["/new-a/", "/new-b/", "/new-c/"]);
		expect(destinations("never")).toEqual(["/new-a", "/new-b", "/new-c"]);
		expect(destinations("ignore")).toEqual(["/new-a", "/new-b", "/new-c"]);
		// Not known: as before, no closing slash.
		expect(destinations()).toEqual(["/new-a", "/new-b", "/new-c"]);
		// Old addresses are matched with or without one, so they are stored without.
		expect(planImport(list, [], "", "always").ready.map((row) => row.source)).toEqual([
			"/old-a",
			"/old-b",
			"/old-c",
		]);
	});

	it("never adds a slash to the home page, a file, a fragment or a pattern", () => {
		const plan = planImport(
			["/a,/", "/b,/files/menu.pdf", "/c,/page#hours", "/d,https://acme.test/e#hours"].join("\n"),
			[],
			"https://acme.test",
			"always",
		);
		expect(plan.ready.map((row) => row.destination)).toEqual([
			"/",
			"/files/menu.pdf",
			"/page#hours",
			"/e#hours",
		]);
		// [...rest] keeps the rest of the old address, its slash included: no second one after it.
		for (const trailingSlash of ["always", "never", "ignore"] as const) {
			expect(
				planImport("source,target,regex,code\n^/blog/(.*)$,/news/$1/,1,301", [], "", trailingSlash)
					.ready,
			).toEqual([{ source: "/blog/[...rest]", destination: "/news/[...rest]", type: 301 }]);
		}
	});

	it("keeps the fragment of a full new address", () => {
		expect(
			planImport("/a,https://acme.test/b#frag", [], "https://acme.test").ready[0]?.destination,
		).toBe("/b#frag");
		expect(planImport("/a,/b#frag", []).ready[0]?.destination).toBe("/b#frag");
	});

	it("refuses a new address that would leave the site, even under the site's own name", () => {
		const plan = planImport(
			[
				"/a,https://acme.test//evil.example/",
				"/b,https://acme.test/\\evil.example/",
				"/c,//evil.example/x",
			].join("\n"),
			[],
			"https://acme.test",
		);
		expect(plan.ready).toEqual([]);
		expect(plan.skipped.map((row) => row.reason)).toEqual([
			"Points to another website",
			"Points to another website",
			"Points to another website",
		]);
	});

	it("treats another port as another website", () => {
		expect(
			planImport("/a,https://acme.test/b", [], "https://acme.test:8443").skipped[0]?.reason,
		).toBe("Points to another website");
		expect(
			planImport("/a,https://acme.test:8443/b", [], "https://acme.test:8443").ready[0]?.destination,
		).toBe("/b");
	});

	it("still sees a slash-only difference as the same address, a circle or an existing redirect", () => {
		// EmDash matches an old address with or without its closing slash, so /j to /j/ would loop.
		expect(planImport("/j/,/j", []).skipped[0]?.reason).toBe("Old and new address are the same");
		expect(planImport("/j,/j/", []).skipped[0]?.reason).toBe("Old and new address are the same");

		const circle = planImport("/a/,/b/\n/b/,/a/", []);
		expect(circle.ready).toEqual([]);
		expect(circle.skipped.map((row) => row.reason)).toEqual([
			"Would send visitors in a circle",
			"Would send visitors in a circle",
		]);
		expect(planImport("/new/,/old/", [{ source: "/old", destination: "/new" }]).ready).toEqual([]);

		expect(planImport("/a,/b/", [{ source: "/a", destination: "/b" }]).skipped[0]?.reason).toBe(
			"Already exists",
		);
	});

	it("reads old addresses that end in a file type, which EmDash redirects from 1.6.0 on", () => {
		const plan = planImport(
			[
				"/files/price-list.pdf,/prices",
				"/old-page.html,/new-page",
				"https://old.example/wp-content/uploads/a.jpg,/images/a",
				"/feed.rss,,410",
				"/menu.pdf/,/menu",
				"/about,/files/about.pdf",
			].join("\n"),
			[],
		);
		expect(plan.skipped).toEqual([]);
		expect(plan.ready).toEqual([
			{ source: "/files/price-list.pdf", destination: "/prices", type: 301 },
			{ source: "/old-page.html", destination: "/new-page", type: 301 },
			{ source: "/wp-content/uploads/a.jpg", destination: "/images/a", type: 301 },
			{ source: "/feed.rss", destination: "", type: 410 },
			{ source: "/menu.pdf", destination: "/menu", type: 301 },
			{ source: "/about", destination: "/files/about.pdf", type: 301 },
		]);
	});

	it("reads a regular expression that names exactly one address, in every export format", () => {
		const redirection = planImport(
			[
				"source,target,regex,code",
				"^/old\\.html$,/new,1,301",
				"^/files/price\\-list\\.pdf$,/prices,1,301",
				"/plain\\.html,/plain-page,1,301",
				"^\\/about\\_us\\/team\\/?$,/team,1,301",
				"^/menu\\.html/?$,/menu,1,302",
				"/price\\$,/price,1,301",
			].join("\n"),
			[],
			"",
			"always",
		);
		expect(redirection.skipped).toEqual([]);
		expect(redirection.ready).toEqual([
			{ source: "/old.html", destination: "/new/", type: 301 },
			{ source: "/files/price-list.pdf", destination: "/prices/", type: 301 },
			{ source: "/plain.html", destination: "/plain-page/", type: 301 },
			{ source: "/about_us/team", destination: "/team/", type: 301 },
			{ source: "/menu.html", destination: "/menu/", type: 302 },
			{ source: "/price$", destination: "/price/", type: 301 },
		]);

		// Yoast and Rank Math write addresses without the first slash.
		const yoast = planImport("Origin,Target,Type,Format\n^old\\.html$,new,301,regex", []);
		expect(yoast.format).toBe("yoast");
		expect(yoast.ready).toEqual([{ source: "/old.html", destination: "/new", type: 301 }]);

		const rankmath = planImport(
			"id,source,matching,destination,type,category,status,ignore\n1,^old\\.html/?$,regex,/new,301,,active,",
			[],
		);
		expect(rankmath.format).toBe("rankmath");
		expect(rankmath.ready).toEqual([{ source: "/old.html", destination: "/new", type: 301 }]);
	});

	it("still skips a regular expression that could match more than one address", () => {
		const patterns = [
			"^/old.html$",
			"^/old\\.html.*$",
			"^/old\\.html?$",
			"^/old\\.(html|php)$",
			"^/old\\.html|/older\\.html$",
			"^/old[0-9]\\.html$",
			"^/old\\-\\d+$",
			"^/\\w\\.html$",
			"^/a\\sb$",
			"^/old\\b$",
			"^/o{2}\\.html$",
			// A backslash, which no address has, and a bracket, which EmDash reads as a placeholder.
			"^/old\\\\.html$",
			"^/docs/\\[slug\\]$",
			// The end of any address, not one address.
			"\\.html$",
			"-old\\.html$",
		];
		const plan = planImport(
			["source,target,regex,code", ...patterns.map((item) => `"${item}",/new,1,301`)].join("\n"),
			[],
		);
		expect(plan.ready).toEqual([]);
		expect(plan.skipped.map((row) => [row.source, row.reason])).toEqual(
			patterns.map((item) => [item, "Uses a pattern. Add it by hand under Manage > Redirects"]),
		);
	});

	it("checks an exact regular expression like any other address", () => {
		const plan = planImport(
			[
				"source,target,regex,code",
				"^/_emdash/old\\.html$,/new,1,301",
				"^/a\\.html$,/a.html,1,301",
				"^/b\\.html$,/other,1,301",
				"^/c\\?id=1$,/c,1,301",
				"/d.html,/d,0,301",
				"^/d\\.html$,/d,1,301",
			].join("\n"),
			[{ source: "/b.html", destination: "/b" }],
		);
		expect(plan.ready).toEqual([{ source: "/d.html", destination: "/d", type: 301 }]);
		expect(plan.skipped.map((row) => [row.line, row.reason])).toEqual([
			[2, "EmDash uses this address itself, so it cannot be redirected"],
			[3, "Old and new address are the same"],
			[4, "Conflicts with an existing redirect"],
			[5, "Addresses with a ? are not supported"],
			[7, "Listed twice"],
		]);
	});

	it("skips file addresses EmDash never redirects: its own, and patterns", () => {
		const plan = planImport(
			[
				"/_emdash/api/media/file/a.jpg,/a",
				"/_image/a.png,/a",
				"/docs/[slug]/guide.pdf,/docs/[slug]",
				"/files/[...rest].pdf,/files",
			].join("\n"),
			[],
		);
		expect(plan.ready).toEqual([]);
		const own = "EmDash uses this address itself, so it cannot be redirected";
		const pattern =
			"Patterns do not work for addresses ending in a file type, like .pdf. Add each old address on its own";
		expect(plan.skipped.map((row) => [row.line, row.reason])).toEqual([
			[1, own],
			[2, own],
			[3, pattern],
			[4, pattern],
		]);
	});

	it("never overwrites: existing, conflicting and repeated rows are skipped", () => {
		const plan = planImport("/a,/b\n/c,/d\n/e,/f\n/e,/g", [
			{ source: "/a", destination: "/b" },
			{ source: "/c", destination: "/other" },
		]);
		expect(plan.ready).toEqual([{ source: "/e", destination: "/f", type: 301 }]);
		expect(plan.skipped.map((row) => row.reason)).toEqual([
			"Already exists",
			"Conflicts with an existing redirect",
			"Listed twice",
		]);
	});

	it("refuses rows that would send visitors in a circle", () => {
		const within = planImport("/a,/b\n/b,/a", []);
		expect(within.ready).toEqual([]);
		expect(within.skipped.map((row) => [row.line, row.reason])).toEqual([
			[1, "Would send visitors in a circle"],
			[2, "Would send visitors in a circle"],
		]);

		const withExisting = planImport("/new,/old", [{ source: "/old", destination: "/new" }]);
		expect(withExisting.ready).toEqual([]);
	});

	it("exports a list that reads back in", () => {
		const text = exportList([
			{ source: "/a", destination: "/b", type: 301 },
			{ source: '/with,"comma"', destination: "", type: 410 },
		]);
		expect(text).toBe('source,target,code\n/a,/b,301\n"/with,""comma""",,410');
		expect(planImport(text, []).ready).toHaveLength(2);
	});
});

describe("Redirects tab", () => {
	let host: PluginRuntimeTestHost | undefined;

	afterEach(async () => {
		await host?.dispose();
		host = undefined;
	});

	async function start(): Promise<PluginRuntimeTestHost> {
		host = await createPluginRuntimeTestHost({
			site: { name: "Acme", url: "https://acme.test", locale: "en" },
		});
		return host;
	}

	const state = (runtime: PluginRuntimeTestHost) =>
		runtime.inspect.kv.get<ImportState>("redirects");
	const sources = async (runtime: PluginRuntimeTestHost) =>
		(await runtime.inspect.redirects()).map((rule) => rule.source).sort();

	it("checks a list without adding anything, then adds it, then removes only that batch", async () => {
		const runtime = await start();
		await runtime.fixtures.redirect({ source: "/kept", destination: "/home" });

		const checked = await runtime.admin.submit(PAGE, "check_redirects", {
			list: "/old-1,/new-1\n/old-2,/new-2\n/old-3,/new-3\n/old-4,/new-4\n/old-5,/new-5\n/kept,/home\n/bad,https://other.example/x",
		});
		expect(JSON.stringify(checked.blocks)).toContain("5 ready, 2 skipped");
		expect(JSON.stringify(checked.blocks)).toContain("Add 5 redirects");
		expect(await sources(runtime)).toEqual(["/kept"]);

		const added = await runtime.admin.act(PAGE, "add_redirects");
		expect(added.toast).toEqual({ type: "success", message: "5 redirects added." });
		expect(await sources(runtime)).toEqual([
			"/kept",
			"/old-1",
			"/old-2",
			"/old-3",
			"/old-4",
			"/old-5",
		]);
		expect(await state(runtime)).toMatchObject({ status: "done", added: 5, cursor: 5 });
		const created = (await runtime.inspect.redirects()).find((rule) => rule.source === "/old-1");
		expect(created).toMatchObject({ destination: "/new-1", type: 301, enabled: true });
		expect(created?.groupName).toMatch(/^Imported /);

		// A click removes what fits in one request; the background task removes the rest.
		const removed = await runtime.admin.act(PAGE, "remove_redirects");
		const removing = await state(runtime);
		expect(removing?.status).toBe("removing");
		expect(removed.toast?.message).toBe(
			`${removing?.removed} removed so far. The rest are removed in the background, a few each minute.`,
		);
		expect(JSON.stringify(removed.blocks)).toContain(`${removing?.removed} of 5 removed`);
		// The admin's meter prints its value as a percentage of 100 whatever its max, so the
		// share is given out of 100: 1 of 5 is 20%, not "1%".
		const share = Math.round(((removing?.removed ?? 0) / 5) * 100);
		expect(JSON.stringify(removed.blocks)).toContain(`"value":${share},"max":100`);
		for (let run = 0; run < 10 && (await state(runtime)); run += 1)
			await runtime.transport.invokeHook("cron", { name: "redirects-import" });
		expect(await sources(runtime)).toEqual(["/kept"]);
		expect(await state(runtime)).toBeNull();
	});

	it("imports full addresses on the site's own domain from a pasted list", async () => {
		const runtime = await start();
		const checked = await runtime.admin.submit(PAGE, "check_redirects", {
			list: "/x,https://www.acme.test/new-x/\n/y,http://acme.test/new-y\n/z,https://other.example/z",
		});
		expect(JSON.stringify(checked.blocks)).toContain("2 ready, 1 skipped");
		await runtime.admin.act(PAGE, "add_redirects");
		const rules = (await runtime.inspect.redirects())
			.map((rule) => [rule.source, rule.destination])
			.sort();
		expect(rules).toEqual([
			["/x", "/new-x"],
			["/y", "/new-y"],
		]);

		const one = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "/w",
			destination: "https://acme.test/new-w/",
			code: "301",
		});
		expect(one.toast?.message).toBe("Redirect added. /w now goes to https://acme.test/new-w/.");
		expect(
			(await runtime.inspect.redirects()).find((rule) => rule.source === "/w")?.destination,
		).toBe("/new-w");
	});

	it("writes imported and typed addresses with a closing slash on a site whose addresses have one", async () => {
		host = await createPluginRuntimeTestHost({
			site: { name: "Acme", url: "https://acme.test", locale: "en", trailingSlash: "always" },
		});
		await host.admin.submit(PAGE, "check_redirects", {
			list: "/x,https://acme.test/new-x\n/y,/new-y/",
		});
		await host.admin.act(PAGE, "add_redirects");
		await host.admin.submit(PAGE, "add_redirect", {
			source: "/w",
			destination: "/new-w",
			code: "301",
		});
		expect(
			(await host.inspect.redirects()).map((rule) => [rule.source, rule.destination]).sort(),
		).toEqual([
			["/w", "/new-w/"],
			["/x", "/new-x/"],
			["/y", "/new-y/"],
		]);
	});

	it("lets an admin stop removing, keeping what is left", async () => {
		const runtime = await start();
		await runtime.admin.submit(PAGE, "check_redirects", {
			list: "/old-1,/new-1\n/old-2,/new-2\n/old-3,/new-3\n/old-4,/new-4",
		});
		await runtime.admin.act(PAGE, "add_redirects");
		await runtime.admin.act(PAGE, "remove_redirects");
		const removed = (await state(runtime))?.removed ?? 0;
		expect(removed).toBeGreaterThan(0);

		const stopped = await runtime.admin.act(PAGE, "stop_redirects");
		expect(stopped.toast?.message).toBe(
			`Stopped. ${removed} redirect${removed === 1 ? "" : "s"} removed.`,
		);
		expect(await state(runtime)).toMatchObject({ status: "done", added: 4 - removed });
		expect(JSON.stringify(stopped.blocks)).toContain(`Remove the ${4 - removed} just added`);
		expect((await sources(runtime)).length).toBe(4 - removed);
	});

	it("finishes removing with Remove more now", async () => {
		const runtime = await start();
		await runtime.admin.submit(PAGE, "check_redirects", {
			list: "/old-1,/new-1\n/old-2,/new-2\n/old-3,/new-3\n/old-4,/new-4",
		});
		await runtime.admin.act(PAGE, "add_redirects");
		await runtime.admin.act(PAGE, "remove_redirects");
		let last = await runtime.admin.act(PAGE, "remove_redirects");
		for (let click = 0; click < 5 && (await state(runtime)); click += 1)
			last = await runtime.admin.act(PAGE, "remove_redirects");
		expect(last.toast?.message).toBe("Removed. Your other redirects are untouched.");
		expect(await sources(runtime)).toEqual([]);
	});

	it("shows the redirects just added, and drops them once removed, without a reload", async () => {
		const runtime = await start();
		await runtime.fixtures.redirect({ source: "/kept", destination: "/home" });
		await runtime.admin.submit(PAGE, "check_redirects", { list: "/old-1,/new-1\n/old-2,/new-2" });
		const row = '"source":"/old-1","destination":"/new-1"';

		const added = await runtime.admin.act(PAGE, "add_redirects");
		expect(JSON.stringify(added.blocks)).toContain(row);
		expect(JSON.stringify(added.blocks)).toContain('"source":"/kept"');

		const removed = await runtime.admin.act(PAGE, "remove_redirects");
		expect(JSON.stringify(removed.blocks)).not.toContain(row);
		expect(JSON.stringify(removed.blocks)).toContain('"source":"/kept"');
	});

	it("continues an interrupted import and counts rows already created as added", async () => {
		const runtime = await start();
		await runtime.admin.submit(PAGE, "check_redirects", { list: "/a,/x\n/b,/y\n/c,/z" });
		// As if an earlier request created /a but stopped before saving its progress.
		await runtime.fixtures.redirect({ source: "/a", destination: "/x" });

		await runtime.admin.act(PAGE, "add_redirects");
		expect(await state(runtime)).toMatchObject({ status: "done", added: 3 });
		expect(await sources(runtime)).toEqual(["/a", "/b", "/c"]);
	});

	it("lists what EmDash itself refuses instead of failing the import", async () => {
		const runtime = await start();
		await runtime.admin.submit(PAGE, "check_redirects", {
			list: "/ok,/fine\n/broken/[...a]/[...b],/x",
		});
		await runtime.admin.act(PAGE, "add_redirects");
		const finished = await state(runtime);
		expect(finished).toMatchObject({ status: "done", added: 1 });
		expect(finished?.skipped.at(-1)?.reason).toMatch(/^EmDash refused it: /);
	});

	it("lets an admin stop an import that is still running, keeping what was added", async () => {
		const runtime = await start();
		await runtime.fixtures.redirect({ source: "/a", destination: "/x" });
		await runtime.fixtures.plugin.kv("redirects", {
			status: "adding",
			format: "plain",
			rows: [
				{ source: "/a", destination: "/x", type: 301 },
				{ source: "/b", destination: "/y", type: 301 },
			],
			skipped: [],
			cursor: 1,
			added: 1,
			group: "Imported test",
		} satisfies ImportState);

		const page = await runtime.admin.loadPage(PAGE);
		expect(JSON.stringify(page.blocks)).toContain("1 of 2 added");
		expect(JSON.stringify(page.blocks)).toContain('"value":50,"max":100');

		const stopped = await runtime.admin.act(PAGE, "stop_redirects");
		expect(stopped.toast?.message).toBe("Stopped. 1 redirect added.");
		expect(await state(runtime)).toMatchObject({ status: "done", added: 1, cursor: 1 });
		expect(await sources(runtime)).toEqual(["/a"]);
	});

	it("carries on from the background task", async () => {
		const runtime = await start();
		await runtime.fixtures.plugin.kv("redirects", {
			status: "adding",
			format: "plain",
			rows: [
				{ source: "/a", destination: "/x", type: 301 },
				{ source: "/b", destination: "/y", type: 301 },
			],
			skipped: [],
			cursor: 0,
			added: 0,
			group: "Imported test",
		} satisfies ImportState);

		await runtime.transport.invokeHook("cron", {
			name: "redirects-import",
			scheduledAt: new Date().toISOString(),
		});
		expect(await state(runtime)).toMatchObject({ status: "done", added: 2 });
		expect(await sources(runtime)).toEqual(["/a", "/b"]);
	});

	it("adds one redirect from the form opened by its button", async () => {
		const runtime = await start();
		const opened = await runtime.admin.act(PAGE, "open_add");
		// Redirect from, Redirect to, and a Kind that starts as Permanent.
		expect(JSON.stringify(opened.blocks)).toContain(
			'"action_id":"code","label":"Kind","options":[{"value":"301","label":"Permanent"}',
		);
		expect(JSON.stringify(opened.blocks)).toContain('"initial_value":"301"');

		const added = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "old-page/",
			destination: "/new-page",
			code: "301",
		});
		expect(added.toast).toEqual({
			type: "success",
			message: "Redirect added. old-page/ now goes to /new-page.",
		});
		expect(JSON.stringify(added.blocks)).toContain(
			'"source":"/old-page","destination":"/new-page","kind":"Permanent"',
		);
	});

	it("adds a page that was removed on purpose, with no new address", async () => {
		const runtime = await start();
		const added = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "/retired",
			destination: "/ignored",
			code: "410",
		});
		expect(added.toast?.message).toBe("Done. /retired now tells visitors the page was removed.");
		expect((await runtime.inspect.redirects())[0]).toMatchObject({
			source: "/retired",
			destination: "",
			type: 410,
		});
	});

	it("changes and removes a redirect, keeping a kind the form does not offer", async () => {
		const runtime = await start();
		// A redirect imported as 308 must stay 308 when only its address is changed.
		const special = await runtime.fixtures.redirect({
			source: "/moved",
			destination: "/here",
			type: 308,
		});
		const form = await runtime.admin.act(PAGE, "edit_redirect", { value: special.id });
		expect(JSON.stringify(form.blocks)).toContain('"initial_value":"308"');
		await runtime.admin.submit(PAGE, `save_redirect:${special.id}`, { destination: "/there" });
		expect(
			(await runtime.inspect.redirects()).find((rule) => rule.id === special.id),
		).toMatchObject({
			source: "/moved",
			destination: "/there",
			type: 308,
		});

		const removed = await runtime.admin.act(PAGE, "remove_redirect", { value: special.id });
		expect(removed.toast?.message).toBe("Redirect removed.");
		expect(await sources(runtime)).toEqual([]);
	});

	it("explains a redirect it cannot add, beside the form", async () => {
		const runtime = await start();
		await runtime.fixtures.redirect({ source: "/a", destination: "/b" });
		const twice = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "/a",
			destination: "/c",
		});
		expect(JSON.stringify(twice.blocks)).toContain(
			"There is already a redirect from that old address. Use Change in the list below.",
		);
		const elsewhere = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "/x",
			destination: "https://other.example/y",
		});
		expect(JSON.stringify(elsewhere.blocks)).toContain("Points to another website.");
		const file = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "/_emdash/file.pdf",
			destination: "/file",
		});
		expect(JSON.stringify(file.blocks)).toContain(
			"EmDash uses this address itself, so it cannot be redirected.",
		);
		expect(await sources(runtime)).toEqual(["/a"]);
	});

	it("says which EmDash version redirects from files need, when a list has any", async () => {
		const runtime = await start();
		const checked = await runtime.admin.submit(PAGE, "check_redirects", {
			list: "/old.pdf,/new\n/old-page,/new-page",
		});
		expect(JSON.stringify(checked.blocks)).toContain(FILE_NOTE);
		const added = await runtime.admin.act(PAGE, "add_redirects");
		expect(JSON.stringify(added.blocks)).toContain(FILE_NOTE);
		expect(await sources(runtime)).toEqual(["/old-page", "/old.pdf"]);

		await runtime.admin.act(PAGE, "reset_redirects");
		const pages = await runtime.admin.submit(PAGE, "check_redirects", {
			list: "/other-page,/files/new.pdf",
		});
		expect(JSON.stringify(pages.blocks)).toContain("1 ready, 0 skipped");
		expect(JSON.stringify(pages.blocks)).not.toContain(FILE_NOTE);
	});

	it("says a redirect for everything under a folder leaves out files, when a list has any", async () => {
		const runtime = await start();
		const header = "source,target,regex,code";
		const checked = await runtime.admin.submit(PAGE, "check_redirects", {
			list: `${header}\n^/files/(.*)$,/downloads,1,301`,
		});
		expect(JSON.stringify(checked.blocks)).toContain(FOLDER_NOTE);
		expect(JSON.stringify(checked.blocks)).not.toContain(FILE_NOTE);
		const added = await runtime.admin.act(PAGE, "add_redirects");
		expect(JSON.stringify(added.blocks)).toContain(FOLDER_NOTE);

		await runtime.admin.act(PAGE, "reset_redirects");
		const both = await runtime.admin.submit(PAGE, "check_redirects", {
			list: `${header}\n^/docs/(.*)$,/help,1,301\n^/docs/guide\\.pdf$,/guide,1,301`,
		});
		expect(JSON.stringify(both.blocks)).toContain(FOLDER_NOTE);
		expect(JSON.stringify(both.blocks)).toContain(FILE_NOTE);

		await runtime.admin.act(PAGE, "reset_redirects");
		// A folder rule that is skipped needs no note.
		const none = await runtime.admin.submit(PAGE, "check_redirects", {
			list: `${header}\n/old.pdf,/new,0,301\n^/more/(.*)$,https://elsewhere.example/,1,301`,
		});
		expect(JSON.stringify(none.blocks)).toContain("1 ready, 1 skipped");
		expect(JSON.stringify(none.blocks)).not.toContain(FOLDER_NOTE);
	});

	it("says it for one redirect from a file too, added or changed", async () => {
		const runtime = await start();
		const added = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "/old.pdf/",
			destination: "/new",
		});
		expect(added.toast?.message).toBe(`Redirect added. /old.pdf/ now goes to /new. ${FILE_NOTE}`);
		const gone = await runtime.admin.submit(PAGE, "add_redirect", {
			source: "/gone.html",
			code: "410",
		});
		expect(gone.toast?.message).toBe(
			`Done. /gone.html now tells visitors the page was removed. ${FILE_NOTE}`,
		);

		const rule = (await runtime.inspect.redirects()).find((item) => item.source === "/old.pdf");
		await runtime.admin.act(PAGE, "edit_redirect", { value: rule?.id ?? "" });
		const changed = await runtime.admin.submit(PAGE, `save_redirect:${rule?.id}`, {
			destination: "/newer",
		});
		expect(changed.toast?.message).toBe(`Redirect changed. ${FILE_NOTE}`);
	});

	it("shows the site's redirects as a copyable list", async () => {
		const runtime = await start();
		await runtime.fixtures.redirect({ source: "/a", destination: "/b" });
		const response = await runtime.admin.act(PAGE, "export_redirects");
		expect(JSON.stringify(response.blocks)).toContain("source,target,code\\n/a,/b,301");
	});

	it("does nothing for an editor", async () => {
		const runtime = await start();
		const editor = await runtime.fixtures.user({ email: "editor@acme.test", role: "editor" });
		await runtime.admin.submit(PAGE, "check_redirects", { list: "/a,/b" }, { user: editor });
		expect(await state(runtime)).toBeNull();
	});
});

describe("removing an import that EmDash will not remove", () => {
	it("stops after a few runs that removed nothing, so the task does not run for ever", async () => {
		const kv = new Map<string, unknown>();
		const cron: string[] = [];
		const ctx = {
			redirects: {
				list: async () => ({
					items: [{ id: "r1", source: "/a", destination: "/b" }],
					hasMore: false,
				}),
				get: async () => ({ _rev: "1" }),
				delete: async () => {
					throw new Error("EmDash is busy");
				},
			},
			kv: {
				set: async (key: string, value: unknown) => void kv.set(key, value),
				delete: async (key: string) => kv.delete(key),
			},
			cron: {
				schedule: async () => void cron.push("schedule"),
				cancel: async () => void cron.push("cancel"),
			},
		} as unknown as PluginContext;
		let state: ImportState | null = {
			status: "done",
			format: "plain",
			rows: [{ source: "/a", destination: "/b", type: 301 }],
			skipped: [],
			cursor: 1,
			added: 1,
			group: "Imported test",
		};
		for (let run = 0; run < 5 && state && (run === 0 || state.status === "removing"); run += 1)
			state = await removeMore(ctx, state);
		expect(state).toMatchObject({ status: "done", added: 1 });
		expect(state?.stalls).toBeUndefined();
		expect(cron).toEqual(["schedule", "cancel"]);
		expect(kv.get("redirects")).toMatchObject({ status: "done" });
	});
});
