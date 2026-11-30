// Copyright 2026 GoSi Tech. Licensed under the MIT License; see LICENSE.

import type { PluginContext } from "emdash";
import type { SandboxedPlugin } from "emdash/plugin";

import {
	ask,
	MAIL_TASK,
	missingChecks,
	REMIND_TASK,
	runMailTask,
	runRemindTask,
} from "./actions.js";
import { handleAdmin } from "./admin.js";
import { approverRole, isHeldRole, loadConfig, loadConfigWith } from "./config.js";
import {
	APPROVE_ROUTE,
	ASK_ROUTE,
	askTool,
	CHANGES_ROUTE,
	changesTool,
	decideTool,
	QUEUE_ROUTE,
	queueTool,
	SEND_BACK_ROUTE,
	STATUS_ROUTE,
	statusTool,
	tools,
} from "./mcp.js";
import { meter } from "./meter.js";
import { deliver, queueMail, readJobs, SEND_TASK } from "./notify.js";
import { handlePanel } from "./panel.js";
import { gate } from "./policy.js";
import {
	addHistory,
	collectionInfo,
	inSentence,
	liveChange,
	personName,
	readDraft,
	requestKey,
	requests,
	type ApprovalRequest,
} from "./requests.js";
import { CRON_TIMEOUT_MS, RUN_TASK, runLane } from "./runs.js";
import { changedFields, fieldHashes, fingerprint } from "./text.js";

/**
 * Time limits for the hooks that do real work. EmDash gives a hook 5 seconds unless it says
 * otherwise (emdash 1.5.0: hook.timeout ?? 5e3), then reports it failed and stops waiting for
 * it; on a slow site (each call to the database a long round trip) a save, a publish or a
 * turn of a bulk decision can take longer. A sandboxed plugin stops at its runner's 30 seconds
 * whatever this says (wallTimeMs in @emdash-cms/cloudflare 1.5.0), so these stay under that.
 * The plugin CLI writes each into the manifest, which is where a sandboxed site reads it.
 */
const HOOK_TIMEOUT_MS = 15_000;

// "Approve and publish" leaves a note on the request; the publish hook that follows finishes
// it. A note older than this is stale (its publish failed) and ignored.
const SAME_PUBLISH_MS = 5 * 60_000;

function entryId(content: unknown): string | null {
	const id = (content as { id?: unknown } | null)?.id;
	return typeof id === "string" ? id : null;
}

/** A save while a request waits: record approvers' edits; keep the waiting version current. */
async function afterSave(
	ctx: PluginContext,
	collection: string,
	content: unknown,
	actor: { id: string; role: number; source?: string } | undefined,
	editedBy?: readonly string[],
): Promise<void> {
	const id = entryId(content);
	// With EmDash's co-editing (1.5+) one save can hold several people's edits, saved as one
	// actor. Only a save that holds the actor's own edits alone counts as theirs.
	const own = !editedBy || editedBy.every((user) => user === actor?.id);
	if (!id) return;
	const store = requests(ctx);
	const key = requestKey(collection, id);
	const stored = await store.getVersioned(key);
	const request = stored?.value ?? null;
	if (
		stored &&
		request?.status === "approved" &&
		request.approval &&
		actor &&
		own &&
		actor.source !== "mcp"
	) {
		// Someone who needs no approval (an admin under "Others need my OK") changed an
		// approved page: their own change needs no new approval, so the approval follows it.
		// EmDash (1.6.0) sends no `source` with an AI tool's save through MCP, so this may be an
		// AI tool on an admin's key: the gate then still holds that tool's publish (`decided`).
		const config = await loadConfig(ctx);
		if (!config || isHeldRole(config.preset, actor.role)) return;
		const draft = await readDraft(ctx, collection, id);
		if (!draft || draft.fingerprint === request.approval.fingerprint) return;
		const now = new Date().toISOString();
		// The approved version is already live: its publish went unrecorded (content:afterPublish
		// runs after the response and may not finish). Record it, and carry nothing forward.
		if (
			draft.live &&
			(await fingerprint(draft.live.data, draft.item.slug)) === request.approval.fingerprint
		) {
			const published: ApprovalRequest = {
				...request,
				status: "published",
				publishedAt: now,
				approval: { ...request.approval, published: true },
			};
			delete published.publishing;
			addHistory(published, now, "Published");
			await store.compareAndSet(key, stored.revision, published);
			return;
		}
		const user = await ctx.users?.get(actor.id).catch(() => null);
		const updated: ApprovalRequest = {
			...request,
			fingerprint: draft.fingerprint,
			fields: fieldHashes(draft.data),
			approval: { ...request.approval, fingerprint: draft.fingerprint },
		};
		addHistory(updated, now, `Changed by ${personName(user)}; no approval needed`);
		// Only over the request as read: a publish recorded meanwhile stands.
		await store.compareAndSet(key, stored.revision, updated);
		return;
	}
	if (request?.status !== "waiting") return;
	const draft = await readDraft(ctx, collection, id);
	if (!draft) return;
	if (draft.fingerprint === request.fingerprint) {
		// Only the SEO panel may have changed: keep the list's "things to check" current.
		// EmDash sends the SEO panel with the page only when its type has one.
		const checks = missingChecks(draft, draft.item.seo !== undefined);
		if (
			checks.description === request.checks?.description &&
			checks.picture === request.checks?.picture
		)
			return;
		await store.put(key, { ...request, checks });
		return;
	}
	const config = await loadConfig(ctx);
	const info = await collectionInfo(ctx, collection);
	const hashes = fieldHashes(draft.data);
	const slugs = changedFields(request.fields ?? {}, hashes);
	const labels = slugs.map((slug) => info.fields.find((f) => f.slug === slug)?.label ?? slug);
	const fieldText = labels.length > 0 ? labels.join(", ") : "the page";
	const now = new Date().toISOString();
	const updated: ApprovalRequest = {
		...request,
		fingerprint: draft.fingerprint,
		fields: hashes,
		checks: missingChecks(draft, info.hasSeo),
		changed: liveChange(draft.live?.data ?? null, draft.data),
	};
	if (
		actor &&
		own &&
		config &&
		actor.id !== request.requestedBy?.id &&
		actor.role >= approverRole(config.preset)
	) {
		const user = await ctx.users?.get(actor.id).catch(() => null);
		const by = { id: actor.id, name: personName(user) };
		updated.edits = [...(request.edits ?? []), { by, at: now, fields: labels }].slice(-10);
		addHistory(updated, now, `Edited by ${by.name} before approving: ${fieldText}`);
	} else {
		addHistory(updated, now, `Changed while waiting: ${fieldText}`);
	}
	await store.put(key, updated);
}

const plugin: SandboxedPlugin = {
	hooks: {
		// A timed-out gate fails the publish (errorPolicy "abort"): give it time to hold the page.
		"content:beforePublish": {
			timeout: HOOK_TIMEOUT_MS,
			handler: async (event, ctx) => gate(event, ctx, "publish"),
		},
		"content:beforeSchedule": {
			timeout: HOOK_TIMEOUT_MS,
			handler: async (event, ctx) => gate(event, ctx, "schedule", event.scheduledAt),
		},

		// Never fails the save.
		"content:afterSave": {
			timeout: HOOK_TIMEOUT_MS,
			handler: async (event, ctx) => {
				try {
					await afterSave(ctx, event.collection, event.content, event.actor, event.editedBy);
				} catch (error) {
					ctx.log.warn("could not update the approval after a save", { error: String(error) });
				}
			},
		},
		"content:afterPublish": {
			timeout: HOOK_TIMEOUT_MS,
			handler: async (event, ctx) => {
				try {
					const id = entryId(event.content);
					if (!id) return;
					const store = requests(ctx);
					const key = requestKey(event.collection, id);
					const request = await store.get(key);
					if (!request) return;
					const now = new Date().toISOString();
					const recent = (at: string | undefined) =>
						Boolean(at) && Date.parse(now) - Date.parse(at!) < SAME_PUBLISH_MS;
					// Marked published by the action itself (releases up to 0.1.6).
					if (request.status === "published" && recent(request.publishedAt)) return;
					const pending = request.publishing;
					if (request.status === "approved" && pending && recent(pending.at)) {
						// "Approve and publish": queue its emails first, so none is lost if the
						// write after it fails, then record who published.
						if (pending.jobs.length > 0) await queueMail(ctx, pending.jobs);
						const updated: ApprovalRequest = {
							...request,
							status: "published",
							publishedAt: now,
							approval: request.approval
								? { ...request.approval, published: true }
								: request.approval,
						};
						delete updated.publishing;
						addHistory(updated, now, `Published by ${inSentence(pending.by.name)}`);
						await store.put(key, updated);
						return;
					}
					const updated: ApprovalRequest = { ...request, status: "published", publishedAt: now };
					delete updated.publishing;
					addHistory(
						updated,
						now,
						request.status === "approved" ? "Published" : "Published without approval",
					);
					await store.put(key, updated);
				} catch (error) {
					ctx.log.warn("could not record a publish", { error: String(error) });
				}
			},
		},
		"content:afterDelete": {
			timeout: HOOK_TIMEOUT_MS,
			handler: async (event, ctx) => {
				try {
					const store = requests(ctx);
					const key = requestKey(event.collection, event.id);
					const request = await store.get(key);
					if (!request || request.status === "closed" || request.status === "published") return;
					const now = new Date().toISOString();
					const updated: ApprovalRequest = { ...request, status: "closed" };
					addHistory(updated, now, "This page was deleted.");
					await store.put(key, updated);
				} catch (error) {
					ctx.log.warn("could not close a request", { error: String(error) });
				}
			},
		},
		// Emails: each run sends what fits in its calls and queues the rest (notify.ts). A bulk
		// decision's turn also keeps to its own time (runs.ts), well inside this limit.
		cron: {
			timeout: CRON_TIMEOUT_MS,
			handler: async (event, raw) => {
				const m = meter(raw);
				const data = event.data ?? {};
				if (event.name.startsWith(`${SEND_TASK}-`)) {
					await deliver(m, readJobs(data.jobs));
					return;
				}
				// A bulk decision's background run (runs.ts).
				if (event.name.startsWith(`${RUN_TASK}-`)) {
					await runLane(m, data, (ctx) => loadConfigWith(ctx));
					return;
				}
				const key = typeof data.key === "string" ? data.key : null;
				if (!key) return;
				const config = await loadConfig(m.ctx);
				if (event.name.startsWith(`${MAIL_TASK}-`)) {
					await runMailTask(m, config, key, data);
					return;
				}
				if (event.name.startsWith(`${REMIND_TASK}-`)) {
					await runRemindTask(m, config, key, data.requestedAt);
				}
			},
		},
	},
	routes: {
		// The Approvals page and the dashboard widget. Writers and approvers may open it;
		// the handler shows each person only their part.
		admin: {
			permission: "content:read_drafts",
			handler: async (routeCtx, ctx) => handleAdmin(routeCtx.input, routeCtx.user, meter(ctx)),
		},
		"editor/panel": {
			permission: "content:read_drafts",
			handler: async (routeCtx, ctx) =>
				handlePanel(routeCtx.input, routeCtx.ui?.entry, routeCtx.user, meter(ctx)),
		},
		"editor/ask": {
			permission: "content:read_drafts",
			handler: async (routeCtx, ctx) => {
				const entry = routeCtx.ui?.entry;
				if (!entry) return { toast: { type: "error", message: "Save this page first." } };
				const toast = await ask(
					ctx,
					await loadConfig(ctx),
					routeCtx.user,
					entry.collection,
					entry.id,
				);
				return { toast, refresh: true };
			},
		},
		// MCP tools; an Admin switches them on in EmDash. queue and status: anyone who can read content
		// may call them, and each handler shows a person only what the plugin's own pages do.
		[QUEUE_ROUTE]: {
			permission: "content:read",
			handler: async (routeCtx, ctx) => queueTool(ctx, routeCtx.user),
		},
		[STATUS_ROUTE]: {
			permission: "content:read",
			handler: async (routeCtx, ctx) => statusTool(ctx, routeCtx.user, routeCtx.input),
		},
		// For a reviewer that is an AI tool. Approving and sending back need what approvers have
		// (Editors and up may publish others' pages); the handlers then apply the plugin's own rule
		// (who approves under the settings) and refuse unless an Admin allowed AI approval.
		[CHANGES_ROUTE]: {
			permission: "content:read_drafts",
			handler: async (routeCtx, ctx) => changesTool(ctx, routeCtx.user, routeCtx.input),
		},
		[APPROVE_ROUTE]: {
			permission: "content:publish_any",
			handler: async (routeCtx, ctx) =>
				decideTool(ctx, routeCtx.user, routeCtx.input, routeCtx.request, "approve"),
		},
		[SEND_BACK_ROUTE]: {
			permission: "content:publish_any",
			handler: async (routeCtx, ctx) =>
				decideTool(ctx, routeCtx.user, routeCtx.input, routeCtx.request, "send_back"),
		},
		[ASK_ROUTE]: {
			permission: "content:read_drafts",
			handler: async (routeCtx, ctx) =>
				askTool(ctx, routeCtx.user, routeCtx.input, routeCtx.request),
		},
	},
	mcp: { tools },
};

export default plugin;
