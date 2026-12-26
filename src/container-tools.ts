import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { terminalOpener } from "omp-actual-terminal/src/terminal-opener.ts";
import { tr } from "../omomp-shared/i18n.ts";
import { omompTool, verbatim } from "../omomp-shared/tool-entry.ts";
import { containerTarget, containerTerminal } from "./container-command.ts";
import { containerRunning } from "./komodo.ts";
import { execHooks, toolLabel } from "./render.ts";
import { toolDescription, toolDocTopics } from "./tool-docs.ts";
import type { PreparedEnv } from "./types.ts";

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
			const target = containerTarget(env);
			const terminal = await opener.open(
				{
					command: containerTerminal(target, crypto.randomUUID()),
					displayCommand: `ssh ${target.ssh} docker exec -it ${target.container} ${target.shell}`,
					title: tr(`Container ${env.container}`, `容器 ${env.container}`),
					shell: target.shell,
					cwd: env.root,
					env: process.env,
					cols: 120,
					rows: 30,
				},
				signal,
			);
			return terminal.observe({ input: params.input, yieldTimeMs: params.yield_time_ms, signal, onUpdate });
		},
	} satisfies ToolDefinition<typeof execSchema> & { docTopics(): Readonly<Record<string, string>> };
	pi.registerTool(omompTool(execTool));
}
