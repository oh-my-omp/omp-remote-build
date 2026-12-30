import { afterEach, beforeEach, expect, test } from "bun:test";
import type { AgentToolResult, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { resolveChildren, setNativeRenderingForTest, type UiKind, type UiNode, type UiProps } from "@oh-my-pi/pi-tui";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { createAgentEnvironments } from "./agent-environments.ts";
import { registerContainerTools } from "./container-tools.ts";
import { mainCheckout } from "./environment.ts";
import { registerInitTools } from "./init.ts";
import { field, formatReport, lineValue, tailValue } from "./report.ts";
import { createRemoteBuildStatus } from "./status.ts";
import type { AgentName, EnvId, PreparedEnv } from "./types.ts";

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
	agent: "main-0" as AgentName,
	container: "rb-e1-main-0",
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
		bin: { mutagen: "/usr/bin/false", baoExec: "/usr/bin/false" },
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
	const own = createAgentEnvironments({ name: env.agent, image: "project", ownWorktree: undefined });
	registerInitTools(pi, { of: () => own, synced: async () => env }, createRemoteBuildStatus());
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

const JOB_ID = "00c0de0000000003";

function sessionResult(output: string, ending: Readonly<Record<string, unknown>>): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: `[running] job_id: ${JOB_ID}\n---\n${output}` }],
		details: {
			operation: "bash",
			job_id: JOB_ID,
			terminal_url: `term://${JOB_ID}`,
			output,
			log_path: "/tmp/c.log",
			cwd: env.root,
			command: "ssh build docker exec -it rb-e1 bash",
			...ending,
		},
	};
}

const RUNNING = { status: "running", running: true };
const EXITED = { status: "exited", running: false, exit_code: 0 };

function shown(node: UiNode): string {
	return strings(node).join(" ");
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
	process.env.OMOMP_LANG = "en";
});

afterEach(() => {
	setNativeRenderingForTest(false);
	if (previousLang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = previousLang;
});

test("a container_exec card in Tern shows the shell input, the container screen and the terminal's id, never the content markers", () => {
	setNativeRenderingForTest(true);
	const exec = tool("container_exec");
	const call = only(exec.renderCall?.({ input: "ls\n" }, collapsed, theme));
	expect(propsOf(call.children()[0]!, "code")).toMatchObject({ text: "$ ls" });
	const body = only(exec.renderResult?.(sessionResult("exec-42\n$ ", RUNNING), collapsed, theme, { input: "ls\n" }));
	expect(kinds(body)).toEqual(["code", "ansi", "text"]);
	expect(propsOf(body.children()[1]!, "ansi").text).toBe("exec-42\n$ ");
	expect(shown(body)).toContain(`background · terminal ${JOB_ID}`);
	for (const marker of ["[running]", "---", "job_id:"]) expect(shown(body)).not.toContain(marker);
});

test("a container_exec card in the terminal starts with the label and the input, and ends with how the session stands", () => {
	const exec = tool("container_exec");
	const card = only(exec.renderResult?.(sessionResult("bye", EXITED), collapsed, theme, { input: "make test\nexit\n" }));
	expect(kinds(card)).toEqual(["row", "ansi", "text"]);
	const [, label, summary] = card.children()[0]!.children();
	expect(propsOf(label!, "text").spans).toEqual([{ t: "Container exec", s: "strong" }]);
	expect(propsOf(summary!, "text").spans).toEqual([{ t: "make test exit", s: "muted" }]);
	expect(shown(card.children()[2]!)).toContain("exit 0");

	expect(shown(only(exec.renderCall?.({}, collapsed, theme)))).toContain("# interactive shell");
	process.env.OMOMP_LANG = "zh";
	expect(shown(only(exec.renderCall?.({}, collapsed, theme)))).toContain("# 交互式 shell");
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
	const reason = await mainCheckout(env.root).then(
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
	const body = card.children()[1];
	expect(propsOf(body!.children()[0]!, "kv").items.at(-1)).toEqual({ k: "error", v: [{ t: reason, s: "error" }] });

	const aborted = new AbortController();
	aborted.abort();
	await expect(init.execute("tc-2", {}, aborted.signal, undefined, fakeContext())).rejects.toThrow("aborted");
});

test("a refused container_exec call shows its message on a failed card", () => {
	const exec = tool("container_exec");
	const thrown = { content: [{ type: "text" as const, text: "Container rb-e1 is not running." }], details: {}, isError: true };
	for (const native of [false, true]) {
		setNativeRenderingForTest(native);
		const card = shown(only(exec.renderResult?.(thrown, collapsed, theme, {})));
		expect(card).toContain("Container rb-e1 is not running.");
		expect(card).toContain("failed");
	}
});

test("a thrown remote_env_init error keeps the generic card in Tern and shows the head and message in the terminal", () => {
	const init = tool("remote_env_init");
	const thrown = { content: [{ type: "text" as const, text: "no such host" }], details: {}, isError: true };
	const card = only(init.renderResult?.(thrown, collapsed, theme, {}));
	expect(kinds(card)).toEqual(["row", "text"]);
	expect(shown(card.children()[1]!)).toContain("no such host");
	setNativeRenderingForTest(true);
	expect(init.renderResult?.(thrown, collapsed, theme, {})).toBeUndefined();
});
