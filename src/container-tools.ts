import { constants } from "node:os";
import { resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { loadAgentHost, watchRun } from "omp-actual-terminal/src/agent-run.ts";
import type { CollectResult } from "omp-actual-terminal/src/collect.ts";
import { sanitizeOutputText } from "omp-actual-terminal/src/output-safety.ts";
import { requireBunRuntime } from "omp-actual-terminal/src/pty.ts";
import type { ExecSession } from "omp-actual-terminal/src/session.ts";
import { type RecordPlace, recordPlace } from "omp-actual-terminal/src/terminal-record.ts";
import { closedTerminal, openTerminal, refusedTerminal, type TerminalOperations } from "omp-actual-terminal/src/terminal-resource.ts";
import { initializeTerminalUrls } from "omp-actual-terminal/src/terminal-url.ts";
import { tr } from "../omomp-shared/i18n.ts";
import { omompTool, verbatim } from "../omomp-shared/tool-entry.ts";
import { ContainerSessions, type SessionsEnd } from "./container-sessions.ts";
import { hostJobRegistry, jobHostFor } from "./host-jobs.ts";
import { containerRunning, execTransport } from "./komodo.ts";
import { sessionHooks, toolLabel } from "./render.ts";
import { toolDescription, toolDocTopics } from "./tool-docs.ts";
import type { PreparedEnv } from "./types.ts";

const EXIT_NOTE =
	"km always exits 0; this is only the local transport's exit code. Read command exit codes from the container shell output, e.g. echo $? immediately after the command.";
const encoder = new TextEncoder();

const SPECIAL_KEYS = ["ctrl-c", "ctrl-d", "ctrl-z", "esc", "tab", "up", "down", "left", "right", "backspace", "delete"] as const;

type SpecialKey = (typeof SPECIAL_KEYS)[number];

const SPECIAL_KEY_BYTES: Readonly<Record<SpecialKey, string>> = {
	"ctrl-c": "\x03",
	"ctrl-d": "\x04",
	"ctrl-z": "\x1a",
	esc: "\x1b",
	tab: "\t",
	up: "\x1b[A",
	down: "\x1b[B",
	left: "\x1b[D",
	right: "\x1b[C",
	backspace: "\x7f",
	delete: "\x1b[3~",
};

const EXEC_YIELD_MS = 10_000;
const WRITE_YIELD_MS = 250;
const yieldSchema = z.number().int().min(250).max(30_000).optional();
const execSchema = z.object({
	input: verbatim(z.string().optional().describe("Optional initial shell input written verbatim (include trailing newline to execute).")),
	yield_time_ms: yieldSchema.describe(`Attachment window in milliseconds, not a command timeout; 250–30000, default ${EXEC_YIELD_MS}.`),
});
const writeSchema = z.object({
	job_id: z.string().describe("The random `job_id` your `container_exec` call returned."),
	text: verbatim(
		z.string().optional().describe("Verbatim UTF-8 text to write to stdin (no backslash escaping). Mutually exclusive with raw_base64."),
	),
	enter: z
		.boolean()
		.optional()
		.describe("Append Enter (\\r) after text/special_key, or send Enter alone. Mutually exclusive with raw_base64."),
	special_key: z
		.enum(SPECIAL_KEYS)
		.optional()
		.describe(
			"Control or navigation key (ctrl-c, ctrl-d, ctrl-z, esc, tab, up, down, left, right, backspace, delete). Mutually exclusive with raw_base64.",
		),
	raw_base64: z.string().optional().describe("Raw bytes encoded as base64. Mutually exclusive with text, enter, and special_key."),
	yield_time_ms: yieldSchema.describe(`Attachment window in milliseconds, not a command timeout; 250–30000, default ${WRITE_YIELD_MS}.`),
});

type TransportState =
	| { readonly status: "running" }
	| { readonly status: "exited"; readonly km_exit_code: number | null; readonly signal: NodeJS.Signals | null };

interface SessionDetails {
	readonly job_id: string;
	readonly terminal_url: string;
	readonly transport: TransportState;
	readonly output: string;
	readonly log_path: string | undefined;
	readonly cwd: string;
	readonly command: string;
	readonly output_bytes_total: number;
	readonly omitted_bytes: number;
	readonly truncated: boolean;
	readonly failure_message: string | null;
	readonly note: string;
}

function transportState(session: ExecSession): TransportState {
	return session.hasExited ? { status: "exited", km_exit_code: session.exitCode, signal: session.signal } : { status: "running" };
}

interface Observed {
	readonly text: string;
	readonly omittedBytes: number;
	readonly screen: "changed" | "unchanged";
	readonly historyMayBeTruncated: boolean;
}

function observed(collected: CollectResult): Observed {
	switch (collected.kind) {
		case "none":
			return { text: "", omittedBytes: 0, screen: "changed", historyMayBeTruncated: false };
		case "screen": {
			const observation = collected.observation;
			return observation.kind === "rendered"
				? { text: observation.text, omittedBytes: 0, screen: "changed", historyMayBeTruncated: observation.historyMayBeTruncated }
				: { text: "", omittedBytes: 0, screen: "unchanged", historyMayBeTruncated: false };
		}
		case "final-screen":
			return {
				text: collected.projection.screenLines.join("\n"),
				omittedBytes: 0,
				screen: "changed",
				historyMayBeTruncated: collected.projection.historyMayBeTruncated,
			};
	}
	return assertNever(collected);
}

function assertNever(value: never): never {
	throw new Error(`Unexpected collection result: ${String(value)}`);
}

function liveObserved(session: ExecSession): Observed {
	return { text: session.liveSnapshot()?.text ?? "", omittedBytes: 0, screen: "changed", historyMayBeTruncated: false };
}

function sessionResult(session: ExecSession, seen: Observed): AgentToolResult<SessionDetails> {
	const truncated = truncateTail(sanitizeOutputText(seen.text), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES });
	const details: SessionDetails = {
		job_id: session.id,
		terminal_url: `term://${session.id}`,
		transport: transportState(session),
		output: truncated.content,
		log_path: session.logPath,
		cwd: session.cwd,
		command: sanitizeOutputText(session.displayCommand),
		output_bytes_total: session.totalBytesSeen,
		omitted_bytes: seen.omittedBytes,
		truncated: truncated.truncated === true,
		failure_message: session.failureMessage,
		note: EXIT_NOTE,
	};
	const lines = [`[${details.transport.status}] job_id: ${details.job_id}`, `terminal_url: ${details.terminal_url}`];
	if (details.log_path !== undefined) lines.push(`log_path: ${details.log_path}`);
	lines.push(`note: ${EXIT_NOTE}`);
	if (details.transport.status === "exited") {
		lines.push(`km_exit_code: ${details.transport.km_exit_code}`, `signal: ${details.transport.signal ?? "none"}`);
	}
	if (session.failureMessage) lines.push(`failure: ${sanitizeOutputText(session.failureMessage)}`);
	if (seen.historyMayBeTruncated) {
		lines.push(`history: older scrolled-off lines are ${details.log_path === undefined ? "not kept" : `only in ${details.log_path}`}`);
	}
	lines.push("---", details.output || (seen.screen === "unchanged" ? "(screen unchanged since the last call)" : "(no output)"));
	if (truncated.truncated)
		lines.push(
			`\n[Output truncated to the last ${DEFAULT_MAX_LINES} lines / ${DEFAULT_MAX_BYTES} bytes. Full output: ${details.log_path ?? details.terminal_url}]`,
		);
	return { content: [{ type: "text", text: lines.join("\n") }], details };
}

function streamScreen(session: ExecSession, onUpdate: AgentToolUpdateCallback<SessionDetails>): { stop(): void } {
	let lastEmitAt = 0;
	let timer: NodeJS.Timeout | undefined;
	const emit = () => {
		lastEmitAt = Date.now();
		try {
			onUpdate(sessionResult(session, liveObserved(session)));
		} catch {
			// A transient UI update failure must not interrupt the session.
		}
	};
	const unsubscribe = session.onScreenChange(() => {
		if (timer !== undefined) return;
		const remaining = 250 - (Date.now() - lastEmitAt);
		if (remaining <= 0) {
			emit();
		} else {
			timer = setTimeout(() => {
				timer = undefined;
				emit();
			}, remaining);
		}
	});
	return {
		stop() {
			unsubscribe();
			clearTimeout(timer);
		},
	};
}

async function collectSession(
	session: ExecSession,
	yieldMs: number,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<SessionDetails> | undefined,
): Promise<AgentToolResult<SessionDetails>> {
	const stream = onUpdate ? streamScreen(session, onUpdate) : undefined;
	try {
		return sessionResult(session, observed(await session.collect({ deadlineMs: Date.now() + yieldMs, externalAbort: signal })));
	} finally {
		stream?.stop();
	}
}

function resolveWriteBytes(params: z.infer<typeof writeSchema>): Uint8Array | undefined {
	const hasText = params.text !== undefined;
	const hasEnter = params.enter === true;
	const hasSpecialKey = params.special_key !== undefined;
	const hasB64 = params.raw_base64 !== undefined;
	if (hasB64 && (hasText || hasEnter || hasSpecialKey)) {
		throw new Error("container_write_stdin: `raw_base64` cannot be combined with `text`, `enter`, or `special_key`.");
	}
	if (params.raw_base64 !== undefined) {
		const b64 = params.raw_base64.replace(/\s+/g, "");
		if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
			throw new Error("container_write_stdin: `raw_base64` is not valid base64.");
		}
		return new Uint8Array(Buffer.from(b64, "base64"));
	}
	if (!hasText && !hasSpecialKey && !hasEnter) return undefined;
	const combined =
		(params.text ?? "") + (params.special_key !== undefined ? SPECIAL_KEY_BYTES[params.special_key] : "") + (hasEnter ? "\r" : "");
	return encoder.encode(combined);
}

function sendRawBytes(session: ExecSession, bytes: Uint8Array | undefined): void {
	if (bytes && bytes.length > 0 && !session.write(bytes)) {
		throw new Error(`Container session ${session.id} no longer accepts input; nothing was sent. Read term://${session.id} for its screen.`);
	}
}

function isSignal(name: string): name is NodeJS.Signals {
	return name in constants.signals;
}

function killSignal(raw: string | undefined): NodeJS.Signals {
	if (!raw) return "SIGTERM";
	const upper = raw.toUpperCase();
	const name = upper.startsWith("SIG") ? upper : `SIG${upper}`;
	if (!isSignal(name)) throw new Error(`unknown signal "${raw}" (use SIGTERM, SIGINT, SIGKILL, …)`);
	return name;
}

function resultText(result: AgentToolResult<SessionDetails>): string {
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

function terminalOperations(sessions: ContainerSessions, session: ExecSession): TerminalOperations {
	const { id } = session;
	const requireOpen = (): void => {
		if (sessions.get(id) !== session) throw closedTerminal(id);
	};
	return {
		writeStdin: async (content, _toolCallId, signal) => {
			requireOpen();
			sendRawBytes(session, encoder.encode(/[\r\n]$/.test(content) ? content : `${content}\r`));
			return { text: resultText(await collectSession(session, WRITE_YIELD_MS, signal, undefined)), isError: false };
		},
		kill: async (rawSignal) => {
			requireOpen();
			const killed = await sessions.kill(session, killSignal(rawSignal));
			const text = resultText(await collectSession(session, 0, undefined, undefined));
			if (killed) return { text, killed };
			return {
				text: `Container session ${id}: its km client is still running after SIGKILL. The session stays open; write term://${id}/kill to try again.\n${text}`,
				killed,
			};
		},
		setOnExit: () => {
			throw new Error(`Container terminal ${id} has no exit wake; poll it with container_write_stdin or read term://${id}.`);
		},
		cancelMonitor: () => {
			throw new Error(`Container terminal ${id} has no monitor to cancel; poll it with container_write_stdin or read term://${id}.`);
		},
	};
}

function conversationRecords(ctx: ExtensionContext): RecordPlace {
	return recordPlace(ctx.sessionManager.getArtifactsDir(), ctx.localProtocolOptions?.getSessionId?.() ?? "");
}

function survivorsMessage(survivors: readonly ExecSession[]): string {
	const ids = survivors.map((session) => session.id).join(", ");
	return tr(
		`remote-build: the km client of container session ${ids} is still running after SIGKILL`,
		`remote-build：容器会话 ${ids} 的 km 客户端在 SIGKILL 后仍在运行`,
	);
}

export async function ensureTerminalUrls(): Promise<void> {
	if (InternalUrlRouter.instance().getHandler("term") === undefined) await initializeTerminalUrls();
}

export function registerContainerTools(pi: ExtensionAPI, ensureEnv: (cwd: string) => Promise<PreparedEnv>): void {
	const endings = new Set<Promise<void>>();
	const replaced = new Set<ContainerSessions>();
	let ui: ExtensionContext["ui"] | undefined;
	let unwatchRun: (() => void) | undefined;
	const runEnded = (sessions: ContainerSessions): void => {
		if (sessions === current) replaceSessions({ kind: "run_ended" });
	};
	let current = new ContainerSessions(runEnded);
	const replaceSessions = (cause: SessionsEnd): void => {
		const previous = current;
		current = new ContainerSessions(runEnded);
		replaced.add(previous);
		const ending = previous.end(cause).then((survivors) => {
			if (survivors.length === 0) replaced.delete(previous);
			else ui?.notify(survivorsMessage(survivors), "warning");
		});
		endings.add(ending);
		void ending.finally(() => endings.delete(ending));
	};

	const unreachableSession = async (ctx: ExtensionContext, id: string): Promise<Error> => {
		const closing = [current, ...replaced].some((sessions) => sessions.isClosing(id));
		if (!closing && openTerminal(id)?.agentId === ctx.agent.id) {
			return new Error(`Terminal ${id} is open, but it is not a session container_write_stdin can reach; write to term://${id} instead.`);
		}
		return refusedTerminal(conversationRecords(ctx), id, ctx.agent.id);
	};

	pi.on("session_start", async (_event, ctx) => {
		ui = ctx.ui;
		unwatchRun?.();
		unwatchRun = undefined;
		replaceSessions({ kind: "conversation_ended" });
		if (ctx.agent.kind === "sub") {
			const agentHost = await loadAgentHost();
			const jobHost = jobHostFor(hostJobRegistry(), ctx);
			unwatchRun = watchRun(agentHost, jobHost.kind === "found" ? jobHost.manager : undefined, ctx.agent.id, () =>
				replaceSessions({ kind: "run_ended" }),
			);
		}
		await Promise.all(endings);
	});

	const endConversation = async (ctx: ExtensionContext): Promise<void> => {
		ui = ctx.ui;
		replaceSessions({ kind: "conversation_ended" });
		await Promise.all(endings);
	};
	pi.on("session_switch", async (event, ctx) => {
		const previous = event.previousSessionFile;
		const file = ctx.sessionManager.getSessionFile();
		const reloaded = event.reason === "resume" && previous !== undefined && file !== undefined && resolve(previous) === resolve(file);
		if (!reloaded) await endConversation(ctx);
	});
	pi.on("session_branch", async (_event, ctx) => endConversation(ctx));

	pi.on("session_shutdown", async (_event, ctx) => {
		unwatchRun?.();
		unwatchRun = undefined;
		const cause: SessionsEnd = ctx.agent.kind === "sub" ? { kind: "run_ended" } : { kind: "conversation_ended" };
		const survivors = (await Promise.all([current, ...replaced].map((sessions) => sessions.end(cause)))).flat();
		if (survivors.length > 0) throw new Error(survivorsMessage(survivors));
	});

	const execTool = {
		name: "container_exec",
		loadMode: "essential" as const,
		defaultInactive: true,
		label: toolLabel("container_exec"),
		description: toolDescription("container_exec"),
		docTopics: () => toolDocTopics("container_exec"),
		parameters: execSchema,
		...sessionHooks("container_exec"),
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const sessions = current;
			const params = execSchema.parse(rawParams);
			const env = await ensureEnv(ctx.cwd);
			try {
				requireBunRuntime();
			} catch (error) {
				throw new Error(`Container PTY unavailable: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (!(await containerRunning(env.host, env.container))) {
				throw new Error(`Container ${env.container} is not running. Call remote_env_init to prepare this worktree's environment.`);
			}
			const jobHost = jobHostFor(hostJobRegistry(), ctx);
			if (jobHost.kind === "missing") {
				throw new Error(
					`Container PTY unavailable: every container session is an omp job, and omp's agent registry gives this session no job manager (${jobHost.reason}).`,
				);
			}
			const transport = await execTransport(env.host, env.container, env.config.shell);
			const agentHost = await loadAgentHost();
			if (signal?.aborted) throw new Error("Container exec was cancelled before opening the PTY.");
			const { session, job } = sessions.open(agentHost, jobHost.manager, {
				agent: ctx.agent,
				title: tr(`Container ${env.container}`, `容器 ${env.container}`),
				command: transport.argv,
				shell: env.config.shell,
				cwd: env.root,
				env: { ...process.env, ...transport.env },
				records: () => conversationRecords(ctx),
			});
			session.operatedBy(terminalOperations(sessions, session));
			try {
				sendRawBytes(session, params.input !== undefined ? encoder.encode(params.input) : undefined);
				return await collectSession(session, params.yield_time_ms ?? EXEC_YIELD_MS, signal, onUpdate);
			} finally {
				if (session.hasExited) job.release();
				else job.background();
			}
		},
	} satisfies ToolDefinition<typeof execSchema> & { docTopics(): Readonly<Record<string, string>> };
	pi.registerTool(omompTool(execTool));

	const writeTool = {
		name: "container_write_stdin",
		loadMode: "essential" as const,
		defaultInactive: true,
		label: toolLabel("container_write_stdin"),
		description: toolDescription("container_write_stdin"),
		docTopics: () => toolDocTopics("container_write_stdin"),
		parameters: writeSchema,
		...sessionHooks("container_write_stdin"),
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = writeSchema.parse(rawParams);
			const bytes = resolveWriteBytes(params);
			const session = current.get(params.job_id);
			if (session === undefined) throw await unreachableSession(ctx, params.job_id);
			sendRawBytes(session, bytes);
			return collectSession(session, params.yield_time_ms ?? WRITE_YIELD_MS, signal, onUpdate);
		},
	} satisfies ToolDefinition<typeof writeSchema> & { docTopics(): Readonly<Record<string, string>> };
	pi.registerTool(omompTool(writeTool));
}
