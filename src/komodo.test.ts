import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteBuildError } from "./diagnostics.ts";
import { containerRunning, ensureContainer, execTransport, komodoReachable, runOnce } from "./komodo.ts";
import type { ContainerSpec, HostConfig } from "./types.ts";

const BAO_PATH = "kv/test/creds";
const ENDPOINT = "core-probe";
const SCRIPT_PROLOGUE = `#!/bin/sh\nwhile [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done\nshift\n`;
const STATE_POLL_BYTES = 64;
const INSPECT_BYTES = 4096;

const previousLang = process.env.OMOMP_LANG;
const tempDirs: string[] = [];

beforeAll(() => {
	process.env.OMOMP_LANG = "en";
});

afterAll(() => {
	if (previousLang === undefined) delete process.env.OMOMP_LANG;
	else process.env.OMOMP_LANG = previousLang;
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
	readonly dir: string;
	readonly host: HostConfig;
	readonly endpointPath: string;
	writeEndpoint(text: string): void;
	writeScript(body: string): void;
	writeValue(field: "key" | "secret", value: string): void;
}

let fixtureCount = 0;

function fixture(origin: string): Fixture {
	const dir = mkdtempSync(join(tmpdir(), `rb-komodo-${fixtureCount++}-`));
	tempDirs.push(dir);
	const endpointsDir = join(dir, "endpoints");
	mkdirSync(endpointsDir, { recursive: true });
	const endpointPath = join(endpointsDir, `${ENDPOINT}.toml`);
	const baoExec = join(dir, "bao-exec");
	const keyFile = join(dir, "key");
	const secretFile = join(dir, "secret");
	writeFileSync(keyFile, "K-test\n");
	writeFileSync(secretFile, "S-test\n");
	const writeScript = (body: string): void => {
		writeFileSync(baoExec, body);
		chmodSync(baoExec, 0o755);
	};
	const writeEndpoint = (text: string): void => writeFileSync(endpointPath, text);
	writeScript(`${SCRIPT_PROLOGUE}STUB_KEY="$(cat '${keyFile}')" STUB_SECRET="$(cat '${secretFile}')" "$@"\n`);
	writeEndpoint(`host = "${origin}"\nbao_path = "${BAO_PATH}"\nkey_field = "STUB_KEY"\nsecret_field = "STUB_SECRET"\n`);
	return {
		dir,
		host: {
			ssh: "stub-host",
			remoteRoot: "/srv/remote-build",
			komodo: { endpoint: ENDPOINT, server: "stub-server", endpointsDir },
			bin: { km: "km", mutagen: "mutagen", baoExec },
		},
		endpointPath,
		writeEndpoint,
		writeScript,
		writeValue: (field, value) => writeFileSync(field === "key" ? keyFile : secretFile, `${value}\n`),
	};
}

interface SeenRequest {
	readonly method: string;
	readonly path: string;
	readonly key: string | null;
	readonly secret: string | null;
	readonly type: unknown;
	readonly params: unknown;
}

function serve(): { readonly url: string; readonly seen: SeenRequest[]; stop(): void } {
	const seen: SeenRequest[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { type?: unknown; params?: unknown };
			seen.push({
				method: request.method,
				path: new URL(request.url).pathname,
				key: request.headers.get("x-api-key"),
				secret: request.headers.get("x-api-secret"),
				type: body.type,
				params: body.params,
			});
			return Response.json([]);
		},
	});
	return {
		url: server.url.origin,
		seen,
		stop: () => {
			server.stop(true);
		},
	};
}

function deploymentDoc(spec: ContainerSpec): unknown {
	return {
		_id: { $oid: "507f1f77bcf86cd799439011" },
		name: spec.name,
		config: {
			server_id: "server-oid-1",
			swarm_id: "",
			image: { type: "Image", params: { image: spec.image } },
			command: "sleep infinity",
			volumes: "",
			environment: "",
			extra_args: [],
			restart: "unless-stopped",
			skip_secret_interp: true,
		},
	};
}

const SERVER = { _id: { $oid: "server-oid-1" } };
const DEPLOYED = { _id: { $oid: "507f191e810c19729de860ea" }, status: "Complete", success: true };

function inspectDoc(running: boolean, status: string, exitCode: number): unknown {
	return {
		Id: "deadbeef".repeat(16),
		State: { Status: status, Running: running, Paused: false, Restarting: false, Dead: status === "dead", ExitCode: exitCode, Error: "" },
		Config: { Env: ["PATH=/usr/bin"], Cmd: ["sleep", "infinity"], Labels: { pad: "x".repeat(1024) } },
		Mounts: [{ Type: "bind", Source: "/srv/remote-build/test", Destination: "/workspace", pad: "y".repeat(1024) }],
		NetworkSettings: { Networks: { bridge: { pad: "z".repeat(1024) } } },
	};
}

type Scripted =
	| { readonly kind: "ok"; readonly type: string; readonly body: unknown }
	| { readonly kind: "absent"; readonly type: string; readonly error: string };

interface Exchange {
	readonly type: string;
	readonly bytes: number;
}

function ok(type: string, body: unknown): Scripted {
	return { kind: "ok", type, body };
}

function serveScript(script: readonly Scripted[]): {
	readonly url: string;
	readonly exchanges: Exchange[];
	leftover(): string[];
	stop(): void;
} {
	const queue = [...script];
	const exchanges: Exchange[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { type?: unknown };
			const type = String(body.type);
			const next = queue[0]?.type === type ? queue.shift() : undefined;
			const [status, text] =
				next === undefined
					? [500, JSON.stringify({ error: `unexpected ${type}` })]
					: next.kind === "ok"
						? [200, JSON.stringify(next.body)]
						: [500, JSON.stringify({ error: next.error, trace: [] })];
			exchanges.push({ type, bytes: Buffer.byteLength(text) });
			return new Response(text, { status, headers: { "Content-Type": "application/json" } });
		},
	});
	return {
		url: server.url.origin,
		exchanges,
		leftover: () => queue.map((entry) => entry.type),
		stop: () => {
			server.stop(true);
		},
	};
}

function pollingViolations(exchanges: readonly Exchange[], polls: { readonly states: number; readonly inspects: number }): string[] {
	const states = exchanges.filter((exchange) => exchange.type === "GetDeploymentContainer");
	const inspects = exchanges.filter((exchange) => exchange.type === "InspectDockerContainer");
	const violations: string[] = [];
	if (states.length !== polls.states) violations.push(`GetDeploymentContainer: ${states.length} requests for ${polls.states} polls`);
	if (inspects.length > polls.inspects)
		violations.push(`InspectDockerContainer: ${inspects.length} requests, at most ${polls.inspects} allowed`);
	const bytes = [...states, ...inspects].reduce((total, exchange) => total + exchange.bytes, 0);
	const budget = polls.states * STATE_POLL_BYTES + polls.inspects * INSPECT_BYTES;
	if (bytes > budget) violations.push(`polling read ${bytes} B, over the ${budget} B budget`);
	return violations;
}

function serveDeployment(spec: ContainerSpec): { readonly url: string; readonly types: unknown[]; stop(): void } {
	const types: unknown[] = [];
	const responses: Readonly<Record<string, unknown>> = {
		GetServer: SERVER,
		ListFullDeployments: [deploymentDoc(spec)],
		Deploy: DEPLOYED,
		GetDeploymentContainer: { state: "running" },
	};
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as { type?: unknown };
			types.push(body.type);
			const response = typeof body.type === "string" ? responses[body.type] : undefined;
			return response === undefined ? Response.json({ error: "unexpected" }, { status: 500 }) : Response.json(response);
		},
	});
	return {
		url: server.url.origin,
		types,
		stop: () => {
			server.stop(true);
		},
	};
}

async function rejection(call: Promise<unknown>): Promise<RemoteBuildError> {
	try {
		await call;
	} catch (error) {
		expect(error).toBeInstanceOf(RemoteBuildError);
		return error as RemoteBuildError;
	}
	throw new Error("expected the call to reject");
}

function expectNoSecretValues(error: RemoteBuildError): void {
	const rendered = `${error.message}\n${JSON.stringify(error.diagnostic)}`;
	expect(rendered).not.toContain("K-test");
	expect(rendered).not.toContain("S-test");
}

const ARGV = ["km", "exec", "--server", "stub-server"];

async function opened(host: HostConfig, container: string): Promise<readonly string[]> {
	return (await execTransport(host, container, "bash")).open(async (command) => command);
}

test("komodoReachable authenticates with OpenBao values and execTransport builds the km argv", async () => {
	const stub = serve();
	const f = fixture(stub.url);
	try {
		await komodoReachable(f.host);

		expect(stub.seen).toHaveLength(1);
		const seen = stub.seen[0]!;
		expect(seen.method).toBe("POST");
		expect(seen.path).toBe("/read");
		expect(seen.type).toBe("ListServers");
		expect(seen.params).toEqual({});
		expect(seen.key).toBe("K-test");
		expect(seen.secret).toBe("S-test");

		const transport = await execTransport(f.host, "rb-test", "bash");
		expect(await transport.open(async (command) => command)).toEqual([...ARGV, "rb-test", "bash"]);
		expect(transport.env).toEqual({
			KOMODO_CLI_HOST: stub.url,
			KOMODO_CLI_KEY: "K-test",
			KOMODO_CLI_SECRET: "S-test",
		});
		expect(stub.seen).toHaveLength(1);
	} finally {
		stub.stop();
	}
});

test("after a redeploy one km client replaces the km terminal, also while it is still opening, and a failed open leaves that to the next", async () => {
	const spec: ContainerSpec = { name: "rb-recreated", image: "img:test", workdir: null, mounts: [], env: {} };
	const stub = serveDeployment(spec);
	const f = fixture(stub.url);
	try {
		await ensureContainer(f.host, spec, "redeploy");
		expect(stub.types).toContain("Deploy");

		const recreating = [...ARGV, "--recreate", spec.name, "bash"];
		const reusing = [...ARGV, spec.name, "bash"];
		expect(await opened(f.host, "rb-untouched")).toEqual([...ARGV, "rb-untouched", "bash"]);
		const [first, second] = await Promise.all([execTransport(f.host, spec.name, "bash"), execTransport(f.host, spec.name, "bash")]);
		const pending = Promise.withResolvers<void>();
		const commands: (readonly string[])[] = [];
		const failing = first.open(async (command) => {
			commands.push(command);
			await pending.promise;
		});
		await second.open(async (command) => void commands.push(command));
		expect(commands).toEqual([recreating, reusing]);

		pending.reject(new Error("no terminal opened"));
		await expect(failing).rejects.toThrow("no terminal opened");
		expect(await opened(f.host, spec.name)).toEqual(recreating);
		expect(await opened(f.host, spec.name)).toEqual(reusing);
	} finally {
		stub.stop();
	}
});

test("a redeploy while a km client is opening makes the next one replace the km terminal again", async () => {
	const spec: ContainerSpec = { name: "rb-redeployed", image: "img:test", workdir: null, mounts: [], env: {} };
	const stub = serveDeployment(spec);
	const f = fixture(stub.url);
	try {
		await ensureContainer(f.host, spec, "redeploy");
		const transport = await execTransport(f.host, spec.name, "bash");
		await transport.open(() => ensureContainer(f.host, spec, "redeploy"));
		expect(await opened(f.host, spec.name)).toEqual([...ARGV, "--recreate", spec.name, "bash"]);
		expect(await opened(f.host, spec.name)).toEqual([...ARGV, spec.name, "bash"]);
	} finally {
		stub.stop();
	}
});

test("ensure on a running unchanged container keeps the existing km terminal", async () => {
	const spec: ContainerSpec = { name: "rb-kept", image: "img:test", workdir: null, mounts: [], env: {} };
	const stub = serveDeployment(spec);
	const f = fixture(stub.url);
	try {
		await ensureContainer(f.host, spec, "ensure");
		expect(stub.types).not.toContain("Deploy");
		expect(await opened(f.host, spec.name)).toEqual([...ARGV, spec.name, "bash"]);
	} finally {
		stub.stop();
	}
});

test("containerRunning answers from the deployment state alone and inspects the container only for an unknown state", async () => {
	const states: readonly (readonly [string, boolean])[] = [
		["running", true],
		["paused", true],
		["restarting", true],
		["stopping", true],
		["removing", true],
		["exited", false],
		["created", false],
		["not_deployed", false],
	];
	const stub = serveScript([
		...states.map(([state]) => ok("GetDeploymentContainer", { state })),
		{ kind: "absent", type: "GetDeploymentContainer", error: "Did not find any Deployment matching rb-light" },
		ok("GetDeploymentContainer", { state: "unknown" }),
		ok("InspectDockerContainer", inspectDoc(true, "running", 0)),
	]);
	const f = fixture(stub.url);
	try {
		const answers: (readonly [string, boolean])[] = [];
		for (const state of [...states.map(([name]) => name), "absent", "unknown"]) {
			answers.push([state, await containerRunning(f.host, "rb-light")]);
		}
		expect(answers).toEqual([...states, ["absent", false], ["unknown", true]]);
		expect(stub.leftover()).toEqual([]);
		expect(pollingViolations(stub.exchanges, { states: states.length + 2, inspects: 1 })).toEqual([]);
	} finally {
		stub.stop();
	}
});

test("ensureContainer waits for a deploy through the deployment state and never inspects the container", async () => {
	const matched: ContainerSpec = { name: "rb-light-created", image: "img:test", workdir: null, mounts: [], env: {} };
	const fresh: ContainerSpec = { name: "rb-light-fresh", image: "img:test", workdir: null, mounts: [], env: {} };
	const stub = serveScript([
		ok("GetServer", SERVER),
		ok("ListFullDeployments", [deploymentDoc(matched)]),
		ok("GetDeploymentContainer", { state: "created" }),
		ok("Deploy", DEPLOYED),
		ok("GetDeploymentContainer", { state: "running" }),
		ok("GetServer", SERVER),
		ok("ListFullDeployments", []),
		ok("CreateDeployment", deploymentDoc(fresh)),
		ok("Deploy", DEPLOYED),
		ok("GetDeploymentContainer", { state: "running" }),
	]);
	const f = fixture(stub.url);
	try {
		await ensureContainer(f.host, matched, "ensure");
		await ensureContainer(f.host, fresh, "ensure");
		expect(stub.leftover()).toEqual([]);
		expect(stub.exchanges.map((exchange) => exchange.type)).not.toContain("GetUpdate");
		expect(pollingViolations(stub.exchanges, { states: 3, inspects: 0 })).toEqual([]);
	} finally {
		stub.stop();
	}
});

test("runOnce polls the deployment state, inspects once for the exit code, and reads no log once the container is gone", async () => {
	const spec: ContainerSpec = { name: "rb-light-once", image: "img:test", workdir: null, mounts: [], env: {} };
	const prologue = [
		ok("GetServer", SERVER),
		ok("ListFullDeployments", []),
		ok("CreateDeployment", deploymentDoc(spec)),
		ok("Deploy", DEPLOYED),
	];
	const log = ok("GetContainerLog", { stdout: "build output\n", stderr: "warn: deprecated\n" });
	const stub = serveScript([
		...prologue,
		ok("GetDeploymentContainer", { state: "exited" }),
		ok("InspectDockerContainer", inspectDoc(false, "exited", 7)),
		log,
		...prologue,
		ok("GetDeploymentContainer", { state: "unknown" }),
		ok("InspectDockerContainer", inspectDoc(false, "dead", 9)),
		log,
		...prologue,
		ok("GetDeploymentContainer", { state: "not_deployed" }),
	]);
	const f = fixture(stub.url);
	const command = { entrypoint: "echo", argv: ["hi"] };
	try {
		expect(await runOnce(f.host, spec, command, { timeoutMs: 60_000 })).toEqual({
			exitCode: 7,
			output: "build output\n[stderr]\nwarn: deprecated",
		});
		expect((await runOnce(f.host, spec, command, { timeoutMs: 60_000 })).exitCode).toBe(9);
		const gone = await rejection(runOnce(f.host, spec, command, { timeoutMs: 60_000 }));
		expect(gone.diagnostic).toEqual({ kind: "container-disappeared", name: spec.name });
		expect(stub.leftover()).toEqual([]);
		expect(stub.exchanges.filter((exchange) => exchange.type === "GetContainerLog")).toHaveLength(2);
		expect(pollingViolations(stub.exchanges, { states: 3, inspects: 2 })).toEqual([]);
	} finally {
		stub.stop();
	}
});

test("the polling budget flags a full container inspect per poll and an oversized state answer", async () => {
	const heavy = inspectDoc(true, "running", 0);
	const stub = serveScript([
		ok("InspectDockerContainer", heavy),
		ok("InspectDockerContainer", heavy),
		ok("InspectDockerContainer", heavy),
		ok("GetDeploymentContainer", heavy),
	]);
	try {
		for (const type of ["InspectDockerContainer", "InspectDockerContainer", "InspectDockerContainer", "GetDeploymentContainer"]) {
			const response = await fetch(`${stub.url}/read`, { method: "POST", body: JSON.stringify({ type, params: {} }) });
			await response.text();
		}
		const full = stub.exchanges.slice(0, 3);
		const inspectBytes = full.reduce((total, exchange) => total + exchange.bytes, 0);
		expect(pollingViolations(full, { states: 3, inspects: 0 })).toEqual([
			"GetDeploymentContainer: 0 requests for 3 polls",
			"InspectDockerContainer: 3 requests, at most 0 allowed",
			`polling read ${inspectBytes} B, over the ${3 * STATE_POLL_BYTES} B budget`,
		]);
		const oversized = stub.exchanges.slice(3);
		expect(pollingViolations(oversized, { states: 1, inspects: 0 })).toEqual([
			`polling read ${oversized[0]!.bytes} B, over the ${STATE_POLL_BYTES} B budget`,
		]);
	} finally {
		stub.stop();
	}
});

test("every Komodo operation reloads the OpenBao fields", async () => {
	const stub = serve();
	const f = fixture(stub.url);
	try {
		await komodoReachable(f.host);
		f.writeValue("key", "K-rotated");
		f.writeValue("secret", "S-rotated");

		const transport = await execTransport(f.host, "rb-test", "bash");
		expect(transport.env).toEqual({
			KOMODO_CLI_HOST: stub.url,
			KOMODO_CLI_KEY: "K-rotated",
			KOMODO_CLI_SECRET: "S-rotated",
		});

		await komodoReachable(f.host);
		expect(stub.seen.map((entry) => [entry.key, entry.secret])).toEqual([
			["K-test", "S-test"],
			["K-rotated", "S-rotated"],
		]);
	} finally {
		stub.stop();
	}
});

test("missing endpoint file reports km-endpoint-read with its path", async () => {
	const f = fixture("http://127.0.0.1:1");
	rmSync(f.endpointPath);

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic).toEqual({ kind: "km-endpoint-read", path: f.endpointPath });
	expect(error.message).toContain(f.endpointPath);
	expectNoSecretValues(error);
});

test("endpoint file that is not TOML reports km-endpoint-read without the parse text", async () => {
	const f = fixture("http://127.0.0.1:1");
	f.writeEndpoint('host = "http://127.0.0.1:1\nbao_path = "kv/test/creds"\n');

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic).toEqual({ kind: "km-endpoint-read", path: f.endpointPath });
	expect(error.message).toContain(f.endpointPath);
	expectNoSecretValues(error);
});

test("missing bao_path reports km-endpoint-field for the endpoint", async () => {
	const f = fixture("http://127.0.0.1:1");
	f.writeEndpoint(`host = "http://127.0.0.1:1"\nkey_field = "STUB_KEY"\nsecret_field = "STUB_SECRET"\n`);

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic).toEqual({ kind: "km-endpoint-field", endpoint: ENDPOINT, path: f.endpointPath, field: "bao_path" });
	expect(error.message).toContain(ENDPOINT);
	expect(error.message).toContain("bao_path");
	expectNoSecretValues(error);
});

test("invalid key_field reports km-endpoint-field for the endpoint", async () => {
	const f = fixture("http://127.0.0.1:1");
	f.writeEndpoint(`host = "http://127.0.0.1:1"\nbao_path = "${BAO_PATH}"\nkey_field = "bad-name"\nsecret_field = "STUB_SECRET"\n`);

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic).toEqual({ kind: "km-endpoint-field", endpoint: ENDPOINT, path: f.endpointPath, field: "key_field" });
	expect(error.message).toContain(ENDPOINT);
	expect(error.message).toContain("key_field");
	expectNoSecretValues(error);
});

test("non-HTTP host reports km-endpoint-url", async () => {
	const f = fixture("http://127.0.0.1:1");
	f.writeEndpoint(`host = "ftp://x"\nbao_path = "${BAO_PATH}"\nkey_field = "STUB_KEY"\nsecret_field = "STUB_SECRET"\n`);

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic).toEqual({ kind: "km-endpoint-url", endpoint: ENDPOINT, reason: "url" });
	expect(error.message).toContain(ENDPOINT);
	expectNoSecretValues(error);
});

test("host with embedded credentials reports km-endpoint-url components", async () => {
	const f = fixture("http://127.0.0.1:1");
	f.writeEndpoint(`host = "http://u:p@h"\nbao_path = "${BAO_PATH}"\nkey_field = "STUB_KEY"\nsecret_field = "STUB_SECRET"\n`);

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic).toEqual({ kind: "km-endpoint-url", endpoint: ENDPOINT, reason: "components" });
	expect(error.message).toContain(ENDPOINT);
	expectNoSecretValues(error);
});

test("failing bao-exec reports bao-exec-exit with the code", async () => {
	const f = fixture("http://127.0.0.1:1");
	f.writeScript(`${SCRIPT_PROLOGUE}echo K-test\necho K-test >&2\nexit 3\n`);

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic.kind).toBe("bao-exec-exit");
	if (error.diagnostic.kind !== "bao-exec-exit") throw new Error("expected bao-exec-exit");
	expect(error.diagnostic.baoPath).toBe(BAO_PATH);
	expect(error.diagnostic.code).toBe(3);
	expect(["STUB_KEY", "STUB_SECRET"]).toContain(error.diagnostic.field);
	expect(error.message).toContain(BAO_PATH);
	expect(error.message).toContain("3");
	expectNoSecretValues(error);
});

test("empty bao-exec value reports bao-exec-value", async () => {
	const f = fixture("http://127.0.0.1:1");
	f.writeScript(`${SCRIPT_PROLOGUE}if [ "$2" = "STUB_KEY" ]; then printf '\\n'; else printf 'S-test\\n'; fi\n`);

	const error = await rejection(komodoReachable(f.host));
	expect(error.diagnostic).toEqual({ kind: "bao-exec-value", baoPath: BAO_PATH, field: "STUB_KEY" });
	expect(error.message).toContain(BAO_PATH);
	expectNoSecretValues(error);
});

test("missing bao-exec binary reports bao-exec-spawn", async () => {
	const f = fixture("http://127.0.0.1:1");
	const missing = join(f.dir, "missing-bao-exec");
	const host: HostConfig = { ...f.host, bin: { ...f.host.bin, baoExec: missing } };

	const error = await rejection(komodoReachable(host));
	expect(error.diagnostic.kind).toBe("bao-exec-spawn");
	if (error.diagnostic.kind !== "bao-exec-spawn") throw new Error("expected bao-exec-spawn");
	expect(error.diagnostic.baoPath).toBe(BAO_PATH);
	expect(error.diagnostic.command).toContain(missing);
	expect(error.message).toContain(BAO_PATH);
	expectNoSecretValues(error);
});
