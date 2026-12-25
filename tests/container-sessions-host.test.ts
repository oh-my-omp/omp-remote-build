import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Message, Context as ModelContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { type AsyncJob, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type ExecutorOptions, runSubagentFollowUpTurn, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { registerContainerTools } from "../src/container-tools.ts";
import {
	alive,
	type ContainerWorld,
	clientPids,
	field,
	gone,
	openWorld,
	TERMINAL_ID,
	TERMINAL_PLUGIN,
	waitFor,
} from "./container-world.ts";

const PROVIDER = "containerproof";
const API = "containerproof-mock";
const MODEL = "scripted";
const TERMINAL_TOOLS = ["terminal_steps", "monitor", "list_sessions", "kill_session"];
const OUTPUT_SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

const YIELD_DONE: MockResponse = { content: [{ type: "toolCall", name: "yield", arguments: { data: { ok: true } } }] };

function call(name: string, params: Readonly<Record<string, unknown>>): MockResponse {
	return { content: [{ type: "toolCall", name, arguments: params }] };
}

const OPEN = call("container_exec", { yield_time_ms: 250 });

const AGENT: AgentDefinition = {
	name: "scripted",
	description: "A scripted subagent",
	systemPrompt: "Execute the assigned steps and call yield when finished.",
	tools: ["bash", "write", "container_exec", ...TERMINAL_TOOLS],
	model: [`${PROVIDER}/${MODEL}`],
	source: "bundled",
};

type Script = (turn: number, context: ModelContext) => MockResponse | Promise<MockResponse>;

interface HostRun {
	readonly id: string;
	readonly jobs: AsyncJobManager;
	readonly result: Promise<SingleResult>;
	readonly turns: () => number;
	readonly abort: () => void;
}

interface RunOptions {
	readonly isolatedIn?: string;
	readonly keepAlive?: boolean;
}

let world: ContainerWorld;
const cleanups: (() => Promise<void>)[] = [];

function messageText(message: Message | undefined): string {
	if (message === undefined || message.role === "assistant") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

function lastResult(context: ModelContext, toolName: string): string {
	return messageText(context.messages.findLast((message) => message.role === "toolResult" && message.toolName === toolName));
}

function rowOf(jobs: AsyncJobManager, pid: number | undefined): AsyncJob | undefined {
	return jobs.getRunningJobs().find((job) => pid !== undefined && job.process?.pids().includes(pid));
}

async function start(script: Script, options: RunOptions = {}): Promise<HostRun> {
	const { cwd } = world;
	const id = `ContainerKid${crypto.randomUUID().slice(0, 8)}`;
	const dir = path.join(world.root, id);
	const artifactsDir = path.join(dir, "artifacts");
	await mkdir(artifactsDir, { recursive: true });
	const settings = Settings.isolated({});
	const models = new ModelRegistry(await AuthStorage.create(":memory:"), path.join(dir, "models.yml"), {
		ignoreLocalModelConfig: true,
		cacheDbPath: path.join(dir, "models.db"),
		settings,
	});
	let turns = 0;
	const mock = createMockModel({
		id: MODEL,
		provider: PROVIDER,
		handler: (context: ModelContext) => script(++turns, context),
	});
	const source = `container-sessions-${id}`;
	registerCustomApi(API, (model, context, streamOptions) => mock.stream(model, context, streamOptions), source);
	models.registerProvider(PROVIDER, {
		api: API,
		baseUrl: "mock://",
		apiKey: "test-key",
		models: [
			{
				id: MODEL,
				name: "Scripted Model",
				api: API,
				input: ["text"],
				supportsTools: true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		],
	});
	const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 60_000 });
	const aborting = new AbortController();
	const executorOptions: ExecutorOptions = {
		cwd,
		agent: AGENT,
		task: "follow the script",
		index: 0,
		id,
		parentAgentId: "Main",
		modelRegistry: models,
		settings,
		asyncJobManager: jobs,
		preloadedPreparedExtensions: [
			await importExtensionModule(TERMINAL_PLUGIN, cwd),
			{
				path: "container-tools",
				resolvedPath: "container-tools",
				error: null,
				factory: (pi) => {
					registerContainerTools(pi, world.ensureEnv);
					pi.on("session_start", () => pi.setActiveTools([...new Set([...pi.getActiveTools(), "container_exec"])]));
				},
			},
		],
		artifactsDir,
		outputSchema: OUTPUT_SCHEMA,
		signal: aborting.signal,
		enableIrc: false,
		enableLsp: false,
		enableMCP: false,
		noContextFiles: true,
		contextFiles: [],
		skills: [],
		promptTemplates: [],
		keepAlive: options.keepAlive ?? false,
		...(options.isolatedIn === undefined ? {} : { worktree: options.isolatedIn }),
	};
	const result = runSubprocess(executorOptions);
	cleanups.push(async () => {
		aborting.abort();
		if (options.keepAlive) await AgentLifecycleManager.global().release(id);
		await jobs.dispose({ timeoutMs: 1_000 });
		await Promise.race([result.catch(() => undefined), Bun.sleep(3_000)]);
		unregisterCustomApis(source);
		const ref = AgentRegistry.global().get(id);
		if (ref !== undefined) AgentRegistry.global().unregister(id, ref);
	});
	return { id, jobs, result, turns: () => turns, abort: () => aborting.abort() };
}

async function send(run: HostRun, body: string): Promise<void> {
	const session = AgentRegistry.global().get(run.id)?.session;
	if (!session) throw new Error(`${run.id} has no session`);
	expect(await session.deliverIrcMessage({ id: crypto.randomUUID(), from: "Main", to: run.id, body, ts: Date.now() })).toBe("woken");
}

beforeAll(async () => {
	InternalUrlRouter.resetForTests();
	world = await openWorld();
});

afterAll(async () => {
	InternalUrlRouter.resetForTests();
	await world.dispose();
});

afterEach(async () => {
	const left = clientPids();
	await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
	for (const pid of left) if (alive(pid)) process.kill(pid, "SIGKILL");
});

describe("a subagent run by omp's executor", () => {
	test("hands over its result with a container session open: the client is gone within 5 s and no job reaches the parent", async () => {
		let pids: number[] = [];
		let row: AsyncJob | undefined;
		const run = await start(
			(turn) => {
				if (turn === 1) return OPEN;
				pids = clientPids();
				row = rowOf(run.jobs, pids[0]);
				return YIELD_DONE;
			},
			{ keepAlive: true },
		);
		const result = await run.result;
		expect(result.exitCode).toBe(0);
		expect(pids).toHaveLength(1);
		for (const pid of pids) expect(await gone(pid)).toBe(true);
		expect(result.handedOffJobs ?? []).toEqual([]);
		expect(row).toMatchObject({ label: expect.stringContaining("Container rb-") });
		expect(run.jobs.getRunningJobs()).toEqual([]);
		expect(run.jobs.getAllJobs({ ownerId: run.id })).toEqual([]);
	}, 20_000);

	test("hands over from an isolated worktree without waiting for its container session", async () => {
		const isolatedIn = await world.addWorktree("isolated");
		let pids: number[] = [];
		let opened = "";
		let yieldedAt = 0;
		const run = await start(
			(turn, context) => {
				if (turn === 1) return OPEN;
				opened = lastResult(context, "container_exec");
				pids = clientPids();
				yieldedAt = Date.now();
				return YIELD_DONE;
			},
			{ isolatedIn, keepAlive: true },
		);
		const result = await run.result;
		expect(result.exitCode).toBe(0);
		expect(Date.now() - yieldedAt).toBeLessThan(5_000);
		expect(pids).toHaveLength(1);
		for (const pid of pids) expect(await gone(pid)).toBe(true);
		expect(result.handedOffJobs ?? []).toEqual([]);
		expect(run.jobs.getRunningJobs()).toEqual([]);
		expect(field(opened, "job_id")).toMatch(TERMINAL_ID);
		expect(opened).toContain("note: km always exits 0");
	}, 20_000);

	test("leaves no client when its run fails without a result", async () => {
		let pids: number[] = [];
		const run = await start((turn) => {
			if (turn === 1) return OPEN;
			pids = clientPids();
			return { content: [], stopReason: "error", errorMessage: "scripted model failure" };
		});
		const result = await run.result;
		expect(result.exitCode).not.toBe(0);
		expect(pids).toHaveLength(1);
		for (const pid of pids) expect(await gone(pid)).toBe(true);
	}, 25_000);

	test("leaves no client when its run is cancelled", async () => {
		const waiting = Promise.withResolvers<void>();
		const run = await start((turn) => {
			if (turn === 1) return OPEN;
			waiting.resolve();
			return { content: ["waiting"], delayMs: 60_000 };
		});
		await waiting.promise;
		const pids = clientPids();
		expect(pids).toHaveLength(1);
		run.abort();
		expect((await run.result).aborted).toBe(true);
		for (const pid of pids) expect(await gone(pid)).toBe(true);
	}, 20_000);

	test("starts no client when its run is cancelled while the container session is still being prepared", async () => {
		await world.ensureEnv(world.cwd);
		const held = world.holdPreparation();
		const run = await start((turn) => (turn === 1 ? OPEN : YIELD_DONE));
		await held.reached;
		run.abort();
		held.release();
		expect(await waitFor(() => clientPids().length > 0, 1_000)).toBe(false);
		expect((await run.result).aborted).toBe(true);
	}, 20_000);

	test("keeps its session across the reminder for a missing result, and input, waiting and ending work", async () => {
		let pids: number[] = [];
		const outputs: string[] = [];
		let reminded = false;
		let id: string | undefined;
		const run = await start((turn, context) => {
			switch (turn) {
				case 1:
					return OPEN;
				case 2:
					id = field(lastResult(context, "container_exec"), "job_id");
					pids = clientPids();
					return { content: ["stopped without a result"] };
				case 3:
					reminded = context.messages.some((message) => message.role === "developer" && /Reminder 1 of/.test(messageText(message)));
					outputs.push(String(pids.every(alive)));
					return call("terminal_steps", { job_id: id, steps: "line sleep 0.4; echo waited-$((40+2))\nidle 700ms" });
				case 4:
					outputs.push(lastResult(context, "terminal_steps"));
					return call("terminal_steps", { job_id: id, steps: "line exit\nexit" });
				default:
					outputs.push(lastResult(context, "terminal_steps"));
					return YIELD_DONE;
			}
		});
		expect((await run.result).exitCode).toBe(0);
		expect(reminded).toBe(true);
		expect(outputs[0]).toBe("true");
		expect(outputs[1]).toContain("waited-42");
		expect(outputs[2]).toStartWith("[exited]");
		expect(pids).toHaveLength(1);
		for (const pid of pids) expect(alive(pid)).toBe(false);
	}, 25_000);

	test("closes the session opened by a woken agent that answers with a message only", async () => {
		let pids: number[] = [];
		const run = await start(
			(turn) => {
				if (turn === 1) return YIELD_DONE;
				if (turn === 2) return OPEN;
				pids = clientPids();
				return { content: ["answered with a message"] };
			},
			{ keepAlive: true },
		);
		await run.result;
		await send(run, "open a session and answer");
		expect(await waitFor(() => run.turns() >= 3, 10_000)).toBe(true);
		expect(pids).toHaveLength(1);
		for (const pid of pids) expect(await gone(pid)).toBe(true);
		expect(await waitFor(() => AgentRegistry.global().get(run.id)?.status === "idle", 5_000)).toBe(true);
	}, 25_000);

	test("closes the session opened by the follow-up turn of a parked agent", async () => {
		const seen: number[][] = [];
		const run = await start(
			(turn) => {
				if (turn % 2 === 1) return OPEN;
				seen.push(clientPids());
				return YIELD_DONE;
			},
			{ keepAlive: true },
		);
		await run.result;
		expect(seen).toHaveLength(1);
		for (const pid of seen.flat()) expect(await gone(pid)).toBe(true);
		await AgentLifecycleManager.global().park(run.id);
		await runSubagentFollowUpTurn({ id: run.id, agent: AGENT, message: "open another session and yield", outputSchema: OUTPUT_SCHEMA });
		expect(seen).toHaveLength(2);
		expect(seen[1]).toHaveLength(1);
		for (const pid of seen.flat()) expect(await gone(pid)).toBe(true);
	}, 25_000);

	test("opens a session for a message that arrives after a hand-over while its own command keeps the run open", async () => {
		const seen: number[][] = [];
		const run = await start(
			(turn) => {
				if (turn === 2 || turn === 4) return OPEN;
				if (turn === 3 || turn === 5) seen.push(clientPids());
				return YIELD_DONE;
			},
			{ keepAlive: true },
		);
		await run.result;
		const ownCommand = Promise.withResolvers<string>();
		run.jobs.register("bash", "long command", () => ownCommand.promise, { ownerId: run.id });
		const ref = () => AgentRegistry.global().get(run.id);

		await send(run, "open a session and yield");
		expect(await waitFor(() => run.turns() === 3 && ref()?.session?.isStreaming === false, 10_000)).toBe(true);
		expect(ref()?.status).toBe("running");
		expect(seen[0]).toHaveLength(1);

		await send(run, "open another session and yield");
		expect(await waitFor(() => seen.length === 2, 10_000)).toBe(true);
		for (const pid of seen[0] ?? []) expect(await gone(pid)).toBe(true);
		expect(seen[1]).toHaveLength(1);
		expect(seen[1]).not.toEqual(seen[0]);
		ownCommand.resolve("done");
		for (const pid of seen[1] ?? []) expect(await gone(pid)).toBe(true);
		expect(await waitFor(() => ref()?.status === "idle", 10_000)).toBe(true);
	}, 40_000);

	test("is woken by a monitor on its container session, reads the output and ends the session with kill_session", async () => {
		let id: string | undefined;
		let pids: number[] = [];
		let noticed = "";
		let killed = "";
		const run = await start((turn, context) => {
			switch (turn) {
				case 1:
					return OPEN;
				case 2:
					id = field(lastResult(context, "container_exec"), "job_id");
					pids = clientPids();
					return call("monitor", { job_id: id, condition: "^woke-42$", max_returns: 1 });
				case 3:
					return call("terminal_steps", { job_id: id, steps: "line sleep 2; echo woke-$((40+2))" });
				case 4:
					return call("bash", { command: "sleep 3" });
				case 5:
					noticed = context.messages
						.filter((message) => message.role !== "toolResult")
						.map(messageText)
						.join("\n");
					return call("kill_session", { job_id: id });
				default:
					killed = lastResult(context, "kill_session");
					return YIELD_DONE;
			}
		});
		expect((await run.result).exitCode).toBe(0);
		expect(noticed).toContain("woke-42");
		expect(noticed).toContain(id ?? "no container session");
		expect(killed).toStartWith("[killed]");
		expect(pids).toHaveLength(1);
		for (const pid of pids) expect(alive(pid)).toBe(false);
	}, 30_000);

	test("lists a container session beside a local terminal, each operated under its own id", async () => {
		let container = "";
		let local = "";
		let listed = "";
		let written = "";
		const run = await start((turn, context) => {
			switch (turn) {
				case 1:
					return OPEN;
				case 2:
					container = field(lastResult(context, "container_exec"), "job_id") ?? "";
					return call("bash", { command: "sleep 600", pty: true, title: "local", yield_time_ms: 250 });
				case 3:
					local = field(lastResult(context, "bash"), "job_id") ?? "";
					return call("list_sessions", {});
				case 4:
					listed = lastResult(context, "list_sessions");
					return call("write", { path: `term://${container}`, content: "echo addressed-$((40+2))" });
				default:
					written = lastResult(context, "write");
					return YIELD_DONE;
			}
		});
		expect((await run.result).exitCode).toBe(0);
		expect(container).toMatch(TERMINAL_ID);
		expect(local).toMatch(TERMINAL_ID);
		expect(container).not.toBe(local);
		expect(listed).toContain("terminals (2 open)");
		expect(listed).toMatch(new RegExp(`${container} +"Container rb-`));
		expect(listed).toMatch(new RegExp(`${local} +"local"`));
		expect(written).toContain("addressed-42");
	}, 20_000);
});
