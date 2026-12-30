import { appendFileSync } from "node:fs";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { sessionGroups } from "omp-actual-terminal/src/session-processes.ts";
import type { UiE2eFixtureContext, UiE2eFixtureRun } from "../omomp-shared/ui-e2e.ts";

/**
 * A remote-build host that never leaves the machine, for the UI E2E suite: the worktree is a local git worktree,
 * `ssh`, `docker`, `mutagen` and `bao-exec` are scripts under the run directory, the remote root is a run directory and
 * Komodo Core is a loopback HTTP server in the suite process. `docker exec` runs a local shell in the directory the deployed
 * container mounts, which `mutagen sync flush` fills.
 */

export const LOOPBACK_SSH = "ui-e2e-loopback";
export const LOOPBACK_SERVER = "ui-e2e-server";
export const LOOPBACK_IMAGE = "ui-e2e/loopback:1";
export const LOOPBACK_PROMPT = "loopback$ ";

const ENDPOINT = "ui-e2e";
const BAO_PATH = "ui-e2e/komodo";
const API_KEY = "ui-e2e-key";
const API_SECRET = "ui-e2e-secret";
const SERVER_ID = "6750c0de0000000000000001";
const GIT_IDENTITY = ["-c", "user.name=ui-e2e", "-c", "user.email=ui-e2e@example.invalid"] as const;

export type LoopbackTiming = {
	/** How long each `mutagen sync flush` takes. */
	readonly flushMs: number;
	/** How long each Komodo `Deploy` Update stays in progress. */
	readonly deployMs: number;
	/** Whether every `Deploy` after the first one completes unsuccessfully. */
	readonly failRedeploy: boolean;
	readonly containerState?: () => Promise<void>;
};

const RequestSchema = z.object({ type: z.string(), params: z.record(z.string(), z.unknown()) });
const ServerParams = z.object({ server: z.string() });
const NamesParams = z.object({ query: z.object({ names: z.array(z.string()) }) });
const CreateParams = z.object({ name: z.string(), config: z.record(z.string(), z.unknown()) });
const UpdateParams = z.object({ id: z.string(), config: z.record(z.string(), z.unknown()) });
const DeploymentParams = z.object({ deployment: z.string() });
const UpdateIdParams = z.object({ id: z.string() });

type Deployment = { readonly id: string; readonly name: string; config: Readonly<Record<string, unknown>>; deployed: boolean };

type DeployUpdate = { readonly id: string; readonly deployment: Deployment; readonly doneAt: number; readonly success: boolean };

function objectId(serial: number): string {
	return `6750c0de${serial.toString(16).padStart(16, "0")}`;
}

function startKomodo(timing: LoopbackTiming, containers: string): { readonly url: string; stop(): Promise<void> } {
	const deployments = new Map<string, Deployment>();
	const updates = new Map<string, DeployUpdate>();
	let serial = 1;
	let deploys = 0;
	const find = (key: string): Deployment | undefined =>
		deployments.get(key) ?? [...deployments.values()].find((deployment) => deployment.id === key);
	const resource = (deployment: Deployment) => ({ _id: { $oid: deployment.id }, name: deployment.name, config: deployment.config });
	const markDeployed = async (deployment: Deployment): Promise<void> => {
		deployment.deployed = true;
		const mounted = /^["']?([^"':]+)["']?:/.exec(z.string().parse(deployment.config.volumes))?.[1];
		if (mounted === undefined) return;
		const link = path.join(containers, deployment.name);
		await mkdir(mounted, { recursive: true });
		await rm(link, { force: true });
		await symlink(mounted, link);
	};
	const absent = (key: string): Response => Response.json({ error: `Did not find any Deployment matching ${key}` }, { status: 500 });
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (request.headers.get("x-api-key") !== API_KEY || request.headers.get("x-api-secret") !== API_SECRET) {
				return new Response("unknown api key", { status: 401 });
			}
			const { type, params } = RequestSchema.parse(await request.json());
			switch (type) {
				case "ListServers":
					return Response.json([{ _id: { $oid: SERVER_ID }, name: LOOPBACK_SERVER }]);
				case "GetServer":
					return ServerParams.parse(params).server === LOOPBACK_SERVER
						? Response.json({ _id: { $oid: SERVER_ID }, name: LOOPBACK_SERVER })
						: Response.json({ error: "no such server" }, { status: 500 });
				case "ListFullDeployments": {
					const names = NamesParams.parse(params).query.names;
					return Response.json(
						names.flatMap((name) => {
							const deployment = deployments.get(name);
							return deployment === undefined ? [] : [resource(deployment)];
						}),
					);
				}
				case "CreateDeployment": {
					const { name, config } = CreateParams.parse(params);
					const deployment: Deployment = { id: objectId(serial++), name, config, deployed: false };
					deployments.set(name, deployment);
					return Response.json(resource(deployment));
				}
				case "UpdateDeployment": {
					const { id, config } = UpdateParams.parse(params);
					const deployment = find(id);
					if (deployment === undefined) return absent(id);
					deployment.config = config;
					return Response.json(resource(deployment));
				}
				case "Deploy": {
					const key = DeploymentParams.parse(params).deployment;
					const deployment = find(key);
					if (deployment === undefined) return absent(key);
					deploys += 1;
					const update: DeployUpdate = {
						id: objectId(serial++),
						deployment,
						doneAt: Date.now() + timing.deployMs,
						success: !(timing.failRedeploy && deploys > 1),
					};
					updates.set(update.id, update);
					if (timing.deployMs > 0) return Response.json({ _id: { $oid: update.id }, status: "InProgress" });
					if (update.success) await markDeployed(deployment);
					else deployment.deployed = false;
					return Response.json({ _id: { $oid: update.id }, status: "Complete", success: update.success });
				}
				case "GetUpdate": {
					const update = updates.get(UpdateIdParams.parse(params).id);
					if (update === undefined) return Response.json({ error: "no such update" }, { status: 500 });
					if (Date.now() < update.doneAt) return Response.json({ _id: { $oid: update.id }, status: "InProgress" });
					if (update.success) await markDeployed(update.deployment);
					return Response.json({ _id: { $oid: update.id }, status: "Complete", success: update.success });
				}
				case "GetDeploymentContainer": {
					await timing.containerState?.();
					const key = DeploymentParams.parse(params).deployment;
					const deployment = find(key);
					if (deployment === undefined) return absent(key);
					return Response.json({ state: deployment.deployed ? "running" : "not_deployed" });
				}
				default:
					return Response.json({ error: `the loopback Komodo does not serve ${type}` }, { status: 400 });
			}
		},
	});
	return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

type ExecQuery = Readonly<Record<"cwd" | "variable" | "shell" | "cols" | "rows", string>>;

type Exec = { readonly query: ExecQuery; shell?: Bun.Subprocess };

const ExecQuerySchema = z.object({ cwd: z.string(), variable: z.string(), shell: z.string(), cols: z.string(), rows: z.string() });

function startDocker(shellsFile: string): { readonly port: number; stop(): Promise<void> } {
	const shells: number[] = [];
	const server = Bun.serve<Exec>({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, self) {
			const query = ExecQuerySchema.parse(Object.fromEntries(new URL(request.url).searchParams));
			return self.upgrade(request, { data: { query } }) ? undefined : new Response("not a WebSocket", { status: 400 });
		},
		websocket: {
			open(socket) {
				const { cwd, variable, shell, cols, rows } = socket.data.query;
				const [name = "", value = ""] = variable.split("=");
				const child = Bun.spawn([shell], {
					cwd,
					env: { PATH: process.env.PATH, TERM: "xterm", PS1: LOOPBACK_PROMPT, [name]: value },
					terminal: { cols: Number(cols), rows: Number(rows), data: (_terminal, chunk) => void socket.send(chunk) },
				});
				socket.data.shell = child;
				shells.push(child.pid);
				appendFileSync(shellsFile, `${variable} ${child.pid}\n`);
				void child.exited.then(async (code) => {
					await Bun.sleep(50);
					child.terminal?.close();
					socket.send(String(code));
				});
			},
			message: ({ data }, input) => void data.shell?.terminal?.write(input),
		},
	});
	const { port } = server;
	if (port === undefined) throw new Error("the loopback Docker daemon has no port");
	return {
		port,
		stop: async () => {
			for (const pid of shells) for (const group of sessionGroups(pid)) process.kill(-group, "SIGKILL");
			await server.stop(true);
		},
	};
}

function shellWord(word: string): string {
	return `'${word.replaceAll("'", `'\\''`)}'`;
}

async function script(file: string, lines: readonly string[]): Promise<string> {
	await writeFile(file, `#!/bin/sh\n${lines.join("\n")}\n`);
	await chmod(file, 0o755);
	return file;
}

async function git(args: readonly string[], cwd: string, env: Readonly<Record<string, string>>): Promise<void> {
	const child = Bun.spawn(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`git ${args.join(" ")} exited ${code}: ${stdout}${stderr}`);
}

/**
 * Makes the run's `cwd` a remote-build worktree (a linked worktree of a project whose `.omp/remote-build.json` names
 * {@link LOOPBACK_IMAGE}) and points the isolated agent's `remote-build.json` at the loopback host. Returns the `PATH`
 * that puts the loopback `ssh` first and a cleanup that stops the loopback Komodo.
 */
export async function startLoopbackHost(context: UiE2eFixtureContext, timing: LoopbackTiming): Promise<UiE2eFixtureRun> {
	const runDir = path.dirname(context.cwd);
	const project = path.join(runDir, "project");
	const bin = path.join(runDir, "loopback-bin");
	const sessions = path.join(runDir, "loopback-mutagen");
	const endpoints = path.join(runDir, "komodo-endpoints");
	const containers = path.join(runDir, "loopback-containers");
	await Promise.all([path.join(project, ".omp"), bin, sessions, endpoints, containers].map((dir) => mkdir(dir, { recursive: true })));

	await writeFile(path.join(project, ".omp", "remote-build.json"), `${JSON.stringify({ image: LOOPBACK_IMAGE, shell: "sh" }, null, 2)}\n`);
	await writeFile(path.join(project, "README.md"), "# loopback remote-build project\n");
	await git(["init", "--quiet", "-b", "main"], project, context.env);
	await git(["add", "."], project, context.env);
	await git([...GIT_IDENTITY, "commit", "--quiet", "-m", "remote-build project"], project, context.env);
	await git(["worktree", "add", "--quiet", "-b", "ui-e2e", context.cwd], project, context.env);

	const flushSeconds = (timing.flushMs / 1000).toFixed(3);
	const shellsFile = path.join(bin, "container-shells");
	const docker = startDocker(shellsFile);
	const tty = `${shellWord(process.execPath)} ${shellWord(path.join(import.meta.dir, "loopback-tty.ts"))}`;
	const ssh = await script(path.join(bin, "ssh"), [
		"client='exec /bin/sh -c'",
		'while :; do case "$1" in',
		`-tt) client=${shellWord(`exec ${tty} ssh`)}; shift ;;`,
		"-e | -o) shift 2 ;;",
		"*) break ;;",
		"esac; done",
		`[ "$1" = ${LOOPBACK_SSH} ] || { echo "loopback ssh: unknown host $1" >&2; exit 255; }`,
		"shift",
		'eval "$client \\"\\$*\\""',
	]);
	const containerBin = path.join(bin, "container");
	await mkdir(containerBin);
	if (process.platform === "darwin") await script(path.join(containerBin, "grep"), [`exec ${tty} environ ${shellWord(shellsFile)} "$2"`]);
	await script(path.join(bin, "docker"), [
		'case "$1 $2" in "exec -i") container=$3 ;; "exec -it") container=$6 ;; "exec -u") container=$5 ;; *) exit 2 ;; esac',
		`cd -P ${shellWord(containers)}/"$container" 2>/dev/null || { echo "Error response from daemon: No such container: $container" >&2; exit 1; }`,
		'case "$2" in',
		'-i) [ "$5" = -s ] || exit 2; exec "$4" -s ;;',
		`-it) exec ${tty} docker ${docker.port} "$PWD" "$5" "$7" ;;`,
		`-u) shift 5; PATH=${shellWord(containerBin)}:$PATH exec "$@" ;;`,
		"esac",
	]);
	const mutagen = await script(path.join(bin, "mutagen"), [
		`sessions=${shellWord(sessions)}`,
		'[ "$1" = sync ] || exit 2',
		'case "$2" in',
		`list) id=\${3#--label-selector=rb-env=}; [ ! -f "$sessions/$id" ] || cat "$sessions/$id" ;;`,
		`create) for arg; do case "$arg" in --label=rb-env=*) id=\${arg#--label=rb-env=} ;; esac; from=$to; to=$arg; done`,
		`ln -s "$from" "$sessions/$id.from"; ln -s "\${to#*:}" "$sessions/$id.to"; printf "sync_%s\\n" "$id" > "$sessions/$id" ;;`,
		`flush) id=\${3#sync_}; [ -f "$sessions/$id" ] || exit 1; sleep ${flushSeconds}; mkdir -p "$(readlink "$sessions/$id.to")"`,
		'tar -C "$sessions/$id.from/" -cf - --exclude ./.git . | tar -C "$sessions/$id.to/" -xf - ;;',
		"*) exit 2 ;;",
		"esac",
	]);
	const baoExec = await script(path.join(bin, "bao-exec"), [
		`[ "$1 $2 $3" = ${shellWord(`run --path ${BAO_PATH}`)} ] || exit 2`,
		'case "$6" in',
		`KOMODO_KEY) echo ${API_KEY} ;;`,
		`KOMODO_SECRET) echo ${API_SECRET} ;;`,
		"*) exit 3 ;;",
		"esac",
	]);

	const komodo = startKomodo(timing, containers);
	await writeFile(
		path.join(endpoints, `${ENDPOINT}.toml`),
		[`host = "${komodo.url}"`, `bao_path = "${BAO_PATH}"`, 'key_field = "KOMODO_KEY"', 'secret_field = "KOMODO_SECRET"', ""].join("\n"),
	);
	await writeFile(
		path.join(context.agentDir, "remote-build.json"),
		`${JSON.stringify(
			{
				ssh: LOOPBACK_SSH,
				remoteRoot: path.join(runDir, "remote"),
				komodo: { endpoint: ENDPOINT, server: LOOPBACK_SERVER, endpointsDir: endpoints },
				bin: { mutagen, baoExec },
			},
			null,
			2,
		)}\n`,
	);
	return {
		env: { PATH: `${path.dirname(ssh)}:${context.env.PATH ?? ""}` },
		cleanup: async () => {
			await Promise.all([komodo.stop(), docker.stop()]);
		},
	};
}
