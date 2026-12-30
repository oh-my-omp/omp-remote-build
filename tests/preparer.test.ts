import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import * as codingAgent from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { type PreparerReport, preparerSession, runPreparer } from "../src/preparer.ts";
import type { PreparedEnv } from "../src/types.ts";
import { type ContainerWorld, MAIN_AGENT, openWorld } from "./container-world.ts";
import { call, conversationText, lastResult, offeredTools, runTold, type Script, scriptModel } from "./scripted-model.ts";

const REPORT: PreparerReport = {
	result: "partial",
	not_passed: [],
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

async function prepare(env: PreparedEnv, script: Script): Promise<PreparerReport> {
	resetSettingsForTest();
	const settings = await codingAgent.Settings.init({ inMemory: true, cwd: world.cwd, agentDir: path.join(world.root, "agent") });
	const scripted = await scriptModel(world.root, settings, script);
	const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 60_000 });
	const pi = stubExtensionApi({
		pi: {
			...codingAgent,
			runSubprocess: (options) => codingAgent.runSubprocess({ ...options, asyncJobManager: jobs, enableMCP: false }),
		},
	});
	const ctx = stubExtensionContext({
		cwd: world.cwd,
		sessionManager: SessionManager.inMemory(world.cwd),
		agent: MAIN_AGENT,
		model: scripted.model,
		modelRegistry: scripted.registry,
	});
	try {
		return await runPreparer(pi, ctx, env, { session: preparerSession(ctx, env), onActivity: () => {}, signal: undefined });
	} finally {
		scripted.unregister();
		resetSettingsForTest();
		await jobs.dispose({ timeoutMs: 1_000 });
	}
}

test("the preparer runs the told command with bash in a container of its own, which ends with it while its caller's stays, and has no container terminal", async () => {
	const env = await world.ensureEnv(world.cwd);
	let offered: readonly string[] = [];
	let output = "";
	let during: readonly string[] = [];
	const report = await prepare(env, async (turn, context) => {
		if (turn === 1) {
			offered = offeredTools(context);
			return runTold(context, "pwd\necho prepared-$((40+2))\nexit 7", { timeout: 1200 });
		}
		output = lastResult(context, "bash");
		during = await world.containers();
		return call("yield", { data: REPORT });
	});
	expect(during).toEqual([expect.stringMatching(new RegExp(`^rb-${env.id}-preparer-[0-9a-f]{8}$`)), env.container]);
	expect(await world.containers()).toEqual([env.container]);
	expect(await world.records()).toEqual([env.container]);
	expect(report).toEqual(REPORT);
	expect(output).toContain(`${env.remotePath}\nprepared-42\n`);
	expect(output).toContain("[exit code 7]");
	expect(output).not.toContain("clamped");
	expect(offered).toEqual(expect.arrayContaining(["read", "grep", "glob", "web_search", "bash", "remote_env_build_image"]));
	for (const name of ["container_exec", "terminal_steps", "remote_env_init"]) expect(offered).not.toContain(name);
}, 60_000);

test("the preparer stops while bash has its command in the background, gets output and exit code when it ends, and reports", async () => {
	const env = await world.ensureEnv(world.cwd);
	const release = path.join(world.root, "release-build");
	let backgrounded = "";
	let delivered = "";
	const report = await prepare(env, (turn, context) => {
		switch (turn) {
			case 1:
				return runTold(context, `until [ -e '${release}' ]; do sleep 0.05; done\necho built-$((40+2))\nexit 7`, { timeout: 5 });
			case 2:
				backgrounded = lastResult(context, "bash");
				writeFileSync(release, "");
				return { content: ["Waiting for the build."] };
			default:
				delivered = conversationText(context);
				return call("yield", { data: REPORT });
		}
	});
	expect(report).toEqual(REPORT);
	expect(backgrounded).toContain("background");
	expect(backgrounded).not.toContain("built-42");
	expect(delivered).toContain("built-42");
	expect(delivered).toContain("[exit code 7]");
}, 60_000);
