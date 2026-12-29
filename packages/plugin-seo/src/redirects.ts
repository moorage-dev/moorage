// Copyright 2026 GoSi Tech. Licensed under the MIT License; see LICENSE.

import { parseUrl } from "./url.js";

/** Redirect statuses EmDash accepts. 410 and 451 have no destination. */
const STATUSES = [301, 302, 307, 308, 410, 451] as const;
export type RedirectCode = (typeof STATUSES)[number];

/** Most rows one import can carry; keeps the stored plan small. */
export const MAX_ROWS = 2000;

export type ListFormat = "redirection" | "yoast" | "rankmath" | "plain";

export interface ReadyRow {
	source: string;
	destination: string;
	type: RedirectCode;
}

export interface SkippedRow {
	/** 1-based line in the pasted text. */
	line: number;
	source: string;
	reason: string;
}

export interface ImportPlan {
	format: ListFormat;
	ready: ReadyRow[];
	skipped: SkippedRow[];
}

/** An existing redirect, as far as planning needs to know. */
export interface ExistingRedirect {
	source: string;
	destination: string;
}

const REASON = {
	empty: "No old address",
	query: "Addresses with a ? are not supported",
	external: "Points to another website",
	noTarget: "No new address",
	same: "Old and new address are the same",
	code: "Unknown redirect type",
	pattern: "Uses a pattern. Add it by hand under Manage > Redirects",
	inactive: "Switched off in the export",
	repeated: "Listed twice",
	exists: "Already exists",
	conflict: "Conflicts with an existing redirect",
	loop: "Would send visitors in a circle",
	tooMany: `Only the first ${MAX_ROWS} rows are imported at once`,
	own: "EmDash uses this address itself, so it cannot be redirected",
	filePattern:
		"Patterns do not work for addresses ending in a file type, like .pdf. Add each old address on its own",
} as const;

// What EmDash's redirect middleware takes for a file (astro/middleware/redirect.ts
// in emdash). Up to 1.5.x it passed every such request straight on, so a redirect
// from one never ran. From 1.6.0 it follows exact redirects from files, but still
// no patterns, and nothing under OWN_PATHS (checked up to 1.8.0).
const FILE_PATH = /\.\w{1,10}$/;
const OWN_PATHS = ["/_emdash", "/_image"];
/** A placeholder in an EmDash pattern: [name] or [...rest]. */
const PLACEHOLDER = /\[(?:\.\.\.)?\w+\]/;

/** Shown with redirects from files: EmDash does not tell a plugin which version it is. */
export const FILE_NOTE =
	"Redirects from addresses ending in a file type, like .pdf or .html, work on EmDash 1.6.0 and later.";

/** Shown with redirects for everything under a folder, which EmDash does not apply to files. */
export const FOLDER_NOTE =
	"A redirect for everything under a folder does not cover files in it, like PDFs or images. Add each old file on its own.";

/** Split one CSV or tab-separated line, honouring double-quoted cells. */
function splitLine(line: string, delimiter: string): string[] {
	const cells: string[] = [];
	let cell = "";
	let quoted = false;
	for (let index = 0; index < line.length; index += 1) {
		const char = line[index];
		if (quoted) {
			if (char === '"' && line[index + 1] === '"') {
				cell += '"';
				index += 1;
			} else if (char === '"') quoted = false;
			else cell += char;
		} else if (char === '"') quoted = true;
		else if (char === delimiter) {
			cells.push(cell.trim());
			cell = "";
		} else cell += char;
	}
	cells.push(cell.trim());
	// "/old-page /new-page": people also separate the two addresses with a space.
	const only = cells[0] ?? "";
	if (cells.length === 1 && /\S\s+\S/.test(only)) return only.split(/\s+/);
	return cells;
}

// Header names used by the three WordPress exports, mapped to what they mean.
const HEADER_ALIASES: Record<string, string> = {
	source: "source",
	origin: "source",
	from: "source",
	"old url": "source",
	old: "source",
	sources: "source",
	target: "target",
	destination: "target",
	to: "target",
	"new url": "target",
	new: "target",
	url_to: "target",
	regex: "regex",
	code: "code",
	"http code": "code",
	type: "code",
	header_code: "code",
	format: "format",
	matching: "matching",
	status: "status",
	ignore: "ignore",
	id: "id",
};

interface Columns {
	format: ListFormat;
	hasHeader: boolean;
	index: Partial<Record<string, number>>;
}

function detectColumns(first: string[], rows: string[][]): Columns {
	const names = first.map((cell) => HEADER_ALIASES[cell.toLowerCase()]);
	const hasHeader = names.includes("source") && names.includes("target");
	if (hasHeader) {
		const index: Partial<Record<string, number>> = {};
		names.forEach((name, position) => {
			if (name && index[name] === undefined) index[name] = position;
		});
		const format: ListFormat =
			index.matching !== undefined
				? "rankmath"
				: index.format !== undefined
					? "yoast"
					: index.regex !== undefined
						? "redirection"
						: "plain";
		return { format, hasHeader, index };
	}

	// No header: infer the layout from the shape of the first rows.
	const sample = rows.slice(0, 20);
	const third = sample.map((row) => row[2] ?? "");
	const fourth = sample.map((row) => (row[3] ?? "").toLowerCase());
	if (fourth.length > 0 && fourth.every((cell) => cell === "plain" || cell === "regex")) {
		return { format: "yoast", hasHeader, index: { source: 0, target: 1, code: 2, format: 3 } };
	}
	if (third.length > 0 && third.every((cell) => cell === "0" || cell === "1")) {
		return { format: "redirection", hasHeader, index: { source: 0, target: 1, regex: 2, code: 3 } };
	}
	return { format: "plain", hasHeader, index: { source: 0, target: 1, code: 2 } };
}

/** Astro's `trailingSlash`, as EmDash gives it to plugins in `ctx.site`. */
export type TrailingSlash = "always" | "never" | "ignore";

/**
 * A site path from an address, without its closing slash. EmDash matches an
 * old address with or without one; a new address is shaped by `siteStyle`.
 */
function toPath(value: string): { path: string } | { reason: string } {
	let path = value.trim();
	if (path === "") return { reason: REASON.empty };
	if (/^https?:\/\//i.test(path)) {
		const url = parseUrl(path);
		if (!url) return { reason: REASON.empty };
		path = `${url.pathname}${url.search}${url.hash}`;
	}
	if (path.includes("?")) return { reason: REASON.query };
	if (!path.startsWith("/")) path = `/${path}`;
	if (path.length > 1) path = path.replace(/\/+$/, "");
	return { path: path === "" ? "/" : path };
}

/** Whether an old address, as typed or as stored, is a file to EmDash. */
export function isFileAddress(value: string): boolean {
	const source = toPath(value);
	return "path" in source && FILE_PATH.test(source.path);
}

/** Whether an old address, as stored, is everything under a folder. */
export function isFolderAddress(source: string): boolean {
	return /\/\[\.\.\.\w+\]$/.test(source);
}

/**
 * A new address written the way the site writes its own: with a closing slash
 * on a site whose addresses have one, so a visitor arrives in one step. Never
 * after the home page, a file, a fragment or query, or a pattern placeholder
 * (`[...rest]` carries the old address's own slash).
 */
function siteStyle(path: string, trailingSlash: TrailingSlash | undefined): string {
	if (trailingSlash !== "always" || path === "/" || FILE_PATH.test(path)) return path;
	if (/[#?]/.test(path) || path.endsWith("]")) return path;
	return `${path}/`;
}

/**
 * A path without its closing slash, for comparing: EmDash finds an old address
 * with or without one, so /a/ and /a are the same address to a visitor.
 */
function bare(path: string): string {
	return path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
}

/** A host as it matters for "the same website": no www., any case, any scheme. */
function siteHost(address: string): string | undefined {
	const host = parseUrl(address.trim())?.host.toLowerCase();
	return host ? host.replace(/^www\./, "") : undefined;
}

const REGEX_META = /[\\^$.*+?()[\]{}|]/;
// Plain characters and escaped punctuation only, so the regex names one address. Not \d, \w
// and the like, an escaped backslash, or \[ and \], which EmDash would read as a placeholder.
const ESCAPED_LITERAL = /^(?:[^\\^$.*+?()[\]{}|]|\\(?:[^\w\s\\[\]]|_))+$/;

/**
 * Turn a WordPress regex redirect into an EmDash pattern, only for the two
 * shapes that are safe to translate: an exact path, and "everything under a
 * folder". Anything else is left for a person. An exact path with escaped
 * characters needs its beginning, ^ or a slash: "\.html$" is the end of many.
 */
function translateRegex(source: string, target: string): { source: string; target: string } | null {
	let body = source.trim();
	if (body.startsWith("^")) body = body.slice(1);
	body = body.replace(/(?<!\\)\$$/, "").replace(/\\?\/\?$/, "");

	if (!REGEX_META.test(body)) return { source: body, target };
	if (/^(?:\^|\\?\/)/.test(source.trim()) && ESCAPED_LITERAL.test(body)) {
		return { source: body.replace(/\\(.)/g, "$1"), target };
	}

	const folder = /^(\/[^\\^$.*+?()[\]{}|]*\/)\(\.\*\)$/.exec(body);
	if (folder && !/\$[2-9]/.test(target)) {
		return { source: `${folder[1]}[...rest]`, target: target.replace(/\$1/g, "[...rest]") };
	}
	return null;
}

function parseCode(value: string | undefined): RedirectCode | null {
	if (value === undefined || value.trim() === "") return 301;
	const code = Number(value.trim());
	return (STATUSES as readonly number[]).includes(code) ? (code as RedirectCode) : null;
}

/**
 * Read a pasted list exported from Redirection, Yoast Premium or Rank Math,
 * or a plain "old address, new address" list, and decide for every row
 * whether it can be added. Nothing is written here. `siteUrl` is this site's
 * own address: a full new address on it becomes a path. `trailingSlash` is the
 * site's own: new addresses get a closing slash only under "always".
 */
export function planImport(
	text: string,
	existing: ExistingRedirect[],
	siteUrl = "",
	trailingSlash?: TrailingSlash,
): ImportPlan {
	const lines = text.split(/\r?\n/);
	const delimiter = lines.some((line) => line.includes("\t")) ? "\t" : ",";
	const table = lines
		.map((line, position) => ({ line: position + 1, cells: splitLine(line, delimiter) }))
		.filter((row) => row.cells.some((cell) => cell !== ""));

	const first = table[0];
	if (!first) return { format: "plain", ready: [], skipped: [] };

	const columns = detectColumns(
		first.cells,
		table.map((row) => row.cells),
	);
	const rows = columns.hasHeader ? table.slice(1) : table;
	const cell = (cells: string[], name: string) => {
		const position = columns.index[name];
		return position === undefined ? undefined : cells[position];
	};

	const ready: Array<ReadyRow & { line: number }> = [];
	const skipped: SkippedRow[] = [];
	const existingBySource = new Map(existing.map((rule) => [bare(rule.source), rule.destination]));
	const ownHost = siteHost(siteUrl);
	const seen = new Set<string>();

	for (const { line, cells } of rows) {
		const rawSource = cell(cells, "source") ?? "";
		const skip = (reason: string) => skipped.push({ line, source: rawSource, reason });

		if (ready.length >= MAX_ROWS) {
			skip(REASON.tooMany);
			continue;
		}
		if (["inactive", "disabled"].includes((cell(cells, "status") ?? "active").toLowerCase())) {
			skip(REASON.inactive);
			continue;
		}
		const type = parseCode(cell(cells, "code"));
		if (type === null) {
			skip(REASON.code);
			continue;
		}

		let sourceText = rawSource;
		let targetText = cell(cells, "target") ?? "";
		const matching = (cell(cells, "matching") ?? "exact").toLowerCase();
		const isRegex =
			cell(cells, "regex") === "1" ||
			(cell(cells, "format") ?? "").toLowerCase() === "regex" ||
			matching === "regex";

		if (isRegex) {
			const translated = translateRegex(sourceText, targetText);
			if (!translated) {
				skip(REASON.pattern);
				continue;
			}
			sourceText = translated.source;
			targetText = translated.target;
		} else if (matching === "start" && sourceText.trim().endsWith("/")) {
			sourceText = `${sourceText.trim()}[...rest]`;
		} else if (matching !== "exact") {
			skip(REASON.pattern);
			continue;
		}

		const source = toPath(sourceText);
		if ("reason" in source) {
			skip(source.reason);
			continue;
		}
		if (FILE_PATH.test(source.path)) {
			if (OWN_PATHS.some((prefix) => source.path.startsWith(prefix))) {
				skip(REASON.own);
				continue;
			}
			if (PLACEHOLDER.test(source.path)) {
				skip(REASON.filePattern);
				continue;
			}
		}

		const terminal = type === 410 || type === 451;
		let destination = "";
		if (!terminal) {
			if (targetText.trim() === "") {
				skip(REASON.noTarget);
				continue;
			}
			// A full address on another site cannot be a destination in EmDash. One on this
			// site, or on the old address's own site, becomes a path.
			if (/^https?:\/\//i.test(targetText.trim())) {
				const targetHost = siteHost(targetText);
				const sourceHost = /^https?:\/\//i.test(rawSource.trim()) ? siteHost(rawSource) : undefined;
				if (!targetHost || (targetHost !== sourceHost && targetHost !== ownHost)) {
					skip(REASON.external);
					continue;
				}
			}
			const target = toPath(targetText);
			if ("reason" in target) {
				skip(target.reason === REASON.empty ? REASON.noTarget : target.reason);
				continue;
			}
			// "//host" or "/\\host" would leave the site; EmDash refuses it anyway.
			if (/^\/[/\\]/.test(target.path)) {
				skip(REASON.external);
				continue;
			}
			destination = siteStyle(target.path, trailingSlash);
			if (bare(destination) === source.path) {
				skip(REASON.same);
				continue;
			}
		}

		if (seen.has(source.path)) {
			skip(REASON.repeated);
			continue;
		}
		const current = existingBySource.get(source.path);
		if (current !== undefined) {
			skip(bare(current) === bare(destination) ? REASON.exists : REASON.conflict);
			continue;
		}
		seen.add(source.path);
		ready.push({ line, source: source.path, destination, type });
	}

	// A row loops when following its destination through the other rules leads back to it.
	const next = new Map(existingBySource);
	for (const row of ready) next.set(row.source, row.destination);
	const safe: ReadyRow[] = [];
	for (const row of ready) {
		let hop = bare(row.destination);
		let loops = false;
		for (let step = 0; step < 20 && hop !== "" && next.has(hop); step += 1) {
			hop = bare(next.get(hop) ?? "");
			if (hop === row.source) {
				loops = true;
				break;
			}
		}
		if (loops) {
			// Every row in the circle is skipped: which one to keep is not ours to guess.
			skipped.push({ line: row.line, source: row.source, reason: REASON.loop });
		} else safe.push({ source: row.source, destination: row.destination, type: row.type });
	}

	return { format: columns.format, ready: safe, skipped };
}

/** The site's redirects as a list that pastes back into this importer or a spreadsheet. */
export function exportList(
	rules: Array<{ source: string; destination: string; type: number }>,
): string {
	const quote = (value: string) =>
		/[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
	return [
		"source,target,code",
		...rules.map((rule) => `${quote(rule.source)},${quote(rule.destination)},${rule.type}`),
	].join("\n");
}
