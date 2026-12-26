import { lstatSync, writeSync } from "node:fs";
import { sessionGroups } from "omp-actual-terminal/src/session-processes.ts";

const size = { cols: process.stdout.columns, rows: process.stdout.rows };

function forwardInput(write: (chunk: Uint8Array) => void): void {
	process.stdin.setRawMode(true);
	process.stdin.on("data", write);
}

async function ssh(command: string): Promise<number> {
	const closed = Promise.withResolvers<void>();
	const remote = Bun.spawn(["/bin/sh", "-c", command], {
		terminal: { ...size, data: (_terminal, chunk) => void writeSync(1, chunk), exit: () => closed.resolve() },
	});
	forwardInput((chunk) => remote.terminal?.write(chunk));
	const code = await remote.exited;
	await Promise.race([closed.promise, Bun.sleep(200)]);
	return code;
}

function docker(port: string, cwd: string, variable: string, shell: string): Promise<number> {
	const query = new URLSearchParams({ cwd, variable, shell, cols: String(size.cols), rows: String(size.rows) });
	const socket = new WebSocket(`ws://127.0.0.1:${port}/exec?${query}`);
	socket.binaryType = "arraybuffer";
	const exit = Promise.withResolvers<number>();
	socket.onopen = () => forwardInput((chunk) => socket.send(Uint8Array.from(chunk)));
	socket.onclose = () => exit.resolve(1);
	process.stdin.on("end", () => exit.resolve(1));
	socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
		if (typeof data === "string") exit.resolve(Number(data));
		else writeSync(1, new Uint8Array(data));
	};
	return exit.promise;
}

async function exec(container: string, cwd: string, shell: string): Promise<number> {
	const child = Bun.spawn([shell, "-s"], { cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
	setInterval(() => {
		if (lstatSync(container, { throwIfNoEntry: false }) === undefined) child.kill("SIGKILL");
	}, 20).unref();
	return child.exited;
}

async function environ(shells: string, wanted: string): Promise<number> {
	for (const line of (await Bun.file(shells).text()).split("\n")) {
		const [variable, pid] = line.split(" ");
		if (variable === wanted) for (const group of sessionGroups(Number(pid))) console.log(`/proc/-${group}/environ`);
	}
	return 0;
}

function run([mode, ...args]: readonly string[]): Promise<number> {
	switch (mode) {
		case "ssh":
			return ssh(args.join(" "));
		case "docker":
			return docker(args[0]!, args[1]!, args[2]!, args[3]!);
		case "exec":
			return exec(args[0]!, args[1]!, args[2]!);
		case "environ":
			return environ(args[0]!, args[1]!);
		default:
			throw new Error(`unknown mode ${mode}`);
	}
}

process.exit(await run(process.argv.slice(2)));
