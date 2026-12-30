import { spyOn } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, Extension, ExtensionAgentIdentity, ExtensionContext, ExtensionEvent } from "@oh-my-pi/pi-coding-agent";
import { BUILTIN_TOOLS, Settings, type ToolSession } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import {
	bindPreparedExtensions,
	ExtensionRuntime,
	importExtensionModule,
	loadExtensionFromFactory,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import type { ExtensionRuntime as RuntimeActions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cleanupIsolation, ensureIsolation, type IsolationHandle } from "@oh-my-pi/pi-coding-agent/task/worktree";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { __saveDirsForTests, setAgentDir, setWorktreesDir } from "@oh-my-pi/pi-utils/dirs";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { createAgentEnvironments } from "../src/agent-environments.ts";
import { loadConfig } from "../src/config.ts";
import { registerContainerTools } from "../src/container-tools.ts";
import { BASE_IMAGE } from "../src/project.ts";
import type { AgentName, PreparedEnv, Project } from "../src/types.ts";
import { LOOPBACK_IMAGE, LOOPBACK_PROMPT, startLoopbackHost } from "./loopback-host.ts";

export const TERMINAL_ID = /^[0-9a-f]{16}$/;

export const TERMINAL_PLUGIN = fileURLToPath(import.meta.resolve("omp-actual-terminal/src/index.ts"));

export interface HeldPreparation {
	readonly reached: Promise<void>;
	release(): void;
}

interface Gate {
	readonly reached: () => void;
	readonly open: Promise<void>;
}

export interface ContainerWorld {
	readonly root: string;
	readonly cwd: string;
	readonly ensureEnv: (cwd: string) => Promise<PreparedEnv>;
	addWorktree(name: string): Promise<string>;
	isolate(agent: string): Promise<string>;
	holdPreparation(): HeldPreparation;
	holdCreation(): HeldPreparation;
	redeploy(): Promise<void>;
	containers(): Promise<string[]>;
	records(): Promise<string[]>;
	syncs(): Promise<string[]>;
	created(): Promise<string[]>;
	syncCreations(): Promise<number>;
	dropNextDeploy(fate: "lost" | "late"): void;
	refuseSsh(times: number): Promise<() => Promise<number>>;
	holdSyncCreation(): Promise<{ readonly creator: Promise<number>; release(): Promise<void> }>;
	readonly images: Set<string>;
	dispose(): Promise<void>;
}

function pathWithoutTern(searched: string): string {
	return searched
		.split(path.delimiter)
		.filter((dir) => dir !== "" && !existsSync(path.join(dir, "tern")))
		.join(path.delimiter);
}

function hostEnv(): Record<string, string> {
	const env = Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]])));
	return { ...env, PATH: pathWithoutTern(env.PATH ?? "") };
}

function spawnWithCurrentEnv(): () => void {
	const { spawn } = Bun;
	const spy = spyOn(Bun, "spawn").mockImplementation(((command: string[] | { cmd: string[] }, options: object = {}) =>
		Array.isArray(command)
			? spawn(command, { env: process.env, ...options })
			: spawn({ env: process.env, ...command })) as typeof Bun.spawn);
	return () => spy.mockRestore();
}

async function useUncachedShell(root: string, searched: string | undefined): Promise<() => void> {
	const bash = Bun.which("bash");
	if (bash === null) throw new Error("bash is not on PATH");
	const own = path.join(root, "bash");
	await symlink(bash, own);
	const previous = { PATH: process.env.PATH, SHELL: process.env.SHELL };
	const apply = (env: Readonly<Record<string, string | undefined>>): void => {
		for (const [name, value] of Object.entries(env)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		__resetShellConfigCacheForTests();
	};
	apply({ PATH: searched, SHELL: own });
	return () => apply(previous);
}

export async function openWorld(): Promise<ContainerWorld> {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), "rb-container-")));
	const cwd = path.join(root, "worktree");
	const agentDir = path.join(root, "agent");
	await mkdir(agentDir);
	const images = new Set([BASE_IMAGE]);
	let gate: Gate | undefined;
	let created: Gate | undefined;
	let dropping: "lost" | "late" | undefined;
	const loopback = await startLoopbackHost(
		{ backend: "tui", cwd, homeDir: root, agentDir, providerBaseUrl: "", observeUrl: "", env: hostEnv() },
		{
			flushMs: 0,
			deployMs: 0,
			failDeploy: false,
			images,
			dropDeploy: () => {
				const drop = dropping;
				dropping = undefined;
				return drop;
			},
			creating: async () => {
				created?.reached();
				await created?.open;
			},
			containerState: async () => {
				gate?.reached();
				await gate?.open;
			},
		},
	);
	const creations = path.join(root, "loopback-mutagen/creations");
	await Promise.all([creations, path.join(root, "loopback-created")].map((file) => writeFile(file, "")));
	const restoreDirs = __saveDirsForTests();
	setAgentDir(agentDir);
	setWorktreesDir(path.join(root, "isolated"));
	const isolations: IsolationHandle[] = [];
	const restoreShell = await useUncachedShell(root, loopback.env?.PATH);
	const restoreSpawn = spawnWithCurrentEnv();
	const own = createAgentEnvironments({ name: "world-0" as AgentName, image: "project", ownWorktree: undefined });
	const projectOf = async (worktree: string): Promise<Project> => {
		const config = await loadConfig(worktree);
		if (config === undefined) throw new Error(`${worktree} is not a remote-build project`);
		return { root: worktree, config };
	};
	const ensureEnv = async (worktree: string): Promise<PreparedEnv> => own.verified(await projectOf(worktree), own.life());
	const lines = async (file: string): Promise<string[]> => (await readFile(path.join(root, file), "utf8")).split("\n").filter(Boolean);
	const names = async (directory: string): Promise<string[]> => (await readdir(path.join(root, directory))).sort();
	return {
		root,
		cwd,
		ensureEnv,
		addWorktree: async (name) => {
			const added = path.join(root, name);
			const child = Bun.spawn(["git", "-C", path.join(root, "project"), "worktree", "add", "--quiet", "-b", name, added], {
				stderr: "pipe",
			});
			if ((await child.exited) !== 0) throw new Error(await new Response(child.stderr).text());
			return added;
		},
		isolate: async (agent) => {
			const isolation = await ensureIsolation(cwd, agent);
			isolations.push(isolation);
			return realpath(isolation.mergedDir);
		},
		holdPreparation: () => {
			const reached = Promise.withResolvers<void>();
			const open = Promise.withResolvers<void>();
			gate = { reached: reached.resolve, open: open.promise };
			return {
				reached: reached.promise,
				release: () => {
					gate = undefined;
					open.resolve();
				},
			};
		},
		redeploy: async () => {
			const env = await ensureEnv(cwd);
			await own.replace(env, LOOPBACK_IMAGE, own.life());
		},
		containers: () => names("loopback-containers"),
		records: () => names("loopback-deployments"),
		syncs: async () => (await names("loopback-mutagen")).filter((name) => name.endsWith(".from")),
		created: () => lines("loopback-created"),
		syncCreations: async () => (await lines("loopback-mutagen/creations")).length,
		dropNextDeploy: (fate) => {
			dropping = fate;
		},
		refuseSsh: async (times) => {
			const refusals = path.join(root, "loopback-refusals");
			await Promise.all(Array.from({ length: times }, (_, index) => writeFile(path.join(refusals, String(index)), "")));
			return async () => (await readdir(refusals)).length;
		},
		holdSyncCreation: async () => {
			const held = path.join(root, "loopback-mutagen/held");
			const pids = async (): Promise<number[]> => (await readFile(creations, "utf8")).split("\n").filter(Boolean).map(Number);
			const before = (await pids()).length;
			await writeFile(held, "");
			return {
				creator: (async () => {
					await waitFor(async () => (await pids()).length > before, 10_000);
					const pid = (await pids())[before];
					if (pid === undefined) throw new Error("no sync session was being created");
					return pid;
				})(),
				release: () => rm(held),
			};
		},
		images,
		holdCreation: () => {
			const reached = Promise.withResolvers<void>();
			const open = Promise.withResolvers<void>();
			created = { reached: reached.resolve, open: open.promise };
			return {
				reached: reached.promise,
				release: () => {
					created = undefined;
					open.resolve();
				},
			};
		},
		dispose: async () => {
			await own.end();
			await Promise.all(isolations.map(cleanupIsolation));
			setWorktreesDir(undefined);
			restoreDirs();
			restoreSpawn();
			restoreShell();
			await loopback.cleanup?.();
			await rm(root, { recursive: true, force: true });
		},
	};
}

export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

export async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await condition()) return true;
		await Bun.sleep(20);
	}
	return condition();
}

export const gone = (pid: number): Promise<boolean> => waitFor(() => !alive(pid), 5_000);

export function clientPids(): number[] {
	const listed = Bun.spawnSync(["ps", "-axo", "pid=,ppid=,command="]).stdout.toString();
	return listed.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(\d+)\s+.*(?:loopback-bin\/ssh -tt|loopback-tty\.ts ssh) /.exec(line);
		return match !== null && Number(match[2]) === process.pid ? [Number(match[1])] : [];
	});
}

export function textOf(result: AgentToolResult<unknown>): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

function field(text: string, name: string): string | undefined {
	return new RegExp(`(?:^|\\s)${name}: (\\S+)`, "m").exec(text)?.[1];
}

export function idOf(result: AgentToolResult<unknown>): string {
	const id = field(textOf(result), "job_id");
	if (id === undefined) throw new Error(`the result has no job_id:\n${textOf(result)}`);
	return id;
}

export const MAIN_AGENT: ExtensionAgentIdentity = { kind: "main", id: "Main", name: "main", depth: 0 };

export function subagent(id: string): ExtensionAgentIdentity {
	return { kind: "sub", id, name: "task", depth: 1, parentId: MAIN_AGENT.id };
}

export interface OpenedSession {
	readonly result: AgentToolResult<unknown>;
	readonly pid: number;
}

export interface PluginInstance {
	readonly jobs: AsyncJobManager;
	readonly sessionManager: SessionManager;
	readonly messages: string[];
	emit(event: ExtensionEvent): Promise<void>;
	call(name: string, params: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<AgentToolResult<unknown>>;
	exec(params?: Readonly<Record<string, unknown>>, signal?: AbortSignal): Promise<AgentToolResult<unknown>>;
	open(params?: Readonly<Record<string, unknown>>): Promise<OpenedSession>;
	steps(id: string, steps: string): Promise<AgentToolResult<unknown>>;
	readUrl(url: string): Promise<string>;
	writeUrl(url: string, content: string): Promise<AgentToolResult<unknown>>;
	close(): Promise<void>;
}

export interface PluginOptions {
	readonly cwd?: string;
	readonly agent?: ExtensionAgentIdentity;
	readonly jobs?: AsyncJobManager;
	readonly sessionManager?: SessionManager;
	readonly terminals?: "loaded" | "missing";
	readonly ensureEnv?: (cwd: string) => Promise<PreparedEnv>;
}

export async function startPlugin(world: ContainerWorld, options: PluginOptions = {}): Promise<PluginInstance> {
	const cwd = options.cwd ?? world.cwd;
	const agent = options.agent ?? MAIN_AGENT;
	const jobs = options.jobs ?? new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 60_000 });
	const sessionManager = options.sessionManager ?? SessionManager.inMemory(cwd);
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id: agent.id,
		displayName: agent.name,
		kind: agent.kind,
		parentId: agent.parentId,
		// SAFETY: omp-actual-terminal and the registry read only these members of a session that is never messaged.
		session: {
			sessionManager,
			asyncJobManager: jobs,
			runStartedAt: Date.now(),
			settings: Settings.isolated({}),
			skills: [],
			getImageAttachments: () => [],
			getToolByName: () => undefined,
		} as unknown as AgentSessionHandle,
		status: "running",
	});
	const runtime: RuntimeActions = new ExtensionRuntime();
	let active = ["read"];
	runtime.getActiveTools = () => active;
	runtime.setActiveTools = async (names) => {
		active = [...names];
	};
	runtime.getAllTools = () => [];
	const messages: string[] = [];
	runtime.sendMessage = (message) => {
		messages.push(JSON.stringify(message));
	};
	const events = new EventBus();
	const extensions: Extension[] = [];
	if (options.terminals !== "missing") {
		const loaded = await bindPreparedExtensions([await importExtensionModule(TERMINAL_PLUGIN, cwd)], cwd, events, runtime);
		for (const { error } of loaded.errors) throw new Error(error);
		extensions.push(...loaded.extensions);
	}
	extensions.push(
		await loadExtensionFromFactory(
			(pi) => registerContainerTools(pi, (ctx) => (options.ensureEnv ?? world.ensureEnv)(ctx.cwd)),
			cwd,
			events,
			runtime,
			"container-tools",
		),
	);
	const context: ExtensionContext = stubExtensionContext({
		ui: createNoOpUIContext(() => false),
		hasUI: false,
		cwd,
		sessionManager,
		agent,
		model: undefined,
	});
	const toolSession: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => null,
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
		getAgentId: () => agent.id,
		settings: Settings.isolated({}),
	};
	let calls = 0;
	const emit = async (event: ExtensionEvent): Promise<void> => {
		for (const extension of extensions) {
			for (const handler of extension.handlers.get(event.type) ?? []) await handler(event, context);
		}
	};
	const call: PluginInstance["call"] = async (name, params, signal) => {
		const tool = extensions.map((extension) => extension.tools.get(name)).find((candidate) => candidate !== undefined);
		if (tool === undefined) throw new Error(`no plugin registered ${name}`);
		return tool.definition.execute(`call-${++calls}`, params, signal, undefined, context);
	};
	const exec: PluginInstance["exec"] = (params = {}, signal) => call("container_exec", { yield_time_ms: 250, ...params }, signal);
	const readUrl: PluginInstance["readUrl"] = async (url) => {
		const read = await BUILTIN_TOOLS.read(toolSession);
		if (read === null) throw new Error("omp has no read tool");
		return textOf(await read.execute(`read-${++calls}`, { path: url }));
	};
	await emit({ type: "session_start" });
	return {
		jobs,
		sessionManager,
		messages,
		emit,
		call,
		exec,
		open: async (params) => {
			const before = new Set(clientPids());
			const result = await exec(params);
			const [pid, ...others] = clientPids().filter((candidate) => !before.has(candidate));
			if (pid === undefined || others.length > 0)
				throw new Error(`container_exec started ${others.length + (pid === undefined ? 0 : 1)} clients`);
			const url = `term://${idOf(result)}`;
			if (!(await waitFor(async () => (await readUrl(url)).includes(LOOPBACK_PROMPT.trim()), 10_000)))
				throw new Error(`no container shell answered:\n${await readUrl(url)}`);
			return { result, pid };
		},
		steps: (id, steps) => call("terminal_steps", { job_id: id, steps }),
		readUrl,
		writeUrl: async (url, content) => {
			const write = await BUILTIN_TOOLS.write(toolSession);
			if (write === null) throw new Error("omp has no write tool");
			return write.execute(`write-${++calls}`, { path: url, content });
		},
		close: async () => {
			await emit({ type: "session_shutdown" });
			await jobs.dispose({ timeoutMs: 1_000 });
			registry.unregister(agent.id, ref);
		},
	};
}
