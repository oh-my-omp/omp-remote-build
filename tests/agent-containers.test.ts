import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAgentIdentity, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { createAgentEnvironments } from "../src/agent-environments.ts";
import { loadConfig } from "../src/config.ts";
import { envIdFor } from "../src/environment.ts";
import { loadHost } from "../src/host.ts";
import remoteBuild from "../src/index.ts";
import { PREPARER_AGENT_NAME } from "../src/preparer.ts";
import { BASE_IMAGE } from "../src/project.ts";
import type { AgentName, Project } from "../src/types.ts";
import { alive, type ContainerWorld, gone, MAIN_AGENT, openWorld, subagent, textOf, waitFor } from "./container-world.ts";

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;
type Execute = (id: string, params: unknown, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<unknown>;

interface Agent {
	readonly reminder: string;
	readonly told: string;
	fire(event: Readonly<Record<string, unknown>> & { readonly type: string }): Promise<unknown>;
	use(): Promise<string>;
	call(tool: string, params?: Readonly<Record<string, unknown>>): Promise<string>;
}

let world: ContainerWorld;
let worktrees = 0;
const agents: Agent[] = [];

beforeAll(async () => {
	world = await openWorld();
});

afterEach(async () => {
	await Promise.all(agents.splice(0).map((agent) => agent.fire({ type: "session_shutdown" })));
	expect(await world.containers()).toEqual([]);
	expect(await world.records()).toEqual([]);
});

afterAll(async () => {
	await world.dispose();
});

const newWorktree = (): Promise<string> => world.addWorktree(`wt-${++worktrees}`);

async function configure(worktree: string, config: Readonly<Record<string, unknown>>): Promise<void> {
	await writeFile(path.join(worktree, ".omp", "remote-build.json"), JSON.stringify({ shell: "sh", ...config }));
}

function blocked(result: unknown): string | undefined {
	return typeof result === "object" && result !== null && "reason" in result ? String(result.reason) : undefined;
}

async function startAgent(
	cwd: string,
	identity: ExtensionAgentIdentity,
	workspace: "shared" | "isolated" = "shared",
	sessionManager = SessionManager.inMemory(cwd),
): Promise<Agent> {
	const handlers = new Map<string, Handler>();
	const tools = new Map<string, Execute>();
	remoteBuild(
		stubExtensionApi({
			on<F extends Handler>(event: string, handler: F) {
				handlers.set(event, handler);
			},
			registerTool: (tool) => {
				tools.set(tool.name, tool.execute as Execute);
			},
			getActiveTools: () => [],
			setActiveTools: async () => {},
			getAllTools: () => [],
		}),
	);
	if (identity.kind === "sub") {
		sessionManager.appendSessionInit({ systemPrompt: [], task: "t", tools: [], isolated: workspace === "isolated" });
	}
	const ctx = stubExtensionContext({
		cwd,
		sessionManager,
		agent: identity,
		model: undefined,
		ui: createNoOpUIContext(() => false),
	});
	const fire: Agent["fire"] = async (event) => handlers.get(event.type)?.(event, ctx);
	await fire({ type: "session_start" });
	const prompted = await fire({ type: "before_agent_start", prompt: "x" });
	const reminder = JSON.stringify(prompted ?? "");
	const told = /docker exec -i (\S+)/.exec(reminder)?.[1] ?? "";
	const agent: Agent = {
		reminder,
		told,
		fire,
		use: async () => {
			const input = { command: `ssh host docker exec -i ${told} sh -s` };
			const reason = blocked(await fire({ type: "tool_call", toolName: "bash", toolCallId: "t", input }));
			if (reason !== undefined) throw new Error(reason);
			return told;
		},
		call: async (tool, params = {}) => {
			const result = await tools.get(tool)?.("c", params, undefined, undefined, ctx);
			const { content } = result as { content: { type: "text"; text: string }[] };
			return textOf({ content });
		},
	};
	agents.push(agent);
	return agent;
}

const containerOf = (report: string): string => /^container: (\S+)/m.exec(report)?.[1] ?? "";

async function initialised(agent: Agent): Promise<string> {
	const report = await agent.call("remote_env_init");
	expect(report).toContain("status: ready");
	return containerOf(report);
}

const END = { type: "agent_end", messages: [] };

test("a main agent, its subagent and a second conversation in one worktree have containers of their own, named after worktree and agent", async () => {
	const worktree = await newWorktree();
	const id = envIdFor(worktree);
	const first = await initialised(await startAgent(worktree, MAIN_AGENT));
	const second = await initialised(await startAgent(worktree, MAIN_AGENT));
	const kid = await startAgent(worktree, subagent("Crate.Tests"));
	const third = await initialised(kid);
	expect(third).toBe(kid.told);
	expect(first).toMatch(new RegExp(`^rb-${id}-main-[0-9a-f]{8}$`));
	expect(second).toMatch(new RegExp(`^rb-${id}-main-[0-9a-f]{8}$`));
	expect(third).toMatch(new RegExp(`^rb-${id}-crate-tests-[0-9a-f]{8}$`));
	expect(await world.containers()).toEqual([first, second, third].sort());
	expect(await world.records()).toEqual([first, second, third].sort());
	expect(await world.syncs()).toHaveLength(1);
});

test("a subagent's end deletes its container and record; the program in another agent's container keeps running", async () => {
	const worktree = await newWorktree();
	const kid = await startAgent(worktree, subagent("Kid"));
	const other = await startAgent(worktree, subagent("Other"));
	await kid.use();
	await other.use();
	const program = (container: string) =>
		Bun.spawn(["docker", "exec", "-i", container, "sh", "-s"], {
			stdin: new TextEncoder().encode("echo up; exec sleep 300\n"),
			stdout: "pipe",
		});
	const [mine, theirs] = [program(kid.told), program(other.told)];
	for (const { stdout } of [mine, theirs]) await stdout.getReader().read();
	await kid.fire(END);
	expect(await world.containers()).toEqual([other.told]);
	expect(await world.records()).toEqual([other.told]);
	expect(await mine.exited).not.toBe(0);
	await Bun.sleep(100);
	expect(theirs.exitCode).toBeNull();
	await other.fire(END);
	expect(await theirs.exited).not.toBe(0);
});

test("a subagent that only waits keeps its container, and a woken or revived one gets it again under the name it was told", async () => {
	const worktree = await newWorktree();
	const sessionManager = SessionManager.inMemory(worktree);
	const kid = await startAgent(worktree, subagent("Kid"), "shared", sessionManager);
	await kid.use();
	await kid.fire({ ...END, willContinue: true, awaitingAsyncWork: true });
	expect(await world.containers()).toEqual([kid.told]);
	await kid.fire(END);
	expect(await world.containers()).toEqual([]);
	await kid.use();
	expect(await world.containers()).toEqual([kid.told]);
	await kid.fire({ type: "session_shutdown" });
	const revived = await startAgent(worktree, subagent("Kid"), "shared", sessionManager);
	expect(revived.told).toBe(kid.told);
	await revived.use();
	expect(await world.containers()).toEqual([kid.told]);
});

test.each([
	["a new conversation", { type: "session_switch", reason: "new", previousSessionFile: undefined }, "deleted"],
	["another conversation", { type: "session_switch", reason: "resume", previousSessionFile: "/tmp/other.jsonl" }, "deleted"],
	["a fork", { type: "session_switch", reason: "fork", previousSessionFile: "SAME" }, "deleted"],
	["a branch", { type: "session_branch", reason: "branch", previousSessionFile: "SAME" }, "deleted"],
	["the end of omp", { type: "session_shutdown" }, "deleted"],
	["the conversation that is open", { type: "session_switch", reason: "resume", previousSessionFile: "SAME" }, "kept"],
	["a rewind", { type: "session_tree" }, "kept"],
	["the end of its turn", END, "kept"],
] as const)("the main agent's container after %s", async (_name, event, fate) => {
	const worktree = await newWorktree();
	const sessionManager = SessionManager.create(worktree, path.join(world.root, "sessions"));
	const main = await startAgent(worktree, MAIN_AGENT, "shared", sessionManager);
	const container = await initialised(main);
	const same = "previousSessionFile" in event && event.previousSessionFile === "SAME";
	await main.fire(same ? { ...event, previousSessionFile: sessionManager.getSessionFile() } : event);
	const left = fate === "kept" ? [container] : [];
	expect(await world.containers()).toEqual(left);
	expect(await world.records()).toEqual(left);
	expect(await world.syncs()).not.toEqual([]);
});

test("an isolated subagent's end removes sync session, remote copy and bootstrap mark, and its next use brings them back; a shared one's keeps them", async () => {
	const { remoteRoot } = await loadHost();
	const outcomes: [string, boolean, boolean][] = [];
	for (const workspace of ["shared", "isolated"] as const) {
		const worktree = await newWorktree();
		await configure(worktree, { image: "ui-e2e/loopback:1", bootstrap: "echo run >> bootstrapped" });
		const id = envIdFor(worktree);
		const copy = path.join(remoteRoot, id);
		const kid = await startAgent(worktree, subagent("Kid"), workspace);
		await kid.use();
		expect(await readFile(path.join(copy, "bootstrapped"), "utf8")).toBe("run\n");
		await kid.fire(END);
		const synced = (await world.syncs()).some((name) => name.startsWith(id));
		outcomes.push([workspace, synced, existsSync(copy)]);
		expect(existsSync(`${copy}.bootstrap`)).toBe(workspace === "shared");
		await kid.use();
		expect(await readFile(path.join(copy, "bootstrapped"), "utf8")).toBe("run\n");
	}
	expect(outcomes).toEqual([
		["shared", true, true],
		["isolated", false, false],
	]);
}, 30_000);

test("an isolated subagent's remote copy and bootstrap mark are removed although the build host refuses the first connections", async () => {
	const { remoteRoot } = await loadHost();
	const worktree = await newWorktree();
	await configure(worktree, { image: "ui-e2e/loopback:1", bootstrap: "true" });
	const copy = path.join(remoteRoot, envIdFor(worktree));
	const kid = await startAgent(worktree, subagent("Kid"), "isolated");
	await kid.use();
	expect([existsSync(copy), existsSync(`${copy}.bootstrap`)]).toEqual([true, true]);
	const refusalsLeft = await world.refuseSsh(2);
	await kid.fire(END);
	expect(await refusalsLeft()).toBe(0);
	expect([existsSync(copy), existsSync(`${copy}.bootstrap`)]).toEqual([false, false]);
}, 30_000);

test("only an isolated subagent syncs at its start, without a container, and removes the sync when it ends unused", async () => {
	const [shared, isolated] = [await newWorktree(), await newWorktree()];
	const synced = async (worktree: string): Promise<boolean> => (await world.syncs()).some((name) => name.startsWith(envIdFor(worktree)));
	await startAgent(shared, subagent("Shared"));
	const kid = await startAgent(isolated, subagent("Isolated"), "isolated");
	expect(await waitFor(() => synced(isolated), 5_000)).toBe(true);
	expect(await synced(shared)).toBe(false);
	expect(await world.records()).toEqual([]);
	await kid.fire(END);
	expect(await synced(isolated)).toBe(false);
});

const startedBy = (parentId: string, id: string, name = "task"): ExtensionAgentIdentity => ({ kind: "sub", id, name, depth: 2, parentId });

test("an agent started by an isolated subagent has a container of its own in that workspace, and its end leaves its parent's container, program, sync and copy", async () => {
	const workspace = await world.isolate("Outer");
	const id = envIdFor(workspace);
	const { remoteRoot } = await loadHost();
	const copy = path.join(remoteRoot, id);
	const synced = async (): Promise<boolean> => (await world.syncs()).some((name) => name.startsWith(id));
	const outer = await startAgent(workspace, subagent("Outer"), "isolated");
	const inner = await startAgent(workspace, startedBy("Outer", "Inner"));
	const [outers, inners] = [await initialised(outer), await initialised(inner)];
	expect(inners).toBe(inner.told);
	expect(inners).toMatch(new RegExp(`^rb-${id}-inner-[0-9a-f]{8}$`));
	expect(await world.containers()).toEqual([inners, outers].sort());
	const program = Bun.spawn(["docker", "exec", "-i", outers, "sh", "-s"], { stdin: "pipe", stdout: "pipe" });
	const answers = program.stdout.getReader();
	const answer = async (text: string): Promise<string> => {
		program.stdin.write(`echo ${text}\n`);
		await program.stdin.flush();
		return new TextDecoder().decode((await answers.read()).value);
	};
	expect(await answer("before")).toBe("before\n");
	await writeFile(path.join(copy, "built"), "");

	await inner.fire(END);
	expect(await world.containers()).toEqual([outers]);
	expect(await world.records()).toEqual([outers]);
	expect(await synced()).toBe(true);
	expect(await answer("after")).toBe("after\n");

	expect(inner.reminder).toContain("Files in the working directory are still there");
	await inner.use();
	expect(existsSync(path.join(copy, "built"))).toBe(true);
	await inner.fire(END);

	await outer.fire(END);
	expect(await program.exited).not.toBe(0);
	expect(await synced()).toBe(false);
	expect(existsSync(copy)).toBe(false);
}, 30_000);

test("a preparer started in an isolated workspace is told its container and builds a candidate there", async () => {
	const workspace = await world.isolate("Preparing");
	await configure(workspace, {});
	const preparer = await startAgent(workspace, startedBy("Preparing", "rb-prep", PREPARER_AGENT_NAME));
	expect(preparer.told).toMatch(new RegExp(`^rb-${envIdFor(workspace)}-preparer-[0-9a-f]{8}$`));
	const report = await preparer.call("remote_env_build_image", { dockerfile: `FROM ${BASE_IMAGE}\n`, no_bootstrap: true });
	expect(report).toContain(`container: ${preparer.told} recreated from`);
	expect(await world.containers()).toEqual([preparer.told]);
}, 30_000);

test("in the project's main checkout an agent is told no container command and refused with the reason", async () => {
	const main = path.join(world.root, "project");
	for (const identity of [MAIN_AGENT, subagent("Kid")]) {
		const agent = await startAgent(main, identity);
		expect(agent.told).toBe("");
		const report = await agent.call("remote_env_init");
		expect(report).toContain("status: failed");
		expect(report).toContain(`remote-build environments exist only in git worktrees; ${main} is the main checkout`);
	}
	expect(await world.records()).toEqual([]);
});

test("a Dockerfile project is refused until its image exists, then started from it, bootstrapped once per copy", async () => {
	const worktree = await newWorktree();
	await configure(worktree, { dockerfile: "Dockerfile", bootstrap: "echo run >> bootstrapped" });
	await writeFile(path.join(worktree, "Dockerfile"), `FROM scratch\nLABEL of=${worktree}\n`);
	const kid = await startAgent(worktree, subagent("Kid"));
	await expect(kid.use()).rejects.toThrow("remote_env_init builds it");
	const main = await startAgent(worktree, MAIN_AGENT);
	const container = await initialised(main);
	await kid.use();
	expect(await world.containers()).toEqual([container, kid.told].sort());
	await kid.fire(END);
	await kid.use();
	const { remoteRoot } = await loadHost();
	expect(await readFile(path.join(remoteRoot, envIdFor(worktree), "bootstrapped"), "utf8")).toBe("run\n");
}, 30_000);

test("a one-shot container and its record are deleted after success, after failure and when the agent ends meanwhile", async () => {
	const worktree = await newWorktree();
	const kid = await startAgent(worktree, subagent("Kid"));
	await configure(worktree, { image: "ui-e2e/loopback:1", bootstrap: "exit 3" });
	expect(await kid.call("remote_env_init")).toContain("bootstrap exited 3");
	expect(await world.records()).toEqual([kid.told]);
	await configure(worktree, { image: "ui-e2e/loopback:1", bootstrap: "exec sleep 300" });
	const init = kid.call("remote_env_init").catch(String);
	expect(await waitFor(async () => (await world.containers()).some((name) => name.startsWith("rb-boot-")), 10_000)).toBe(true);
	await kid.fire(END);
	expect(await world.containers()).toEqual([]);
	expect(await world.records()).toEqual([]);
	expect(await init).toContain("aborted");
}, 30_000);

test("a failed preparation is tried again by the next call", async () => {
	const worktree = await newWorktree();
	await configure(worktree, { image: "rb-absent:1" });
	const kid = await startAgent(worktree, subagent("Kid"));
	await expect(kid.use()).rejects.toThrow("Komodo deployment");
	expect(await world.records()).toEqual([]);
	world.images.add("rb-absent:1");
	await kid.use();
	expect(await world.containers()).toEqual([kid.told]);
});

test("agents that create the sync session at once share one, and several sessions of one worktree are reduced to one", async () => {
	const worktree = await newWorktree();
	const kids = await Promise.all(["A", "B", "C"].map((id) => startAgent(worktree, subagent(id))));
	const before = await world.syncCreations();
	await Promise.all(kids.map((kid) => kid.use()));
	expect(await world.syncCreations()).toBe(before + 1);
	const id = envIdFor(worktree);
	const own = async (): Promise<string[]> => (await world.syncs()).filter((name) => name.startsWith(id));
	expect(await own()).toHaveLength(1);
	const host = await loadHost();
	const again = [host.bin.mutagen, "sync", "create", `--label=rb-env=${id}`, worktree, `${host.ssh}:${host.remoteRoot}/${id}`];
	await Bun.spawn(again).exited;
	expect(await own()).toHaveLength(2);
	await (await startAgent(worktree, subagent("D"))).use();
	expect(await own()).toHaveLength(1);
});

test("a container started right after an abandoned deploy survives the abandoned one's clean-up", async () => {
	const kid = await startAgent(await newWorktree(), subagent("Kid"));
	world.dropNextDeploy("lost");
	await expect(kid.use()).rejects.toThrow("Komodo Deploy failed");
	await kid.use();
	await Bun.sleep(1_500);
	expect(await world.containers()).toEqual([kid.told]);
	expect((await world.created()).filter((name) => name === kid.told)).toHaveLength(1);
});

test("a container that appears after its deploy was given up is removed", async () => {
	const kid = await startAgent(await newWorktree(), subagent("Kid"));
	const held = world.holdCreation();
	world.dropNextDeploy("late");
	await expect(kid.use()).rejects.toThrow("Komodo Deploy failed");
	await Bun.sleep(300);
	held.release();
	expect(await waitFor(async () => (await world.created()).includes(kid.told), 5_000)).toBe(true);
	expect(await waitFor(async () => (await world.containers()).length === 0, 5_000)).toBe(true);
	expect(await world.records()).toEqual([]);
});

test("two remote_env_init calls of one agent run one after the other", async () => {
	const worktree = await newWorktree();
	await configure(worktree, { image: "ui-e2e/loopback:1", bootstrap: "sh -c 'echo in >> order; sleep 0.3; echo out >> order'" });
	const kid = await startAgent(worktree, subagent("Kid"));
	const reports = await Promise.all([kid.call("remote_env_init"), kid.call("remote_env_init")]);
	for (const report of reports) expect(report).toContain("status: ready");
	const { remoteRoot } = await loadHost();
	expect(await readFile(path.join(remoteRoot, envIdFor(worktree), "order"), "utf8")).toBe("in\nout\nin\nout\n");
}, 30_000);

test("an end while a call is between two steps settles, and the call starts nothing more", async () => {
	const project = await projectIn(await newWorktree());
	const own = createAgentEnvironments({ name: "between-0" as AgentName, image: "project", ownWorktree: undefined });
	const started = Promise.withResolvers<void>();
	const between = Promise.withResolvers<void>();
	const call = own.during(undefined, async (signal) => {
		started.resolve();
		await between.promise;
		return own.synced(project, signal);
	});
	const queued = own.during(undefined, async () => "ran");
	const outcomes = Promise.allSettled([call, queued]);
	await started.promise;
	let settled = false;
	const ended = own.end().then(() => {
		settled = true;
	});
	await Bun.sleep(50);
	expect(settled).toBe(false);
	between.resolve();
	await ended;
	expect((await outcomes).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
	await own.running(project, own.life());
	await own.end();
});

test("an agent that ends while container_exec looks at its removed container gets no new one", async () => {
	const project = await projectIn(await newWorktree());
	const own = createAgentEnvironments({ name: "looking-0" as AgentName, image: "project", ownWorktree: undefined });
	const { container } = await own.running(project, own.life());
	const held = world.holdPreparation();
	const looking = own.verified(project, own.life()).then(
		() => "opened",
		() => "refused",
	);
	await held.reached;
	await own.end();
	held.release();
	expect(await looking).toBe("refused");
	expect((await world.created()).filter((name) => name === container)).toHaveLength(1);
});

const HOLDER = `
import { setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { createAgentEnvironments } from ${JSON.stringify(path.join(import.meta.dir, "../src/agent-environments.ts"))};
const { agentDir, project } = JSON.parse(process.env.RB_SCENARIO);
setAgentDir(agentDir);
const own = createAgentEnvironments({ name: "killed-0", image: "project", ownWorktree: project.root });
await own.running(project, own.life());
console.log("running");
setInterval(() => {}, 1000);
`;

async function holder(worktree: string): Promise<Bun.Subprocess<"ignore", "pipe", "inherit">> {
	const project = await projectIn(worktree);
	return Bun.spawn([process.execPath, "-e", HOLDER], {
		cwd: path.join(import.meta.dir, ".."),
		env: { ...process.env, RB_SCENARIO: JSON.stringify({ agentDir: path.join(world.root, "agent"), project }) },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "inherit",
	});
}

async function projectIn(worktree: string): Promise<Project> {
	const config = await loadConfig(worktree);
	if (config === undefined) throw new Error("no config");
	return { root: worktree, config };
}

async function nothingButTheRecordStays(worktree: string): Promise<void> {
	const id = envIdFor(worktree);
	const { remoteRoot } = await loadHost();
	const clean = async (): Promise<boolean> =>
		(await world.containers()).length === 0 &&
		!(await world.syncs()).some((name) => name.startsWith(id)) &&
		!existsSync(path.join(remoteRoot, id));
	expect(await waitFor(clean, 10_000)).toBe(true);
	expect(await world.records()).toEqual([`rb-${id}-killed-0`]);
	const next = createAgentEnvironments({ name: "killed-0" as AgentName, image: "project", ownWorktree: worktree });
	await next.running(await projectIn(worktree), next.life());
	await next.end();
}

test("SIGKILL of the process that holds a container and an isolated sync leaves only the Komodo record", async () => {
	const worktree = await newWorktree();
	const child = await holder(worktree);
	await child.stdout.getReader().read();
	expect(await world.containers()).toHaveLength(1);
	child.kill("SIGKILL");
	await nothingButTheRecordStays(worktree);
}, 30_000);

test("SIGKILL while an isolated sync session is being created leaves no session", async () => {
	const worktree = await newWorktree();
	const held = await world.holdSyncCreation();
	const child = await holder(worktree);
	const creator = await held.creator;
	child.kill("SIGKILL");
	await child.exited;
	await Bun.sleep(300);
	expect(alive(creator)).toBe(true);
	await held.release();
	expect(await gone(creator)).toBe(true);
	const id = envIdFor(worktree);
	expect(await waitFor(async () => !(await world.syncs()).some((name) => name.startsWith(id)), 5_000)).toBe(true);
	expect(await world.records()).toEqual([]);
}, 30_000);

test("SIGKILL after the deploy was requested and before the container exists leaves no container", async () => {
	const worktree = await newWorktree();
	const held = world.holdCreation();
	const child = await holder(worktree);
	await held.reached;
	child.kill("SIGKILL");
	await child.exited;
	await Bun.sleep(300);
	held.release();
	expect(await waitFor(async () => (await world.created()).includes(`rb-${envIdFor(worktree)}-killed-0`), 5_000)).toBe(true);
	await nothingButTheRecordStays(worktree);
}, 30_000);
