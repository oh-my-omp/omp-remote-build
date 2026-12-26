import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAgentIdentity, ExtensionContext, ExtensionUIContext, ToolInfo } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { startLoopbackHost } from "../tests/loopback-host.ts";
import { CONFIG_PATH } from "./config.ts";
import { containerNameFor, envIdFor } from "./environment.ts";
import remoteBuild from "./index.ts";
import { PREPARER_AGENT_NAME } from "./preparer.ts";
import { shQuote } from "./remote-files.ts";

const TURNS = 24;
const OWN_TOOLS = ["container_exec", "remote_env_init"];
const BUILTINS = ["read", "edit"];

const root = mkdtempSync(join(tmpdir(), "rb-hooks-"));

function git(cwd: string, ...args: string[]): void {
	const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "ignore", stderr: "pipe" });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
}

function repo(path: string): string {
	mkdirSync(path, { recursive: true });
	git(path, "init", "-q", "-b", "main");
	writeFileSync(join(path, "README.md"), "fixture\n");
	git(path, "add", ".");
	git(path, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init");
	return path;
}

function optIn(path: string): string {
	mkdirSync(join(path, ".omp"), { recursive: true });
	writeFileSync(join(path, CONFIG_PATH), JSON.stringify({ workdir: "/workspace", shell: "bash" }));
	return path;
}

const main = optIn(repo(join(root, "main")));
const worktree = join(root, "worktree");
git(main, "worktree", "add", "-q", "-b", "wt", worktree);
optIn(worktree);
const nested = optIn(repo(join(main, "nested")));
const plain = join(root, "plain");
mkdirSync(plain);
const deadGitfile = optIn(join(root, "dead-gitfile"));
writeFileSync(join(deadGitfile, ".git"), `gitdir: ${join(root, "vanished")}\n`);
const linked = join(root, "linked");
symlinkSync(main, linked, "dir");

const realGit = Bun.which("git");
if (realGit === null) throw new Error("git is not on PATH");
const shimBin = join(root, "shim-bin");
const gitLog = join(root, "git.log");
mkdirSync(shimBin);
writeFileSync(join(shimBin, "git"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shQuote(gitLog)}\nexec ${shQuote(realGit)} "$@"\n`, {
	mode: 0o755,
});

const RECONCILE_CHILD = `
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionApi, stubExtensionContext } from ${JSON.stringify(join(import.meta.dir, "..", "omomp-shared", "host-stub.ts"))};
import remoteBuild from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
const { cwds, turns } = JSON.parse(process.env.RB_SCENARIO);
const handlers = new Map();
const tools = [];
const info = (name, source) => ({ name, description: "", parameters: {}, sourceInfo: { path: name, source, scope: "user", origin: "top-level" } });
remoteBuild(stubExtensionApi({
	on: (event, handler) => handlers.set(event, handler),
	registerTool: (tool) => tools.push(tool.name),
	getActiveTools: () => ["read", "edit"],
	setActiveTools: async () => {},
	getAllTools: () => [...["read", "edit"].map((name) => info(name, "builtin")), ...tools.map((name) => info(name, "extension"))],
}));
const notices = [];
const ui = Object.assign(createNoOpUIContext(() => false), { notify: (message, level = "info") => notices.push(level + ": " + message) });
const agent = { kind: "main", id: "Main", name: "main", depth: 0 };
const contexts = cwds.map((cwd) => stubExtensionContext({ cwd, sessionManager: SessionManager.inMemory(cwd), agent, model: undefined, ui }));
for (let turn = 0; turn < turns; turn++) {
	for (const ctx of contexts) await handlers.get("before_agent_start")({ type: "before_agent_start", prompt: "x" }, ctx);
}
console.log(JSON.stringify(notices));`;

const FLUSH_CHILD = `
import { readFileSync, writeFileSync } from "node:fs";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { stubExtensionApi, stubExtensionContext } from ${JSON.stringify(join(import.meta.dir, "..", "omomp-shared", "host-stub.ts"))};
import remoteBuild from ${JSON.stringify(join(import.meta.dir, "index.ts"))};
const { cwd, agentDir, log, toolNames } = JSON.parse(process.env.RB_SCENARIO);
setAgentDir(agentDir);
const handlers = new Map();
remoteBuild(stubExtensionApi({
	on: (event, handler) => handlers.set(event, handler),
	registerTool: () => {},
	getActiveTools: () => ["read"],
	setActiveTools: async () => {},
	getAllTools: () => [],
}));
const sessionManager = SessionManager.inMemory(cwd);
sessionManager.appendSessionInit({ systemPrompt: [], task: "t", tools: [], isolated: true });
const agent = { kind: "sub", id: "0-Task", name: "task", depth: 1, parentId: "Main" };
const ctx = stubExtensionContext({ cwd, sessionManager, agent, model: undefined, ui: createNoOpUIContext(() => false) });
await handlers.get("session_start")({ type: "session_start" }, ctx);
const gate = await handlers.get("tool_call")({ type: "tool_call", toolName: "read", toolCallId: "t0", input: {} }, ctx);
if (gate !== undefined) throw new Error(gate.reason);
const flushed = [];
for (const toolName of toolNames) {
	writeFileSync(log, "");
	await handlers.get("tool_result")({ type: "tool_result", toolName, toolCallId: "t1", input: {}, content: [], isError: false }, ctx);
	if (readFileSync(log, "utf8") === "flush\\n") flushed.push(toolName);
}
console.log(JSON.stringify(flushed));`;

interface GitTrace {
	readonly git: string[];
	readonly notices: string[];
}

async function reconcileOverGitShim(cwds: readonly string[], turns: number, ceiling?: string): Promise<GitTrace> {
	rmSync(gitLog, { force: true });
	const child = Bun.spawn([process.execPath, "-e", RECONCILE_CHILD], {
		cwd: join(import.meta.dir, ".."),
		env: {
			...process.env,
			...(ceiling === undefined ? {} : { GIT_CEILING_DIRECTORIES: ceiling }),
			PATH: `${shimBin}:${process.env.PATH}`,
			RB_SCENARIO: JSON.stringify({ cwds, turns }),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`reconcile harness exited ${code}: ${stderr}`);
	const git = existsSync(gitLog)
		? readFileSync(gitLog, "utf8")
				.split("\n")
				.filter((line) => line !== "")
		: [];
	return { git, notices: JSON.parse(stdout.trim().split("\n").at(-1) ?? "[]") };
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface Plugin {
	readonly handlers: Map<string, Handler>;
	readonly writes: string[][];
	active: string[];
}

function loadPlugin(): Plugin {
	const plugin: Plugin = { handlers: new Map(), writes: [], active: [...BUILTINS] };
	const tools: string[] = [];
	remoteBuild(
		stubExtensionApi({
			on<F extends Handler>(event: string, handler: F) {
				plugin.handlers.set(event, handler);
			},
			registerTool: (tool) => {
				tools.push(tool.name);
			},
			getActiveTools: () => [...plugin.active],
			setActiveTools: async (names) => {
				plugin.writes.push([...names]);
				plugin.active = [...names];
			},
			getAllTools: () =>
				[...BUILTINS.map((name) => ({ name, source: "builtin" })), ...tools.map((name) => ({ name, source: "extension" }))].map(
					({ name, source }): ToolInfo => ({
						name,
						description: "",
						parameters: {},
						sourceInfo: { path: `<${source}:${name}>`, source, scope: "user", origin: "top-level" },
					}),
				),
		}),
	);
	return plugin;
}

interface Harness {
	readonly ctx: ExtensionContext;
	readonly notices: string[];
}

type Spawned = "main" | "plain subagent" | "isolated subagent";

function context(cwd: string, name = "main", spawned: Spawned = "main"): Harness {
	const notices: string[] = [];
	const agent: ExtensionAgentIdentity =
		spawned === "main" ? { kind: "main", id: "Main", name, depth: 0 } : { kind: "sub", id: "0-Task", name, depth: 1, parentId: "Main" };
	const sessionManager = SessionManager.inMemory(cwd);
	if (spawned !== "main")
		sessionManager.appendSessionInit({ systemPrompt: [], task: "t", tools: [], isolated: spawned === "isolated subagent" });
	const notify: ExtensionUIContext["notify"] = (message, level = "info") => {
		notices.push(`${level}: ${message}`);
	};
	const ui = Object.assign(
		createNoOpUIContext(() => false),
		{ notify },
	);
	return { ctx: stubExtensionContext({ cwd, sessionManager, agent, model: undefined, ui }), notices };
}

async function fire(plugin: Plugin, event: string, payload: unknown, harness: Harness): Promise<unknown> {
	const handler = plugin.handlers.get(event);
	if (handler === undefined) throw new Error(`no ${event} handler`);
	return handler(payload, harness.ctx);
}

const ownActive = (plugin: Plugin): string[] => plugin.active.filter((name) => !BUILTINS.includes(name));

function reminderOf(result: unknown): string {
	if (
		typeof result === "object" &&
		result !== null &&
		"message" in result &&
		typeof result.message === "object" &&
		result.message !== null &&
		"content" in result.message &&
		typeof result.message.content === "string"
	) {
		return result.message.content;
	}
	throw new Error(`before_agent_start returned no reminder: ${JSON.stringify(result)}`);
}

beforeEach(() => {
	InternalUrlRouter.resetForTests();
});

afterEach(() => {
	InternalUrlRouter.resetForTests();
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

test("per-turn tool reconciliation judges every directory from the filesystem without running git, and asks git once when git's own search rules apply", async () => {
	expect(await reconcileOverGitShim([main, worktree, plain, nested], TURNS)).toEqual({ git: [], notices: [] });
	expect(await reconcileOverGitShim([main], 1, root)).toEqual({ git: [`-C ${main} rev-parse --show-toplevel`], notices: [] });
});

test("a session in a remote-build checkout enables the container tools and the init or build tool its agent uses, elsewhere none", async () => {
	const verdicts: [string, string[]][] = [];
	for (const [label, cwd, agent] of [
		["main checkout", main, ["main", "main"]],
		["worktree", worktree, ["main", "main"]],
		["nested repository", nested, ["main", "main"]],
		["symlinked checkout", linked, ["main", "main"]],
		["plain subagent", worktree, ["task", "plain subagent"]],
		["isolated subagent", worktree, ["task", "isolated subagent"]],
		["preparer agent", worktree, [PREPARER_AGENT_NAME, "plain subagent"]],
		["plain directory", plain, ["main", "main"]],
		["dead gitfile", deadGitfile, ["main", "main"]],
	] as const) {
		const plugin = loadPlugin();
		const harness = context(cwd, ...agent);
		await fire(plugin, "session_switch", { type: "session_switch", reason: "new" }, harness);
		expect(harness.notices).toEqual([]);
		verdicts.push([label, ownActive(plugin)]);
		expect(InternalUrlRouter.instance().getHandler("term")).toBeUndefined();
	}
	expect(verdicts).toEqual([
		["main checkout", OWN_TOOLS],
		["worktree", OWN_TOOLS],
		["nested repository", OWN_TOOLS],
		["symlinked checkout", OWN_TOOLS],
		["plain subagent", ["remote_env_init"]],
		["isolated subagent", ["remote_env_init"]],
		["preparer agent", ["remote_env_build_image"]],
		["plain directory", []],
		["dead gitfile", []],
	]);
});

async function withoutHostConfig(body: (hostConfig: string) => Promise<void>): Promise<void> {
	const restoreDirs = __saveDirsForTests();
	const agentDir = mkdtempSync(join(tmpdir(), "rb-hooks-agent-"));
	setAgentDir(agentDir);
	try {
		await body(join(agentDir, "remote-build.json"));
	} finally {
		restoreDirs();
		rmSync(agentDir, { recursive: true, force: true });
	}
}

test("a tool that may have written to the worktree is followed by a sync flush, a tool that cannot is not", async () => {
	const run = realpathSync(mkdtempSync(join(tmpdir(), "rb-flush-")));
	const cwd = join(run, "worktree");
	const agentDir = join(run, "agent");
	const log = join(run, "mutagen.log");
	mkdirSync(agentDir);
	const env: Record<string, string> = Object.fromEntries(
		Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])),
	);
	const loopback = await startLoopbackHost(
		{ backend: "tui", cwd, homeDir: run, agentDir, providerBaseUrl: "", observeUrl: "", env },
		{ flushMs: 0, deployMs: 0, failRedeploy: false },
	);
	try {
		const hostFile = join(agentDir, "remote-build.json");
		const host = JSON.parse(readFileSync(hostFile, "utf8"));
		const mutagen = join(run, "mutagen");
		writeFileSync(mutagen, `#!/bin/sh\necho "$2" >> ${shQuote(log)}\nexec ${shQuote(host.bin.mutagen)} "$@"\n`, { mode: 0o755 });
		writeFileSync(hostFile, JSON.stringify({ ...host, bin: { ...host.bin, mutagen } }));

		const writing = ["write", "bash", "terminal_steps", "kill_session"];
		const toolNames = [...writing, "container_exec", "monitor", "set_on_exit", "list_sessions", "read"];
		const child = Bun.spawn([process.execPath, "-e", FLUSH_CHILD], {
			cwd: join(import.meta.dir, ".."),
			env: { ...env, ...loopback.env, RB_SCENARIO: JSON.stringify({ cwd, agentDir, log, toolNames }) },
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		if (code !== 0) throw new Error(`flush harness exited ${code}: ${stderr}`);
		expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "[]")).toEqual(writing);
	} finally {
		await loopback.cleanup?.();
		rmSync(run, { recursive: true, force: true });
	}
});

test("/worktree inside a project is refused with an error when the build host check fails", async () => {
	await withoutHostConfig(async (hostConfig) => {
		const plugin = loadPlugin();
		const harness = context(main);
		const refused = await fire(plugin, "input", { type: "input", text: "/worktree feature", source: "interactive" }, harness);
		expect(refused).toEqual({ handled: true });
		expect(harness.notices).toEqual([expect.stringMatching(/^error: /)]);
		expect(harness.notices[0]).toContain(hostConfig);
	});
});

test("an isolated subagent starts preparing its worktree at session start, a plain subagent and a main session do not", async () => {
	await withoutHostConfig(async (hostConfig) => {
		const outcomes: [Spawned, unknown][] = [];
		for (const [spawned, cwd] of [
			["isolated subagent", worktree],
			["plain subagent", main],
			["main", main],
		] as const) {
			const plugin = loadPlugin();
			const harness = context(cwd, "task", spawned);
			await fire(plugin, "session_start", { type: "session_start" }, harness);
			outcomes.push([
				spawned,
				await fire(plugin, "tool_call", { type: "tool_call", toolName: "read", toolCallId: "t1", input: {} }, harness),
			]);
			expect(harness.notices).toEqual([]);
		}
		expect(outcomes).toEqual([
			["isolated subagent", { block: true, reason: expect.stringContaining(hostConfig) }],
			["plain subagent", undefined],
			["main", undefined],
		]);
	});
});

test("leaving the project keeps the active set, announces the unavailable tools and refuses their calls until the session returns", async () => {
	const plugin = loadPlugin();
	await fire(plugin, "session_switch", { type: "session_switch", reason: "new" }, context(worktree));
	expect(plugin.writes).toEqual([[...BUILTINS, ...OWN_TOOLS]]);

	const outside = context(plain);
	const announced = await fire(plugin, "before_agent_start", { type: "before_agent_start", prompt: "x" }, outside);
	const reminder = reminderOf(announced);
	expect(reminder).toStartWith('<system-reminder source="omp-remote-build/tools">');
	expect(reminder).toContain(`unavailable: ${OWN_TOOLS.join(", ")}`);
	expect(reminder).toContain(plain);
	expect(announced).toMatchObject({ message: { customType: "omp-remote-build/tools", display: false } });
	expect(
		await fire(plugin, "tool_call", { type: "tool_call", toolName: "container_exec", toolCallId: "t1", input: {} }, outside),
	).toMatchObject({
		block: true,
		reason: expect.stringContaining(plain),
	});
	expect(await fire(plugin, "tool_call", { type: "tool_call", toolName: "read", toolCallId: "t2", input: {} }, outside)).toBeUndefined();

	const back = context(worktree);
	expect(await fire(plugin, "before_agent_start", { type: "before_agent_start", prompt: "x" }, back)).toBeUndefined();
	expect(
		await fire(plugin, "tool_call", { type: "tool_call", toolName: "container_exec", toolCallId: "t3", input: {} }, back),
	).toBeUndefined();
	expect(plugin.writes).toHaveLength(1);

	expect([outside, back].flatMap((harness) => harness.notices)).toEqual([]);
});

const prompted = (plugin: Plugin, harness: Harness): Promise<unknown> =>
	fire(plugin, "before_agent_start", { type: "before_agent_start", prompt: "x" }, harness);

test("a subagent in a worktree is told its container command and refused container_exec, every other agent is told nothing", async () => {
	await withoutHostConfig(async (hostConfig) => {
		writeFileSync(
			hostConfig,
			JSON.stringify({
				ssh: "me@build host",
				remoteRoot: "/srv/rb",
				komodo: { endpoint: "e", server: "s" },
				bin: { mutagen: "/usr/bin/true" },
			}),
		);
		for (const [cwd, name, spawned] of [
			[worktree, "main", "main"],
			[plain, "task", "plain subagent"],
			[main, "task", "plain subagent"],
			[worktree, PREPARER_AGENT_NAME, "plain subagent"],
		] as const) {
			const plugin = loadPlugin();
			const harness = context(cwd, name, spawned);
			await fire(plugin, "session_start", { type: "session_start" }, harness);
			expect(await prompted(plugin, harness)).toBeUndefined();
		}

		const plugin = loadPlugin();
		const harness = context(worktree, "task", "plain subagent");
		await fire(plugin, "session_start", { type: "session_start" }, harness);
		const container = containerNameFor(envIdFor(realpathSync(worktree)));
		const reminder = reminderOf(await prompted(plugin, harness));
		expect(reminder).toStartWith('<system-reminder source="omp-remote-build/tools">');
		expect(reminder).toContain(
			`\`\`\`\nssh -o BatchMode=yes 'me@build host' docker exec -i ${container} bash -s <<'CONTAINER_COMMANDS'\n<commands>\nCONTAINER_COMMANDS\n\`\`\``,
		);
		expect(
			await fire(plugin, "tool_call", { type: "tool_call", toolName: "container_exec", toolCallId: "t1", input: {} }, harness),
		).toEqual({
			block: true,
			reason: "These remote-build tools are not for this agent: container_exec. Calls to them are refused.",
		});
		expect(harness.notices).toEqual([]);
	});
});

test("a missing or invalid host config is named in a subagent's reminder and leaves its bash calls alone", async () => {
	await withoutHostConfig(async (hostConfig) => {
		for (const [text, detail] of [
			[undefined, hostConfig],
			[JSON.stringify({ ssh: "host" }), "komodo"],
		] as const) {
			if (text !== undefined) writeFileSync(hostConfig, text);
			const plugin = loadPlugin();
			const harness = context(worktree, "task", "plain subagent");
			await fire(plugin, "session_switch", { type: "session_switch", reason: "new" }, harness);
			const reminder = reminderOf(await prompted(plugin, harness));
			expect(reminder).toContain("Project commands cannot run in this worktree's remote-build container: ");
			expect(reminder).toContain(detail);
			const command = `ssh host docker exec -i ${containerNameFor(envIdFor(realpathSync(worktree)))} sh -s`;
			expect(
				await fire(plugin, "tool_call", { type: "tool_call", toolName: "bash", toolCallId: "t1", input: { command } }, harness),
			).toBeUndefined();
			expect(harness.notices).toEqual([]);
		}
	});
});
