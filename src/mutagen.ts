import { closeSync, constants, openSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteBuildError } from "./diagnostics.ts";
import { shQuote } from "./remote-files.ts";
import { run, runResult } from "./run.ts";
import type { EnvId, HostConfig, MutagenIgnoreRules } from "./types.ts";

const labelOf = (id: EnvId): string => `rb-env=${id}`;

const selectorOf = (id: EnvId): string => `--label-selector=${labelOf(id)}`;

const creating = new Map<EnvId, Promise<void>>();

async function onlySession(host: HostConfig, id: EnvId): Promise<boolean> {
	const out = await run([host.bin.mutagen, "sync", "list", selectorOf(id), "--template={{range .}}{{.Identifier}}\n{{end}}"]);
	const [kept, ...extra] = out
		.split("\n")
		.filter((line) => line.trim() !== "")
		.sort();
	if (extra.length > 0) await runResult([host.bin.mutagen, "sync", "terminate", ...extra]);
	return kept !== undefined;
}

export function ensureSession(
	host: HostConfig,
	id: EnvId,
	root: string,
	remotePath: string,
	ignores: () => Promise<MutagenIgnoreRules>,
	holding?: number,
): Promise<void> {
	const running = creating.get(id);
	if (running !== undefined) return running;
	const create = async (): Promise<void> => {
		if (await onlySession(host, id)) return;
		const { patterns } = await ignores();
		await run(
			[
				...[host.bin.mutagen, "sync", "create", `--name=rb-${id}`, "--label=remote-build", `--label=${labelOf(id)}`],
				...["--mode=one-way-replica", "--ignore-vcs"],
				...patterns.map((pattern) => `--ignore="${pattern.replaceAll('"', '""')}"`),
				root,
				`${host.ssh}:${remotePath}`,
			],
			{ stdout: "ignore", holding },
		);
		if (!(await onlySession(host, id))) throw new RemoteBuildError({ kind: "mutagen-missing", id });
	};
	const created = create().finally(() => creating.delete(id));
	creating.set(id, created);
	return created;
}

export async function flush(host: HostConfig, id: EnvId): Promise<void> {
	await run([host.bin.mutagen, "sync", "flush", selectorOf(id)], { stdout: "ignore" });
}

const REMOVE_WHEN_CLOSED = [
	"trap '' HUP INT TERM",
	"cat >/dev/null",
	'"$1" sync terminate "$2"',
	'for pause in 1 2 4 8 16 0; do printf "%s\\n" "$4" | ssh -o BatchMode=yes -o ControlPath=none -o ConnectTimeout=10 "$3" sh',
	"[ $? -eq 255 ] || break",
	"sleep $pause",
	"done",
].join("; ");

export interface SyncHold {
	readonly writer: number;
	release(): Promise<void>;
}

async function openPipe(): Promise<{ readonly reader: number; readonly writer: number }> {
	const dir = await mkdtemp(join(tmpdir(), "rb-sync-"));
	try {
		const fifo = join(dir, "held");
		await run(["mkfifo", fifo]);
		const both = openSync(fifo, constants.O_RDWR);
		try {
			return { reader: openSync(fifo, constants.O_RDONLY), writer: openSync(fifo, constants.O_WRONLY) };
		} finally {
			closeSync(both);
		}
	} finally {
		await rm(dir, { recursive: true });
	}
}

export async function holdSync(host: HostConfig, id: EnvId, remoteNames: readonly string[]): Promise<SyncHold> {
	const names = remoteNames.map(shQuote).join(" ");
	const mounted = remoteNames.map((name) => shQuote(`/r/${name}`)).join(" ");
	const remove = `cd ${shQuote(host.remoteRoot)} && { rm -rf ${names} 2>/dev/null || docker run --rm -q --entrypoint rm -v "$PWD":/r docker:cli -rf ${mounted}; }`;
	const { reader, writer } = await openPipe();
	const holder = Bun.spawn(["sh", "-c", REMOVE_WHEN_CLOSED, "sh", host.bin.mutagen, selectorOf(id), host.ssh, remove], {
		stdin: reader,
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	holder.unref();
	closeSync(reader);
	return {
		writer,
		release: async () => {
			closeSync(writer);
			await holder.exited;
		},
	};
}
