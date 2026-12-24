import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import path from "node:path";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ExecSession } from "omp-actual-terminal/src/session.ts";
import { initializeTerminalUrls } from "omp-actual-terminal/src/terminal-url.ts";
import {
	alive,
	type ContainerWorld,
	clientPids,
	field,
	gone,
	idOf,
	type OpenedSession,
	openWorld,
	type PluginInstance,
	type PluginOptions,
	startPlugin,
	subagent,
	TERMINAL_ID,
	textOf,
	waitFor,
} from "./container-world.ts";

const IGNORE_TERM = "trap '' TERM; echo ignoring-$((40+2))\n";

const RECREATING = { details: { command: expect.stringContaining(" --recreate ") } };

let world: ContainerWorld;
const instances: PluginInstance[] = [];

async function plugin(options?: PluginOptions): Promise<PluginInstance> {
	const started = await startPlugin(world, options);
	instances.push(started);
	return started;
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

describe("a container session's id", () => {
	test("is random, comes back with every result and addresses the session", async () => {
		const main = await plugin();
		const first = await main.open({ input: "echo first-$((40+2))\n" });
		const second = await main.open();
		const ids = [idOf(first.result), idOf(second.result)];
		for (const id of ids) expect(id).toMatch(TERMINAL_ID);
		expect(new Set(ids).size).toBe(2);
		expect(first.result.details).toMatchObject({ job_id: ids[0], terminal_url: `term://${ids[0]}`, transport: { status: "running" } });

		const answered = await main.write({ job_id: ids[1], text: "echo second-$((40+2))", enter: true, yield_time_ms: 400 });
		expect(idOf(answered)).toBe(ids[1]!);
		expect(textOf(answered)).toContain("second-42");
		expect(await main.readUrl(`term://${ids[0]}`)).not.toContain("second-42");
	});

	test("belongs to the agent that opened it: a foreign, a closed and an unknown id are refused with different errors", async () => {
		const main = await plugin();
		const worker = await plugin({ agent: subagent("0-Worker"), jobs: main.jobs, sessionManager: main.sessionManager });
		const open = await main.open({ input: "echo mine-$((40+2))\n" });
		const id = idOf(open.result);
		const ended = idOf((await main.open()).result);
		await main.write({ job_id: ended, text: "exit", enter: true, yield_time_ms: 2_000 });
		const unknown = "0123456789abcdef";

		const refused = async (target: string): Promise<void> => {
			await expect(worker.write({ job_id: target, text: "id", enter: true })).rejects.toThrow(/^not_terminal_owner: .*agent Main/);
			await expect(worker.writeUrl(`term://${target}`, "id")).rejects.toThrow(/not_terminal_owner/);
			await expect(worker.writeUrl(`term://${target}/kill`, "")).rejects.toThrow(/not_terminal_owner/);
		};
		await refused(id);
		expect(alive(open.pid)).toBe(true);
		expect(await worker.readUrl(`term://${id}`)).toContain("mine-42");

		await expect(main.write({ job_id: ended, text: "id" })).rejects.toThrow(new RegExp(`^terminal_closed: .*term://${ended}`));
		await expect(main.writeUrl(`term://${ended}`, "id")).rejects.toThrow(/terminal_closed/);
		await expect(main.write({ job_id: unknown, text: "id" })).rejects.toThrow(/^unknown_terminal: /);
		await expect(main.writeUrl(`term://${unknown}`, "id")).rejects.toThrow(/unknown_terminal/);
	});
});

describe("a container session's record", () => {
	test("keeps the history and the final screen after closing and for a new omp process that resumes the conversation", async () => {
		const sessions = path.join(world.root, "sessions");
		const main = await plugin({ sessionManager: SessionManager.create(world.cwd, sessions) });
		await main.sessionManager.ensureOnDisk();
		const file = main.sessionManager.getSessionFile();
		if (file === undefined) throw new Error("the conversation has no session file");
		const { result } = await main.open({ input: "i=1; while [ $i -le 60 ]; do echo row-$i.; i=$((i+1)); done\n", yield_time_ms: 600 });
		expect(field(textOf(result), "log_path")).toStartWith(`${main.sessionManager.getArtifactsDir()}/`);
		const id = idOf(result);
		await main.write({ job_id: id, text: "echo last-$((40+2)); exit", enter: true, yield_time_ms: 3_000 });

		const check = async (reader: PluginInstance): Promise<void> => {
			const record = await reader.readUrl(`term://${id}`);
			expect(record).toContain("row-1.");
			expect(record).toContain("last-42");
			expect(record).toMatch(/closed: exited exit_code=0/);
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

	test("stays readable while omp runs when the conversation has no artifacts directory", async () => {
		const main = await plugin();
		expect(main.sessionManager.getArtifactsDir()).toBeNull();
		const { result } = await main.open();
		const id = idOf(result);
		expect(result.details).not.toHaveProperty("log_path", expect.any(String));
		await main.write({ job_id: id, text: "echo kept-$((40+2)); exit", enter: true, yield_time_ms: 3_000 });
		expect(await main.readUrl(`term://${id}`)).toContain("kept-42");
	});
});

describe("an open container session", () => {
	test("takes input, shows new output to a poll and returns its final screen as soon as it exits", async () => {
		const main = await plugin();
		const { result, pid } = await main.open({ input: "sleep 0.6; echo later-$((40+2))\n" });
		const id = idOf(result);
		expect(textOf(result)).not.toContain("later-42");
		const polled = await main.write({ job_id: id, yield_time_ms: 900 });
		expect(textOf(polled)).toContain("later-42");

		const started = Date.now();
		const exited = await main.write({ job_id: id, text: "echo bye-$((40+2)); exit", enter: true, yield_time_ms: 20_000 });
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(textOf(exited)).toContain("bye-42");
		expect(textOf(exited)).toContain("km always exits 0");
		expect(exited.details).toMatchObject({ transport: { status: "exited", km_exit_code: 0 } });
		expect(alive(pid)).toBe(false);
	});

	test("is one running row of the main agent that holds no run, and leaves no row to a subagent but a hidden anchor", async () => {
		const main = await plugin();
		const worker = await plugin({ agent: subagent("0-Rows"), jobs: main.jobs });
		const { pid } = await worker.open();
		const rows = main.jobs.getRunningJobs().filter((job) => job.process?.pids().includes(pid));
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ type: "extension", ownerId: "Main", holdsRun: false });
		expect(main.jobs.getRunningJobs({ ownerId: "0-Rows" })).toEqual([]);
	});

	test("answers that a container terminal has neither an exit wake nor a monitor", async () => {
		const main = await plugin();
		const id = idOf((await main.open()).result);
		await expect(main.writeUrl(`term://${id}/on_exit`, "wake")).rejects.toThrow(/exit wake|on_exit/i);
		await expect(main.writeUrl(`term://${id}/monitor`, "cancel")).rejects.toThrow(/monitor/i);
	});
});

describe("ending a km client that ignores SIGTERM", () => {
	const stubborn = async (instance: PluginInstance): Promise<OpenedSession> => {
		const opened = await instance.open({ input: IGNORE_TERM, yield_time_ms: 400 });
		expect(textOf(opened.result)).toContain("ignoring-42");
		return opened;
	};

	test("the kill address returns after the client is gone, with the final screen", async () => {
		const main = await plugin();
		const { result, pid } = await stubborn(main);
		const id = idOf(result);
		const killed = await main.writeUrl(`term://${id}/kill`, "");
		expect(alive(pid)).toBe(false);
		expect(killed.isError).not.toBe(true);
		expect(textOf(killed)).toContain("ignoring-42");
		expect(textOf(killed)).toContain("km always exits 0");
		expect(await main.readUrl(`term://${id}`)).toMatch(/closed: killed/);
	}, 10_000);

	test("cancelling its row from omp ends the client and shows the row cancelled", async () => {
		const main = await plugin();
		const { result, pid } = await stubborn(main);
		const row = main.jobs.getRunningJobs().find((job) => job.process?.pids().includes(pid));
		if (row === undefined) throw new Error("the session has no row");
		expect(main.jobs.cancel(row.id)).toBe(true);
		expect(await gone(pid)).toBe(true);
		expect(await waitFor(() => main.jobs.getJob(row.id)?.status === "cancelled", 1_000)).toBe(true);
		const id = idOf(result);
		expect(await waitFor(async () => /closed: killed/.test(await main.readUrl(`term://${id}`)), 1_000)).toBe(true);
	}, 10_000);

	test.each([
		["shutdown", { type: "session_shutdown" }],
		["a switch to a new conversation", { type: "session_switch", reason: "new", previousSessionFile: undefined }],
		["a fork", { type: "session_switch", reason: "fork", previousSessionFile: undefined }],
		["a branch", { type: "session_branch", reason: "branch", previousSessionFile: undefined }],
	] as const)("%s returns after the client is gone", async (_name, event) => {
		const main = await plugin();
		const { result, pid } = await stubborn(main);
		await main.emit(event);
		expect(alive(pid)).toBe(false);
		expect(await main.readUrl(`term://${idOf(result)}`)).toMatch(/closed with the conversation/);
	});

	test("a reload of the same session file keeps the session and its input", async () => {
		const main = await plugin({ sessionManager: SessionManager.create(world.cwd, path.join(world.root, "reload")) });
		const { result, pid } = await stubborn(main);
		await main.emit({ type: "session_switch", reason: "resume", previousSessionFile: main.sessionManager.getSessionFile() });
		expect(alive(pid)).toBe(true);
		const answered = await main.write({ job_id: idOf(result), text: "echo kept-$((40+2))", enter: true, yield_time_ms: 400 });
		expect(textOf(answered)).toContain("kept-42");
	});
});

describe("a km client that survives SIGKILL", () => {
	test("is reported by the kill address, stays usable and can be killed again", async () => {
		const main = await plugin();
		const { result, pid } = await main.open();
		const id = idOf(result);
		const signals = spyOn(ExecSession.prototype, "kill").mockImplementation(() => {});
		try {
			const survived = await main.writeUrl(`term://${id}/kill`, "");
			expect(signals.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
			expect(survived.isError).toBe(true);
			expect(textOf(survived)).toContain("still running after SIGKILL");
		} finally {
			signals.mockRestore();
		}
		expect(alive(pid)).toBe(true);
		const answered = await main.write({ job_id: id, text: "echo usable-$((40+2))", enter: true, yield_time_ms: 400 });
		expect(textOf(answered)).toContain("usable-42");
		expect(main.jobs.getRunningJobs().some((job) => job.process?.pids().includes(pid))).toBe(true);

		const killed = await main.writeUrl(`term://${id}/kill?signal=SIGKILL`, "");
		expect(killed.isError).not.toBe(true);
		expect(alive(pid)).toBe(false);
	}, 10_000);

	test("of a conversation switched away from fails the shutdown by name with its record open, and a later shutdown ends it", async () => {
		const main = await plugin();
		const { result, pid } = await main.open();
		const id = idOf(result);
		const signals = spyOn(ExecSession.prototype, "kill").mockImplementation(() => {});
		try {
			await main.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
			expect(main.notices.join("\n")).toContain(id);
			await expect(main.emit({ type: "session_shutdown" })).rejects.toThrow(id);
		} finally {
			signals.mockRestore();
		}
		expect(alive(pid)).toBe(true);
		expect(await main.readUrl(`term://${id}`)).toContain(`terminal ${id} of agent Main [open]`);

		await main.emit({ type: "session_shutdown" });
		expect(alive(pid)).toBe(false);
		expect(await main.readUrl(`term://${id}`)).toContain("[closed: ");
	});
});

describe("a call still preparing its container session", () => {
	test("opens nothing when the conversation is switched meanwhile", async () => {
		const main = await plugin();
		await main.open();
		await world.redeploy();
		const before = clientPids();
		const held = world.holdPreparation();
		const call = main.exec();
		const outcome = call.then(
			() => "opened",
			(error: unknown) => String(error),
		);
		await held.reached;
		await main.emit({ type: "session_switch", reason: "new", previousSessionFile: undefined });
		held.release();
		expect(await outcome).toContain("no container PTY was opened");
		expect(clientPids().filter((pid) => !before.includes(pid))).toEqual([]);
		expect((await main.open()).result).toMatchObject(RECREATING);
		expect((await main.open()).result).not.toMatchObject(RECREATING);
	});

	test("opens nothing when the agent's result is accepted meanwhile", async () => {
		const worker = await plugin({ agent: subagent("0-Preparing") });
		await worker.open();
		await world.redeploy();
		const held = world.holdPreparation();
		const outcome = worker.exec().then(
			() => "opened",
			(error: unknown) => String(error),
		);
		await held.reached;
		AgentRegistry.global().markResultAccepted("0-Preparing");
		held.release();
		expect(await outcome).toContain("no container PTY was opened");
		expect(await waitFor(() => clientPids().length === 0, 2_000)).toBe(true);
		expect((await (await plugin()).open()).result).toMatchObject(RECREATING);
	});

	test("opens nothing when the call is cancelled meanwhile", async () => {
		const main = await plugin();
		await main.open();
		await world.redeploy();
		const before = clientPids();
		const held = world.holdPreparation();
		const cancel = new AbortController();
		const outcome = main.exec({}, cancel.signal).then(
			() => "opened",
			(error: unknown) => String(error),
		);
		await held.reached;
		cancel.abort();
		held.release();
		expect(await outcome).toContain("cancelled before opening the PTY");
		expect(clientPids()).toEqual(before);
		expect((await main.open()).result).toMatchObject(RECREATING);
	});
});

describe("addresses", () => {
	test("term:// lists, reads, writes and kills container sessions, and cterm:// is an unknown scheme", async () => {
		const main = await plugin();
		const { result, pid } = await main.open();
		const router = InternalUrlRouter.instance();
		expect(router.getHandler("cterm")).toBeUndefined();
		await expect(main.readUrl("cterm://")).rejects.toThrow();
		await expect(main.writeUrl("cterm://1/kill", "")).rejects.toThrow();

		const id = idOf(result);
		expect(await main.readUrl("term://")).toMatch(new RegExp(`term://${id} .*agent=Main \\[open\\]`));
		const written = await main.writeUrl(`term://${id}`, "echo line-$((40+2))");
		expect(textOf(written)).toContain("line-42");
		expect(await main.readUrl(`term://${id}`)).toContain("line-42");
		await main.writeUrl(`term://${id}/kill?signal=SIGKILL`, "");
		expect(alive(pid)).toBe(false);
		expect(await main.readUrl("term://")).toMatch(new RegExp(`term://${id} .*\\[closed: killed`));
	}, 10_000);

	test("term:// is registered only inside a remote-build project and never taken from the plugin that holds it", async () => {
		const router = InternalUrlRouter.instance();
		await plugin({ cwd: world.root });
		expect(router.getHandler("term")).toBeUndefined();
		await plugin();
		expect(router.getHandler("term")).toBeDefined();
		await initializeTerminalUrls();
		const held = router.getHandler("term");
		await plugin();
		expect(router.getHandler("term")).toBe(held);
	});
});

describe("the limit of 64 open sessions", () => {
	test("refuses the 65th, leaves the 64 usable and opens one more after one ends", async () => {
		const main = await plugin();
		const results = await Promise.all(Array.from({ length: 64 }, () => main.exec()));
		const pids = clientPids();
		expect(pids).toHaveLength(64);

		await world.redeploy();
		await expect(main.exec()).rejects.toThrow(/64 open container sessions/);
		expect(clientPids()).toEqual(pids);
		const [oldest] = results;
		if (oldest === undefined) throw new Error("no session opened");
		const answered = await main.write({ job_id: idOf(oldest), text: "echo usable-$((40+2))", enter: true, yield_time_ms: 600 });
		expect(textOf(answered)).toContain("usable-42");

		await main.write({ job_id: idOf(oldest), text: "exit", enter: true, yield_time_ms: 3_000 });
		const reopened = await main.exec();
		expect(textOf(reopened)).toStartWith("[running]");
		expect(reopened).toMatchObject(RECREATING);
	}, 30_000);
});
