import { afterEach, expect, test } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { type ContainerExit, ContainerJob, type ContainerJobSpec } from "./container-job.ts";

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

function backgrounded(jobs: AsyncJobManager, spec: ContainerJobSpec): ContainerJob {
	const job = ContainerJob.open(jobs, spec);
	job.background();
	return job;
}

async function settled(jobs: AsyncJobManager, job: ContainerJob): Promise<void> {
	await jobs.getJob(job.id)?.promise;
}

test("a container session is listed under the main agent once its opening call returns, without holding a run", () => {
	const jobs = manager();
	const job = ContainerJob.open(jobs, probe().spec);
	expect(jobs.getAllJobs()).toEqual([]);
	job.background();
	const [row, ...rest] = jobs.getRunningJobs({ ownerId: "Main" });
	expect(rest).toEqual([]);
	expect(row).toMatchObject({ id: job.id, type: "extension", label: "Container builder", holdsRun: false });
	expect(row?.process?.command).toBe("km exec --server s1 builder bash");
	expect(row?.process?.cwd).toBe("/work/repo");
	expect(row?.process?.pids()).toEqual([4242]);
});

test("a session that ended while its opening call waited leaves no row, and one that ends later is never delivered", async () => {
	const jobs = manager();
	const short = ContainerJob.open(jobs, probe().spec);
	const settledShort = settled(jobs, short);
	short.returned(NATURAL);
	short.release();
	await settledShort;
	expect(jobs.getJob(short.id)).toBeUndefined();

	const long = backgrounded(jobs, probe().spec);
	long.returned(NATURAL);
	await settled(jobs, long);
	expect(jobs.getJob(long.id)?.status).toBe("completed");
	expect(jobs.hasPendingDeliveries()).toBe(false);
});

test("a changed container screen becomes the job's progress", async () => {
	const jobs = manager();
	const session = probe();
	const job = backgrounded(jobs, session.spec);
	session.setScreen("$ make\nbuilding\n\n");
	const reported = progressOf(jobs, job.id, "$ make\nbuilding");
	job.screenChanged();
	expect(await reported).toBe("$ make\nbuilding");
});

test("a session whose transport exits cleanly completes its job with the final screen", async () => {
	const jobs = manager();
	const session = probe();
	const job = backgrounded(jobs, session.spec);
	session.setScreen("done");
	job.returned(NATURAL);
	await settled(jobs, job);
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
	for (const [exit, reason] of cases) {
		const job = backgrounded(jobs, probe().spec);
		job.returned(exit);
		await settled(jobs, job);
		const row = jobs.getJob(job.id);
		expect(row?.status).toBe("failed");
		expect(row?.errorText).toBe(`container session ended abnormally (${reason})`);
	}
});

test("a session the plugin ends shows its job cancelled without asking the plugin to end it again", async () => {
	const jobs = manager();
	const session = probe();
	const job = backgrounded(jobs, session.spec);
	job.cancel();
	job.returned({ exitCode: null, signal: "SIGKILL", failureMessage: null });
	await settled(jobs, job);
	expect(jobs.getJob(job.id)?.status).toBe("cancelled");
	expect(session.cancelled()).toBe(0);
});

test("a session that survives the plugin's end keeps its job running and settles on its real exit", async () => {
	const jobs = manager();
	const job = backgrounded(jobs, probe().spec);
	job.cancel();
	job.killFailed();
	expect(jobs.getJob(job.id)?.status).toBe("running");
	job.returned({ exitCode: 2, signal: null, failureMessage: null });
	await settled(jobs, job);
	expect(jobs.getJob(job.id)?.status).toBe("failed");
});

test("cancelling the job from omp asks the plugin to end the session once and shows it cancelled", async () => {
	const jobs = manager();
	const session = probe();
	const job = backgrounded(jobs, session.spec);
	expect(jobs.cancel(job.id)).toBe(true);
	expect(session.cancelled()).toBe(1);
	job.returned({ exitCode: null, signal: "SIGTERM", failureMessage: null });
	await settled(jobs, job);
	expect(jobs.getJob(job.id)?.status).toBe("cancelled");
	expect(session.cancelled()).toBe(1);
});
