import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { type ContainerWorld, openWorld, TERMINAL_PLUGIN, waitFor } from "./container-world.ts";
import { call, lastResult, offeredTools, runTold, SCRIPTED_MODEL, type Script, scriptModel, toldCommands } from "./scripted-model.ts";

const PLUGIN = fileURLToPath(new URL("../src/index.ts", import.meta.url));
const OUTPUT_SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
const YIELD_DONE = call("yield", { data: { ok: true } });

const AGENT: AgentDefinition = {
	name: "scripted",
	description: "A scripted subagent",
	systemPrompt: "Execute the assigned steps and call yield when finished.",
	tools: ["bash", "write", "container_exec"],
	model: [SCRIPTED_MODEL],
	source: "bundled",
};

interface HostRun {
	readonly result: Promise<SingleResult>;
	readonly turns: () => number;
	cancel(): void;
}

let world: ContainerWorld;
const cleanups: (() => Promise<void>)[] = [];

async function start(cwd: string, workspace: "shared" | "isolated", script: Script): Promise<HostRun> {
	const id = `ContainerKid${crypto.randomUUID().slice(0, 8)}`;
	const dir = path.join(world.root, id);
	const artifactsDir = path.join(dir, "artifacts");
	await mkdir(artifactsDir, { recursive: true });
	const settings = Settings.isolated({});
	const scripted = await scriptModel(dir, settings, script);
	const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 60_000 });
	const aborting = new AbortController();
	const result = runSubprocess({
		cwd: world.cwd,
		...(workspace === "isolated" ? { worktree: cwd } : { cwd }),
		agent: AGENT,
		task: "follow the script",
		index: 0,
		id,
		parentAgentId: "Main",
		modelRegistry: scripted.registry,
		settings,
		asyncJobManager: jobs,
		preloadedPreparedExtensions: [await importExtensionModule(TERMINAL_PLUGIN, cwd), await importExtensionModule(PLUGIN, cwd)],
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
		keepAlive: false,
	});
	cleanups.push(async () => {
		aborting.abort();
		await jobs.dispose({ timeoutMs: 1_000 });
		await Promise.race([result.catch(() => undefined), Bun.sleep(3_000)]);
		scripted.unregister();
		const ref = AgentRegistry.global().get(id);
		if (ref !== undefined) AgentRegistry.global().unregister(id, ref);
	});
	return { result, turns: scripted.turns, cancel: () => aborting.abort() };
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
	await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
});

describe("a subagent run by omp's executor", () => {
	test("runs the told command with bash in the prepared container: output, working directory, exit code, literal text and its own edits", async () => {
		const env = await world.ensureEnv(world.cwd);
		const outputs: string[] = [];
		let offered: readonly string[] = [];
		let told: readonly string[] = [];
		const run = await start(world.cwd, "shared", (turn, context) => {
			switch (turn) {
				case 1:
					offered = offeredTools(context);
					return runTold(
						context,
						["pwd", `printf '%s\\n' "it's \\"quoted\\"" '$HOME'`, "sh -s <<'EOF'", "echo nested-$((40+2))", "EOF", "exit 7"].join("\n"),
					);
				case 2:
					outputs.push(lastResult(context, "bash"));
					return call("write", { path: path.join(world.cwd, "edited.txt"), content: "edited locally\n" });
				case 3:
					return runTold(context, "cat edited.txt");
				default:
					outputs.push(lastResult(context, "bash"));
					told = toldCommands(context);
					return YIELD_DONE;
			}
		});
		expect((await run.result).exitCode).toBe(0);
		expect(outputs[0]).toContain(`${env.remotePath}\nit's "quoted"\n$HOME\nnested-42\n`);
		expect(outputs[0]).toContain("[exit code 7]");
		expect(outputs[1]).toContain("edited locally");
		expect(told).toHaveLength(1);
		expect(offered).toEqual(expect.arrayContaining(["bash", "remote_env_init"]));
		expect(offered).not.toContain("container_exec");
	}, 20_000);

	test("loses its container and record when it hands in, and when it is cancelled during a container command", async () => {
		const { container } = await world.ensureEnv(world.cwd);
		let during: readonly string[] = [];
		const handedIn = await start(world.cwd, "shared", async (turn, context) => {
			if (turn === 1) return runTold(context, "true");
			during = await world.containers();
			return YIELD_DONE;
		});
		expect((await handedIn.result).exitCode).toBe(0);
		expect(during).toHaveLength(2);
		const onlyMine = async (): Promise<boolean> => `${await world.containers()} ${await world.records()}` === `${container} ${container}`;
		expect(await waitFor(onlyMine, 5_000)).toBe(true);

		const started = path.join((await world.ensureEnv(world.cwd)).remotePath, "started");
		const cancelled = await start(world.cwd, "shared", (_turn, context) => runTold(context, "touch started; exec sleep 300"));
		expect(await waitFor(() => existsSync(started), 10_000)).toBe(true);
		expect(await onlyMine()).toBe(false);
		cancelled.cancel();
		expect((await cancelled.result).exitCode).not.toBe(0);
		expect(await waitFor(onlyMine, 5_000)).toBe(true);
	}, 30_000);

	test("in an isolated worktree waits with bash until its environment is prepared", async () => {
		const worktree = await world.addWorktree("isolated");
		const held = world.holdPreparation();
		let output = "";
		const run = await start(worktree, "isolated", (turn, context) => {
			if (turn === 1) return runTold(context, "pwd\nexit 3");
			output = lastResult(context, "bash");
			return YIELD_DONE;
		});
		await held.reached;
		await Bun.sleep(300);
		expect(run.turns()).toBeLessThan(2);
		held.release();
		expect((await run.result).exitCode).toBe(0);
		expect(output).toContain((await world.ensureEnv(worktree)).remotePath);
		expect(output).toContain("[exit code 3]");
	}, 20_000);

	test("without an isolated worktree of its own, but in that of the agent that started it, runs the told command with bash", async () => {
		const workspace = await world.isolate("Outer");
		let output = "";
		const run = await start(workspace, "shared", (turn, context) => {
			if (turn === 1) return runTold(context, "pwd\necho nested-$((40+2))\nexit 5");
			output = lastResult(context, "bash");
			return YIELD_DONE;
		});
		expect((await run.result).exitCode).toBe(0);
		expect(output).toContain(`${(await world.ensureEnv(workspace)).remotePath}\nnested-42\n`);
		expect(output).toContain("[exit code 5]");
	}, 20_000);

	test("learns from the refusal that the image is missing, prepares it with remote_env_init and repeats the command", async () => {
		const worktree = await world.addWorktree("unprepared");
		await writeFile(path.join(worktree, ".omp", "remote-build.json"), JSON.stringify({ shell: "sh", dockerfile: "Dockerfile" }));
		await writeFile(path.join(worktree, "Dockerfile"), "FROM scratch\n");
		const outputs: string[] = [];
		let report = "";
		let told: readonly string[] = [];
		const run = await start(worktree, "shared", (turn, context) => {
			switch (turn) {
				case 1:
					return runTold(context, "pwd");
				case 2:
					outputs.push(lastResult(context, "bash"));
					return call("remote_env_init", {});
				case 3:
					report = lastResult(context, "remote_env_init");
					return runTold(context, "pwd");
				default:
					outputs.push(lastResult(context, "bash"));
					told = toldCommands(context);
					return YIELD_DONE;
			}
		});
		expect((await run.result).exitCode).toBe(0);
		const env = await world.ensureEnv(worktree);
		expect(outputs[0]).toContain("is not on the build host yet; remote_env_init builds it");
		expect(report).toContain("status: ready");
		expect(report).not.toContain("container_exec");
		expect(outputs[1]).toContain(env.remotePath);
		expect(told).toHaveLength(1);
	}, 20_000);

	test("sees edits made while another agent already synced the worktree", async () => {
		const worktree = await world.addWorktree("adopted");
		let output = "";
		const run = await start(worktree, "shared", async (turn, context) => {
			switch (turn) {
				case 1:
					await world.ensureEnv(worktree);
					return call("write", { path: path.join(worktree, "late.txt"), content: "edited after the preparation\n" });
				case 2:
					return runTold(context, "cat late.txt");
				default:
					output = lastResult(context, "bash");
					return YIELD_DONE;
			}
		});
		expect((await run.result).exitCode).toBe(0);
		expect(output).toContain("edited after the preparation");
	}, 20_000);
});
