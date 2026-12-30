import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { tr } from "../omomp-shared/i18n.ts";
import { BASE_IMAGE } from "./project.ts";
import { field, lineValue, type Report } from "./report.ts";
import type { PreparedEnv } from "./types.ts";

export const PREPARER_AGENT_NAME = "remote-env-preparer";

const reportSchema = z.object({
	result: z
		.enum(["success", "partial", "failed"])
		.describe(
			"success: build and tests exit 0; partial: the environment is usable, but a command did not pass for a reason outside it; failed: there is no usable environment",
		),
	not_passed: z
		.array(
			z.object({
				command: z.string().describe("the project command, one line"),
				exit_code: z.number().int().describe("the exit code it ended with"),
				reason: z.string().describe("why it did not pass, with the decisive output, one line"),
			}),
		)
		.describe("every command that did not pass in the final container; empty for success"),
	toolchain: z.string().describe("languages and versions"),
	packages: z.string().describe("official: <list>; aur -bin: <list>; compiled from source: <package: reason> | none"),
	bootstrap: z.string().describe("the bootstrap command you passed, or none"),
	verified: z
		.array(z.string())
		.describe("one entry per command run in the final container: `<command>` -> exit <code> (<one-line observation>)"),
	how_to: z.string().describe("build: <command>; test: <command>; run: <command> (n/a when not applicable)"),
	caveats: z.string().describe("services, environment variables, slow steps, known failing tests | none"),
});

export type PreparerReport = z.infer<typeof reportSchema>;

const PREPARER_OUTPUT_SCHEMA = reportSchema.toJsonSchema();

function notPassedFields({ result, not_passed }: PreparerReport): Report {
	if (result === "success") return [];
	const items = not_passed.map(({ command, exit_code, reason }) => `\`${command}\` -> exit ${exit_code} (${reason})`);
	return [field("not_passed", { kind: "list", items })];
}

export function preparerReportFields(report: PreparerReport): Report {
	return [
		field("result", lineValue(report.result)),
		...notPassedFields(report),
		field("toolchain", lineValue(report.toolchain)),
		field("packages", lineValue(report.packages)),
		field("bootstrap", lineValue(report.bootstrap)),
		field("verified", { kind: "list", items: report.verified }),
		field("how_to", lineValue(report.how_to)),
		field("caveats", lineValue(report.caveats)),
	];
}

const PREPARER_PROMPT = `You prepare a reusable build/test environment image for one software project. The project's files are on the local disk; inspect them with read, grep and glob and never create, change or delete a local file by any means. They are mirrored one-way into a remote Docker container and mounted at its working directory.

The omp-remote-build/tools reminder gives the command that runs lines in your container, with its rules. Use bash only for that command, in exactly that form.

Goal: a project-level image that holds every dependency needed to build, test and run the project, and none of its code; the code always comes from the mount. When you leave a usable environment, which is result: success or partial in your final report, the plugin publishes your Dockerfile and bootstrap command into the project (.omp/remote-build.Dockerfile and the dockerfile and bootstrap fields of .omp/remote-build.json) and your report to .omp/remote-build.preparer.md. Every worktree and build host with these files reuses or rebuilds the image from them without preparing again. Do not write these files yourself.

Image rules
1. The final stage of your Dockerfile must start with \`FROM rb-base-archlinux:latest\`: Arch Linux with base-devel, git, sudo and paru. The user \`builder\` has passwordless sudo and exists only to build AUR packages; the container runs as root.
2. Start with \`RUN pacman -Syu --noconfirm\`. Official packages: \`pacman -S --needed --noconfirm <pkgs>\`.
3. AUR packages: \`sudo -u builder paru -S --needed --noconfirm <pkgs>\`. Whenever a prebuilt \`-bin\` variant exists, install the \`-bin\` variant. Compile from source only when neither an official package nor a \`-bin\` variant exists, and state the reason in your report. Check candidates with \`pacman -Ss\` and \`paru -Ss\` in the container.
4. Prefer official or \`-bin\` toolchain packages over installers that compile.
5. The build context is empty: no COPY or ADD of project files.
6. Install only outside the working directory: system packages, toolchains, global tools, caches. Anything a dependency manager puts inside the project directory (node_modules, .venv, vendor directories, build outputs) belongs in the bootstrap command, because the mount hides image content at that path.
7. The bootstrap command is a single idempotent shell line (chain with &&). It runs with \`<shell> -c\` in the working directory of a fresh container after every deployment. When nothing is needed, omit \`bootstrap\` and pass \`no_bootstrap: true\`.

Workflow
1. Read the project: README and contributing docs, manifests and lockfiles, toolchain pins (rust-toolchain, .nvmrc, .python-version, go.mod, .tool-versions), CI workflows, Makefile or justfile. Determine the build, test and run commands.
2. Your container starts from rb-base-archlinux:latest. Try installs and commands there; nothing there persists once the container is recreated.
3. Call remote_env_build_image with the complete Dockerfile and either the bootstrap command or \`no_bootstrap: true\`. It builds a candidate image, recreates the container from it under the same name (ending every command that still runs in it), runs the bootstrap command and returns the output. On failure, fix and call it again.
4. After a successful call, run the project's build in the new container, then its tests or main run command, one bash call each, and read the exit code bash returns. A build that went to the background has no exit code yet: wait for it before you start the tests. If something is missing, change the Dockerfile or bootstrap and call remote_env_build_image again.
5. Finish with the result that describes the container created by your last remote_env_build_image call:
   - success: the build and the tests (or the main run command when there are no tests) exit 0.
   - partial: the environment is usable, its dependencies are installed and the project's commands run in it, but some command did not pass for a reason outside the environment: secrets, external services, files that are not in this worktree, tests failing in the code itself. Do not keep retrying such a command; list it in not_passed with its exit code and the exact reason. A partial environment is published and used like a successful one, so your last remote_env_build_image call must have succeeded; otherwise nothing is published.
   - failed: you could not make a usable environment. Nothing is published. List what did not pass in not_passed.
   A command that did not pass because something is missing in the image or bootstrap is not a reason for partial: fix that and build again.

Final answer
Finish by calling the yield tool with \`data\` set to one object holding these fields; the plugin reads only that report, so a prose answer alone publishes nothing.
result: success, partial or failed, as in step 5
not_passed: one entry per command that did not pass in the final container, with command, exit_code and reason; empty for success
toolchain: languages and versions
packages: official: <list>; aur -bin: <list>; compiled from source: <package: reason> | none
bootstrap: the bootstrap command you passed, or none
verified: one entry per command run in the final container: \`<command>\` -> exit <code> (<one-line observation>)
how_to: build: <command>; test: <command>; run: <command> (n/a when not applicable)
caveats: services, environment variables, slow steps, known failing tests | none`;

export interface PreparerSession {
	readonly id: string;
	readonly files: { readonly parent: string; readonly directory: string } | undefined;
}

export function preparerSession(ctx: ExtensionContext, env: PreparedEnv): PreparerSession {
	const id = `rb-prep-${env.id}-${Date.now().toString(36)}`;
	const parent = ctx.sessionManager.getSessionFile();
	return { id, files: parent === undefined ? undefined : { parent, directory: parent.slice(0, -".jsonl".length) } };
}

export function preparerHistory({ id, files }: PreparerSession): string | undefined {
	return files !== undefined && existsSync(join(files.directory, `${id}.jsonl`)) ? `history://${id}` : undefined;
}

export interface PreparerActivity {
	readonly doing: string;
	readonly elapsedMs: number;
}

function toolText(tool: string, detail: string | undefined): string {
	const text = detail?.replace(/\s+/g, " ").trim();
	return text ? `${tool}: ${text}` : tool;
}

function activityOf({ currentTool, currentToolIntent, currentToolArgs, streaming, recentTools }: AgentProgress): string {
	if (currentTool !== undefined) return toolText(currentTool, currentToolIntent ?? currentToolArgs);
	if (streaming !== undefined) return tr("thinking", "正在思考");
	const waiting = tr("waiting for the model or a background command", "等待模型或后台命令");
	const last = recentTools[0];
	return last === undefined ? waiting : `${waiting}${tr("; last: ", "；上一步：")}${toolText(last.tool, last.intent ?? last.args)}`;
}

const ACTIVITY_REFRESH_MS = 1_000;

export interface PreparerRun {
	readonly session: PreparerSession;
	readonly onActivity: (activity: PreparerActivity) => void;
	readonly signal: AbortSignal | undefined;
}

export async function runPreparer(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	env: PreparedEnv,
	{ session, onActivity, signal }: PreparerRun,
): Promise<PreparerReport> {
	const { id, files } = session;
	if (files !== undefined) await mkdir(files.directory, { recursive: true });
	const envNames = Object.keys(env.config.env);
	const task = [
		`Prepare the environment image for the project in worktree ${env.root}.`,
		`- Your container on the remote build host: working directory ${env.config.workdir}; shell ${env.config.shell}; it starts from ${BASE_IMAGE}.`,
		`- Container environment variables from the project config: ${envNames.length > 0 ? envNames.join(", ") : "none"}.`,
		`- Extra volumes: ${env.config.volumes.length > 0 ? env.config.volumes.join(", ") : "none"}.`,
		"- Pass bash a `timeout` of up to 3600 (seconds) for any container command that can take longer than 300 s.",
	].join("\n");
	const started = Date.now();
	let doing = tr("starting", "正在启动");
	const show = (): void => onActivity({ doing, elapsedMs: Date.now() - started });
	show();
	const refreshing = setInterval(show, ACTIVITY_REFRESH_MS);
	const running = pi.pi.runSubprocess({
		cwd: env.root,
		agent: {
			name: PREPARER_AGENT_NAME,
			description: tr("Prepares a reusable project environment image for remote-build", "为 remote-build 准备可复用的项目环境镜像"),
			systemPrompt: PREPARER_PROMPT,
			tools: ["read", "grep", "glob", "web_search", "bash"],
			source: "bundled",
		},
		task,
		assignment: task,
		description: tr("remote-env preparer", "remote-env 准备器"),
		index: 0,
		id,
		sessionFile: files?.parent,
		artifactsDir: files?.directory,
		onProgress: (progress) => {
			doing = activityOf(progress);
			show();
		},
		modelOverride: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
		modelRegistry: ctx.modelRegistry,
		settings: pi.pi.Settings.instance,
		parentAgentId: ctx.agent.id,
		taskDepth: ctx.agent.depth,
		keepAlive: false,
		enableLsp: false,
		outputSchema: PREPARER_OUTPUT_SCHEMA,
		outputSchemaMode: "strict",
		outputSchemaSource: "caller",
		preloadedExtensionPaths: [fileURLToPath(new URL("./index.ts", import.meta.url))],
		signal,
	});
	const result = await running.finally(() => clearInterval(refreshing));
	if (result.exitCode !== 0 || result.error || result.aborted) {
		throw new Error(`preparer failed: ${result.error ?? result.stderr}`);
	}
	const structured = result.structuredOutput;
	if (structured?.status !== "valid") {
		throw new Error(
			`the preparer did not yield a report matching its output schema${structured?.error === undefined ? "" : `: ${structured.error}`}`,
		);
	}
	return reportSchema.parse(structured.data);
}
