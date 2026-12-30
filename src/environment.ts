import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ISOLATION_OWNER_FILE } from "@oh-my-pi/pi-coding-agent/task/isolation-ownership";
import { runOnce } from "./containers.ts";
import { bootstrapMarkOf, type MountedCopy } from "./hold.ts";
import { loadHost } from "./host.ts";
import { deriveIgnoreRules } from "./ignores.ts";
import { komodoReachable } from "./komodo.ts";
import { ensureSession, flush } from "./mutagen.ts";
import { writeRemoteFile } from "./remote-files.ts";
import { run } from "./run.ts";
import type { AgentName, ContainerSpec, EnvId, HostConfig, OnceResult, PreparedEnv, Project, ProjectId } from "./types.ts";

const BOOTSTRAP_TIMEOUT_MS = 30 * 60_000;

export async function worktreeRoot(cwd: string): Promise<string> {
	return realpathSync.native((await run(["git", "-C", cwd, "rev-parse", "--show-toplevel"])).trim());
}

export async function mainCheckout(cwd: string): Promise<string> {
	const common = (await run(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
	return common.replace(/\/\.git$/, "");
}

function isIsolatedWorkspace(root: string): boolean {
	return existsSync(join(dirname(root), ISOLATION_OWNER_FILE));
}

export async function isMainCheckout(root: string): Promise<boolean> {
	const checkout = realpathSync.native(root);
	return !isIsolatedWorkspace(checkout) && checkout === realpathSync.native(await mainCheckout(checkout));
}

export function shortHash(text: string, length: number): string {
	return createHash("sha256").update(text).digest("hex").slice(0, length);
}

export function slugOf(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 40)
		.replace(/^-+|-+$/g, "");
}

function idFor(path: string): string {
	return `${slugOf(basename(path)) || "wt"}-${shortHash(path, 10)}`;
}

export function envIdFor(root: string): EnvId {
	return idFor(root) as EnvId;
}

export function containerNameFor(id: EnvId, agent: AgentName): string {
	return `rb-${id}-${agent}`;
}

export function projectIdFor(mainRoot: string): ProjectId {
	return idFor(mainRoot) as ProjectId;
}

export function prepareDir(host: HostConfig, id: EnvId): string {
	return `${host.remoteRoot}/prepare/${id}`;
}

export function remoteNamesFor(id: EnvId): readonly string[] {
	return [id, bootstrapMarkOf(id), `prepare/${id}`];
}

export async function checkHost(): Promise<HostConfig> {
	const host = await loadHost();
	await run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host.ssh, "true"], { stdout: "ignore" });
	await komodoReachable(host);
	return host;
}

export function envContainerSpec(env: PreparedEnv, image: string): ContainerSpec {
	return {
		name: env.container,
		image,
		workdir: env.config.workdir,
		mounts: [`${env.remotePath}:${env.config.workdir}`, ...env.config.volumes],
		env: env.config.env,
	};
}

export function mountedCopy({ remotePath }: PreparedEnv, image: string, bootstrap: string | null): MountedCopy {
	return { path: remotePath, bootstrapKey: bootstrap === null ? null : shortHash(`${image}\n${bootstrap}`, 64) };
}

export function runBootstrap(env: PreparedEnv, image: string, command: string, signal: AbortSignal): Promise<OnceResult> {
	return runOnce(
		env.host,
		{ ...envContainerSpec(env, image), name: `rb-boot-${env.id}-${env.agent}` },
		{ entrypoint: null, argv: [env.config.shell, "-c", command] },
		{ timeoutMs: BOOTSTRAP_TIMEOUT_MS, copy: mountedCopy(env, image, command), signal },
	);
}

export async function syncWorktree(host: HostConfig, { root, config }: Project, agent: AgentName, holding?: number): Promise<PreparedEnv> {
	const id = envIdFor(root);
	const remotePath = `${host.remoteRoot}/${id}`;
	await ensureSession(host, id, root, remotePath, () => deriveIgnoreRules(root, config), holding);
	await flush(host, id);
	for (const [target, source] of Object.entries(config.containerFiles)) {
		await writeRemoteFile(host, `${remotePath}/${target}`, { kind: "file", path: join(root, source) }, holding);
	}
	return { id, agent, root, remotePath, container: containerNameFor(id, agent), config, host };
}
