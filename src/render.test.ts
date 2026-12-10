import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AgentToolResult, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resolveChildren, setNativeRenderingForTest, type UiKind, type UiNode, type UiProps } from "@oh-my-pi/pi-tui";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { registerContainerTools } from "./container-tools.ts";
import { registerInitTools } from "./init.ts";
import { flush } from "./mutagen.ts";
import { field, formatReport, lineValue, tailValue } from "./report.ts";
import { createRemoteBuildStatus } from "./status.ts";
import type { EnvId, PreparedEnv } from "./types.ts";

type RenderCall = NonNullable<ToolDefinition["renderCall"]>;
type RenderResult = NonNullable<ToolDefinition["renderResult"]>;
type RegisteredTool = Pick<ToolDefinition, "name" | "execute"> & {
	renderCall?(...args: Parameters<RenderCall>): ReturnType<RenderCall>;
	renderResult?(...args: Parameters<RenderResult>): ReturnType<RenderResult>;
};

const theme = createNoOpUIContext(() => false).theme;

const collapsed = { expanded: false, isPartial: false };

const env: PreparedEnv = {
	id: "e1" as EnvId,
	root: "/tmp/rb-render-worktree",
	remotePath: "/srv/rb/e1",
	mutagenSession: "sess",
	container: "rb-e1",
	config: {
		imageSource: { kind: "detect" },
		bootstrap: null,
		workdir: "/workspace",
		shell: "bash",
		ignore: [],
		include: [],
		containerFiles: {},
		volumes: [],
		env: {},
	},
	host: {
		ssh: "build",
		remoteRoot: "/srv/rb",
		komodo: { endpoint: "e", server: "s", endpointsDir: "/tmp" },
		bin: { km: "/usr/bin/false", mutagen: "/usr/bin/false", baoExec: "/usr/bin/false" },
	},
};

function collectTools(): Map<string, RegisteredTool> {
	const tools = new Map<string, RegisteredTool>();
	const pi = stubExtensionApi({
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		on() {},
	});
	registerContainerTools(pi, async () => env);
	registerInitTools(pi, async () => env, createRemoteBuildStatus());
	return tools;
}

function tool(name: string): RegisteredTool {
	const found = collectTools().get(name);
	if (found === undefined) throw new Error(`${name} is not registered`);
	return found;
}

function nodesIn(value: unknown): UiNode[] {
	return resolveChildren(value)().flatMap((node) => [node, ...nodesIn(node.children())]);
}

function only(value: unknown): UiNode {
	const [node, ...rest] = resolveChildren(value)();
	if (node === undefined || rest.length > 0) throw new Error("expected exactly one node");
	return node;
}

function kinds(node: UiNode): UiKind[] {
	return node.children().map((child) => child.kind);
}

function propsOf<K extends UiKind>(node: UiNode, kind: K): Readonly<UiProps<K>> {
	if (node.kind !== kind) throw new Error(`expected ${kind}, got ${node.kind}`);
	return (node as UiNode<K>).props();
}

function strings(value: unknown): string[] {
	return nodesIn(value).flatMap((node) => JSON.stringify(node.props()).match(/"(?:[^"\\]|\\.)*"/g) ?? []);
}

function sessionResult(output: string, transport: unknown): AgentToolResult<unknown> {
	return {
		content: [
			{
				type: "text",
				text: `[running] session_id: 3\nlog_path: /tmp/c.log\nnote: km always exits 0\n---\n${output}`,
			},
		],
		details: {
			session_id: 3,
			transport,
			output,
			log_path: "/tmp/c.log",
			cwd: env.root,
			command: "bash",
			output_bytes_total: output.length,
			omitted_bytes: 0,
			truncated: false,
			failure_message: null,
			note: "km always exits 0",
		},
	};
}

function fakeContext(): ExtensionContext {
	return stubExtensionContext({
		cwd: env.root,
		agent: { name: "main", id: "a1", kind: "main", depth: 0 },
		ui: createNoOpUIContext(() => false),
	});
}

const previousLang = process.env.OMOMP_LANG;

beforeEach(() => {
	InternalUrlRouter.resetForTests();
	process.env.OMOMP_LANG = "en";
});

afterEach(() => {
	InternalUrlRouter.resetForTests();
	setNativeRenderingForTest(false);
	if (previousLang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = previousLang;
});

test("in Tern a container_exec card body is the container screen as ansi plus session fields, never the content markers", () => {
	setNativeRenderingForTest(true);
	const exec = tool("container_exec");
	expect(exec.renderCall?.({ input: "ls\n" }, collapsed, theme)).toBeUndefined();
	const body = only(exec.renderResult?.(sessionResult("exec-42\n$ ", { status: "running" }), collapsed, theme, { input: "ls\n" }));
	expect(kinds(body)).toEqual(["ansi", "kv"]);
	const [screen, fields] = body.children();
	expect(propsOf(screen!, "ansi")).toMatchObject({ text: "exec-42\n$ ", follow: false, preview: { lines: 8 } });
	expect(propsOf(fields!, "kv").items).toEqual([
		{ k: "session", v: "3" },
		{ k: "log", v: "/tmp/c.log" },
		{ k: "transport", v: "running" },
	]);
	const shown = strings(body).join(" ");
	for (const marker of ["[running]", "note:", "---", "session_id:"]) expect(shown).not.toContain(marker);
});

test("in the terminal a container card starts with a head row: status glyph, label, then the most informative argument", () => {
	const exec = tool("container_exec");
	const card = only(exec.renderResult?.(sessionResult("done", { status: "running" }), collapsed, theme, { input: "make\ttest\n" }));
	expect(kinds(card)).toEqual(["row", "col"]);
	const head = card.children()[0]!;
	expect(kinds(head)).toEqual(["text", "text", "text"]);
	const [status, label, summary] = head.children();
	expect(propsOf(status!, "text")).toMatchObject({ text: theme.symbols.symbol("status.success"), tone: "success" });
	expect(propsOf(label!, "text").spans).toEqual([{ t: "Container exec", s: "toolTitle strong" }]);
	expect(propsOf(summary!, "text").spans).toEqual([{ t: "make test", s: "muted" }]);
	expect(kinds(card.children()[1]!)).toEqual(["ansi", "kv"]);

	const call = only(exec.renderCall?.({ input: "make" }, { expanded: false, isPartial: true }, theme));
	expect(kinds(call)).toEqual(["spinner", "text", "text"]);
});

test("a streaming container update follows the screen tail under a spinner; an expanded card has no preview clamp", () => {
	const write = tool("container_write_stdin");
	const args = { session_id: 3, text: "echo hi", enter: true };
	const partial = only(write.renderResult?.(sessionResult("hi", { status: "running" }), { expanded: false, isPartial: true }, theme, args));
	const [head, body] = partial.children();
	expect(head!.children()[0]!.kind).toBe("spinner");
	expect(propsOf(head!.children()[2]!, "text").spans).toEqual([{ t: "session 3 · echo hi · enter", s: "muted" }]);
	expect(propsOf(body!.children()[0]!, "ansi")).toMatchObject({ follow: true });

	setNativeRenderingForTest(true);
	const exited = { status: "exited", km_exit_code: 0, signal: null };
	const expanded = only(write.renderResult?.(sessionResult("bye", exited), { expanded: true, isPartial: false }, theme, args));
	expect(propsOf(expanded.children()[0]!, "ansi").preview).toBeUndefined();
	expect(propsOf(expanded.children()[1]!, "kv").items.at(-1)).toEqual({ k: "transport", v: "exited (km 0)" });
});

test("in Tern a remote_env_init card body is the report fields as kv and each output tail as code, without fences", () => {
	setNativeRenderingForTest(true);
	const fields = [
		field("status", lineValue("ready")),
		field("worktree", lineValue(env.root)),
		field("image", lineValue("rb-project-p:abc")),
		field("bootstrap_output_tail", tailValue("installed\n```x```")),
	];
	const result = { content: [{ type: "text" as const, text: formatReport(fields) }], details: { fields } };
	const body = only(tool("remote_env_init").renderResult?.(result, collapsed, theme, {}));
	expect(kinds(body)).toEqual(["kv", "text", "code"]);
	const [kv, label, code] = body.children();
	expect(propsOf(kv!, "kv").items).toEqual([
		{ k: "status", v: [{ t: "ready", s: "success" }] },
		{ k: "worktree", v: env.root },
		{ k: "image", v: "rb-project-p:abc" },
	]);
	expect(propsOf(label!, "text").spans).toEqual([{ t: "bootstrap output", s: "muted" }]);
	expect(propsOf(code!, "code")).toMatchObject({ text: "installed\n```x```", preview: { lines: 8 } });
	expect(strings(body).join(" ")).not.toContain("````");
});

test("labels follow the language at render time", () => {
	setNativeRenderingForTest(true);
	process.env.OMOMP_LANG = "zh";
	const fields = [field("image", lineValue("i"))];
	const body = only(tool("remote_env_build_image").renderResult?.({ content: [], details: { fields } }, collapsed, theme, {}));
	expect(propsOf(body.children()[0]!, "kv").items).toEqual([{ k: "镜像", v: "i" }]);
	setNativeRenderingForTest(false);
	const card = only(tool("remote_env_build_image").renderCall?.({ no_bootstrap: true }, collapsed, theme));
	const [, label, summary] = card.children();
	expect(propsOf(label!, "text").spans).toEqual([{ t: "远程环境构建镜像", s: "toolTitle strong" }]);
	expect(propsOf(summary!, "text").spans).toEqual([{ t: "无 bootstrap", s: "muted" }]);
});

test("a failed remote_env_init returns its failed report as an error result with the same text, and the card shows it", async () => {
	const init = tool("remote_env_init");
	const reason = await flush(env.host, env.mutagenSession).then(
		() => "",
		(error: Error) => error.message,
	);
	expect(reason).not.toBe("");
	const result = (await init.execute("tc-1", {}, undefined, undefined, fakeContext())) as AgentToolResult<unknown>;
	expect(result.isError).toBe(true);
	expect(result.content).toEqual([{ type: "text", text: `status: failed\nworktree: ${env.root}\nerror: ${reason}` }]);
	expect(result.details).toEqual({
		fields: [field("status", lineValue("failed")), field("worktree", lineValue(env.root)), field("error", lineValue(reason))],
	});

	const card = only(init.renderResult?.(result, collapsed, theme, {}));
	const [head, body] = card.children();
	expect(propsOf(head!.children()[0]!, "text")).toMatchObject({ tone: "error" });
	expect(propsOf(body!.children()[0]!, "kv").items.at(-1)).toEqual({ k: "error", v: [{ t: reason, s: "error" }] });

	const aborted = new AbortController();
	aborted.abort();
	await expect(init.execute("tc-2", {}, aborted.signal, undefined, fakeContext())).rejects.toThrow(
		`status: failed\nworktree: ${env.root}\nerror: ${reason}`,
	);
});

test("a thrown tool error keeps the generic card in Tern and shows the head and message in the terminal", () => {
	const exec = tool("container_exec");
	const thrown = { content: [{ type: "text" as const, text: "Container rb-e1 is not running." }], details: {}, isError: true };
	const card = only(exec.renderResult?.(thrown, collapsed, theme, {}));
	expect(kinds(card)).toEqual(["row", "text"]);
	expect(propsOf(card.children()[1]!, "text")).toMatchObject({ text: "Container rb-e1 is not running.", tone: "error" });
	setNativeRenderingForTest(true);
	expect(exec.renderResult?.(thrown, collapsed, theme, {})).toBeUndefined();
});
