import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { sanitizeOutputText } from "omp-actual-terminal/src/output-safety.ts";

const SCREEN_REPORT_MS = 500;

type ContainerJobs = Pick<
	AsyncJobManagerApi,
	"register" | "acknowledgeDeliveries" | "cancel" | "backgroundJob" | "releaseForegroundJob" | "watchJobs" | "unwatchJobs"
>;

export interface ContainerScreen {
	readonly text: string;
}

export interface ContainerJobSpec {
	readonly label: string;
	readonly command: string;
	readonly cwd: string;
	readonly pids: () => readonly number[];
	readonly cancelled: () => void;
	readonly screen: () => ContainerScreen | undefined;
	readonly settledScreen: () => Promise<ContainerScreen | undefined>;
}

export interface ContainerExit {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly failureMessage: string | null;
}

type JobEnd = { readonly kind: "completed" } | { readonly kind: "failed"; readonly reason: string };

type JobState =
	| { readonly kind: "running"; readonly settle: (end: JobEnd) => void }
	| { readonly kind: "ended_by_plugin"; readonly settle: (end: JobEnd) => void }
	| { readonly kind: "settled" };

type ReportProgress = (text: string) => Promise<void>;

export function screenText(screen: ContainerScreen | undefined): string {
	if (screen === undefined) return "";
	const lines = screen.text.split("\n").map((line) => sanitizeOutputText(line).trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines.join("\n");
}

function withScreen(screen: string, ending: string): string {
	return screen === "" ? ending : `${screen}\n\n${ending}`;
}

function naturalEnd(exit: ContainerExit): JobEnd {
	if (exit.failureMessage !== null) return { kind: "failed", reason: sanitizeOutputText(exit.failureMessage) };
	if (exit.signal !== null) return { kind: "failed", reason: `signal ${exit.signal}` };
	if (exit.exitCode !== null && exit.exitCode !== 0) return { kind: "failed", reason: `km exit code ${exit.exitCode}` };
	return { kind: "completed" };
}

export class ContainerJob {
	private state: JobState;
	private reportTimer: NodeJS.Timeout | undefined;
	private reported = "";

	private constructor(
		readonly id: string,
		private readonly manager: ContainerJobs,
		settle: (end: JobEnd) => void,
		private readonly report: () => ReportProgress | undefined,
		private readonly screen: () => ContainerScreen | undefined,
	) {
		this.state = { kind: "running", settle };
	}

	static open(manager: ContainerJobs, spec: ContainerJobSpec): ContainerJob {
		const ended = Promise.withResolvers<JobEnd>();
		let job: ContainerJob | undefined;
		let report: ReportProgress | undefined;
		const id = manager.register(
			"extension",
			spec.label,
			async ({ signal, reportProgress }) => {
				report = (text) => reportProgress(text);
				const onAbort = (): void => {
					if (job?.state.kind !== "running") return;
					job.cancel();
					spec.cancelled();
				};
				if (signal.aborted) onAbort();
				else signal.addEventListener("abort", onAbort, { once: true });
				const end = await ended.promise;
				const screen = screenText(await spec.settledScreen());
				const text =
					end.kind === "completed"
						? withScreen(screen, "container session ended")
						: withScreen(screen, `container session ended abnormally (${end.reason})`);
				await reportProgress(text);
				if (end.kind === "failed") throw new Error(text);
				return text;
			},
			{
				ownerId: MAIN_AGENT_ID,
				holdsRun: false,
				process: { command: spec.command, cwd: spec.cwd, pids: spec.pids },
				foreground: true,
			},
		);
		job = new ContainerJob(id, manager, ended.resolve, () => report, spec.screen);
		return job;
	}

	background(): void {
		this.manager.watchJobs([this.id]);
		try {
			this.manager.backgroundJob(this.id);
			this.manager.acknowledgeDeliveries([this.id]);
		} finally {
			this.manager.unwatchJobs([this.id]);
		}
	}

	release(): void {
		this.manager.releaseForegroundJob(this.id);
	}

	screenChanged(): void {
		if (this.state.kind === "settled" || this.reportTimer !== undefined) return;
		this.reportTimer = setTimeout(() => {
			this.reportTimer = undefined;
			if (this.state.kind === "settled") return;
			const text = screenText(this.screen());
			if (text === this.reported) return;
			this.reported = text;
			void this.report()?.(text);
		}, SCREEN_REPORT_MS);
		this.reportTimer.unref?.();
	}

	cancel(): void {
		if (this.state.kind !== "running") return;
		this.state = { kind: "ended_by_plugin", settle: this.state.settle };
	}

	killFailed(): void {
		if (this.state.kind !== "ended_by_plugin") return;
		this.state = { kind: "running", settle: this.state.settle };
	}

	returned(exit: ContainerExit): void {
		if (this.state.kind === "settled") return;
		const endedByPlugin = this.state.kind === "ended_by_plugin";
		const settle = this.state.settle;
		this.state = { kind: "settled" };
		clearTimeout(this.reportTimer);
		this.reportTimer = undefined;
		if (endedByPlugin) {
			this.manager.cancel(this.id);
			settle({ kind: "completed" });
			return;
		}
		settle(naturalEnd(exit));
	}
}
