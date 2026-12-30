import type { EmbeddableSchema, IR } from "@oh-my-pi/omptype";
import { validateToolArguments } from "@oh-my-pi/pi-ai";
import type { AgentSession, ToolDefinition } from "@oh-my-pi/pi-coding-agent";

type ObjectIR = Extract<IR, { k: "object" }>;
type ArrayIR = Extract<IR, { k: "array" }>;

const verbatimKey: unique symbol = Symbol("omomp.verbatim");

function hasVerbatimMark(target: object): boolean {
	return Reflect.get(target, verbatimKey) === true;
}

function isEmbeddableSchema(value: unknown): value is EmbeddableSchema {
	if (typeof value !== "function" && (typeof value !== "object" || value === null)) return false;
	const ir: unknown = Reflect.get(value, "ir");
	return typeof ir === "object" && ir !== null && typeof Reflect.get(ir, "k") === "string";
}

function markVerbatim(schema: unknown, visited: Set<unknown>): void {
	if (!isEmbeddableSchema(schema) || visited.has(schema)) return;
	visited.add(schema);
	if (!hasVerbatimMark(schema.ir)) {
		const marked = { ...schema.ir };
		Reflect.set(marked, verbatimKey, true);
		schema.ir = marked;
	}
	Object.defineProperty(schema, verbatimKey, { value: true, enumerable: false, configurable: true });
	for (const value of Object.values(schema)) {
		if (isEmbeddableSchema(value)) markVerbatim(value, visited);
	}
	for (const key of Object.getOwnPropertySymbols(schema)) {
		if (key === verbatimKey) continue;
		const value: unknown = Reflect.get(schema, key);
		if (isEmbeddableSchema(value)) markVerbatim(value, visited);
	}
}

export function verbatim<S>(schema: S): S {
	if (!isEmbeddableSchema(schema)) throw new Error("verbatim() requires a schema created by @oh-my-pi/omptype");
	markVerbatim(schema, new Set());
	return schema;
}

type FieldKind = "string" | "array" | "object" | "other";

interface FieldType {
	kind: FieldKind;
	verbatim: boolean;
}

function wrappedNode(node: IR): IR | undefined {
	switch (node.k) {
		case "morph":
			return node.input;
		case "refine":
			return node.base;
		case "sub":
			return node.schema.ir;
		case "unknown":
		case "null":
		case "undefined":
		case "boolean":
		case "bigint":
		case "symbol":
		case "never":
		case "anyobject":
		case "string":
		case "number":
		case "lit":
		case "union":
		case "intersection":
		case "array":
		case "tuple":
		case "object":
		case "instance":
		case "alias":
			return undefined;
		default:
			return assertNever(node);
	}
}

function assertNever(node: never): never {
	throw new Error(`unhandled omptype IR node ${JSON.stringify(node)}`);
}

function classifyField(node: IR, verbatim: boolean, depth: number): FieldType {
	const own = verbatim || hasVerbatimMark(node);
	if (depth > 12) return { kind: "other", verbatim: own };
	switch (node.k) {
		case "string":
			return { kind: "string", verbatim: own };
		case "lit":
			return typeof node.v === "string" ? { kind: "string", verbatim: own } : { kind: "other", verbatim: own };
		case "array":
			return { kind: "array", verbatim: own };
		case "object":
		case "anyobject":
			return { kind: "object", verbatim: own };
		case "union": {
			const members = node.members.filter((member) => member.k !== "undefined" && member.k !== "null");
			const [only] = members;
			if (only === undefined) return { kind: "other", verbatim: own };
			if (members.length === 1) return classifyField(only, own, depth + 1);
			if (members.every((member) => member.k === "string" || (member.k === "lit" && typeof member.v === "string"))) {
				return { kind: "string", verbatim: own };
			}
			return { kind: "other", verbatim: own };
		}
		case "sub":
			return classifyField(node.schema.ir, own || hasVerbatimMark(node.schema), depth + 1);
		case "morph":
		case "refine": {
			const inner = wrappedNode(node);
			return inner === undefined ? { kind: "other", verbatim: own } : classifyField(inner, own, depth + 1);
		}
		case "alias": {
			let resolved: IR;
			try {
				resolved = node.resolve();
			} catch {
				return { kind: "other", verbatim: own };
			}
			return classifyField(resolved, own, depth + 1);
		}
		case "unknown":
		case "null":
		case "undefined":
		case "boolean":
		case "bigint":
		case "symbol":
		case "never":
		case "number":
		case "intersection":
		case "tuple":
		case "instance":
			return { kind: "other", verbatim: own };
		default:
			return assertNever(node);
	}
}

function isEmptyValue(value: unknown, field: FieldType): boolean {
	if (value === null) return true;
	switch (field.kind) {
		case "string":
			if (typeof value !== "string") return false;
			return field.verbatim ? value.length === 0 : value.trim().length === 0;
		case "array":
			return Array.isArray(value) && value.length === 0;
		case "object":
			return typeof value === "object" && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0;
		case "other":
			return false;
	}
}

interface ElementRefusal {
	path: string;
	index: number;
}

function objectNodeOf(node: IR): ObjectIR | undefined {
	let current: IR | undefined = node;
	for (let depth = 0; current !== undefined && depth <= 12; depth++) {
		if (current.k === "object") return current;
		current = wrappedNode(current);
	}
	return undefined;
}

function arrayNodeOf(node: IR): ArrayIR | undefined {
	let current: IR | undefined = node;
	for (let depth = 0; current !== undefined && depth <= 12; depth++) {
		if (current.k === "array") return current;
		current = wrappedNode(current);
	}
	return undefined;
}

function peelOptional(node: IR): IR {
	if (node.k !== "union") return node;
	const members = node.members.filter((member) => member.k !== "undefined" && member.k !== "null");
	const [only] = members;
	return members.length === 1 && only !== undefined ? only : node;
}

function structuralObjectNode(node: IR): ObjectIR | undefined {
	return objectNodeOf(peelOptional(node));
}

function structuralArrayNode(node: IR): ArrayIR | undefined {
	return arrayNodeOf(peelOptional(node));
}

function pathJoin(base: string, key: string): string {
	return base === "" ? key : `${base}.${key}`;
}

type NormalizedField = { empty: true } | { empty: false; value: unknown; changed: boolean };

function normalizeField(node: IR, value: unknown, path: string, refusals: ElementRefusal[], depth: number): NormalizedField {
	if (depth > 12) return { empty: false, value, changed: false };
	const field = classifyField(node, false, 0);
	if (isEmptyValue(value, field)) return { empty: true };
	if (typeof value !== "object" || value === null) return { empty: false, value, changed: false };

	if (Array.isArray(value)) {
		const arrayNode = structuralArrayNode(node);
		if (arrayNode === undefined) return { empty: false, value, changed: false };
		const elementField = classifyField(arrayNode.el, false, 0);
		if (elementField.kind === "string" && value.every((item) => typeof item === "string" && isEmptyValue(item, elementField))) {
			return { empty: true };
		}
		let changed = false;
		const elements: unknown[] = [];
		for (let index = 0; index < value.length; index++) {
			const element = normalizeField(arrayNode.el, value[index], `${path}[${index}]`, refusals, depth + 1);
			if (element.empty) {
				refusals.push({ path, index });
				elements.push(value[index]);
				continue;
			}
			if (element.changed) changed = true;
			elements.push(element.changed ? element.value : value[index]);
		}
		return { empty: false, value: changed ? elements : value, changed };
	}

	const objectNode = structuralObjectNode(node);
	if (objectNode === undefined) return { empty: false, value, changed: false };
	const input = value as Record<string, unknown>;
	let changed = false;
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(input)) copy[key] = input[key];
	for (const prop of objectNode.props) {
		if (typeof prop.key !== "string" || !(prop.key in input)) continue;
		const propPath = pathJoin(path, prop.key);
		const normalized = normalizeField(prop.val, input[prop.key], propPath, refusals, depth + 1);
		if (normalized.empty) {
			delete copy[prop.key];
			changed = true;
		} else if (normalized.changed) {
			copy[prop.key] = normalized.value;
			changed = true;
		}
	}
	if (Object.keys(copy).length === 0) return { empty: true };
	return { empty: false, value: changed ? copy : value, changed };
}

interface NormalizeResult {
	args: unknown;
	changed: boolean;
	refusals: ElementRefusal[];
}

function normalizeArguments(rootNode: IR, args: unknown): NormalizeResult {
	const refusals: ElementRefusal[] = [];
	if (typeof args !== "object" || args === null || Array.isArray(args)) return { args, changed: false, refusals };
	const objectNode = structuralObjectNode(rootNode);
	if (objectNode === undefined) return { args, changed: false, refusals };
	let changed = false;
	const input = args as Record<string, unknown>;
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(input)) copy[key] = input[key];
	for (const prop of objectNode.props) {
		if (typeof prop.key !== "string" || !(prop.key in input)) continue;
		const propPath = pathJoin("", prop.key);
		const normalized = normalizeField(prop.val, input[prop.key], propPath, refusals, 0);
		if (normalized.empty) {
			delete copy[prop.key];
			changed = true;
		} else if (normalized.changed) {
			copy[prop.key] = normalized.value;
			changed = true;
		}
	}
	return { args: changed ? copy : args, changed, refusals };
}

function truncateForError(value: unknown): unknown {
	if (typeof value === "string") return value.length > 256 ? `${value.slice(0, 256)}…` : value;
	if (Array.isArray(value)) return value.map(truncateForError);
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value)) out[key] = truncateForError((value as Record<string, unknown>)[key]);
		return out;
	}
	return value;
}

function refuseEmptyElements(name: string, refusals: ElementRefusal[], originalArgs: unknown): never {
	const lines = refusals.map((refusal) => `  - ${refusal.path}[${refusal.index}]: array element must not be empty`);
	throw new Error(
		`Validation failed for tool "${name}":\n${lines.join("\n")}\n\nReceived arguments:\n${JSON.stringify(truncateForError(originalArgs), null, 2)}`,
	);
}

function stripUndeclaredRootKeys(rootNode: IR, args: unknown): unknown {
	if (typeof args !== "object" || args === null || Array.isArray(args)) return args;
	const objectNode = structuralObjectNode(rootNode);
	if (objectNode === undefined) return args;
	if (objectNode.index !== undefined) return args;
	const declared = new Set<PropertyKey>();
	for (const prop of objectNode.props) declared.add(prop.key);
	const input = args as Record<string, unknown>;
	let stripped = false;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(input)) {
		if (declared.has(key)) {
			out[key] = input[key];
		} else {
			stripped = true;
		}
	}
	return stripped ? out : args;
}

function normalizeAndValidate(toolName: string, toolCallId: unknown, parameters: EmbeddableSchema, params: unknown): unknown {
	const originalArgs = params;
	const rootNode = parameters.ir;

	const initial = normalizeArguments(rootNode, params);
	if (initial.refusals.length > 0) refuseEmptyElements(toolName, initial.refusals, originalArgs);
	let current: unknown = initial.args;

	const id = typeof toolCallId === "string" ? toolCallId : "omomp";
	const seen = new Set<string>();
	for (;;) {
		const validated = validateToolArguments(
			{ name: toolName, description: "", parameters } as Parameters<typeof validateToolArguments>[0],
			{ type: "toolCall", id, name: toolName, arguments: current as Record<string, unknown> },
		);
		const renormalized = normalizeArguments(rootNode, validated);
		if (renormalized.refusals.length > 0) refuseEmptyElements(toolName, renormalized.refusals, originalArgs);
		if (!renormalized.changed) {
			return stripUndeclaredRootKeys(rootNode, validated);
		}
		const key = JSON.stringify(renormalized.args);
		if (seen.has(key)) {
			return stripUndeclaredRootKeys(rootNode, validated);
		}
		seen.add(key);
		current = renormalized.args;
	}
}

export const TOOL_DESCRIPTION_LIMIT = 100;

export const TOPIC_INDEX_HEADER = "Topics — read the one a call needs before making it:";

export type ToolDescriptionProblem =
	| { readonly kind: "empty-body" }
	| { readonly kind: "body-too-long"; readonly length: number }
	| { readonly kind: "malformed-index"; readonly text: string }
	| { readonly kind: "foreign-topic"; readonly text: string }
	| { readonly kind: "missing-topic"; readonly topic: string }
	| { readonly kind: "unlisted-topic"; readonly topic: string };

const INDEX_LINE = /^- `help:\/\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)` — \S/;
const INDEX_SHAPE = `a blank line, '${TOPIC_INDEX_HEADER}' and one '- \`help://<tool>/<topic>\` — <when to read>' line per topic`;

function clip(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

export function descriptionProblems(tool: string, description: string, topics?: readonly string[]): ToolDescriptionProblem[] {
	const lines = description.trim().split("\n");
	const header = lines.indexOf(TOPIC_INDEX_HEADER);
	const body = (header === -1 ? lines : lines.slice(0, header)).join("\n").trim();
	const problems: ToolDescriptionProblem[] = [];
	const length = [...body].length;
	if (length === 0) problems.push({ kind: "empty-body" });
	if (length >= TOOL_DESCRIPTION_LIMIT) problems.push({ kind: "body-too-long", length });
	const listed = new Set<string>();
	if (header !== -1) {
		if (header > 0 && lines[header - 1]?.trim() !== "") problems.push({ kind: "malformed-index", text: TOPIC_INDEX_HEADER });
		const entries = lines.slice(header + 1);
		if (entries.length === 0) problems.push({ kind: "malformed-index", text: TOPIC_INDEX_HEADER });
		for (const entry of entries) {
			const match = INDEX_LINE.exec(entry);
			if (match === null) problems.push({ kind: "malformed-index", text: clip(entry) });
			else if (match[1] !== tool) problems.push({ kind: "foreign-topic", text: clip(entry) });
			else listed.add(match[2] ?? "");
		}
	}
	if (topics === undefined) return problems;
	const declared = new Set(topics);
	for (const topic of listed) if (!declared.has(topic)) problems.push({ kind: "missing-topic", topic });
	for (const topic of declared) if (!listed.has(topic)) problems.push({ kind: "unlisted-topic", topic });
	return problems;
}

export function describeDescriptionProblem(tool: string, problem: ToolDescriptionProblem): string {
	switch (problem.kind) {
		case "empty-body":
			return `the description has no body before its topic index; say in under ${TOOL_DESCRIPTION_LIMIT} characters what the tool is for`;
		case "body-too-long":
			return `the description body is ${problem.length} characters; keep it under ${TOOL_DESCRIPTION_LIMIT} and move the rest into help:// topics, listed after the body as ${INDEX_SHAPE}`;
		case "malformed-index":
			return `'${problem.text}' does not belong after the body; only ${INDEX_SHAPE} may follow it`;
		case "foreign-topic":
			return `the index line '${problem.text}' points to another tool's help; list only help://${tool}/<topic> lines`;
		case "missing-topic":
			return `the index lists help://${tool}/${problem.topic}, and docTopics() has no topic '${problem.topic}'`;
		case "unlisted-topic":
			return `docTopics() has the topic '${problem.topic}', and the description's index does not list help://${tool}/${problem.topic}`;
	}
}

interface DescribedTool {
	readonly name: string;
	readonly docTopics?: unknown;
}

interface OmompToolDefinitionShape {
	name: string;
	parameters: unknown;
	execute: unknown;
}

function topicsOf(definition: object): readonly string[] {
	const docTopics: unknown = Reflect.get(definition, "docTopics");
	if (typeof docTopics !== "function") return [];
	const topics: unknown = docTopics.call(definition);
	return typeof topics === "object" && topics !== null ? Object.keys(topics) : [];
}

function checkedDescription(definition: DescribedTool, description: unknown): unknown {
	if (typeof description !== "string") return description;
	const problems = descriptionProblems(definition.name, description, topicsOf(definition));
	if (problems.length > 0) {
		throw new Error(
			`omompTool(${definition.name}): ${problems.map((problem) => describeDescriptionProblem(definition.name, problem)).join("; ")}`,
		);
	}
	return description;
}

function descriptionDescriptor(definition: DescribedTool, declared: PropertyDescriptor | undefined): PropertyDescriptor | undefined {
	if (declared === undefined) return undefined;
	if ("value" in declared) {
		checkedDescription(definition, declared.value);
		return declared;
	}
	const read = declared.get;
	if (read === undefined) return declared;
	return {
		...declared,
		get(this: unknown) {
			return checkedDescription(definition, read.call(this));
		},
	};
}

function schemaOf(name: string, parameters: unknown): EmbeddableSchema {
	if (!isEmbeddableSchema(parameters)) {
		throw new Error(`omompTool(${name}): parameters must be a schema created by @oh-my-pi/omptype`);
	}
	return parameters;
}

type ToolSource = Pick<AgentSession, "getToolByName">;

type ToolParameters = ToolDefinition["parameters"];

type ExecuteTool = ToolDefinition<ToolParameters, unknown>["execute"];

export type NativeToolIncrement<P extends ToolParameters = ToolParameters> = Partial<Omit<ToolDefinition<P>, "name">> & {
	docTopics?(): Readonly<Record<string, string>>;
	formatApprovalDetails?(args: unknown): string | string[] | undefined;
};

interface IncrementLayer {
	readonly fields: PropertyDescriptorMap;
	readonly topics: (() => Readonly<Record<string, string>>) | undefined;
	readonly parse: ((toolCallId: string, params: unknown) => unknown) | undefined;
	readonly execute: ExecuteTool | undefined;
}

type TopicSource = () => Readonly<Record<string, string>>;

interface AddedTopics {
	added(tool: string): Readonly<Record<string, string>>;
}

interface IncrementedTool {
	readonly base: object;
	readonly layers: Map<string, IncrementLayer>;
}

const INCREMENTS_SYMBOL = Symbol.for("omomp-shared/native-tool-increments");
const SESSION_TOPICS_SYMBOL = Symbol.for("omomp-shared/session-tool-topics");
const OWN_TOPICS_SYMBOL = Symbol.for("omomp-shared/tool-own-topics");

function incrementsOf(session: ToolSource): Map<string, IncrementedTool> {
	const existing: unknown = Reflect.get(globalThis, INCREMENTS_SYMBOL);
	let bySession: WeakMap<ToolSource, Map<string, IncrementedTool>>;
	if (existing instanceof WeakMap) {
		bySession = existing as typeof bySession;
	} else {
		bySession = new WeakMap();
		Reflect.set(globalThis, INCREMENTS_SYMBOL, bySession);
	}
	let increments = bySession.get(session);
	if (increments === undefined) {
		increments = new Map();
		bySession.set(session, increments);
	}
	return increments;
}

function forwardedFields(base: object): PropertyDescriptorMap {
	const fields: PropertyDescriptorMap = {};
	for (let level: object | null = base; level !== null && level !== Object.prototype; level = Object.getPrototypeOf(level)) {
		for (const key of Object.getOwnPropertyNames(level)) {
			if (key === "constructor" || Object.hasOwn(fields, key)) continue;
			fields[key] = {
				get() {
					const value: unknown = Reflect.get(base, key);
					return typeof value === "function" && key !== "parameters" ? value.bind(base) : value;
				},
				enumerable: true,
				configurable: true,
			};
		}
	}
	return fields;
}

function nativeTopics(base: object): Readonly<Record<string, string>> | undefined {
	const docTopics: unknown = Reflect.get(base, "docTopics");
	if (typeof docTopics !== "function") return undefined;
	const own: TopicSource | undefined = Reflect.get(docTopics, OWN_TOPICS_SYMBOL);
	return own === undefined ? docTopics.call(base) : own();
}

function addedTopics(session: ToolSource, name: string): Readonly<Record<string, string>> | undefined {
	const bySession: unknown = Reflect.get(globalThis, SESSION_TOPICS_SYMBOL);
	if (!(bySession instanceof WeakMap)) return undefined;
	const topics: AddedTopics | undefined = bySession.get(session);
	return topics?.added(name);
}

function composedTopics(session: ToolSource, { base, layers }: IncrementedTool, name: string): Record<string, string> | undefined {
	const native = nativeTopics(base);
	const declared = [...layers.values()].map((layer) => layer.topics?.());
	const topics: Record<string, string> = {};
	for (const source of [native, ...declared, addedTopics(session, name)]) {
		if (source === undefined) continue;
		for (const [topic, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(source))) {
			if (!Object.hasOwn(topics, topic)) Object.defineProperty(topics, topic, descriptor);
		}
	}
	return native === undefined && Object.keys(topics).length === 0 ? undefined : topics;
}

function incrementLayer<P extends ToolParameters>(name: string, increment: NativeToolIncrement<P>): IncrementLayer {
	const fields = Object.getOwnPropertyDescriptors(increment);
	const { parameters } = fields;
	if (parameters !== undefined && "value" in parameters) schemaOf(name, parameters.value);
	const description = descriptionDescriptor({ name, docTopics: increment.docTopics }, fields.description);
	return {
		fields: { ...fields, ...(description === undefined ? {} : { description }) },
		topics: increment.docTopics?.bind(increment),
		parse:
			parameters === undefined
				? undefined
				: (toolCallId, params) => normalizeAndValidate(name, toolCallId, schemaOf(name, increment.parameters), params),
		execute: increment.execute?.bind(increment) as ExecuteTool | undefined,
	};
}

function composedTool(session: ToolSource, tool: IncrementedTool, name: string): object {
	const { base, layers } = tool;
	const ordered = [...layers.values()];
	const parse = ordered.findLast((layer) => layer.parse !== undefined)?.parse;
	const declared = ordered.find((layer) => layer.execute !== undefined)?.execute;
	const execute: ExecuteTool = async (toolCallId, params, signal, onUpdate, ctx) => {
		const parsed = parse === undefined ? params : parse(toolCallId, params);
		if (declared !== undefined) return declared(toolCallId, parsed, signal, onUpdate, ctx);
		if (ctx.invokeTool === undefined) throw new Error(`nativeToolIncrement(${name}): omp has no built-in ${name} to run this call`);
		return ctx.invokeTool(parsed as Record<string, unknown>, { signal, onUpdate });
	};
	const own: Record<string, unknown> = {
		openArgStream: undefined,
		speculation: undefined,
		execute,
		docTopics: () => composedTopics(session, tool, name),
	};
	if (parse !== undefined) own.lenientArgValidation = true;
	return Object.defineProperties(
		{},
		Object.assign(forwardedFields(base), ...ordered.map((layer) => layer.fields), Object.getOwnPropertyDescriptors(own)),
	);
}

export function nativeToolIncrement<P extends ToolParameters>(
	session: ToolSource,
	owner: string,
	name: string,
	increment: NativeToolIncrement<P>,
): ToolDefinition<P> {
	const increments = incrementsOf(session);
	const live = session.getToolByName(name);
	if (live === undefined) throw new Error(`nativeToolIncrement(${name}): the session has no tool of this name`);
	const tool: IncrementedTool = increments.get(name) ?? { base: live, layers: new Map() };
	const layer = incrementLayer(name, increment);
	if (layer.execute !== undefined) {
		for (const [holder, { execute }] of tool.layers) {
			if (holder !== owner && execute !== undefined) {
				throw new Error(`nativeToolIncrement(${name}): ${owner} declares execute, and ${holder} already runs this tool in the session`);
			}
		}
	}
	tool.layers.set(owner, layer);
	increments.set(name, tool);
	return composedTool(session, tool, name) as ToolDefinition<P>;
}

const OMOMP_TOOL_MARK = Symbol.for("omomp-shared/omomp-tool");

export function omompTool<D extends OmompToolDefinitionShape>(definition: D): D {
	if (Reflect.get(definition, OMOMP_TOOL_MARK) === true) return definition;
	const descriptors = Object.getOwnPropertyDescriptors(definition);
	const declared = descriptors.parameters;
	if (declared !== undefined && "value" in declared) schemaOf(definition.name, declared.value);
	const description = descriptionDescriptor(definition, descriptors.description);
	const originalExecute = definition.execute as (toolCallId: unknown, params: unknown, ...rest: unknown[]) => unknown;
	function execute(this: unknown, toolCallId: unknown, params: unknown, ...rest: unknown[]) {
		const normalized = normalizeAndValidate(definition.name, toolCallId, schemaOf(definition.name, definition.parameters), params);
		return originalExecute.call(this, toolCallId, normalized, ...rest);
	}
	return Object.create(Object.getPrototypeOf(definition), {
		...descriptors,
		...(description === undefined ? {} : { description }),
		lenientArgValidation: { value: true, enumerable: true, writable: true, configurable: true },
		execute: { value: execute, enumerable: true, writable: true, configurable: true },
		[OMOMP_TOOL_MARK]: { value: true, enumerable: false, writable: false, configurable: false },
	}) as D;
}
