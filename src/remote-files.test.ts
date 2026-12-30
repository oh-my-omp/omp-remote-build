import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flush } from "./mutagen.ts";
import { shQuote } from "./remote-files.ts";
import { run } from "./run.ts";
import type { EnvId, HostConfig } from "./types.ts";

type DescriptorRecord = {
	readonly label: string;
	readonly kind: "file" | "device" | "stream";
	readonly dev: string;
	readonly ino: string;
};

type Identity = Pick<DescriptorRecord, "dev" | "ino">;

type StandIn<T> = { readonly kind: "stand-in"; readonly stand: T; readonly drift: readonly string[]; readonly backstop: string };
type TraceBoundaries = {
	readonly ssh: StandIn<{ readonly faithful: string; readonly corrupting: string; readonly truncating: string }>;
	readonly mutagen: StandIn<string>;
	readonly host: StandIn<HostConfig>;
};

const dir = mkdtempSync(join(tmpdir(), "rb-remote-files-"));
const bin = join(dir, "bin");
const remote = join(dir, "remote");
const descriptorLog = join(dir, "descriptors.log");
const probe = join(bin, "probe.mjs");
const LOAD = 256 * 1024;
const OK = { kind: "ok", value: null };

const CLASSIFY = (fd: number, label: string) =>
	`${shQuote(process.execPath)} ${shQuote(probe)} ${fd} ${shQuote(label)} ${shQuote(descriptorLog)}`;

function script(directory: string, name: string, body: string): string {
	const path = join(directory, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return path;
}

function sshClient(directory: string, relay: string): string {
	mkdirSync(directory, { recursive: true });
	script(directory, "ssh", `${CLASSIFY(0, "ssh stdin")}\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\n${relay}`);
	return directory;
}

mkdirSync(bin, { recursive: true });
writeFileSync(
	probe,
	[
		`import { appendFileSync, fstatSync } from "node:fs";`,
		`const [, , fd, label, log] = process.argv;`,
		`const st = fstatSync(Number(fd), { bigint: true });`,
		`const kind = st.isFile() ? "file" : st.isCharacterDevice() ? "device" : "stream";`,
		`appendFileSync(log, JSON.stringify({ label, kind, dev: st.dev.toString(), ino: st.ino.toString() }) + "\\n");`,
	].join("\n"),
);
const mutagen = script(bin, "mutagen", `${CLASSIFY(1, "mutagen stdout")}\nhead -c ${LOAD} /dev/zero`);

const TRACE_BOUNDARIES = {
	ssh: {
		kind: "stand-in",
		stand: {
			faithful: sshClient(bin, `exec sh -c "$*"`),
			corrupting: sshClient(join(dir, "corrupting-bin"), `{ printf X; tail -c +2; } | sh -c "$*"`),
			truncating: sshClient(join(dir, "truncating-bin"), `head -c 1000 | sh -c "$*"`),
		},
		drift: [
			"OpenSSH itself: resolving host.ssh through ssh_config, authentication, host keys and connection reuse; the script drops the host argument unread and starts the command at once",
			"the build host's login shell and tools: the command line runs in this machine's sh with its own mkdir, cat, rm and [, so shQuote is proven against the local sh only",
			"the transport behind the descriptor: the oracle proves ssh is handed the source file descriptor, not that a real ssh streams it without buffering the file, nor what a connection dropped mid-transfer leaves on the host",
			"ssh's own failures: exit 255 for an unreachable or refusing host and a host-key prompt with no terminal; the trace reaches only a remote command's non-zero exit",
			"the remote filesystem: remoteRoot is a local temporary directory, so a full disk, permissions and ownership on the host, and a remoteRoot on another mount never enter the trace",
		],
		backstop:
			"no automated suite reaches a build host; run remote_env_init on a project with containerFiles, then container_exec, against a configured host from a real omp session (omp-maintenance e2e) before a release",
	},
	mutagen: {
		kind: "stand-in",
		stand: mutagen,
		drift: [
			"the mutagen daemon behind `mutagen sync flush`: whether flush still waits for a full synchronization cycle, how it fails for a paused or halted session, and that it succeeds when no session has the label, and its exit codes; the script writes 256 KiB of zeros and exits 0",
			"the CLI surface: whether `sync flush --label-selector` keeps that argv; the descriptor oracle proves only where the plugin points mutagen's stdout",
		],
		backstop:
			"no automated suite runs mutagen; a real omp session that runs remote_env_init on a project synced to the build host (omp-maintenance e2e) before a release",
	},
	host: {
		kind: "stand-in",
		stand: {
			ssh: "stub-host",
			remoteRoot: remote,
			komodo: { endpoint: "stub", server: "stub-server", endpointsDir: dir },
			bin: { mutagen, baoExec: "bao-exec" },
		},
		drift: [
			"loadHost reading the real <agentDir>/remote-build.json: the bin defaults, the ~/ expansion of komodo.endpointsDir and the remoteRoot checks never run on this literal",
			"ssh is stub-host, which names no ssh_config entry and which the script never reads, so an alias, user@host or a port reaches no resolution",
			"komodo and bin.baoExec are placeholders no traced call reads; src/komodo.test.ts drives them against a Komodo stub",
		],
		backstop:
			"loadHost has no automated test; a real omp session loading the user's remote-build.json (omp-maintenance e2e) before a release",
	},
} satisfies TraceBoundaries;

const source = join(dir, "source.bin");
const sourceBytes = new Uint8Array(LOAD).map((_, index) => (index * 2654435761) >>> 24);
writeFileSync(source, sourceBytes);
const sourceStat = statSync(source, { bigint: true });
const sourceIdentity: Identity = { dev: sourceStat.dev.toString(), ino: sourceStat.ino.toString() };

const SSH_CHILD = `
const files = await import(process.env.RB_REMOTE_FILES);
const host = JSON.parse(process.env.RB_HOST);
const [op, path, arg] = JSON.parse(process.env.RB_OP);
try {
	let value;
	if (op === "write-file") value = await files.writeRemoteFile(host, path, { kind: "file", path: arg });
	else if (op === "write-bytes") value = await files.writeRemoteFile(host, path, { kind: "bytes", bytes: await Bun.file(arg).bytes() });
	else if (op === "write-text") value = await files.writeRemoteFile(host, path, arg);
	else if (op === "read") value = await files.readRemoteFile(host, path);
	else value = await files.removeRemoteDir(host, path);
	console.log(JSON.stringify({ kind: "ok", value: value ?? null }));
} catch (error) {
	console.log(JSON.stringify({ kind: "error", code: error.code ?? null, diagnostic: error.diagnostic?.kind ?? null }));
}`;

type SshOp = readonly ["write-file" | "write-bytes" | "write-text", string, string] | readonly ["read" | "remove", string];

async function overSsh(op: SshOp, sshBin = TRACE_BOUNDARIES.ssh.stand.faithful): Promise<unknown> {
	const child = Bun.spawn([process.execPath, "-e", SSH_CHILD], {
		env: {
			...process.env,
			PATH: `${sshBin}:${process.env.PATH}`,
			RB_REMOTE_FILES: join(import.meta.dir, "remote-files.ts"),
			RB_HOST: JSON.stringify(TRACE_BOUNDARIES.host.stand),
			RB_OP: JSON.stringify(op),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`ssh harness exited ${code}: ${stderr}`);
	return JSON.parse(stdout);
}

function descriptors(): DescriptorRecord[] {
	if (!existsSync(descriptorLog)) return [];
	return readFileSync(descriptorLog, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as DescriptorRecord);
}

function recordOf(trace: readonly DescriptorRecord[], label: string): DescriptorRecord | string {
	const records = trace.filter((record) => record.label === label);
	const [record] = records;
	return records.length === 1 && record !== undefined ? record : `${label}: ${records.length} records, expected 1`;
}

function sshStdinViolations(trace: readonly DescriptorRecord[], expected: Identity): string[] {
	const record = recordOf(trace, "ssh stdin");
	if (typeof record === "string") return [record];
	return [
		...(record.kind === "file" ? [] : [`ssh stdin: ${record.kind}, expected file`]),
		...(record.dev === expected.dev && record.ino === expected.ino
			? []
			: [`ssh stdin: dev ${record.dev} ino ${record.ino}, expected dev ${expected.dev} ino ${expected.ino}`]),
	];
}

function mutagenStdoutViolations(trace: readonly DescriptorRecord[], expected: DescriptorRecord["kind"]): string[] {
	const record = recordOf(trace, "mutagen stdout");
	if (typeof record === "string") return [record];
	return record.kind === expected ? [] : [`mutagen stdout: ${record.kind}, expected ${expected}`];
}

function byteViolations(expected: Uint8Array, actual: Uint8Array): string[] {
	if (actual.length !== expected.length) return [`length ${actual.length}, expected ${expected.length}`];
	const at = expected.findIndex((byte, index) => actual[index] !== byte);
	return at === -1 ? [] : [`byte ${at}: ${actual[at]}, expected ${expected[at]}`];
}

beforeEach(() => {
	rmSync(descriptorLog, { force: true });
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("a container file reaches the host byte for byte through ssh's stdin backed by the source file descriptor", async () => {
	const target = join(remote, "env", "secrets", "big.bin");
	expect(await overSsh(["write-file", target, source])).toEqual(OK);
	expect(byteViolations(sourceBytes, readFileSync(target))).toEqual([]);
	expect(sshStdinViolations(descriptors(), sourceIdentity)).toEqual([]);
});

test("the ssh stdin oracle rejects buffered bytes, a streamed copy of the source, and a missing or repeated ssh start", async () => {
	const bufferedTarget = join(remote, "env", "buffered.bin");
	expect(await overSsh(["write-bytes", bufferedTarget, source])).toEqual(OK);
	expect(byteViolations(sourceBytes, readFileSync(bufferedTarget))).toEqual([]);
	const buffered = descriptors();
	const bufferedKind = buffered[0]?.kind;
	expect(sshStdinViolations(buffered, sourceIdentity)).toEqual([
		...(bufferedKind === "file" ? [] : [`ssh stdin: ${bufferedKind}, expected file`]),
		`ssh stdin: dev ${buffered[0]?.dev} ino ${buffered[0]?.ino}, expected dev ${sourceIdentity.dev} ino ${sourceIdentity.ino}`,
	]);

	rmSync(descriptorLog);
	const copy = join(dir, "copy.bin");
	copyFileSync(source, copy);
	expect(await overSsh(["write-file", join(remote, "env", "copy.bin"), copy])).toEqual(OK);
	const copied = descriptors();
	expect(sshStdinViolations(copied, sourceIdentity)).toEqual([
		`ssh stdin: dev ${copied[0]?.dev} ino ${copied[0]?.ino}, expected dev ${sourceIdentity.dev} ino ${sourceIdentity.ino}`,
	]);

	const streamed: DescriptorRecord = { label: "ssh stdin", kind: "file", ...sourceIdentity };
	expect(sshStdinViolations([streamed], sourceIdentity)).toEqual([]);
	expect(sshStdinViolations([{ ...streamed, kind: "stream" }], sourceIdentity)).toEqual(["ssh stdin: stream, expected file"]);
	expect(sshStdinViolations([], sourceIdentity)).toEqual(["ssh stdin: 0 records, expected 1"]);
	expect(sshStdinViolations([streamed, streamed], sourceIdentity)).toEqual(["ssh stdin: 2 records, expected 1"]);
});

test("the byte oracle names the first altered byte and a short write when ssh corrupts the stream after taking the source descriptor", async () => {
	const tampers: [string, string, string[]][] = [
		[TRACE_BOUNDARIES.ssh.stand.corrupting, "corrupted.bin", [`byte 0: ${"X".charCodeAt(0)}, expected ${sourceBytes[0]}`]],
		[TRACE_BOUNDARIES.ssh.stand.truncating, "truncated.bin", [`length 1000, expected ${LOAD}`]],
	];
	for (const [sshBin, name, violations] of tampers) {
		rmSync(descriptorLog, { force: true });
		const target = join(remote, "env", name);
		expect(await overSsh(["write-file", target, source], sshBin)).toEqual(OK);
		expect(sshStdinViolations(descriptors(), sourceIdentity)).toEqual([]);
		expect(byteViolations(sourceBytes, readFileSync(target))).toEqual(violations);
	}
});

test("mutagen flush sends its stdout to a device the plugin never drains, while captured output is streamed", async () => {
	await flush(TRACE_BOUNDARIES.host.stand, "env-stub" as EnvId);
	expect(mutagenStdoutViolations(descriptors(), "device")).toEqual([]);

	rmSync(descriptorLog);
	expect(await run([TRACE_BOUNDARIES.mutagen.stand, "sync", "flush", "sync_stub"])).toHaveLength(LOAD);
	expect(mutagenStdoutViolations(descriptors(), "stream")).toEqual([]);
});

test("the mutagen stdout oracle rejects a drained flush, an undrained capture and a mutagen that never started", async () => {
	await flush(TRACE_BOUNDARIES.host.stand, "env-stub" as EnvId);
	const flushed = descriptors();
	rmSync(descriptorLog);
	await run([TRACE_BOUNDARIES.mutagen.stand, "sync", "flush", "sync_stub"]);
	const captured = descriptors();

	expect(mutagenStdoutViolations(captured, "device")).toEqual(["mutagen stdout: stream, expected device"]);
	expect(mutagenStdoutViolations(flushed, "stream")).toEqual(["mutagen stdout: device, expected stream"]);
	expect(mutagenStdoutViolations([], "device")).toEqual(["mutagen stdout: 0 records, expected 1"]);
	expect(mutagenStdoutViolations([...flushed, ...flushed], "device")).toEqual(["mutagen stdout: 2 records, expected 1"]);
});

test("a missing container file source rejects before ssh runs and creates no target", async () => {
	const target = join(remote, "env", "secrets", "missing.bin");
	expect(await overSsh(["write-file", target, join(dir, "missing.bin")])).toEqual({ kind: "error", code: "ENOENT", diagnostic: null });
	expect(descriptors()).toEqual([]);
	expect(existsSync(target)).toBe(false);
});

test("remote text round-trips through ssh, a removed directory reads as absent, and a failing remote command reports its exit", async () => {
	const envDir = join(remote, "text-env");
	const target = join(envDir, "conf", "a.txt");
	expect(await overSsh(["write-text", target, "héllo\n"])).toEqual(OK);
	expect(await overSsh(["read", target])).toEqual({ kind: "ok", value: "héllo\n" });
	expect(await overSsh(["remove", envDir])).toEqual(OK);
	expect(await overSsh(["read", target])).toEqual({ kind: "ok", value: null });
	expect(await overSsh(["write-text", "/dev/null/x/y", "z"])).toEqual({ kind: "error", code: null, diagnostic: "command-exit" });
});
