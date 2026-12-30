import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { tr } from "../omomp-shared/i18n.ts";
import { omompTool } from "../omomp-shared/tool-entry.ts";
import type { AgentEnvironments } from "./agent-environments.ts";
import { CONFIG_PATH, GENERATED_DOCKERFILE, PREPARER_REPORT, publishPreparedImage, readPreparerReport } from "./config.ts";
import { mainCheckout, prepareDir, projectIdFor, runBootstrap } from "./environment.ts";
import { imageExists } from "./komodo.ts";
import {
	PREPARER_AGENT_NAME,
	type PreparerActivity,
	type PreparerSession,
	preparerHistory,
	preparerReportFields,
	preparerSession,
	runPreparer,
} from "./preparer.ts";
import { BASE_IMAGE, buildProjectImage, ensureBaseImage, projectImage, resolveDockerfile, sha256, stageBases } from "./project.ts";
import { readRemoteFile, removeRemoteDir, writeRemoteFile } from "./remote-files.ts";
import { reportHooks, toolLabel } from "./render.ts";
import {
	field,
	formatReport,
	lineValue,
	type Report,
	type ReportDetails,
	ReportFailure,
	type ReportField,
	type ReportKey,
	type ReportValue,
	tailValue,
} from "./report.ts";
import type { RemoteBuildStatus } from "./status.ts";
import { toolDescription, toolDocTopics } from "./tool-docs.ts";
import type { DockerfileRef, ImageSource, OnceResult, PreparedEnv } from "./types.ts";

export interface InitEnvironments {
	of(ctx: ExtensionContext): AgentEnvironments;
	synced(ctx: ExtensionContext, signal: AbortSignal): Promise<PreparedEnv>;
}

const initSchema = z.object({
	rebuild: z
		.enum(["image", "prepare"])
		.optional()
		.describe(
			`"image": rebuild the project image from the worktree Dockerfile even if it is cached. "prepare": run the preparer subagent again and publish a new ${GENERATED_DOCKERFILE} (only without a hand-written Dockerfile). Omit to reuse.`,
		),
});

const buildSchema = z.object({
	dockerfile: z.string().describe(`Complete Dockerfile text; final stage FROM ${BASE_IMAGE}; empty build context, so no COPY or ADD.`),
	bootstrap: z
		.string()
		.optional()
		.describe(
			"One-line idempotent shell command run in the working directory after each container deployment. Mutually exclusive with no_bootstrap; pass either bootstrap or no_bootstrap: true.",
		),
	no_bootstrap: z
		.literal(true)
		.optional()
		.describe(
			"Set to true when no bootstrap command is needed. Mutually exclusive with bootstrap; pass either bootstrap or no_bootstrap: true.",
		),
});

function resolveBuildBootstrap(params: z.infer<typeof buildSchema>): string | null {
	if (params.bootstrap !== undefined && params.no_bootstrap === true) {
		throw new Error("remote_env_build_image: `bootstrap` cannot be combined with `no_bootstrap`.");
	}
	if (params.no_bootstrap === true) return null;
	if (params.bootstrap === undefined) {
		throw new Error("remote_env_build_image: pass either `bootstrap` or `no_bootstrap: true`.");
	}
	if (/[\r\n\0]/.test(params.bootstrap)) throw new Error("bootstrap must be a single line");
	return params.bootstrap.trim();
}

type InitMode = "reuse" | "rebuild-image" | "reprepare";

type ImagePlan =
	| { readonly kind: "configured"; readonly image: string }
	| { readonly kind: "dockerfile"; readonly dockerfile: DockerfileRef }
	| { readonly kind: "prepare" };

function planImage(source: ImageSource, mode: InitMode, dockerfile: DockerfileRef | undefined): ImagePlan {
	if (source.kind === "configured") {
		if (mode === "reprepare") throw new Error(`${CONFIG_PATH} names an image; there is nothing to prepare`);
		return { kind: "configured", image: source.image };
	}
	if (mode === "reprepare") {
		if (dockerfile !== undefined && dockerfile.path !== GENERATED_DOCKERFILE) {
			throw new Error(`${dockerfile.path} is a hand-written Dockerfile; edit it and call remote_env_init with rebuild "image"`);
		}
		return { kind: "prepare" };
	}
	return dockerfile === undefined ? { kind: "prepare" } : { kind: "dockerfile", dockerfile };
}

function assertNever(value: never): never {
	throw new Error(`unhandled variant ${JSON.stringify(value)}`);
}

const INIT_KEYS = [
	"worktree",
	"project",
	"container",
	"image",
	"image_source",
	"persisted",
	"base_image",
	"note",
	"build_output_tail",
	"bootstrap",
	"bootstrap_exit_code",
	"bootstrap_output_tail",
	"preparer_report",
	"usage",
	"preparer_history",
] as const satisfies readonly ReportKey[];

type InitFields = Partial<Record<(typeof INIT_KEYS)[number], ReportValue>>;

function initFields(fields: InitFields): Report {
	return INIT_KEYS.flatMap((key) => {
		const value = fields[key];
		return value === undefined ? [] : [field(key, value)];
	});
}

function initReport(status: "ready" | "failed", fields: InitFields, error?: string): Report {
	const failure = error === undefined ? [] : [field("error", lineValue(error))];
	return [field("status", lineValue(status)), ...initFields(fields), ...failure];
}

function reportResult(report: Report, isError: boolean): AgentToolResult<ReportDetails> {
	const details: ReportDetails = { fields: report };
	const content = [{ type: "text" as const, text: formatReport(report) }];
	return isError ? { content, details, isError: true } : { content, details };
}

async function reported(run: () => Promise<Report>, signal: AbortSignal | undefined): Promise<AgentToolResult<ReportDetails>> {
	try {
		return reportResult(await run(), false);
	} catch (error) {
		if (error instanceof ReportFailure && signal?.aborted !== true) return reportResult(error.fields, true);
		throw error;
	}
}

async function deployAndBootstrap(
	environments: AgentEnvironments,
	env: PreparedEnv,
	image: string,
	bootstrap: string | null,
	signal: AbortSignal,
): Promise<OnceResult | null> {
	await environments.replace(env, image, signal);
	return bootstrap === null ? null : runBootstrap(env, image, bootstrap, signal);
}

const LAST_BUILD = "last-build";
const BUILD_FAILED = "failed";
const BUILD_SUCCEEDED = "succeeded";

type ShowProgress = (fields: Report) => void;

async function prepare(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	env: PreparedEnv,
	session: PreparerSession,
	report: InitFields,
	showProgress: ShowProgress,
	signal: AbortSignal,
): Promise<DockerfileRef> {
	const dir = prepareDir(env.host, env.id);
	await removeRemoteDir(env.host, dir);
	const base = await ensureBaseImage(env, signal);
	report.base_image = lineValue(`${BASE_IMAGE} (${base === "present" ? "present" : "built now"})`);
	const onActivity = ({ doing, elapsedMs }: PreparerActivity): void =>
		showProgress([
			...initFields(report),
			field("preparer", lineValue(doing)),
			field("elapsed", lineValue(formatDuration(Math.floor(elapsedMs / 1_000) * 1_000))),
		]);
	const run = await runPreparer(pi, ctx, env, { session, onActivity, signal });
	signal.throwIfAborted();
	const answer = formatReport(preparerReportFields(run));
	report.preparer_report = { kind: "verbatim", text: answer };
	showProgress(initFields(report));
	if (run.result === "failed") throw new Error("the preparer reported result: failed; nothing was published");
	const [dockerfile, bootstrap, lastBuild] = await Promise.all([
		readRemoteFile(env.host, `${dir}/Dockerfile`),
		readRemoteFile(env.host, `${dir}/bootstrap`),
		readRemoteFile(env.host, `${dir}/${LAST_BUILD}`),
	]);
	if (dockerfile === undefined || bootstrap === undefined) {
		throw new Error(`the preparer reported ${run.result} without a successful remote_env_build_image; nothing was published`);
	}
	if (run.result === "partial" && lastBuild !== BUILD_SUCCEEDED) {
		throw new Error("the preparer reported partial, but its last remote_env_build_image failed; nothing was published");
	}
	const hash = sha256(dockerfile);
	await publishPreparedImage(env.root, { dockerfile, bootstrap: bootstrap.trim() || null, report: answer, sha256: hash });
	await removeRemoteDir(env.host, dir);
	report.persisted = lineValue(
		`${GENERATED_DOCKERFILE}, ${PREPARER_REPORT}, and dockerfile/bootstrap in ${CONFIG_PATH}; commit them so other worktrees and build hosts reuse this definition instead of preparing again`,
	);
	return { path: GENERATED_DOCKERFILE, sha256: hash, text: dockerfile };
}

async function initEnvironment(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	environments: InitEnvironments,
	mode: InitMode,
	signal: AbortSignal,
	status: RemoteBuildStatus,
	showProgress: ShowProgress,
): Promise<Report> {
	const report: InitFields = {};
	let preparer: PreparerSession | undefined;
	const phaseText = (name: string, nameZh: string) => tr(`remote-build: init ${name}`, `remote-build：初始化${nameZh}`);
	const initializing = status.begin(ctx.ui, phaseText("sync", "同步"));
	const phase = (name: string, nameZh: string) => initializing.update(phaseText(name, nameZh));
	try {
		let env = await environments.synced(ctx, signal);
		const { host, root } = env;
		report.worktree = lineValue(root);
		const mainRoot = await mainCheckout(root);
		const pid = projectIdFor(mainRoot);
		report.project = lineValue(`${pid} (main checkout ${mainRoot})`);
		report.container = lineValue(
			`${env.container} on server ${host.komodo.server}; workdir ${env.config.workdir}; shell ${env.config.shell}`,
		);

		const plan = planImage(env.config.imageSource, mode, await resolveDockerfile(env.root, env.config.imageSource));
		let image: string;
		switch (plan.kind) {
			case "configured":
				image = plan.image;
				report.image = lineValue(image);
				report.image_source = lineValue("configured image");
				break;
			case "prepare":
			case "dockerfile": {
				let dockerfile: DockerfileRef;
				if (plan.kind === "prepare") {
					phase("preparer", "准备器");
					report.image_source = lineValue("prepared by subagent");
					preparer = preparerSession(ctx, env);
					dockerfile = await prepare(pi, ctx, env, preparer, report, showProgress, signal);
					env = await environments.synced(ctx, signal);
				} else {
					dockerfile = plan.dockerfile;
				}
				image = projectImage(pid, dockerfile.sha256);
				report.image = lineValue(image);
				if (mode !== "rebuild-image" && (await imageExists(host, image))) {
					report.image_source ??= lineValue(`reused (cached build of ${dockerfile.path})`);
				} else {
					report.image_source ??= lineValue(`built from worktree Dockerfile ${dockerfile.path}`);
					phase("build", "构建");
					const build = await buildProjectImage(
						env,
						image,
						{ contextPath: env.remotePath, dockerfile: dockerfile.path, text: dockerfile.text },
						signal,
					);
					if (build.base !== "unused")
						report.base_image = lineValue(`${BASE_IMAGE} (${build.base === "present" ? "present" : "built now"})`);
					report.build_output_tail = tailValue(build.result.output);
					if (build.result.exitCode !== 0) throw new Error(`image build failed (exit ${build.result.exitCode})`);
				}
				const preparerReport = await readPreparerReport(env.root);
				if (preparerReport !== undefined && report.preparer_report === undefined) {
					report.preparer_report = { kind: "verbatim", text: preparerReport.text };
					if (preparerReport.sha256 !== dockerfile.sha256) {
						report.note = lineValue(`${PREPARER_REPORT} was written for an earlier version of ${dockerfile.path}; its claims may be stale`);
					}
				}
				break;
			}
			default:
				assertNever(plan);
		}

		const bootstrap = env.config.bootstrap;
		report.bootstrap = lineValue(bootstrap ?? "none");
		phase(bootstrap === null ? "deploy" : "deploy and bootstrap", bootstrap === null ? "部署" : "部署并运行 bootstrap");
		const boot = await deployAndBootstrap(environments.of(ctx), env, image, bootstrap, signal);
		if (boot !== null) {
			report.bootstrap_exit_code = lineValue(String(boot.exitCode));
			report.bootstrap_output_tail = tailValue(boot.output);
			if (boot.exitCode !== 0) throw new Error(`bootstrap exited ${boot.exitCode}`);
		}
		const commands =
			ctx.agent.kind === "main"
				? {
						run: `with container_exec in ${env.container}`,
						ends: "open container sessions",
						life: "when this conversation ends or you switch to another one",
					}
				: {
						run: `in ${env.container} with bash, in the form the omp-remote-build/tools reminder gives`,
						ends: "the commands running in it",
						life: "when you hand in your result",
					};
		report.usage = lineValue(
			`run project commands ${commands.run}; local edits sync one-way into ${env.config.workdir} after each tool call; files created in the container are not copied back; after dependency changes edit the Dockerfile (the image is cached per Dockerfile content) or call remote_env_init with rebuild "image" or "prepare"; every call recreates the container and ends ${commands.ends}; the container is yours alone and is deleted ${commands.life}`,
		);
		return initReport("ready", report);
	} catch (error) {
		const history = preparer === undefined ? undefined : preparerHistory(preparer);
		if (history !== undefined) report.preparer_history = lineValue(history);
		throw new ReportFailure(initReport("failed", report, error instanceof Error ? error.message : String(error)));
	} finally {
		initializing.end();
	}
}

export function registerInitTools(pi: ExtensionAPI, environments: InitEnvironments, status: RemoteBuildStatus): void {
	const initTool = {
		name: "remote_env_init",
		loadMode: "essential" as const,
		defaultInactive: true,
		label: toolLabel("remote_env_init"),
		description: toolDescription("remote_env_init"),
		docTopics: () => toolDocTopics("remote_env_init"),
		parameters: initSchema,
		...reportHooks("remote_env_init"),
		async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
			const params = initSchema.parse(rawParams);
			if (ctx.agent.name === PREPARER_AGENT_NAME) {
				throw new Error("remote_env_init is not available to the preparer; use remote_env_build_image");
			}
			const mode: InitMode = params.rebuild === "image" ? "rebuild-image" : params.rebuild === "prepare" ? "reprepare" : "reuse";
			const showProgress: ShowProgress = (fields) => onUpdate?.(reportResult(fields, false));
			return environments
				.of(ctx)
				.during(signal, (running) => reported(() => initEnvironment(pi, ctx, environments, mode, running, status, showProgress), running));
		},
	} satisfies ToolDefinition<typeof initSchema, ReportDetails> & { docTopics(): Readonly<Record<string, string>> };
	pi.registerTool(omompTool(initTool));

	const buildTool = {
		name: "remote_env_build_image",
		loadMode: "essential" as const,
		defaultInactive: true,
		label: toolLabel("remote_env_build_image"),
		description: toolDescription("remote_env_build_image"),
		docTopics: () => toolDocTopics("remote_env_build_image"),
		parameters: buildSchema,
		...reportHooks("remote_env_build_image"),
		async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
			const params = buildSchema.parse(rawParams);
			if (ctx.agent.name !== PREPARER_AGENT_NAME) {
				throw new Error("remote_env_build_image is only available to the remote-env-preparer agent; call remote_env_init");
			}
			const bootstrap = resolveBuildBootstrap(params);
			const tryCandidate = async (running: AbortSignal): Promise<AgentToolResult<ReportDetails>> => {
				const env = await environments.synced(ctx, running);
				const source = env.config.imageSource;
				if (source.kind === "configured" || (source.kind === "dockerfile" && source.path !== GENERATED_DOCKERFILE)) {
					throw new Error(`${CONFIG_PATH} names an image or a hand-written Dockerfile; there is nothing to prepare`);
				}
				const dockerfile = params.dockerfile.endsWith("\n") ? params.dockerfile : `${params.dockerfile}\n`;
				if (stageBases(dockerfile).at(-1) !== BASE_IMAGE) throw new Error(`final stage must be FROM ${BASE_IMAGE}`);
				if (/^\s*(?:COPY|ADD)\s/im.test(dockerfile)) throw new Error("the build context is empty: COPY and ADD are not allowed");
				const pid = projectIdFor(await mainCheckout(env.root));
				const image = projectImage(pid, sha256(dockerfile));
				const dir = prepareDir(env.host, env.id);
				return reported(async () => {
					await Promise.all([
						writeRemoteFile(env.host, `${dir}/${LAST_BUILD}`, BUILD_FAILED),
						writeRemoteFile(env.host, `${dir}/build/Dockerfile`, dockerfile),
					]);
					const build = await buildProjectImage(
						env,
						image,
						{ contextPath: `${dir}/build`, dockerfile: "Dockerfile", text: dockerfile },
						running,
					);
					const report: ReportField[] = [
						field("image", lineValue(`${image} ${build.result.exitCode === 0 ? "built" : `build failed (exit ${build.result.exitCode})`}`)),
						field("build_output_tail", tailValue(build.result.output)),
					];
					if (build.result.exitCode !== 0) throw new ReportFailure(report);
					const boot = await deployAndBootstrap(environments.of(ctx), env, image, bootstrap, running);
					report.push(field("container", lineValue(`${env.container} recreated from ${image}; what ran in the old one has ended`)));
					if (boot === null) {
						report.push(field("bootstrap", lineValue("none")));
					} else {
						report.push(
							field("bootstrap", lineValue(`${bootstrap} exit ${boot.exitCode}`)),
							field("bootstrap_output_tail", tailValue(boot.output)),
						);
						if (boot.exitCode !== 0) throw new ReportFailure(report);
					}
					await writeRemoteFile(env.host, `${dir}/Dockerfile`, dockerfile);
					await writeRemoteFile(env.host, `${dir}/bootstrap`, bootstrap ?? "");
					await writeRemoteFile(env.host, `${dir}/${LAST_BUILD}`, BUILD_SUCCEEDED);
					report.push(
						field(
							"candidate",
							lineValue(
								`this Dockerfile and bootstrap are published to ${GENERATED_DOCKERFILE} and ${CONFIG_PATH} when your final report has result: success, or result: partial with no failed build after this one`,
							),
						),
					);
					return report;
				}, running);
			};
			return environments.of(ctx).during(signal, tryCandidate);
		},
	} satisfies ToolDefinition<typeof buildSchema, ReportDetails> & { docTopics(): Readonly<Record<string, string>> };
	pi.registerTool(omompTool(buildTool));
}
