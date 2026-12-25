import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	alive,
	type ContainerWorld,
	clientPids,
	gone,
	idOf,
	openWorld,
	type PluginInstance,
	type PluginOptions,
	startPlugin,
	subagent,
	TERMINAL_ID,
	textOf,
	waitFor,
} from "./container-world.ts";

const RECREATING = { details: { command: expect.stringContaining(" --recreate ") } };

let world: ContainerWorld;
const instances: PluginInstance[] = [];

async function plugin(options?: PluginOptions): Promise<PluginInstance> {
	const started = await startPlugin(world, options);
	instances.push(started);
	return started;
}

function outcomeOf(call: Promise<unknown>): Promise<string> {
	return call.then(
		() => "opened",
		(error: unknown) => String(error),
	);
}

beforeAll(async () => {
	world = await openWorld();
});

afterAll(async () => {
	await world.dispose();
});

beforeEach(() => {
	InternalUrlRouter.resetForTests();
});

afterEach(async () => {
	const left = clientPids();
	await Promise.allSettled(instances.splice(0).map((instance) => instance.close()));
	for (const pid of left) if (alive(pid)) process.kill(pid, "SIGKILL");
	InternalUrlRouter.resetForTests();
});

describe("container_exec", () => {
	test("opens a terminal of omp-actual-terminal under a random id and says that km always exits 0", async () => {
		const main = await plugin();
		const first = await main.open({ input: "echo first-$((40+2))\n" });
		const second = await main.open();
		const ids = [idOf(first.result), idOf(second.result)];
		for (const id of ids) expect(id).toMatch(TERMINAL_ID);
		expect(new Set(ids).size).toBe(2);
		expect(first.result.details).toMatchObject({
			job_id: ids[0],
			terminal_url: `term://${ids[0]}`,
			running: true,
			cwd: world.cwd,
			shell: "sh",
			terminal: { cols: 120, rows: 30 },
		});
		expect(textOf(first.result)).toContain("first-42");
		expect(textOf(first.result)).toContain("note: km always exits 0");

		const answered = await main.steps(ids[1]!, "line echo second-$((40+2))");
		expect(textOf(answered)).toContain("second-42");
		expect(await main.readUrl(`term://${ids[0]}`)).not.toContain("second-42");
	});

	test("reports an exit it sees itself, with the note", async () => {
		const main = await plugin();
		const result = await main.exec({ input: "echo bye-$((40+2)); exit\n", yield_time_ms: 10_000 });
		expect(result.details).toMatchObject({ status: "exited", exit_code: 0 });
		expect(textOf(result)).toContain("bye-42");
		expect(textOf(result)).toContain("note: km always exits 0");
		expect(clientPids()).toEqual([]);
	});

	test("refuses a container that is not running", async () => {
		const main = await plugin({ ensureEnv: async (cwd) => ({ ...(await world.ensureEnv(cwd)), container: "rb-absent" }) });
		await expect(main.exec()).rejects.toThrow("Container rb-absent is not running. Call remote_env_init");
		expect(clientPids()).toEqual([]);
	});

	test("without omp-actual-terminal names the missing plugin before it prepares anything", async () => {
		let prepared = 0;
		const main = await plugin({
			terminals: "missing",
			ensureEnv: (cwd) => {
				prepared += 1;
				return world.ensureEnv(cwd);
			},
		});
		await expect(main.exec()).rejects.toThrow("container_exec needs the omp-actual-terminal plugin");
		expect(prepared).toBe(0);
		expect(clientPids()).toEqual([]);
	});
});

describe("the terminal tools on a container session", () => {
	test("terminal_steps types, waits and returns the final screen as soon as the session exits", async () => {
		const main = await plugin();
		const { result, pid } = await main.open();
		const id = idOf(result);
		expect(textOf(await main.steps(id, "line sleep 0.4; echo later-$((40+2))\nidle 700ms"))).toContain("later-42");
		const exited = await main.steps(id, "line echo bye-$((40+2)); exit\nexit");
		expect(exited.details).toMatchObject({ status: "exited", exit_code: 0 });
		expect(textOf(exited)).toContain("bye-42");
		expect(alive(pid)).toBe(false);
		await expect(main.steps(id, "line id")).rejects.toThrow(/terminal_closed/);
	});

	test("monitor reports output the session prints later", async () => {
		const main = await plugin();
		const id = idOf((await main.open()).result);
		const started = await main.call("monitor", { job_id: id, condition: "^seen-42$", max_returns: 1 });
		expect(started.details).toMatchObject({ status: "started" });
		expect(main.messages).toEqual([]);
		await main.steps(id, "line echo seen-$((40+2))");
		expect(await waitFor(() => main.messages.some((message) => message.includes(id) && message.includes("seen-42")), 5_000)).toBe(true);
	});

	test("list_sessions and term:// show it while it is open, and kill_session ends its km client", async () => {
		const main = await plugin();
		const { result, pid } = await main.open({ input: "echo shown-$((40+2))\n" });
		const id = idOf(result);
		expect((await main.call("list_sessions", {})).details).toMatchObject({
			sessions: [{ job_id: id, command: expect.stringContaining("/km exec --server "), pid }],
		});
		expect(await main.readUrl("term://")).toMatch(new RegExp(`term://${id} .*agent=Main \\[open\\]`));

		expect((await main.call("kill_session", { job_id: id })).details).toMatchObject({ killed: true });
		expect(alive(pid)).toBe(false);
		expect((await main.call("list_sessions", {})).details).toMatchObject({ sessions: [] });
		const record = await main.readUrl(`term://${id}`);
		expect(record).toContain("shown-42");
		expect(record).toMatch(/closed: killed/);
	});

	test("set_on_exit wakes the agent when the session ends on its own", async () => {
		const main = await plugin();
		const id = idOf((await main.open()).result);
		expect((await main.call("set_on_exit", { job_id: id, on_exit: "wake" })).details).toMatchObject({ job_id: id });
		await main.steps(id, "line sleep 2; exit");
		expect(main.messages).toEqual([]);
		expect(await waitFor(() => main.messages.some((message) => message.includes(id)), 6_000)).toBe(true);
	}, 15_000);

	test("writing to its term:// kill address returns after the km client is gone", async () => {
		const main = await plugin();
		const { result, pid } = await main.open({ input: "echo ended-$((40+2))\n" });
		const id = idOf(result);
		await main.writeUrl(`term://${id}/kill`, "");
		expect(alive(pid)).toBe(false);
		const record = await main.readUrl(`term://${id}`);
		expect(record).toContain("ended-42");
		expect(record).toMatch(/closed: killed/);
	});

	test("another agent reads the session and cannot operate it", async () => {
		const main = await plugin();
		const worker = await plugin({ agent: subagent("0-Worker"), jobs: main.jobs, sessionManager: main.sessionManager });
		const { result, pid } = await main.open({ input: "echo mine-$((40+2))\n" });
		const id = idOf(result);
		await expect(worker.steps(id, "line id")).rejects.toThrow(/not_terminal_owner: .*agent Main/);
		await expect(worker.call("kill_session", { job_id: id })).rejects.toThrow(/not_terminal_owner/);
		expect(alive(pid)).toBe(true);
		expect(await worker.readUrl(`term://${id}`)).toContain("mine-42");
	});
});

describe("a container session's record", () => {
	test("keeps history and final screen after closing and for a new omp process that resumes the conversation", async () => {
		const main = await plugin({ sessionManager: SessionManager.create(world.cwd, path.join(world.root, "sessions")) });
		await main.sessionManager.ensureOnDisk();
		const file = main.sessionManager.getSessionFile();
		if (file === undefined) throw new Error("the conversation has no session file");
		const { result } = await main.open({ input: "i=1; while [ $i -le 60 ]; do echo row-$i.; i=$((i+1)); done\n", yield_time_ms: 600 });
		const id = idOf(result);
		await main.steps(id, "line echo last-$((40+2)); exit\nexit");

		const check = async (reader: PluginInstance): Promise<void> => {
			const record = await reader.readUrl(`term://${id}`);
			expect(record).toContain("row-1.");
			expect(record).toContain("last-42");
			const screen = await reader.readUrl(`term://${id}/screen`);
			expect(screen).toContain("last-42");
			expect(screen).not.toContain("row-1.");
		};
		await check(main);
		await main.emit({ type: "session_shutdown" });

		InternalUrlRouter.resetForTests();
		const resumed = await plugin({ sessionManager: await SessionManager.open(file) });
		await check(resumed);
		expect(await resumed.readUrl("term://")).toContain(id);
	});
});

describe("the end of the conversation", () => {
	test.each([
		["omp shutting down", { type: "session_shutdown" }],
		["a switch to a new conversation", { type: "session_switch", reason: "new", previousSessionFile: undefined }],
	] as const)("%s ends the km client and keeps the session readable", async (_name, event) => {
		const main = await plugin();
		const { result, pid } = await main.open({ input: "echo kept-$((40+2))\n" });
		await main.emit(event);
		expect(await gone(pid)).toBe(true);
		expect(await main.readUrl(`term://${idOf(result)}`)).toContain("kept-42");
	});
});

describe("--recreate after a redeploy", () => {
	test("is passed by exactly one of several parallel container_exec calls, and by none after them", async () => {
		const main = await plugin();
		await main.exec();
		await world.redeploy();
		const opened = await Promise.all(Array.from({ length: 4 }, () => main.exec()));
		const commands = opened.map(({ details }) => JSON.stringify(details));
		expect(commands.filter((command) => command.includes(" --recreate "))).toHaveLength(1);
		expect(clientPids()).toHaveLength(5);
		expect(await main.exec()).not.toMatchObject(RECREATING);
	});

	test("is left to the next call when the conversation is switched while the call prepares", async () => {
		const main = await plugin();
		await main.exec();
		await world.redeploy();
		const held = world.holdPreparation();
		const outcome = outcomeOf(main.exec());
		await held.reached;
		await main.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		held.release();
		expect(await outcome).toContain("no terminal opened");
		expect(await waitFor(() => clientPids().length === 0, 2_000)).toBe(true);
		expect(await main.exec()).toMatchObject(RECREATING);
		expect(await main.exec()).not.toMatchObject(RECREATING);
	});

	test("is left to the next call when the agent's result is accepted while the call prepares", async () => {
		const worker = await plugin({ agent: subagent("0-Preparing") });
		await worker.exec();
		await world.redeploy();
		const held = world.holdPreparation();
		const outcome = outcomeOf(worker.exec());
		await held.reached;
		AgentRegistry.global().markResultAccepted("0-Preparing");
		held.release();
		expect(await outcome).toContain("no terminal opened");
		expect(await waitFor(() => clientPids().length === 0, 2_000)).toBe(true);
		expect(await (await plugin()).exec()).toMatchObject(RECREATING);
	});

	test("is left to the next call when the call is cancelled while it prepares", async () => {
		const main = await plugin();
		await main.exec();
		await world.redeploy();
		const before = clientPids();
		const held = world.holdPreparation();
		const cancel = new AbortController();
		const outcome = outcomeOf(main.exec({}, cancel.signal));
		await held.reached;
		cancel.abort();
		held.release();
		expect(await outcome).toContain("no terminal opened");
		expect(clientPids()).toEqual(before);
		expect(await main.exec()).toMatchObject(RECREATING);
	});
});

test("cterm:// is an unknown scheme", async () => {
	const main = await plugin();
	expect(InternalUrlRouter.instance().getHandler("cterm")).toBeUndefined();
	await expect(main.readUrl("cterm://")).rejects.toThrow();
	await expect(main.writeUrl("cterm://1/kill", "")).rejects.toThrow();
});
