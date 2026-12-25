import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { terminalOpener } from "omp-actual-terminal/src/terminal-opener.ts";
import { tr } from "../omomp-shared/i18n.ts";
import { omompTool, verbatim } from "../omomp-shared/tool-entry.ts";
import { containerRunning, execTransport } from "./komodo.ts";
import { execHooks, toolLabel } from "./render.ts";
import { toolDescription, toolDocTopics } from "./tool-docs.ts";
import type { PreparedEnv } from "./types.ts";

const EXIT_NOTE =
	"km always exits 0; this is only the local transport's exit code. Read command exit codes from the container shell output, e.g. echo $? immediately after the command.";

const execSchema = z.object({
	input: verbatim(z.string().optional().describe("Optional initial shell input written verbatim (include trailing newline to execute).")),
	yield_time_ms: z
		.number()
		.int()
		.min(250)
		.max(30_000)
		.optional()
		.describe("Attachment window in milliseconds, not a command timeout; 250–30000, default 10000."),
});

export function registerContainerTools(pi: ExtensionAPI, ensureEnv: (cwd: string) => Promise<PreparedEnv>): void {
	const execTool = {
		name: "container_exec",
		loadMode: "essential" as const,
		defaultInactive: true,
		label: toolLabel("container_exec"),
		description: toolDescription("container_exec"),
		docTopics: () => toolDocTopics("container_exec"),
		parameters: execSchema,
		...execHooks(),
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = execSchema.parse(rawParams);
			const opener = terminalOpener(ctx);
			if (opener === undefined) {
				throw new Error(
					"container_exec needs the omp-actual-terminal plugin, which is not loaded for this agent. Install or enable omp-actual-terminal, then restart omp.",
				);
			}
			const env = await ensureEnv(ctx.cwd);
			if (!(await containerRunning(env.host, env.container))) {
				throw new Error(`Container ${env.container} is not running. Call remote_env_init to prepare this worktree's environment.`);
			}
			const transport = await execTransport(env.host, env.container, env.config.shell);
			const terminal = await transport.open((command) =>
				opener.open(
					{
						command,
						displayCommand: command.join(" "),
						title: tr(`Container ${env.container}`, `容器 ${env.container}`),
						shell: env.config.shell,
						cwd: env.root,
						env: { ...process.env, ...transport.env },
						cols: 120,
						rows: 30,
					},
					signal,
				),
			);
			const result = await terminal.observe({ input: params.input, yieldTimeMs: params.yield_time_ms, signal, onUpdate });
			return { ...result, content: [...result.content, { type: "text" as const, text: `note: ${EXIT_NOTE}` }] };
		},
	} satisfies ToolDefinition<typeof execSchema> & { docTopics(): Readonly<Record<string, string>> };
	pi.registerTool(omompTool(execTool));
}
