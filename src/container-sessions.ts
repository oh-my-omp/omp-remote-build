import type { ExtensionAgentIdentity } from "@oh-my-pi/pi-coding-agent";
import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { type AgentHost, RunAnchor, runOpen } from "omp-actual-terminal/src/agent-run.ts";
import { waitForExitOrDeadline } from "omp-actual-terminal/src/long-wait.ts";
import { ExecSession } from "omp-actual-terminal/src/session.ts";
import { SessionStore } from "omp-actual-terminal/src/session-store.ts";
import type { RecordCause, RecordPlace } from "omp-actual-terminal/src/terminal-record.ts";
import { ContainerJob } from "./container-job.ts";
import type { ExecTransport } from "./komodo.ts";

const MAX_SESSIONS = 64;
const TERM_GRACE_MS = 2_000;
const KILL_GRACE_MS = 500;

export type SessionsEnd = Extract<RecordCause, { kind: "conversation_ended" | "run_ended" }>;

export interface ContainerLaunch {
	readonly agent: ExtensionAgentIdentity;
	readonly title: string;
	readonly transport: Pick<ExecTransport, "command" | "started">;
	readonly shell: string;
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly records: () => RecordPlace;
}

export interface OpenedSession {
	readonly session: ExecSession;
	readonly job: ContainerJob;
}

function openFailure(reason: string): Error {
	return new Error(`Could not open container PTY: ${reason}`);
}

export class ContainerSessions {
	private readonly store = new SessionStore();
	private readonly jobs = new Map<string, ContainerJob>();
	private anchor: RunAnchor | undefined;
	private ended = false;

	constructor(private readonly runEnded: (sessions: ContainerSessions) => void) {
		this.store.subscribe(() => this.releaseIdleAnchor());
	}

	get(id: string): ExecSession | undefined {
		return this.store.get(id);
	}

	isClosing(id: string): boolean {
		return this.store.closing().some((session) => session.id === id);
	}

	open(agentHost: AgentHost, jobs: AsyncJobManagerApi, launch: ContainerLaunch): OpenedSession {
		const { agent } = launch;
		if (this.ended || (agent.kind === "sub" && !runOpen(agentHost, agent.id))) {
			throw new Error("Container exec: this agent's run has ended; no container PTY was opened.");
		}
		if (this.store.size >= MAX_SESSIONS) {
			throw new Error(
				`Container session limit reached: this agent has ${MAX_SESSIONS} open container sessions, the most it can have. End one with write term://<job_id>/kill first; read term:// lists them.`,
			);
		}
		const command = launch.transport.command();
		let spawned: ExecSession | undefined;
		let job: ContainerJob;
		try {
			if (agent.kind === "sub") {
				this.anchor ??= new RunAnchor(jobs, agent.id, () => this.runEnded(this));
				this.anchor.hold();
			}
			job = ContainerJob.open(jobs, {
				label: launch.title,
				command: command.join(" "),
				cwd: launch.cwd,
				pids: () => (spawned !== undefined && !spawned.hasExited && spawned.pid !== undefined ? [spawned.pid] : []),
				cancelled: () => {
					if (spawned !== undefined) void this.kill(spawned, "SIGTERM");
				},
				screen: () => spawned?.liveSnapshot(),
				settledScreen: async () => {
					const collected = await spawned?.collect({ deadlineMs: Date.now() });
					return collected?.kind === "final-screen" ? { text: collected.projection.screenLines.join("\n") } : undefined;
				},
			});
		} catch (error) {
			this.releaseIdleAnchor();
			throw openFailure(error instanceof Error ? error.message : String(error));
		}
		const session = ExecSession.spawn({
			command,
			shell: launch.shell,
			title: launch.title,
			cwd: launch.cwd,
			env: launch.env,
			cols: 120,
			rows: 30,
			agentId: agent.id,
			records: launch.records,
		});
		spawned = session;
		if (session.hasExited) {
			job.release();
			job.returned(session);
			this.releaseIdleAnchor();
			throw openFailure(session.failureMessage ?? "the km client did not start");
		}
		launch.transport.started();
		this.jobs.set(session.id, job);
		session.onScreenChange(() => job.screenChanged());
		session.onExit(() => {
			this.jobs.delete(session.id);
			job.returned(session);
		});
		this.store.insert(session);
		return { session, job };
	}

	async kill(session: ExecSession, signal: NodeJS.Signals): Promise<boolean> {
		const job = this.jobs.get(session.id);
		job?.cancel();
		session.noteEnd({ kind: "killed" });
		session.kill(signal);
		await waitForExitOrDeadline({ exited: session.exited, durationMs: TERM_GRACE_MS });
		if (!session.hasExited) {
			session.kill("SIGKILL");
			await waitForExitOrDeadline({ exited: session.exited, durationMs: KILL_GRACE_MS });
		}
		if (!session.hasExited) job?.killFailed();
		return session.hasExited;
	}

	async end(cause: SessionsEnd): Promise<readonly ExecSession[]> {
		this.ended = true;
		const closing = this.store.closing();
		const open = this.store.values();
		for (const session of open) {
			session.noteEnd(cause);
			this.jobs.get(session.id)?.cancel();
			session.kill("SIGKILL");
		}
		await Promise.all(open.map((session) => waitForExitOrDeadline({ exited: session.exited, durationMs: KILL_GRACE_MS })));
		const survivors = open.filter((session) => !session.hasExited);
		for (const session of survivors) this.jobs.get(session.id)?.killFailed();
		await Promise.all([...closing, ...open.filter((session) => session.hasExited)].map((session) => session.release()));
		this.anchor?.release();
		return survivors;
	}

	private releaseIdleAnchor(): void {
		if (this.store.size === 0) this.anchor?.release();
	}
}
