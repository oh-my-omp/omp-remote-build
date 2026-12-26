import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { RemoteBuildError } from "./diagnostics.ts";
import { runResult } from "./run.ts";
import type { ContainerSpec, HostConfig, OnceResult } from "./types.ts";

export interface Endpoint {
	readonly host: string;
	readonly key: string;
	readonly secret: string;
}

interface ManagedConfig {
	readonly server_id: string;
	readonly swarm_id: string;
	readonly image: { readonly type: "Image"; readonly params: { readonly image: string } };
	readonly command: string;
	readonly volumes: string;
	readonly environment: string;
	readonly extra_args: readonly string[];
	readonly restart: "no";
	readonly skip_secret_interp: true;
}

interface Deployment {
	readonly id: string;
	readonly name: string;
}

type Request =
	| { readonly endpoint: "read"; readonly type: "ListServers"; readonly params: Record<string, never> }
	| { readonly endpoint: "read"; readonly type: "GetServer"; readonly params: { readonly server: string } }
	| {
			readonly endpoint: "read";
			readonly type: "ListFullDeployments";
			readonly params: { readonly query: { readonly names: readonly string[] } };
	  }
	| { readonly endpoint: "read"; readonly type: "GetUpdate"; readonly params: { readonly id: string } }
	| { readonly endpoint: "read"; readonly type: "InspectDockerImage"; readonly params: { readonly server: string; readonly image: string } }
	| {
			readonly endpoint: "read";
			readonly type: "InspectDockerContainer";
			readonly params: { readonly server: string; readonly container: string };
	  }
	| {
			readonly endpoint: "read";
			readonly type: "GetContainerLog";
			readonly params: { readonly server: string; readonly container: string; readonly tail: number; readonly timestamps: false };
	  }
	| {
			readonly endpoint: "write";
			readonly type: "CreateDeployment";
			readonly params: { readonly name: string; readonly config: ManagedConfig };
	  }
	| {
			readonly endpoint: "write";
			readonly type: "UpdateDeployment";
			readonly params: { readonly id: string; readonly config: ManagedConfig };
	  }
	| { readonly endpoint: "write"; readonly type: "DeleteDeployment"; readonly params: { readonly id: string } }
	| {
			readonly endpoint: "execute";
			readonly type: "Deploy";
			readonly params: { readonly deployment: string; readonly stop_signal: null; readonly stop_time: null };
	  };

type Update =
	| { readonly id: string; readonly status: "Queued" | "InProgress" }
	| { readonly id: string; readonly status: "Complete"; readonly success: boolean };

export type ContainerProcess =
	| { readonly kind: "service" }
	| { readonly kind: "once"; readonly entrypoint: string | null; readonly argv: readonly string[] };

function record(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new RemoteBuildError({ kind: "komodo-shape", field, expected: "object" });
	}
	return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
	if (typeof value !== "string") throw new RemoteBuildError({ kind: "komodo-shape", field, expected: "string" });
	return value;
}

function boolean(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") throw new RemoteBuildError({ kind: "komodo-shape", field, expected: "boolean" });
	return value;
}

function number(value: unknown, field: string): number {
	if (typeof value !== "number") throw new RemoteBuildError({ kind: "komodo-shape", field, expected: "number" });
	return value;
}

function array(value: unknown, field: string): readonly unknown[] {
	if (!Array.isArray(value)) throw new RemoteBuildError({ kind: "komodo-shape", field, expected: "array" });
	return value;
}

function mongoId(value: unknown): string {
	return string(record(record(value, "resource")._id, "_id").$oid, "_id.$oid");
}

export async function loadEndpoint(host: HostConfig): Promise<Endpoint> {
	const { endpoint, endpointsDir } = host.komodo;
	const path = join(endpointsDir, `${endpoint}.toml`);
	let parsed: unknown;
	try {
		parsed = Bun.TOML.parse(await Bun.file(path).text());
	} catch {
		// TOML diagnostics may contain the original line, including a credential.
		throw new RemoteBuildError({ kind: "km-endpoint-read", path });
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new RemoteBuildError({ kind: "km-endpoint-read", path });
	}
	const fields = new Map<string, unknown>(Object.entries(parsed));
	const field = (name: "host" | "bao_path"): string => {
		const value = fields.get(name);
		if (typeof value !== "string" || value.length === 0 || /[\r\n\0]/.test(value)) {
			throw new RemoteBuildError({ kind: "km-endpoint-field", endpoint, path, field: name });
		}
		return value;
	};
	const variable = (name: "key_field" | "secret_field"): string => {
		const value = fields.get(name);
		if (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
			throw new RemoteBuildError({ kind: "km-endpoint-field", endpoint, path, field: name });
		}
		return value;
	};
	const url = field("host");
	const baoPath = field("bao_path");
	const keyField = variable("key_field");
	const secretField = variable("secret_field");
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		throw new RemoteBuildError({ kind: "km-endpoint-url", endpoint, reason: "url" });
	}
	if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
		throw new RemoteBuildError({ kind: "km-endpoint-url", endpoint, reason: "url" });
	}
	if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
		throw new RemoteBuildError({ kind: "km-endpoint-url", endpoint, reason: "components" });
	}
	const [key, secret] = await Promise.all([baoValue(host, baoPath, keyField), baoValue(host, baoPath, secretField)]);
	return { host: url.replace(/\/+$/, ""), key, secret };
}

async function baoValue(host: HostConfig, baoPath: string, field: string): Promise<string> {
	let result: { code: number; stdout: string; stderr: string };
	try {
		result = await runResult([host.bin.baoExec, "run", "--path", baoPath, "--", "printenv", field]);
	} catch {
		throw new RemoteBuildError({ kind: "bao-exec-spawn", command: host.bin.baoExec, baoPath });
	}
	if (result.code !== 0) {
		throw new RemoteBuildError({ kind: "bao-exec-exit", baoPath, field, code: result.code });
	}
	const value = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
	if (value === "" || /[\r\n\0]/.test(value)) {
		throw new RemoteBuildError({ kind: "bao-exec-value", baoPath, field });
	}
	return value;
}

async function send(endpoint: Endpoint, operation: Request): Promise<Response> {
	try {
		return await fetch(`${endpoint.host}/${operation.endpoint}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "x-api-key": endpoint.key, "x-api-secret": endpoint.secret },
			body: JSON.stringify({ type: operation.type, params: operation.params }),
			signal: AbortSignal.timeout(30_000),
		});
	} catch {
		throw new RemoteBuildError({ kind: "komodo-network", operation: operation.type, host: endpoint.host });
	}
}

function failure(operation: Request, response: Response): Error {
	return new RemoteBuildError({ kind: "komodo-http", operation: operation.type, status: response.status });
}

async function json(operation: Request, response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch {
		throw new RemoteBuildError({ kind: "komodo-json", operation: operation.type });
	}
}

async function request(endpoint: Endpoint, operation: Request): Promise<unknown> {
	const response = await send(endpoint, operation);
	if (!response.ok) {
		// Error bodies and execution logs may echo environment values; never expose them.
		await response.body?.cancel();
		throw failure(operation, response);
	}
	return json(operation, response);
}

async function requestOrAbsent(endpoint: Endpoint, operation: Request, absent: RegExp): Promise<unknown | undefined> {
	const response = await send(endpoint, operation);
	if (response.ok) return json(operation, response);
	if (response.status === 500) {
		let body: unknown;
		try {
			body = await response.json();
		} catch {
			body = undefined;
		}
		if (typeof body === "object" && body !== null) {
			if ("error" in body && typeof body.error === "string" && absent.test(body.error)) return undefined;
			if ("trace" in body && Array.isArray(body.trace) && body.trace.some((entry) => typeof entry === "string" && absent.test(entry)))
				return undefined;
		}
		throw failure(operation, response);
	}
	await response.body?.cancel();
	throw failure(operation, response);
}

function parseDeployment(value: unknown): Deployment {
	const resource = record(value, "Deployment");
	return { id: mongoId(resource), name: string(resource.name, "Deployment.name") };
}

function parseUpdate(value: unknown): Update {
	const update = record(value, "Update");
	const id = mongoId(update);
	switch (update.status) {
		case "Queued":
		case "InProgress":
			return { id, status: update.status };
		case "Complete":
			return { id, status: "Complete", success: boolean(update.success, "Update.success") };
		default:
			throw new RemoteBuildError({ kind: "komodo-variant", variant: "update" });
	}
}

function shellWord(value: string): string {
	if (/[\r\n\0]/.test(value) || value.includes(" #")) {
		throw new RemoteBuildError({ kind: "komodo-value", reason: "shell" });
	}
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function commandWord(value: string): string {
	if (/[\r\n\0]/.test(value)) throw new RemoteBuildError({ kind: "komodo-value", reason: "command" });
	return `'${value.replace(/'/g, "'\\''")}'`;
}

function managedConfig(spec: ContainerSpec, process: ContainerProcess, label: string, server: string): ManagedConfig {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(spec.name)) throw new RemoteBuildError({ kind: "komodo-value", reason: "name" });
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_./:@+-]*$/.test(spec.image)) throw new RemoteBuildError({ kind: "komodo-value", reason: "image" });
	if (spec.workdir !== null && !spec.workdir.startsWith("/")) throw new RemoteBuildError({ kind: "komodo-value", reason: "workdir" });
	const volumes = spec.mounts.map((mount) => {
		const separator = mount.indexOf(":");
		if (separator <= 0 || separator === mount.length - 1 || mount.slice(0, separator).includes("=")) {
			throw new RemoteBuildError({ kind: "komodo-value", reason: "volume" });
		}
		return `${shellWord(mount.slice(0, separator))}:${shellWord(mount.slice(separator + 1))}`;
	});
	const environment = Object.keys(spec.env)
		.sort()
		.map((name) => {
			if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) throw new RemoteBuildError({ kind: "komodo-value", reason: "env" });
			return `${name}=${shellWord(spec.env[name]!)}`;
		})
		.join("\n");
	const extraArgs = [
		...["--label", label],
		...(process.kind === "service" ? ["--init", "--rm"] : []),
		...(spec.workdir === null ? [] : ["--workdir", shellWord(spec.workdir)]),
	];
	if (process.kind === "once" && process.entrypoint !== null) extraArgs.push("--entrypoint", shellWord(process.entrypoint));
	return {
		server_id: server,
		swarm_id: "",
		image: { type: "Image", params: { image: spec.image } },
		command: process.kind === "service" ? "sleep infinity" : process.argv.map(commandWord).join(" "),
		volumes: volumes.length === 0 ? "" : `${volumes.join("\n")}\n`,
		environment: environment ? `${environment}\n` : "",
		extra_args: extraArgs,
		restart: "no",
		skip_secret_interp: true,
	};
}

export async function deploy(endpoint: Endpoint, deployment: string): Promise<void> {
	let update = parseUpdate(
		await request(endpoint, {
			endpoint: "execute",
			type: "Deploy",
			params: { deployment, stop_signal: null, stop_time: null },
		}),
	);
	const deadline = Date.now() + 10 * 60_000;
	while (update.status !== "Complete") {
		if (Date.now() >= deadline) throw new RemoteBuildError({ kind: "deployment-timeout", deployment, update: update.id });
		await Bun.sleep(1_000);
		update = parseUpdate(await request(endpoint, { endpoint: "read", type: "GetUpdate", params: { id: update.id } }));
	}
	if (!update.success) throw new RemoteBuildError({ kind: "deployment-failed", deployment, update: update.id });
}

export async function waitRunning(endpoint: Endpoint, host: HostConfig, container: string): Promise<void> {
	const deadline = Date.now() + 60_000;
	for (;;) {
		const inspected = await inspectContainer(endpoint, host, container);
		if (inspected !== undefined && boolean(inspected.Running, "State.Running")) return;
		if (Date.now() >= deadline) {
			const state = inspected === undefined ? "absent" : string(inspected.Status, "State.Status");
			throw new RemoteBuildError({ kind: "deployment-not-running", deployment: container, state });
		}
		await Bun.sleep(1_000);
	}
}

export async function upsertDeployment(
	endpoint: Endpoint,
	host: HostConfig,
	spec: ContainerSpec,
	process: ContainerProcess,
	label: string,
): Promise<string> {
	const server = await request(endpoint, { endpoint: "read", type: "GetServer", params: { server: host.komodo.server } });
	const desired = managedConfig(spec, process, label, mongoId(server));
	const resources = array(
		await request(endpoint, {
			endpoint: "read",
			type: "ListFullDeployments",
			params: { query: { names: [spec.name] } },
		}),
		"ListFullDeployments",
	).map(parseDeployment);
	const existing = resources.find((deployment) => deployment.name === spec.name);
	if (existing === undefined) {
		const params = { name: spec.name, config: desired };
		return parseDeployment(await request(endpoint, { endpoint: "write", type: "CreateDeployment", params })).id;
	}
	await request(endpoint, { endpoint: "write", type: "UpdateDeployment", params: { id: existing.id, config: desired } });
	return existing.id;
}

export async function deleteDeployment(endpoint: Endpoint, id: string): Promise<void> {
	await request(endpoint, { endpoint: "write", type: "DeleteDeployment", params: { id } });
}

async function inspectContainer(endpoint: Endpoint, host: HostConfig, container: string): Promise<Record<string, unknown> | undefined> {
	const response = await requestOrAbsent(
		endpoint,
		{
			endpoint: "read",
			type: "InspectDockerContainer",
			params: { server: host.komodo.server, container },
		},
		/No such container/,
	);
	return response === undefined ? undefined : record(record(response, "InspectDockerContainer").State, "State");
}

export async function waitExited(
	endpoint: Endpoint,
	host: HostConfig,
	container: string,
	options: { readonly timeoutMs: number; readonly signal: AbortSignal },
): Promise<number> {
	const { timeoutMs, signal } = options;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		if (signal.aborted) throw new RemoteBuildError({ kind: "container-aborted", name: container });
		const state = await inspectContainer(endpoint, host, container);
		if (state === undefined) throw new RemoteBuildError({ kind: "container-disappeared", name: container });
		if (state.Status === "exited" || state.Status === "dead") return number(state.ExitCode, "State.ExitCode");
		if (Date.now() >= deadline) {
			throw new RemoteBuildError({ kind: "container-timeout", name: container, minutes: Math.round(timeoutMs / 60_000) });
		}
		await setTimeout(2_000, undefined, { signal }).catch(() => {});
	}
}

export async function containerOutput(endpoint: Endpoint, host: HostConfig, container: string): Promise<OnceResult["output"]> {
	const log = record(
		await request(endpoint, {
			endpoint: "read",
			type: "GetContainerLog",
			params: { server: host.komodo.server, container, tail: 300, timestamps: false },
		}),
		"GetContainerLog",
	);
	const stdout = string(log.stdout, "GetContainerLog.stdout");
	const stderr = string(log.stderr, "GetContainerLog.stderr");
	return [stdout.trimEnd(), stderr && `[stderr]\n${stderr.trimEnd()}`].filter((part) => part !== "").join("\n");
}

export async function imageExists(host: HostConfig, image: string): Promise<boolean> {
	const endpoint = await loadEndpoint(host);
	const response = await requestOrAbsent(
		endpoint,
		{
			endpoint: "read",
			type: "InspectDockerImage",
			params: { server: host.komodo.server, image },
		},
		/No such image/,
	);
	return response !== undefined;
}

export async function containerRunning(host: HostConfig, name: string): Promise<boolean> {
	const inspected = await inspectContainer(await loadEndpoint(host), host, name);
	return inspected !== undefined && boolean(inspected.Running, "State.Running");
}

export async function komodoReachable(host: HostConfig): Promise<void> {
	const endpoint = await loadEndpoint(host);
	array(await request(endpoint, { endpoint: "read", type: "ListServers", params: {} }), "ListServers");
}
