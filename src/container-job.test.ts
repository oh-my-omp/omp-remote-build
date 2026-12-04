import { afterEach, expect, test } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { type ContainerExit, ContainerJob, type ContainerJobSpec } from "./container-job.ts";

const OWNER = "Main";
const NATURAL: ContainerExit = { exitCode: 0, signal: null, failureMessage: null };

const managers: AsyncJobManager[] = [];

afterEach(async () => {
	await Promise.all(managers.splice(0).map((manager) => manager.dispose({ timeoutMs: 1_000 })));
});

function manager(): AsyncJobManager {
	const created = new AsyncJobManager({ retentionMs: 60_000 });
	managers.push(created);
	return created;
}

interface Probe {
	readonly spec: ContainerJobSpec;
	readonly cancelled: () => number;
	setScreen(text: string): void;
}

function probe(): Probe {
	let screen = "";
	let cancelled = 0;
	return {
		spec: {
			label: "Container builder",
			command: "km exec --server s1 builder bash",
			cwd: "/work/repo",
			pids: () => [4242],
			cancelled: () => {
				cancelled += 1;
			},
			screen: () => ({ text: screen }),
			settledScreen: async () => ({ text: screen }),
		},
		cancelled: () => cancelled,
		setScreen(text) {
			screen = text;
		},
	};
}

function progressOf(jobs: AsyncJobManager, id: string, expected: string): Promise<string | undefined> {
	const reached = Promise.withResolvers<string | undefined>();
	const stop = jobs.onJobsChanged(() => {
		if (jobs.getJob(id)?.progressText === expected) reached.resolve(expected);
	}, [id]);
	return reached.promise.finally(stop);
}

async function settled(jobs: AsyncJobManager): Promise<void> {
	expect(await jobs.waitForOwnerJobs(OWNER, { timeoutMs: 2_000 })).toBe(true);
}

test("an open container session is a running bash job of the root agent with its command and directory", () => {
	const jobs = manager();
	const job = ContainerJob.open({ manager: jobs, ownerId: OWNER }, probe().spec);
	const row = jobs.getJob(job.id);
	expect(row?.status).toBe("running");
	expect(row?.type).toBe("bash");
	expect(row?.label).toBe("Container builder");
	expect(row?.ownerId).toBe(OWNER);
	expect(row?.process?.command).toBe("km exec --server s1 builder bash");
	expect(row?.process?.cwd).toBe("/work/repo");
	expect(row?.process?.pids()).toEqual([4242]);
	expect(jobs.getRunningJobs({ ownerId: OWNER }).map((running) => running.id)).toEqual([job.id]);
});

test("a changed container screen becomes the job's progress", async () => {
	const jobs = manager();
	const session = probe();
	const job = ContainerJob.open({ manager: jobs, ownerId: OWNER }, session.spec);
	session.setScreen("$ make\nbuilding\n\n");
	const reported = progressOf(jobs, job.id, "$ make\nbuilding");
	job.screenChanged();
	expect(await reported).toBe("$ make\nbuilding");
});

test("a session whose transport exits cleanly completes its job with the final screen", async () => {
	const jobs = manager();
	const session = probe();
	const job = ContainerJob.open({ manager: jobs, ownerId: OWNER }, session.spec);
	session.setScreen("done");
	job.returned(NATURAL);
	await settled(jobs);
	const row = jobs.getJob(job.id);
	expect(row?.status).toBe("completed");
	expect(row?.resultText).toBe("done\n\ncontainer session ended");
});

test("a transport that exits with a non-zero code, a signal or a failure fails its job with the reason", async () => {
	const jobs = manager();
	const cases: readonly [ContainerExit, string][] = [
		[{ exitCode: 1, signal: null, failureMessage: null }, "km exit code 1"],
		[{ exitCode: null, signal: "SIGHUP", failureMessage: null }, "signal SIGHUP"],
		[{ exitCode: null, signal: null, failureMessage: "pty closed" }, "pty closed"],
	];
	const opened = cases.map(([exit, reason]) => ({ job: ContainerJob.open({ manager: jobs, ownerId: OWNER }, probe().spec), exit, reason }));
	for (const { job, exit } of opened) job.returned(exit);
	await settled(jobs);
	for (const { job, reason } of opened) {
		const row = jobs.getJob(job.id);
		expect(row?.status).toBe("failed");
		expect(row?.errorText).toBe(`container session ended abnormally (${reason})`);
	}
});

test("a session the plugin ends shows its job cancelled without asking the plugin to end it again", async () => {
	const jobs = manager();
	const session = probe();
	const job = ContainerJob.open({ manager: jobs, ownerId: OWNER }, session.spec);
	job.cancel();
	job.returned({ exitCode: null, signal: "SIGKILL", failureMessage: null });
	await settled(jobs);
	expect(jobs.getJob(job.id)?.status).toBe("cancelled");
	expect(session.cancelled()).toBe(0);
});

test("a session that survives the plugin's end keeps its job running and settles on its real exit", async () => {
	const jobs = manager();
	const job = ContainerJob.open({ manager: jobs, ownerId: OWNER }, probe().spec);
	job.cancel();
	job.killFailed();
	expect(jobs.getJob(job.id)?.status).toBe("running");
	job.returned({ exitCode: 2, signal: null, failureMessage: null });
	await settled(jobs);
	expect(jobs.getJob(job.id)?.status).toBe("failed");
});

test("cancelling the job from omp asks the plugin to end the session once and shows it cancelled", async () => {
	const jobs = manager();
	const session = probe();
	const job = ContainerJob.open({ manager: jobs, ownerId: OWNER }, session.spec);
	expect(jobs.cancel(job.id)).toBe(true);
	expect(session.cancelled()).toBe(1);
	job.returned({ exitCode: null, signal: "SIGTERM", failureMessage: null });
	await settled(jobs);
	expect(jobs.getJob(job.id)?.status).toBe("cancelled");
	expect(session.cancelled()).toBe(1);
});
