import { RemoteBuildError } from "./diagnostics.ts";
import { holdLabel, type MountedCopy, openHold } from "./hold.ts";
import {
	type ContainerProcess,
	containerOutput,
	deleteDeployment,
	deploy,
	type Endpoint,
	loadEndpoint,
	upsertDeployment,
	waitExited,
	waitRunning,
} from "./komodo.ts";
import type { ContainerSpec, HostConfig, ImageBuildSpec, OnceResult } from "./types.ts";

export interface HeldContainer {
	readonly bootstrapped: boolean;
	readonly ended: Promise<void>;
	end(): Promise<void>;
}

interface Held extends HeldContainer {
	readonly endpoint: Endpoint;
	markBootstrapped(): void;
}

async function deleteRecord(host: HostConfig, endpoint: Endpoint, id: string): Promise<void> {
	try {
		await deleteDeployment(endpoint, id);
	} catch {
		await loadEndpoint(host)
			.then((fresh) => deleteDeployment(fresh, id))
			.catch(() => {});
	}
}

async function holdDeployment(
	host: HostConfig,
	spec: ContainerSpec,
	process: ContainerProcess,
	copy: MountedCopy | null,
	signal: AbortSignal,
): Promise<Held> {
	const checkAborted = (): void => {
		if (signal.aborted) throw new RemoteBuildError({ kind: "container-aborted", name: spec.name });
	};
	checkAborted();
	const endpoint = await loadEndpoint(host);
	checkAborted();
	const id = crypto.randomUUID();
	const hold = await openHold(host, spec.name, id, copy);
	let deployment: string | undefined;
	let removal: "awaited" | "left to the host" = "awaited";
	let ending: Promise<void> | undefined;
	const end = (): Promise<void> => {
		ending ??= (async () => {
			hold.close();
			if (removal === "awaited") await hold.closed;
			if (deployment !== undefined) await deleteRecord(host, endpoint, deployment);
		})();
		return ending;
	};
	try {
		checkAborted();
		deployment = await upsertDeployment(endpoint, host, spec, process, holdLabel(id));
		checkAborted();
		hold.say("deploying");
		try {
			await deploy(endpoint, deployment);
		} catch (error) {
			if (!(error instanceof RemoteBuildError && error.diagnostic.kind === "deployment-failed")) removal = "left to the host";
			throw error;
		} finally {
			if (removal === "awaited") hold.say("settled");
		}
		checkAborted();
	} catch (error) {
		await end();
		throw error;
	}
	return {
		endpoint,
		bootstrapped: hold.bootstrapped,
		markBootstrapped: () => hold.say("bootstrapped"),
		ended: hold.closed.then(end),
		end,
	};
}

export async function startContainer(
	host: HostConfig,
	spec: ContainerSpec,
	copy: MountedCopy | null,
	signal: AbortSignal,
): Promise<HeldContainer> {
	const held = await holdDeployment(host, spec, { kind: "service" }, copy, signal);
	try {
		await waitRunning(held.endpoint, host, spec.name);
		return held;
	} catch (error) {
		await held.end();
		throw error;
	}
}

export async function runOnce(
	host: HostConfig,
	spec: ContainerSpec,
	command: { readonly entrypoint: string | null; readonly argv: readonly string[] },
	options: { readonly timeoutMs: number; readonly copy: MountedCopy | null; readonly signal: AbortSignal },
): Promise<OnceResult> {
	const held = await holdDeployment(host, spec, { kind: "once", ...command }, options.copy, options.signal);
	try {
		const exitCode = await waitExited(held.endpoint, host, spec.name, options);
		const output = await containerOutput(held.endpoint, host, spec.name);
		if (exitCode === 0 && options.copy !== null) held.markBootstrapped();
		return { exitCode, output };
	} finally {
		await held.end();
	}
}

export async function buildImage(
	host: HostConfig,
	spec: ImageBuildSpec,
	options: { readonly timeoutMs: number; readonly signal: AbortSignal },
): Promise<OnceResult> {
	return runOnce(
		host,
		{
			name: spec.name,
			image: "docker:cli",
			workdir: null,
			mounts: ["/var/run/docker.sock:/var/run/docker.sock", `${spec.contextPath}:/ctx:ro`],
			env: {},
		},
		{
			entrypoint: "docker",
			argv: ["build", "--progress=plain", "--tag", spec.image, "--file", `/ctx/${spec.dockerfile}`, "/ctx"],
		},
		{ ...options, copy: null },
	);
}
