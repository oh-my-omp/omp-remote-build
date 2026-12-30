import { isAbsolute, relative, sep } from "node:path";
import { type HeldContainer, startContainer } from "./containers.ts";
import { RemoteBuildError } from "./diagnostics.ts";
import {
	envContainerSpec,
	envIdFor,
	mainCheckout,
	mountedCopy,
	projectIdFor,
	remoteNamesFor,
	runBootstrap,
	syncWorktree,
} from "./environment.ts";
import { loadHost } from "./host.ts";
import { containerRunning, imageExists } from "./komodo.ts";
import { flush, holdSync, type SyncHold } from "./mutagen.ts";
import { BASE_IMAGE, outputTail, projectImage, resolveDockerfile } from "./project.ts";
import type { AgentName, PreparedEnv, Project } from "./types.ts";

export interface AgentProfile {
	readonly name: AgentName;
	readonly image: "project" | "candidate";
	readonly ownWorktree: string | undefined;
}

export interface AgentEnvironments {
	readonly name: AgentName;
	life(): AbortSignal;
	synced(project: Project, signal: AbortSignal): Promise<PreparedEnv>;
	running(project: Project, signal: AbortSignal): Promise<PreparedEnv>;
	verified(project: Project, signal: AbortSignal): Promise<PreparedEnv>;
	replace(env: PreparedEnv, image: string, signal: AbortSignal): Promise<void>;
	during<T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T>;
	flush(cwd: string): Promise<void>;
	end(): Promise<void>;
}

interface Served {
	readonly env: PreparedEnv;
	readonly container: HeldContainer;
}

interface Slot {
	env?: PreparedEnv;
	syncing?: Promise<PreparedEnv>;
	served?: Promise<Served>;
	hold?: SyncHold;
}

export function isInside(root: string, path: string): boolean {
	const inside = relative(root, path);
	return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

export function createAgentEnvironments(profile: AgentProfile): AgentEnvironments {
	const working = new Set<Promise<unknown>>();
	let slots = new Map<string, Slot>();
	let life = new AbortController();
	let ending: Promise<void> = Promise.resolve();
	let lastCall: Promise<unknown> = Promise.resolve();
	let candidate = BASE_IMAGE;

	const slotFor = (root: string): Slot => {
		const slot = slots.get(root) ?? {};
		slots.set(root, slot);
		return slot;
	};

	const sync = async (slot: Slot, project: Project): Promise<PreparedEnv> => {
		const { signal } = life;
		await ending;
		const host = await loadHost();
		signal.throwIfAborted();
		if (profile.ownWorktree !== undefined && isInside(project.root, profile.ownWorktree)) {
			const id = envIdFor(project.root);
			slot.hold ??= await holdSync(host, id, remoteNamesFor(id));
		}
		const env = await syncWorktree(host, project, profile.name, slot.hold?.writer);
		slot.env = env;
		return env;
	};

	const synced = async (project: Project, signal: AbortSignal): Promise<PreparedEnv> => {
		signal.throwIfAborted();
		const slot = slotFor(project.root);
		slot.syncing ??= sync(slot, project).finally(() => {
			slot.syncing = undefined;
		});
		return slot.syncing;
	};

	const serve = (slot: Slot, start: () => Promise<Served>): Promise<Served> => {
		const served = start();
		const forget = (): void => {
			if (slot.served === served) slot.served = undefined;
		};
		slot.served = served;
		served.then(({ container }) => container.ended.then(forget), forget);
		return served;
	};

	const existingImage = async (env: PreparedEnv): Promise<string> => {
		if (profile.image === "candidate") return candidate;
		if (env.config.imageSource.kind === "configured") return env.config.imageSource.image;
		const dockerfile = await resolveDockerfile(env.root, env.config.imageSource);
		if (dockerfile === undefined) throw new RemoteBuildError({ kind: "image-missing", image: null });
		const image = projectImage(projectIdFor(await mainCheckout(env.root)), dockerfile.sha256);
		if (!(await imageExists(env.host, image))) throw new RemoteBuildError({ kind: "image-missing", image });
		return image;
	};

	const startExisting = async (project: Project, signal: AbortSignal): Promise<Served> => {
		const env = await synced(project, signal);
		const image = await existingImage(env);
		const bootstrap = profile.image === "candidate" ? null : env.config.bootstrap;
		const container = await startContainer(env.host, envContainerSpec(env, image), mountedCopy(env, image, bootstrap), signal);
		if (bootstrap === null || container.bootstrapped) return { env, container };
		try {
			const result = await runBootstrap(env, image, bootstrap, signal);
			if (result.exitCode === 0) return { env, container };
			throw new RemoteBuildError({ kind: "bootstrap-failed", code: result.exitCode, output: outputTail(result.output) });
		} catch (error) {
			await container.end();
			throw error;
		}
	};

	const running = (project: Project, signal: AbortSignal): Promise<Served> => {
		signal.throwIfAborted();
		const slot = slotFor(project.root);
		return slot.served ?? serve(slot, () => startExisting(project, life.signal));
	};

	return {
		name: profile.name,
		life: () => life.signal,
		synced,
		running: async (project, signal) => (await running(project, signal)).env,
		verified: async (project, signal) => {
			const served = running(project, signal);
			const { env, container } = await served;
			if (await containerRunning(env.host, env.container)) return env;
			await container.end();
			signal.throwIfAborted();
			const slot = slotFor(project.root);
			if (slot.served === served) slot.served = undefined;
			return (await running(project, signal)).env;
		},
		replace: async (env, image, signal) => {
			signal.throwIfAborted();
			const slot = slotFor(env.root);
			const previous = slot.served;
			const { signal: lifetime } = life;
			await serve(slot, async () => {
				await ending;
				await previous?.then(
					({ container }) => container.end(),
					() => {},
				);
				return { env, container: await startContainer(env.host, envContainerSpec(env, image), mountedCopy(env, image, null), lifetime) };
			});
			if (profile.image === "candidate") candidate = image;
		},
		during: (signal, work) => {
			const running = signal === undefined ? life.signal : AbortSignal.any([life.signal, signal]);
			const start = () => {
				running.throwIfAborted();
				return work(running);
			};
			const done = lastCall.then(start, start);
			lastCall = done;
			working.add(done);
			const settle = (): void => {
				working.delete(done);
			};
			done.then(settle, settle);
			return done;
		},
		flush: async (cwd) => {
			for (const [root, { env }] of slots) {
				if (env !== undefined && isInside(root, cwd)) return flush(env.host, env.id);
			}
		},
		end: () => {
			const ended = [...slots.values()];
			slots = new Map();
			life.abort();
			life = new AbortController();
			const left = [
				ending,
				...working,
				...ended.flatMap(({ syncing, served }) => [syncing, served?.then(({ container }) => container.end())]),
			];
			ending = (async () => {
				await Promise.allSettled(left);
				await Promise.all(ended.map(({ hold }) => hold?.release()));
			})();
			return ending;
		},
	};
}
