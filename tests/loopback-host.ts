import { appendFileSync, lstatSync } from "node:fs";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { sessionGroups } from "omp-actual-terminal/src/session-processes.ts";
import type { UiE2eFixtureContext, UiE2eFixtureRun } from "../omomp-shared/ui-e2e.ts";

/**
 * A remote-build host that never leaves the machine, for the UI E2E suite: the worktree is a local git worktree,
 * `ssh`, `docker`, `mutagen` and `bao-exec` are scripts under the run directory, the remote root is a run directory and
 * Komodo Core is a loopback HTTP server in the suite process. A container is a link in `loopback-containers` to the
 * directory it mounts, which `mutagen sync flush` fills: a deploy makes it, `docker rm -f` removes it, and what runs in
 * the container ends with it. A Deployment record is a file in `loopback-deployments`.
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
	/** Whether every `Deploy` completes unsuccessfully. */
	readonly failDeploy: boolean;
	readonly containerState?: () => Promise<void>;
	readonly creating?: () => Promise<void>;
	readonly images?: Set<string>;
	readonly dropDeploy?: () => "lost" | "late" | undefined;
};

const RequestSchema = z.object({ type: z.string(), params: z.record(z.string(), z.unknown()) });
const ServerParams = z.object({ server: z.string() });
const NamesParams = z.object({ query: z.object({ names: z.array(z.string()) }) });
const CreateParams = z.object({ name: z.string(), config: z.record(z.string(), z.unknown()) });
const UpdateParams = z.object({ id: z.string(), config: z.record(z.string(), z.unknown()) });
const DeploymentParams = z.object({ deployment: z.string() });
const IdParams = z.object({ id: z.string() });
const ContainerParams = z.object({ container: z.string() });
const ImageParams = z.object({ image: z.string() });
const ConfigSchema = z.object({
	image: z.object({ params: z.object({ image: z.string() }) }),
	command: z.string(),
	volumes: z.string(),
	restart: z.string(),
	extra_args: z.array(z.string()),
});

type Deployment = { readonly id: string; readonly name: string; config: Readonly<Record<string, unknown>> };

type DeployUpdate = { readonly id: string; readonly deployment: Deployment; readonly doneAt: number; readonly success: boolean };

type Run = { exitCode: number | undefined; output: string };

export function linked(file: string): boolean {
	return lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function objectId(serial: number): string {
	return `6750c0de${serial.toString(16).padStart(16, "0")}`;
}

function startKomodo(
	timing: LoopbackTiming,
	containers: string,
	records: string,
	labels: string,
	runDir: string,
): { readonly url: string; stop(): Promise<void> } {
	const deployments = new Map<string, Deployment>();
	const updates = new Map<string, DeployUpdate>();
	const runs = new Map<string, Run>();
	const images = timing.images ?? new Set<string>();
	let serial = 1;
	const find = (key: string): Deployment | undefined =>
		deployments.get(key) ?? [...deployments.values()].find((deployment) => deployment.id === key);
	const resource = (deployment: Deployment) => ({ _id: { $oid: deployment.id }, name: deployment.name, config: deployment.config });
	const runInside = async (link: string, run: Run, command: string): Promise<void> => {
		const child = Bun.spawn(["/bin/sh", "-c", `exec ${command}`], { cwd: link, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
		const watch = setInterval(() => {
			if (!linked(link)) child.kill("SIGKILL");
		}, 20);
		run.output = await new Response(child.stdout).text();
		run.exitCode = await child.exited;
		clearInterval(watch);
	};
	const create = async (deployment: Deployment): Promise<boolean> => {
		await timing.creating?.();
		const config = ConfigSchema.parse(deployment.config);
		const image = config.image.params.image;
		if (image.startsWith("rb-") && !images.has(image)) return false;
		const build = config.extra_args.includes("--entrypoint");
		const mounted = build ? runDir : /^["']?([^"':]+)["']?:/.exec(config.volumes)?.[1];
		if (mounted === undefined) return false;
		const link = path.join(containers, deployment.name);
		await mkdir(mounted, { recursive: true });
		await rm(link, { force: true });
		await writeFile(path.join(labels, deployment.name), config.extra_args[config.extra_args.indexOf("--label") + 1] ?? "");
		await symlink(mounted, link);
		appendFileSync(path.join(runDir, "loopback-created"), `${deployment.name}\n`);
		const run: Run = { exitCode: undefined, output: "" };
		runs.set(deployment.name, run);
		if (build) {
			images.add(/'--tag' '([^']+)'/.exec(config.command)?.[1] ?? "");
			run.exitCode = 0;
			run.output = "built";
		} else if (config.command !== "sleep infinity") {
			void runInside(link, run, config.command);
		}
		return true;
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
					const deployment: Deployment = { id: objectId(serial++), name, config };
					deployments.set(name, deployment);
					await writeFile(path.join(records, name), "");
					return Response.json(resource(deployment));
				}
				case "UpdateDeployment": {
					const { id, config } = UpdateParams.parse(params);
					const deployment = find(id);
					if (deployment === undefined) return absent(id);
					deployment.config = config;
					return Response.json(resource(deployment));
				}
				case "DeleteDeployment": {
					const { id } = IdParams.parse(params);
					const deployment = find(id);
					if (deployment === undefined) return absent(id);
					deployments.delete(deployment.name);
					await rm(path.join(records, deployment.name));
					return Response.json(resource(deployment));
				}
				case "Deploy": {
					const key = DeploymentParams.parse(params).deployment;
					const deployment = find(key);
					if (deployment === undefined) return absent(key);
					const dropped = timing.dropDeploy?.();
					if (dropped === "late") void create(deployment);
					if (dropped !== undefined) return new Response("bad gateway", { status: 502 });
					const id = objectId(serial++);
					if (timing.deployMs > 0) {
						updates.set(id, { id, deployment, doneAt: Date.now() + timing.deployMs, success: !timing.failDeploy });
						return Response.json({ _id: { $oid: id }, status: "InProgress" });
					}
					const success = !timing.failDeploy && (await create(deployment));
					return Response.json({ _id: { $oid: id }, status: "Complete", success });
				}
				case "GetUpdate": {
					const update = updates.get(IdParams.parse(params).id);
					if (update === undefined) return Response.json({ error: "no such update" }, { status: 500 });
					if (Date.now() < update.doneAt) return Response.json({ _id: { $oid: update.id }, status: "InProgress" });
					const success = update.success && (await create(update.deployment));
					return Response.json({ _id: { $oid: update.id }, status: "Complete", success });
				}
				case "InspectDockerContainer": {
					await timing.containerState?.();
					const { container } = ContainerParams.parse(params);
					const run = runs.get(container);
					if (run === undefined || !linked(path.join(containers, container)))
						return Response.json({ error: `No such container: ${container}` }, { status: 500 });
					const running = run.exitCode === undefined;
					return Response.json({ State: { Status: running ? "running" : "exited", Running: running, ExitCode: run.exitCode ?? 0 } });
				}
				case "GetContainerLog":
					return Response.json({ stdout: runs.get(ContainerParams.parse(params).container)?.output ?? "", stderr: "" });
				case "InspectDockerImage": {
					const { image } = ImageParams.parse(params);
					return images.has(image) ? Response.json({ Id: image }) : Response.json({ error: `No such image: ${image}` }, { status: 500 });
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
	const records = path.join(runDir, "loopback-deployments");
	const labels = path.join(runDir, "loopback-labels");
	const refusals = path.join(runDir, "loopback-refusals");
	await Promise.all(
		[path.join(project, ".omp"), bin, sessions, endpoints, containers, records, labels, refusals].map((dir) =>
			mkdir(dir, { recursive: true }),
		),
	);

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
		`for refusal in ${shellWord(refusals)}/*; do [ ! -e "$refusal" ] || { rm "$refusal"; echo "loopback ssh: connection reset" >&2; exit 255; }; done`,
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
		`containers=${shellWord(containers)}`,
		'case "$1 $2" in',
		'"exec -i") container=$3 ;; "exec -it") container=$6 ;; "exec -u") container=$5 ;;',
		'"rm -f") [ -L "$containers/$3" ] && rm "$containers/$3"; exit ;;',
		'"ps -aq") for link in "$containers"/*; do name=$(basename "$link")',
		`[ -L "$link" ] && [ "label=$(cat ${shellWord(labels)}/"$name")" = "$4" ] && echo "$name"; done; exit ;;`,
		"*) exit 2 ;;",
		"esac",
		`cd -P "$containers/$container" 2>/dev/null || { echo "Error response from daemon: No such container: $container" >&2; exit 1; }`,
		'case "$2" in',
		`-i) [ "$5" = -s ] || exit 2; exec ${tty} exec "$containers/$container" "$PWD" "$4" ;;`,
		`-it) exec ${tty} docker ${docker.port} "$PWD" "$5" "$7" ;;`,
		`-u) shift 5; PATH=${shellWord(containerBin)}:$PATH exec "$@" ;;`,
		"esac",
	]);
	const mutagen = await script(path.join(bin, "mutagen"), [
		`sessions=${shellWord(sessions)}`,
		'[ "$1" = sync ] || exit 2',
		`each() { for entry in "$sessions/$id".*.from; do [ ! -L "$entry" ] || "$1" "\${entry%.from}"; done; }`,
		'show() { basename "$1"; }',
		'drop() { rm -f "$1.from" "$1.to"; }',
		'copy() { mkdir -p "$(readlink "$1.to")"; tar -C "$1.from/" -cf - --exclude ./.git . | tar -C "$1.to/" -xf -; }',
		`case "$3" in --label-selector=rb-env=*) id=\${3#--label-selector=rb-env=} ;; esac`,
		'case "$2" in',
		"list) each show ;;",
		`create) echo "$$" >> "$sessions/creations"; for arg; do case "$arg" in --label=rb-env=*) id=\${arg#--label=rb-env=} ;; esac; from=$to; to=$arg; done`,
		`while [ -e "$sessions/held" ]; do sleep 0.02; done; ln -s "$from" "$sessions/$id.$$.from"; ln -s "\${to#*:}" "$sessions/$id.$$.to" ;;`,
		`flush) sleep ${flushSeconds}; until mkdir "$sessions/flushing" 2>/dev/null; do sleep 0.02; done; each copy; code=$?; rmdir "$sessions/flushing"; exit $code ;;`,
		'terminate) case "$3" in --*) each drop ;; *) shift 2; for name; do drop "$sessions/$name"; done ;; esac ;;',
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

	const komodo = startKomodo(timing, containers, records, labels, runDir);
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
