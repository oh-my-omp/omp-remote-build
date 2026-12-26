import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ExtensionAgentIdentity, ExtensionAPI, ExtensionContext, SessionSwitchEvent } from "@oh-my-pi/pi-coding-agent";
import { applyActiveTools } from "../omomp-shared/active-tools.ts";
import { createDeltaStream, type Delta } from "../omomp-shared/context-delta.ts";
import { tr } from "../omomp-shared/i18n.ts";
import { type AgentEnvironments, createAgentEnvironments } from "./agent-environments.ts";
import { CONFIG_PATH, loadConfig } from "./config.ts";
import { subagentGuide } from "./container-command.ts";
import { registerContainerTools } from "./container-tools.ts";
import { humanErrorMessage, RemoteBuildError } from "./diagnostics.ts";
import { checkHost, containerNameFor, envIdFor, isMainCheckout, shortHash, slugOf, worktreeRoot } from "./environment.ts";
import { loadHost } from "./host.ts";
import { registerInitTools } from "./init.ts";
import { PREPARER_AGENT_NAME } from "./preparer.ts";
import { createRemoteBuildStatus } from "./status.ts";
import type { AgentName, HostConfig, Project } from "./types.ts";

const WORKTREE_COMMAND = /^\/(?:wt|worktree)(?:\s|$)/;

const MOVE_COMMAND = /^\/(?:wt|worktree|move)(?:\s|$)/;

const MOVE_TIMEOUT_MS = 10 * 60 * 1000;

const NON_WRITING_TOOLS: Record<string, true> = {
	read: true,
	grep: true,
	glob: true,
	ast_grep: true,
	web_search: true,
	todo: true,
	ask: true,
	ctx: true,
	wait: true,
	container_exec: true,
	monitor: true,
	set_on_exit: true,
	list_sessions: true,
	remote_env_build_image: true,
};

const PLUGIN_TOOLS: Record<string, true> = {
	container_exec: true,
	remote_env_init: true,
	remote_env_build_image: true,
};

export default function remoteBuild(pi: ExtensionAPI) {
	let own: AgentEnvironments | undefined;

	const environments = (ctx: ExtensionContext): AgentEnvironments => {
		own ??= createAgentEnvironments({
			name: agentNameFor(ctx),
			image: ctx.agent.name === PREPARER_AGENT_NAME ? "candidate" : "project",
			ownWorktree: isIsolatedSubagent(ctx) ? canonicalPath(ctx.cwd) : undefined,
		});
		return own;
	};

	const projectOf = async (ctx: ExtensionContext): Promise<Project> => {
		const project = await projectConfig(ctx.cwd);
		if (project === undefined) throw new Error(`${ctx.cwd} is not in a remote-build project (no ${CONFIG_PATH})`);
		if (!isIsolatedSubagent(ctx) && (await isMainCheckout(project.root))) {
			throw new Error(`remote-build environments exist only in git worktrees; ${project.root} is the main checkout`);
		}
		return project;
	};

	const containerGuide = async (ctx: ExtensionContext, project: Project): Promise<string | undefined> => {
		if (ctx.agent.kind !== "sub") return undefined;
		const isolated = isIsolatedSubagent(ctx);
		if (!isolated && (await isMainCheckout(project.root))) return undefined;
		let host: HostConfig;
		try {
			host = await loadHost();
		} catch (error) {
			return `Project commands cannot run in this worktree's remote-build container: ${errorMessage(error)}`;
		}
		return subagentGuide(
			{
				ssh: host.ssh,
				container: containerNameFor(envIdFor(project.root), environments(ctx).name),
				shell: project.config.shell,
				workdir: project.config.workdir,
			},
			{
				prepareTool: ctx.agent.name === PREPARER_AGENT_NAME ? "remote_env_build_image" : "remote_env_init",
				hostCopy: isolated ? "deleted" : "kept",
			},
		);
	};

	const namesOwnContainer = async (ctx: ExtensionContext, command: unknown): Promise<boolean> => {
		if (own === undefined || typeof command !== "string" || !command.includes(own.name)) return false;
		const project = await projectConfig(ctx.cwd);
		return project !== undefined && command.includes(containerNameFor(envIdFor(project.root), own.name));
	};

	const endAgent = async (): Promise<void> => own?.end();

	registerContainerTools(pi, async (ctx) => {
		const signal = environments(ctx).life();
		return environments(ctx).verified(await projectOf(ctx), signal);
	});
	const status = createRemoteBuildStatus();
	registerInitTools(
		pi,
		{ of: environments, synced: async (ctx, signal) => environments(ctx).synced(await projectOf(ctx), signal) },
		status,
	);

	let baseline: ReadonlySet<string> = new Set();
	let reconciledCwd: string | undefined;
	const deltas = createDeltaStream("omp-remote-build/tools");

	const writeOwnTools = async (own: ReadonlySet<string>, force: boolean): Promise<void> => {
		const current = pi.getActiveTools();
		const currentOwn = new Set(current.filter((name) => name in PLUGIN_TOOLS));
		if (!force && currentOwn.size === own.size && [...own].every((name) => currentOwn.has(name))) return;
		await applyActiveTools(pi, [...current.filter((name) => !(name in PLUGIN_TOOLS)), ...own]);
	};

	const startLifecycle = async (ctx: ExtensionContext, force: boolean): Promise<void> => {
		const availability = await availabilityFor(ctx);
		const own = new Set(availableTools(availability));
		await writeOwnTools(own, force);
		baseline = own;
		reconciledCwd = availability.cwd;
	};

	const reconcile = async (ctx: ExtensionContext): Promise<Delta> => {
		const availability = await availabilityFor(ctx);
		const available = availableTools(availability);
		if (available.some((name) => !baseline.has(name))) {
			const widened = new Set([...baseline, ...available]);
			await writeOwnTools(widened, false);
			baseline = widened;
		}
		reconciledCwd = availability.cwd;
		const unavailable = [...baseline].filter((name) => !available.includes(name));
		const parts: string[] = [];
		if (unavailable.length > 0) parts.push(unavailableBody(unavailable, availability));
		const guide = availability.kind === "project" ? await containerGuide(ctx, availability.project) : undefined;
		if (guide !== undefined) parts.push(guide);
		return parts.length === 0 ? { kind: "none" } : { kind: "text", body: parts.join("\n\n") };
	};

	const warnToolsFailed = (ctx: ExtensionContext, error: unknown): void => {
		ctx.ui.notify(`${tr("remote-build: updating tools failed: ", "remote-build：更新工具失败：")}${humanErrorMessage(error)}`, "warning");
	};

	pi.on("session_switch", async (event, ctx) => {
		if (isOtherConversation(event, ctx)) await endAgent();
		await startLifecycle(ctx, false).catch((error: unknown) => warnToolsFailed(ctx, error));
	});
	pi.on("session_branch", endAgent);
	pi.on("session_shutdown", endAgent);
	pi.on("agent_end", async (event, ctx) => {
		if (ctx.agent.kind === "sub" && event.willContinue !== true) await endAgent();
	});
	pi.on("turn_start", () => {
		deltas.turnStarted();
	});
	pi.on("before_agent_start", async (_event, ctx) => {
		try {
			return deltas.atPrompt(ctx, await reconcile(ctx));
		} catch (error) {
			warnToolsFailed(ctx, error);
			return undefined;
		}
	});

	pi.on("input", async (event, ctx) => {
		const text = event.text.trim();
		if (!MOVE_COMMAND.test(text)) return undefined;
		const source = WORKTREE_COMMAND.test(text) ? await projectConfig(ctx.cwd) : undefined;
		if (source !== undefined) {
			try {
				await checkHost();
			} catch (error) {
				ctx.ui.notify(
					`${tr("remote-build: build host check failed, worktree not created: ", "remote-build：构建主机检查失败，未创建 worktree：")}${humanErrorMessage(error)}`,
					"error",
				);
				return { handled: true };
			}
		}
		void waitForMove(ctx, ctx.sessionManager.getCwd()).then(
			async (moved) => {
				if (source === undefined) return;
				const root = await worktreeRoot(moved);
				const preparing = status.begin(ctx.ui, `${tr("remote-build: preparing ", "remote-build：正在准备 ")}${root}`);
				try {
					const env = await environments(ctx).running({ root, config: source.config }, environments(ctx).life());
					ctx.ui.notify(`${tr("remote-build: ready ", "remote-build：已就绪 ")}${env.container} <- ${root}`, "info");
				} catch (error) {
					if (error instanceof RemoteBuildError && error.diagnostic.kind === "image-missing") {
						ctx.ui.notify(`${tr("remote-build: files synced, ", "remote-build：文件已同步，")}${humanErrorMessage(error)}`, "info");
						return;
					}
					ctx.ui.notify(
						`${tr("remote-build: environment failed for ", "remote-build：环境失败：")}${root}: ${humanErrorMessage(error)}`,
						"error",
					);
				} finally {
					preparing.end();
				}
			},
			(error: unknown) => {
				if (source !== undefined) ctx.ui.notify(`${tr("remote-build: ", "remote-build：")}${humanErrorMessage(error)}`, "warning");
			},
		);
		return undefined;
	});

	pi.on("session_start", async (_event, ctx) => {
		await startLifecycle(ctx, true).catch((error: unknown) => warnToolsFailed(ctx, error));
		if (!isIsolatedSubagent(ctx)) return;
		const signal = environments(ctx).life();
		const project = await projectConfig(ctx.cwd);
		if (project === undefined) return;
		void environments(ctx)
			.synced(project, signal)
			.catch(() => {});
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName in PLUGIN_TOOLS) {
			const availability = await availabilityFor(ctx);
			if (!availableTools(availability).includes(event.toolName)) {
				return { block: true, reason: unavailableBody([event.toolName], availability) };
			}
		}
		const signal = environments(ctx).life();
		if (event.toolName !== "bash" || !(await namesOwnContainer(ctx, event.input.command))) return undefined;
		try {
			await environments(ctx).running(await projectOf(ctx), signal);
			return undefined;
		} catch (error) {
			return { block: true, reason: `remote-build environment failed: ${errorMessage(error)}. The next call tries again` };
		}
	});

	pi.on("tool_result", async (event, ctx) => {
		if (!(event.toolName in NON_WRITING_TOOLS)) {
			const cwd = canonicalPath(ctx.cwd);
			if (cwd !== undefined) await own?.flush(cwd);
		}
		if (ctx.sessionManager.getCwd() === reconciledCwd && event.toolName !== "remote_env_init") return undefined;
		try {
			return deltas.afterTools(ctx, await reconcile(ctx));
		} catch (error) {
			warnToolsFailed(ctx, error);
			return undefined;
		}
	});
}

function worktreeRootByFs(cwd: string): string | null | undefined {
	if (
		process.env.GIT_DIR !== undefined ||
		process.env.GIT_WORK_TREE !== undefined ||
		process.env.GIT_CEILING_DIRECTORIES !== undefined ||
		process.env.GIT_COMMON_DIR !== undefined
	) {
		return null; // git looks somewhere the walk does not know: let git answer
	}
	let current: string;
	try {
		current = realpathSync.native(cwd);
	} catch {
		return undefined; // no cwd to walk from: no project
	}
	for (;;) {
		const marker = `${current}/.git`;
		let markerStat: Stats;
		try {
			markerStat = statSync(marker);
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") {
				const parent = dirname(current);
				if (parent === current) return undefined; // walked past the fs root: not a git work tree
				current = parent;
				continue;
			}
			return null; // unreadable ancestor: let git judge
		}
		if (markerStat.isDirectory()) {
			const usable = isGitDirectory(marker);
			if (usable === null) return null;
			if (usable) return current; // main checkout root
			const parent = dirname(current);
			if (parent === current) return undefined;
			current = parent;
			continue;
		}
		const gitdir = parseGitfile(marker);
		if (gitdir === undefined) return null;
		try {
			statSync(gitdir);
		} catch {
			return null;
		}
		return current;
	}
}

function isGitDirectory(gitdir: string): boolean | null {
	const head = join(gitdir, "HEAD");
	let text: string;
	try {
		if (lstatSync(head).isSymbolicLink()) return null;
		text = readFileSync(head, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "EISDIR"))
			return false;
		return null;
	}
	if (!/^ref:\s*refs\/\S/.test(text) && !/^[0-9a-fA-F]{40}/.test(text)) return false;
	for (const name of ["objects", "refs"]) {
		try {
			if (!statSync(join(gitdir, name)).isDirectory()) return false;
		} catch (error) {
			if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
			return null;
		}
	}
	return true;
}

function parseGitfile(gitfile: string): string | undefined {
	let text: string;
	try {
		text = readFileSync(gitfile, "utf8");
	} catch {
		return undefined;
	}
	const match = /^gitdir: (.+)$/m.exec(text);
	const rawTarget = match?.[1];
	if (rawTarget === undefined) return undefined;
	const target = rawTarget.trim();
	return isAbsolute(target) ? target : join(dirname(gitfile), target);
}

async function projectConfig(cwd: string): Promise<Project | undefined> {
	const walked = worktreeRootByFs(cwd);
	if (walked === null) {
		let root: string;
		try {
			root = await worktreeRoot(cwd);
		} catch {
			return undefined;
		}
		const config = await loadConfig(root);
		return config === undefined ? undefined : { root, config };
	}
	if (walked === undefined) return undefined; // no `.git` anywhere up the fs root: no project, no subprocess
	const config = await loadConfig(walked);
	return config === undefined ? undefined : { root: walked, config };
}

type Availability =
	| { readonly kind: "project"; readonly cwd: string; readonly tools: readonly string[]; readonly project: Project }
	| { readonly kind: "outside"; readonly cwd: string }
	| { readonly kind: "invalid"; readonly cwd: string; readonly error: string };

async function availabilityFor(ctx: ExtensionContext): Promise<Availability> {
	const cwd = ctx.sessionManager.getCwd();
	let project: Project | undefined;
	try {
		project = await projectConfig(cwd);
	} catch (error) {
		return { kind: "invalid", cwd, error: humanErrorMessage(error) };
	}
	if (project === undefined) return { kind: "outside", cwd };
	return { kind: "project", cwd, tools: projectTools(ctx.agent), project };
}

function projectTools(agent: ExtensionAgentIdentity): readonly string[] {
	switch (agent.kind) {
		case "main":
			return ["container_exec", "remote_env_init"];
		case "sub":
			return [agent.name === PREPARER_AGENT_NAME ? "remote_env_build_image" : "remote_env_init"];
		default: {
			const unreachable: never = agent.kind;
			return unreachable;
		}
	}
}

function availableTools(availability: Availability): readonly string[] {
	switch (availability.kind) {
		case "project":
			return availability.tools;
		case "outside":
		case "invalid":
			return [];
		default: {
			const unreachable: never = availability;
			return unreachable;
		}
	}
}

function unavailableBody(tools: readonly string[], availability: Availability): string {
	let reason: string;
	switch (availability.kind) {
		case "project":
			return `These remote-build tools are not for this agent: ${tools.join(", ")}. Calls to them are refused.`;
		case "outside":
			reason = `the current directory ${availability.cwd} is not inside a project whose worktree root has a valid ${CONFIG_PATH}`;
			break;
		case "invalid":
			reason = `${CONFIG_PATH} for the current directory ${availability.cwd} is invalid: ${availability.error}`;
			break;
		default: {
			const unreachable: never = availability;
			return unreachable;
		}
	}
	return `These remote-build tools are listed but unavailable: ${tools.join(", ")}. Reason: ${reason}. Calls to them are refused until the session is in a remote-build project again.`;
}

function isIsolatedSubagent(ctx: ExtensionContext): boolean {
	return (
		ctx.agent.kind === "sub" &&
		ctx.sessionManager.getEntries().some((entry) => entry.type === "session_init" && "isolated" in entry && entry.isolated === true)
	);
}

function agentNameFor({ agent, sessionManager }: ExtensionContext): AgentName {
	switch (agent.kind) {
		case "main":
			return `main-${shortHash(randomUUID(), 8)}` as AgentName;
		case "sub": {
			const label = agent.name === PREPARER_AGENT_NAME ? "preparer" : slugOf(agent.id) || "sub";
			return `${label}-${shortHash(sessionManager.getSessionId(), 8)}` as AgentName;
		}
		default: {
			const unreachable: never = agent.kind;
			return unreachable;
		}
	}
}

function isOtherConversation(event: SessionSwitchEvent, ctx: ExtensionContext): boolean {
	const current = ctx.sessionManager.getSessionFile();
	if (event.reason !== "resume" || event.previousSessionFile === undefined || current === undefined) return true;
	return resolve(event.previousSessionFile) !== resolve(current);
}

function canonicalPath(path: string): string | undefined {
	try {
		return realpathSync.native(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
		throw error;
	}
}

function waitForMove(ctx: ExtensionContext, before: string): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const deadline = Date.now() + MOVE_TIMEOUT_MS;
	const tick = () => {
		const now = ctx.sessionManager.getCwd();
		if (now !== before) return resolve(now);
		if (Date.now() > deadline) return reject(new RemoteBuildError({ kind: "move-timeout" }));
		setTimeout(tick, 100);
	};
	setTimeout(tick, 100);
	return promise;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
