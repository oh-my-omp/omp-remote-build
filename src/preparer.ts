import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { tr } from "../omomp-shared/i18n.ts";
import { CONTAINER_COMMAND_RULES, containerCommand, containerTarget } from "./container-command.ts";
import { BASE_IMAGE } from "./project.ts";
import { field, lineValue, type Report } from "./report.ts";
import type { PreparedEnv } from "./types.ts";

export const PREPARER_AGENT_NAME = "remote-env-preparer";

const reportSchema = z.object({
	result: z.enum(["success", "partial", "failed"]).describe("success, partial or failed"),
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

export function preparerReportFields(report: PreparerReport): Report {
	return [
		field("result", lineValue(report.result)),
		field("toolchain", lineValue(report.toolchain)),
		field("packages", lineValue(report.packages)),
		field("bootstrap", lineValue(report.bootstrap)),
		field("verified", { kind: "list", items: report.verified }),
		field("how_to", lineValue(report.how_to)),
		field("caveats", lineValue(report.caveats)),
	];
}

const PREPARER_PROMPT = `You prepare a reusable build/test environment image for one software project. The project's files are on the local disk; inspect them with read, grep and glob and never create, change or delete a local file by any means. They are mirrored one-way into a remote Docker container and mounted at its working directory.

Your task gives the command that runs lines in that container. Use bash only for that command, in exactly that form:
${CONTAINER_COMMAND_RULES}

Goal: a project-level image that holds every dependency needed to build, test and run the project, and none of its code; the code always comes from the mount. When your final report has result: success, the plugin publishes your last successful Dockerfile and bootstrap command into the project (.omp/remote-build.Dockerfile and the dockerfile and bootstrap fields of .omp/remote-build.json) and your report to .omp/remote-build.preparer.md. Every worktree and build host with these files reuses or rebuilds the image from them without preparing again. Do not write these files yourself.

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
2. The container currently runs rb-base-archlinux:latest. Try installs and commands there; nothing there persists once the container is recreated.
3. Call remote_env_build_image with the complete Dockerfile and either the bootstrap command or \`no_bootstrap: true\`. It builds a candidate image, recreates the container from it under the same name (ending every command that still runs in it), runs the bootstrap command and returns the output. On failure, fix and call it again.
4. After a successful call, run the project's build in the new container, then its tests or main run command, one bash call each, and read the exit code bash returns. A build that went to the background has no exit code yet: wait for it before you start the tests. If something is missing, change the Dockerfile or bootstrap and call remote_env_build_image again.
5. You are done only when, in the container created by your last successful remote_env_build_image call, the build and the tests (or the main run command when there are no tests) exit 0; only then report result: success. Any other result publishes nothing. If a command cannot pass for a reason outside the environment (secrets, external services, tests failing in the code itself), stop and report result: partial or failed with the exact reason and its output.

Final answer
Finish by calling the yield tool with \`data\` set to one object holding these fields; the plugin reads only that report, so a prose answer alone publishes nothing.
result: success, partial or failed
toolchain: languages and versions
packages: official: <list>; aur -bin: <list>; compiled from source: <package: reason> | none
bootstrap: the bootstrap command you passed, or none
verified: one entry per command run in the final container: \`<command>\` -> exit <code> (<one-line observation>)
how_to: build: <command>; test: <command>; run: <command> (n/a when not applicable)
caveats: services, environment variables, slow steps, known failing tests | none`;

export async function runPreparer(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	env: PreparedEnv,
	signal: AbortSignal | undefined,
): Promise<PreparerReport> {
	const envNames = Object.keys(env.config.env);
	const command = containerCommand(containerTarget(env));
	const task = [
		`Prepare the environment image for the project in worktree ${env.root}.`,
		`- Container: ${env.container} on the remote build host; working directory ${env.config.workdir}; shell ${env.config.shell}; it currently runs ${BASE_IMAGE}.`,
		`- Container environment variables from the project config: ${envNames.length > 0 ? envNames.join(", ") : "none"}.`,
		`- Extra volumes: ${env.config.volumes.length > 0 ? env.config.volumes.join(", ") : "none"}.`,
		"- Command that runs lines in the container; pass bash a `timeout` of up to 3600 (seconds) for anything that can take longer than 300 s:",
		"",
		"```",
		command,
		"```",
	].join("\n");
	const result = await pi.pi.runSubprocess({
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
		id: `rb-prep-${env.id}-${Date.now().toString(36)}`,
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
