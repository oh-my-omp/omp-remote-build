import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { cp, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentToolResult, ExtensionAgentIdentity, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import * as codingAgent from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import remoteBuild from "../src/index.ts";
import type { PreparerReport } from "../src/preparer.ts";
import { BASE_IMAGE, sha256 } from "../src/project.ts";
import { parseReportDetails } from "../src/report.ts";
import { type ContainerWorld, MAIN_AGENT, openWorld, subagent, textOf, waitFor } from "./container-world.ts";
import { call, lastResult, runTold, type Script, scriptModel } from "./scripted-model.ts";

const DOCKERFILE = `FROM ${BASE_IMAGE}\nRUN pacman -Syu --noconfirm\n`;
const CONFIG = ".omp/remote-build.json";
const PUBLISHED = [".omp/remote-build.Dockerfile", ".omp/remote-build.preparer.md"];
const UNPREPARED = JSON.stringify({ shell: "sh" });

const SUCCESS: PreparerReport = {
	result: "success",
	not_passed: [],
	toolchain: "node 24",
	packages: "official: nodejs; aur -bin: none; compiled from source: none",
	bootstrap: "echo booted",
	verified: ["`pnpm build` -> exit 0 (built)"],
	how_to: "build: pnpm build; test: pnpm test; run: n/a",
	caveats: "none",
};
const PARTIAL: PreparerReport = {
	...SUCCESS,
	result: "partial",
	not_passed: [{ command: "pnpm test:design", exit_code: 1, reason: "../design is not in this worktree" }],
};
const FAILED: PreparerReport = { ...PARTIAL, result: "failed" };
const NOT_PASSED = "not_passed:\n- `pnpm test:design` -> exit 1 (../design is not in this worktree)";

const build = (bootstrap = "echo booted") => call("remote_env_build_image", { dockerfile: DOCKERFILE, bootstrap });
const report = (data: PreparerReport) => call("yield", { data });

const theme = createNoOpUIContext(() => false).theme;

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

interface InitAgent {
	readonly updates: AgentToolResult<unknown>[];
	readonly turns: () => number;
	init(): Promise<AgentToolResult<unknown>>;
	card(result: AgentToolResult<unknown>): string;
}

let world: ContainerWorld;
let worktrees = 0;
const cleanups: (() => Promise<void>)[] = [];
const previousLang = process.env.OMOMP_LANG;

beforeAll(async () => {
	process.env.OMOMP_LANG = "en";
	InternalUrlRouter.resetForTests();
	world = await openWorld();
});

afterEach(async () => {
	process.env.OMOMP_LANG = "en";
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	expect(await world.containers()).toEqual([]);
});

afterAll(async () => {
	if (previousLang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = previousLang;
	InternalUrlRouter.resetForTests();
	await world.dispose();
});

async function unpreparedWorktree(): Promise<string> {
	const worktree = await world.addWorktree(`prepare-${++worktrees}`);
	await writeFile(path.join(worktree, CONFIG), UNPREPARED);
	return worktree;
}

function savedSession(worktree: string): SessionManager {
	return SessionManager.create(worktree, path.join(world.root, "sessions"));
}

async function startAgent(
	cwd: string,
	script: Script,
	sessionManager = savedSession(cwd),
	identity: ExtensionAgentIdentity = MAIN_AGENT,
): Promise<InitAgent> {
	resetSettingsForTest();
	const settings = await codingAgent.Settings.init({
		inMemory: true,
		cwd,
		agentDir: path.join(world.root, "agent"),
		overrides: { "tools.intentTracing": true },
	});
	const scripted = await scriptModel(world.root, settings, script);
	const jobs = new AsyncJobManager({ maxRunningJobs: 100, retentionMs: 60_000 });
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, ToolDefinition>();
	remoteBuild(
		stubExtensionApi({
			on<F extends Handler>(event: string, handler: F) {
				handlers.set(event, handler);
			},
			registerTool: (tool) => {
				tools.set(tool.name, tool as unknown as ToolDefinition);
			},
			getActiveTools: () => [],
			setActiveTools: async () => {},
			getAllTools: () => [],
			pi: {
				...codingAgent,
				runSubprocess: (options) => codingAgent.runSubprocess({ ...options, asyncJobManager: jobs, enableMCP: false }),
			},
		}),
	);
	const registry = AgentRegistry.global();
	const ref = registry.register({
		id: identity.id,
		displayName: identity.name,
		kind: identity.kind,
		parentId: identity.parentId,
		// SAFETY: history:// reads only the session manager of an agent that is never messaged.
		session: { sessionManager } as unknown as AgentSessionHandle,
		sessionFile: sessionManager.getSessionFile(),
		status: "running",
	});
	const ctx = stubExtensionContext({
		cwd,
		sessionManager,
		agent: identity,
		model: scripted.model,
		modelRegistry: scripted.registry,
		ui: createNoOpUIContext(() => false),
	});
	cleanups.push(async () => {
		await handlers.get("session_shutdown")?.({ type: "session_shutdown" }, ctx);
		registry.unregister(identity.id, ref);
		scripted.unregister();
		resetSettingsForTest();
		await jobs.dispose({ timeoutMs: 1_000 });
	});
	const tool = tools.get("remote_env_init");
	if (tool === undefined) throw new Error("remote_env_init is not registered");
	const updates: AgentToolResult<unknown>[] = [];
	return {
		updates,
		turns: scripted.turns,
		init: () => tool.execute("call-1", {}, undefined, (update) => updates.push(update), ctx),
		card: (result) => {
			const nodes = (value: unknown): UiNode[] => resolveChildren(value)().flatMap((node) => [node, ...nodes(node.children())]);
			const drawn = tool.renderResult?.(result as AgentToolResult, { expanded: false, isPartial: true }, theme, {});
			return nodes(drawn)
				.map((node) => JSON.stringify(node.props()))
				.join("\n");
		},
	};
}

const steps =
	(...replies: readonly MockResponse[]): Script =>
	(turn) =>
		replies[turn - 1] ?? { content: ["Nothing left to do."] };

const lineOf = (text: string, key: string): string | undefined => new RegExp(`^${key}: (.*)$`, "m").exec(text)?.[1];

async function expectUnpublished(worktree: string): Promise<void> {
	expect(await readFile(path.join(worktree, CONFIG), "utf8")).toBe(UNPREPARED);
	for (const file of PUBLISHED) expect(existsSync(path.join(worktree, file))).toBe(false);
}

async function history(url: string): Promise<string> {
	return String((await InternalUrlRouter.instance().resolve(url)).content);
}

test("partial after a successful last build is published and deployed, and the report names what did not pass", async () => {
	const worktree = await unpreparedWorktree();
	const agent = await startAgent(worktree, steps(build("exit 3"), build(), report(PARTIAL)));
	const result = await agent.init();
	const text = textOf(result);
	expect(result.isError).not.toBe(true);
	expect(lineOf(text, "status")).toBe("ready");
	expect(text).toContain(`preparer_report:\nresult: partial\n${NOT_PASSED}\n`);
	expect(lineOf(text, "bootstrap_exit_code")).toBe("0");
	expect(await world.containers()).toEqual([lineOf(text, "container")?.split(" ")[0] ?? ""]);
	expect(await readFile(path.join(worktree, ".omp/remote-build.Dockerfile"), "utf8")).toBe(DOCKERFILE);
	expect(await readFile(path.join(worktree, ".omp/remote-build.preparer.md"), "utf8")).toContain(`result: partial\n${NOT_PASSED}\n`);
	expect(JSON.parse(await readFile(path.join(worktree, CONFIG), "utf8"))).toEqual({
		shell: "sh",
		dockerfile: ".omp/remote-build.Dockerfile",
		bootstrap: "echo booted",
	});
}, 60_000);

test("another worktree with the published files is ready without running the preparer", async () => {
	const first = await unpreparedWorktree();
	const preparing = await startAgent(first, steps(build(), report(PARTIAL)));
	await preparing.init();
	const second = await unpreparedWorktree();
	for (const file of [CONFIG, ...PUBLISHED]) await cp(path.join(first, file), path.join(second, file));
	const agent = await startAgent(second, steps());
	const result = await agent.init();
	const text = textOf(result);
	expect(lineOf(text, "status")).toBe("ready");
	expect(lineOf(text, "image_source")).toBe("reused (cached build of .omp/remote-build.Dockerfile)");
	expect(text).toContain(NOT_PASSED);
	expect(agent.turns()).toBe(0);
	expect(agent.updates).toEqual([]);
}, 60_000);

test.each([
	[
		"partial after a failed last build",
		[build(), build("exit 3"), report(PARTIAL)],
		"the preparer reported partial, but its last remote_env_build_image failed; nothing was published",
	],
	[
		"partial without a successful build",
		[build("exit 3"), report(PARTIAL)],
		"the preparer reported partial without a successful remote_env_build_image; nothing was published",
	],
	[
		"partial without any build",
		[report(PARTIAL)],
		"the preparer reported partial without a successful remote_env_build_image; nothing was published",
	],
	["failed after a successful build", [build(), report(FAILED)], "the preparer reported result: failed; nothing was published"],
	[
		"success without any build",
		[report(SUCCESS)],
		"the preparer reported success without a successful remote_env_build_image; nothing was published",
	],
] as const)(
	"%s publishes nothing and fails with the reason",
	async (_name, replies, reason) => {
		const worktree = await unpreparedWorktree();
		const agent = await startAgent(worktree, steps(...replies));
		const result = await agent.init();
		expect(result.isError).toBe(true);
		expect(lineOf(textOf(result), "status")).toBe("failed");
		expect(lineOf(textOf(result), "error")).toBe(reason);
		await expectUnpublished(worktree);
	},
	60_000,
);

test("success publishes and returns the same report as before, without the new fields", async () => {
	const worktree = await unpreparedWorktree();
	const agent = await startAgent(worktree, steps(build(), report(SUCCESS)));
	const result = await agent.init();
	const answer = [
		"result: success",
		"toolchain: node 24",
		"packages: official: nodejs; aur -bin: none; compiled from source: none",
		"bootstrap: echo booted",
		"verified:",
		"- `pnpm build` -> exit 0 (built)",
		"how_to: build: pnpm build; test: pnpm test; run: n/a",
		"caveats: none",
	].join("\n");
	expect(textOf(result)).toContain(`preparer_report:\n${answer}\nusage: `);
	expect(parseReportDetails(result.details)?.fields.map(({ key }) => key)).toEqual([
		"status",
		"worktree",
		"project",
		"container",
		"image",
		"image_source",
		"persisted",
		"base_image",
		"bootstrap",
		"bootstrap_exit_code",
		"bootstrap_output_tail",
		"preparer_report",
		"usage",
	]);
	expect(await readFile(path.join(worktree, ".omp/remote-build.preparer.md"), "utf8")).toBe(
		`<!-- dockerfile_sha256: ${sha256(DOCKERFILE)} -->\n${answer}\n`,
	);
}, 60_000);

test("while the preparer runs, the card shows its running tool and an elapsed time that also advances during a silent command", async () => {
	const worktree = await unpreparedWorktree();
	const release = path.join(world.root, `release-${worktrees}`);
	const agent = await startAgent(worktree, (turn, context) => {
		switch (turn) {
			case 1:
				return call("read", { path: path.join(worktree, "README.md"), i: "Reading the project" });
			case 2:
				return runTold(context, `until [ -e '${release}' ]; do sleep 0.05; done`, { i: "Installing dependencies" });
			case 3:
				return build();
			default:
				return report(PARTIAL);
		}
	});
	const finished = agent.init();
	const elapsed = (): string[] => {
		const cards = agent.updates.map(agent.card).filter((card) => card.includes("bash: Installing dependencies"));
		return [...new Set(cards.map((card) => /"k":"elapsed","v":"([^"]+)"/.exec(card)?.[1] ?? "none"))];
	};
	const advanced = await waitFor(() => elapsed().length >= 3, 20_000);
	process.env.OMOMP_LANG = "zh";
	const latest = agent.updates.at(-1);
	expect(latest === undefined ? "" : agent.card(latest)).toMatch(/"k":"准备器","v":"bash: Installing dependencies"[\s\S]*"k":"已用时间"/);
	process.env.OMOMP_LANG = "en";
	writeFileSync(release, "");
	expect(advanced).toBe(true);
	expect(elapsed()).not.toContain("none");
	expect(lineOf(textOf(await finished), "status")).toBe("ready");
	const shown = agent.updates.map(textOf);
	expect(shown.some((text) => lineOf(text, "preparer") === "read: Reading the project")).toBe(true);
	expect(shown.some((text) => lineOf(text, "preparer")?.startsWith("remote_env_build_image"))).toBe(true);
	expect(lineOf(shown.at(-1) ?? "", "preparer")).toBeUndefined();
	await Bun.sleep(1_200);
	expect(agent.updates).toHaveLength(shown.length);
}, 60_000);

test.each([
	["the main agent", MAIN_AGENT],
	["a subagent", subagent("Kid")],
] as const)(
	"the whole preparation %s started can be read at history:// after it succeeded",
	async (_name, identity) => {
		const worktree = await unpreparedWorktree();
		const session = savedSession(worktree);
		const agent = await startAgent(
			worktree,
			(turn, context) => (turn === 1 ? runTold(context, "echo looked-$((40+2))") : turn === 2 ? build() : report(PARTIAL)),
			session,
			identity,
		);
		const text = textOf(await agent.init());
		expect(lineOf(text, "status")).toBe("ready");
		expect(lineOf(text, "preparer_history")).toBeUndefined();
		const files = await readdir((session.getSessionFile() ?? "").slice(0, -".jsonl".length));
		const [transcript, ...others] = files.filter((file) => file.endsWith(".jsonl"));
		expect(others).toEqual([]);
		expect(transcript).toMatch(/^rb-prep-/);
		const read = await history(`history://${transcript?.slice(0, -".jsonl".length)}?detail=call:full,result:full`);
		for (const part of ["echo looked-$((40+2))", "looked-42", "recreated from rb-project-", "yield"]) expect(read).toContain(part);
	},
	60_000,
);

test.each([
	["reported failed", [build(), report(FAILED)], "remote_env_build_image"],
	["ended without a report", [], "Nothing left to do."],
] as const)(
	"the failed report gives the history:// address of a preparer that %s",
	async (_name, replies, part) => {
		const worktree = await unpreparedWorktree();
		const agent = await startAgent(worktree, steps(...replies));
		const text = textOf(await agent.init());
		expect(lineOf(text, "status")).toBe("failed");
		const url = lineOf(text, "preparer_history") ?? "";
		expect(url).toMatch(/^history:\/\/rb-prep-/);
		expect(await history(url)).toContain(part);
		await expectUnpublished(worktree);
	},
	60_000,
);

test("without a session file the failed report gives no address", async () => {
	const worktree = await unpreparedWorktree();
	const agent = await startAgent(
		worktree,
		(turn, context) => {
			if (turn === 1) return build();
			expect(lastResult(context, "remote_env_build_image")).toContain("candidate: ");
			return report(FAILED);
		},
		SessionManager.inMemory(worktree),
	);
	const text = textOf(await agent.init());
	expect(lineOf(text, "status")).toBe("failed");
	expect(text).not.toContain("history://");
}, 60_000);
