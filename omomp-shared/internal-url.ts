// `registerInternalScheme` stamps the brand on the passed handler object with
// `Object.defineProperty`, so the handler must be extensible (not frozen).
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";
import type { InternalUrlRouter, ProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";

const OWNER_BRAND = Symbol.for("omomp-shared/internal-url");
const TOOL_HUB_SYMBOL = Symbol.for("omomp-shared/tool-hub");
const SESSION_TOPICS_SYMBOL = Symbol.for("omomp-shared/session-tool-topics");
const OWN_TOPICS_SYMBOL = Symbol.for("omomp-shared/tool-own-topics");
const WRAPPER_REV_SYMBOL = Symbol.for("omomp-shared/tool-topics-rev");
const WRAPPER_REV = 2;

export type SchemeHolder = { readonly kind: "owner"; readonly id: string } | { readonly kind: "unbranded" };

export type RegisterSchemeResult =
	| { readonly kind: "registered" }
	| { readonly kind: "builtin"; readonly reason: string }
	| { readonly kind: "held"; readonly holder: SchemeHolder; readonly reason: string };

export function registerInternalScheme(router: InternalUrlRouter, owner: string, handler: ProtocolHandler): RegisterSchemeResult {
	const scheme = handler.scheme;
	if (router.isBuiltin(scheme)) return { kind: "builtin", reason: `omp owns ${scheme}://` };
	const existing = router.getHandler(scheme);
	if (existing !== undefined) {
		const holder: unknown = Reflect.get(existing, OWNER_BRAND);
		if (typeof holder !== "string") {
			return { kind: "held", holder: { kind: "unbranded" }, reason: `a handler with no owner already holds ${scheme}://` };
		}
		if (holder !== owner) {
			return { kind: "held", holder: { kind: "owner", id: holder }, reason: `${holder} already holds ${scheme}://` };
		}
	}
	Object.defineProperty(handler, OWNER_BRAND, { value: owner, enumerable: false, writable: false, configurable: false });
	router.register(handler);
	const ordered = [...router.specs().keys()].filter((registeredScheme) => !router.isBuiltin(registeredScheme)).sort();
	for (const registeredScheme of ordered) {
		const registeredHandler = router.getHandler(registeredScheme);
		if (!registeredHandler) continue;
		router.unregister(registeredScheme);
		router.register(registeredHandler);
	}
	return { kind: "registered" };
}

export interface ToolTopicInjectRule {
	param?: string;
	pattern?: string;
	onError?: boolean;
	resultPattern?: string;
}

export interface ToolTopicDoc {
	tool: string;
	topic: string;
	title: string;
	when: string;
	body: string | (() => string);
	hiddenFromIndex?: boolean;
	inject?: readonly ToolTopicInjectRule[];
}

interface ToolHubState {
	readonly byOwner: Map<string, readonly ToolTopicDoc[]>;
}

function getToolHub(): ToolHubState {
	const existing: unknown = Reflect.get(globalThis, TOOL_HUB_SYMBOL);
	if (typeof existing === "object" && existing !== null && Reflect.get(existing, "byOwner") instanceof Map) {
		return existing as ToolHubState;
	}
	const created: ToolHubState = { byOwner: new Map() };
	Reflect.set(globalThis, TOOL_HUB_SYMBOL, created);
	return created;
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function compareDocs(a: ToolTopicDoc, b: ToolTopicDoc): number {
	return compareStrings(a.tool, b.tool) || compareStrings(a.topic, b.topic);
}

function cloneDoc(doc: ToolTopicDoc): ToolTopicDoc {
	return {
		...doc,
		...(doc.inject ? { inject: doc.inject.map((rule) => ({ ...rule })) } : {}),
	};
}

function collectDocs(): ToolTopicDoc[] {
	const merged = new Map<string, ToolTopicDoc>();
	for (const docs of getToolHub().byOwner.values()) {
		for (const doc of docs) {
			merged.set(`${doc.tool}\0${doc.topic}`, cloneDoc(doc));
		}
	}
	return [...merged.values()].sort(compareDocs);
}

function renderDocBody(doc: ToolTopicDoc): string {
	return typeof doc.body === "function" ? doc.body() : doc.body;
}

export function registerToolTopics(owner: string, docs: readonly ToolTopicDoc[]): void {
	getToolHub().byOwner.set(owner, docs.map(cloneDoc));
}

export function clearToolTopics(owner?: string): void {
	const hub = getToolHub();
	if (owner === undefined) {
		hub.byOwner.clear();
		return;
	}
	hub.byOwner.delete(owner);
}

export function listToolTopics(tool?: string, options?: { includeHidden?: boolean }): ToolTopicDoc[] {
	const includeHidden = options?.includeHidden === true;
	return collectDocs().filter((doc) => {
		if (tool !== undefined && doc.tool !== tool) return false;
		if (!includeHidden && doc.hiddenFromIndex === true) return false;
		return true;
	});
}

export function resolveToolTopic(tool: string, topic: string): { doc: ToolTopicDoc; content: string } | undefined {
	const doc = collectDocs().find((entry) => entry.tool === tool && entry.topic === topic);
	if (!doc) return undefined;
	return { doc, content: renderDocBody(doc) };
}

export function getToolTopicInjections(): ToolTopicDoc[] {
	return collectDocs().filter((doc) => doc.inject !== undefined && doc.inject.length > 0);
}

export type ToolTopicSession = Pick<AgentSession, "getToolByName">;

type SessionTool = NonNullable<ReturnType<ToolTopicSession["getToolByName"]>>;

export interface SessionToolTopicsResult {
	readonly missingTools: readonly string[];
	readonly rejectedTopics: readonly { readonly tool: string; readonly topic: string }[];
}

export type SessionToolTopicValue = string | (() => string);

export interface SessionToolTopicSource {
	readonly tool: string;
	readonly topics: () => Readonly<Record<string, SessionToolTopicValue>>;
}

export type UpsertSessionToolTopicResult =
	| { readonly kind: "written" }
	| { readonly kind: "missing-tool"; readonly tool: string }
	| { readonly kind: "rejected"; readonly tool: string; readonly topic: string };

export type SetSessionToolTopicSourceResult = { readonly kind: "registered" } | { readonly kind: "missing-tool"; readonly tool: string };

type OwnerDocs = Map<string, readonly ToolTopicDoc[]>;
type OwnerSources = Map<string, Map<string, SessionToolTopicSource>>;

interface SessionTopics {
	readonly byOwner: OwnerDocs;
	sourcesByOwner?: OwnerSources;
	added(tool: string): Record<string, string>;
}

function ownerSourcesOf(topics: SessionTopics): OwnerSources {
	if (topics.sourcesByOwner === undefined) {
		topics.sourcesByOwner = new Map();
	}
	return topics.sourcesByOwner;
}

function renderTopicValue(value: SessionToolTopicValue): string {
	return typeof value === "function" ? value() : value;
}

function sessionTopicsOf(session: ToolTopicSession): SessionTopics {
	const existing: unknown = Reflect.get(globalThis, SESSION_TOPICS_SYMBOL);
	let bySession: WeakMap<ToolTopicSession, SessionTopics>;
	if (existing instanceof WeakMap) {
		bySession = existing as typeof bySession;
	} else {
		bySession = new WeakMap();
		Reflect.set(globalThis, SESSION_TOPICS_SYMBOL, bySession);
	}
	let topics = bySession.get(session);
	if (topics === undefined) {
		const byOwner: OwnerDocs = new Map();
		const sourcesByOwner: OwnerSources = new Map();
		topics = {
			byOwner,
			sourcesByOwner,
			added: (tool) => withAddedTopics({}, topics as SessionTopics, tool),
		};
		bySession.set(session, topics);
	} else {
		ownerSourcesOf(topics);
	}
	return topics;
}

function defineLazyTopic(target: Record<string, string>, topic: string, render: () => string): void {
	if (Object.hasOwn(target, topic)) return;
	Object.defineProperty(target, topic, { get: render, enumerable: true, configurable: true });
}

function withAddedTopics(topics: Record<string, string>, state: SessionTopics, tool: string): Record<string, string> {
	for (const docs of state.byOwner.values()) {
		for (const doc of docs) {
			if (doc.tool !== tool) continue;
			defineLazyTopic(topics, doc.topic, () => renderDocBody(doc));
		}
	}
	for (const sources of ownerSourcesOf(state).values()) {
		const source = sources.get(tool);
		if (source === undefined) continue;
		for (const [key, value] of Object.entries(source.topics())) {
			defineLazyTopic(topics, key, () => renderTopicValue(value));
		}
	}
	return topics;
}

function ownTopicsSupplier(tool: SessionTool): () => Readonly<Record<string, string>> | undefined {
	const native = tool.docTopics;
	if (native !== undefined && Object.hasOwn(native, OWN_TOPICS_SYMBOL)) {
		const extracted: unknown = Reflect.get(native, OWN_TOPICS_SYMBOL);
		if (typeof extracted === "function") return extracted as () => Readonly<Record<string, string>> | undefined;
	}
	return () => native?.call(tool);
}

function serveAddedTopics(tool: SessionTool, name: string, state: SessionTopics): void {
	const native = tool.docTopics;
	if (native !== undefined && Object.hasOwn(native, OWN_TOPICS_SYMBOL)) {
		const rev: unknown = Reflect.get(native, WRAPPER_REV_SYMBOL);
		if (typeof rev === "number" && rev >= WRAPPER_REV) return;
	}
	const own = ownTopicsSupplier(tool);
	const docTopics = () => withAddedTopics(Object.defineProperties({}, Object.getOwnPropertyDescriptors(own() ?? {})), state, name);
	Object.defineProperty(docTopics, OWN_TOPICS_SYMBOL, { value: own });
	Object.defineProperty(docTopics, WRAPPER_REV_SYMBOL, { value: WRAPPER_REV });
	Object.defineProperty(tool, "docTopics", { value: docTopics, enumerable: true, writable: true, configurable: true });
}

function topicsTakenByOthers(tool: SessionTool, toolName: string, state: SessionTopics, owner: string): Set<string> {
	const taken = new Set<string>(Object.keys(ownTopicsSupplier(tool)() ?? {}));
	for (const [otherOwner, docs] of state.byOwner) {
		if (otherOwner === owner) continue;
		for (const doc of docs) {
			if (doc.tool === toolName) taken.add(doc.topic);
		}
	}
	for (const [otherOwner, sources] of ownerSourcesOf(state)) {
		if (otherOwner === owner) continue;
		const source = sources.get(toolName);
		if (source === undefined) continue;
		for (const key of Object.keys(source.topics())) taken.add(key);
	}
	return taken;
}

export function addSessionToolTopics(session: ToolTopicSession, owner: string, docs: readonly ToolTopicDoc[]): SessionToolTopicsResult {
	const state = sessionTopicsOf(session);
	state.byOwner.delete(owner);

	const accepted: ToolTopicDoc[] = [];
	const missingTools: string[] = [];
	const rejectedTopics: { tool: string; topic: string }[] = [];
	for (const [name, toolDocs] of Map.groupBy(docs, (doc) => doc.tool)) {
		const tool = session.getToolByName(name);
		if (tool === undefined) {
			missingTools.push(name);
			continue;
		}
		serveAddedTopics(tool, name, state);
		const taken = topicsTakenByOthers(tool, name, state, owner);
		for (const doc of toolDocs) {
			if (taken.has(doc.topic)) {
				rejectedTopics.push({ tool: name, topic: doc.topic });
				continue;
			}
			taken.add(doc.topic);
			accepted.push(cloneDoc(doc));
		}
	}
	state.byOwner.set(owner, accepted);
	return { missingTools, rejectedTopics };
}

export function upsertSessionToolTopic(session: ToolTopicSession, owner: string, doc: ToolTopicDoc): UpsertSessionToolTopicResult {
	const tool = session.getToolByName(doc.tool);
	if (tool === undefined) return { kind: "missing-tool", tool: doc.tool };
	const state = sessionTopicsOf(session);
	serveAddedTopics(tool, doc.tool, state);
	const taken = topicsTakenByOthers(tool, doc.tool, state, owner);
	if (taken.has(doc.topic)) return { kind: "rejected", tool: doc.tool, topic: doc.topic };

	const existing = [...(state.byOwner.get(owner) ?? [])];
	const index = existing.findIndex((entry) => entry.tool === doc.tool && entry.topic === doc.topic);
	const next = cloneDoc(doc);
	if (index >= 0) existing[index] = next;
	else existing.push(next);
	state.byOwner.set(owner, existing);
	return { kind: "written" };
}

export function removeSessionToolTopic(session: ToolTopicSession, owner: string, tool: string, topic: string): boolean {
	const state = sessionTopicsOf(session);
	const existing = state.byOwner.get(owner);
	if (existing === undefined) return false;
	const next = existing.filter((entry) => !(entry.tool === tool && entry.topic === topic));
	if (next.length === existing.length) return false;
	if (next.length === 0) state.byOwner.delete(owner);
	else state.byOwner.set(owner, next);
	return true;
}

export function setSessionToolTopicSource(
	session: ToolTopicSession,
	owner: string,
	source: SessionToolTopicSource,
): SetSessionToolTopicSourceResult {
	const tool = session.getToolByName(source.tool);
	if (tool === undefined) return { kind: "missing-tool", tool: source.tool };
	const state = sessionTopicsOf(session);
	serveAddedTopics(tool, source.tool, state);
	const sourcesByOwner = ownerSourcesOf(state);
	let ownerSources = sourcesByOwner.get(owner);
	if (ownerSources === undefined) {
		ownerSources = new Map();
		sourcesByOwner.set(owner, ownerSources);
	}
	ownerSources.set(source.tool, { tool: source.tool, topics: source.topics });
	return { kind: "registered" };
}

export function removeSessionToolTopicSource(session: ToolTopicSession, owner: string, tool: string): boolean {
	const state = sessionTopicsOf(session);
	const ownerSources = ownerSourcesOf(state).get(owner);
	if (ownerSources === undefined) return false;
	const deleted = ownerSources.delete(tool);
	if (ownerSources.size === 0) ownerSourcesOf(state).delete(owner);
	return deleted;
}

export function clearSessionToolTopics(session: ToolTopicSession, owner: string, tool?: string): void {
	const state = sessionTopicsOf(session);
	const sourcesByOwner = ownerSourcesOf(state);
	if (tool === undefined) {
		state.byOwner.delete(owner);
		sourcesByOwner.delete(owner);
		return;
	}
	const existing = state.byOwner.get(owner);
	if (existing !== undefined) {
		const kept = existing.filter((entry) => entry.tool !== tool);
		if (kept.length === 0) state.byOwner.delete(owner);
		else state.byOwner.set(owner, kept);
	}
	const ownerSources = sourcesByOwner.get(owner);
	if (ownerSources !== undefined) {
		ownerSources.delete(tool);
		if (ownerSources.size === 0) sourcesByOwner.delete(owner);
	}
}

export function toDocTopics(docs: readonly ToolTopicDoc[]): () => Record<string, string> {
	const snapshot = docs.map(cloneDoc);
	return () => {
		const record: Record<string, string> = {};
		for (const doc of snapshot) {
			record[doc.topic] = renderDocBody(doc);
		}
		return record;
	};
}
