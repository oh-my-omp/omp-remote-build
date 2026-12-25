import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import path from "node:path";
import type { Message, Context as ModelContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import * as codingAgent from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type PreparerReport, runPreparer } from "../src/preparer.ts";
import { alive, type ContainerWorld, clientPids, field, gone, MAIN_AGENT, openWorld } from "./container-world.ts";

const PROVIDER = "preparerproof";
const API = "preparerproof-mock";
const MODEL = "scripted";
const TERMINAL_TOOLS = ["terminal_steps", "monitor", "set_on_exit", "list_sessions", "kill_session"];

const REPORT: PreparerReport = {
	result: "partial",
	toolchain: "sh",
	packages: "none",
	bootstrap: "none",
	verified: ["`echo` -> exit 0 (prepared-42)"],
	how_to: "build: n/a; test: n/a; run: n/a",
	caveats: "none",
};

let world: ContainerWorld;

function messageText(message: Message | undefined): string {
	if (message === undefined || message.role === "assistant") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

function lastResult(context: ModelContext, toolName: string): string {
	return messageText(context.messages.findLast((message) => message.role === "toolResult" && message.toolName === toolName));
}

function call(name: string, params: Readonly<Record<string, unknown>>): MockResponse {
	return { content: [{ type: "toolCall", name, arguments: params }] };
}

beforeAll(async () => {
	InternalUrlRouter.resetForTests();
	world = await openWorld();
});

afterEach(() => {
	for (const pid of clientPids()) if (alive(pid)) process.kill(pid, "SIGKILL");
	unregisterCustomApis(API);
	InternalUrlRouter.resetForTests();
});

afterAll(async () => {
	await world.dispose();
});

test("the preparer subagent works in a container session with omp-actual-terminal's tools, has no local bash and leaves no km client", async () => {
	const env = await world.ensureEnv(world.cwd);
	resetSettingsForTest();
	const settings = await codingAgent.Settings.init({ inMemory: true, cwd: world.cwd, agentDir: path.join(world.root, "agent") });
	const modelRegistry = new ModelRegistry(await AuthStorage.create(":memory:"), path.join(world.root, "models.yml"), {
		ignoreLocalModelConfig: true,
		cacheDbPath: path.join(world.root, "models.db"),
		settings,
	});
	let offered: readonly string[] = [];
	let pids: number[] = [];
	let output = "";
	let turn = 0;
	const mock = createMockModel({
		id: MODEL,
		provider: PROVIDER,
		handler: (context: ModelContext) => {
			turn += 1;
			switch (turn) {
				case 1:
					offered = (context.tools ?? []).map((tool) => tool.name);
					return call("container_exec", { yield_time_ms: 250 });
				case 2:
					pids = clientPids();
					return call("terminal_steps", {
						job_id: field(lastResult(context, "container_exec"), "job_id"),
						steps: "line echo prepared-$((40+2))",
					});
				default:
					output = lastResult(context, "terminal_steps");
					return call("yield", { data: REPORT });
			}
		},
	});
	registerCustomApi(API, (model, context, options) => mock.stream(model, context, options), API);
	modelRegistry.registerProvider(PROVIDER, {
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
	const { spawn } = Bun;
	const onStandInPath = spyOn(Bun, "spawn").mockImplementation(((command: string[], options: object) =>
		spawn(command, { env: process.env, ...options })) as typeof Bun.spawn);
	const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 60_000 });
	const pi = stubExtensionApi({
		pi: {
			...codingAgent,
			runSubprocess: (options) => codingAgent.runSubprocess({ ...options, asyncJobManager: jobs, enableMCP: false }),
		},
	});
	const ctx = stubExtensionContext({
		cwd: world.cwd,
		agent: MAIN_AGENT,
		model: modelRegistry.find(PROVIDER, MODEL),
		modelRegistry,
	});
	try {
		expect(await runPreparer(pi, ctx, env, undefined)).toEqual(REPORT);
	} finally {
		onStandInPath.mockRestore();
		resetSettingsForTest();
		await jobs.dispose({ timeoutMs: 1_000 });
	}
	expect(offered).toEqual(expect.arrayContaining(["container_exec", "remote_env_build_image", ...TERMINAL_TOOLS]));
	expect(offered).not.toContain("bash");
	expect(offered).not.toContain("remote_env_init");
	expect(output).toContain("prepared-42");
	expect(pids).toHaveLength(1);
	for (const pid of pids) expect(await gone(pid)).toBe(true);
}, 60_000);
