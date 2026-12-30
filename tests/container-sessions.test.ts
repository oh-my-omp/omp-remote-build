import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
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

const PROGRAM = `sh -c 'echo "pid $$."; exec sleep 300'`;

let world: ContainerWorld;
const instances: PluginInstance[] = [];

async function plugin(options?: PluginOptions): Promise<PluginInstance> {
	const started = await startPlugin(world, options);
	instances.push(started);
	return started;
}

async function shows(main: PluginInstance, id: string, text: string): Promise<boolean> {
	return waitFor(async () => (await main.readUrl(`term://${id}`)).includes(text), 5_000);
}

async function containerPids(main: PluginInstance, id: string, count: number): Promise<number[]> {
	let pids: number[] = [];
	const reported = async (): Promise<boolean> => {
		pids = [...(await main.readUrl(`term://${id}/screen`)).matchAll(/pid (\d+)\./g)].map((match) => Number(match[1]));
		return pids.length === count;
	};
	if (!(await waitFor(reported, 5_000))) throw new Error(`${pids.length} of ${count} programs reported their pid`);
	return pids;
}

const ended = (pids: readonly number[]): Promise<boolean> => waitFor(() => !pids.some(alive), 10_000);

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
	test("opens a terminal of omp-actual-terminal under a random id", async () => {
		const main = await plugin();
		const first = await main.open({ input: "echo first-$((40+2))\n", yield_time_ms: 2_000 });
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
	});

	test("gives every terminal its own directory, variables, input and screen", async () => {
		const main = await plugin();
		const first = idOf((await main.open()).result);
		const second = idOf((await main.open()).result);
		await main.steps(first, "line cd /; mine=first; echo at-$PWD-$mine.");
		await main.steps(second, "line echo at-$PWD-$mine.");
		expect(await shows(main, first, "at-/-first.")).toBe(true);
		expect(await shows(main, second, "-.")).toBe(true);
		expect(await main.readUrl(`term://${second}`)).not.toContain("at-/-");
		expect(await main.readUrl(`term://${first}`)).not.toContain("-.");
	});

	test("ending one terminal leaves the shell and the program of another running", async () => {
		const main = await plugin();
		const first = idOf((await main.open()).result);
		const second = idOf((await main.open({ input: `echo "pid $$."; ${PROGRAM}\n` })).result);
		const kept = await containerPids(main, second, 2);
		expect((await main.steps(first, "line exit\nexit")).details).toMatchObject({ status: "exited" });
		expect(kept.map(alive)).toEqual([true, true]);
		await main.steps(second, "key Ctrl+c\nline echo still-$((40+2))");
		expect(await shows(main, second, "still-42")).toBe(true);
	});

	test("reports an exit it sees itself with the container shell's exit code", async () => {
		const main = await plugin();
		const result = await main.exec({ input: "echo bye-$((40+2)); exit 7\n", yield_time_ms: 10_000 });
		expect(result.details).toMatchObject({ status: "exited", exit_code: 7 });
		expect(textOf(result)).toContain("bye-42");
		expect(clientPids()).toEqual([]);
	});

	test("opens a working shell after a redeploy", async () => {
		const main = await plugin();
		await main.open();
		await world.redeploy();
		const id = idOf((await main.open({ input: "echo again-$((40+2))\n" })).result);
		expect(await shows(main, id, "again-42")).toBe(true);
	});

	test("starts no client when the conversation is switched while the call prepares", async () => {
		const main = await plugin();
		const held = world.holdPreparation();
		const outcome = outcomeOf(main.exec());
		await held.reached;
		await main.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		held.release();
		expect(await outcome).toContain("no terminal opened");
		expect(clientPids()).toEqual([]);
	});

	test("starts no client when the call is cancelled while it prepares", async () => {
		const main = await plugin();
		const held = world.holdPreparation();
		const cancel = new AbortController();
		const outcome = outcomeOf(main.exec({}, cancel.signal));
		await held.reached;
		cancel.abort();
		held.release();
		expect(await outcome).toContain("no terminal opened");
		expect(clientPids()).toEqual([]);
	});

	test("starts the container again when it was removed", async () => {
		const main = await plugin();
		const { container } = await world.ensureEnv(world.cwd);
		await rm(path.join(world.root, "loopback-containers", container));
		const id = idOf((await main.open({ input: "echo back-$((40+2))\n" })).result);
		expect(await shows(main, id, "back-42")).toBe(true);
		expect(await world.containers()).toEqual([container]);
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

	test("list_sessions and term:// show it while it is open, and kill_session ends its ssh client", async () => {
		const main = await plugin();
		const { result, pid } = await main.open({ input: "echo shown-$((40+2))\n" });
		const id = idOf(result);
		expect(await shows(main, id, "shown-42")).toBe(true);
		expect((await main.call("list_sessions", {})).details).toMatchObject({
			sessions: [{ job_id: id, command: expect.stringMatching(/^ssh ui-e2e-loopback docker exec -it rb-\S+ sh$/), pid }],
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

	test("writing to its term:// address types into the container shell", async () => {
		const main = await plugin();
		const id = idOf((await main.open()).result);
		await main.writeUrl(`term://${id}`, "echo addressed-$((40+2))\n");
		expect(await waitFor(async () => (await main.readUrl(`term://${id}`)).includes("addressed-42"), 5_000)).toBe(true);
	});

	test("writing to its term:// kill address returns after the ssh client is gone", async () => {
		const main = await plugin();
		const { result, pid } = await main.open({ input: "echo ended-$((40+2))\n" });
		const id = idOf(result);
		expect(await shows(main, id, "ended-42")).toBe(true);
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
		await expect(worker.writeUrl(`term://${id}`, "id\n")).rejects.toThrow(/not_terminal_owner: .*agent Main/);
		await expect(worker.writeUrl(`term://${id}/kill`, "")).rejects.toThrow(/not_terminal_owner/);
		expect(alive(pid)).toBe(true);
		expect(await shows(worker, id, "mine-42")).toBe(true);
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
	] as const)("%s ends the ssh client and keeps the session readable", async (_name, event) => {
		const main = await plugin();
		const { result, pid } = await main.open({ input: "echo kept-$((40+2))\n" });
		expect(await shows(main, idOf(result), "kept-42")).toBe(true);
		await main.emit(event);
		expect(await gone(pid)).toBe(true);
		expect(await main.readUrl(`term://${idOf(result)}`)).toContain("kept-42");
	});
});

describe("the container shell and its running program end", () => {
	test.each<[string, (main: PluginInstance, id: string, client: number) => Promise<unknown>]>([
		["with kill_session", (main, id) => main.call("kill_session", { job_id: id })],
		["with the term:// kill address", (main, id) => main.writeUrl(`term://${id}/kill`, "")],
		["when omp shuts down", (main) => main.emit({ type: "session_shutdown" })],
		["when the conversation is switched", (main) => main.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined })],
		["when the ssh client is killed", async (_main, _id, client) => process.kill(client, "SIGKILL")],
	])(
		"%s",
		async (_name, end) => {
			const main = await plugin();
			const { result, pid } = await main.open({ input: `echo "pid $$."; ${PROGRAM}\n` });
			const pids = await containerPids(main, idOf(result), 2);
			expect(pids.map(alive)).toEqual([true, true]);
			await end(main, idOf(result), pid);
			expect(await ended(pids)).toBe(true);
		},
		20_000,
	);

	test("with exit, also when the program runs in the background and ignores the hangup", async () => {
		const main = await plugin();
		const id = idOf((await main.open({ input: `trap '' HUP; ${PROGRAM} &\n` })).result);
		const pids = await containerPids(main, id, 1);
		expect((await main.steps(id, "line exit 3\nexit")).details).toMatchObject({ status: "exited", exit_code: 3 });
		expect(pids.map(alive)).toEqual([false]);
	}, 20_000);

	test.if(process.platform === "linux").each([
		["has a session of its own", `setsid ${PROGRAM} &\n`],
		["has a cleared environment", `env -i ${PROGRAM} &\n`],
		["has a cleared environment and ignores the hangup", `env -i sh -c 'trap "" HUP; echo "pid $$."; exec sleep 300' &\n`],
	])(
		"also when the program %s",
		async (_name, input) => {
			const main = await plugin();
			const id = idOf((await main.open({ input })).result);
			const pids = await containerPids(main, id, 1);
			await main.call("kill_session", { job_id: id });
			expect(await ended(pids)).toBe(true);
		},
		20_000,
	);
});

test("cterm:// is an unknown scheme", async () => {
	const main = await plugin();
	expect(InternalUrlRouter.instance().getHandler("cterm")).toBeUndefined();
	await expect(main.readUrl("cterm://")).rejects.toThrow();
	await expect(main.writeUrl("cterm://1/kill", "")).rejects.toThrow();
});
