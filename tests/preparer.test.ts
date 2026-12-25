import { afterAll, beforeAll, expect, test } from "bun:test";
import path from "node:path";
import * as codingAgent from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type PreparerReport, runPreparer } from "../src/preparer.ts";
import { type ContainerWorld, MAIN_AGENT, openWorld } from "./container-world.ts";
import { call, lastResult, offeredTools, runTold, scriptModel } from "./scripted-model.ts";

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

beforeAll(async () => {
	InternalUrlRouter.resetForTests();
	world = await openWorld();
});

afterAll(async () => {
	InternalUrlRouter.resetForTests();
	await world.dispose();
});

test("the preparer runs the command its task gives with bash, sees output, working directory and exit code, and has no container terminal", async () => {
	const env = await world.ensureEnv(world.cwd);
	resetSettingsForTest();
	const settings = await codingAgent.Settings.init({ inMemory: true, cwd: world.cwd, agentDir: path.join(world.root, "agent") });
	let offered: readonly string[] = [];
	let output = "";
	const scripted = await scriptModel(world.root, settings, (turn, context) => {
		if (turn === 1) {
			offered = offeredTools(context);
			return runTold(context, "pwd\necho prepared-$((40+2))\nexit 7", { timeout: 1200 });
		}
		output = lastResult(context, "bash");
		return call("yield", { data: REPORT });
	});
	const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 60_000 });
	const pi = stubExtensionApi({
		pi: {
			...codingAgent,
			runSubprocess: (options) => codingAgent.runSubprocess({ ...options, asyncJobManager: jobs, enableMCP: false }),
		},
	});
	const ctx = stubExtensionContext({ cwd: world.cwd, agent: MAIN_AGENT, model: scripted.model, modelRegistry: scripted.registry });
	try {
		expect(await runPreparer(pi, ctx, env, undefined)).toEqual(REPORT);
	} finally {
		scripted.unregister();
		resetSettingsForTest();
		await jobs.dispose({ timeoutMs: 1_000 });
	}
	expect(output).toContain(`${env.remotePath}\nprepared-42\n`);
	expect(output).toContain("[exit code 7]");
	expect(output).not.toContain("clamped");
	expect(offered).toEqual(expect.arrayContaining(["read", "grep", "glob", "web_search", "bash", "remote_env_build_image"]));
	for (const name of ["container_exec", "terminal_steps", "remote_env_init"]) expect(offered).not.toContain(name);
}, 60_000);
